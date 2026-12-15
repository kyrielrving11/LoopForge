/** v4.1.5 — Operator Assistance.
 *
 *  The Vault record is the authority; the state file renders the full bodies
 *  and provenance; the prompt carries a state-hash-bound reference (or the
 *  bodies when the state file is disabled). The Agent decides whether and how
 *  to use the answer. These tests drive the module and the MCP surface.
 */

import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { FileLoopStore } from "../loop-store.js";
import { SessionLeaseConflictError } from "../storage.js";

import {
  DEFAULT_POLICY,
  resetPolicy,
  setPolicyForTest,
} from "../policy.js";
import { SessionManager } from "../mcp/session.js";
import { TOOL_HANDLERS } from "../mcp/tools.js";
import { rootBranchId } from "../round-transaction.js";
import type { AuditResult } from "../audit.js";
import type { ExplainResult } from "../explain.js";
import { evaluationFor, MemoryLoopStore } from "./_helpers.js";
import {
  buildOperatorAssistanceRequestEntry,
  buildOperatorAssistanceResponseEntry,
  decodeOperatorAssistanceEntry,
  deriveOperatorAssistanceAudit,
  loadOperatorAssistance,
  renderOperatorAssistancePrompt,
  renderOperatorAssistanceState,
  resolveOperatorAssistance,
} from "../operator-assistance.js";

const FAST_POLICY = {
  ...DEFAULT_POLICY,
  evidence: {
    ...DEFAULT_POLICY.evidence,
    providers: [],
    commands: [],
  },
};

beforeEach(() => {
  resetPolicy();
  setPolicyForTest(FAST_POLICY);
});

afterEach(() => resetPolicy());

function stateFile(loopId: string): string {
  return join(process.cwd(), ".loopforge", "state", `${loopId}-state.md`);
}

function requestEntries(store: MemoryLoopStore) {
  return store.entries.filter((entry) =>
    entry.task_type === "operator_assistance_request");
}

function responseEntries(store: MemoryLoopStore) {
  return store.entries.filter((entry) =>
    entry.task_type === "operator_assistance_response");
}

function requestPayload(overrides: Record<string, unknown> = {}) {
  return {
    operation: "request",
    question: "Which release branch should I target?",
    blocker: "Two release branches are open and both look current.",
    context: "The workspace shows release/1 and release/2.",
    attempted: ["Inspected git branches"],
    ...overrides,
  };
}

describe("operator-assistance — the Vault record is the authority", () => {
  it("derives one stable request id and decodes the pair strictly", () => {
    const loopId = "assist-facts";
    const identity = {
      loopId,
      branchId: rootBranchId(loopId),
      round: 2,
      attempt: 1,
      transactionId: "tx-assist-2-1",
    };
    const request = buildOperatorAssistanceRequestEntry({
      ...identity,
      sessionId: "s1",
      question: "Which branch?",
      blocker: "Two branches",
      context: "ctx",
      attempted: ["checked git"],
    });
    const decoded = decodeOperatorAssistanceEntry(request);
    assert.equal(decoded?.status, "request");
    if (decoded?.status !== "request") throw new Error("request did not decode");
    const requestId = decoded.record.requestId;
    assert.match(requestId, /^oa-[0-9a-f]{16}$/);
    const response = buildOperatorAssistanceResponseEntry({
      request: decoded.record,
      sessionId: "s1",
      response: "Use release/2; release/1 is frozen.",
    });
    const index = loadOperatorAssistance([request, response]);
    assert.equal(index.requestsById.get(requestId)?.question, "Which branch?");
    assert.equal(index.responsesById.get(requestId)?.response,
      "Use release/2; release/1 is frozen.");

    const facts = resolveOperatorAssistance(
      [request, response], [requestId], undefined, { loopId, round: 2 });
    assert.equal(facts.length, 1);
    assert.equal(facts[0]!.requestId, requestId);
    assert.equal(facts[0]!.requestedAttempt, 1);
    assert.equal(facts[0]!.response, "Use release/2; release/1 is frozen.");

    const state = renderOperatorAssistanceState(facts, "a".repeat(64));
    assert.match(state, /## Operator Assistance/);
    assert.match(state, /operator-provided, relayed by the Agent, not machine-verified/);
    assert.match(state, /release\/2/);
    assert.match(state, new RegExp(requestId));
    assert.match(state, /requested at/);
    assert.match(state, /responded at/);

    const pointer = renderOperatorAssistancePrompt(facts, {
      stateFilePath: ".loopforge/state/assist-facts-state.md",
      stateHash: "a".repeat(64),
      includeBodies: false,
    });
    assert.match(pointer, /#operator-assistance/);
    assert.match(pointer, /aaaaaaaaaaaa/);
    assert.ok(!pointer.includes("release/2"),
      "with the state file enabled the prompt does not carry the body");
    const inline = renderOperatorAssistancePrompt(facts, {
      stateFilePath: "",
      stateHash: "a".repeat(64),
      includeBodies: true,
    });
    assert.match(inline, /release\/2/,
      "with the state file disabled the prompt inlines the body");
  });

  it("rejects a duplicate or mismatched reference instead of guessing", () => {
    const loopId = "assist-strict";
    const identity = {
      loopId,
      branchId: rootBranchId(loopId),
      round: 1,
      attempt: 1,
      transactionId: "tx-strict",
    };
    const request = buildOperatorAssistanceRequestEntry({
      ...identity, sessionId: "s1", question: "Q", blocker: "B",
    });
    const decoded = decodeOperatorAssistanceEntry(request);
    if (decoded?.status !== "request") throw new Error("request did not decode");
    const response = buildOperatorAssistanceResponseEntry({
      request: decoded.record, sessionId: "s1", response: "A",
    });
    assert.throws(
      () => resolveOperatorAssistance(
        [request, response],
        [decoded.record.requestId, decoded.record.requestId],
        undefined,
        { loopId, round: 1 },
      ),
      /duplicated/,
    );
    assert.throws(
      () => resolveOperatorAssistance(
        [request], [decoded.record.requestId], undefined, { loopId, round: 1 }),
      /no recorded response/,
    );
    assert.throws(
      () => resolveOperatorAssistance(
        [request, response], [decoded.record.requestId], undefined,
        { loopId, round: 2 }),
      /does not belong/,
    );
  });

  it("projects open/answered/abandoned and the committed used-by-round link", () => {
    const loopId = "assist-audit";
    const identity = {
      loopId,
      branchId: rootBranchId(loopId),
      round: 1,
      attempt: 1,
      transactionId: "tx-audit",
    };
    const request = buildOperatorAssistanceRequestEntry({
      ...identity, sessionId: "s1", question: "Q", blocker: "B",
    });
    const decoded = decodeOperatorAssistanceEntry(request);
    if (decoded?.status !== "request") throw new Error("request did not decode");
    const response = buildOperatorAssistanceResponseEntry({
      request: decoded.record, sessionId: "s1", response: "A",
    });
    const id = decoded.record.requestId;
    const answered = deriveOperatorAssistanceAudit(
      [request, response],
      [{ round: 1, promptArtifact: { operatorAssistanceRequestIds: [id] } }],
      false,
    );
    assert.equal(answered.exchanges[0]!.state, "answered");
    assert.equal(answered.exchanges[0]!.usedByRound, 1);
    const open = deriveOperatorAssistanceAudit([request], [], false);
    assert.equal(open.exchanges[0]!.state, "open");
    assert.equal(open.exchanges[0]!.usedByRound, null);
    const abandoned = deriveOperatorAssistanceAudit([request], [], true);
    assert.equal(abandoned.exchanges[0]!.state, "abandoned");
  });
});

describe("MCP — operator assistance request/respond", () => {
  it("pauses the held round, persists the question, and resumes the SAME attempt with the answer", async () => {
    const loopId = "assist-lifecycle";
    const store = new MemoryLoopStore();
    const mgr = new SessionManager(store);
    try {
      const started = await mgr.create({
        task: "Resolve the release blocker",
        loopId,
      });
      const handle = started.submissionHandle!;
      const session = mgr.getByLoopId(loopId)!;
      const roundBefore = session.roundSnapshot?.round;
      const attemptBefore = session.roundSnapshot?.attempt;

      const requested = await TOOL_HANDLERS.loopforge_operator_assist(
        mgr, { submissionHandle: handle, ...requestPayload() });
      assert.equal(requested.error, undefined);
      assert.equal(requested.sessionStatus, "paused");
      assert.equal(requested.pauseReason, "operator_assistance");
      const requestId = String(requested.requestId);
      assert.match(requestId, /^oa-/);
      assert.deepEqual(requested.submissionHandle, handle,
        "the held handle is still the anchor for the answer");
      assert.equal(requestEntries(store).length, 1);
      assert.equal(responseEntries(store).length, 0);

      const paused = mgr.getByLoopId(loopId)!;
      assert.equal(paused.status, "paused");
      assert.equal(paused.pauseReason, "operator_assistance");
      assert.equal(paused.pendingOperatorRequestId, requestId);
      assert.equal(paused.leaseToken, undefined,
        "waiting for a human holds no lease");
      assert.equal(paused.roundSnapshot?.round, roundBefore);
      assert.equal(paused.roundSnapshot?.attempt, attemptBefore);
      const persistedLineage =
        (store.readSession(loopId)?.entry.loop_lineage ?? {}) as Record<string, unknown>;
      assert.equal(persistedLineage.pause_reason, "operator_assistance");
      assert.equal(persistedLineage.pending_operator_request, requestId);

      // Every write path refuses silently (no entry, no handle rotation).
      const entriesBefore = store.entries.length;
      const next = await TOOL_HANDLERS.loopforge_next(mgr, {
        submissionHandle: handle,
        evaluation: evaluationFor({ outcome: "partial" }),
      });
      assert.equal(next.prompt, null);
      assert.equal(next.sessionStatus, "paused");
      assert.match(String(next.stopDetail), /operator assistance/i);
      assert.equal(store.entries.length, entriesBefore);
      assert.equal(mgr.getByLoopId(loopId)?.roundSnapshot?.attempt, attemptBefore);

      const dream = await TOOL_HANDLERS.loopforge_dream(mgr, {
        submissionHandle: handle,
        memory_patch: { upsert: [{ id: "plan", text: "should not apply" }] },
      });
      assert.equal(dream.prompt, null);
      assert.equal(dream.sessionStatus, "paused");
      assert.equal(store.entries.length, entriesBefore);
      assert.equal(mgr.getByLoopId(loopId)?.roundSnapshot?.dreams.length, 0);

      // Status and resume expose the pending question without compiling.
      const status = await TOOL_HANDLERS.loopforge_status(mgr, {
        sessionId: paused.sessionId,
      });
      assert.equal(status.pauseReason, "operator_assistance");
      const pending = status.pendingOperatorRequest as Record<string, unknown>;
      assert.equal(pending.status, "awaiting_operator");
      assert.equal(pending.question, requestPayload().question);

      const resumed = await TOOL_HANDLERS.loopforge_resume(mgr, { loopId });
      assert.equal(resumed.sessionStatus, "paused");
      assert.equal(resumed.prompt, null);
      assert.equal(
        (resumed.pendingOperatorRequest as Record<string, unknown>).requestId,
        requestId,
      );
      assert.equal(mgr.getByLoopId(loopId)?.status, "paused");

      // Deliver the operator's actual answer.
      const answered = await TOOL_HANDLERS.loopforge_operator_assist(mgr, {
        operation: "respond",
        submissionHandle: handle,
        requestId,
        response: "Use release/2; release/1 is frozen.",
      });
      assert.equal(answered.error, undefined);
      assert.ok(answered.prompt, "respond returns the recompiled prompt");
      assert.match(String(answered.prompt), /### Operator Assistance \(current round\)/);
      assert.match(String(answered.prompt), /#operator-assistance/);
      assert.ok(!String(answered.prompt).includes("Use release/2"),
        "with the state file enabled the prompt references the body");
      const newHandle = answered.submissionHandle as Record<string, unknown>;
      assert.notDeepEqual(newHandle, handle);
      assert.equal(responseEntries(store).length, 1);

      const running = mgr.getByLoopId(loopId)!;
      assert.equal(running.status, "running");
      assert.equal(running.pauseReason, undefined);
      assert.equal(running.pendingOperatorRequestId, undefined);
      assert.equal(running.roundSnapshot?.round, roundBefore);
      assert.equal(running.roundSnapshot?.attempt, attemptBefore,
        "respond recompiles the SAME attempt");
      assert.deepEqual(
        running.roundSnapshot?.operatorAssistanceRequestIds,
        [requestId],
      );
      assert.equal(
        running.roundSnapshot?.promptArtifact?.currentUserInstruction,
        "Resolve the release blocker",
        "respond keeps the held prompt's current user instruction",
      );

      const state = readFileSync(stateFile(loopId), "utf8");
      assert.match(state, /## Operator Assistance/);
      assert.match(state, /Use release\/2; release\/1 is frozen\./);
      assert.match(state, /Which release branch should I target\?/);
      assert.match(state, /operator-provided, relayed by the Agent, not machine-verified/);
      assert.match(state, new RegExp(requestId));
      assert.match(state, /Current round only/);

      const statusAfter = await TOOL_HANDLERS.loopforge_status(mgr, {
        sessionId: running.sessionId,
      });
      const answeredFacts = statusAfter.operatorAssistance as Array<Record<string, unknown>>;
      assert.equal(answeredFacts.length, 1);
      assert.equal(answeredFacts[0]!.response,
        "Use release/2; release/1 is frozen.");

      // The answer is for this round only; the next round starts clean.
      const submitted = await TOOL_HANDLERS.loopforge_next(mgr, {
        submissionHandle: newHandle,
        evaluation: evaluationFor({
          outcome: "partial",
          shouldContinue: true,
          nextContext: "fresh_invocation",
          memoryPatch: {},
        }),
      });
      assert.ok(submitted.prompt, "the accepted round compiles the next prompt");
      assert.equal(submitted.round, 2);
      assert.ok(!String(submitted.prompt).includes("### Operator Assistance"),
        "the answer is not carried into the next round");
      assert.ok(!String(submitted.prompt).includes("release/2"));
      const afterRound = mgr.getByLoopId(loopId)!;
      assert.equal(afterRound.roundSnapshot?.round, 2);
      assert.deepEqual(afterRound.roundSnapshot?.operatorAssistanceRequestIds, []);

      // The committed round links the exchange for audit/replay/explain.
      const audit = mgr.getAudit(loopId) as unknown as AuditResult | null;
      assert.ok(audit);
      assert.equal(audit.operatorAssistance.exchanges[0]!.usedByRound, 1);
      assert.equal(audit.operatorAssistance.exchanges[0]!.state, "answered");
      const explain = mgr.getExplain(loopId) as unknown as ExplainResult;
      assert.equal(explain.operatorAssistance.exchanges[0]!.usedByRound, 1);
      const selected = mgr.getExplain(loopId, 1) as unknown as ExplainResult;
      assert.deepEqual(selected.operatorAssistance, explain.operatorAssistance);
      const unrelated = mgr.getExplain(loopId, 2) as unknown as ExplainResult;
      assert.deepEqual(unrelated.operatorAssistance.exchanges, []);
      assert.ok(!JSON.stringify(unrelated).includes("release/2"));
      const replay = mgr.replayPage(paused.sessionId, {}, mgr.historyContext(loopId));
      assert.equal(replay?.operatorAssistance.exchanges[0]!.usedByRound, 1);
    } finally {
      mgr.close();
    }
  });

  it("inlines the answer when the state file is disabled", async () => {
    setPolicyForTest({
      ...FAST_POLICY,
      state_file: { enabled: false, directory: ".loopforge/state" },
    });
    const loopId = "assist-inline";
    const store = new MemoryLoopStore();
    const mgr = new SessionManager(store);
    try {
      const started = await mgr.create({ task: "Inline the answer", loopId });
      const handle = started.submissionHandle!;
      const requested = await TOOL_HANDLERS.loopforge_operator_assist(
        mgr, { submissionHandle: handle, ...requestPayload() });
      assert.equal(requested.error, undefined);
      const requestId = String(requested.requestId);
      const answered = await TOOL_HANDLERS.loopforge_operator_assist(mgr, {
        operation: "respond",
        submissionHandle: handle,
        requestId,
        response: "Use release/2.",
      });
      assert.equal(answered.error, undefined);
      assert.match(String(answered.prompt), /Use release\/2\./);
      assert.ok(!String(answered.prompt).includes("#operator-assistance"),
        "no pointer to a file that was not written");
    } finally {
      mgr.close();
    }
  });

  it("allows a second exchange in the same round and renders both in order", async () => {
    const loopId = "assist-second-exchange";
    const store = new MemoryLoopStore();
    const mgr = new SessionManager(store);
    try {
      const started = await mgr.create({ task: "Two questions", loopId });
      const handle = started.submissionHandle!;
      const first = await TOOL_HANDLERS.loopforge_operator_assist(
        mgr, { submissionHandle: handle, ...requestPayload() });
      const firstId = String(first.requestId);
      const firstAnswer = await TOOL_HANDLERS.loopforge_operator_assist(mgr, {
        operation: "respond", submissionHandle: handle, requestId: firstId,
        response: "First: use release/2.",
      });
      assert.equal(firstAnswer.error, undefined);
      const secondHandle = firstAnswer.submissionHandle as Record<string, unknown>;
      const second = await TOOL_HANDLERS.loopforge_operator_assist(mgr, {
        submissionHandle: secondHandle,
        ...requestPayload({ question: "And which tag?" }),
      });
      assert.equal(second.error, undefined);
      const secondId = String(second.requestId);
      assert.notEqual(secondId, firstId);
      const secondAnswer = await TOOL_HANDLERS.loopforge_operator_assist(mgr, {
        operation: "respond", submissionHandle: secondHandle, requestId: secondId,
        response: "Second: tag v2.",
      });
      assert.equal(secondAnswer.error, undefined);
      const session = mgr.getByLoopId(loopId)!;
      assert.deepEqual(
        session.roundSnapshot?.operatorAssistanceRequestIds,
        [firstId, secondId],
      );
      const state = readFileSync(stateFile(loopId), "utf8");
      assert.ok(state.indexOf(firstId) < state.indexOf(secondId),
        "the state file renders both exchanges in reference order");
      assert.match(state, /First: use release\/2\./);
      assert.match(state, /Second: tag v2\./);
    } finally {
      mgr.close();
    }
  });

  it("rejects a ninth exchange before writing an unpublishable request", async () => {
    const loopId = "assist-exchange-limit";
    const store = new MemoryLoopStore();
    const mgr = new SessionManager(store);
    try {
      const started = await mgr.create({ task: "Exchange limit", loopId });
      let handle = started.submissionHandle!;
      for (let i = 1; i <= 8; i++) {
        const requested = await TOOL_HANDLERS.loopforge_operator_assist(mgr, {
          ...requestPayload({ question: `Question ${i}?` }),
          submissionHandle: handle,
        });
        assert.equal(requested.error, undefined);
        const firstRequestHandle = handle;
        const answered = await TOOL_HANDLERS.loopforge_operator_assist(mgr, {
          operation: "respond",
          submissionHandle: firstRequestHandle,
          requestId: requested.requestId,
          response: `Answer ${i}`,
        });
        assert.equal(answered.error, undefined);
        handle = answered.submissionHandle as typeof handle;
      }
      const requestsBefore = requestEntries(store).length;
      const responsesBefore = responseEntries(store).length;
      const ninth = await TOOL_HANDLERS.loopforge_operator_assist(mgr, {
        ...requestPayload({ question: "Question 9?" }),
        submissionHandle: handle,
      });
      assert.equal(ninth.error, "assistance_limit");
      assert.equal(requestEntries(store).length, requestsBefore);
      assert.equal(responseEntries(store).length, responsesBefore);
      assert.equal(mgr.getByLoopId(loopId)?.status, "running");
    } finally {
      mgr.close();
    }
  });
});

describe("MCP — operator assistance diagnostics", () => {
  it("keeps a missing response visible instead of projecting an empty list", async () => {
    const loopId = "assist-status-diagnostic";
    const store = new MemoryLoopStore();
    const mgr = new SessionManager(store);
    try {
      const started = await mgr.create({ task: "Status diagnostic", loopId });
      const requested = await TOOL_HANDLERS.loopforge_operator_assist(mgr, {
        submissionHandle: started.submissionHandle,
        ...requestPayload(),
      });
      const answered = await TOOL_HANDLERS.loopforge_operator_assist(mgr, {
        operation: "respond",
        submissionHandle: started.submissionHandle,
        requestId: requested.requestId,
        response: "Use release/2.",
      });
      assert.equal(answered.error, undefined);
      store.entries = store.entries.filter((entry) =>
        entry.task_type !== "operator_assistance_response");

      const status = await TOOL_HANDLERS.loopforge_status(mgr, {
        sessionId: started.sessionId,
      });
      assert.equal(status.operatorAssistance, null);
      const diagnostics = status.operatorAssistanceDiagnostics as Array<Record<string, unknown>>;
      assert.equal(diagnostics.length, 1);
      assert.equal(diagnostics[0]!.requestId, requested.requestId);
      assert.match(String(diagnostics[0]!.detail), /missing|unavailable/i);
    } finally {
      mgr.close();
    }
  });
});

describe("MCP — crash windows fail closed and recover", () => {
  it("a request written before the session save blocks writes and resume repairs the pause", async () => {
    const loopId = "assist-crash-window";
    const store = new MemoryLoopStore();
    const mgr = new SessionManager(store);
    try {
      const started = await mgr.create({ task: "Crash window", loopId });
      const handle = started.submissionHandle!;
      const session = mgr.getByLoopId(loopId)!;
      const held = session.roundSnapshot!;
      const entry = buildOperatorAssistanceRequestEntry({
        loopId,
        round: held.round,
        attempt: held.attempt,
        branchId: held.branchId,
        transactionId: held.transactionId,
        sessionId: session.sessionId,
        question: "Recovered question",
        blocker: "The pause save did not run",
      });
      store.appendEntry(entry, { fence: session.leaseToken });

      // The session document still says running; a write is refused.
      const before = store.entries.length;
      const next = await TOOL_HANDLERS.loopforge_next(mgr, {
        submissionHandle: handle,
        evaluation: evaluationFor({ outcome: "partial" }),
      });
      assert.equal(next.error, "assistance_pending");
      assert.equal(store.entries.length, before);

      const resumed = await TOOL_HANDLERS.loopforge_resume(mgr, { loopId });
      assert.equal(resumed.sessionStatus, "paused");
      assert.equal(resumed.pauseReason, "operator_assistance");
      assert.equal(
        (resumed.pendingOperatorRequest as Record<string, unknown>).question,
        "Recovered question",
      );
      assert.equal(mgr.getByLoopId(loopId)?.status, "paused");
    } finally {
      mgr.close();
    }
  });

  for (const override of [false, true]) {
    it(`recovers a durable answer and lost invocation together on the first resume (${override ? "new" : "held"} instruction)`, async (t) => {
      const loopId = `assist-lost-${override}`;
      const store = new MemoryLoopStore();
      const first = new SessionManager(store);
      const restarted = new SessionManager(store);
      try {
        const started = await first.create({ loopId, task: "Select a release" });
        const r2 = await first.advance(started.submissionHandle, "",
          evaluationFor({ outcome: "partial" }), { currentUserInstruction: "Keep the format" });
        assert.equal(r2.contextMode, "same_invocation");
        const requested = await TOOL_HANDLERS.loopforge_operator_assist(first, {
          ...requestPayload(), submissionHandle: r2.submissionHandle,
        });
        const session = first.getByLoopId(loopId)!;
        const held = session.roundSnapshot!;
        t.mock.method(session.engine, "invokeLoopCompile", () => {
          throw new Error("interrupted after persisting the answer");
        });
        const failed = await TOOL_HANDLERS.loopforge_operator_assist(first, {
          operation: "respond", requestId: requested.requestId, response: "Use release/2.",
          submissionHandle: r2.submissionHandle,
        });
        assert.equal(failed.error, "assistance_unavailable");
        assert.equal(responseEntries(store).length, 1);
        const entriesBefore = structuredClone(store.entries);
        first.close();
        assert.equal(restarted.autoResumeAll(), 1);
        const resumed = await TOOL_HANDLERS.loopforge_resume(restarted, {
          loopId, invocationLost: true,
          ...(override ? { currentUserInstruction: "Check the format" } : {}),
        });
        assert.equal(resumed.contextMode, "fresh_invocation");
        assert.equal(resumed.contextReason, "invocation_recovery");
        assert.equal(resumed.level, "l2");
        const now = restarted.getByLoopId(loopId)!.roundSnapshot!;
        assert.equal(now.round, 2);
        assert.equal(now.attempt, 1);
        assert.deepEqual(now.beforeEvidence, held.beforeEvidence);
        assert.deepEqual(now.operatorAssistanceRequestIds, [requested.requestId]);
        assert.equal(now.promptArtifact?.currentUserInstruction,
          override ? "Check the format" : "Keep the format");
        assert.match(readFileSync(stateFile(loopId), "utf8"), /Use release\/2\./);
        assert.deepEqual(store.entries, entriesBefore);
      } finally {
        first.close();
        restarted.close();
      }
    });
  }

  it("a takeover racing a new assistance pause cannot stall it using older history", async (t) => {
    const loopId = "assist-takeover";
    const store = new MemoryLoopStore();
    const a = new SessionManager(store);
    const b = new SessionManager(store);
    try {
      const started = await a.create({ loopId, task: "Select release" });
      a.pause(started.sessionId);
      const previous = store.listEntries(loopId);
      const resumed = await b.unpause(loopId);
      const dream = await b.dream(resumed!.submissionHandle, {
        upsert: [{ id: "format", text: "Keep newlines" }],
      });
      const request = await TOOL_HANDLERS.loopforge_operator_assist(b, {
        ...requestPayload(), submissionHandle: dream.submissionHandle,
      });
      assert.ok(request.requestId);
      const before = structuredClone(store.readSession(loopId));
      const entries = structuredClone(store.entries);

      // A read the old window just before B changed the held transaction.
      t.mock.method(store, "listEntries", () => previous, { times: 1 });
      const raced = await a.unpause(loopId);
      assert.equal(raced?.submissionError?.code, "lease_conflict");
      assert.deepEqual(store.readSession(loopId), before);
      assert.deepEqual(store.entries, entries);

      const pending = await a.unpause(loopId);
      assert.equal(pending?.pendingOperatorRequest?.requestId, request.requestId);
      assert.deepEqual(pending?.submissionHandle, dream.submissionHandle);
      assert.deepEqual(store.readSession(loopId), before);
      assert.deepEqual(store.entries, entries);
      const answer = await TOOL_HANDLERS.loopforge_operator_assist(a, {
        operation: "respond", submissionHandle: pending?.submissionHandle,
        requestId: request.requestId, response: "Use release/2.",
      });
      assert.ok(answer.prompt);
      assert.deepEqual(a.get(started.sessionId)?.roundSnapshot?.dreams,
        b.get(started.sessionId)?.roundSnapshot?.dreams);
    } finally {
      a.close();
      b.close();
    }
  });

  it("an unleased stop cannot overwrite a later owner's answered request", async () => {
    const loopId = "assist-stale-stop";
    const store = new MemoryLoopStore();
    const a = new SessionManager(store);
    const b = new SessionManager(store);
    try {
      const { submissionHandle, sessionId } = await a.create({ loopId, task: "Select release" });
      const request = await TOOL_HANDLERS.loopforge_operator_assist(a, {
        ...requestPayload(), submissionHandle,
      });
      assert.equal(b.autoResumeAll(), 1);
      const answer = await TOOL_HANDLERS.loopforge_operator_assist(b, {
        operation: "respond", submissionHandle, requestId: request.requestId, response: "Use release/2.",
      });
      assert.ok(answer.prompt);
      b.close();
      const before = structuredClone(store.readSession(loopId));
      const entries = structuredClone(store.entries);
      assert.throws(() => a.delete(sessionId), SessionLeaseConflictError);
      assert.deepEqual(store.readSession(loopId), before);
      assert.deepEqual(store.entries, entries);
      assert.deepEqual((await a.resume(loopId))?.submissionHandle, answer.submissionHandle);
    } finally {
      a.close();
      b.close();
    }
  });

  it("a paused assistance request survives a restart without holding a lease", async () => {
    const loopId = "assist-restart";
    const store = new MemoryLoopStore();
    const first = new SessionManager(store);
    const started = await first.create({ task: "Restart", loopId });
    const requested = await TOOL_HANDLERS.loopforge_operator_assist(first, {
      submissionHandle: started.submissionHandle,
      ...requestPayload(),
    });
    assert.equal(requested.error, undefined);
    const requestId = String(requested.requestId);
    first.close();

    const second = new SessionManager(store);
    try {
      assert.equal(second.autoResumeAll(), 1);
      const session = second.getByLoopId(loopId)!;
      assert.equal(session.status, "paused");
      assert.equal(session.pauseReason, "operator_assistance");
      assert.equal(session.pendingOperatorRequestId, requestId);
      assert.equal(session.leaseToken, undefined,
        "a restarted waiting session holds no lease");
      const resumed = await TOOL_HANDLERS.loopforge_resume(second, { loopId });
      assert.equal(resumed.sessionStatus, "paused");
      assert.equal(
        (resumed.pendingOperatorRequest as Record<string, unknown>).requestId,
        requestId,
      );
    } finally {
      second.close();
    }
  });

  it("a paused assistance session with a missing request fails closed to stalled", async () => {
    const loopId = "assist-missing-request";
    const store = new MemoryLoopStore();
    const mgr = new SessionManager(store);
    try {
      const started = await mgr.create({ task: "Missing request", loopId });
      const handle = started.submissionHandle!;
      const requested = await TOOL_HANDLERS.loopforge_operator_assist(
        mgr, { submissionHandle: handle, ...requestPayload() });
      assert.equal(requested.error, undefined);
      assert.equal(requestEntries(store).length, 1);
      store.entries = store.entries.filter((entry) =>
        entry.task_type !== "operator_assistance_request");

      const resumed = await TOOL_HANDLERS.loopforge_resume(mgr, { loopId });
      const failure = resumed.submissionError as Record<string, unknown>;
      assert.equal(resumed.error, "assistance_unavailable");
      assert.equal(failure.code, "assistance_unavailable");
      assert.match(String(resumed.stopDetail), /missing or unreadable/);
      assert.equal(mgr.getByLoopId(loopId)?.status, "stalled");
    } finally {
      mgr.close();
    }
  });

  it("stop ends a waiting loop and audit derives the request as abandoned", async () => {
    const loopId = "assist-stop";
    const store = new MemoryLoopStore();
    const mgr = new SessionManager(store);
    try {
      const started = await mgr.create({ task: "Stop while waiting", loopId });
      const handle = started.submissionHandle!;
      const requested = await TOOL_HANDLERS.loopforge_operator_assist(
        mgr, { submissionHandle: handle, ...requestPayload() });
      assert.equal(requested.error, undefined);
      const stopped = await TOOL_HANDLERS.loopforge_stop(mgr, {
        sessionId: started.sessionId,
      });
      assert.equal(stopped.sessionStatus, "stopped");
      const audit = mgr.getAudit(loopId) as unknown as AuditResult | null;
      assert.ok(audit);
      assert.equal(audit.operatorAssistance.exchanges[0]!.state, "abandoned");
      assert.equal(audit.operatorAssistance.exchanges[0]!.response, null);
    } finally {
      mgr.close();
    }
  });
});

describe("MCP — the real file store keeps assistance events outside history", () => {
  it("writes the request/response into the held round document without a committed round", async () => {
    const dir = mkdtempSync(join(tmpdir(), "loopforge-assist-store-"));
    const loopId = "assist-file-store";
    try {
      const store = new FileLoopStore(dir);
      const mgr = new SessionManager(store);
      try {
        const started = await mgr.create({ task: "File store", loopId });
        const handle = started.submissionHandle!;
        const requested = await TOOL_HANDLERS.loopforge_operator_assist(
          mgr, { submissionHandle: handle, ...requestPayload() });
        assert.equal(requested.error, undefined);
        const requestId = String(requested.requestId);
        let round = store.readRound(loopId, 1);
        assert.ok(round);
        assert.equal(
          round!.events.filter((entry) => entry.task_type === "operator_assistance_request")
            .length,
          1,
        );
        assert.equal(round!.feedback, undefined,
          "the held round is not committed by the request");

        const answered = await TOOL_HANDLERS.loopforge_operator_assist(mgr, {
          operation: "respond", submissionHandle: handle, requestId,
          response: "Use release/2.",
        });
        assert.equal(answered.error, undefined);
        round = store.readRound(loopId, 1);
        assert.ok(round);
        assert.equal(
          round!.events.filter((entry) =>
            entry.task_type === "operator_assistance_response").length,
          1,
        );
        assert.equal(round!.feedback, undefined,
          "respond recompiles the held round; it never commits it");
        const state = readFileSync(stateFile(loopId), "utf8");
        assert.match(state, /Use release\/2\./);
      } finally {
        mgr.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("MCP — stale handles and duplicate answers are zero-side-effect", () => {
  it("a pending question cannot be replaced and a failed answer write releases the lease for retry", async (t) => {
    const loopId = "assist-write-retry";
    const store = new MemoryLoopStore();
    const mgr = new SessionManager(store);
    try {
      const { submissionHandle } = await mgr.create({ loopId, task: "Select release" });
      const ask = (question: string) => TOOL_HANDLERS.loopforge_operator_assist(mgr,
        { ...requestPayload({ question }), submissionHandle });
      const { requestId } = await ask("Which branch?");
      assert.ok(requestId);
      assert.equal((await ask("Which branch?")).requestId, requestId);
      assert.equal((await ask("Which tag?")).error, "assistance_pending");
      const reply = () => TOOL_HANDLERS.loopforge_operator_assist(mgr,
        { operation: "respond", requestId, response: "release/2", submissionHandle });
      const before = structuredClone(mgr.getByLoopId(loopId)!.roundSnapshot);
      const failure = t.mock.method(store, "appendEntry", () => { throw new Error("write failed"); });
      assert.equal((await reply()).error, "assistance_unavailable");
      failure.mock.restore();
      const session = mgr.getByLoopId(loopId)!;
      assert.equal(session.status, "paused");
      assert.equal(session.leaseToken, undefined);
      assert.ok(!store.readSession(loopId)?.entry.loop_lineage?.lease_owner);
      assert.deepEqual(session.roundSnapshot, before);
      assert.equal(requestEntries(store).length, 1);
      assert.equal(responseEntries(store).length, 0);
      assert.ok((await reply()).prompt);
      assert.equal(responseEntries(store).length, 1);
    } finally {
      mgr.close();
    }
  });

  it("a stale handle cannot open a request", async () => {
    const loopId = "assist-stale";
    const store = new MemoryLoopStore();
    const mgr = new SessionManager(store);
    try {
      const started = await mgr.create({ task: "Stale handle", loopId });
      const handle = started.submissionHandle as unknown as Record<string, unknown>;
      const before = store.entries.length;
      const result = await TOOL_HANDLERS.loopforge_operator_assist(mgr, {
        submissionHandle: { ...handle, transactionId: "tx-stale" },
        ...requestPayload(),
      });
      assert.equal(result.error, "submission_handle_mismatch");
      assert.equal(store.entries.length, before);
      assert.equal(mgr.getByLoopId(loopId)?.status, "running");
    } finally {
      mgr.close();
    }
  });

  it("a different response for the same request is a conflict with zero side effects", async () => {
    const loopId = "assist-conflict";
    const store = new MemoryLoopStore();
    const mgr = new SessionManager(store);
    try {
      const started = await mgr.create({ task: "Conflict", loopId });
      const handle = started.submissionHandle!;
      const requested = await TOOL_HANDLERS.loopforge_operator_assist(
        mgr, { submissionHandle: handle, ...requestPayload() });
      const requestId = String(requested.requestId);
      const first = await TOOL_HANDLERS.loopforge_operator_assist(mgr, {
        operation: "respond", submissionHandle: handle, requestId,
        response: "First answer",
      });
      assert.equal(first.error, undefined);
      const newHandle = first.submissionHandle as Record<string, unknown>;
      const before = store.entries.length;
      const second = await TOOL_HANDLERS.loopforge_operator_assist(mgr, {
        operation: "respond", submissionHandle: newHandle, requestId,
        response: "A different answer",
      });
      assert.equal(second.error, "assistance_response_conflict");
      assert.equal(store.entries.length, before);
    } finally {
      mgr.close();
    }
  });
});
