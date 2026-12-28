import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { SessionManager } from "../mcp/session.js";
import { TOOL_HANDLERS } from "../mcp/tools.js";
import { VaultSessionStateStore } from "../storage.js";
import type { SessionSaveOptions } from "../storage.js";
import type { VaultEntry } from "../loop-store.js";
import { buildSelfEvaluation } from "../self-eval.js";
import { RoundTransactionCoordinator } from "../round-transaction.js";
import { evaluationContractIssues } from "../self-eval.js";
import { policyMetrics } from "../policy-metrics.js";
import { resetPolicy } from "../policy.js";
import {
  CountingLoopStore,
  evaluationFor,
  installFailingRequiredCommand,
  installTestCommandProvider,
} from "./_helpers.js";

class CountingSessionStore extends VaultSessionStateStore {
  saves = 0;
  renews = 0;
  renewResult: boolean | undefined;

  override save(entry: VaultEntry, options: SessionSaveOptions): void {
    this.saves += 1;
    super.save(entry, options);
  }

  override renewLease(
    loopId: string,
    token: import("../lease.js").LeaseToken,
    leaseMs: number,
    now?: number,
  ): boolean {
    this.renews += 1;
    if (this.renewResult === false) return false;
    return super.renewLease(loopId, token, leaseMs, now);
  }
}

const partialEval = () => buildSelfEvaluation({
  decision: "continue", memory_patch: {}, next_context: "same_invocation",
  output_summary: "partial",
});

describe("v4.0.0 submission-handle boundary", () => {
  let store: CountingLoopStore;
  let sessionStore: CountingSessionStore;
  let mgr: SessionManager;

  beforeEach(() => {
    resetPolicy();
    installTestCommandProvider();
    store = new CountingLoopStore();
    sessionStore = new CountingSessionStore(store);
    mgr = new SessionManager(store, sessionStore);
  });

  afterEach(() => {
    mgr.close();
    resetPolicy();
  });

  it("invalid evaluations retain the exact field corrections without saving or entering the gate", async (t) => {
    const loopId = "eval-corrections";
    const { sessionId, submissionHandle } = await mgr.create({ task: "Corrections", loopId });
    const held = structuredClone(mgr.get(sessionId)!.roundSnapshot);
    const entries = structuredClone(store.listEntries(loopId));
    const metrics = policyMetrics.snapshot(loopId);
    const process = t.mock.method(RoundTransactionCoordinator.prototype, "process");
    sessionStore.saves = 0;
    for (const evaluation of [
      { decision: "continue" },
      { decision: "complete", next_context: "same_invocation", memory_patch: {} },
      { decision: "continue", memory_patch: { upsert: [{ id: "x", text: "" }] } },
    ]) {
      const result = await TOOL_HANDLERS.loopforge_next(mgr, { submissionHandle, evaluation });
      assert.equal(result.error, "evaluation_invalid");
      assert.deepEqual(result.submissionHandle, submissionHandle);
      assert.deepEqual((result.details as { diagnostics: unknown }).diagnostics,
        evaluationContractIssues(evaluation).map((issue) => ({ ...issue, handling: "rejected" })));
    }
    assert.equal(process.mock.callCount(), 0);
    assert.equal(sessionStore.saves, 0);
    assert.deepEqual(store.listEntries(loopId), entries);
    assert.equal(store.rounds.size, 0);
    assert.deepEqual(policyMetrics.snapshot(loopId), metrics);
    assert.equal(mgr.get(sessionId)?.currentRound, 1);
    assert.deepEqual(mgr.get(sessionId)?.roundSnapshot, held);
  });

  it("a stale next returns only a refusal and handle with zero durable effects", async () => {
    const started = await mgr.create({ task: "Stale next", loopId: "stale-next" });
    const sessionId = started.sessionId;
    const current = started.submissionHandle!;
    assert.ok(current);
    sessionStore.saves = 0;
    sessionStore.renews = 0;
    const entriesBefore = store.listEntries("stale-next").length;

    const stale = await mgr.advance(
      { ...current, transactionId: "tx-stale-attempt" },
      partialEval(),
    );

    assert.equal(stale.prompt, null);
    assert.match(stale.stopDetail!, /view=current.*view=handle/);
    assert.deepEqual(stale.submissionHandle, current);
    assert.equal(stale.submissionError?.code, "submission_handle_mismatch");
    assert.equal(sessionStore.saves, 0, "no session save");
    assert.equal(sessionStore.renews, 0, "no lease renewal");
    assert.equal(store.listEntries("stale-next").length, entriesBefore, "no vault entry");
    assert.equal(mgr.get(sessionId)?.currentRound, 1, "no round was consumed");
  });

  it("next checks identity before conflicting actions or invalid instructions, without queueing", async (t) => {
    const loopId = "next-precedence";
    const first = await mgr.create({ task: "Identity first", loopId });
    const held = await mgr.advance(first.submissionHandle, partialEval());
    assert.equal(held.round, 2);
    const current = held.submissionHandle!;
    const conflict = { evaluation: {}, recovery: {} };
    const before = structuredClone(mgr.get(first.sessionId)!.roundSnapshot);
    const metrics = policyMetrics.snapshot(loopId);
    store.resetListEntries();
    store.resetBoundaryReads();
    const vault = structuredClone(store);
    sessionStore.saves = sessionStore.renews = 0;
    const queued = t.mock.method(mgr["loopQueues"], "set");

    for (const input of [
      conflict,
      { evaluation: partialEval(), recovery: {
        target_checkpoint_id: "ck-" + "a".repeat(24), reason: "redo", memory_patch: {},
      } },
      { currentUserInstruction: " " },
      { currentUserInstruction: " ", evaluation: {} },
      { currentUserInstruction: " ", recovery: {} },
    ]) {
      const result = await TOOL_HANDLERS.loopforge_next(mgr, {
        ...input, submissionHandle: first.submissionHandle,
      });
      assert.equal(result.error, "submission_handle_mismatch");
      assert.equal(result.prompt, undefined);
      assert.deepEqual(result.submissionHandle, current);
      assert.match(String(result.errorMessage), /view=current/);
    }
    assert.deepEqual(await TOOL_HANDLERS.loopforge_next(mgr, {
      ...conflict, submissionHandle: current,
    }), { error: "recovery_invalid", errorMessage: "evaluation and recovery are mutually exclusive" });
    assert.equal((await TOOL_HANDLERS.loopforge_next(mgr, {
      submissionHandle: current, currentUserInstruction: " ",
    })).error, "invalid_argument");
    assert.equal(queued.mock.callCount(), 0, "no mutation, gate or checkpoint");
    assert.equal(sessionStore.saves, 0);
    assert.equal(sessionStore.renews, 0);
    assert.deepEqual(structuredClone(store), vault, "no Vault writes or history reads");
    assert.deepEqual(policyMetrics.snapshot(loopId), metrics);
    assert.equal(mgr.get(first.sessionId)?.currentRound, held.round);
    assert.deepEqual(mgr.get(first.sessionId)?.roundSnapshot, before);
  });

  it("returning to identical prompt bytes after dreams never revives a stale handle", async (t) => {
    const loopId = "dream-revision";
    const start = await mgr.create({ task: "Revisit an assumption", loopId });
    const { sessionId } = start;
    const write = (text: string) => ({ upsert: [{ id: "x", text }] });
    const change = (memory_patch: object) => TOOL_HANDLERS.loopforge_dream(mgr, {
      delivery: "full",
      submissionHandle: mgr.getSubmissionHandle(sessionId), memory_patch,
    });
    // Compare two held updates, independent of the one-time initial task.
    await change(write("prelude"));
    const empty = await change({ remove: ["x"] });
    const first = await change(write("one"));
    await change(write("two"));
    const third = await change(write("one"));
    assert.notEqual(third.prompt, first.prompt, "the state hash dates a new version of identical text");
    assert.notDeepEqual(third.submissionHandle, first.submissionHandle);
    const last = await change({ remove: ["x"] });
    assert.equal(last.prompt, empty.prompt);
    assert.notDeepEqual(last.submissionHandle, empty.submissionHandle);
    const held = structuredClone(mgr.get(sessionId)!.roundSnapshot);
    assert.equal(held?.dreams.length, 6);
    const metrics = policyMetrics.snapshot(loopId);
    const vault = structuredClone(store);
    sessionStore.saves = sessionStore.renews = 0;
    const queued = t.mock.method(mgr["loopQueues"], "set");
    const stale = empty.submissionHandle!;
    const next = await mgr.advance(stale, partialEval());
    assert.deepEqual(next.submissionHandle, last.submissionHandle);
    assert.equal(next.submissionError?.code, "submission_handle_mismatch");
    assert.equal(next.prompt, null);
    assert.equal((await mgr.checkpoint(stale)).error, "submission_handle_mismatch");
    assert.equal((await TOOL_HANDLERS.loopforge_dream(mgr, {
      submissionHandle: stale, memory_patch: write("late"),
    })).error, "submission_handle_mismatch");
    assert.equal(queued.mock.callCount(), 0);
    assert.equal(sessionStore.saves, 0);
    assert.equal(sessionStore.renews, 0);
    assert.deepEqual(structuredClone(store), vault);
    assert.deepEqual(policyMetrics.snapshot(loopId), metrics);
    assert.equal(mgr.get(sessionId)?.currentRound, 1);
    assert.deepEqual(mgr.get(sessionId)?.roundSnapshot, held);
  });

  it("returning to an earlier instruction never revives its handle, even after redelivery", async (t) => {
    const loopId = "instruction-revision";
    const { sessionId } = await mgr.create({ task: "Inspect samples", loopId });
    const instruct = (text: string) => TOOL_HANDLERS.loopforge_next(mgr, {
      submissionHandle: mgr.getSubmissionHandle(sessionId), currentUserInstruction: text,
    });
    const first = await instruct("Inspect A");
    await instruct("Inspect B");
    const current = await instruct("Inspect A");
    assert.equal(first.prompt, current.prompt);
    assert.notDeepEqual(first.submissionHandle, current.submissionHandle);
    // Redelivery keeps the handle. A separate unkeyed submission is a new original.
    const delivered = await mgr.resume(loopId);
    assert.deepEqual(delivered?.submissionHandle, current.submissionHandle);
    const before = structuredClone(mgr.get(sessionId)!.roundSnapshot);
    const metrics = policyMetrics.snapshot(loopId);
    const vault = structuredClone(store);
    sessionStore.saves = sessionStore.renews = 0;
    const queued = t.mock.method(mgr["loopQueues"], "set");
    const stale = await TOOL_HANDLERS.loopforge_next(mgr, {
      submissionHandle: first.submissionHandle, evaluation: partialEval(),
    });
    assert.deepEqual(stale.submissionHandle, current.submissionHandle);
    assert.equal(stale.error, "submission_handle_mismatch");
    assert.equal(stale.prompt, undefined);
    assert.equal(queued.mock.callCount(), 0);
    assert.equal(sessionStore.saves, 0);
    assert.equal(sessionStore.renews, 0);
    assert.deepEqual(structuredClone(store), vault);
    assert.deepEqual(policyMetrics.snapshot(loopId), metrics);
    assert.equal(mgr.get(sessionId)?.currentRound, 1);
    assert.deepEqual(mgr.get(sessionId)?.roundSnapshot, before);
  });

  it("assistance rejects stale, unknown and past requests without publishing an answer or stalling", async (t) => {
    const loopId = "assist-identity";
    const first = await mgr.create({ task: "Choose a format", loopId });
    const assist = (args: Record<string, unknown>) => TOOL_HANDLERS.loopforge_operator_assist(mgr, args);
    const open = { operation: "request", submissionHandle: first.submissionHandle,
      question: "Which format?", blocker: "Two valid formats" };
    const { requestId } = await assist(open);
    assert.ok(requestId);
    const answer = { operation: "respond", requestId, response: "CSV" };
    const answered = await assist({ ...answer, submissionHandle: first.submissionHandle });
    assert.ok(answered.prompt);
    const repeat = await assist({ ...answer, submissionHandle: answered.submissionHandle });
    assert.equal(repeat.prompt, null);
    assert.equal(repeat.answeredRequestId, requestId);
    assert.deepEqual(repeat.submissionHandle, answered.submissionHandle);
    assert.equal(repeat.submission_receipt, undefined);
    assert.equal(repeat.contextMode, undefined);
    const next = await mgr.advance(answered.submissionHandle, partialEval());
    assert.equal(next.round, 2);
    const session = mgr.get(first.sessionId)!;
    const before = structuredClone(session.roundSnapshot);
    const metrics = policyMetrics.snapshot(loopId);
    const entries = structuredClone(store.entries);
    sessionStore.saves = sessionStore.renews = 0;
    const queued = t.mock.method(mgr["loopQueues"], "set");
    for (const args of [
      { ...open, question: " " },
      { ...answer, submissionHandle: first.submissionHandle, response: " " },
      { ...answer, submissionHandle: first.submissionHandle, response: "TSV" },
    ]) {
      const result = await assist(args);
      assert.equal(result.error, "submission_handle_mismatch");
      assert.ok(!result.prompt);
      assert.deepEqual(result.submissionHandle, next.submissionHandle);
    }
    for (const [id, code] of [[requestId, "assistance_request_mismatch"],
      ["oa-0000000000000000", "assistance_not_pending"]]) {
      const result = await assist({ ...answer, requestId: id, submissionHandle: next.submissionHandle });
      assert.equal(result.error, code);
      assert.ok(!result.prompt);
    }
    assert.equal(queued.mock.callCount(), 0);
    assert.equal(sessionStore.saves, 0);
    assert.equal(sessionStore.renews, 0);
    assert.deepEqual(store.entries, entries);
    assert.deepEqual(policyMetrics.snapshot(loopId), metrics);
    assert.equal(session.status, "running");
    assert.equal(session.currentRound, 2);
    assert.deepEqual(session.roundSnapshot, before);
  });

  it("a stale checkpoint returns the mismatch without capturing or saving", async () => {
    const started = await mgr.create({ task: "Stale checkpoint", loopId: "stale-checkpoint" });
    const sessionId = started.sessionId;
    const current = started.submissionHandle!;
    sessionStore.saves = 0;
    sessionStore.renews = 0;
    const checkpointsBefore = mgr.get(sessionId)?.roundSnapshot?.checkpoints?.length ?? 0;

    const result = await mgr.checkpoint({
      ...current,
      roundId: "loop:stale-checkpoint:round:99",
    });

    assert.equal(result.error, "submission_handle_mismatch");
    assert.deepEqual(result.submissionHandle, current);
    assert.equal(
      mgr.get(sessionId)?.roundSnapshot?.checkpoints?.length ?? 0,
      checkpointsBefore,
      "no checkpoint ref is attached",
    );
    assert.equal(sessionStore.saves, 0);
    assert.equal(sessionStore.renews, 0);
  });

  it("returns no top-level round/transaction anchors and persists no handle", async () => {
    const started = await mgr.create({ task: "Shape", loopId: "handle-shape" });
    const sessionId = started.sessionId;
    const handle = started.submissionHandle!;
    assert.ok("submissionHandle" in started);
    assert.ok(!("roundId" in started));
    assert.ok(!("transactionId" in started));
    assert.ok(!String(started.prompt ?? "").includes(handle.transactionId),
      "the prompt must not embed the handle value");

    const status = await TOOL_HANDLERS.loopforge_status(mgr, { sessionId });
    assert.ok("submissionHandle" in status);
    assert.ok(!("roundId" in status));
    assert.ok(!("transactionId" in status));
    assert.ok(status.submissionHandle);

    // The prompt text mentions the field by name; the test is about a persisted
    // KEY, which would be a second source of the anchor.
    const persisted = JSON.stringify(store.readSession("handle-shape"));
    assert.ok(!persisted.includes('"submissionHandle"'),
      "the handle is a transport projection, not persisted state");
  });

  it("status by loopId re-anchors a lost handle with zero durable effects", async () => {
    const started = await mgr.create({
      task: "Status re-anchor",
      loopId: "status-reanchor",
    });
    const lost = started.submissionHandle!;
    sessionStore.saves = 0;
    sessionStore.renews = 0;
    const entriesBefore = store.listEntries("status-reanchor").length;

    const status = await TOOL_HANDLERS.loopforge_status(mgr, {
      loopId: "status-reanchor",
    });

    assert.equal(status.error, undefined);
    assert.deepEqual(status.submissionHandle, lost);
    assert.equal(status.submission_guidance, undefined,
      "status carries no per-round guidance projection");
    assert.ok(!("prompt" in status), "status never returns the held prompt");
    assert.equal(sessionStore.saves, 0, "no session save");
    assert.equal(sessionStore.renews, 0, "no lease renewal");
    assert.equal(store.listEntries("status-reanchor").length, entriesBefore, "no vault entry");
    assert.equal(mgr.get(started.sessionId)?.currentRound, 1, "no round advance");

    const advanced = await mgr.advance(status.submissionHandle, partialEval());
    assert.equal(advanced.round, 2, "the re-anchored handle submits normally");
    assert.ok(advanced.submissionHandle);
  });

  it("a rejection rotates the handle and stale submissions cannot replay the retry prompt", async () => {
    const started = await mgr.create({ task: "Rejection rotation", loopId: "handle-reject" });
    const current = started.submissionHandle!;
    // v4.1.4: a success declaration contradicted by a failed required command
    // is the rejection fixture.
    installFailingRequiredCommand();
    const rejected = await mgr.advance(current, evaluationFor({
      decision: "complete",
      outputSummary: "Claimed success while admitting a violation.",
    }));

    assert.equal(rejected.enforcementAction, "reject");
    const next = rejected.submissionHandle!;
    assert.equal(next.roundId, current.roundId, "the logical round is unchanged");
    assert.notEqual(next.transactionId, current.transactionId, "the attempt is rebound");

    sessionStore.saves = 0;
    sessionStore.renews = 0;
    const stale = await mgr.advance(current, partialEval());
    assert.equal(stale.prompt, null);
    assert.deepEqual(stale.submissionHandle, next);
    assert.equal(stale.submissionError?.code, "submission_handle_mismatch");
    assert.equal(sessionStore.saves, 0);
    assert.equal(sessionStore.renews, 0);
  });
});
