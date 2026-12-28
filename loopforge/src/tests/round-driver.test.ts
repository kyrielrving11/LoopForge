import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LoopForgeEngine } from "../engine.js";
import { RoundDriver } from "../round-driver.js";
import {
  makeLoopCompileRequest,
} from "../protocol.js";
import type { LoopCompileRequest } from "../protocol.js";
import { MemoryLoopStore, installTestCommandProvider, evaluationFor, queryLoopEntries } from "./_helpers.js";
import { deriveEvidenceCapability, EvidenceCollector } from "../evidence-provider.js";
import { loadCommittedHistory } from "../history.js";
import { getPolicy } from "../policy.js";

// The capability tests expect a configured after-phase command.
installTestCommandProvider();

function request(loopId: string): LoopCompileRequest {
  return makeLoopCompileRequest({
    loop_id: loopId,
    round: 1,
  });
}

describe("RoundDriver", () => {
  it("rejects structural and memory defects before evidence, and missing results before commit", async t => {
    const loopId = "driver-preflight";
    const store = new MemoryLoopStore();
    const driver = new RoundDriver(new LoopForgeEngine(store), store);
    const policy = getPolicy().evidence;
    const saved = policy.providers;
    t.after(() => { policy.providers = saved; });
    policy.providers = [];
    const { snapshot } = (await driver.prepare(request(loopId), loopId, 1))!;
    const collect = t.mock.method(EvidenceCollector.prototype, "collectAsync", async () => []);
    const complete = (raw: unknown) => driver.complete({ snapshot, loopId,
      selfEval: raw as import("../protocol.js").SelfEvaluation,
      lease: { ownerId: "driver-test", leaseEpoch: 0 } });
    for (const raw of [
      { decision: "complete", memory_patch: {}, next_context: null },
      { decision: "blocked", memory_patch: {}, blocker: " " },
      { decision: "continue", next_context: "same_invocation", memory_patch: { remove: ["missing"] } },
    ]) await assert.rejects(complete(raw), { code: "evaluation_contract_invalid" });
    assert.equal(collect.mock.callCount(), 0);
    await assert.rejects(complete(evaluationFor()), /Missing after observation for enabled command/);
    policy.providers = ["git"];
    await assert.rejects(complete(evaluationFor()), /Missing after observation for enabled provider/);
    assert.equal(store.readRound(loopId, 1), null);
    assert.equal(snapshot.phase, "prompted");
    collect.mock.restore();
    policy.providers = [];
    const result = await complete({ decision: "complete", memory_patch: {}, claims: ["discard"] });
    assert.equal(result.outcome.result.stopReason, "completed");
    assert.equal(result.outcome.snapshot.normalizationDiagnostics?.[0]?.path, "claims");
    assert.deepEqual(result.outcome.snapshot.evaluation, { decision: "complete", memory_patch: {} });
    assert.equal(result.actualEvidence.filter(o => o.kind === "command").length, 1);
  });

  it("produces the same prompt artifact for Runtime and MCP-equivalent state", async () => {
    const left = await new RoundDriver(
      new LoopForgeEngine(new MemoryLoopStore()),
    ).prepare(request("driver-parity"), "driver-parity", 1);
    const right = await new RoundDriver(
      new LoopForgeEngine(new MemoryLoopStore()),
    ).prepare(request("driver-parity"), "driver-parity", 1);

    assert.ok(left?.artifact);
    assert.ok(right?.artifact);
    assert.equal(left.prompt, right.prompt);
    assert.equal(left.artifact.promptHash, right.artifact.promptHash);
    assert.equal(left.artifact.stateHash, right.artifact.stateHash);
    assert.equal(left.snapshot.phase, "prompted");
  });

  it("derives the prepared round capability from an available Git baseline and configured command", async (t) => {
    // The checkout running the suite may be an exported source tree.
    const cwd = process.cwd();
    const repo = mkdtempSync(join(tmpdir(), "lf-driver-capability-"));
    t.after(() => {
      process.chdir(cwd);
      rmSync(repo, { recursive: true, force: true, maxRetries: 5 });
    });
    process.chdir(repo);
    execFileSync("git", ["init", "-q"]);
    execFileSync("git", ["-c", "user.name=LoopForge", "-c", "user.email=test@example.invalid",
      "commit", "--allow-empty", "--no-gpg-sign", "-qm", "fixture"]);
    // The prepared round used to CARRY this fact in a field no production
    // consumer read: the surfaces that speak about capability (MCP
    // start/next/status, the warning list) call the derivation themselves,
    // with the same policy and the same baseline. v3.8.1 deleted the field —
    // a second copy of a fact is a second thing that can go stale.
    const prepared = await new RoundDriver(
      new LoopForgeEngine(new MemoryLoopStore()),
    ).prepare(request("driver-capability"), "driver-capability", 1);
    assert.ok(prepared);

    const capability = deriveEvidenceCapability(getPolicy(), prepared.evidenceBaseline);
    // installTestCommandProvider configures "verify" (enabled, after-phase).
    assert.equal(capability.schemaVersion, 1);
    assert.deepEqual(
      capability.commands.map((command) => [command.commandId, command.ready]),
      [["verify", true]],
    );
    assert.equal(capability.verificationConfigured, true);
    assert.deepEqual(
      capability.providers.map((provider) => provider.providerId),
      ["git"],
      "the default policy configures the git provider",
    );
    assert.deepEqual(capability.warnings, [],
      "a configured provider and an enabled command need no warning");
  });

  it("compiles a new L0 artifact for a rejected attempt without a commit", async () => {
    const store = new MemoryLoopStore();
    const driver = new RoundDriver(
      new LoopForgeEngine(store),
      store,
    );
    const initial = await driver.prepare(
      request("driver-retry"),
      "driver-retry",
      1,
    );
    assert.ok(initial);
    const rejected = {
      ...initial.snapshot,
      phase: "rejected" as const,
      updatedAt: Date.now(),
    };

    const retry = await driver.prepareRetry(
      request("driver-retry"),
      rejected,
      "The claimed result is missing required evidence.",
    );

    assert.ok(retry?.artifact);
    assert.equal(retry.snapshot.roundId, initial.snapshot.roundId);
    assert.equal(retry.snapshot.attempt, 2);
    assert.equal(retry.snapshot.phase, "prompted");
    assert.equal(retry.level, "l0");
    assert.match(retry.prompt, /missing required evidence/);
    assert.equal(
      queryLoopEntries(store, "driver-retry", { prefix: "loop:driver-retry:r1" }).length,
      0,
      "a compile or retry writes no Vault history",
    );
  });

  it("merges the committed round's truth into the compile context (cross-round features)", async () => {
    const store = new MemoryLoopStore();
    const engine = new LoopForgeEngine(store);
    const driver = new RoundDriver(engine, store);

    // Round 1: the agent reports a discovered constraint and execution
    // evidence — everything the cross-round compiler features depend on.
    // Regression: the round-2 compile used to see only the 8 compile-time
    // lineage fields, silently disabling the cross-round arms.
    const p1 = await driver.prepare(
      request("driver-cross-round"),
      "driver-cross-round",
      1,
    );
    const eval1 = evaluationFor({
      decision: "continue",
      outputSummary: "Implemented the parser.",
    });
    const c1 = await driver.complete({
      snapshot: p1!.snapshot,
      loopId: "driver-cross-round",
      selfEval: eval1,
      lease: { ownerId: "driver-test", leaseEpoch: 0 },
    });
    assert.equal(c1.outcome.result.action, "continue");

    // The round-2 compile context must carry the committed round's truth.
    const history = loadCommittedHistory(engine.getStore(), "driver-cross-round");
    assert.equal(history.rounds.length, 1);
    const view = history.rounds[0]!;
    assert.equal(view.evaluation?.output_summary, "Implemented the parser.");
    assert.equal(view.evaluation?.decision, "continue");
  });

  it("compiling is pure: prepare returns the state-file content and writes no file", async () => {
    // v4.1.7: the derived state file is published only after an authoritative
    // save. A direct RoundDriver.prepare is a pure compile: it hands the
    // caller the content but never touches the workspace.
    const loopId = "driver-state-pure";
    const store = new MemoryLoopStore();
    const engine = new LoopForgeEngine(store);
    const driver = new RoundDriver(engine, store);
    const statePath = join(process.cwd(), ".loopforge", "state", `${loopId}-state.md`);
    rmSync(statePath, { force: true });
    try {
      const p1 = await driver.prepare(request(loopId), loopId, 1);
      assert.ok(p1, "round 1 must prepare");
      assert.equal(typeof p1!.stateFileContent, "string");
      assert.ok(p1!.stateFileContent!.includes("Derived from the visible branch"),
        "the compile produces the derived content");
      assert.equal(existsSync(statePath), false,
        "compiling never writes the derived state file");
    } finally {
      rmSync(statePath, { force: true });
    }
  });
});
