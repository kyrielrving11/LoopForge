/** Tests for protocol type factories and serialisation. */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  AgentStatus,
  NEXT_CONTEXTS,
  PROMPT_CONTEXT_MODES,
  isNextContext,
  makeLoopObjective,
  makeLoopRoundResult,
  makeLoopCompileRequest,
  makeLoopCompileResponse,
  makeSelfEvaluation,
} from "../protocol.js";

describe("Protocol — Enums", () => {
  it("AgentStatus has 3 values", () => {
    assert.equal(AgentStatus.OK, "ok");
    assert.equal(AgentStatus.ERROR, "error");
    assert.equal(AgentStatus.STALLED, "stalled");
  });
});

describe("Protocol — NextContext", () => {
  it("uses only prompt-context values", () => {
    for (const value of NEXT_CONTEXTS) {
      assert.ok(
        (PROMPT_CONTEXT_MODES as readonly string[]).includes(value),
        `${value} must remain a PromptContextMode`,
      );
      assert.equal(isNextContext(value), true);
    }
    assert.equal(isNextContext("same_round_retry"), false);
    assert.equal(isNextContext("continue"), false);
  });
});

describe("Protocol — Factory functions", () => {
  it("makeLoopCompileRequest returns sensible defaults", () => {
    const req = makeLoopCompileRequest();
    assert.equal(req.round, 1);
    assert.equal(req.attempt, 1);
    assert.equal(req.loop_objective, null);
    assert.deepEqual(req.constraints_from_plan, []);
  });

  it("makeLoopCompileResponse returns sensible defaults", () => {
    const resp = makeLoopCompileResponse();
    assert.equal(resp.status, "ok");
    assert.equal(resp.recompile_level, "l2");
    assert.equal(resp.round, 0);
    assert.deepEqual(resp.warnings, []);
  });

  it("makeSelfEvaluation includes worker_results and empty-memory defaults", () => {
    const se = makeSelfEvaluation();
    assert.deepEqual(se.worker_results, []);
    assert.deepEqual(se.memory_patch, { upsert: [], remove: [] });
    assert.equal(se.next_context, undefined);
  });

  it("makeSelfEvaluation accepts worker_results override", () => {
    const wr: import("../protocol.js").WorkerResult[] =
      [{ agentId: "abc", subTask: "search", resultSummary: "found 3 bugs", outcome: "success" }];
    const se = makeSelfEvaluation({ worker_results: wr });
    assert.equal(se.worker_results!.length, 1);
    assert.equal(se.worker_results![0].agentId, "abc");
    assert.equal(se.worker_results![0].outcome, "success");
  });
});
