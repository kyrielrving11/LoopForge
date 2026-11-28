/** v3.9.1 — labeled field-opportunity samples.
 *
 * These are MECHANISM tests: they prove that a correctly reported opportunity
 * survives the real submission boundary and that a fabricated/unknown value is
 * diagnosed or rejected. They do not prove that a real agent will report the
 * opportunity — that requires the manual protocol in
 * `scripts/FIELD-USAGE-EVAL.md`, which is reported separately.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { normalizeSelfEvaluation } from "../self-eval.js";
import { validateSubmission } from "../mcp/submission-boundary.js";
import { MemoryLoopStore } from "./_helpers.js";

const base = {
  outcome: "failed",
  output_summary: "made progress",
  should_continue: true,
  next_context: "same_invocation",
  memory_patch: {},
};

interface Opportunity {
  name: string;
  payload: Record<string, unknown>;
  field: string;
}

const OPPORTUNITIES: Opportunity[] = [
  {
    name: "a new constraint was discovered",
    payload: { discovered_constraints: ["commands must not touch prod"] },
    field: "discovered_constraints",
  },
  {
    name: "a worker returned a result",
    payload: {
      worker_results: [{
        agentId: "w1",
        subTask: "scan the module",
        resultSummary: "found the seam",
        outcome: "success",
      }],
    },
    field: "worker_results",
  },
  {
    name: "the overall objective evolved",
    payload: { objective_refinement: "the migration is now in scope" },
    field: "objective_refinement",
  },
  {
    name: "a durable Loop Memory entry was recorded",
    payload: { memory_patch: { upsert: [{ id: "plan", text: "keep the parser first" }] } },
    field: "memory_patch",
  },
  {
    name: "the round is blocked",
    payload: {
      outcome: "blocked",
      blocker: "missing credentials",
      should_continue: false,
      next_context: undefined,
    },
    field: "outcome",
  },
];

describe("v3.9.1 — labeled field opportunities", () => {
  for (const opportunity of OPPORTUNITIES) {
    it(`accepts and preserves: ${opportunity.name}`, () => {
      const submission = { ...base, ...opportunity.payload };
      const boundary = validateSubmission(
        new MemoryLoopStore(),
        undefined,
        submission,
      );
      assert.equal(boundary.ok, true, "the real boundary accepts the payload");
      const normalized = normalizeSelfEvaluation(submission);
      assert.deepEqual(normalized.diagnostics, [],
        "a correctly reported opportunity needs no diagnostic");
      assert.ok(normalized.submittedFields.includes(opportunity.field),
        `the manifest records ${opportunity.field}`);
      assert.notEqual(
        (normalized.evaluation as unknown as Record<string, unknown>)[opportunity.field],
        undefined,
        "the value survives normalization",
      );
    });
  }

  it("keeps a control round with no events diagnostic-free", () => {
    const normalized = normalizeSelfEvaluation({ ...base });
    assert.deepEqual(normalized.diagnostics, []);
    assert.deepEqual(normalized.submittedFields, [
      "outcome", "should_continue", "output_summary", "memory_patch",
      "next_context",
    ]);
  });

  it("diagnoses an unknown field while accepting the submission", () => {
    const submission = { ...base, progress_estimate: 0.7 };
    const boundary = validateSubmission(new MemoryLoopStore(), undefined, submission);
    assert.equal(boundary.ok, true);
    const normalized = normalizeSelfEvaluation(submission);
    assert.equal(normalized.diagnostics[0]?.path, "progress_estimate");
    assert.equal(normalized.diagnostics[0]?.handling, "dropped");
  });
});
