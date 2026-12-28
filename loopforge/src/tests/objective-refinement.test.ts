/** The original task remains stable across decisions, Dream and host input. */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { SessionManager } from "../mcp/session.js";
import { MemoryLoopStore } from "./_helpers.js";
import { getPolicy, resetPolicy } from "../policy.js";

function continuing(refinement?: string): Record<string, unknown> {
  return {
    decision: "continue",
    output_summary: "made progress",
    next_context: "same_invocation",
    memory_patch: {},
    ...(refinement !== undefined ? { objective_refinement: refinement } : {}),
  };
}

describe("B3 immutable task", () => {
  let store: MemoryLoopStore;
  let mgr: SessionManager;

  beforeEach(() => {
    resetPolicy();
    store = new MemoryLoopStore();
    mgr = new SessionManager(store);
  });
  afterEach(() => mgr.close());

  it("diagnoses old authority fields without mutating requirements or goal identity", async () => {
    const loopId = "original";
    const task = "Ship the portal";
    const held = await mgr.create({ task, loopId, constraints: ["Stay offline"], criteria: ["Pass tests"] });
    const goalId = mgr.get(held.sessionId)?.roundSnapshot?.compiled?.goalId;
    const next = await mgr.advance(held.submissionHandle!, {
      ...continuing("Replace task"), discovered_constraints: ["Invented"], retracted_constraints: ["Stay offline"],
      claims: [{ id: "cr-12345678", outcome: "met" }], next_context: "fresh_invocation",
    });
    const snapshot = mgr.get(held.sessionId)?.roundSnapshot;
    assert.ok(goalId);
    assert.equal(snapshot?.compiled?.goalId, goalId);
    assert.equal(snapshot?.compiled?.task, task);
    assert.ok(next.prompt?.includes("Stay offline"));
    assert.doesNotMatch(next.prompt!, /Pass tests/);
    assert.match(JSON.stringify(mgr.getSourceView(loopId, "current", { select: "task" })), /Pass tests/);
    assert.doesNotMatch(next.prompt!, /Replace task|Invented/);
    assert.deepEqual(next.submission_receipt?.diagnostics.map(d => d.path).sort(),
      ["claims", "discovered_constraints", "objective_refinement", "retracted_constraints"]);
    const { TOOL_HANDLERS } = await import("../mcp/tools.js");
    const updated = await TOOL_HANDLERS.loopforge_next(mgr, {
      submissionHandle: next.submissionHandle, currentUserInstruction: "Check schema first",
    });
    assert.ok(String(updated.prompt).includes("Check schema first"));
    assert.equal(mgr.get(held.sessionId)?.roundSnapshot?.compiled?.goalId, goalId);
  });

  it("crosses 200 rounds with restarts, corrections and no scheduled stop", async () => {
    const policy = getPolicy();
    policy.evidence = { ...policy.evidence, providers: [], commands: [] };
    policy.state_file.enabled = false;
    const task = "Preserve both directions of CSV conversion";
    const loopId = "original-long";
    const { TOOL_HANDLERS } = await import("../mcp/tools.js");
    let held = await mgr.create({task, loopId, criteria:["Round trip"], constraints:["Round trip"]});
    for (let n = 1; n <= 201; n++) {
      assert.equal(held.round, n);
      assert.equal(held.prompt?.includes(task), n === 1);
      assert.match(held.prompt!, /select=task/);
      assert.ok(JSON.stringify(mgr.getSourceView(loopId, "current", { select: "task" })).includes(task));
      assert.equal(held.prompt!.split("Round trip").length, 2);
      const coverage = mgr.get(held.sessionId)!.roundSnapshot!.promptArtifact!.coverage;
      assert.equal(coverage.onDemand.length, 0);
      assert.equal(coverage.rendered.length, 1);
      if (n % 25 === 0) {
        mgr.close();
        mgr = new SessionManager(store);
        const resumed = await mgr.resume(loopId);
        assert.deepEqual(resumed?.submissionHandle, held.submissionHandle);
        held = resumed!;
      }
      let handle = held.submissionHandle;
      if (n === 12) {
        const request = await TOOL_HANDLERS.loopforge_operator_assist(mgr, {
          operation: "request", submissionHandle: handle, question: "Which format?",
          blocker: "Two formats", context: "Both valid", attempted: ["Read docs"],
        });
        const answer = await TOOL_HANDLERS.loopforge_operator_assist(mgr, {
          operation: "respond", submissionHandle: handle, requestId: request.requestId, response: "Use UTF-8",
        });
        assert.ok(String(answer.prompt).includes("Use UTF-8"));
        handle = answer.submissionHandle as typeof handle;
      }
      if (n === 30) {
        const invalid = await mgr.advance(handle, { decision: "continue", memory_patch: {} });
        assert.equal(invalid.submissionError?.code, "evaluation_invalid");
        assert.deepEqual(mgr.getSubmissionHandle(held.sessionId), handle);
      }
      if (n % 20 === 0) {
        const dream = await TOOL_HANDLERS.loopforge_dream(mgr, {
          delivery: "full",
          submissionHandle: handle, memory_patch: {upsert:[{id:"format",text:"CSV " + n}]},
        });
        assert.match(String(dream.prompt), /select=task/);
        assert.ok(!String(dream.prompt).includes(task));
        handle = dream.submissionHandle as typeof handle;
      }
      held = await mgr.advance(handle, {
        ...continuing(n % 7 === 1 ? "Check encoding " + n : undefined),
        next_context: n % 3 ? "same_invocation" : "fresh_invocation",
      });
    }
    assert.equal(held.round, 202);
    assert.equal(mgr.get(held.sessionId)?.operatorAcceptance?.task, task);
  });

});