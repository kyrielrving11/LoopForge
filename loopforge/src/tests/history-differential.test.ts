/** v4.1.7 phase 0 — differential validation of history, memory and receipts.
 *
 *  The reference modules under `./reference/` are verbatim 4.1.6 code. Every
 *  scenario in `./fixtures/history-scenarios.ts` is projected through both the
 *  live runtime and the reference implementation; the outputs must be deeply
 *  equal. The suite must stay green through every 4.1.7 phase: any behavioral
 *  drift in branch resolution, Loop Memory folding, classification, metrics or
 *  receipt effects is a failure, not a new expected value.
 *
 *  The suite also proves its own sensitivity (mutated outputs are rejected)
 *  and compares a crashed-and-resumed MCP run against a clean reference run.
 */

import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { ChildProcess, spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface, Interface } from "node:readline";
import { randomUUID } from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";

import type { CommittedRoundView } from "../committed-round.js";
import { buildCommittedHistory, type CommittedHistory } from "../history.js";
import { FileLoopStore } from "../loop-store.js";
import {
  classifyLoopMemoryPatch,
  committedMemoryEffects,
  deriveLoopMemory,
  evaluationMemoryBase,
  loopMemoryEffect,
  recoveryLoopMemoryBase,
  recoveryMemoryEffect,
} from "../loop-memory.js";
import { derivePolicyMetrics } from "../policy-metrics.js";
import { deriveCommittedSubmissionView } from "../submission-receipt.js";
import type {
  LoopMemoryPatch,
  SubmissionHandle,
} from "../protocol.js";
import {
  HELD_DREAM_PATCHES,
  historyScenarios,
  type HistoryScenario,
} from "./fixtures/history-scenarios.js";
import * as reference from "./reference/v416-memory.js";
import { resolveBranchViews as referenceResolveBranchViews } from "./reference/v416-branch.js";
import { markerFailingCommand, writeCommandEvidencePolicy } from "./_helpers.js";

// ═══════════════════════════════════════════════════════════════════════════
// Comparison primitives
// ═══════════════════════════════════════════════════════════════════════════

type Outcome<T> =
  | { ok: true; value: T }
  | { ok: false; error: string };

function capture<T>(fn: () => T): Outcome<T> {
  try {
    return { ok: true, value: fn() };
  } catch (error) {
    return {
      ok: false,
      // The old oracle rejects the unknown sources field before it can
      // check its visibility. Both versions must refuse the broken link.
      error: error instanceof Error ? `${error.name}: ${error.message}`.replace(
        /memory_patch\.upsert\[0\](?:\.sources\[0\] invalid_relation| unknown_field)$/, "invalid citation",
      ) : String(error),
    };
  }
}

function transactionIds(views: ReadonlyArray<CommittedRoundView>): Array<string | null> {
  return views.map((view) => view.transactionId ?? null);
}

/** A canonical, timestamp-free projection of the committed facts. The crash
 *  differential compares this across two independent processes, so nothing
 *  that legitimately varies between runs (evidence timestamps, session ids)
 *  may enter it. */
function committedFacts(history: CommittedHistory): Record<string, unknown> {
  return {
    loopId: history.loopId,
    views: history.views.map(roundFact),
    rounds: history.rounds.map(roundFact),
    directives: history.directives.map(roundFact),
    pending: history.pendingDirective ? roundFact(history.pendingDirective) : null,
    governance: history.governanceEvents.map((event) => ({
      kind: event.kind,
      eventSequence: event.eventSequence,
      eventId: event.eventId,
      loopId: event.loopId,
      branchId: event.branchId,
      round: event.round,
      attempt: event.attempt,
    })),
    governanceValid: history.governance.valid,
    legacyRounds: history.legacyRounds,
  };
}

function roundFact(view: CommittedRoundView): Record<string, unknown> {
  const artifact = view.promptArtifact;
  return {
    source: view.source,
    loopId: view.loopId,
    round: view.round,
    roundId: view.roundId,
    transactionId: view.transactionId ?? null,
    branchId: view.branchId ?? null,
    kind: view.kind ?? null,
    attempt: view.attempt,
    action: view.action,
    stopReason: view.result?.stopReason ?? null,
    evaluation: view.evaluation,
    dreams: view.dreams,
    recovery: view.recovery
      ? {
          transaction_id: view.recovery.transaction_id,
          reason: view.recovery.reason,
          target: {
            redo_round: view.recovery.target.redo_round,
            round: view.recovery.target.round,
            transaction_id: view.recovery.target.transaction_id,
            checkpoint_id: view.recovery.target.checkpoint_id,
          },
          memory_patch: view.recovery.memory_patch,
          abandoned_rounds: view.recovery.abandoned_rounds,
          skipped_files: view.recovery.skipped_files,
        }
      : null,
    promptArtifact: artifact
      ? {
          round: artifact.round,
          attempt: artifact.attempt,
          invocationStartRound: artifact.invocationStartRound,
          level: artifact.level,
          contextMode: artifact.contextMode,
          contextReason: artifact.contextReason,
          promptHash: artifact.promptHash,
          stateHash: artifact.stateHash,
          guidanceId: artifact.guidanceId,
          renderedPrompt: artifact.renderedPrompt,
          sections: artifact.sections,
          droppedSections: artifact.droppedSections,
          warnings: artifact.warnings,
          coverage: artifact.coverage,
          currentUserInstruction: artifact.currentUserInstruction ?? null,
          operatorAssistanceRequestIds: artifact.operatorAssistanceRequestIds ?? [],
        }
      : null,
    submittedFields: view.submittedFields,
    outputSummary: view.outputSummary ?? null,
    agentDecision: view.agentDecision,
  };
}

/** The comparison used by the determinism and sensitivity assertions. */
function snapshotOf(scenario: HistoryScenario): Record<string, unknown> {
  const history = buildCommittedHistory(scenario.entries);
  const fold = capture(() => deriveLoopMemory(history, scenario.maxRound + 1));
  return {
    ...committedFacts(history),
    branch: {
      branchId: history.branch.branchId,
      rounds: transactionIds(history.branch.rounds),
      directives: transactionIds(history.branch.directives),
      pending: history.pendingDirective?.transactionId ?? null,
    },
    fold: fold.ok
      ? { entries: fold.value.entries, chars: fold.value.chars, hash: fold.value.hash }
      : { error: fold.error },
  };
}

function assertSnapshotsEqual(
  actual: Record<string, unknown>,
  expected: Record<string, unknown>,
  label: string,
): void {
  assert.deepEqual(actual, expected, label);
}

/** A handle's identity is the full triple; a session-id-only comparison would
 *  treat two different held transactions as the same handle. */
function handleIdentity(handle: SubmissionHandle): string {
  return JSON.stringify([handle.sessionId, handle.roundId, handle.transactionId]);
}

// ═══════════════════════════════════════════════════════════════════════════
// Reference comparison per scenario
// ═══════════════════════════════════════════════════════════════════════════

function compareBranch(scenario: HistoryScenario): void {
  const history = buildCommittedHistory(scenario.entries);
  const referenceBranch = referenceResolveBranchViews(history.views);
  assert.equal(history.branch.loopId, referenceBranch.loopId, "branch loopId");
  assert.equal(history.branch.branchId, referenceBranch.branchId, "branch id");
  assert.deepEqual(
    transactionIds(history.rounds),
    transactionIds(referenceBranch.rounds),
    "current-branch rounds",
  );
  assert.deepEqual(
    transactionIds(history.directives),
    transactionIds(referenceBranch.directives),
    "directive chain",
  );
  assert.equal(
    history.pendingDirective?.transactionId ?? null,
    referenceBranch.pendingDirective?.transactionId ?? null,
    "pending directive",
  );
  assert.deepEqual(
    history.rounds.map((view) => view.round),
    referenceBranch.rounds.map((view) => view.round),
    "round numbers",
  );
  if (scenario.name === "corrupt-directive-after-gap") {
    // The missing decision is explicitly reported, never synthesized or skipped silently.
    assert.deepEqual(history.legacyRounds.map(({ round, envelope }) => ({ round, envelope })),
      [{ round: 4, envelope: "evaluation" }]);
    assert.ok(!history.rounds.some(view => view.round === 4));
  } else {
    assert.equal(history.legacyRounds.length, scenario.name === "legacy-round" ? 1 : 0);
  }
}

// B2 additionally hashes provenance and presentation. Compare the shared
// ordered text and round semantics with the frozen 4.1.6 oracle.
function bodies({ entries, chars }: { entries: unknown[]; chars: number }) {
  return { entries, chars };
}

function compareMemoryAndEffects(scenario: HistoryScenario): void {
  const history = buildCommittedHistory(scenario.entries);
  const referenceHistory = { rounds: history.rounds, directives: history.directives };
  const rounds = [...history.rounds, ...history.directives];

  for (let round = 1; round <= scenario.maxRound + 1; round++) {
    const label = `round ${round}`;
    assert.deepEqual(
      capture(() => bodies(deriveLoopMemory(history, round))),
      capture(() => bodies(reference.deriveLoopMemory(referenceHistory, round))),
      `deriveLoopMemory ${label}`,
    );
    assert.deepEqual(
      capture(() => bodies(evaluationMemoryBase(history, round))),
      capture(() => bodies(reference.evaluationMemoryBase(referenceHistory, round))),
      `evaluationMemoryBase ${label}`,
    );
    // Keep oracle comparisons inside the frozen implementation's capacity.
    // Independent B2 tests also check that all three ceilings are gone.
    const held = scenario.name === "memory-full" && round >= 3
      ? [{ remove: ["m01"] }, ...HELD_DREAM_PATCHES]
      : scenario.name.startsWith("corrupt-directive") && round >= 3
        ? [{ remove: ["e01", "e02"] }, ...HELD_DREAM_PATCHES] : HELD_DREAM_PATCHES;
    assert.deepEqual(
      capture(() => bodies(evaluationMemoryBase(history, round, held))),
      capture(() => bodies(reference.evaluationMemoryBase(referenceHistory, round, held))),
      `evaluationMemoryBase with held dreams ${label}`,
    );
  }

  for (const directive of history.directives) {
    if (!directive.recovery) continue;
    const label = `directive ${directive.transactionId ?? directive.round}`;
    assert.deepEqual(
      capture(() => bodies(recoveryLoopMemoryBase(history, directive.recovery!))),
      capture(() => bodies(reference.recoveryLoopMemoryBase(referenceHistory, directive.recovery!))),
      `recoveryLoopMemoryBase ${label}`,
    );
    assert.deepEqual(
      capture(() => recoveryMemoryEffect(history, directive.recovery!)),
      capture(() => reference.recoveryMemoryEffect(referenceHistory, directive.recovery!)),
      `recoveryMemoryEffect ${label}`,
    );
  }

  const referenceMemoryEffectFor = (
    view: CommittedRoundView,
  ): Outcome<reference.LoopMemoryEffect | null> =>
    capture((): reference.LoopMemoryEffect | null => {
      if (view.kind === "rollback" && view.recovery) {
        return reference.recoveryMemoryEffect(
          { rounds: history.rounds, directives: history.directives }, view.recovery);
      }
      const evaluation = view.evaluation;
      if (!evaluation) return null;
      return reference.loopMemoryEffect(
        reference.evaluationMemoryBase(
          {
            rounds: history.rounds.filter((item) => item.round < view.round),
            directives: history.directives,
          },
          view.round,
          view.dreams,
        ),
        evaluation.memory_patch,
      );
    });

  for (const view of rounds) {
    const label = `view ${view.kind ?? "evaluation"} r${view.round}`;
    const baseForView = (dreams: ReadonlyArray<LoopMemoryPatch>) =>
      evaluationMemoryBase(
        { rounds: history.rounds.filter((item) => item.round < view.round),
          directives: history.directives },
        view.round,
        dreams,
      );
    if (view.kind === "rollback" && view.recovery) {
      assert.deepEqual(
        capture(() => recoveryMemoryEffect(
          { rounds: history.rounds, directives: history.directives }, view.recovery!)),
        capture(() => reference.recoveryMemoryEffect(
          { rounds: history.rounds, directives: history.directives }, view.recovery!)),
        `classification ${label}`,
      );
    } else {
      const evaluation = view.evaluation;
      if (evaluation) {
        assert.deepEqual(
          capture(() => classifyLoopMemoryPatch(
            baseForView(view.dreams), evaluation.memory_patch, { allowRemove: true })),
          capture(() => reference.classifyLoopMemoryPatch(
            baseForView(view.dreams), evaluation.memory_patch, { allowRemove: true })),
          `classification ${label}`,
        );
        assert.deepEqual(
          capture(() => loopMemoryEffect(baseForView(view.dreams), evaluation.memory_patch)),
          capture(() => reference.loopMemoryEffect(
            baseForView(view.dreams), evaluation.memory_patch)),
          `memory effect ${label}`,
        );
      }
      for (const [index, dream] of view.dreams.entries()) {
        const dreamLabel = `${label} dream ${index + 1}`;
        const priorDreams = view.dreams.slice(0, index);
        assert.deepEqual(
          capture(() => classifyLoopMemoryPatch(baseForView(priorDreams), dream, {
            allowRemove: true,
          })),
          capture(() => reference.classifyLoopMemoryPatch(baseForView(priorDreams), dream, {
            allowRemove: true,
            maxOperations: reference.LOOP_MEMORY_LIMITS.dreamPatchMaxOperations,
          })),
          `dream classification ${dreamLabel}`,
        );
      }
    }

    // Receipt memory effect: the runtime receipt vs the reference fold.
    const receipt = capture(() =>
      deriveCommittedSubmissionView(view, history.rounds, history.directives)
        .effects.memory);
    const referenceEffect = referenceMemoryEffectFor(view);
    assert.deepEqual(receipt, referenceEffect, `receipt memory effect ${label}`);
  }

  // v4.1.7: the one-pass precomputed effects audit/explain consume must equal
  // the per-view receipt effect of the same ROUND (fenced directives are not
  // receipt sources there; their public effect is compared above). A
  // non-composing fold fails closed in both.
  const roundReferences = history.rounds.map(referenceMemoryEffectFor);
  const precomputed = capture(() => committedMemoryEffects(history));
  if (roundReferences.every((effect) => effect.ok)) {
    assert.equal(precomputed.ok, true, "the shared replay composes");
    if (precomputed.ok) {
      history.rounds.forEach((view, index) => {
        assert.deepEqual(
          { ok: true, value: precomputed.value.has(view) ? precomputed.value.get(view) : null },
          roundReferences[index]!,
          `precomputed memory effect round ${view.round}`,
        );
      });
    }
  } else {
    assert.equal(precomputed.ok, false,
      "the shared replay fails closed exactly like the per-view fold");
  }

  const metrics = derivePolicyMetrics(scenario.loopId, history).loopMemory;
  const referenceMetrics = reference.deriveLoopMemoryMetrics(scenario.loopId, history);
  if (scenario.metricsComparison === "flags") {
    // The two documented directive-failure boundary forms may phrase the
    // first failure differently; the completeness flag and every count must
    // still match.
    assert.ok(metrics, "runtime metrics block");
    assert.equal(metrics.projectionIncomplete, referenceMetrics.projectionIncomplete,
      "projectionIncomplete");
    assert.equal(metrics.projectionError === null, referenceMetrics.projectionError === null,
      "projectionError presence");
    const { projectionError: _left, ...actualCounts } = metrics;
    const { projectionError: _right, ...referenceCounts } = referenceMetrics;
    assert.deepEqual(actualCounts, referenceCounts, "metrics counters");
  } else {
    assert.deepEqual(metrics, referenceMetrics, "Loop Memory metrics");
  }
}

describe("v4.1.7 phase 0 — differential history and cognition", () => {
  for (const scenario of historyScenarios()) {
    describe(scenario.name, () => {
      it("resolves the same branch as the 4.1.6 reference", () => {
        compareBranch(scenario);
      });

      it("folds the same memory, effects, metrics and receipts", () => {
        compareMemoryAndEffects(scenario);
      });
    });
  }

  it("is deterministic: the same fixture produces the same canonical output twice", () => {
    for (const scenario of historyScenarios()) {
      assertSnapshotsEqual(
        snapshotOf(scenario),
        snapshotOf(scenario),
        `determinism ${scenario.name}`,
      );
    }
  });

  it("rejects a swapped directive order, a wrong (rN), a dropped governance event and a session-only handle comparison", () => {
    const rollback = historyScenarios().find((item) => item.name === "rollback-fenced")!;
    const base = snapshotOf(rollback);
    const branch = base.branch as { directives: Array<string | null> };
    assert.ok(branch.directives.length >= 2, "fixture has two directives");
    const swapped = structuredClone(base);
    (swapped.branch as { directives: Array<string | null> }).directives.reverse();
    assert.throws(() => assertSnapshotsEqual(swapped, base, "swapped directives"));

    const memory = historyScenarios().find((item) => item.name === "memory-delete-readd")!;
    const memoryBase = snapshotOf(memory);
    const fold = memoryBase.fold as { entries?: Array<{ id: string; round: number }> };
    assert.ok(fold.entries && fold.entries.length > 0, "fixture has memory entries");
    const wrongRound = structuredClone(memoryBase);
    ((wrongRound.fold as { entries: Array<{ round: number }> }).entries[0]!.round) += 1;
    assert.throws(() => assertSnapshotsEqual(wrongRound, memoryBase, "wrong (rN)"));

    const governed = historyScenarios().find((item) => item.name === "retries-and-third-attempt")!;
    const governedBase = snapshotOf(governed);
    const governance = governedBase.governance as unknown[];
    assert.ok(governance.length >= 2, "fixture has governance events");
    const dropped = structuredClone(governedBase);
    (dropped.governance as unknown[]).pop();
    assert.throws(() => assertSnapshotsEqual(dropped, governedBase, "dropped governance"));

    const held: SubmissionHandle = {
      sessionId: "session-a",
      roundId: "loop:x:round:2",
      transactionId: "tx-2",
    };
    const other: SubmissionHandle = {
      sessionId: "session-a",
      roundId: "loop:x:round:3",
      transactionId: "tx-3",
    };
    assert.equal(held.sessionId, other.sessionId, "sessions match");
    assert.notEqual(handleIdentity(held), handleIdentity(other),
      "handle comparison must not stop at sessionId");
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// Crash-window differential (real MCP child processes)
// ═══════════════════════════════════════════════════════════════════════════

interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: number;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}

const CLI_PATH = resolve(dirname(fileURLToPath(import.meta.url)), "..", "cli.js");
const CRASH_HOOK_URL = pathToFileURL(
  resolve(dirname(fileURLToPath(import.meta.url)), "crash-hook.js"),
).href;
const cleanup: string[] = [];

afterEach(() => {
  while (cleanup.length > 0) rmSync(cleanup.pop()!, { recursive: true, force: true });
});

class McpProcess {
  private readonly proc: ChildProcess;
  private readonly rl: Interface;
  private readonly pending = new Map<number, {
    resolve: (response: JsonRpcResponse) => void;
    reject: (error: Error) => void;
  }>();
  private nextId = 1;
  readonly exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;

  constructor(cwd: string, crashMode?: string) {
    const nodeOptions = [process.env.NODE_OPTIONS, `--import=${CRASH_HOOK_URL}`]
      .filter(Boolean)
      .join(" ");
    this.proc = spawn(process.execPath, [CLI_PATH, "mcp"], {
      cwd,
      stdio: ["pipe", "pipe", "pipe"],
      env: {
        ...process.env,
        NODE_OPTIONS: nodeOptions,
        ...(crashMode ? { LOOPFORGE_CRASH_MODE: crashMode } : {}),
      },
    });
    this.exited = new Promise((resolveExit) => {
      this.proc.once("exit", (code, signal) => resolveExit({ code, signal }));
    });
    this.proc.once("exit", (code, signal) => {
      for (const pending of this.pending.values()) {
        pending.reject(new Error(`MCP process exited (${code ?? signal})`));
      }
      this.pending.clear();
    });
    this.rl = createInterface({ input: this.proc.stdout! });
    this.rl.on("line", (line) => {
      try {
        const response = JSON.parse(line) as JsonRpcResponse;
        const pending = this.pending.get(response.id);
        if (!pending) return;
        this.pending.delete(response.id);
        pending.resolve(response);
      } catch {
        // Ignore non-JSON diagnostics on stdout.
      }
    });
  }

  async call(method: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    const id = this.nextId++;
    return new Promise((resolveCall, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Timed out waiting for ${method}`));
      }, 60_000);
      this.pending.set(id, {
        resolve: (response) => {
          clearTimeout(timer);
          if (response.error) reject(new Error(response.error.message));
          else resolveCall(response.result ?? {});
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
      this.proc.stdin!.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  }

  async tool(name: string, args: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    const response = await this.call("tools/call", { name, arguments: args });
    if (response.structuredContent && typeof response.structuredContent === "object") {
      return response.structuredContent as Record<string, unknown>;
    }
    const content = (response.content as Array<Record<string, unknown>> | undefined) ?? [];
    for (const item of content) {
      if (typeof item.text !== "string") continue;
      try {
        const result = JSON.parse(item.text) as Record<string, unknown>;
        if (content.length === 2 && item === content[1]) result.prompt = content[0].text;
        return result;
      } catch {
        // Tool results may also include a human-readable prompt block.
      }
    }
    return response;
  }

  async close(): Promise<void> {
    this.rl.close();
    if (this.proc.exitCode === null && this.proc.signalCode === null) this.proc.kill();
    await this.exited;
  }
}

function git(cwd: string, args: string[]): void {
  const result = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "LoopForge experiment",
      GIT_AUTHOR_EMAIL: "experiment@example.invalid",
      GIT_COMMITTER_NAME: "LoopForge experiment",
      GIT_COMMITTER_EMAIL: "experiment@example.invalid",
    },
  });
  assert.equal(result.status, 0, result.stderr);
}

function workspace(): string {
  const root = mkdtempSync(join(tmpdir(), `loopforge-diff-${randomUUID()}-`));
  cleanup.push(root);
  // A relative marker keeps the two reference workspaces' policy bytes (and
  // therefore the configured-command capability hash) identical.
  writeCommandEvidencePolicy(root, {
    commands: [markerFailingCommand(".never-fail")],
  });
  writeFileSync(join(root, ".gitignore"), ".loopforge/\n");
  git(root, ["init"]);
  git(root, ["add", ".gitignore"]);
  git(root, ["commit", "-m", "differential baseline"]);
  return root;
}

async function initialize(client: McpProcess): Promise<void> {
  await client.call("initialize", {
    protocolVersion: "2024-11-05",
    capabilities: {},
    clientInfo: { name: "history-differential", version: "1" },
  });
}

const roundEvaluation = {
  decision: "continue",
  output_summary: "Differential crash-window round.",
  next_context: "same_invocation",
  memory_patch: { upsert: [], remove: [] },
};

describe("v4.1.7 phase 0 — crash-window differential", () => {
  it("a commit published before the session save resumes to the same history and next prompt", async () => {
    const loopId = "diff-crash-window";
    const referenceRoot = workspace();
    const crashedRoot = workspace();

    // Reference run: start and commit round 1 normally; then have the host
    // declare that invocation lost, which is what a process crash means. The
    // committed state and the context boundary are then identical to the
    // crashed run's, without any crash.
    const referenceClient = new McpProcess(referenceRoot);
    let referencePrompt: string;
    try {
      await initialize(referenceClient);
      const started = await referenceClient.tool("loopforge_start", {
        task: "Validate the crash-window differential.",
        loopId,
      });
      assert.ok(started.submissionHandle, JSON.stringify(started));
      const advanced = await referenceClient.tool("loopforge_next", {
        submissionHandle: started.submissionHandle,
        evaluation: roundEvaluation,
      });
      assert.equal(advanced.round, 2, JSON.stringify(advanced));
      assert.equal(typeof advanced.prompt, "string");
      // The server process's death destroyed the invocation that received the
      // round-2 prompt; the running resume path compiles the reconciled next
      // round as fresh_invocation / invocation_recovery. The comparable clean
      // run is therefore an explicit invocation-loss recompile of the same
      // committed state — never a carry-over of the in-context L1 prompt.
      const recompiled = await referenceClient.tool("loopforge_resume", {
        loopId,
        invocationLost: true,
      });
      assert.equal(recompiled.round, 2, JSON.stringify(recompiled));
      assert.equal(typeof recompiled.prompt, "string");
      referencePrompt = recompiled.prompt as string;
    } finally {
      await referenceClient.close();
    }

    // Crash run: the same operations, but the process dies after the commit
    // is published and before the session document is saved.
    const crashClient = new McpProcess(crashedRoot, "before-session");
    try {
      await initialize(crashClient);
      const started = await crashClient.tool("loopforge_start", {
        task: "Validate the crash-window differential.",
        loopId,
      });
      assert.ok(started.submissionHandle, JSON.stringify(started));
      await assert.rejects(crashClient.tool("loopforge_next", {
        submissionHandle: started.submissionHandle,
        evaluation: roundEvaluation,
      }));
      const exit = await crashClient.exited;
      assert.deepEqual(exit, { code: 86, signal: null });
    } finally {
      await crashClient.close();
    }

    const resumedClient = new McpProcess(crashedRoot);
    try {
      await initialize(resumedClient);
      const resumed = await resumedClient.tool("loopforge_resume", { loopId });
      assert.equal(resumed.round, 2, JSON.stringify(resumed));
      assert.equal(typeof resumed.prompt, "string");
      assert.equal(resumed.prompt, referencePrompt,
        "the next-round prompt after recovery equals the clean invocation-loss run");
    } finally {
      await resumedClient.close();
    }

    const referenceStore = new FileLoopStore(join(referenceRoot, ".loopforge"));
    const crashedStore = new FileLoopStore(join(crashedRoot, ".loopforge"));
    const referenceHistory = buildCommittedHistory(referenceStore.listEntries(loopId));
    const crashedHistory = buildCommittedHistory(crashedStore.listEntries(loopId));
    assert.deepEqual(
      committedFacts(crashedHistory),
      committedFacts(referenceHistory),
      "committed history after recovery equals the clean run",
    );
    assert.equal(crashedHistory.rounds.length, 1, "exactly the committed round");
    assert.equal(crashedHistory.rounds[0]!.attempt, 1);
    assert.equal(crashedHistory.rounds[0]!.action, "continue");
  });
});
