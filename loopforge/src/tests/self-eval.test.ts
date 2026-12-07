/** Tests for self-eval — structured normalization helpers. */
import { criterionClaims } from "./_helpers.js";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  buildSelfEvaluation,
  normalizeSelfEvaluation,
  effectiveOutcome,
  evaluationContractIssues,
} from "../self-eval.js";

/** v4.1.2: a minimal contract-valid payload. A stopping round drops the
 *  otherwise-required next_context. */
const CONTRACT_BASE = {
  outcome: "failed" as const,
  output_summary: "x",
  should_continue: true,
  next_context: "same_invocation" as const,
  memory_patch: { upsert: [], remove: [] },
};

function rawWith(raw: Record<string, unknown>): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...CONTRACT_BASE, ...raw };
  if (merged.should_continue !== true) delete merged.next_context;
  return merged;
}

function buildValid(raw: Record<string, unknown>) {
  return buildSelfEvaluation(rawWith(raw));
}

// ═══════════════════════════════════════════════════════════════════════════
// claims normalization
// ═══════════════════════════════════════════════════════════════════════════

describe("claims normalization", () => {
  it("parses valid top-level claims and drops malformed entries", () => {
    const result = normalizeSelfEvaluation(rawWith({
      claims: [
        ...criterionClaims(["cr-12345678"], ["cr-87654321"]),
        { id: "not-a-cr-id", outcome: "met" },
        { id: "cr-11111111", outcome: "maybe" },
      ],
    }));
    assert.deepEqual(result.evaluation.claims, [
      { id: "cr-12345678", outcome: "met" },
      { id: "cr-87654321", outcome: "remaining" },
    ]);
    assert.ok(result.diagnostics.some((diagnostic) =>
      diagnostic.path === "claims" && diagnostic.handling === "dropped"));
  });

  it("drops an unknown criterion claim as advisory", () => {
    const result = normalizeSelfEvaluation(rawWith({
      claims: criterionClaims(["cr-deadbeef"]),
    }), {
      knownCriterionRefs: [{ id: "cr-12345678", text: "tests pass" }],
    });
    assert.deepEqual(result.evaluation.claims, []);
  });

  it("accepts an absent claims field", () => {
    const result = buildValid({});
    assert.equal(result.claims, undefined);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// buildSelfEvaluation
// ═══════════════════════════════════════════════════════════════════════════

describe("buildSelfEvaluation", () => {
  it("builds from a complete raw object", () => {
    const result = buildValid({
      outcome: "partial",
      output_summary: "Fixed 3 bugs",
      discovered_constraints: ["use SafeERC20"],
      claims: criterionClaims(["no reentrancy"], []),
    });
    assert.equal(result.outcome, "partial");
    assert.equal(result.output_summary, "Fixed 3 bugs");
    assert.deepEqual(result.discovered_constraints, ["use SafeERC20"]);
    assert.deepEqual(result.claims, criterionClaims(["no reentrancy"], []));
    assert.equal("execution_report" in result, false);
  });

  it("uses sensible defaults for present optional fields", () => {
    const result = buildValid({});
    assert.equal(result.outcome, "failed");
    assert.deepEqual(result.discovered_constraints, []);
    assert.deepEqual(result.memory_patch, { upsert: [], remove: [] });
    assert.equal(result.next_context, "same_invocation");
  });

  it("rejects a missing outcome instead of defaulting it", () => {
    assert.throws(() => buildSelfEvaluation({
      output_summary: "done",
      should_continue: false,
      memory_patch: { upsert: [], remove: [] },
    }));
  });

  it("rejects a missing memory_patch", () => {
    assert.throws(() => buildSelfEvaluation({
      outcome: "failed",
      should_continue: false,
    }));
  });

  it("rejects a continuing round without next_context", () => {
    assert.throws(() => buildSelfEvaluation({
      outcome: "failed",
      should_continue: true,
      memory_patch: { upsert: [], remove: [] },
    }));
  });

  it("leaves nonterminal stop declarations to the round gate", () => {
    for (const outcome of ["partial", "failed"] as const) {
      const raw = rawWith({
        outcome,
        should_continue: false,
      });
      assert.deepEqual(evaluationContractIssues(raw), [],
        "the stop veto belongs to the round gate, not structural validation");
      assert.equal(buildSelfEvaluation(raw).outcome, outcome);
    }
  });

  it("keeps success and blocked as the only legal evaluation stops", () => {
    assert.doesNotThrow(() => buildValid({
      outcome: "success",
      should_continue: false,
    }));
    assert.doesNotThrow(() => buildValid({
      outcome: "blocked",
      should_continue: false,
      blocker: "waiting on an operator decision",
    }));
  });

  it("keeps an absent or invalid optional output_summary undefined", () => {
    assert.equal(
      buildValid({ output_summary: undefined }).output_summary,
      undefined,
    );
    assert.equal(
      buildValid({ output_summary: 42 }).output_summary,
      undefined,
    );
  });

  it("parses a valid objective_refinement", () => {
    const result = buildValid({
      should_continue: false,
      objective_refinement: "  the overall objective now covers migration  ",
    });
    assert.equal(result.objective_refinement, "the overall objective now covers migration");
  });

  it("drops a non-blocked blocker instead of rejecting the round", () => {
    const result = normalizeSelfEvaluation(rawWith({
      should_continue: false,
      blocker: "not blocked",
    }));
    assert.equal(result.evaluation.blocker, undefined);
    assert.ok(result.diagnostics.some((diagnostic) =>
      diagnostic.path === "blocker" &&
      diagnostic.code === "not_applicable" &&
      diagnostic.handling === "dropped"));
  });

});

// ═══════════════════════════════════════════════════════════════════════════
// v2.12: Tri-state outcome / blocker
// ═══════════════════════════════════════════════════════════════════════════

describe("v2.12 outcome parsing", () => {
  it("preserves a valid declared outcome", () => {
    const eval_ = buildValid({ outcome: "partial" });
    assert.equal(eval_.outcome, "partial");
  });

  it("rejects an invalid outcome value", () => {
    assert.throws(() => buildValid({ outcome: "completed" }));
  });

  it("keeps a valid declared outcome", () => {
    assert.equal(
      effectiveOutcome(buildValid({ outcome: "success", should_continue: false })),
      "success",
    );
    assert.equal(effectiveOutcome(buildValid({ outcome: "failed" })), "failed");
  });

  it("rejects an empty blocker for a blocked round", () => {
    assert.throws(() => buildValid({
      outcome: "blocked",
      should_continue: false,
      blocker: "   ",
    }));
  });

  it("keeps a valid blocker for a blocked round", () => {
    assert.equal(
      buildValid({
        outcome: "blocked",
        should_continue: false,
        blocker: "waiting on CI",
      }).blocker,
      "waiting on CI",
    );
  });

});

// ═══════════════════════════════════════════════════════════════════════════
// v2.12: Tolerant field diagnostics
// ═══════════════════════════════════════════════════════════════════════════

describe("core evaluation validation", () => {
  it("reports only the two decision-field gaps when memory is present", () => {
    const issues = evaluationContractIssues({
      output_summary: "ok",
      outcome: 42, // wrong type
      memory_patch: { upsert: [], remove: [] },
    });
    assert.deepEqual(
      issues.filter((issue) => issue.code === "required").map((issue) => issue.path),
      ["should_continue"],
    );
    assert.deepEqual(
      issues.filter((issue) => issue.code !== "required").map((issue) => issue.path),
      ["outcome"],
    );
  });

  it("reports a missing memory_patch and a continuing next_context", () => {
    const issues = evaluationContractIssues({
      outcome: "failed",
      should_continue: true,
    });
    assert.deepEqual(
      issues.filter((issue) => issue.code === "required")
        .map((issue) => issue.path).sort(),
      ["memory_patch", "next_context"],
    );
    assert.deepEqual(
      issues.filter((issue) => issue.code !== "required"),
      [],
    );
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// v3.7.1 — worker_results parsing (outcome is the single fact)
// ═══════════════════════════════════════════════════════════════════════════

describe("v3.7.1 — worker_results parsing (outcome is the single fact)", () => {
  function build(worker_results: unknown) {
    return buildValid({ worker_results });
  }

  it("accepts an absent worker_results array (the main agent did not delegate)", () => {
    const absent = build(undefined);
    assert.deepEqual(absent.worker_results, []);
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

describe("v3.9.1 — normalization diagnostics", () => {
  const base = {
    outcome: "success",
    output_summary: "done",
    should_continue: false,
    memory_patch: { upsert: [], remove: [] },
  };

  it("diagnoses and drops unknown/retired fields", () => {
    const result = normalizeSelfEvaluation({
      ...base,
      progress_estimate: 0.5,
      bogus_field: "x",
    });
    assert.equal("progress_estimate" in result.evaluation, false);
    assert.equal("bogus_field" in result.evaluation, false);
    const paths = result.diagnostics.map((item) => item.path);
    assert.deepEqual(paths, ["bogus_field", "progress_estimate"],
      "unknown keys are sorted and deterministic");
    for (const diagnostic of result.diagnostics) {
      assert.equal(diagnostic.code, "unknown_field");
      assert.equal(diagnostic.handling, "dropped");
    }
    assert.ok(result.diagnostics.find((item) => item.path === "progress_estimate")
      ?.detail.includes("not a declared evaluation field"));
    assert.ok(!result.submittedFields.includes("progress_estimate"));
  });

  it("v4.0.6: diagnoses the retired success and agent_stop_reason fields", () => {
    const result = normalizeSelfEvaluation({
      ...base,
      success: true,
      agent_stop_reason: "blocked",
    });
    assert.equal("success" in result.evaluation, false);
    assert.equal("agent_stop_reason" in result.evaluation, false);
    const byPath = new Map(
      result.diagnostics.map((item) => [item.path, item.detail]),
    );
    assert.match(byPath.get("success") ?? "", /not a declared evaluation field/);
    assert.match(byPath.get("agent_stop_reason") ?? "", /not a declared evaluation field/);
    assert.ok(!result.submittedFields.includes("success"));
    assert.ok(!result.submittedFields.includes("agent_stop_reason"));
  });

  it("v4.1.5: diagnoses the retired gate_ids citation", () => {
    const result = normalizeSelfEvaluation({
      ...base,
      gate_ids: ["gate-1"],
    });
    assert.equal("gate_ids" in result.evaluation, false);
    const diagnostic = result.diagnostics.find((item) => item.path === "gate_ids");
    assert.ok(diagnostic);
    assert.equal(diagnostic!.code, "unknown_field");
    assert.equal(diagnostic!.handling, "dropped");
    assert.ok(!result.submittedFields.includes("gate_ids"));
  });

  it("v4.0.1: diagnoses removed prompt channels while accepting objective_refinement", () => {
    const result = normalizeSelfEvaluation({
      ...base,
      prompt_requests: { emphasize: ["x"] },
      objective_refinement: "a newer understanding",
    });
    assert.equal("prompt_requests" in result.evaluation, false);
    assert.equal(result.evaluation.objective_refinement, "a newer understanding");
    assert.ok(!result.submittedFields.includes("prompt_requests"));
    assert.ok(result.submittedFields.includes("objective_refinement"));
    const details = new Map(
      result.diagnostics.map((item) => [item.path, item.detail]),
    );
    assert.match(details.get("prompt_requests") ?? "", /not a declared evaluation field/);
  });

  it("diagnoses wrong types, caps and truncation in optional fields", () => {
    const result = normalizeSelfEvaluation({
      ...base,
      discovered_constraints: "not an array",
      retracted_constraints: Array.from({ length: 55 }, (_, index) => `c${index}`),
      wrong_assumptions: ["a deleted field"],
      execution_report: { files_changed: ["src/a.ts"] },
      claims: "not an array",
      worker_results: [
        { agentId: "w1", subTask: "s", resultSummary: "r", outcome: "success" },
        { agentId: "w2" },
      ],
    });
    const byPath = new Map(result.diagnostics.map((item) => [item.path, item]));
    assert.equal(byPath.get("discovered_constraints")?.code, "not_array");
    assert.equal(byPath.get("retracted_constraints")?.code, "too_many");
    assert.equal(byPath.get("wrong_assumptions")?.code, "unknown_field");
    assert.equal(byPath.get("execution_report")?.code, "unknown_field",
      "the removed report is a generic unknown field");
    assert.equal(byPath.get("claims")?.code, "not_array");
    assert.equal(byPath.get("worker_results")?.code, "invalid_entry");
  });

  it("keeps a valid payload diagnostic-free and deterministic", () => {
    const raw = {
      ...base,
      discovered_constraints: ["no prod"],
      claims: criterionClaims(["cr-12345678"]),
    };
    const a = normalizeSelfEvaluation(raw);
    const b = normalizeSelfEvaluation(raw);
    assert.deepEqual(a.diagnostics, []);
    assert.deepEqual(a.submittedFields, b.submittedFields);
    assert.deepEqual(a.evaluation, b.evaluation);
    assert.ok(a.submittedFields.includes("claims"));
  });

  it("diagnoses a malformed claims array", () => {
    const result = normalizeSelfEvaluation({ ...base, claims: "nope" });
    assert.equal(result.diagnostics[0]?.path, "claims");
    assert.equal(result.diagnostics[0]?.code, "not_array");
    assert.equal(result.evaluation.claims, undefined);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// v3.9.2 — criterion claim reference filtering
// ═══════════════════════════════════════════════════════════════════════════

describe("v3.9.2 — criterion claim reference filtering", () => {
  const core = {
    outcome: "failed",
    output_summary: "made progress",
    should_continue: true,
    next_context: "same_invocation",
    memory_patch: { upsert: [], remove: [] },
  };
  const known = { id: "cr-12345678", text: "All tests pass" };
  const payload = (claims: Array<{ id: string; outcome: string }>) => ({
    ...core,
    claims,
  });

  it("drops an unknown reference with an all-entries diagnostic", () => {
    const result = normalizeSelfEvaluation(
      payload([{ id: "cr-deadbeef", outcome: "met" }]),
      { knownCriterionRefs: [known] },
    );
    assert.deepEqual(result.evaluation.claims, []);
    assert.ok(result.diagnostics.some((diagnostic) =>
      diagnostic.path === "claims" &&
      diagnostic.code === "all_entries_dropped" &&
      diagnostic.handling === "dropped"));
  });

  it("keeps a real cr- id", () => {
    const result = normalizeSelfEvaluation(
      payload([{ id: "cr-12345678", outcome: "met" }]),
      { knownCriterionRefs: [known] },
    );
    assert.deepEqual(result.evaluation.claims, [
      { id: "cr-12345678", outcome: "met" },
    ]);
    assert.deepEqual(result.diagnostics, []);
  });

  it("drops only the unknown part of a mixed payload", () => {
    const result = normalizeSelfEvaluation(
      payload([
        { id: "cr-12345678", outcome: "met" },
        { id: "cr-deadbeef", outcome: "remaining" },
      ]),
      { knownCriterionRefs: [known] },
    );
    assert.deepEqual(result.evaluation.claims, [
      { id: "cr-12345678", outcome: "met" },
    ]);
    assert.ok(result.diagnostics.some((diagnostic) =>
      diagnostic.path === "claims" &&
      diagnostic.code === "unknown_id" &&
      diagnostic.handling === "dropped"));
  });

  it("fails open when the reference space is unobservable", () => {
    const result = normalizeSelfEvaluation(
      payload([{ id: "cr-deadbeef", outcome: "met" }]),
      { knownCriterionRefs: null },
    );
    assert.equal(result.evaluation.claims?.length, 1);
    assert.deepEqual(result.diagnostics, []);
  });

  it("drops every claim when the reference space is observed and empty", () => {
    const result = normalizeSelfEvaluation(
      payload([{ id: "cr-12345678", outcome: "met" }]),
      { knownCriterionRefs: [] },
    );
    assert.deepEqual(result.evaluation.claims, []);
    assert.ok(result.diagnostics.some((diagnostic) =>
      diagnostic.code === "all_entries_dropped"));
  });
});
