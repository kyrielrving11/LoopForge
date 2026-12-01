/** v4.1.4 WP6b — `loopforge_dream`.
 *
 *  A dream rewrites the held round's Loop Memory without ending the round.
 *  These tests drive the public tool/session surface: no round/attempt/context
 *  change, no Vault round, evidence or governance event, a new handle, the
 *  same held prompt with the new memory, and zero side effects on every
 *  refusal (stale handle, invalid/over-limit patch, dream cap, compile/save
 *  failure, committed window, decided attempt).
 */
import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_POLICY,
  resetPolicy,
  setPolicyForTest,
} from "../policy.js";
import { SessionManager } from "../mcp/session.js";
import { TOOL_HANDLERS, TOOL_SCHEMAS } from "../mcp/tools.js";
import { SERVER_INSTRUCTIONS } from "../mcp/server.js";
import { VaultSessionStateStore } from "../storage.js";
import type { SessionStateStore } from "../storage.js";
import type { VaultEntry } from "../loop-store.js";
import { DREAM_TOOL_DESCRIPTION } from "../submission-guidance.js";
import { LOOP_MEMORY_LIMITS } from "../loop-memory.js";
import {
  MemoryLoopStore,
  evaluationFor,
  installFailingRequiredCommand,
} from "./_helpers.js";
import { loadCommittedHistory } from "../history.js";
import { buildExplain } from "../explain.js";
import { derivePolicyMetrics } from "../policy-metrics.js";
import { decodeCommittedRound } from "../committed-round.js";
import { CompileFailureError } from "../errors.js";

beforeEach(() => {
  resetPolicy();
  // No machine provider: prompt compiles stay fast and every evidence
  // assertion is about the dream path doing nothing.
  setPolicyForTest({
    ...DEFAULT_POLICY,
    evidence: {
      ...DEFAULT_POLICY.evidence,
      providers: [],
      commands: [],
    },
  });
});

afterEach(() => resetPolicy());

interface SaveCounter {
  store: SessionStateStore;
  saves: number;
}

function countingSessionStore(inner: SessionStateStore): SaveCounter {
  const counter: SaveCounter = {
    saves: 0,
    store: {
      load: (loopId) => inner.load(loopId),
      list: () => inner.list(),
      save: (entry: VaultEntry, opts) => {
        counter.saves++;
        inner.save(entry, opts);
      },
      acquireLease: (loopId, ownerId, leaseMs, now) =>
        inner.acquireLease?.(loopId, ownerId, leaseMs, now),
      renewLease: (loopId, token, leaseMs, now) =>
        inner.renewLease?.(loopId, token, leaseMs, now) ?? false,
      releaseLease: (loopId, token) =>
        inner.releaseLease?.(loopId, token) ?? false,
    },
  };
  return counter;
}

function savedSession(
  store: MemoryLoopStore,
  loopId: string,
): Record<string, unknown> {
  const entry = new VaultSessionStateStore(store).load(loopId);
  assert.ok(entry);
  return entry.loop_lineage as Record<string, unknown>;
}

function feedbackEntries(store: MemoryLoopStore, loopId: string): VaultEntry[] {
  return store.listEntries(loopId).filter(
    (entry) => entry.task_type === "feedback");
}

async function dream(
  mgr: SessionManager,
  sessionId: string,
  memoryPatch: unknown,
): Promise<Record<string, unknown>> {
  return TOOL_HANDLERS.loopforge_dream(mgr, {
    submissionHandle: mgr.getSubmissionHandle(sessionId),
    memory_patch: memoryPatch,
  });
}

function dreamBlock(result: Record<string, unknown>): {
  applied: boolean;
  reason: string;
  memory: { upserted?: string[]; removed?: string[] } | null;
  dreams_this_round: number;
} {
  return result.dream as never;
}

describe("loopforge_dream — tool surface", () => {
  it("advertises the one dream description and the dream memory hint", () => {
    const tool = TOOL_SCHEMAS.find((item) => item.name === "loopforge_dream");
    assert.ok(tool, "the dream tool is published");
    assert.equal(tool!.description, DREAM_TOOL_DESCRIPTION);
    const memoryPatch = (tool!.inputSchema.properties as Record<
      string, Record<string, unknown>>).memory_patch;
    const description = String(memoryPatch.description);
    assert.match(description, /dream/i);
    assert.ok(description.includes(
      String(LOOP_MEMORY_LIMITS.dreamPatchMaxOperations)));
    assert.ok(description.includes(String(LOOP_MEMORY_LIMITS.maxDreamsPerRound)));
    assert.match(SERVER_INSTRUCTIONS, /loopforge_dream/);
    assert.match(SERVER_INSTRUCTIONS, /never ends the round/);
  });
});

describe("loopforge_dream — apply without advancing", () => {
  it("applies a dream, returns a new handle and keeps the round identity", async () => {
    const store = new MemoryLoopStore();
    const counter = countingSessionStore(new VaultSessionStateStore(store));
    const mgr = new SessionManager(store, counter.store);
    try {
      const started = await mgr.create({
        task: "Dream task",
        loopId: "dream-apply",
      });
      const sessionId = started.sessionId;
      const before = mgr.get(sessionId)!;
      const heldBefore = before.roundSnapshot!;
      const handleBefore = mgr.getSubmissionHandle(sessionId);
      counter.saves = 0;

      const result = await dream(mgr, sessionId, {
        upsert: [{ id: "plan", text: "keep the parser small" }],
      });
      assert.equal(result.error, undefined);
      const block = dreamBlock(result);
      assert.equal(block.applied, true);
      assert.equal(block.reason, "applied");
      assert.deepEqual(block.memory?.upserted, ["plan"]);
      assert.equal(block.dreams_this_round, 1);
      assert.match(String(result.prompt), /- \[plan\] \(r1\) keep the parser small/);
      assert.notDeepEqual(result.submissionHandle, handleBefore,
        "the recompiled prompt yields a new handle");
      assert.equal(counter.saves, 1, "only the session is saved");

      const after = mgr.get(sessionId)!;
      assert.equal(after.currentRound, heldBefore.round);
      assert.equal(after.roundSnapshot?.round, heldBefore.round);
      assert.equal(after.roundSnapshot?.attempt, heldBefore.attempt);
      assert.equal(after.roundSnapshot?.branchId, heldBefore.branchId);
      assert.equal(
        after.roundSnapshot?.promptArtifact?.contextMode,
        heldBefore.promptArtifact?.contextMode,
      );
      assert.equal(
        after.roundSnapshot?.promptArtifact?.contextReason,
        heldBefore.promptArtifact?.contextReason,
      );
      assert.equal(
        after.roundSnapshot?.promptArtifact?.invocationStartRound,
        heldBefore.promptArtifact?.invocationStartRound,
      );
      assert.equal(
        after.roundSnapshot?.promptArtifact?.currentUserInstruction,
        "Dream task",
        "the held instruction is preserved",
      );
      assert.equal(after.roundSnapshot?.dreams.length, 1);
      assert.deepEqual(
        after.roundSnapshot?.beforeEvidence,
        heldBefore.beforeEvidence,
        "the evidence baseline is unchanged",
      );
      assert.notEqual(after.roundSnapshot?.transactionId, heldBefore.transactionId);

      assert.equal(feedbackEntries(store, "dream-apply").length, 0,
        "a dream writes no Vault round");
      assert.equal(store.governanceEvents.get("dream-apply")?.length ?? 0, 0,
        "a dream writes no governance event");
      const saved = savedSession(store, "dream-apply");
      assert.equal(saved.current_round, 1);
      assert.equal(
        (saved.round_snapshot as Record<string, unknown>).dreams !== undefined,
        true,
        "the held snapshot (with dreams) is what was saved",
      );
    } finally {
      mgr.close();
    }
  });

  it("reports no_effect for {} and for a same-text upsert, writing nothing", async () => {
    const store = new MemoryLoopStore();
    const counter = countingSessionStore(new VaultSessionStateStore(store));
    const mgr = new SessionManager(store, counter.store);
    try {
      const started = await mgr.create({
        task: "No-effect dream",
        loopId: "dream-no-effect",
      });
      const sessionId = started.sessionId;
      const handle = mgr.getSubmissionHandle(sessionId);
      const transactionId = mgr.get(sessionId)!.roundSnapshot!.transactionId;
      counter.saves = 0;

      const empty = await dream(mgr, sessionId, {});
      assert.equal(empty.error, undefined);
      assert.equal(dreamBlock(empty).applied, false);
      assert.equal(dreamBlock(empty).reason, "no_effect");
      assert.equal(empty.prompt, null);
      assert.deepEqual(empty.submissionHandle, handle);
      assert.equal(counter.saves, 0, "a no-op dream saves nothing");
      assert.equal(mgr.get(sessionId)!.roundSnapshot?.transactionId, transactionId);

      const applied = await dream(mgr, sessionId, {
        upsert: [{ id: "plan", text: "same text" }],
      });
      assert.equal(dreamBlock(applied).applied, true);
      const sameText = await dream(mgr, sessionId, {
        upsert: [{ id: "plan", text: "same text" }],
      });
      assert.equal(sameText.error, undefined);
      assert.equal(dreamBlock(sameText).reason, "no_effect");
      assert.equal(dreamBlock(sameText).applied, false);
    } finally {
      mgr.close();
    }
  });
});

describe("loopforge_dream — the round's memory and read surfaces", () => {
  it("the dream is the evaluation's baseline and every read surface agrees", async () => {
    const store = new MemoryLoopStore();
    const mgr = new SessionManager(store);
    const loopId = "dream-baseline";
    try {
      const started = await mgr.create({ task: "Dream baseline", loopId });
      const sessionId = started.sessionId;
      // Without the dream, removing x names no entry.
      const beforeDream = await mgr.advance(
        started.submissionHandle, "",
        evaluationFor({ memoryPatch: { remove: ["x"] } }));
      assert.equal(beforeDream.submissionError?.code, "evaluation_invalid");
      assert.equal(mgr.get(sessionId)!.roundSnapshot?.dreams.length, 0);

      const dreamed = await dream(mgr, sessionId, {
        upsert: [{ id: "x", text: "remember x" }],
      });
      assert.equal(dreamed.error, undefined);
      const accepted = await mgr.advance(
        dreamed.submissionHandle, "",
        evaluationFor({ memoryPatch: { remove: ["x"] } }));
      assert.equal(accepted.submissionError, undefined);
      assert.equal(accepted.round, 2);
      assert.doesNotMatch(String(accepted.prompt), /remember x/,
        "the next round sees the evaluation's removal");

      const history = loadCommittedHistory(store, loopId);
      assert.equal(history.rounds.length, 1);
      const view = history.rounds[0]!;
      assert.equal(view.dreams.length, 1);
      assert.equal(decodeCommittedRound(
        store.listEntries(loopId).find(
          (entry) => entry.task_type === "feedback")!)?.dreams.length, 1);

      const receipt = mgr.getLastSubmissionReceiptByLoopId(loopId)!;
      assert.deepEqual(receipt.effects.memory, {
        upserted: [],
        removed: ["x"],
        entries_after: 0,
        chars_after: 0,
      });

      const replay = await TOOL_HANDLERS.loopforge_replay(mgr, { loopId });
      const rows = replay.timeline as Array<Record<string, unknown>>;
      assert.deepEqual(rows[0]?.memory_dreams, [{
        upserted_ids: ["x"],
        removed_ids: [],
      }]);

      const explain = buildExplain(loopId, history);
      assert.deepEqual(explain.rounds[0]?.memoryDreams, [{
        upserted: [{ id: "x", text: "remember x" }],
        removed: [],
      }]);

      const audit = mgr.getAudit(loopId) as {
        rounds: Array<{ memoryDreams: number }>;
      };
      assert.equal(audit.rounds[0]?.memoryDreams, 1);

      const metrics = derivePolicyMetrics(loopId, history);
      assert.equal(metrics.loopMemory?.projectionIncomplete, false);
      assert.equal(metrics.loopMemory?.dreamPatches, 1);
      assert.equal(metrics.loopMemory?.effectiveDreamPatches, 1);
      assert.equal(metrics.loopMemory?.evaluationPatches, 1);
      assert.equal(metrics.loopMemory?.addedEntries, 1);
      assert.equal(metrics.loopMemory?.removedEntries, 1);
    } finally {
      mgr.close();
    }
  });

  it("a rejected retry keeps the round's dreams", async () => {
    installFailingRequiredCommand();
    const store = new MemoryLoopStore();
    const mgr = new SessionManager(store);
    const loopId = "dream-rejected-retry";
    try {
      const started = await mgr.create({ task: "Dream retry", loopId });
      const sessionId = started.sessionId;
      assert.ok(await mgr.advance(
        started.submissionHandle, "", evaluationFor({ memoryPatch: {} })));
      const dreamed = await dream(mgr, sessionId, {
        upsert: [{ id: "plan", text: "survives the rejection" }],
      });
      assert.equal(dreamed.error, undefined);
      const rejected = await mgr.advance(
        dreamed.submissionHandle, "",
        evaluationFor({ outcome: "success", shouldContinue: false }));
      assert.equal(rejected.enforcementAction, "reject");
      assert.match(String(rejected.prompt),
        /- \[plan\] \(r2\) survives the rejection/);
      assert.equal(mgr.get(sessionId)!.roundSnapshot?.dreams.length, 1,
        "the retry snapshot carries the round's dream");
      assert.equal(feedbackEntries(store, loopId).length, 1,
        "only round 1 committed");
    } finally {
      mgr.close();
    }
  });

  it("a restart resumes the prompt with its dreams", async () => {
    const store = new MemoryLoopStore();
    const loopId = "dream-restart";
    const mgr = new SessionManager(store);
    const restarted = new SessionManager(store);
    try {
      const started = await mgr.create({ task: "Dream restart", loopId });
      const dreamed = await dream(mgr, started.sessionId, {
        upsert: [{ id: "plan", text: "survives the restart" }],
      });
      assert.equal(dreamed.error, undefined);
      mgr.close();
      assert.equal(restarted.autoResumeAll(), 1);
      const resumed = await restarted.resume(loopId);
      assert.ok(resumed?.prompt);
      assert.match(String(resumed!.prompt),
        /- \[plan\] \(r1\) survives the restart/);
      assert.deepEqual(resumed!.submissionHandle, dreamed.submissionHandle);
      const session = restarted.getByLoopId(loopId)!;
      assert.equal(session.roundSnapshot?.dreams.length, 1);
    } finally {
      mgr.close();
      restarted.close();
    }
  });

  it("re-syncs the rejection cache before recompiling an escalated retry", async () => {
    installFailingRequiredCommand();
    const store = new MemoryLoopStore();
    const loopId = "dream-escalation-restart";
    const mgr = new SessionManager(store);
    const restarted = new SessionManager(store);
    try {
      const started = await mgr.create({ task: "Dream escalation", loopId });
      const sessionId = started.sessionId;
      assert.ok(await mgr.advance(
        started.submissionHandle, "", evaluationFor({ memoryPatch: {} })));
      const first = await mgr.advance(
        mgr.getSubmissionHandle(sessionId), "",
        evaluationFor({ outcome: "success", shouldContinue: false }));
      assert.equal(first.enforcementAction, "reject");
      const second = await mgr.advance(
        mgr.getSubmissionHandle(sessionId), "",
        evaluationFor({ outcome: "success", shouldContinue: false }));
      assert.equal(second.contextReason, "rejection_escalation");
      mgr.close();

      assert.equal(restarted.autoResumeAll(), 1);
      const session = restarted.getByLoopId(loopId)!;
      assert.equal(session.consecutiveRejections, 0);
      const result = await dream(restarted, session.sessionId, {
        upsert: [{ id: "plan", text: "escalated dream" }],
      });
      assert.equal(result.error, undefined,
        "without the cache sync the recompile would fail");
      assert.equal(result.contextReason, "rejection_escalation");
      assert.equal(result.contextMode, "fresh_invocation");
      assert.equal(dreamBlock(result).applied, true);
      assert.equal(session.consecutiveRejections, 2);
    } finally {
      mgr.close();
      restarted.close();
    }
  });
});

describe("loopforge_dream — refusals are zero-side-effect", () => {
  it("refuses malformed patches, unknown removals and the dream cap", async () => {
    const store = new MemoryLoopStore();
    const counter = countingSessionStore(new VaultSessionStateStore(store));
    const mgr = new SessionManager(store, counter.store);
    try {
      const started = await mgr.create({
        task: "Invalid dreams",
        loopId: "dream-invalid",
      });
      const sessionId = started.sessionId;
      const handle = mgr.getSubmissionHandle(sessionId);
      const transactionId = mgr.get(sessionId)!.roundSnapshot!.transactionId;
      counter.saves = 0;

      const badId = await dream(mgr, sessionId, {
        upsert: [{ id: "BAD ID", text: "x" }],
      });
      assert.equal(badId.error, "dream_invalid");
      assert.equal(
        (badId.details as { reason_code?: string }).reason_code,
        "invalid_patch");
      const badErrors = (badId.details as {
        memory_errors?: Array<{ code: string }>;
      }).memory_errors;
      assert.equal(badErrors?.[0]?.code, "invalid_id");

      const unknown = await dream(mgr, sessionId, { remove: ["ghost"] });
      assert.equal(unknown.error, "dream_invalid");
      assert.equal(
        ((unknown.details as { memory_errors?: Array<{ code: string }> })
          .memory_errors)?.[0]?.code,
        "unknown_id",
      );

      const overDream = await dream(mgr, sessionId, {
        upsert: Array.from(
          { length: LOOP_MEMORY_LIMITS.dreamPatchMaxOperations + 1 },
          (_, index) => ({ id: `d-${index}`, text: "x" }),
        ),
      });
      assert.equal(overDream.error, "dream_invalid");
      assert.equal(
        ((overDream.details as { memory_errors?: Array<{ code: string }> })
          .memory_errors)?.[0]?.code,
        "patch_too_large",
      );

      const overEntries = await dream(mgr, sessionId, {
        upsert: Array.from(
          { length: LOOP_MEMORY_LIMITS.maxEntries + 1 },
          (_, index) => ({ id: `e-${index}`, text: "x" }),
        ),
      });
      assert.equal(overEntries.error, "dream_invalid");
      assert.equal(
        ((overEntries.details as { memory_errors?: Array<{ code: string }> })
          .memory_errors)?.[0]?.code,
        "too_many_entries",
      );

      for (let index = 0; index < LOOP_MEMORY_LIMITS.maxDreamsPerRound; index++) {
        const applied = await dream(mgr, sessionId, {
          upsert: [{ id: `d-${index}`, text: "x" }],
        });
        assert.equal(applied.error, undefined, `dream ${index + 1} applies`);
      }
      const capped = await dream(mgr, sessionId, {
        upsert: [{ id: "one-too-many", text: "x" }],
      });
      assert.equal(capped.error, "dream_invalid");
      assert.equal(
        (capped.details as { reason_code?: string }).reason_code,
        "dream_limit");
      assert.equal(dreamBlock(capped).dreams_this_round,
        LOOP_MEMORY_LIMITS.maxDreamsPerRound);

      // Every refusal kept the same held transaction; only the four applied
      // dreams changed it.
      assert.equal(feedbackEntries(store, "dream-invalid").length, 0);
      assert.notEqual(mgr.get(sessionId)!.roundSnapshot?.transactionId,
        transactionId);
      assert.equal(mgr.get(sessionId)!.roundSnapshot?.dreams.length,
        LOOP_MEMORY_LIMITS.maxDreamsPerRound);
      assert.equal(handle !== null, true);
    } finally {
      mgr.close();
    }
  });

  it("a stale handle returns submission_handle_mismatch without a prompt", async () => {
    const store = new MemoryLoopStore();
    const counter = countingSessionStore(new VaultSessionStateStore(store));
    const mgr = new SessionManager(store, counter.store);
    try {
      const started = await mgr.create({
        task: "Stale dream",
        loopId: "dream-stale",
      });
      const sessionId = started.sessionId;
      const current = mgr.getSubmissionHandle(sessionId)!;
      counter.saves = 0;
      const result = await TOOL_HANDLERS.loopforge_dream(mgr, {
        submissionHandle: { ...current, transactionId: "tx-stale" },
        memory_patch: { upsert: [{ id: "plan", text: "never applied" }] },
      });
      assert.equal(result.error, "submission_handle_mismatch");
      assert.equal(result.prompt, undefined,
        "a stale dream never re-delivers a prompt");
      assert.equal(dreamBlock(result).applied, false);
      assert.equal(dreamBlock(result).reason, "submission_handle_mismatch");
      assert.deepEqual(result.submissionHandle, current);
      assert.equal(counter.saves, 0);
      assert.equal(mgr.get(sessionId)!.roundSnapshot?.dreams.length, 0);
    } finally {
      mgr.close();
    }
  });

  it("a compile failure leaves the held snapshot, handle and session status untouched", async () => {
    const store = new MemoryLoopStore();
    const counter = countingSessionStore(new VaultSessionStateStore(store));
    const mgr = new SessionManager(store, counter.store);
    try {
      const started = await mgr.create({
        task: "Dream compile failure",
        loopId: "dream-compile-failure",
      });
      const sessionId = started.sessionId;
      const session = mgr.get(sessionId)!;
      const heldTransaction = session.roundSnapshot!.transactionId;
      const handle = mgr.getSubmissionHandle(sessionId);
      const original = session.engine.invokeLoopCompile;
      session.engine.invokeLoopCompile = () => {
        throw new CompileFailureError("injected dream compile failure");
      };
      counter.saves = 0;
      let result: Record<string, unknown>;
      try {
        result = await dream(mgr, sessionId, {
          upsert: [{ id: "plan", text: "never installed" }],
        });
      } finally {
        session.engine.invokeLoopCompile = original;
      }
      assert.equal(result.error, "dream_invalid");
      assert.equal(
        (result.details as { reason_code?: string }).reason_code,
        "compile_failed");
      assert.equal(dreamBlock(result).applied, false);
      assert.equal(result.prompt, undefined);
      assert.equal(counter.saves, 0);
      assert.equal(session.status, "running", "the session is never stalled");
      assert.equal(session.roundSnapshot?.transactionId, heldTransaction);
      assert.deepEqual(mgr.getSubmissionHandle(sessionId), handle);
      assert.equal(session.roundSnapshot?.dreams.length, 0);
    } finally {
      mgr.close();
    }
  });

  it("refuses a dream once its round already committed (crash window)", async () => {
    const store = new MemoryLoopStore();
    const mgr = new SessionManager(store);
    try {
      const started = await mgr.create({
        task: "Committed dream window",
        loopId: "dream-committed-window",
      });
      const sessionId = started.sessionId;
      const roundOneHeld = mgr.get(sessionId)!.roundSnapshot!;
      const accepted = await mgr.advance(
        started.submissionHandle, "", evaluationFor({ memoryPatch: {} }));
      assert.ok(accepted.prompt);
      const session = mgr.get(sessionId)!;
      session.currentRound = roundOneHeld.round;
      session.roundSnapshot = roundOneHeld;
      const entriesBefore = store.listEntries("dream-committed-window").length;

      const result = await dream(mgr, sessionId, {
        upsert: [{ id: "plan", text: "must not apply" }],
      });
      assert.equal(result.error, "invalid_argument");
      assert.equal(
        (result.details as { reason_code?: string }).reason_code,
        "round_already_committed");
      assert.equal(dreamBlock(result).applied, false);
      assert.equal(result.prompt, undefined);
      assert.equal(store.listEntries("dream-committed-window").length,
        entriesBefore, "nothing is written");
      assert.equal(feedbackEntries(store, "dream-committed-window").length, 1);
      assert.equal(session.roundSnapshot, roundOneHeld);
    } finally {
      mgr.close();
    }
  });

  it("refuses a dream for an attempt whose rejection is already decided", async () => {
    setPolicyForTest({
      ...DEFAULT_POLICY,
      evidence: {
        ...DEFAULT_POLICY.evidence,
        providers: [],
        commands: [],
      },
    });
    installFailingRequiredCommand();
    const store = new MemoryLoopStore();
    const mgr = new SessionManager(store);
    try {
      const started = await mgr.create({
        task: "Decided dream",
        loopId: "dream-decided-attempt",
      });
      const sessionId = started.sessionId;
      assert.ok(await mgr.advance(
        started.submissionHandle, "", evaluationFor({ memoryPatch: {} })));
      const attemptOne = mgr.get(sessionId)!.roundSnapshot!;
      // The real gate rejection: a success claim contradicted by the failed
      // required command.
      const gateRejected = await mgr.advance(
        mgr.getSubmissionHandle(sessionId), "",
        evaluationFor({
          outcome: "success",
          shouldContinue: false,
        }),
      );
      assert.equal(gateRejected.submissionError, undefined);
      assert.equal(gateRejected.enforcementAction, "reject",
        "the required command contradicts the success claim");
      // Rewind to the decided attempt-1 snapshot. The handle is constructed
      // from the snapshot itself because `getSubmissionHandle` already hides
      // a decided attempt; the client would still hold its old handle.
      const session = mgr.get(sessionId)!;
      session.currentRound = attemptOne.round;
      session.roundSnapshot = attemptOne;
      const result = await TOOL_HANDLERS.loopforge_dream(mgr, {
        submissionHandle: {
          sessionId,
          roundId: attemptOne.roundId,
          transactionId: attemptOne.transactionId,
        },
        memory_patch: { upsert: [{ id: "plan", text: "must not apply" }] },
      });
      assert.equal(result.error, "governance_attempt_already_decided");
      assert.equal(dreamBlock(result).applied, false);
      assert.equal(dreamBlock(result).reason,
        "governance_attempt_already_decided");
      assert.equal(session.roundSnapshot, attemptOne);
    } finally {
      mgr.close();
    }
  });
});
