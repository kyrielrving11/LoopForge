import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { buildSelfEvaluation, normalizeSelfEvaluation, isStoredEvaluation } from "../self-eval.js";
import { EvaluationContractError } from "../errors.js";

function buildValid(fields: Record<string, unknown>) {
  return buildSelfEvaluation({ decision: "continue", next_context: "same_invocation", memory_patch: {}, ...fields });
}

describe("v3.7.1 — worker_results parsing (outcome is the single fact)", () => {
  function build(worker_results: unknown) {
    return buildValid({ worker_results });
  }

  it("accepts an absent worker_results array (the main agent did not delegate)", () => {
    const absent = build(undefined);
    assert.equal(absent.worker_results, undefined);
    const empty = build([]);
    assert.deepEqual(empty.worker_results, []);
  });

  it("keeps entries with a valid declared outcome", () => {
    const se = build([{
      agentId: "w1",
      subTask: "scan",
      resultSummary: "found seams",
      outcome: "partial",
      discoveredConstraints: ["x"],
    }]);
    assert.equal(se.worker_results?.length, 1);
    assert.equal(se.worker_results?.[0].outcome, "partial");
  });

  it("drops an entry without a valid outcome — never derives, never rejects the round", () => {
    const se = build([
      {
        agentId: "w-legacy",
        subTask: "scan",
        resultSummary: "legacy shape",
        // success: true was deleted in v3.7.1; an outcome-less entry is unclassifiable.
      },
      { agentId: "w2", subTask: "scan", resultSummary: "ok", outcome: "failed" },
      { agentId: "w3", subTask: "scan", resultSummary: "bad enum", outcome: "blocked" },
    ]);
    assert.equal(se.worker_results?.length, 1);
    assert.equal(se.worker_results?.[0].agentId, "w2");
  });

  it("keeps existing caps", () => {
    const se = build([{
      agentId: "w1",
      subTask: "scan",
      resultSummary: "r".repeat(2000),
      outcome: "success",
    }]);
    assert.equal(se.worker_results?.[0].resultSummary.length, 1000);
  });

  it("caps the number of parsed worker entries at 20", () => {
    const many = Array.from({ length: 30 }, (_, i) => ({
      agentId: `w${i}`, subTask: "t", resultSummary: "s", outcome: "success" as const,
    }));
    assert.equal(build(many).worker_results?.length, 20);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// v3.8 — strict contract declaration boundary (contract_invalid)
// ═══════════════════════════════════════════════════════════════════════════


// ═══════════════════════════════════════════════════════════════════════════
// v3.9.1 — normalization diagnostics
// ═══════════════════════════════════════════════════════════════════════════

describe("B3 decision protocol", () => {
  const complete = { decision: "complete", memory_patch: {} };
  const blocked = { decision: "blocked", blocker: "missing sample", memory_patch: {} };
  const continuing = { decision: "continue", next_context: "fresh_invocation", memory_patch: {} };
  it("accepts only explicit valid combinations", () => {
    for (const input of [complete, blocked, continuing]) {
      assert.deepEqual(buildSelfEvaluation(input), input);
      assert.ok(isStoredEvaluation(input));
      const { memory_patch, ...minimal } = input;
      const normalized = normalizeSelfEvaluation(minimal);
      assert.deepEqual(normalized.evaluation, input);
      assert.ok(!normalized.submittedFields.includes("memory_patch"));
      assert.ok(!isStoredEvaluation(minimal));
    }
    for (const invalid of [
      {}, { ...complete, memory_patch: null }, { ...complete, memory_patch: undefined }, { ...complete, decision: "success" },
      { decision: "continue", memory_patch: {} }, { ...continuing, next_context: null },
      { ...blocked, blocker: " " }, { ...blocked, blocker: "🍊".repeat(251) },
      { ...blocked, next_context: undefined }, { ...complete, next_context: null },
      { ...complete, blocker: "" }, { ...continuing, blocker: null },
      { ...complete, memory_patch: { show_next: [] } }, { ...blocked, memory_patch: { show_next: null } },
      { outcome: "success", should_continue: false, memory_patch: {} },
    ]) {
      assert.throws(() => buildSelfEvaluation(invalid), EvaluationContractError);
      assert.equal(isStoredEvaluation(invalid), false);
    }
    const limit = "🍊".repeat(250);
    const normalized = normalizeSelfEvaluation({ ...blocked, blocker: " " + limit + " " });
    assert.equal(normalized.evaluation.blocker, limit);
    assert.equal(normalized.diagnostics[0]?.handling, "normalized");
  });

  it("drops and diagnoses retired and unknown fields without storing their values", () => {
    const old = { outcome: "failed", should_continue: true, claims: [], objective_refinement: "secret",
      discovered_constraints: ["new"], retracted_constraints: [], tests_reported: [], gate_ids: [], arbitrary: 1 };
    const { evaluation, diagnostics } = normalizeSelfEvaluation({ ...complete, ...old });
    assert.deepEqual(evaluation, complete);
    assert.deepEqual(diagnostics.map(d => d.path).sort(), Object.keys(old).sort());
    assert.ok(diagnostics.every(d => d.code === "unknown_field" && d.handling === "dropped"));
    assert.ok(!JSON.stringify(diagnostics).includes("secret"));
    assert.equal(isStoredEvaluation({ ...complete, ...old }), false);
  });
});