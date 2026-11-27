/** Tests for RoundLifecycle — the round state machine extracted from
 *  SessionManager (v2.14 decomposition).
 *
 *  Crash recovery (reconstructSession / reconcileCommittedRound) is tested
 *  directly against a fake registry — no full MCP stack needed.
 *  Uses MemoryLoopStore from _helpers.js — no disk I/O.
 */

import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import {
  MemoryLoopStore,
  installTestCommandProvider,
  criterionClaims,
  promptArtifact,
} from "./_helpers.js";
import { advanceWithHeld } from "./_helpers.js";
import { resetPolicy } from "../policy.js";
import { LoopForgeEngine } from "../engine.js";
import { SessionManager } from "../mcp/session.js";
import { RoundLifecycle } from "../mcp/round-lifecycle.js";
import type { McpSession, SessionRegistry } from "../mcp/round-lifecycle.js";
import { RoundDriver } from "../round-driver.js";
import { prepareRoundTransaction } from "../round-transaction.js";
import { VaultSessionStateStore } from "../storage.js";
import { SessionLeaseConflictError } from "../storage.js";
import { StorageCorruptionError } from "../loop-store.js";
import type { LoopStore, VaultEntry } from "../loop-store.js";
import type { SelfEvaluation } from "../protocol.js";

// ═══════════════════════════════════════════════════════════════════════════
// Helpers
// ═══════════════════════════════════════════════════════════════════════════

/** A fake SessionRegistry backed by a plain map. Lets us test the lifecycle
 *  without a SessionManager. */
function makeRegistry(): SessionRegistry & {
  upsert(s: McpSession): void;
  get(id: string): McpSession | undefined;
  values(): Iterable<McpSession>;
} {
  const map = new Map<string, McpSession>();
  return {
    get: (id: string) => map.get(id),
    values: () => map.values(),
    upsert: (s: McpSession) => { map.set(s.sessionId, s); },
    finalizeDeferredStop: () => false,
  };
}

function makeLifecycle(
  store: LoopStore,
  registry: SessionRegistry,
  opts: { ownerId?: string } = {},
): RoundLifecycle {
  return new RoundLifecycle({
    store,
    sessionStore: new VaultSessionStateStore(store),
    registry,
    terminalSinks: new Set(),
    ownerId: opts.ownerId ?? "test-owner",
    leaseMs: 60_000,
  });
}

/** Build a session_state VaultEntry with default lineage fields. */
function makeSessionEntry(overrides: {
  loopId: string;
  status?: McpSession["status"];
  currentRound?: number;
  sessionId?: string;
  roundSnapshot?: Record<string, unknown> | null;
}): VaultEntry {
  return {
    task_id: `loop:${overrides.loopId}:session`,
    task_type: "session_state",
    timestamp: new Date().toISOString(),
    loop_id: overrides.loopId,
    task: "Test task",
    loop_lineage: {
      session_id: overrides.sessionId ?? null,
      current_round: overrides.currentRound ?? 1,
      max_rounds: 20,
      status: overrides.status ?? "running",
      created_at: Date.now(),
      consecutive_rejections: 0,
      last_rejection_check: "",
      round_snapshot: overrides.roundSnapshot ?? null,
      last_self_eval: null,
      lease_owner: "",
      lease_expires_at: 0,
    },
  };
}

/** SelfEvaluation with minimal execution evidence so the enforcement gate
 *  doesn't reject the round (same shape as mcp.test.ts agentOutput). */
function evalFor(opts: {
  success?: boolean;
  outcome?: "success" | "partial" | "failed" | "blocked";
  shouldContinue?: boolean;
}): SelfEvaluation {
  const outcome = opts.outcome ?? (opts.success ?? true ? "success" : "failed");
  const success = outcome === "success";
  const shouldContinue = opts.shouldContinue ?? true;
  return {
    outcome,
    output_summary: "Completed the task successfully.",
    constraint_violations: [],
    should_continue: shouldContinue,
    ...(shouldContinue
      ? {
          round_contract: {
            work_item: "test slice",
            items: [{ description: "acceptance", verify_with: ["verify"] }],
          },
        }
      : {}),
    execution_report: success
      ? {
          files_changed: ["src/test.ts"],
          claims: criterionClaims([], []),
        }
      : undefined,
  } as SelfEvaluation;
}

// ═══════════════════════════════════════════════════════════════════════════
// Tests
// ═══════════════════════════════════════════════════════════════════════════

describe("RoundLifecycle — reconstructSession", async () => {
  let store: MemoryLoopStore;
  let lifecycle: RoundLifecycle;

  beforeEach(() => {
    resetPolicy();
    // v3.3: success claims need machine-backed evidence.
    installTestCommandProvider();
    store = new MemoryLoopStore();
    lifecycle = makeLifecycle(store, makeRegistry());
  });

  it("reconstructs a running entry with all lineage fields mapped", () => {
    const snapshot = prepareRoundTransaction("loop-a", 3, []);
    const entry = makeSessionEntry({
      loopId: "loop-a",
      sessionId: "sess-1",
      currentRound: 3,
      roundSnapshot: JSON.parse(JSON.stringify(snapshot)) as Record<string, unknown>,
    });
    (entry.loop_lineage as Record<string, unknown>).consecutive_rejections = 1;
    (entry.loop_lineage as Record<string, unknown>).last_rejection_check = "R4";

    const session = lifecycle.reconstructSession(entry)!;
    assert.ok(session, "running entry must reconstruct");
    assert.equal(session.sessionId, "sess-1");
    assert.equal(session.loopId, "loop-a");
    assert.equal(session.currentRound, 3);
    assert.equal(session.status, "running");
    // v4.0.9: the persisted counters are no longer authoritative; the
    // projection is refreshed from committed governance events on resume.
    assert.equal(session.consecutiveRejections, 0);
    assert.equal(session.lastRejectionCheck, "");
    // Evidence baseline comes from the persisted snapshot
    assert.deepEqual(session.roundSnapshot?.beforeEvidence, snapshot.beforeEvidence);
    assert.equal(session.roundSnapshot?.roundId, snapshot.roundId);
  });

  it("rejects paused/stopped entries unless allowPaused is set", () => {
    const paused = makeSessionEntry({ loopId: "loop-p", status: "paused" });
    assert.equal(lifecycle.reconstructSession(paused), null);
    const resumed = lifecycle.reconstructSession(paused, true);
    assert.ok(resumed);
    assert.equal(resumed.status, "paused");

    const stopped = makeSessionEntry({ loopId: "loop-s", status: "stopped" });
    assert.equal(lifecycle.reconstructSession(stopped), null);
    assert.equal(lifecycle.reconstructSession(stopped, true), null);
  });

  it("round-trips save → reconstruct across a process restart", () => {
    const engine = new LoopForgeEngine(store);
    const original: McpSession = {
      sessionId: "sess-rt",
      loopId: "loop-rt",
      task: "Round trip",
      engine,
      currentRound: 4,
      maxRounds: 20,
      status: "running",
      createdAt: Date.now(),
      consecutiveRejections: 0,
      lastRejectionCheck: "",
      roundSnapshot: prepareRoundTransaction(
        "loop-rt",
        4,
        [],
        promptArtifact({
          roundId: "loop:loop-rt:round:4",
          round: 4,
          renderedPrompt: "persisted prompt",
          level: "l1",
          warnings: ["warn"],
        }),
        { branchId: "loop:loop-rt:branch:root" },
      ),
    };

    lifecycle.save(original, { expectAbsent: true });

    // "New process": fresh lifecycle over the same store
    const restarted = makeLifecycle(store, makeRegistry());
    const entry = new VaultSessionStateStore(store).load("loop-rt")!;
    const recovered = restarted.reconstructSession(entry)!;

    assert.equal(recovered.loopId, "loop-rt");
    assert.equal(recovered.currentRound, 4);
    assert.equal(recovered.roundSnapshot?.promptArtifact?.renderedPrompt, "persisted prompt");
    assert.equal(recovered.roundSnapshot?.promptArtifact?.level, "l1");
    assert.deepEqual(recovered.roundSnapshot?.promptArtifact?.warnings, ["warn"]);
  });

  it("survives a restart with the in-flight entrypoint trust intact", () => {
    // v3.8.3: the trust baseline is what makes the entrypoint check absolute.
    // Losing it across a crash would silently downgrade the round to the
    // git-delta rule — the agent must not be able to erase it by restarting.
    const engine = new LoopForgeEngine(store);
    const trust = { "verify.js": "33188:abc", "gone.js": "missing" };
    const original: McpSession = {
      sessionId: "sess-trust",
      loopId: "loop-trust",
      task: "Trust round trip",
      engine,
      currentRound: 2,
      maxRounds: 20,
      status: "running",
      createdAt: Date.now(),
      consecutiveRejections: 0,
      lastRejectionCheck: "",
      entrypointTrust: trust,
      roundSnapshot: prepareRoundTransaction("loop-trust", 2, []),
    };

    lifecycle.save(original, { expectAbsent: true });

    const restarted = makeLifecycle(store, makeRegistry());
    const entry = new VaultSessionStateStore(store).load("loop-trust")!;
    const recovered = restarted.reconstructSession(entry)!;
    assert.deepEqual(recovered.entrypointTrust, trust);
  });

  it("degrades a corrupt entrypoint trust to no baseline instead of failing", () => {
    // Best-effort by design: a damaged value drops the absolute arm and the
    // round still runs on the git-delta rule. It must never cost the round.
    const dirty = makeSessionEntry({ loopId: "loop-bad-trust" });
    (dirty.loop_lineage as Record<string, unknown>).entrypoint_trust = {
      "ok.js": "33188:abc",
      "corrupt.js": 42,
    };
    const recovered = lifecycle.reconstructSession(dirty)!;
    assert.deepEqual(recovered.entrypointTrust, { "ok.js": "33188:abc" });
  });

  it("surfaces round-sequence gaps at load time (reconstructSession)", () => {
    const store = new MemoryLoopStore();
    // Session entry claims the loop is running
    store.writeSession("gap-loop", {
      schemaVersion: 1,
      loopId: "gap-loop",
      updatedAt: new Date().toISOString(),
      entry: {
        task_id: "loop:gap-loop:session",
        task_type: "session_state",
        loop_id: "gap-loop",
        loop_lineage: { session_id: "sess-gap", status: "running", current_round: 4 },
      },
    });
    // Rounds 1 and 3 committed — round 2 was deleted
    store.writeRound("gap-loop", {
      schemaVersion: 1,
      loopId: "gap-loop",
      round: 1,
      sequence: 1,
      updatedAt: new Date().toISOString(),
      events: [],
    });
    store.writeRound("gap-loop", {
      schemaVersion: 1,
      loopId: "gap-loop",
      round: 3,
      sequence: 3,
      updatedAt: new Date().toISOString(),
      events: [],
    });

    // v2.14: reconstructing a gapped loop must surface the corruption —
    // previously the gap was only visible through the read-only audit.
    const lifecycle = makeLifecycle(store, makeRegistry());
    const entry = new VaultSessionStateStore(store).load("gap-loop")!;
    assert.throws(
      () => lifecycle.reconstructSession(entry),
      (error: unknown) =>
        error instanceof StorageCorruptionError && error.kind === "sequence_gap",
    );
  });

  it("throws SessionLeaseConflictError when another owner holds the lease", () => {
    const engine = new LoopForgeEngine(store);
    const session: McpSession = {
      sessionId: "sess-conflict",
      loopId: "loop-conflict",
      task: "Conflict",
      engine,
      currentRound: 1,
      maxRounds: 20,
      status: "running",
      createdAt: Date.now(),
      consecutiveRejections: 0,
      lastRejectionCheck: "",
    };

    // Process A persists a running session — its entry carries lease_owner A
    const ownerA = makeLifecycle(store, makeRegistry(), { ownerId: "owner-A" });
    ownerA.save(session, { expectAbsent: true });

    // Process B tries to persist its running session for the same loop —
    // the cross-process fence must reject the write.
    const ownerB = makeLifecycle(store, makeRegistry(), { ownerId: "owner-B" });
    assert.throws(
      () => ownerB.save({ ...session, sessionId: "sess-conflict-B" }),
      SessionLeaseConflictError,
    );
  });
});

describe("RoundLifecycle — resume / crash window", async () => {
  let store: MemoryLoopStore;
  let lifecycle: RoundLifecycle;

  beforeEach(() => {
    resetPolicy();
    // v3.3: success claims need machine-backed evidence.
    installTestCommandProvider();
    store = new MemoryLoopStore();
    lifecycle = makeLifecycle(store, makeRegistry());
  });

  it("resume returns the held prompt without recompiling", async () => {
    const session: McpSession = {
      sessionId: "sess-held",
      loopId: "loop-held",
      task: "Held",
      engine: new LoopForgeEngine(store),
      currentRound: 2,
      maxRounds: 20,
      status: "running",
      createdAt: Date.now(),
      consecutiveRejections: 0,
      lastRejectionCheck: "",
      roundSnapshot: prepareRoundTransaction(
        "loop-held",
        2,
        [],
        promptArtifact({
          roundId: "loop:loop-held:round:2",
          round: 2,
          renderedPrompt: "HELD-PROMPT",
          level: "l2",
        }),
        { branchId: "loop:loop-held:branch:root" },
      ),
    };

    const result = await lifecycle.resume(session);
    assert.equal(result.prompt, "HELD-PROMPT");
    assert.equal(result.round, 2);
    assert.equal(
      session.roundSnapshot?.promptArtifact?.renderedPrompt,
      "HELD-PROMPT",
      "prompt not consumed",
    );
    // v4.0.2: the boundary is projected from the held artifact, and a second
    // delivery of the same held prompt does not create a new boundary.
    assert.equal(result.contextMode, "fresh_invocation");
    assert.equal(result.contextReason, "agent_requested");
    const again = await lifecycle.resume(session);
    assert.equal(again.contextMode, result.contextMode);
    assert.equal(again.contextReason, result.contextReason);
  });

  it("resume recovers a missing round-1 prompt and persists it", async () => {
    const session: McpSession = {
      sessionId: "sess-legacy-resume",
      loopId: "loop-legacy-resume",
      task: "Legacy resume",
      engine: new LoopForgeEngine(store),
      currentRound: 1,
      maxRounds: 20,
      status: "running",
      createdAt: Date.now(),
      consecutiveRejections: 0,
      lastRejectionCheck: "",
    };
    lifecycle.save(session, { expectAbsent: true });

    const result = await lifecycle.resume(session);
    assert.ok(result.prompt, "legacy resume compiles a prompt");
    assert.ok(result.prompt!.includes("LoopForge"));
    assert.equal(result.round, 1);
    assert.equal(result.contextMode, "fresh_invocation");
    assert.equal(result.contextReason, "first_round");
    // Persisted for cross-process recovery
    const persisted = new VaultSessionStateStore(store).load("loop-legacy-resume")!;
    const lineage = persisted.loop_lineage as Record<string, unknown>;
    const roundSnapshot = lineage.round_snapshot as Record<string, unknown>;
    const artifact = roundSnapshot.promptArtifact as Record<string, unknown>;
    assert.equal(artifact.renderedPrompt, result.prompt);
  });

  it("crash window: committed continue-round recovered on resume", async () => {
    const mgr = new SessionManager(store);
    const start = await mgr.create({ task: "Crash continue", loopId: "crash-cont" });
    const sid = String(start.sessionId);
    const session = mgr.get(sid)!;

    // Agent's round 1 commits, but the process crashes before the prompt
    // for round 2 is compiled — session state still points at round 1.
    await new RoundDriver(session.engine, store).complete({
      snapshot: session.roundSnapshot!,
      loopId: session.loopId,
      task: session.task,
      maxRounds: session.maxRounds,
      selfEval: evalFor({ outcome: "partial", shouldContinue: true }),
      consecutiveRejections: 0,
      lease: session.leaseToken!,
    });

    // "New process": the old process releases its lease on close() (same-pid
    // acquireLease refuses to take over while the owner is alive), then
    // claim the lease like production resume() does via claimSessionEntry.
    mgr.close();
    const restarted = makeLifecycle(store, makeRegistry());
    const sessionStore = new VaultSessionStateStore(store);
    sessionStore.acquireLease("crash-cont", "test-owner", 60_000);
    const entry = sessionStore.load("crash-cont")!;
    const recovered = restarted.reconstructSession(entry)!;
    const result = await restarted.resume(recovered);

    assert.equal(result.round, 2, "committed continue advances to the next round");
    assert.ok(result.prompt, "next round prompt compiled");
    assert.equal(recovered.currentRound, 2);
  });

  it("crash window: committed stop-round returns the terminal result", async () => {
    const mgr = new SessionManager(store);
    const start = await mgr.create({ task: "Crash stop", loopId: "crash-stop" });
    const sid = String(start.sessionId);
    const session = mgr.get(sid)!;

    await new RoundDriver(session.engine, store).complete({
      snapshot: session.roundSnapshot!,
      loopId: session.loopId,
      task: session.task,
      maxRounds: session.maxRounds,
      selfEval: evalFor({ outcome: "success", shouldContinue: false }),
      consecutiveRejections: 0,
      lease: session.leaseToken!,
    });

    mgr.close();
    const restarted = makeLifecycle(store, makeRegistry());
    const sessionStore = new VaultSessionStateStore(store);
    sessionStore.acquireLease("crash-stop", "test-owner", 60_000);
    const entry = sessionStore.load("crash-stop")!;
    const recovered = restarted.reconstructSession(entry)!;
    const result = await restarted.resume(recovered);

    assert.equal(result.prompt, null);
    assert.equal(result.stopReason, "completed");
    assert.equal(recovered.status, "stopped");
  });
});

describe("RoundLifecycle — advance", async () => {
  it("commit fence stops compile when the session is paused mid-advance", async () => {
    resetPolicy();
    installTestCommandProvider();
    const store = new MemoryLoopStore();
    const mgr = new SessionManager(store);
    const start = await mgr.create({ task: "Fence test", loopId: "fence-test" });
    const sid = String(start.sessionId);

    // A session paused before the compile tail — the pause/delete race the
    // commit fence guards.
    const registry = makeRegistry();
    registry.upsert(mgr.get(sid)!);
    const racing = makeLifecycle(store, registry);

    const advancing = racing.advance(
      sid, "agent output", evalFor({ outcome: "partial" }),
    );
    mgr.get(sid)!.status = "paused";
    const result = await advancing;

    assert.equal(result.prompt, null, "next prompt must not be compiled");
    assert.equal(result.sessionStatus, "paused");
    assert.equal(result.stopReason, undefined);
    assert.equal(mgr.get(sid)!.status, "paused");
  });

  it("a pause during after-evidence leaves no feedback and re-delivers the held round", async () => {
    resetPolicy();
    installTestCommandProvider();
    const store = new MemoryLoopStore();
    const mgr = new SessionManager(store);
    const start = await mgr.create({ task: "Pause race resume", loopId: "pause-race" });
    const sid = String(start.sessionId);

    // v4.1.0: the commit store checks the PERSISTED session status under its
    // lock. pause() writes `paused` before the in-flight after-evidence await
    // settles, so the round cannot commit at all.
    const registry = makeRegistry();
    registry.upsert(mgr.get(sid)!);
    const racing = makeLifecycle(store, registry);
    const advancing = racing.advance(
      sid, "agent output", evalFor({ outcome: "partial" }),
    );
    mgr.pause(sid);
    const result = await advancing;
    assert.equal(result.sessionStatus, "paused");
    assert.equal(result.stopReason, undefined);
    assert.equal(mgr.get(sid)!.currentRound, 1,
      "the cursor is not published before the next prompt exists");
    assert.equal(store.readRound("pause-race", 1), null,
      "a pause before the commit leaves no feedback document");

    // The uncommitted held attempt is still the round-1 prompt. Resume must
    // return it, not invent a next round.
    mgr.close();
    const mgr2 = new SessionManager(store);
    const resumed = await mgr2.unpause("pause-race");
    assert.ok(resumed);
    assert.equal(resumed.round, 1);
    assert.ok(resumed.prompt, "the held round-1 prompt is re-delivered");
    mgr2.close();
  });

  it("unpause after a committed round and a pause compiles the next round, not skip it", async () => {
    resetPolicy();
    installTestCommandProvider();
    const store = new MemoryLoopStore();
    const mgr = new SessionManager(store);
    const start = await mgr.create({ task: "Pause after commit", loopId: "pause-after-commit" });
    const sid = String(start.sessionId);
    const session = mgr.get(sid)!;

    // The round commits while the session document still says cursor 1 and
    // holds the prompted attempt (the crash/mid-flight save shape).
    await new RoundDriver(session.engine, store).complete({
      snapshot: session.roundSnapshot!,
      loopId: session.loopId,
      task: session.task,
      maxRounds: session.maxRounds,
      selfEval: evalFor({ outcome: "partial" }),
      consecutiveRejections: 0,
      lease: session.leaseToken!,
    });
    mgr.pause(sid);
    assert.equal(mgr.get(sid)!.currentRound, 1,
      "pause does not publish a cursor before a next prompt exists");

    // "Process restart": reconcile sees committed R1 with cursor 1 and must
    // compile exactly round 2 — never increment into round 3.
    mgr.close();
    const mgr2 = new SessionManager(store);
    const resumed = await mgr2.unpause("pause-after-commit");
    assert.ok(resumed);
    assert.equal(resumed.round, 2, "resume must compile the next round, not skip it");
    assert.ok(resumed.prompt);
    // v4.0.6: a RUNNING round is partial (success must stop), so it never
    // enters the machine-backed success trajectory. The reconcile must not
    // invent one for the paused round.
    assert.deepEqual(mgr2.getMachineBackedSuccessTrajectory("pause-after-commit"), [],
      "unpause must not duplicate or invent a success trajectory entry");
    mgr2.close();
  });
});
