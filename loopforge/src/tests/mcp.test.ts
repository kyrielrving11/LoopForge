/** Tests for MCP server — session lifecycle and tool handlers.
 *
 * Process-inline: handlers are called directly (no stdio).
 * Uses MemoryLoopStore from _helpers.ts; the gate fence regression uses a
 * real FileLoopStore so the production write path is exercised.
 */

import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  MemoryLoopStore,
  installTestCommandProvider,
  criterionClaims,
  withDefaultContract,
  DEFAULT_SUCCESS_CRITERION, itemClaims } from "./_helpers.js";
import { advanceWithHeld } from "./_helpers.js";
import { toolNext } from "./_helpers.js";
import { deriveCriterionId } from "../token-utils.js";
import { FileLoopStore, queryLoopEntries } from "../loop-store.js";
import type { LoopSessionDocument } from "../loop-store.js";
import type { LoopTerminalEvent } from "../protocol.js";
import { GOVERNANCE_EVENT_SCHEMA_VERSION } from "../protocol.js";
import { buildCancelledEvent } from "../governance-events.js";

import { deriveSubGoalId } from "../subgoal-state.js";
import { deriveContractItemIds } from "../token-utils.js";

/** v3.9.4: the real cr-* id of the compiler's default criterion. Contract
 *  declarations may only cite ids the prompt rendered, so fixtures use this
 *  instead of invented text-like ids. */
const DEFAULT_CRITERION_ID = deriveCriterionId(DEFAULT_SUCCESS_CRITERION);

/** v3.8.1: the emerged intake cap (`EMERGED_LIMITS.items`). Spelled out here so
 *  this regression test also compiles against the pre-fix source. */
const EMERGED_CAP = 50;

// ═══════════════════════════════════════════════════════════════════════════
// Helpers
// ═══════════════════════════════════════════════════════════════════════════

/** Build plain agent output. The authoritative report is the structured eval. */
function agentOutput(opts: {
  success?: boolean;
  outcome?: "success" | "partial" | "failed" | "blocked";
  violations?: string[];
  shouldContinue?: boolean;
  body?: string;
}): string {
  return opts.body ?? "## Round Output\n\nAll checks passed.";
}

/** Build agent output without a structured evaluation (triggers stalled internally). */
function agentOutputNoEval(body?: string): string {
  return body ?? "## Round Output\n\nTask done. No eval block here.";
}

/** Build a structured evaluation object for the evaluation parameter of loopforge_next. */
/** v4.0.6 fixture: with an after-capable command configured, a continuing
 *  round must leave an active contract. Non-contract suites use this default
 *  slice so every ordinary continuation satisfies coverage. */
function defaultRoundContract(): SelfEvaluation["round_contract"] {
  const command = getPolicy().evidence.commands.find(
    (candidate) => candidate.enabled &&
      (candidate.phase === "after" || candidate.phase === "both"));
  if (!command) return undefined;
  return {
    work_item: "test slice",
    items: [{ description: "test acceptance condition", verify_with: [command.name] }],
  };
}

function evalParam(opts: {
  success?: boolean;
  outcome?: "success" | "partial" | "failed" | "blocked";
  violations?: string[];
  shouldContinue?: boolean;
  body?: string;
}): SelfEvaluation {
  const outcome = opts.outcome ?? (opts.success ?? true ? "success" : "failed");
  const hasSuccess = outcome === "success";
  const shouldContinue = opts.shouldContinue ?? true;
  return {
    outcome,
    output_summary: opts.body ?? "Completed the task successfully.",
    constraint_violations: opts.violations ?? [],
    should_continue: shouldContinue,
    // Include minimal execution evidence so enforcement gate R3
    // (empty success) doesn't reject valid test rounds.
    execution_report: hasSuccess ? {
      files_changed: ["src/test.ts"],
      claims: criterionClaims([], []),
    } : undefined,
  };
}

import { SessionManager } from "../mcp/session.js";
import { LegacyHistoryError } from "../errors.js";
import { TOOL_HANDLERS, validateToolInput, validateToolOutput } from "../mcp/tools.js";
import { SERVER_INSTRUCTIONS } from "../mcp/server.js";
import { LOST_HANDLE_ROUTING } from "../recovery-guidance.js";
import { resetPolicy, getPolicy, setPolicyForTest, DEFAULT_POLICY } from "../policy.js";
import type { SelfEvaluation } from "../protocol.js";
import {
  ROUND_TRANSACTION_SCHEMA_VERSION,
  RoundTransactionCoordinator,
} from "../round-transaction.js";
import { SessionLeaseConflictError } from "../storage.js";

// ═══════════════════════════════════════════════════════════════════════════
// Tests
// ═══════════════════════════════════════════════════════════════════════════

describe("MCP — loopforge_start", async () => {
  let store: MemoryLoopStore;
  let mgr: SessionManager;

  beforeEach(() => {
    resetPolicy();
    // v3.3: success claims need machine-backed evidence.
    installTestCommandProvider();
    store = new MemoryLoopStore();
    mgr = new SessionManager(store);
  });

  it("returns sessionId + Round 1 prompt (L2 compile)", async () => {
    const result = await TOOL_HANDLERS.loopforge_start(mgr, { task: "Audit ERC20 token" });

    assert.equal(typeof result.sessionId, "string");
    assert.ok((result.sessionId as string).length > 0);
    assert.equal(typeof result.loopId, "string");
    assert.ok((result.loopId as string).length > 0);
    assert.equal(result.round, 1);
    assert.equal(typeof result.prompt, "string");
    assert.ok((result.prompt as string).length > 0);
    assert.ok((result.prompt as string).includes("LoopForge"));
    assert.equal(typeof result.level, "string");
  });

  it("returns the durable loopId with start and next prompts", async () => {
    const start = await TOOL_HANDLERS.loopforge_start(mgr, {
      task: "Keep the durable ID",
      loopId: "durable-id-test",
    });
    assert.equal(start.loopId, "durable-id-test");

    const next = await toolNext(mgr, {
      sessionId: String(start.sessionId),
      submissionHandle: start.submissionHandle,
      evaluation: evalParam({ outcome: "failed", shouldContinue: true }),
    });
    assert.equal(next.loopId, "durable-id-test");
  });

  it("reports a cross-process lease conflict without mislabeling it as policy_invalid", async () => {
    const loopId = "start-lease-conflict";
    const owner = new SessionManager(store);
    const started = await TOOL_HANDLERS.loopforge_start(owner, {
      task: "Keep the existing loop",
      loopId,
    });
    assert.ok(typeof started.sessionId === "string");

    const contender = new SessionManager(store);
    const result = await TOOL_HANDLERS.loopforge_start(contender, {
      task: "Start a competing loop",
      loopId,
    });

    assert.equal(result.error, "lease_conflict");
    assert.match(String(result.errorMessage), /owned by another running LoopForge process/);
    assert.notEqual(result.error, "policy_invalid");
  });
});

describe("MCP — durable gate resolution", async () => {
  it("resolves a persisted gate after the owning process is recreated", async () => {
    resetPolicy();
    // v3.7.1: gates are opt-in; v4.0.9: only an explicit structured
    // GateActionDescriptor opens one.
    setPolicyForTest({ ...DEFAULT_POLICY, gate: { enabled: true } });
    installTestCommandProvider();
    const store = new MemoryLoopStore();
    const first = new SessionManager(store);
    const started = await TOOL_HANDLERS.loopforge_start(first, {
      task: "Review the release workflow",
    });
    const sessionId = String(started.sessionId);
    const loopId = String(store.listLoopIds()[0] ?? "");
    const checked = await TOOL_HANDLERS.loopforge_gate_check(first, {
      submissionHandle: started.submissionHandle,
      action: {
        description: "publish the release to production",
        scope: ["release"],
        effects: ["publish"],
        reversibility: "unknown",
        authorization: "user_required",
      },
    });
    assert.equal(checked.error, undefined);
    const gateId = String(checked.gateId);
    assert.ok(store.entries.some((entry) =>
      entry.task_type === "gate_opened" && entry.gate_id === gateId &&
      entry.gate_structured === true && entry.gate_kind === "user"));

    // Release the first owner's lease, then use a fresh manager as a process
    // restart. The new manager has no in-memory session registry entry.
    first.close();
    const restarted = new SessionManager(store);
    const resolved = await restarted.resolveGate(sessionId, gateId, true, "approved");
    assert.deepEqual(resolved, {
      sessionId,
      loopId,
      gateId,
      approved: true,
    });
    const decision = store.entries.find((entry) => entry.task_type === "gate_decision");
    assert.ok(decision);
    assert.equal(decision?.loop_id, loopId);
    assert.equal((decision?.loop_lineage as Record<string, unknown>)?.round, 1);
    restarted.close();
    resetPolicy();
  });

  it("an explicit GateActionDescriptor still opens and resolves a gate", async () => {
    resetPolicy();
    setPolicyForTest({ ...DEFAULT_POLICY, gate: { enabled: true } });
    installTestCommandProvider();
    const store = new MemoryLoopStore();
    const mgr = new SessionManager(store);
    const started = await TOOL_HANDLERS.loopforge_start(mgr, {
      task: "Ship the release",
    });
    const checked = await TOOL_HANDLERS.loopforge_gate_check(mgr, {
      submissionHandle: started.submissionHandle,
      action: {
        description: "Publish the release",
        scope: ["release"],
        effects: ["publish"],
        reversibility: "unknown",
        authorization: "user_required",
      },
    });
    assert.equal(checked.error, undefined);
    const gateId = String(checked.gateId);
    assert.ok(store.entries.some((entry) =>
      entry.task_type === "gate_opened" && entry.gate_id === gateId &&
      entry.gate_structured === true && entry.gate_kind === "user"));

    const resolved = await TOOL_HANDLERS.loopforge_gate_resolve(mgr, {
      sessionId: started.sessionId,
      gateId,
      approved: true,
      note: "operator approved",
    });
    assert.equal(resolved.error, undefined);
    assert.ok(store.entries.some((entry) =>
      entry.task_type === "gate_decision" && entry.gate_id === gateId &&
      entry.approved === true));
    mgr.close();
    resetPolicy();
  });

  it("resolves an in-process structured gate against a fenced file store", async () => {
    resetPolicy();
    setPolicyForTest({ ...DEFAULT_POLICY, gate: { enabled: true } });
    installTestCommandProvider();
    const dir = mkdtempSync(join(tmpdir(), "loopforge-gate-fence-"));
    const store = new FileLoopStore(dir);
    const mgr = new SessionManager(store);
    try {
      const started = await TOOL_HANDLERS.loopforge_start(mgr, {
        task: "Ship the release",
      });
      const checked = await TOOL_HANDLERS.loopforge_gate_check(mgr, {
        submissionHandle: started.submissionHandle,
        action: {
          description: "Publish the release",
          scope: ["release"],
          effects: ["publish"],
          reversibility: "unknown",
          authorization: "user_required",
        },
      });
      assert.equal(checked.error, undefined);
      const gateId = String(checked.gateId);

      const resolved = await TOOL_HANDLERS.loopforge_gate_resolve(mgr, {
        sessionId: started.sessionId,
        gateId,
        approved: true,
        note: "operator approved",
      });
      assert.equal(resolved.error, undefined, JSON.stringify(resolved));
      assert.ok(store.listEntries(String(started.loopId)).some((entry) =>
        entry.task_type === "gate_decision" && entry.gate_id === gateId &&
        entry.approved === true));
    } finally {
      mgr.close();
      rmSync(dir, { recursive: true, force: true });
      resetPolicy();
    }
  });
});

describe("v4.0.9 — invalid governance projections", async () => {
  it("keeps session identity and never aborts the loop listing", async () => {
    resetPolicy();
    installTestCommandProvider();
    const dir = mkdtempSync(join(tmpdir(), "loopforge-gov-invalid-"));
    const store = new FileLoopStore(dir);
    const mgr = new SessionManager(store);
    try {
      const first = await TOOL_HANDLERS.loopforge_start(mgr, { task: "First loop" });
      const second = await TOOL_HANDLERS.loopforge_start(mgr, { task: "Second loop" });
      const firstLoopId = String(first.loopId);
      const secondLoopId = String(second.loopId);

      // An unsupported schema becomes an explicit unavailable entry, so the
      // projection is invalid without the store reader throwing.
      const firstGovernanceDir = join(store.loopDir(firstLoopId), "governance");
      mkdirSync(firstGovernanceDir, { recursive: true });
      writeFileSync(join(firstGovernanceDir, `evt-${"0".repeat(24)}.json`), JSON.stringify({
        schemaVersion: 99,
        loopId: firstLoopId,
        event: {},
      }), "utf8");

      // A malformed current-schema document makes the store reader throw.
      const secondGovernanceDir = join(store.loopDir(secondLoopId), "governance");
      mkdirSync(secondGovernanceDir, { recursive: true });
      writeFileSync(join(secondGovernanceDir, `evt-${"1".repeat(24)}.json`), JSON.stringify({
        schemaVersion: GOVERNANCE_EVENT_SCHEMA_VERSION,
        loopId: secondLoopId,
        event: { kind: "cancelled", loopId: secondLoopId },
      }), "utf8");

      const next = await toolNext(mgr, {
        sessionId: first.sessionId,
        submissionHandle: first.submissionHandle,
        evaluation: evalParam({ outcome: "partial", shouldContinue: true }),
      });
      assert.equal(next.error, "projection_incomplete");
      assert.equal(next.sessionId, first.sessionId,
        "a projection failure must still identify the held session");

      const listed = mgr.list();
      assert.equal(listed.find((entry) => entry.loopId === firstLoopId)?.status, "stalled");
      assert.equal(listed.find((entry) => entry.loopId === secondLoopId)?.status, "stalled",
        "one unreadable loop must not abort the listing");
    } finally {
      mgr.close();
      rmSync(dir, { recursive: true, force: true });
      resetPolicy();
    }
  });
});

describe("v4.0.9 — a committed terminal event is authoritative over a running session", async () => {
  async function terminalCrashWindow(): Promise<{
    store: MemoryLoopStore;
    mgr: SessionManager;
    sessionId: string;
    loopId: string;
    handle: unknown;
  }> {
    resetPolicy();
    installTestCommandProvider();
    const store = new MemoryLoopStore();
    const mgr = new SessionManager(store);
    const started = await TOOL_HANDLERS.loopforge_start(mgr, {
      task: "Terminal crash window",
    });
    const sessionId = String(started.sessionId);
    const session = mgr.get(sessionId)!;
    const loopId = session.loopId;
    const snapshot = session.roundSnapshot;
    const written = store.appendGovernanceEvent({
      schemaVersion: GOVERNANCE_EVENT_SCHEMA_VERSION,
      loopId,
      event: buildCancelledEvent({
        loopId,
        branchId: snapshot?.branchId ?? `loop:${loopId}:branch:root`,
        round: snapshot?.round ?? session.currentRound,
        attempt: snapshot?.attempt ?? 1,
        transactionId: snapshot?.transactionId ?? null,
        sessionId,
      }),
    }, { fence: session.leaseToken! });
    assert.equal(written.status, "appended");
    return {
      store,
      mgr,
      sessionId,
      loopId,
      handle: started.submissionHandle,
    };
  }

  it("a submission after the terminal event commits no round", async () => {
    const { store, mgr, sessionId, handle } = await terminalCrashWindow();
    const roundsBefore = store.rounds.size;
    const entriesBefore = store.entries.length;

    const result = await toolNext(mgr, {
      sessionId,
      submissionHandle: handle,
      evaluation: evalParam({ outcome: "partial", shouldContinue: true }),
    });
    assert.equal(result.prompt ?? null, null, JSON.stringify(result));
    assert.equal(result.stopReason, "cancelled",
      "the committed terminal event supplies the reason");
    assert.equal(store.rounds.size, roundsBefore, "no round document is written");
    assert.equal(store.entries.length, entriesBefore, "no feedback entry is written");
    mgr.close();
    resetPolicy();
  });

  it("autoResumeAll does not revive the terminal loop", async () => {
    const { store, mgr, loopId, sessionId } = await terminalCrashWindow();
    // Release the lease; the session document still says "running", exactly
    // like a crash between the event write and the stopped session save.
    mgr.close();

    const restarted = new SessionManager(store);
    assert.equal(restarted.autoResumeAll(), 0,
      "a runnable session must not be reconstructed over a terminal event");
    assert.equal(restarted.get(sessionId), undefined);
    const resumed = await restarted.resume(loopId);
    assert.equal(resumed?.stopReason, "cancelled",
      "resume reports the committed terminal cause");
    restarted.close();
    resetPolicy();
  });
});

describe("MCP — multi-round lifecycle", async () => {
  let store: MemoryLoopStore;
  let mgr: SessionManager;

  beforeEach(() => {
    resetPolicy();
    // v3.3: success claims need machine-backed evidence.
    installTestCommandProvider();
    store = new MemoryLoopStore();
    mgr = new SessionManager(store);
  });

  it("start → next × 3 → completed", async () => {
    // Round 1
    const start = await TOOL_HANDLERS.loopforge_start(mgr, {
      task: "Audit ERC20",
      maxRounds: 20,
    });
    const sessionId = String(start.sessionId);

    // Round 1 → 2 (ascending success trajectory avoids breaker)
    const r1 = await toolNext(mgr, {
      sessionId,
      submissionHandle: start.submissionHandle,
      output: agentOutput({ outcome: "failed", violations: ["missed check"], shouldContinue: true }),
      evaluation: evalParam({ outcome: "failed", violations: ["missed check"], shouldContinue: true }),
    });
    assert.equal(r1.stopReason, undefined, "round 2 should not stop");
    assert.equal(r1.round, 2);
    assert.ok(typeof r1.prompt === "string");

    // Round 2 → 3 (agentSuccessClaim true)
    const r2 = await toolNext(mgr, {
      sessionId,
      submissionHandle: r1.submissionHandle,
      output: agentOutput({ outcome: "partial", shouldContinue: true }),
      evaluation: evalParam({ outcome: "partial", shouldContinue: true }),
    });
    assert.equal(r2.stopReason, undefined, "round 3 should not stop");
    assert.equal(r2.round, 3);

    // Round 3 → stop (should_continue: false)
    const r3 = await toolNext(mgr, {
      sessionId,
      submissionHandle: r2.submissionHandle,
      output: agentOutput({ outcome: "success", shouldContinue: false }),
      evaluation: evalParam({ outcome: "success", shouldContinue: false }),
    });
    assert.equal(r3.prompt, null);
    assert.equal(r3.stopReason, "completed");
    assert.equal(r3.round, 3);
  });

  it("next without structured evaluation → input error", async () => {
    const start = await TOOL_HANDLERS.loopforge_start(mgr, { task: "Test stalled" });
    const sessionId = String(start.sessionId);

    const result = await toolNext(mgr, {
      sessionId,
      submissionHandle: start.submissionHandle,
      output: agentOutputNoEval(),
    });

    assert.equal(result.error, "evaluation_invalid");
    assert.deepEqual((result.details as Record<string, unknown>).missing, ["evaluation"]);
  });

  it("rejects malformed core fields without consuming the round", async () => {
    const start = await TOOL_HANDLERS.loopforge_start(mgr, { task: "Core validation" });
    const entriesBefore = store.listEntries().length;
    const result = await toolNext(mgr, {
      sessionId: start.sessionId,
      submissionHandle: start.submissionHandle,
      evaluation: {
        outcome: "maybe",
        output_summary: "invalid core types",
        constraint_violations: ["valid", 42],
        should_continue: true,
      },
    });
    assert.equal(result.error, "evaluation_invalid");
    assert.deepEqual(
      (result.details as { invalid: Array<{ field: string }> }).invalid.map((item) => item.field),
      ["outcome", "constraint_violations"],
    );
    const status = mgr.get(String(start.sessionId));
    assert.equal(status?.status, "running");
    assert.equal(status?.currentRound, 1);
    // v3.7: an invalid evaluation returns BEFORE the gates and must write
    // nothing — no vault/session entry, no metrics, no rejection state.
    assert.equal(store.listEntries().length, entriesBefore,
      "invalid evaluation must not append any vault/session entry");
    assert.equal(status?.consecutiveRejections, 0, "no rejection state");
    assert.equal(status?.roundSnapshot?.roundId, (start.submissionHandle as { roundId?: string } | null)?.roundId, "round not consumed");
  });

  it("normalizes malformed optional fields instead of rejecting the round", async () => {
    const start = await TOOL_HANDLERS.loopforge_start(mgr, { task: "Optional validation" });
    const result = await toolNext(mgr, {
      sessionId: start.sessionId,
      submissionHandle: start.submissionHandle,
      evaluation: {
        outcome: "failed",
        output_summary: "core report is valid",
        constraint_violations: [],
        should_continue: true,
        blocker: ["invalid optional value"],
      },
    });
    assert.equal(result.error, undefined);
    assert.equal(result.round, 2);
  });

  it("v4.1.1: applies a committed memory_patch and reports its effect", async () => {
    const start = await TOOL_HANDLERS.loopforge_start(mgr, { task: "Loop memory" });
    const sessionId = String(start.sessionId);
    const result = await toolNext(mgr, {
      sessionId,
      submissionHandle: start.submissionHandle,
      evaluation: {
        ...evalParam({ outcome: "failed", shouldContinue: true }),
        memory_patch: {
          upsert: [{ id: "plan", text: "keep the parser first" }],
        },
      },
    });
    assert.equal(result.error, undefined);
    assert.match(String(result.prompt), /- \[plan\] keep the parser first/);
    assert.match(String(result.prompt), /1 entries · /);
    const receipt = result.submission_receipt as {
      effects?: { memory?: unknown };
    } | undefined;
    assert.deepEqual(receipt?.effects?.memory, {
      upserted: 1,
      removed: 0,
      entries_after: 1,
      chars_after: "keep the parser first".length,
    });
  });

  it("v4.1.1: rejects a malformed memory_patch with zero side effects", async () => {
    const start = await TOOL_HANDLERS.loopforge_start(mgr, { task: "Bad memory" });
    const sessionId = String(start.sessionId);
    const roundBefore = mgr.get(sessionId)?.currentRound;
    const entriesBefore = store.listEntries().length;
    const rejected = await toolNext(mgr, {
      sessionId,
      submissionHandle: start.submissionHandle,
      evaluation: {
        ...evalParam({ outcome: "failed", shouldContinue: true }),
        memory_patch: { upsert: [{ id: "BAD ID", text: "x" }] },
      },
    });
    assert.equal(rejected.error, "evaluation_invalid");
    const details = rejected.details as {
      memory_errors?: Array<{ code: string }>;
    } | undefined;
    assert.equal(details?.memory_errors?.[0]?.code, "invalid_id");
    assert.equal(mgr.get(sessionId)?.currentRound, roundBefore, "no round advance");
    assert.equal(store.listEntries().length, entriesBefore, "no vault write");
    // The same handle still submits a corrected patch.
    const accepted = await toolNext(mgr, {
      sessionId,
      submissionHandle: start.submissionHandle,
      evaluation: {
        ...evalParam({ outcome: "failed", shouldContinue: true }),
        memory_patch: { upsert: [{ id: "plan", text: "fixed" }] },
      },
    });
    assert.equal(accepted.error, undefined);
    assert.equal(accepted.round, 2);
    assert.match(String(accepted.prompt), /- \[plan\] fixed/);
  });

  it("v4.1.1: context_request opens the next round in fresh context", async () => {
    const start = await TOOL_HANDLERS.loopforge_start(mgr, { task: "Fresh request" });
    const sessionId = String(start.sessionId);
    const continued = await toolNext(mgr, {
      sessionId,
      submissionHandle: start.submissionHandle,
      evaluation: {
        ...evalParam({ outcome: "failed", shouldContinue: true }),
        context_request: "fresh_invocation",
      },
    });
    assert.equal(continued.error, undefined);
    assert.equal(continued.round, 2);
    assert.equal(continued.contextMode, "fresh_invocation");
    assert.equal(continued.contextReason, "agent_requested");
    assert.equal(continued.level, "l2");
    assert.match(String(continued.prompt),
      /Invocation: started round 2; 1 round\(s\) so far/);
  });

  it("v4.1.1: context_request on a stopping or invalid evaluation is refused", async () => {
    const start = await TOOL_HANDLERS.loopforge_start(mgr, { task: "Bad request" });
    const sessionId = String(start.sessionId);
    const roundBefore = mgr.get(sessionId)?.currentRound;
    const entriesBefore = store.listEntries().length;
    const stopping = await toolNext(mgr, {
      sessionId,
      submissionHandle: start.submissionHandle,
      evaluation: {
        ...evalParam({ outcome: "success", shouldContinue: false }),
        context_request: "fresh_invocation",
      },
    });
    assert.equal(stopping.error, "evaluation_invalid");
    const invalid = await toolNext(mgr, {
      sessionId,
      submissionHandle: start.submissionHandle,
      evaluation: {
        ...evalParam({ outcome: "failed", shouldContinue: true }),
        context_request: "continue",
      },
    });
    assert.equal(invalid.error, "evaluation_invalid");
    assert.equal(mgr.get(sessionId)?.currentRound, roundBefore);
    assert.equal(store.listEntries().length, entriesBefore, "no vault write");
  });

  it("3 consecutive success=false rounds continue normally (no false-positive circuit breaker)", async () => {
    const start = await TOOL_HANDLERS.loopforge_start(mgr, {
      task: "Long task — not done yet",
      maxRounds: 20,
    });
    const sessionId = String(start.sessionId);

    // 3 rounds of honest success=false (task not done, still making progress).
    // The old binary-success circuit breaker would have killed the loop here.
    // The new progress-based enforcement correctly lets it continue.
    let submissionHandle = start.submissionHandle;
    for (let i = 0; i < 2; i++) {
      const advanced = await toolNext(mgr, {
        sessionId,
        submissionHandle,
        output: agentOutput({ outcome: "failed", shouldContinue: true }),
        evaluation: evalParam({ outcome: "failed", shouldContinue: true }),
      });
      submissionHandle = advanced.submissionHandle;
    }
    const r3 = await toolNext(mgr, {
      sessionId,
      submissionHandle,
      output: agentOutput({ outcome: "failed", shouldContinue: true }),
      evaluation: evalParam({ outcome: "failed", shouldContinue: true }),
    });

    // Loop continues — no false-positive circuit breaker.
    assert.equal(r3.stopReason, undefined);
    assert.ok(typeof r3.prompt === "string" && r3.prompt.length > 50,
      "Loop should continue with next prompt, not be killed by circuit breaker");
  });

  it("next at maxRounds stops", async () => {
    const start = await TOOL_HANDLERS.loopforge_start(mgr, {
      task: "Short loop",
      maxRounds: 2,
    });
    const sessionId = String(start.sessionId);

    // Round 1 → 2 (use ascending successes to avoid breaker)
    const r1 = await toolNext(mgr, {
      sessionId,
      submissionHandle: start.submissionHandle,
      output: agentOutput({ outcome: "failed", violations: ["x"], shouldContinue: true }),
      evaluation: evalParam({ outcome: "failed", violations: ["x"], shouldContinue: true }),
    });
    assert.equal(r1.stopReason, undefined);

    // Round 2 → stop (maxRounds reached)
    const r2 = await TOOL_HANDLERS.loopforge_next(mgr, {
      sessionId,
      submissionHandle: r1.submissionHandle,
      output: agentOutput({ outcome: "partial", shouldContinue: true }),
      evaluation: evalParam({ outcome: "partial", shouldContinue: true }),
    });
    assert.equal(r2.error, undefined);
    assert.equal(r2.prompt, null);
    assert.equal(r2.stopReason, "max_rounds");
    assert.equal(r2.round, 2);
  });

  // ── New: evaluation parameter tests ──────────────────────────────────

  it("next with evaluation parameter (no output) → advances normally", async () => {
    const start = await TOOL_HANDLERS.loopforge_start(mgr, { task: "Eval param test" });
    const sessionId = String(start.sessionId);

    const r1 = await toolNext(mgr, {
      sessionId,
      submissionHandle: start.submissionHandle,
      evaluation: evalParam({ outcome: "partial", shouldContinue: true }),
    });
    assert.equal(r1.stopReason, undefined, "should advance without output");
    assert.equal(r1.round, 2);
    assert.ok(typeof r1.prompt === "string");
  });

  it("next with evaluation parameter + output → advances normally", async () => {
    const start = await TOOL_HANDLERS.loopforge_start(mgr, { task: "Both sources test" });
    const sessionId = String(start.sessionId);

    const r1 = await toolNext(mgr, {
      sessionId,
      submissionHandle: start.submissionHandle,
      output: "Some raw output text without eval block",
      evaluation: evalParam({ outcome: "failed", violations: ["v1"], shouldContinue: true }),
    });
    assert.equal(r1.stopReason, undefined);
    assert.equal(r1.round, 2);
  });

  it("next with evaluation → completed when shouldContinue=false", async () => {
    const start = await TOOL_HANDLERS.loopforge_start(mgr, { task: "Eval complete test" });
    const sessionId = String(start.sessionId);

    const r1 = await toolNext(mgr, {
      sessionId,
      submissionHandle: start.submissionHandle,
      evaluation: evalParam({ outcome: "success", shouldContinue: false }),
    });
    assert.equal(r1.prompt, null);
    assert.equal(r1.stopReason, "completed");
  });

  it("next without structured evaluation returns a format error", async () => {
    const start = await TOOL_HANDLERS.loopforge_start(mgr, { task: "No eval stall" });
    const sessionId = String(start.sessionId);

    const result = await toolNext(mgr, {
      sessionId,
      submissionHandle: start.submissionHandle,
      output: agentOutputNoEval("Just some text without any eval"),
    });
    assert.equal(result.error, "evaluation_invalid");
  });

  it("next with evaluation parameter (multi-round with discoveries)", async () => {
    const start = await TOOL_HANDLERS.loopforge_start(mgr, { task: "Multi-round eval test" });
    const sessionId = String(start.sessionId);

    // Round 1 → 2 with discovered constraints
    const r1 = await toolNext(mgr, {
      sessionId,
      submissionHandle: start.submissionHandle,
      evaluation: {
        outcome: "failed",
        output_summary: "Found 2 reentrancy bugs, fixed 1.",
        constraint_violations: [],
        should_continue: true,
        discovered_constraints: ["All external calls must use SafeERC20"],
        execution_report: {
          files_changed: ["Token.sol"],

          claims: criterionClaims(["Reentrancy guard added to withdraw()"], ["Reentrancy guard for deposit()", "Access control audit"]),
        },
      },
    });
    assert.equal(r1.stopReason, undefined);

    // Round 2 → stop (v1.17: must include execution_report for success=true)
    const r2 = await toolNext(mgr, {
      sessionId,
      submissionHandle: r1.submissionHandle,
      evaluation: {
        outcome: "success",
        output_summary: "All reentrancy bugs fixed. 24/24 tests pass.",
        constraint_violations: [],
        should_continue: false,
        execution_report: {
          files_changed: ["Token.sol"],

          claims: criterionClaims(["Reentrancy guard for deposit()", "Access control audit"], []),
        },
      },
    });
    assert.equal(r2.prompt, null);
    assert.equal(r2.stopReason, "completed");
  });

  it("a rejected format submission can be corrected with the same submissionHandle", async () => {
    const start = await TOOL_HANDLERS.loopforge_start(mgr, { task: "Test format recovery" });
    const sessionId = String(start.sessionId);

    const invalid = await toolNext(mgr, {
      sessionId,
      submissionHandle: start.submissionHandle,
      output: agentOutputNoEval("Round output without an eval block."),
    });
    assert.equal(invalid.error, "evaluation_invalid");

    // Corrected submission against the SAME session and round.
    const recovered = await toolNext(mgr, {
      sessionId,
      submissionHandle: start.submissionHandle,
      evaluation: evalParam({ outcome: "failed", shouldContinue: true }),
    });
    assert.notEqual(recovered.stopReason, "stalled",
      "the corrected resubmission must be processed normally");
    assert.notEqual(recovered.stopReason, "session_not_found");
    assert.equal(recovered.round, 2, "the round must advance after recovery");
    assert.ok(typeof recovered.prompt === "string" && recovered.prompt.length > 0,
      "round 2 must compile after the stalled session recovers");
  });

  it("a persistent recurring-violation offender terminates (v3.3.1 R6 ladder)", async () => {
    // Regression: R2 rejected on every occurrence and R6 (the generic
    // max-rejections ladder) sat after it in the priority array — R6 only
    // ran when no rule fired, so a repeat offender was rejected forever.
    // The un-laddered rules now escalate on the session's per-check
    // consecutive-rejection count: reject, reject, terminate.
    const start = await TOOL_HANDLERS.loopforge_start(mgr, { task: "Audit ERC20", maxRounds: 20 });
    const sessionId = String(start.sessionId);
    assert.equal(start.contextMode, "fresh_invocation");
    assert.equal(start.contextReason, "first_round");
    const violationEval = (round: number, summary: string): Record<string, unknown> => ({
      outcome: "failed",
      output_summary: summary,
      should_continue: true,
      constraint_violations: ["Violate X"],
      execution_report: {
        files_changed: [`src/r${round}.ts`],

        claims: criterionClaims([], ["Complete the task"]),
      },
    });

    // Rounds 1–2 commit (recurring detection needs a 3-round window).
    let last = await toolNext(mgr, {
      sessionId,
      submissionHandle: start.submissionHandle,
      evaluation: violationEval(1, "Did round-one work"),
    });
    assert.ok(!last.enforcementAction || last.enforcementAction === "accept",
      "round 1 must advance");
    last = await toolNext(mgr, {
      sessionId,
      submissionHandle: last.submissionHandle,
      evaluation: violationEval(2, "Did round-two work"),
    });
    assert.ok(!last.enforcementAction || last.enforcementAction === "accept",
      "round 2 must advance");
    assert.equal(last.contextMode, "same_invocation");
    assert.equal(last.contextReason, "agent_continuation");

    // Submission 3: same violation again → R2 fires (first occurrence).
    last = await toolNext(mgr, {
      sessionId,
      submissionHandle: last.submissionHandle,
      evaluation: violationEval(3, "Repeated the same violating work"),
    });
    assert.equal(last.enforcementAction, "reject",
      "the first recurring-violation occurrence must reject");
    assert.equal(last.contextMode, "same_round_retry");
    assert.equal(last.contextReason, "enforcement_retry");
    assert.ok(!String(last.prompt ?? "").includes("Working Memory (Agent reports are claims"));
    // Submission 4: second consecutive same-check rejection.
    last = await toolNext(mgr, {
      sessionId,
      submissionHandle: last.submissionHandle,
      evaluation: violationEval(4, "Repeated the same violating work again"),
    });
    assert.equal(last.enforcementAction, "reject",
      "the second recurring-violation occurrence must reject");
    // Submission 5: third consecutive same-check rejection → terminate.
    last = await toolNext(mgr, {
      sessionId,
      submissionHandle: last.submissionHandle,
      evaluation: violationEval(5, "Still repeating the same violating work"),
    });
    assert.equal(last.enforcementAction, "terminate",
      "the third recurring-violation occurrence must terminate the loop");
    assert.equal(last.stopReason, "enforcement_terminated");
  });
});

describe("MCP — session persistence (save / resume)", async () => {
  let store: MemoryLoopStore;
  let mgr: SessionManager;

  beforeEach(() => {
    resetPolicy();
    // v3.3: success claims need machine-backed evidence.
    installTestCommandProvider();
    store = new MemoryLoopStore();
    mgr = new SessionManager(store);
  });

  it("create() persists session to vault as session_state entry", async () => {
    const r1 = await mgr.create({ task: "Test task", loopId: "persist-test" });
    assert.ok(r1.prompt !== null);

    const entries = queryLoopEntries(store, "persist-test", { prefix: "loop:persist-test:session" });
    const sessionEntry = entries.find((e) => e.task_type === "session_state");
    assert.ok(sessionEntry !== undefined);
    assert.equal(sessionEntry!.loop_id, "persist-test");
    const lineage = sessionEntry!.loop_lineage as Record<string, unknown>;
    assert.equal(lineage.current_round, 1);
    assert.equal(lineage.status, "running");
  });

  it("advance() updates session_state after each round", async () => {
    const r1 = await mgr.create({ task: "Test task", loopId: "advance-persist" });
    const sessionId = r1.sessionId;

    // Advance round 1 → compiles round 2
    const r2 = await advanceWithHeld(mgr, sessionId, agentOutput({
      outcome: "failed", shouldContinue: true,
    }), evalParam({ outcome: "failed", shouldContinue: true }));
    assert.ok(r2.prompt !== null);
    assert.equal(r2.round, 2);

    const entries = queryLoopEntries(store, "advance-persist", { prefix: "loop:advance-persist:session" });
    const sessionEntry = entries.find((e) => e.task_type === "session_state");
    assert.ok(sessionEntry !== undefined);
    const lineage = sessionEntry!.loop_lineage as Record<string, unknown>;
    assert.equal(lineage.current_round, 2);
    assert.equal("success_trajectory" in lineage, false,
      "the trajectory is derived from committed rounds, not persisted");
  });

  it("advance() saves stopped status when completed", async () => {
    const r1 = await mgr.create({ task: "Test task", loopId: "complete-persist" });
    const sessionId = r1.sessionId;

    await advanceWithHeld(mgr, sessionId, agentOutput({
      outcome: "success", shouldContinue: false,
    }), evalParam({ outcome: "success", shouldContinue: false }));

    const entries = queryLoopEntries(store, "complete-persist", { prefix: "loop:complete-persist:session" });
    const sessionEntry = entries.find((e) => e.task_type === "session_state");
    assert.ok(sessionEntry !== undefined);
    const lineage = sessionEntry!.loop_lineage as Record<string, unknown>;
    assert.equal(lineage.status, "stopped");
  });

  it("advance() leaves the session running when evaluation is absent", async () => {
    const r1 = await mgr.create({ task: "Test task", loopId: "stall-persist" });
    const sessionId = r1.sessionId;
    const beforeEntries = JSON.stringify(store.listEntries("stall-persist"));
    const beforeMetrics = JSON.stringify(mgr.getPolicyMetrics("stall-persist"));
    const beforeRoundDocuments = store.rounds.size;

    const invalid = await advanceWithHeld(mgr, sessionId, agentOutputNoEval("Just some text"));
    assert.equal(invalid.submissionError?.code, "evaluation_invalid");
    assert.equal(JSON.stringify(store.listEntries("stall-persist")), beforeEntries,
      "format errors must not save session or vault state");
    assert.equal(JSON.stringify(mgr.getPolicyMetrics("stall-persist")), beforeMetrics,
      "format errors must not affect metrics");
    assert.equal(store.rounds.size, beforeRoundDocuments,
      "format errors must not create a round document");

    const entries = queryLoopEntries(store, "stall-persist", { prefix: "loop:stall-persist:session" });
    const sessionEntry = entries.find((e) => e.task_type === "session_state");
    assert.ok(sessionEntry !== undefined);
    const lineage = sessionEntry!.loop_lineage as Record<string, unknown>;
    assert.equal(lineage.status, "running");
  });

  it("resume() returns prompt for next round after create", async () => {
    // Create session → simulates process dying after round 1 compile
    const r1 = await mgr.create({ task: "Test task", loopId: "resume-after-create" });
    assert.ok(r1.prompt !== null);

    // New SessionManager (simulating process restart)
    mgr.close();
    const mgr2 = new SessionManager(store);
    const resumed = await mgr2.resume("resume-after-create");
    assert.ok(resumed !== null, "resume should return a result");
    assert.ok(resumed!.prompt !== null, "resume should return a compiled prompt");
    assert.equal(resumed!.round, 1, "should compile round 1 again");
  });

  it("resume() recovers mid-loop state after advance", async () => {
    // Create and advance one round → simulates process dying after round 2 compile
    const r1 = await mgr.create({ task: "Test task", loopId: "resume-mid" });
    const r2 = await advanceWithHeld(mgr, r1.sessionId, agentOutput({
      outcome: "partial", shouldContinue: true,
    }), evalParam({ outcome: "partial", shouldContinue: true }));
    assert.equal(r2.round, 2);
    assert.ok(r2.prompt !== null);

    // New SessionManager (process restart)
    mgr.close();
    const mgr2 = new SessionManager(store);
    const resumed = await mgr2.resume("resume-mid");
    assert.ok(resumed !== null);
    assert.equal(resumed!.round, 2, "should pick up at round 2");
    assert.ok(resumed!.prompt !== null);
    assert.ok(resumed!.prompt!.length > 0);
  });

  it("resume() recompiles the same prompt when the held prompt is lost", async () => {
    const loopId = "resume-recompile";
    const r1 = await mgr.create({ task: "Test task", loopId });
    const r2 = await advanceWithHeld(mgr, r1.sessionId, agentOutput({
      outcome: "failed", shouldContinue: true,
    }), evalParam({ outcome: "failed", shouldContinue: true }));
    assert.equal(r2.level, "l1",
      "machine command activity keeps a failed round at normal density");
    assert.ok(r2.prompt);

    // Simulate a restart that lost the held prompt: the session document is
    // durable, but the prompt is absent, so resume must recompile from the
    // committed history.
    const doc = store.readSession(loopId);
    assert.ok(doc);
    const lineage = doc!.entry.loop_lineage as Record<string, unknown>;
    store.writeSession(loopId, {
      ...doc!,
      entry: {
        ...doc!.entry,
        loop_lineage: { ...lineage, current_prompt: null },
      },
    });

    mgr.close();
    const mgr2 = new SessionManager(store);
    const resumed = await mgr2.resume(loopId);
    assert.ok(resumed?.prompt);
    assert.equal(resumed!.level, r2.level);
    assert.equal(resumed!.prompt, r2.prompt,
      "the same committed history must compile the same prompt");
  });

  it("resume() returns stopped result for completed loop", async () => {
    const r1 = await mgr.create({ task: "Test task", loopId: "resume-done" });
    await advanceWithHeld(mgr, r1.sessionId, agentOutput({
      outcome: "success", shouldContinue: false,
    }), evalParam({ outcome: "success", shouldContinue: false }));

    const mgr2 = new SessionManager(store);
    const resumed = await mgr2.resume("resume-done");
    assert.ok(resumed !== null);
    assert.equal(resumed!.prompt, null);
    assert.equal(resumed!.sessionStatus, "stopped");
    assert.equal(resumed!.stopReason, "completed");
    // The resume terminal path uses the SAME three fact blocks as a live stop.
    assert.ok(String(resumed!.stopDetail).includes("Agent report"));
    assert.ok(String(resumed!.stopDetail).includes("LoopForge decision"));
    assert.ok(String(resumed!.stopDetail).includes("Machine evidence"));
    assert.ok(String(resumed!.stopDetail).includes("loop_stop_reason: completed"));
  });

  it("v4.0.4: live and crash-recovered stops render the same terminal facts", async () => {
    const loopId = "crash-stop-parity";
    const started = await mgr.create({ task: "Crash parity", loopId });
    const held = mgr.get(started.sessionId)?.roundSnapshot;
    assert.ok(held, "a prepared round must hold its snapshot");
    const live = await advanceWithHeld(
      mgr,
      started.sessionId,
      agentOutput({ outcome: "success", shouldContinue: false }),
      evalParam({ outcome: "success", shouldContinue: false }),
    );
    assert.equal(live.stopReason, "completed");
    assert.ok(String(live.stopDetail).includes("loop_stop_reason: completed"));
    assert.ok(String(live.stopDetail).includes("Machine evidence"));

    // Simulate the crash window: the round committed, but the session document
    // still points at the pre-commit held snapshot and still says "running".
    const doc = store.readSession(loopId);
    assert.ok(doc);
    const lineage = doc!.entry.loop_lineage as Record<string, unknown>;
    store.writeSession(loopId, {
      ...doc!,
      entry: {
        ...doc!.entry,
        loop_lineage: {
          ...lineage,
          status: "running",
          current_round: 1,
          round_snapshot: held,
        },
      },
    });
    mgr.close();
    const mgr2 = new SessionManager(store);
    const crash = await mgr2.resume(loopId);
    assert.ok(crash);
    assert.equal(crash!.stopReason, live.stopReason);
    assert.equal(crash!.stopDetail, live.stopDetail,
      "the same committed fact must render identically on both paths");
    assert.ok(crash!.submission_receipt);
    assert.equal(
      crash!.submission_receipt!.loop_stop_reason,
      live.submission_receipt!.loop_stop_reason,
    );
  });

  it("v4.0.4: a stopped loop without a committed stop round reports sessionStatus only", async () => {
    const started = await mgr.create({ task: "Cancelled before any stop round", loopId: "resume-cancelled" });
    assert.equal(mgr.delete(started.sessionId), true);
    const mgr2 = new SessionManager(store);
    const resumed = await mgr2.resume("resume-cancelled");
    assert.ok(resumed !== null);
    assert.equal(resumed!.sessionStatus, "stopped");
    assert.equal(resumed!.stopReason, "cancelled",
      "the manual stop is a committed governance fact");
    assert.match(String(resumed!.stopDetail), /governance decision|stopped/i);
    assert.ok(
      store.listEntries("resume-cancelled").some((entry) =>
        entry.task_type === "governance_event" &&
        (entry.governance_event as { kind?: string } | undefined)?.kind === "cancelled"),
      "the cancellation is committed to the Vault",
    );
  });

  it("v4.0.4: a held session with an unsupported snapshot fails closed as legacy", async () => {
    store.writeSession("legacy-held", {
      schemaVersion: 1,
      loopId: "legacy-held",
      updatedAt: new Date().toISOString(),
      entry: {
        task_id: "loop:legacy-held:session",
        task_type: "session_state",
        loop_id: "legacy-held",
        task: "legacy held round",
        loop_lineage: {
          session_id: "legacy-held-session",
          status: "running",
          current_round: 1,
          max_rounds: 20,
          // A 4.0.3 held snapshot: present, but not decodable by this runtime.
          round_snapshot: { schemaVersion: 7, kind: "evaluation", round: 1 },
        },
      },
    });
    const mgr2 = new SessionManager(store);
    await assert.rejects(
      () => mgr2.resume("legacy-held"),
      (error) => error instanceof LegacyHistoryError,
      "a present-but-unparseable held snapshot must never be silently recompiled",
    );
  });

  it("v4.0.4: status view=session reads a stopped loop's committed terminal facts", async () => {
    const loopId = "status-stopped";
    const started = await mgr.create({ task: "Status stopped", loopId });
    await advanceWithHeld(
      mgr,
      started.sessionId,
      agentOutput({ outcome: "success", shouldContinue: false }),
      evalParam({ outcome: "success", shouldContinue: false }),
    );
    mgr.close();
    const mgr2 = new SessionManager(store);
    const before = JSON.stringify(store.listEntries(loopId));
    const status = await TOOL_HANDLERS.loopforge_status(mgr2, { loopId });
    assert.equal(status.ok, true);
    assert.equal(status.status, "stopped");
    assert.equal(status.loopStopReason, "completed");
    assert.equal(status.agentOutcome, "success");
    assert.equal(status.agentShouldContinue, false);
    assert.match(String(status.stopDetail), /Agent report/);
    assert.match(String(status.stopDetail), /Machine evidence/);
    const receipt = status.last_submission as { loop_stop_reason?: unknown };
    assert.equal(receipt.loop_stop_reason, "completed");
    assert.equal(JSON.stringify(store.listEntries(loopId)), before,
      "status is a read-only projection; it must not claim a lease or save");
  });

  it("v4.0.4: status view=session still routes a non-stopped loop without a live session to resume", async () => {
    const loopId = "status-running-no-live";
    await mgr.create({ task: "Still running", loopId });
    mgr.close();
    const mgr2 = new SessionManager(store);
    const status = await TOOL_HANDLERS.loopforge_status(mgr2, { loopId });
    assert.equal(status.error, "session_not_found",
      "no live session is not the same as a stopped loop");
  });

  it("resume() returns null for unknown loop", async () => {
    const mgr2 = new SessionManager(store);
    const result = await mgr2.resume("nonexistent-loop");
    assert.equal(result, null);
  });

  it("save() upserts — only one session_state entry per loop", async () => {
    await mgr.create({ task: "Test task", loopId: "upsert-test" });
    // A second live owner is fenced instead of overwriting the session.
    const mgr2 = new SessionManager(store);
    await assert.rejects(
      () => mgr2.create({ task: "Test task", loopId: "upsert-test" }),
      SessionLeaseConflictError,
    );

    const entries = queryLoopEntries(store, "upsert-test", { prefix: "loop:upsert-test:session" });
    const sessionEntries = entries.filter((e) => e.task_type === "session_state");
    assert.equal(sessionEntries.length, 1, "should only have one session_state entry per loop");
  });

  // ── v1.16: autoResumeAll ──────────────────────────────────────────────

  it("autoResumeAll() recovers running sessions on startup", async () => {
    // Create a session → saved to vault as session_state
    await mgr.create({ task: "Auto-resume test", loopId: "auto-resume-running" });

    // Simulate process restart with a fresh SessionManager on same store
    mgr.close();
    const mgr2 = new SessionManager(store);
    const resumed = mgr2.autoResumeAll();
    assert.equal(resumed, 1, "should resume one running session");

    // Verify it's in the in-memory session list
    const sessions = mgr2.list();
    const found = sessions.find(s => s.loopId === "auto-resume-running");
    assert.ok(found !== undefined, "resumed session should appear in list");
    assert.equal(found!.status, "running");
  });

  it("autoResumeAll() does not recover stopped sessions", async () => {
    // Create a session and complete it so vault records status="stopped".
    const start = await mgr.create({ task: "Stopped test", loopId: "auto-resume-stopped" });
    const sid = String(start.sessionId);
    await advanceWithHeld(mgr, sid, "done", {
      outcome: "success",
      output_summary: "All done",
      constraint_violations: [],
      should_continue: false,  // triggers completed → status="stopped"
      execution_report: {
        files_changed: ["src/test.ts"],

        claims: criterionClaims([], []),
      },
    } as SelfEvaluation);

    // Simulate restart — vault should have status="stopped"
    const mgr2 = new SessionManager(store);
    const resumed = mgr2.autoResumeAll();
    assert.equal(resumed, 0, "stopped session should not be auto-resumed");

    // The stopped session might appear in list from vault, but it won't be "running"
    const sessions = mgr2.list();
    const found = sessions.find(s => s.loopId === "auto-resume-stopped");
    if (found) {
      assert.notEqual(found.status, "running");
    }
  });
});

describe("MCP — status / list / stop / replay", async () => {
  let store: MemoryLoopStore;
  let mgr: SessionManager;

  beforeEach(() => {
    resetPolicy();
    // v3.3: success claims need machine-backed evidence.
    installTestCommandProvider();
    store = new MemoryLoopStore();
    mgr = new SessionManager(store);
  });

  it("status returns correct round, agentSuccessClaim, status", async () => {
    const start = await TOOL_HANDLERS.loopforge_start(mgr, { task: "Status test" });
    const sessionId = String(start.sessionId);

    // Advance once to populate agentSuccessClaim and trajectory. v4.0.3: only a
    // machine-backed success enters the trajectory, so the claim must pass
    // through the installed command provider.
    await toolNext(mgr, {
      sessionId,
      submissionHandle: start.submissionHandle,
      output: agentOutput({ outcome: "partial", shouldContinue: true }),
      evaluation: evalParam({ outcome: "partial", shouldContinue: true }),
    });

    const status = await TOOL_HANDLERS.loopforge_status(mgr, { sessionId });
    assert.equal(status.sessionId, sessionId);
    assert.equal(status.round, 2);
    assert.equal(status.status, "running");
    // v4.0.6: outcome=success must stop, so a RUNNING session has no
    // machine-backed success round yet; the trajectory is an empty, real list.
    assert.deepEqual(status.machineBackedSuccessTrajectory, []);
  });

  it("status view=session resolves the durable loopId to the live session", async () => {
    const start = await TOOL_HANDLERS.loopforge_start(mgr, {
      task: "Status by durable ID",
      loopId: "status-by-loop-id",
    });

    const status = await TOOL_HANDLERS.loopforge_status(mgr, {
      loopId: "status-by-loop-id",
    });
    assert.equal(status.error, undefined);
    assert.equal(status.loopId, "status-by-loop-id");
    assert.equal(status.sessionId, start.sessionId);
    assert.equal(status.round, 1);
    const handle = status.submissionHandle as { sessionId?: unknown } | null;
    assert.ok(handle, "status by loopId returns the current held handle");
    assert.deepEqual(handle, start.submissionHandle);
    assert.equal(handle.sessionId, start.sessionId);
    assert.equal(status.submission_guidance, undefined,
      "status carries no per-round guidance projection");

    const fallback = await TOOL_HANDLERS.loopforge_status(mgr, {
      sessionId: "ghost-session",
      loopId: "status-by-loop-id",
    });
    assert.equal(fallback.error, undefined);
    assert.deepEqual(fallback.submissionHandle, start.submissionHandle,
      "a stale sessionId falls back to the live loopId projection");
  });

  it("status view=session reports a restart hint when only loopId is known", async () => {
    await TOOL_HANDLERS.loopforge_start(mgr, {
      task: "Status after restart",
      loopId: "status-after-restart",
    });
    mgr.close();

    const restarted = new SessionManager(store);
    const status = await TOOL_HANDLERS.loopforge_status(restarted, {
      loopId: "status-after-restart",
    });
    assert.equal(status.error, "session_not_found");
    assert.match(String(status.errorMessage), /loopforge_resume/);
    assert.equal(status.submissionHandle, undefined,
      "status must not fabricate a handle without a live session");
    assert.equal(status.prompt, undefined,
      "status never returns the held prompt");
    assert.deepEqual(status.details, {
      next: "loopforge_resume",
      loopId: "status-after-restart",
    });
  });

  it("last submission receipt reads committed history by loopId without a live session", async () => {
    const start = await TOOL_HANDLERS.loopforge_start(mgr, {
      task: "Receipt by loop",
      loopId: "receipt-by-loop",
    });
    await advanceWithHeld(
      mgr,
      String(start.sessionId),
      "",
      evalParam({ outcome: "failed", shouldContinue: true }),
    );

    const receipt = mgr.getLastSubmissionReceiptByLoopId("receipt-by-loop");
    assert.ok(receipt);
    assert.equal(receipt.record, "committed");

    mgr.close();
    const restarted = new SessionManager(store);
    const again = restarted.getLastSubmissionReceiptByLoopId("receipt-by-loop");
    assert.deepEqual(again, receipt,
      "the receipt is a committed-history projection, not live-session state");
    assert.equal(restarted.getLastSubmissionReceiptByLoopId("ghost-loop"), null);
    restarted.close();
  });

  it("list returns multiple sessions", async () => {
    await TOOL_HANDLERS.loopforge_start(mgr, { task: "Task A" });
    await TOOL_HANDLERS.loopforge_start(mgr, { task: "Task B" });

    const result = await TOOL_HANDLERS.loopforge_status(mgr, { view: "all" });
    const sessions = result.sessions as Array<Record<string, unknown>>;
    assert.equal(sessions.length, 2);
    assert.ok(sessions.every((s) => typeof s.sessionId === "string"));
  });

  it("stop manually returns final trajectory", async () => {
    const start = await TOOL_HANDLERS.loopforge_start(mgr, { task: "Stop test" });
    const sessionId = String(start.sessionId);

    // Advance once. Under v4.0.6 a success claim must stop, so this running
    // round is partial and contributes no machine-backed success.
    await toolNext(mgr, {
      sessionId,
      submissionHandle: start.submissionHandle,
      output: agentOutput({ outcome: "partial", shouldContinue: true }),
      evaluation: evalParam({ outcome: "partial", shouldContinue: true }),
    });

    const result = await TOOL_HANDLERS.loopforge_stop(mgr, { sessionId });
    assert.equal(result.success, true);
    assert.equal(result.roundsCompleted, 2);
    assert.equal(result.roundCursor, 2);
    assert.equal(result.sessionStatus, "stopped");
    assert.equal(result.loopStopReason, "cancelled");
    assert.equal(typeof result.loopId, "string");
    assert.equal(
      result.machineBackedSuccessRounds,
      (result.machineBackedSuccessTrajectory as boolean[]).length,
      "the count and the trajectory come from the same committed view",
    );
    assert.deepEqual(result.machineBackedSuccessTrajectory, []);

    // Session should be gone
    const status = await TOOL_HANDLERS.loopforge_status(mgr, { sessionId });
    assert.ok("error" in status);

    // v4.0.9: the manual cancel is a committed governance event, so the
    // read-only stopped summary reports the same terminal cause after restart.
    const summary = await TOOL_HANDLERS.loopforge_status(mgr, {
      loopId: String(result.loopId),
    });
    assert.equal(summary.status, "stopped");
    assert.equal(summary.loopStopReason, "cancelled");
    assert.match(String(summary.stopDetail), /governance decision|stopped/i);
  });

  it("v4.0.4: the terminal event separates the round cursor from committed rounds", async () => {
    const events: LoopTerminalEvent[] = [];
    const remove = mgr.addTerminalSink((event) => {
      events.push(event);
    });
    try {
      const start = await TOOL_HANDLERS.loopforge_start(mgr, {
        task: "Terminal fields",
        loopId: "terminal-fields",
      });
      const second = await toolNext(mgr, {
        sessionId: start.sessionId,
        submissionHandle: start.submissionHandle,
        output: agentOutput({ outcome: "partial", shouldContinue: true }),
        evaluation: evalParam({ outcome: "partial", shouldContinue: true }),
      });
      await toolNext(mgr, {
        sessionId: start.sessionId,
        submissionHandle: second.submissionHandle,
        output: agentOutput({ outcome: "success", shouldContinue: false }),
        evaluation: evalParam({ outcome: "success", shouldContinue: false }),
      });
      assert.equal(events.length, 1);
      const event = events[0]!;
      assert.equal(event.stopReason, "completed");
      assert.equal(event.roundCursor, 2);
      assert.equal(event.committedRounds, 2);
      assert.equal(event.roundsCompleted, 2,
        "the deprecated alias keeps the cursor value");
    } finally {
      remove();
    }
  });

  it("replay returns timeline", async () => {
    const start = await TOOL_HANDLERS.loopforge_start(mgr, { task: "Replay test" });
    const sessionId = String(start.sessionId);

    // Advance once to create lineage data
    await toolNext(mgr, {
      sessionId,
      submissionHandle: start.submissionHandle,
      output: agentOutput({ outcome: "partial", shouldContinue: true }),
      evaluation: evalParam({ outcome: "partial", shouldContinue: true }),
    });

    const result = await TOOL_HANDLERS.loopforge_replay(mgr, { sessionId });
    const timeline = result.timeline as Array<Record<string, unknown>>;
    assert.ok(timeline.length >= 1, "timeline should have entries");
    assert.equal(typeof timeline[0].round, "number");
    assert.equal(timeline[0].context_mode, "fresh_invocation");
    assert.equal(timeline[0].context_reason, "first_round");
    assert.deepEqual(result.window, {
      start: 1,
      end: 1,
      totalRounds: 1,
      hasBefore: false,
      hasAfter: false,
    });
    const badWindow = await TOOL_HANDLERS.loopforge_replay(mgr, {
      sessionId,
      start: 1,
      end: 51,
    });
    assert.equal(badWindow.error, "invalid_argument");
  });
});

describe("MCP — resume / list-vault / health", async () => {
  let store: MemoryLoopStore;
  let mgr: SessionManager;

  beforeEach(() => {
    resetPolicy();
    // v3.3: success claims need machine-backed evidence.
    installTestCommandProvider();
    store = new MemoryLoopStore();
    mgr = new SessionManager(store);
  });

  it("loopforge_resume returns prompt via MCP handler", async () => {
    // Create session → save persists to vault
    const start = await TOOL_HANDLERS.loopforge_start(mgr, {
      task: "Resume handler test",
      loopId: "resume-hdl-test",
    });
    assert.ok("sessionId" in start);

    // Simulate new SessionManager (process restart)
    mgr.close();
    const mgr2 = new SessionManager(store);
    const result = await TOOL_HANDLERS.loopforge_resume(mgr2, {
      loopId: "resume-hdl-test",
    });
    assert.ok("prompt" in result, `expected prompt, got: ${JSON.stringify(result)}`);
    assert.ok(result.prompt !== null);
    assert.equal(result.loopId, "resume-hdl-test");
  });

  it("loopforge_resume returns error for unknown loop", async () => {
    const result = await TOOL_HANDLERS.loopforge_resume(mgr, {
      loopId: "nonexistent",
    });
    assert.ok("error" in result);
  });

  it("loopforge_list includes vault-persisted sessions after restart", async () => {
    // Create a session on mgr → saved to vault
    await TOOL_HANDLERS.loopforge_start(mgr, {
      task: "Vault list test",
      loopId: "vault-list-loop",
    });

    // Fresh SessionManager (process restart)
    const mgr2 = new SessionManager(store);
    const result = await TOOL_HANDLERS.loopforge_status(mgr2, { view: "all" });
    const sessions = result.sessions as Array<Record<string, unknown>>;

    const found = sessions.find((s) => s.loopId === "vault-list-loop");
    assert.ok(found !== undefined, "vault-persisted session should appear in list");
  });

  it("loopforge_status view=loop returns machine counts for a started loop", async () => {
    await TOOL_HANDLERS.loopforge_start(mgr, {
      task: "Health test task",
      loopId: "health-test",
      constraints: ["Must use TypeScript"],
    });

    const result = await TOOL_HANDLERS.loopforge_status(mgr, { view: "loop",
      loopId: "health-test",
    });
    // v3.8.1: goal_alignment / drift_detected / strategy_stability /
    // task_continuity are gone — every one was a text-similarity verdict, and
    // two were degenerate in this view (task_continuity pinned to 1.0,
    // strategy_stability a literal true). What remains is counted from
    // committed round flags.
    assert.ok("committed_rounds" in result,
      `expected committed_rounds, got: ${JSON.stringify(result)}`);
    assert.ok("rounds_with_unverified_items" in result);
    assert.ok("unverified_streak_limit" in result);
    assert.ok("policy_metrics" in result);
  });

  it("loopforge_health returns error for unknown loop", async () => {
    const result = await TOOL_HANDLERS.loopforge_status(mgr, { view: "loop",
      loopId: "nonexistent",
    });
    assert.ok("error" in result);
  });

  it("loopforge_status shows the current round identity", async () => {
    const start = await TOOL_HANDLERS.loopforge_start(mgr, {
      task: "Round status test",
      loopId: "round-status",
    });
    const sessionId = String(start.sessionId);

    const status = await TOOL_HANDLERS.loopforge_status(mgr, { sessionId });
    const handle = status.submissionHandle as { roundId?: unknown } | null;
    assert.equal(typeof handle?.roundId, "string");
    // v4.0.4: no committed/held posture yet is null (unknown), not false.
    assert.equal(status.machineBackedSuccess, null);
  });
});

describe("MCP P0 lifecycle regressions", () => {
  let store: MemoryLoopStore;
  let mgr: SessionManager;

  const continuingEvaluation = (): SelfEvaluation => ({
    outcome: "failed",
    output_summary: "partial",
    constraint_violations: [],
    should_continue: true,
    execution_report: {
      files_changed: [],

      claims: criterionClaims([], ["remaining"]),
    },
  });

  beforeEach(() => {
    resetPolicy();
    // v3.3: success claims need machine-backed evidence.
    installTestCommandProvider();
    store = new MemoryLoopStore();
    mgr = new SessionManager(store);
  });

  it("resumes a paused session as running and can advance", async () => {
    const started = await mgr.create({
      task: "Pause resume regression",
      loopId: "pause-resume-regression",
      maxRounds: 3,
    });
    assert.equal(mgr.pause(started.sessionId).status, "paused");

    const restarted = new SessionManager(store);
    const resumed = await TOOL_HANDLERS.loopforge_resume(restarted, {
      loopId: "pause-resume-regression",
    });
    const resumedId = String(resumed.sessionId);
    assert.ok(resumed.prompt !== null);
    assert.equal(restarted.get(resumedId)?.status, "running");

    const next = await toolNext(restarted, {
      sessionId: resumedId,
      submissionHandle: resumed.submissionHandle,
      evaluation: evalParam({ outcome: "failed", shouldContinue: false }),
    });
    assert.equal(next.stopReason, "failed");
  });

  it("commits the terminal trajectory and keeps completed replay available", async () => {
    // v3.8: this test deliberately exercises the UNVERIFIED path — the
    // command provider installed by beforeEach is removed, so the success
    // claim stays unbacked and out of the success trajectory.
    resetPolicy();
    const started = await TOOL_HANDLERS.loopforge_start(mgr, {
      task: "Terminal replay regression",
      loopId: "terminal-replay-regression",
    });
    const sessionId = String(started.sessionId);

    const completed = await toolNext(mgr, {
      sessionId,
      submissionHandle: started.submissionHandle,
      evaluation: evalParam({ outcome: "success", shouldContinue: false }),
    });
    assert.equal(completed.stopReason, "completed");
    // v3.2: an unverified success commits the loop but never enters the
    // trajectory — success without machine observation is not progress.
    assert.deepEqual(
      mgr.getMachineBackedSuccessTrajectory(mgr.get(sessionId)!.loopId),
      [],
    );

    const replay = await TOOL_HANDLERS.loopforge_replay(mgr, { sessionId });
    assert.ok(Array.isArray(replay.timeline));
    assert.ok((replay.timeline as unknown[]).length >= 1);

    const sessionEntry = queryLoopEntries(store, "terminal-replay-regression", {
      prefix: "loop:terminal-replay-regression:session",
    }).find((entry) => entry.task_type === "session_state");
    assert.equal(sessionEntry?.loop_lineage?.success_trajectory, undefined);
  });

  it("serializes concurrent advances and rejects the stale transaction", async () => {
    const started = await mgr.create({
      task: "Concurrent advance regression",
      loopId: "concurrent-advance-regression",
      maxRounds: 30,
    });
    const sessionId = started.sessionId;
    const evaluation = {
      outcome: "failed",
      output_summary: "partial",
      constraint_violations: [],
      should_continue: true,
      execution_report: {
        files_changed: [],

        claims: criterionClaims([], ["remaining"]),
      },
    } as SelfEvaluation;

    const first = advanceWithHeld(mgr, sessionId, "", evaluation);
    const second = advanceWithHeld(mgr, sessionId, "", evaluation);
    const [firstResult, secondResult] = await Promise.all([first, second]);
    assert.equal(firstResult.round, 2);
    // Both calls carried the SAME held handle. The first commits; the second
    // is stale and must return the new held prompt, never evaluate the same
    // attempt twice.
    assert.equal(secondResult.round, 2);
    assert.equal(typeof secondResult.prompt, "string",
      "the stale concurrent call receives the current held prompt");
    assert.ok(
      (secondResult.warnings ?? []).some((warning) =>
        warning.includes("submissionHandle")),
      "the stale concurrent call is warned",
    );
    assert.equal(mgr.get(sessionId)?.currentRound, 2);

    // Same logical round, stale transaction: the exact attempt still must be
    // rejected.
    const currentHandle = mgr.getSubmissionHandle(sessionId)!;
    const staleTx = await mgr.advance(
      { ...currentHandle, transactionId: started.submissionHandle?.transactionId ?? "tx-old" },
      "",
      evaluation,
    );
    assert.equal(typeof staleTx.prompt, "string");
    assert.ok(
      (staleTx.warnings ?? []).some((warning) => warning.includes("submissionHandle")),
      "a stale transaction is warned",
    );
    assert.equal(mgr.get(sessionId)?.currentRound, 2);
  });

  it("does not revive a session paused during an in-flight advance", async () => {
    const started = await mgr.create({
      task: "Pause during advance regression",
      loopId: "pause-during-advance-regression",
      maxRounds: 30,
    });
    const advancing = advanceWithHeld(mgr, 
      started.sessionId,
      "",
      continuingEvaluation(),
    );
    await Promise.resolve();
    assert.equal(mgr.pause(started.sessionId).status, "paused");

    const result = await advancing;
    assert.equal(result.sessionStatus, "paused");
    assert.equal(result.stopReason, undefined);
    assert.equal(result.prompt, null);
    assert.equal(mgr.get(started.sessionId)?.status, "paused");
  });

  it("does not revive a session stopped during an in-flight advance", async () => {
    const started = await mgr.create({
      task: "Stop during advance regression",
      loopId: "stop-during-advance-regression",
      maxRounds: 30,
    });
    const advancing = advanceWithHeld(mgr, 
      started.sessionId,
      "",
      continuingEvaluation(),
    );
    await Promise.resolve();
    assert.equal(mgr.delete(started.sessionId), true);

    const result = await advancing;
    assert.equal(result.sessionStatus, "stopped");
    assert.equal(result.stopReason, undefined);
    assert.equal(result.prompt, null);
    assert.equal(mgr.get(started.sessionId), undefined);
  });

  it("recovers a committed round after a crash without duplicate feedback", async () => {
    const started = await mgr.create({
      task: "Crash recovery transaction",
      loopId: "crash-recovery-transaction",
      maxRounds: 3,
    });
    const session = mgr.get(started.sessionId);
    assert.ok(session?.roundSnapshot);

    // Commit the round but deliberately skip SessionManager's state update,
    // simulating a process death between feedback commit and session save.
    const transaction = new RoundTransactionCoordinator(store);
    const evaluation = withDefaultContract(
      { evaluation: continuingEvaluation() },
      { tag: "crash-r1" },
    ).evaluation as SelfEvaluation;
    const committed = transaction.process({
      snapshot: session.roundSnapshot,
      task: session.task,
      maxRounds: session.maxRounds,
      selfEval: evaluation,
      consecutiveRejections: 0,
      actualEvidence: session.roundSnapshot?.beforeEvidence ?? [],
      lease: session.leaseToken!,
    });
    assert.equal(committed.snapshot.phase, "committed");

    mgr.close();
    const restarted = new SessionManager(store);
    const resumed = await restarted.resume("crash-recovery-transaction");
    assert.ok(resumed);
    assert.equal(resumed.sessionId, started.sessionId);
    assert.equal(resumed.round, 2);
    assert.notEqual(resumed.prompt, started.prompt);
    assert.notEqual(resumed.submissionHandle?.roundId, started.submissionHandle?.roundId);
    assert.equal(
      queryLoopEntries(store, "crash-recovery-transaction", {
        prefix: "loop:crash-recovery-transaction:r1",
        feedbackOnly: true,
      }).length,
      1,
    );
  });

  it("restores the compiled retry attempt with the same round ID and zero commit", async () => {
    const started = await mgr.create({
      task: "Rejected round recovery",
      loopId: "rejected-round-recovery",
      maxRounds: 3,
    });
    const rejectedEvaluation: SelfEvaluation = {
      outcome: "success",
      output_summary: "premature success",
      constraint_violations: [],
      should_continue: false,
      execution_report: {
        files_changed: ["src/change.ts"],

        claims: criterionClaims([], [DEFAULT_SUCCESS_CRITERION]),
      },
    };
    const rejected = await advanceWithHeld(mgr, 
      started.sessionId,
      "",
      rejectedEvaluation,
    );
    assert.equal(rejected.enforcementAction, "reject");
    assert.equal(rejected.submissionHandle?.roundId, started.submissionHandle?.roundId);
    assert.equal(rejected.level, "l0");
    assert.match(rejected.prompt ?? "", /Attempt: 2/);
    assert.match(rejected.prompt ?? "", /Retry Requirements/);
    const lineageBefore = queryLoopEntries(store, "rejected-round-recovery", {
      prefix: "loop:rejected-round-recovery:r1",
    }).filter((entry) => entry.task_id === "loop:rejected-round-recovery:r1").length;

    mgr.close();
    const restarted = new SessionManager(store);
    const resumed = await restarted.resume("rejected-round-recovery");
    assert.ok(resumed);
    assert.equal(resumed.sessionId, started.sessionId);
    assert.equal(resumed.prompt, rejected.prompt);
    assert.equal(resumed.submissionHandle?.roundId, started.submissionHandle?.roundId);
    assert.equal(resumed.level, "l0");
    assert.equal(
      queryLoopEntries(store, "rejected-round-recovery", {
        prefix: "loop:rejected-round-recovery:r1",
        feedbackOnly: true,
      }).length,
      0,
    );

    const accepted = await advanceWithHeld(restarted, 
      resumed.sessionId,
      "",
      continuingEvaluation(),
    );
    assert.equal(accepted.round, 2);
    assert.notEqual(accepted.submissionHandle?.roundId, started.submissionHandle?.roundId);
    const lineageAfter = queryLoopEntries(store, "rejected-round-recovery", {
      prefix: "loop:rejected-round-recovery:r1",
    }).filter((entry) => entry.task_id === "loop:rejected-round-recovery:r1").length;
    assert.equal(lineageAfter, lineageBefore);
  });

  it("persists a session snapshot with one session write", async () => {
    class CountingStore extends MemoryLoopStore {
      writes = 0;
      override writeSession(loopId: string, document: LoopSessionDocument): void {
        this.writes++;
        super.writeSession(loopId, document);
      }
    }

    const counting = new CountingStore();
    const manager = new SessionManager(counting);
    const started = await manager.create({
      task: "Atomic session save",
      loopId: "atomic-session-save",
    });
    const session = manager.get(started.sessionId);
    assert.ok(session);
    counting.writes = 0;
    manager.save(session);
    assert.equal(counting.writes, 1);

    const persisted = counting.readSession("atomic-session-save")
      ?.entry?.loop_lineage?.round_snapshot as Record<string, unknown> | undefined;
    assert.equal(persisted?.schemaVersion, ROUND_TRANSACTION_SCHEMA_VERSION);
    assert.equal(persisted?.roundId, started.submissionHandle?.roundId);
  });
});

// v2.14: entry-point validation + declared output contracts.
// ═══════════════════════════════════════════════════════════════════════════

describe("MCP — input and output contract enforcement", () => {
  let store: MemoryLoopStore;
  let mgr: SessionManager;

  beforeEach(() => {
    resetPolicy();
    // v3.3: success claims need machine-backed evidence.
    installTestCommandProvider();
    store = new MemoryLoopStore();
    mgr = new SessionManager(store);
  });

  it("rejects a removed or unknown start argument instead of dropping it", async () => {
    const result = await TOOL_HANDLERS.loopforge_start(mgr, {
      task: "Reject stale start arguments",
      domain: "coding",
    });
    assert.equal(result.error, "invalid_argument");
    assert.match(String(result.errorMessage), /domain/);
    assert.match(String(result.errorMessage), /removed in 4\.0\.1/);
    assert.equal(mgr.list().length, 0, "a rejected start creates no session");

    const unknown = await TOOL_HANDLERS.loopforge_start(mgr, {
      task: "Reject any unknown argument",
      bogus: true,
    });
    assert.equal(unknown.error, "invalid_argument");
    assert.match(String(unknown.errorMessage), /bogus/);
    assert.equal(mgr.list().length, 0);
  });

  it("rejects maxRounds that is not a positive integer", async () => {
    for (const bad of [0, -1, 1.5]) {
      const result = await TOOL_HANDLERS.loopforge_start(mgr, {
        task: "Validate maxRounds",
        maxRounds: bad,
      });
      assert.ok("error" in result, `maxRounds=${bad} must be rejected`);
      assert.equal(result.error, "invalid_argument", "the CODE is stable");
      assert.ok((result.errorMessage as string).includes("maxRounds"),
        "the human sentence rides in errorMessage, never in the code");
    }
  });

  it("rejects an invalid loopId at the entry point", async () => {
    const result = await TOOL_HANDLERS.loopforge_start(mgr, {
      task: "Validate loopId",
      loopId: "../escape",
    });
    assert.ok("error" in result);
    assert.equal(result.error, "invalid_argument");
    assert.ok((result.errorMessage as string).includes("loopId"));

    const resume = await TOOL_HANDLERS.loopforge_resume(mgr, {
      loopId: "../escape",
    });
    assert.ok("error" in resume);
  });

  it("validateToolOutput rejects schema-violating outputs", () => {
    assert.throws(
      () => validateToolOutput("loopforge_status", {
        round: "not-a-number",
      }),
      /must be number/,
    );
    // An explicitly-undefined optional field is the same as absent
    assert.doesNotThrow(() =>
      validateToolOutput("loopforge_resume", {
        sessionId: "s1",
        round: 1,
        prompt: null,
        agentSuccessClaim: undefined,
      }));
  });

  it("rejects a same-process duplicate loopId instead of overwriting", async () => {
    const first = await TOOL_HANDLERS.loopforge_start(mgr, {
      task: "Duplicate guard",
      loopId: "dup-guard",
    });
    assert.ok(!("error" in first));

    // v2.14: a second start for the same loopId must fail cleanly — the
    // old behavior silently overwrote the persisted session state and left
    // two in-memory sessions pointing at one loop.
    const second = await TOOL_HANDLERS.loopforge_start(mgr, {
      task: "Duplicate guard again",
      loopId: "dup-guard",
    });
    assert.ok("error" in second, "second create must be rejected");
    assert.equal(second.error, "loop_exists");
    assert.ok((second.errorMessage as string).includes("already running"));

    // The first session remains intact and advanceable
    const advanced = await toolNext(mgr, {
      sessionId: String(first.sessionId),
      submissionHandle: first.submissionHandle,
      evaluation: evalParam({ outcome: "success", shouldContinue: false }),
    });
    assert.ok(!("error" in advanced));
  });

  it("rejects loopforge_next without a submissionHandle", async () => {
    const result = await TOOL_HANDLERS.loopforge_next(mgr, {
      evaluation: evalParam({ outcome: "success" }),
    });
    assert.ok("error" in result, "a missing submissionHandle must be rejected");
    assert.equal(result.error, "submission_handle_required");
    assert.ok((result.errorMessage as string).includes("submissionHandle"));
  });

  it("returns the held prompt with a warning when a stale submissionHandle is submitted", async () => {
    const start = await TOOL_HANDLERS.loopforge_start(mgr, { task: "Stale handle test" });
    const sessionId = String(start.sessionId);

    // Round 1 commits → session advances to round 2 and holds its prompt
    const advanced = await toolNext(mgr, {
      sessionId,
      submissionHandle: start.submissionHandle,
      evaluation: evalParam({ outcome: "partial", shouldContinue: true }),
    });
    assert.equal(advanced.round, 2);
    assert.ok(typeof advanced.prompt === "string");

    // Duplicate submission of round 1's eval: must NOT process it against
    // round 2 — the held round-2 prompt is returned instead, with a warning.
    const duplicate = await toolNext(mgr, {
      sessionId,
      submissionHandle: start.submissionHandle,
      evaluation: evalParam({ outcome: "partial", shouldContinue: true }),
    });
    assert.equal(duplicate.round, 2, "round must not advance on a stale submission");
    assert.deepEqual(duplicate.submissionHandle, advanced.submissionHandle);
    assert.equal(duplicate.prompt, advanced.prompt, "the held prompt is returned so the lost response is recovered");
    assert.ok((duplicate.warnings as string[]).some((w) => w.includes("submissionHandle")),
      `expected a stale-handle warning, got: ${JSON.stringify(duplicate.warnings)}`);

    // Zero commit: round 2 has no feedback entry, session still on round 2
    assert.equal(mgr.get(sessionId)?.currentRound, 2);
    const feedback = queryLoopEntries(store, String(mgr.get(sessionId)?.loopId), {
      prefix: `loop:${mgr.get(sessionId)?.loopId}:r2`,
      feedbackOnly: true,
    });
    assert.equal(feedback.length, 0, "a stale submission must not commit a round");

    // The loop still advances normally with the correct handle
    const final = await toolNext(mgr, {
      sessionId,
      submissionHandle: advanced.submissionHandle,
      evaluation: evalParam({ outcome: "success", shouldContinue: false }),
    });
    assert.equal(final.stopReason, "completed");
  });

  it("MemoryLoopStore listEntries mirrors the session-doc-is-storage contract", () => {
    // In production both writeSession and a raw session_state append route
    // to the same session.json — the document is the single copy. The test
    // double must replace the raw entry, not list both.
    store.appendEntry({
      task_id: "loop:mirror-test:session",
      task_type: "session_state",
      loop_id: "mirror-test",
      loop_lineage: { status: "running" },
    });
    store.writeSession("mirror-test", {
      schemaVersion: 1,
      loopId: "mirror-test",
      updatedAt: new Date().toISOString(),
      entry: {
        task_id: "loop:mirror-test:session",
        task_type: "session_state",
        loop_id: "mirror-test",
        loop_lineage: { status: "stopped" },
      },
    });
    const entries = store.listEntries("mirror-test");
    assert.equal(entries.length, 1);
    assert.equal(
      (entries[0].loop_lineage as Record<string, unknown>).status,
      "stopped",
      "the session document wins, matching production's single copy",
    );
  });
});


describe("MCP — v3.2 unverified success trajectory", () => {
  let store: MemoryLoopStore;
  let mgr: SessionManager;

  beforeEach(() => {
    resetPolicy();
    // v3.8: this suite deliberately exercises the UNVERIFIED path — no
    // command provider is configured, so success claims stay unbacked and
    // never enter the success trajectory.
    getPolicy().evidence.commands = [];
    store = new MemoryLoopStore();
    mgr = new SessionManager(store);
  });

  it("an unverified success commits but never enters the success trajectory", async () => {
    const start = await TOOL_HANDLERS.loopforge_start(mgr, { task: "Unverified trajectory test" });
    const sessionId = String(start.sessionId);

    // success=true but no machine-verified observation (no real file change,
    // no command provider) → the round commits, the trajectory stays empty.
    const advanced = await toolNext(mgr, {
      sessionId,
      submissionHandle: start.submissionHandle,
      output: agentOutput({ outcome: "partial", shouldContinue: true }),
      evaluation: evalParam({ outcome: "partial", shouldContinue: true }),
    });
    assert.equal(advanced.round, 2, "unverified success still advances the loop");
    const status = await TOOL_HANDLERS.loopforge_status(mgr, { sessionId });
    assert.deepEqual(status.machineBackedSuccessTrajectory, [],
      "an unverified success must not enter the trajectory");

    // v4.0.3: a non-success round never enters the trajectory either — the
    // trajectory is a machine-backed success record, not a record of every
    // accepted round.
    const second = await toolNext(mgr, {
      sessionId,
      submissionHandle: advanced.submissionHandle,
      output: agentOutput({ outcome: "failed", shouldContinue: true }),
      evaluation: evalParam({ outcome: "failed", shouldContinue: true }),
    });
    const status2 = await TOOL_HANDLERS.loopforge_status(mgr, { sessionId });
    assert.deepEqual(status2.machineBackedSuccessTrajectory, [],
      "only machine-backed success enters the trajectory");
    void second;
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// Tool contract fixes — server instructions reference only real tools, and
// loopforge_next requires a structured evaluation at the MCP boundary.
// ═══════════════════════════════════════════════════════════════════════════
describe("MCP — tool contract (v3.2.1)", async () => {
  it("server instructions do not reference the nonexistent loopforge_list tool", () => {
    assert.ok(!SERVER_INSTRUCTIONS.includes("loopforge_list"),
      "instructions must not name a tool that does not exist");
    assert.ok(SERVER_INSTRUCTIONS.includes("loopforge_status"),
      "instructions must point agents at loopforge_status (view=all) instead");
    assert.ok(Object.hasOwn(TOOL_HANDLERS, "loopforge_status"),
      "loopforge_status must exist (list functionality moved into it)");
  });

  it("v3.8.1: server instructions name only fields the runtime accepts", () => {
    // The instructions used to ask for "remaining criteria" and "a concrete
    // next action" — `success_criteria_remaining` and `next_action` were both
    // deleted in v3.8, so every client was told to submit fields the runtime
    // drops. The report the runtime actually reads is execution_report with
    // criterion_claims / contract_item_claims.
    for (const removed of ["remaining criteria", "next action", "execution_evidence"]) {
      assert.ok(!SERVER_INSTRUCTIONS.includes(removed),
        `instructions must not ask for the removed field "${removed}"`);
    }
    assert.ok(!SERVER_INSTRUCTIONS.includes("execution_report is expected"),
      "instructions must not pressure the agent to fabricate a report");
    assert.ok(SERVER_INSTRUCTIONS.includes("submissionHandle"),
      "instructions must name the one held-round anchor");
    assert.ok(SERVER_INSTRUCTIONS.includes("`loopforge_next` tool schema"),
      "instructions must point at the tool schema for field semantics");
    assert.ok(!SERVER_INSTRUCTIONS.includes("submission_guidance"),
      "instructions no longer promise a per-round guidance projection");
    assert.ok(SERVER_INSTRUCTIONS.includes("submission_receipt"),
      "instructions must point at the submission receipt");
    assert.ok(SERVER_INSTRUCTIONS.includes(LOST_HANDLE_ROUTING),
      "instructions must carry the shared lost-handle routing rule");
    assert.match(LOST_HANDLE_ROUTING, /Paused\/stalled/,
      "lost-handle routing must direct paused/stalled sessions through resume");
  });

  it("loopforge_checkpoint requires the held submissionHandle", () => {
    assert.doesNotThrow(() => {
      validateToolInput("loopforge_checkpoint", {
        submissionHandle: { sessionId: "s1", roundId: "r1", transactionId: "tx-1" },
      });
    });
    assert.throws(() => {
      validateToolInput("loopforge_checkpoint", {
        submissionHandle: { sessionId: "s1", roundId: "r1" },
      });
    }, /transactionId is required/);
    assert.throws(() => {
      validateToolInput("loopforge_checkpoint", {
        sessionId: "s1",
        roundId: "r1",
        transactionId: "tx-1",
      });
    }, /submissionHandle is required|is not allowed/);
  });

  it("loopforge_next schema accepts evaluation or recovery", () => {
    assert.doesNotThrow(() => {
      validateToolInput("loopforge_next", {
        submissionHandle: { sessionId: "s1", roundId: "r1", transactionId: "tx-1" },
        output: "## Round Output",
      });
    });

    assert.doesNotThrow(() => {
      validateToolInput("loopforge_next", {
        submissionHandle: { sessionId: "s1", roundId: "r1", transactionId: "tx-1" },
        evaluation: evalParam({ outcome: "failed", shouldContinue: true }),
      });
    });

    assert.doesNotThrow(() => {
      validateToolInput("loopforge_next", {
        submissionHandle: { sessionId: "s1", roundId: "r1", transactionId: "tx-1" },
        recovery: {
          target_checkpoint_id: `ck-${"a".repeat(24)}`,
          reason: "abandon this branch",
        },
      });
    });

    assert.throws(() => {
      validateToolInput("loopforge_next", {
        submissionHandle: { sessionId: "s1", roundId: "r1", transactionId: "tx-1" },
        recovery: { target_round: 2, reason: "old shape" },
      });
    }, /target_checkpoint_id is required|target_round is not allowed/);

    assert.throws(() => {
      validateToolInput("loopforge_next", {
        submissionHandle: { sessionId: "s1", roundId: "r1" },
        output: "missing transaction anchor",
      });
    }, /transactionId is required/);

    assert.throws(() => {
      validateToolInput("loopforge_next", {
        sessionId: "s1",
        roundId: "r1",
        transactionId: "tx-1",
        output: "old scattered anchors",
      });
    }, /submissionHandle is required|is not allowed/);

    assert.throws(() => {
      validateToolInput("loopforge_next", {
        submissionHandle: { sessionId: "s1", roundId: "r1", transactionId: "tx-1" },
        evaluation: {
          output_summary: "invalid core",
          constraint_violations: [],
          should_continue: true,
        },
      });
    }, /evaluation\.outcome is required/);

    assert.doesNotThrow(() => {
      validateToolInput("loopforge_next", {
        submissionHandle: { sessionId: "s1", roundId: "r1", transactionId: "tx-1" },
        evaluation: {
          outcome: "failed",
          output_summary: "valid core",
          constraint_violations: [],
          should_continue: true,
          execution_report: "malformed optional value",
        },
      });
    }, "optional evaluation fields must reach runtime normalization");

    // submissionHandle remains required.
    assert.throws(() => {
      validateToolInput("loopforge_next", { output: "no anchors" });
    }, /submissionHandle is required/);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// v3.2.1: the sub-goal lifecycle fields must persist on committed feedback
// entries (the drift-streak arm was deleted in v3.8 with R7).
// ═══════════════════════════════════════════════════════════════════════════
describe("MCP — sub-goal persistence (v3.2.1)", async () => {
  let store: MemoryLoopStore;
  let mgr: SessionManager;

  beforeEach(() => {
    resetPolicy();
    // v3.3: success claims need machine-backed evidence.
    installTestCommandProvider();
    store = new MemoryLoopStore();
    mgr = new SessionManager(store);
  });

  it("persists subgoal_updates transitions on the feedback entry", async () => {
    const start = await TOOL_HANDLERS.loopforge_start(mgr, { task: "Audit ERC20", maxRounds: 20 });
    const sessionId = String(start.sessionId);
    const started = mgr.get(String(start.sessionId));
    assert.ok(started, "session must exist after start");
    const loopId = started!.loopId;

    // v3.8: ids are scoped to the declaration event (loop, round, ordinal).
    const round1 = Number(started!.currentRound);
    const doneId = deriveSubGoalId(loopId, round1, 0, "first step");
    const blockedId = deriveSubGoalId(loopId, round1, 1, "blocked step");
    const canceledId = deriveSubGoalId(loopId, round1, 2, "dropped step");

    await toolNext(mgr, {
      sessionId,
      submissionHandle: start.submissionHandle,
      evaluation: {
        outcome: "failed",
        output_summary: "Finished the first step, hit a wall, dropped a step.",
        should_continue: true,
        constraint_violations: [],
        emerged_subtasks: ["first step", "blocked step", "dropped step", "next step"],
        subgoal_updates: [
          { id: doneId, status: "done" },
          { id: blockedId, status: "blocked" },
          { id: canceledId, status: "canceled" },
        ],
        execution_report: {
          files_changed: ["src/a.ts"],

          claims: criterionClaims([], ["Complete the task"]),
        },
      },
    });

    const feedback = queryLoopEntries(store, loopId, {
      prefix: `loop:${loopId}:r1`,
      feedbackOnly: true,
    });
    assert.equal(feedback.length, 1, "round 1 must have one feedback entry");
    const committed = (feedback[0].loop_lineage as Record<string, unknown>)
      .round_transaction as Record<string, unknown>;
    const evaluation = (committed.snapshot as Record<string, unknown>)
      .evaluation as Record<string, unknown>;
    assert.deepEqual(evaluation.subgoal_updates, [
      { id: doneId, status: "done" },
      { id: blockedId, status: "blocked" },
      { id: canceledId, status: "canceled" },
    ], "subgoal_updates must persist in the committed transaction (compiler replays it)");
    assert.deepEqual(evaluation.emerged_subtasks, ["first step", "blocked step", "dropped step", "next step"]);
  });

  it("rejects an unknown sub-goal ID pre-advance without consuming the round", async () => {
    const start = await TOOL_HANDLERS.loopforge_start(mgr, { task: "Audit ERC20", maxRounds: 20 });
    const entriesBefore = store.listEntries().length;
    const result = await toolNext(mgr, {
      sessionId: start.sessionId,
      submissionHandle: start.submissionHandle,
      evaluation: {
        outcome: "failed",
        output_summary: "claimed a transition on a phantom goal",
        should_continue: true,
        constraint_violations: [],
        subgoal_updates: [{ id: "sg-00000000", status: "done" }],
        execution_report: {
          files_changed: ["src/a.ts"],

          claims: criterionClaims([], ["Complete the task"]),
        },
      },
    });
    assert.equal(result.error, "evaluation_invalid");
    const details = result.details as { subgoal_errors: Array<{ reason: string; detail: string }> };
    assert.equal(details.subgoal_errors[0]?.reason, "unknown_id");
    // evaluation_invalid guarantee: nothing persisted, no rejection state,
    // the same submissionHandle stays open for a corrected retry.
    assert.equal(store.listEntries().length, entriesBefore, "no vault/session writes");
    const session = mgr.get(String(start.sessionId));
    assert.equal(session?.currentRound, 1);
    assert.equal(session?.consecutiveRejections, 0, "no rejection counters touched");
    assert.equal(session?.roundSnapshot?.roundId, (start.submissionHandle as { roundId?: string } | null)?.roundId, "round not consumed");
    // A corrected submission on the same submissionHandle is accepted.
    const retry = await toolNext(mgr, {
      sessionId: start.sessionId,
      submissionHandle: start.submissionHandle,
      evaluation: {
        outcome: "failed",
        output_summary: "fixed the payload",
        should_continue: true,
        constraint_violations: [],
        execution_report: {
          files_changed: ["src/a.ts"],

          claims: criterionClaims([], ["Complete the task"]),
        },
      },
    });
    assert.equal(retry.error, undefined, "same-roundId retry must be accepted");
  });

  it("rejects sg-XXXXXXXX literals in emerged_subtasks (creation channel)", async () => {
    const start = await TOOL_HANDLERS.loopforge_start(mgr, { task: "Audit ERC20", maxRounds: 20 });
    const result = await toolNext(mgr, {
      sessionId: start.sessionId,
      submissionHandle: start.submissionHandle,
      evaluation: {
        outcome: "failed",
        output_summary: "created by ID literal",
        should_continue: true,
        constraint_violations: [],
        emerged_subtasks: ["sg-abcd1234"],
      },
    });
    assert.equal(result.error, "evaluation_invalid");
    const details = result.details as { subgoal_errors: Array<{ reason: string }> };
    assert.equal(details.subgoal_errors[0]?.reason, "id_in_creation");
  });

  it("accepts a sub-goal that is created and transitioned within the same round", async () => {
    const start = await TOOL_HANDLERS.loopforge_start(mgr, { task: "Audit ERC20", maxRounds: 20 });
    const started = mgr.get(String(start.sessionId));
    assert.ok(started, "session must exist after start");
    const sgId = deriveSubGoalId(started!.loopId, started!.currentRound, 0, "harden the withdraw path");
    const result = await toolNext(mgr, {
      sessionId: start.sessionId,
      submissionHandle: start.submissionHandle,
      evaluation: {
        outcome: "failed",
        output_summary: "emerged and started hardening the withdraw path",
        should_continue: true,
        constraint_violations: [],
        emerged_subtasks: ["harden the withdraw path"],
        subgoal_updates: [{ id: sgId, status: "in_progress" }],
        execution_report: {
          files_changed: ["src/withdraw.ts"],

          claims: criterionClaims([], ["Complete the task"]),
        },
      },
    });
    assert.equal(result.error, undefined,
      "same-round emergence + in_progress transition must be legal");
  });

  it("v3.8.1: a sub-goal past the emerged intake cap is unknown, not silently accepted", async () => {
    // The boundary and the committed evaluation bound `emerged_subtasks` with
    // ONE normalization, because the ids are derived by ORDINAL over the list.
    // An unbound boundary accepted a transition to a sub-goal the compiled
    // prompt never carried, and the compile path then dropped the migration
    // without a word.
    const start = await TOOL_HANDLERS.loopforge_start(mgr, { task: "Audit ERC20", maxRounds: 20 });
    const started = mgr.get(String(start.sessionId));
    assert.ok(started, "session must exist after start");
    const descriptions = Array.from(
      { length: EMERGED_CAP + 1 },
      (_, index) => `emerged item ${index}`,
    );
    const beyondCap = descriptions[EMERGED_CAP]!;
    const beyondId = deriveSubGoalId(
      started!.loopId,
      started!.currentRound,
      EMERGED_CAP,
      beyondCap,
    );
    const result = await toolNext(mgr, {
      sessionId: start.sessionId,
      submissionHandle: start.submissionHandle,
      evaluation: {
        outcome: "failed",
        output_summary: "emerged more items than the intake carries",
        should_continue: true,
        constraint_violations: [],
        emerged_subtasks: descriptions,
        subgoal_updates: [{ id: beyondId, status: "in_progress" }],
      },
    });
    assert.equal(result.error, "evaluation_invalid",
      "a reference past the emerged cap must be rejected pre-advance");
    const details = result.details as { subgoal_errors: Array<{ reason: string }> };
    assert.equal(details.subgoal_errors[0]?.reason, "unknown_id");
  });

  it("v3.8.1: a non-string subgoal_updates note is lenient, not a rejected round", async () => {
    // protocol.ts documents the note as "lenient — never validated" free text
    // and parseSubGoalUpdates drops a non-string value. The shape validator
    // used to reject the whole submission over it.
    const start = await TOOL_HANDLERS.loopforge_start(mgr, { task: "Audit ERC20", maxRounds: 20 });
    const started = mgr.get(String(start.sessionId));
    assert.ok(started, "session must exist after start");
    const loopId = started!.loopId;
    const sgId = deriveSubGoalId(loopId, started!.currentRound, 0, "harden the withdraw path");
    const result = await toolNext(mgr, {
      sessionId: start.sessionId,
      submissionHandle: start.submissionHandle,
      evaluation: {
        outcome: "failed",
        output_summary: "reported a numeric note on a legal transition",
        should_continue: true,
        constraint_violations: [],
        emerged_subtasks: ["harden the withdraw path"],
        subgoal_updates: [{ id: sgId, status: "in_progress", note: 42 }],
        execution_report: {
          files_changed: ["src/withdraw.ts"],

          claims: criterionClaims([], ["Complete the task"]),
        },
      },
    });
    assert.equal(result.error, undefined, "a malformed note must not reject the round");
    const feedback = queryLoopEntries(store, loopId, {
      prefix: `loop:${loopId}:r1`,
      feedbackOnly: true,
    });
    const committed = (feedback[0]?.loop_lineage as Record<string, unknown> | undefined)
      ?.round_transaction as Record<string, unknown> | undefined;
    const evaluation = (committed?.snapshot as Record<string, unknown> | undefined)
      ?.evaluation as Record<string, unknown> | undefined;
    assert.deepEqual(evaluation?.subgoal_updates, [{ id: sgId, status: "in_progress" }],
      "the unvalidated note is dropped, not persisted");
  });

  it("v3.7.1: an unapproved cited gate rejects the round; approval unblocks it", async () => {
    setPolicyForTest({ ...DEFAULT_POLICY, gate: { enabled: true } });
    try {
      const start = await TOOL_HANDLERS.loopforge_start(mgr, { task: "Audit ERC20", maxRounds: 20 });
      const sessionId = String(start.sessionId);

      // Structured preflight: high-risk action → user_required + record.
      const pre = await TOOL_HANDLERS.loopforge_gate_check(mgr, {
        submissionHandle: start.submissionHandle,
        action: {
          description: "Deploy the release to production",
          scope: ["prod-api"],
          effects: ["production", "publish"],
          reversibility: "unknown",
          authorization: "user_required",
        },
      });
      assert.equal(pre.error, undefined);
      const preRec = pre as { decision: string; risk: string; reasonCodes: string[]; gateId: string };
      assert.equal(preRec.decision, "user_required");
      assert.equal(preRec.risk, "high");
      assert.ok(preRec.reasonCodes.includes("effects:production"));
      assert.ok(typeof preRec.gateId === "string" && preRec.gateId.length > 0);
      const gateId = preRec.gateId;
      assert.ok(typeof pre.gateId === "string" && pre.gateId.length > 0);
      assert.ok(store.entries.some((e) => e.task_type === "gate_opened" && e.gate_id === gateId),
        "user_required preflight persists a gate_opened record");

      // Citing the unapproved gate → user_gate_unresolved reject.
      const blocked = await toolNext(mgr, {
        sessionId,
        evaluation: {
          outcome: "failed",
          output_summary: "Deployed but no human approved it yet.",
          should_continue: true,
          constraint_violations: [],
          gate_ids: [gateId],
          execution_report: {
            files_changed: ["deploy.yml"],

            claims: criterionClaims([], ["Complete the task"]),
          },
        },
      });
      assert.equal(blocked.enforcementAction, "reject", "unapproved citation must reject");
      assert.ok(String(blocked.enforcementReason ?? "").includes("not_approved"),
        "reason must report the unapproved citation");
      assert.ok(String(blocked.enforcementReason ?? "").includes("approved human decision"),
        "reason must describe the gate layer");
      const sessionAfter = mgr.get(sessionId);
      assert.equal(sessionAfter?.currentRound, 1, "reject must not advance the round");

      // Human approval via gate_resolve, then the citation passes.
      const resolved = await TOOL_HANDLERS.loopforge_gate_resolve(mgr, {
        sessionId,
        gateId,
        approved: true,
        note: "human reviewed and approved",
      });
      assert.equal(resolved.error, undefined);
      const accepted = await toolNext(mgr, {
        sessionId,
        evaluation: {
          outcome: "failed",
          output_summary: "Deployed with an approved gate.",
          should_continue: true,
          constraint_violations: [],
          gate_ids: [gateId],
          execution_report: {
            files_changed: ["deploy.yml"],

            claims: criterionClaims([], ["Complete the task"]),
          },
        },
      });
      assert.ok(!accepted.enforcementAction || accepted.enforcementAction === "accept",
        `approved citation must pass, got ${accepted.enforcementAction ?? "accept"}`);
      assert.equal(accepted.round, 2, "round advances after approval");
    } finally {
      resetPolicy();
    }
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// v3.3 — Round Contract end-to-end (schema → parse → compile → prompt)
// ═══════════════════════════════════════════════════════════════════════════

describe("MCP — Round Contract flow", async () => {
  let store: MemoryLoopStore;
  let mgr: SessionManager;

  beforeEach(() => {
    resetPolicy();
    installTestCommandProvider();
    store = new MemoryLoopStore();
    mgr = new SessionManager(store);
  });

  it("round_contract passes the evaluation schema", () => {
    const input = evalParam({
      outcome: "failed",
      shouldContinue: true,
    });
    input.round_contract = {
      work_item: "Implement auth",
      scope: ["src/auth"],
      items: [{ description: "login works", criterion_refs: [DEFAULT_CRITERION_ID], verify_with: ["run-tests"] }],
    };
    assert.doesNotThrow(() => {
      validateToolInput("loopforge_next", {
        submissionHandle: { sessionId: "s", roundId: "r", transactionId: "tx-r" },
        evaluation: input,
      });
    }, "a well-formed round_contract must pass loopforge_next schema validation");
  });

  it("a contract declared in round 1 renders as round 2's Current Task", async () => {
    const r1 = await mgr.create({ task: "Build the auth module", loopId: "contract-flow" });
    const sessionId = r1.sessionId;

    // Round 1's eval: honest partial progress + a declared contract for the
    // work the next round will execute under.
    const evalBlock = {
      outcome: "failed",
      output_summary: "Scaffolded auth; declared the round contract.",
      constraint_violations: [],
      should_continue: true,
      execution_report: {
        files_changed: ["src/auth.ts"],

        claims: criterionClaims([], [DEFAULT_CRITERION_ID]),
      },
      round_contract: {
        work_item: "Implement login flow",
        scope: ["src/auth"],
        // "verify" is what installTestCommandProvider configures. v3.8.1:
        // the strict boundary now runs on EVERY advance (not just through the
        // MCP handler), so an item binding an unconfigured command really is
        // rejected — this fixture has to name a command that exists.
        items: [{ description: "login works", criterion_refs: [DEFAULT_CRITERION_ID], verify_with: ["verify"] }],
      },
    };
    const r2 = await advanceWithHeld(mgr, sessionId, "Scaffolded the auth module.", evalBlock);
    assert.ok(r2.prompt !== null);
    assert.equal(r2.round, 2);
    assert.ok(r2.prompt.includes("**Implement login flow**"),
      "round 2 prompt must carry the contract as Current Task");
    assert.ok(r2.prompt.includes("login works"), "item descriptions render");
    assert.ok(r2.prompt.includes("- Verify via: verify"));
  });

  it("v3.8.1: the strict boundary runs on EVERY advance, not only through the MCP handler", async () => {
    // The boundary used to live in the tool handler, which made "strict" a
    // property of one transport: SessionManager.advance is exported from
    // index.ts, so a library caller got none of it. This calls advance
    // directly, with an item binding a command that is not configured.
    const r1 = await mgr.create({ task: "Build the auth module", loopId: "boundary-runtime" });
    const rejected = await advanceWithHeld(mgr, r1.sessionId, "Scaffolded.", {
      outcome: "failed",
      output_summary: "Scaffolded auth.",
      constraint_violations: [],
      should_continue: true,
      round_contract: {
        work_item: "Implement login flow",
        scope: ["src/auth"],
        items: [{ description: "login works", criterion_refs: [], verify_with: ["not-configured"] }],
      },
    });
    assert.equal(rejected.stopReason, undefined);
    assert.equal(rejected.submissionError?.code, "contract_invalid");
    assert.equal(rejected.prompt, null, "a rejected submission compiles no prompt");
    assert.ok(
      JSON.stringify(rejected.submissionError?.details ?? {}).includes("not-configured"),
      "the refusal names the offending command",
    );
  });

  it("v3.9.5: a new contract without work_item is contract_invalid, then retries", async () => {
    const r1 = await mgr.create({ task: "Build the auth module", loopId: "contract-work-item" });
    const invalid = evalParam({ outcome: "failed", shouldContinue: true });
    invalid.round_contract = {
      scope: ["src/auth"],
      items: [{
        description: "login works",
        criterion_refs: [DEFAULT_CRITERION_ID],
        verify_with: ["verify"],
      }],
    } as never;
    const rejected = await advanceWithHeld(mgr, r1.sessionId, "Scaffolded.", invalid);
    assert.equal(rejected.stopReason, undefined);
    assert.equal(rejected.submissionError?.code, "contract_invalid");
    assert.equal(rejected.prompt, null);
    assert.ok(
      JSON.stringify(rejected.submissionError?.details ?? {}).includes("missing_work_item"),
      "the refusal names the missing deliverable",
    );

    const valid = evalParam({ outcome: "failed", shouldContinue: true });
    valid.round_contract = {
      work_item: "Login flow is implemented",
      scope: ["src/auth"],
      items: [{
        description: "login works",
        criterion_refs: [DEFAULT_CRITERION_ID],
        verify_with: ["verify"],
      }],
    };
    const accepted = await advanceWithHeld(mgr, r1.sessionId, "Scaffolded.", valid);
    assert.ok(accepted.prompt !== null, "the same round retries with work_item");
    assert.ok(accepted.prompt.includes("**Login flow is implemented**"));
  });

  it("v4.0.0: handle identity is checked before the payload boundary", async () => {
    // A stale/unknown handle names an attempt, not a payload problem. It must
    // not be judged against the current prompt's reference space.
    const unknown = await mgr.advance(
      {
        sessionId: "no-such-session",
        roundId: "loop:no-such-session:round:1",
        transactionId: "tx-unknown",
      },
      "output",
      {
        success: "yes",
        output_summary: "done",
        constraint_violations: [],
        should_continue: true,
      },
    );
    assert.equal(unknown.submissionError?.code, "session_not_found");
    assert.match(String(unknown.stopDetail), /loopforge_status/,
      "the stale-session path points at status (view=all)");
    assert.match(String(unknown.stopDetail), /loopforge_resume/,
      "the stale-session path still points at resume");

    // A matching handle still gets the full payload boundary, and the invalid
    // attempt carries the same handle for a corrected retry.
    const started = await mgr.create({ task: "Payload-first handle", loopId: "payload-first" });
    const rejected = await mgr.advance(started.submissionHandle, "output", {
      success: "yes",
      output_summary: "done",
      constraint_violations: [],
      should_continue: true,
    });
    assert.equal(rejected.stopReason, undefined);
    assert.equal(rejected.submissionError?.code, "evaluation_invalid");
    assert.equal(rejected.submissionError?.code, "evaluation_invalid");
    assert.deepEqual(rejected.submissionHandle, started.submissionHandle);
  });

  it("a contract-less round stays byte-identical to pre-contract rendering", async () => {
    // No after-capable command: contract coverage does not apply, so the
    // Current Task falls back to the working objective.
    resetPolicy();
    const r1 = await mgr.create({ task: "Plain task", loopId: "contract-none" });
    const sessionId = r1.sessionId;
    const r2 = await advanceWithHeld(mgr, 
      sessionId,
      agentOutput({ outcome: "failed" }),
      evalParam({ outcome: "failed", shouldContinue: true }),
    );
    assert.ok(r2.prompt !== null);
    assert.ok(r2.prompt.includes("Plain task"), "original task stays the Current Task");
    assert.ok(!r2.prompt.includes("Acceptance conditions"),
      "no contract block without an active contract");
    assert.ok(!r2.prompt.includes("(rc-"),
      "no contract id without an active contract");
  });

  // ── v3.4: active-contract lifecycle through the real advance path ────────

  const CONTRACT = (workItem: string): SelfEvaluation["round_contract"] => ({
    work_item: workItem,
    scope: ["src/auth"],
    // "verify" is the command installTestCommandProvider configures.
    items: [{ description: "login works", criterion_refs: [DEFAULT_CRITERION_ID], verify_with: ["verify"] }],
  });

  /** Partial honest eval: success=false + a declared proposal (or none). */
  const honest = (
    met: string[],
    remaining: string[],
    contract?: SelfEvaluation["round_contract"],
  ): SelfEvaluation => ({
    outcome: "failed",
    output_summary: "Worked the round.",
    constraint_violations: [],
    should_continue: true,
    execution_report: {
      files_changed: ["src/auth.ts"],

      claims: criterionClaims(met, remaining),
    },
    ...(contract ? { round_contract: contract } : {}),
  });

  it("v3.8: the projection carries verified_subgoals after the loop stops", async () => {
    // The projection used to read only the committed rounds BELOW
    // session.currentRound — a bound that is only correct while the loop is
    // running. A stop leaves currentRound on the round it just committed, so
    // the final round was dropped and the projection contradicted audit and
    // explain about the very verification it exists to report.
    installTestCommandProvider();
    const started = await mgr.create({ task: "Ship the widget", loopId: "projection-stop", maxRounds: 4 });
    const subGoalId = deriveSubGoalId("projection-stop", 1, 0, "wire the widget");
    const contract: SelfEvaluation["round_contract"] = {
      work_item: "Slice A",
      scope: ["src/auth"],
      items: [{
        description: "widget works",
        criterion_refs: [],
          verify_with: ["verify"],
      }],
    };
    const itemId = deriveContractItemIds(contract.items)[0];

    // v3.9.4: a sub-goal must be committed/displayed before a contract can
    // cite it. Declare it in round 1, declare the contract in round 2.
    await advanceWithHeld(mgr, started.sessionId, "", {
      outcome: "failed",
      output_summary: "Declared the sub-goal and the contract.",
      constraint_violations: [],
      should_continue: true,
      emerged_subtasks: ["wire the widget"],
      round_contract: contract,
    });
    const stopped = await advanceWithHeld(mgr, started.sessionId, "", {
      outcome: "success",
      output_summary: "Verified the slice.",
      constraint_violations: [],
      should_continue: false,
      execution_report: {
        files_changed: [],

        claims: itemClaims([{ item_id: itemId, outcome: "met" }]),
      },
    });
    assert.equal(stopped.stopReason, "completed");

    // v3.9.6: the typed projection is removed; the audit reads the same
    // committed history and exposes the verified contract facts.
    const audit = await mgr.getAudit("projection-stop") as {
      contracts: { verifiedItems: number };
    } | null;
    assert.equal(audit?.contracts.verifiedItems, 1);
  });

  it("v3.4: rejection mid-contract keeps the ACTIVE contract as the retry's Current Task", async () => {
    const started = await mgr.create({
      task: "Build the auth module",
      loopId: "contract-reject-mid",
      maxRounds: 4,
    });
    const a = CONTRACT("Implement login flow");
    // Round 1 declares A → round 2's Current Task is A.
    const r2 = await advanceWithHeld(mgr, 
      started.sessionId,
      "",
      honest([], [DEFAULT_CRITERION_ID], a),
    );
    assert.equal(r2.round, 2);
    assert.ok(String(r2.prompt ?? "").includes("**Implement login flow**"),
      "round 2 must execute under the ACTIVE contract");

    // Round 2 submits a deterministic rejection (success with open criteria).
    const rejected = await advanceWithHeld(mgr, started.sessionId, "", {
      outcome: "success",
      output_summary: "premature success",
      constraint_violations: [],
      should_continue: false,
      execution_report: {
        files_changed: ["src/auth.ts"],
        claims: criterionClaims([], [DEFAULT_SUCCESS_CRITERION]),
      },
    });
    assert.equal(rejected.enforcementAction, "reject");
    assert.equal(rejected.level, "l0");
    // v3.4: the retry compiles WITHOUT last_round_result, yet the derived
    // ACTIVE contract still renders as the Current Task…
    assert.ok(String(rejected.prompt ?? "").includes("**Implement login flow**"),
      "the L0 retry must keep the contract as Current Task (derived, not last_round_result)");
    assert.ok(!String(rejected.prompt ?? "").includes("restate the Current Task's contract UNCHANGED"),
      "L0 retry stays lean — no restatement requirement");
  });

  it("v3.8: a verified contract closes and the Current Task reverts", async () => {
    const started = await mgr.create({
      task: "Build the auth module",
      loopId: "contract-satisfied-revert",
      maxRounds: 4,
    });
    const contract = CONTRACT("Implement login flow");
    const itemId = deriveContractItemIds(contract!.items)[0];
    const r2 = await advanceWithHeld(mgr, started.sessionId, "", honest([], [DEFAULT_CRITERION_ID], contract));
    assert.ok(String(r2.prompt ?? "").includes("**Implement login flow**"));

    // v3.8: the item closes only when its bound command was observed passing
    // (the "verify" provider is installed for this suite and passes), so the
    // contract closes and the Current Task reverts to the original task.
    const r3 = await advanceWithHeld(mgr, started.sessionId, "", {
      outcome: "failed",
      output_summary: "Ran the bound verification command.",
      constraint_violations: [],
      should_continue: true,
      execution_report: {
        files_changed: ["src/auth.ts"],

        claims: itemClaims([{ item_id: itemId, outcome: "met" }]),
      },
    });
    assert.equal(r3.round, 3);
    assert.ok(String(r3.prompt ?? "").includes("Build the auth module"),
      "a closed contract reverts the Current Task to the original task");
    assert.ok(!String(r3.prompt ?? "").includes("**Implement login flow**"),
      "the closed contract must stop rendering");
  });

  it("v4.0.6: a premature replacement is rejected — the open contract continues", async () => {
    const started = await mgr.create({
      task: "Build the auth module",
      loopId: "contract-premature-replace",
      maxRounds: 4,
    });
    const a = CONTRACT("Implement login flow");
    const b = CONTRACT("Implement the admin panel");
    const r2 = await advanceWithHeld(mgr, started.sessionId, "", honest([], [DEFAULT_CRITERION_ID], a));
    assert.ok(String(r2.prompt ?? "").includes("**Implement login flow**"));
    // v4.0.6: B is a different proposal while A is still open and carries no
    // supersedes, so the round is rejected instead of silently saving B.
    const rejected = await advanceWithHeld(mgr, started.sessionId, "", honest([], [DEFAULT_CRITERION_ID], b));
    assert.equal(rejected.enforcementAction, "reject");
    assert.match(String(rejected.enforcementReason ?? ""), /still open/);
    assert.equal(rejected.stopReason, undefined, "a rejected attempt does not stop the loop");
    assert.equal(
      mgr.get(started.sessionId)?.currentRound,
      2,
      "the rejected attempt does not advance the round",
    );
    // The retry restates A unchanged; no supersedes is needed to continue it.
    const retry = await advanceWithHeld(mgr, started.sessionId, "", honest([], [DEFAULT_CRITERION_ID], a));
    assert.equal(retry.round, 3);
    assert.ok(String(retry.prompt ?? "").includes("**Implement login flow**"));
  });

  it("v3.5: status exposes the active contract and replay rows carry the proposals", async () => {
    const started = await mgr.create({
      task: "Build the auth module",
      loopId: "contract-display",
      maxRounds: 4,
    });
    const a = CONTRACT("Implement login flow");
    const r2 = await advanceWithHeld(mgr, started.sessionId, "", honest([], [DEFAULT_CRITERION_ID], a));
    assert.ok(String(r2.prompt ?? "").includes("**Implement login flow**"));

    // Session view: the ACTIVE contract governing the next round.
    const status = await TOOL_HANDLERS.loopforge_status(mgr, { sessionId: started.sessionId });
    assert.equal(
      (status.activeContract as { work_item?: string } | null)?.work_item,
      "Implement login flow",
      "the session view must expose the derived ACTIVE contract",
    );

    // Replay rows: the declaring round carries its proposal; the round
    // without a contract carries none.
    const replay = await TOOL_HANDLERS.loopforge_replay(mgr, { sessionId: started.sessionId });
    const timeline = (replay.timeline as Array<Record<string, unknown>>) ?? [];
    const row1 = timeline.find((t) => t.round === 1);
    assert.equal(
      (row1?.proposal as { work_item?: string } | null)?.work_item,
      "Implement login flow",
      "round 1's committed proposal must appear on its replay row",
    );
    const row2 = timeline.find((t) => t.round === 2);
    assert.equal(row2?.proposal, undefined, "contract-less rounds carry no proposal key");
  });

  it("status by loopId exposes the same live projections as by sessionId", async () => {
    const started = await mgr.create({
      task: "Build the auth module",
      loopId: "status-projections-by-loop-id",
      maxRounds: 4,
    });
    const a = CONTRACT("Implement login flow");
    const r2 = await advanceWithHeld(
      mgr,
      started.sessionId,
      "",
      honest([], [DEFAULT_CRITERION_ID], a),
    );
    assert.ok(String(r2.prompt ?? "").includes("**Implement login flow**"));

    const bySession = await TOOL_HANDLERS.loopforge_status(mgr, {
      sessionId: started.sessionId,
    });
    const byLoop = await TOOL_HANDLERS.loopforge_status(mgr, {
      loopId: "status-projections-by-loop-id",
    });

    const handle = byLoop.submissionHandle as {
      sessionId?: unknown;
      roundId?: unknown;
      transactionId?: unknown;
    } | null;
    assert.ok(handle, "status by loopId returns a held handle");
    assert.equal(handle.sessionId, started.sessionId);
    assert.equal(typeof handle.roundId, "string");
    assert.equal(typeof handle.transactionId, "string");

    const contract = byLoop.activeContract as { work_item?: string } | null;
    assert.equal(contract?.work_item, "Implement login flow");
    const receipt = byLoop.last_submission as { record?: unknown } | null;
    assert.equal(receipt?.record, "committed");

    assert.deepEqual(byLoop.submissionHandle, bySession.submissionHandle);
    assert.deepEqual(byLoop.activeContract, bySession.activeContract);
    assert.equal(byLoop.submission_guidance, undefined,
      "status carries no per-round guidance projection");
    assert.deepEqual(byLoop.last_submission, bySession.last_submission);
    assert.ok(!("prompt" in byLoop), "status never returns the held prompt");
  });
});

describe("MCP — audit & vault replay (v3.3.1)", async () => {
  let store: MemoryLoopStore;
  let mgr: SessionManager;

  beforeEach(() => {
    resetPolicy();
    installTestCommandProvider();
    store = new MemoryLoopStore();
    mgr = new SessionManager(store);
  });

  async function commitTwoRounds(): Promise<string> {
    const start = await TOOL_HANDLERS.loopforge_start(mgr, { task: "Audit ERC20", maxRounds: 20 });
    const sessionId = String(start.sessionId);
    let submissionHandle = start.submissionHandle;
    for (let i = 1; i <= 2; i++) {
      const advanced = await toolNext(mgr, {
        sessionId,
        evaluation: {
          outcome: "failed",
          output_summary: `Round ${i} progress`,
          constraint_violations: [],
          should_continue: true,
          execution_report: {
            files_changed: [`src/r${i}.ts`],

            claims: criterionClaims([], ["Complete the task"]),
          },
        },
      });
      submissionHandle = advanced.submissionHandle;
    }
    const started = mgr.get(sessionId);
    return started!.loopId;
  }

  it("view=audit judges COMMITTED rounds (v3.3.1)", async () => {
    // Regression: getAudit queried without feedback entries, so the audit
    // never saw a committed decision and always reported an empty pass.
    const loopId = await commitTwoRounds();
    const audit = await TOOL_HANDLERS.loopforge_status(mgr, { view: "audit", loopId });
    assert.ok(Array.isArray(audit.rounds), "audit must expose a rounds list");
    assert.ok(audit.rounds.length >= 2,
      `committed rounds must be auditable (got ${audit.rounds.length})`);
    assert.equal(typeof audit.verdict, "string");
  });

  it("session view surfaces the engine session lifetime (v3.3.1)", async () => {
    const start = await TOOL_HANDLERS.loopforge_start(mgr, { task: "Lifetime probe" });
    const sessionId = String(start.sessionId);
    const view = await TOOL_HANDLERS.loopforge_status(mgr, { view: "session", sessionId });
    const metrics = view.metrics as Record<string, unknown>;
    assert.ok(typeof metrics?.startedAt === "number" && (metrics.startedAt as number) > 0,
      "engine sessionStart must be surfaced, not dead: " + JSON.stringify(metrics));
    assert.ok(typeof metrics?.sessionAgeSeconds === "number" && (metrics.sessionAgeSeconds as number) >= 0);
  });

  it("view=audit reports no audit data for a loop with zero committed rounds", async () => {
    const start = await TOOL_HANDLERS.loopforge_start(mgr, { task: "Never commits" });
    const loopId = mgr.get(String(start.sessionId))!.loopId;
    const audit = await TOOL_HANDLERS.loopforge_status(mgr, { view: "audit", loopId });
    assert.equal(audit.error, "state_unavailable",
      "a loop without committed decisions must not be solemnly passed: " + JSON.stringify(audit));
    assert.ok(String(audit.errorMessage ?? "").includes("no audit data"));
    const missing = await TOOL_HANDLERS.loopforge_status(mgr, {
      view: "audit",
      loopId: "no-such-loop",
    });
    assert.equal(missing.error, "state_unavailable",
      "a nonexistent loop must not audit as passed");
    assert.ok(String(missing.errorMessage ?? "").includes("no audit data"));
  });

  it("replays a loop straight from the vault after restart (v3.3.1)", async () => {
    const loopId = await commitTwoRounds();
    // New manager over the SAME store — no in-memory session survives.
    const restarted = new SessionManager(store);
    const replay = await TOOL_HANDLERS.loopforge_replay(restarted, { loopId });
    assert.equal(replay.error, undefined, JSON.stringify(replay));
    assert.equal(replay.loopId, loopId);
    const timeline = replay.timeline as unknown as unknown[];
    assert.ok(Array.isArray(timeline) && timeline.length >= 2,
      `vault replay must return the committed timeline (got ${String(timeline?.length)})`);
    const missing = await TOOL_HANDLERS.loopforge_replay(restarted, { loopId: "no-such-loop" });
    assert.equal(missing.error, "state_unavailable", JSON.stringify(missing));
    assert.ok(String(missing.errorMessage ?? "").includes("no committed rounds"));
  });
});
