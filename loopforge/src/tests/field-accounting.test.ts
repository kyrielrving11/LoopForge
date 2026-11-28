/** Field accounting: attempted (raw presence) vs retained (normalized value).
 *
 * The table below drives every FIELD_ORDER path through a valid, a partial
 * loss, and a whole-field loss. The invariant is: an attempted path is either
 * retained or has an exact-path whole-field drop diagnostic; an unexplained
 * attempted path makes the accounting incomplete. That is what keeps the
 * usage metric from counting malformed payloads as field use.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { normalizeSelfEvaluation } from "../self-eval.js";
import { deriveFieldAccounting } from "../field-accounting.js";
import { FIELD_ORDER, type FieldPath } from "../submission-guidance.js";
import { makeSelfEvaluation } from "../protocol.js";
import type { SubmissionDiagnostic } from "../protocol.js";

const BASE_CONTINUE = {
  outcome: "failed" as const,
  output_summary: "made progress",
  should_continue: true,
  next_context: "same_invocation" as const,
  memory_patch: { upsert: [], remove: [] },
};

const BASE_STOP = {
  outcome: "failed" as const,
  output_summary: "made progress",
  should_continue: false,
  memory_patch: { upsert: [], remove: [] },
};

function account(raw: Record<string, unknown>) {
  const normalized = normalizeSelfEvaluation(raw);
  const accounting = deriveFieldAccounting({
    submittedFields: normalized.submittedFields,
    normalizationDiagnostics: normalized.diagnostics,
    evaluation: normalized.evaluation,
  });
  return { normalized, accounting };
}

function rawFor(path: FieldPath, value: unknown): Record<string, unknown> {
  if (path.startsWith("execution_report.")) {
    return {
      ...BASE_CONTINUE,
      execution_report: {
        [path.slice("execution_report.".length)]: value,
      },
    };
  }
  if (path === "outcome") {
    return value === "success"
      ? { ...BASE_STOP, outcome: "success" }
      : { ...BASE_CONTINUE, outcome: value };
  }
  if (path === "should_continue") {
    return value === false
      ? { ...BASE_STOP, should_continue: false }
      : { ...BASE_CONTINUE, should_continue: value };
  }
  // `blocker` is meaningful only with outcome=blocked.
  if (path === "blocker") {
    return { ...BASE_STOP, outcome: "blocked", blocker: value };
  }
  return { ...BASE_CONTINUE, [path]: value };
}

const VALID_WORKER = {
  agentId: "w1",
  subTask: "scan",
  resultSummary: "found the seam",
  outcome: "success",
};

interface FieldCase {
  path: FieldPath;
  valid: unknown;
  invalid: unknown;
  partial?: unknown;
}

const CASES: FieldCase[] = [
  { path: "outcome", valid: "success", invalid: "nope" },
  { path: "should_continue", valid: false, invalid: "yes" },
  { path: "output_summary", valid: "done", invalid: 42 },
  {
    path: "execution_report.files_changed",
    valid: ["src/a.ts"],
    invalid: "not-array",
    partial: ["src/a.ts", 1],
  },
  {
    path: "execution_report.claims",
    valid: [{ id: "cr-12345678", outcome: "met" }],
    invalid: "not-array",
    partial: [{ id: "cr-12345678", outcome: "met" }, 1],
  },
  {
    path: "objective_refinement",
    valid: "the overall objective now includes the migration",
    invalid: 42,
  },
  {
    path: "discovered_constraints",
    valid: ["never touch prod"],
    invalid: "not-array",
    partial: ["never touch prod", 1],
  },
  {
    path: "retracted_constraints",
    valid: ["old constraint"],
    invalid: "not-array",
    partial: ["old constraint", 1],
  },
  {
    path: "memory_patch",
    valid: { upsert: [{ id: "plan", text: "keep the parser first" }] },
    invalid: 42,
  },
  { path: "next_context", valid: "same_invocation", invalid: "continue" },
  {
    path: "worker_results",
    valid: [VALID_WORKER],
    invalid: "not-array",
    partial: [VALID_WORKER, 1],
  },
  { path: "gate_ids", valid: ["g-1"], invalid: "not-array", partial: ["g-1", 1] },
  { path: "blocker", valid: "missing credentials", invalid: 42 },
  { path: "no_change_reason", valid: "nothing to change", invalid: "" },
];

describe("field accounting — per-path invariant matrix", () => {
  it("has a case for every FIELD_ORDER path", () => {
    assert.equal(CASES.length, FIELD_ORDER.length);
    assert.deepEqual(CASES.map((entry) => entry.path), [...FIELD_ORDER]);
  });

  // Fields the submission contract refuses outright are not lossy-normalized:
  // an invalid value is a contract rejection, never a whole-field drop.
  const CONTRACT_PATHS = new Set([
    "outcome", "should_continue", "memory_patch", "next_context", "blocker",
    "objective_refinement",
  ]);
  for (const entry of CASES) {
    it(`${entry.path}: valid → retained`, () => {
      const valid = account(rawFor(entry.path, entry.valid));
      assert.ok(valid.normalized.submittedFields.includes(entry.path),
        "the path is attempted");
      assert.ok(valid.accounting.retained.includes(entry.path),
        "a valid value survives");
      assert.equal(valid.accounting.incomplete, false,
        "no unexplained attempted path");
    });

    it(`${entry.path}: invalid → ${
      CONTRACT_PATHS.has(entry.path) ? "contract rejection" : "whole-field drop"
    }`, () => {
      if (CONTRACT_PATHS.has(entry.path)) {
        assert.throws(() => account(rawFor(entry.path, entry.invalid)));
        return;
      }
      const invalid = account(rawFor(entry.path, entry.invalid));
      assert.ok(invalid.normalized.submittedFields.includes(entry.path),
        "the invalid value is still an attempt");
      assert.ok(!invalid.accounting.retained.includes(entry.path),
        "an invalid value is not retained");
      assert.equal(invalid.accounting.incomplete, false,
        "the normalizer explains the loss");
      assert.ok(invalid.normalized.diagnostics.some((diagnostic) =>
        diagnostic.path === entry.path && diagnostic.handling === "dropped"),
      "the loss is diagnosed at the exact field path");
    });

    if (entry.partial !== undefined) {
      it(`${entry.path}: partial loss stays retained`, () => {
        const partial = account(rawFor(entry.path, entry.partial));
        assert.ok(partial.normalized.submittedFields.includes(entry.path));
        assert.ok(partial.accounting.retained.includes(entry.path),
          "at least one entry survived");
        assert.equal(partial.accounting.incomplete, false,
          "a partial loss is not an accounting failure");
        assert.ok(partial.normalized.diagnostics.some((diagnostic) =>
          diagnostic.path === entry.path && diagnostic.handling === "dropped"),
        "the partial loss is still visible");
      });
    }
  }
});

describe("field accounting — empty and null semantics", () => {
  it("retains legitimate empty arrays and empty strings", () => {
    for (const raw of [
      { discovered_constraints: [] },
      { retracted_constraints: [] },
      { execution_report: { files_changed: [] } },
      { worker_results: [] },
    ]) {
      const { normalized, accounting } = account({ ...BASE_CONTINUE, ...raw });
      const path = Object.keys(raw)[0] === "execution_report"
        ? "execution_report.files_changed"
        : Object.keys(raw)[0] as FieldPath;
      assert.ok(normalized.submittedFields.includes(path));
      assert.ok(accounting.retained.includes(path), `${path} is an explicit empty value`);
      assert.equal(accounting.incomplete, false);
    }
  });

  it("retains an explicit empty claims array but not an absent key", () => {
    const emptyClaims = account({
      ...BASE_CONTINUE,
      execution_report: { claims: [] },
    });
    assert.ok(emptyClaims.normalized.submittedFields.includes("execution_report.claims"));
    assert.ok(emptyClaims.accounting.retained.includes("execution_report.claims"));

    const absent = account({ ...BASE_CONTINUE });
    assert.ok(!absent.normalized.submittedFields.includes("execution_report.claims"));
  });

  it("drops an empty blocker / no_change_reason", () => {
    for (const [path, raw] of [
      ["blocker", { blocker: "" }],
      ["no_change_reason", { no_change_reason: "" }],
    ] as const) {
      const { normalized, accounting } = account({ ...BASE_CONTINUE, ...raw });
      assert.ok(normalized.submittedFields.includes(path));
      assert.ok(!accounting.retained.includes(path));
      assert.equal(accounting.incomplete, false);
    }
  });
});

describe("field accounting — incomplete states", () => {
  it("marks a missing evaluation incomplete and retains nothing", () => {
    const accounting = deriveFieldAccounting({
      submittedFields: ["outcome", "output_summary", "should_continue"],
      normalizationDiagnostics: [],
      evaluation: null,
    });
    assert.deepEqual(accounting.retained, []);
    assert.equal(accounting.incomplete, true);
  });

  it("under truncated diagnostics only positive values are retained", () => {
    const evaluation = makeSelfEvaluation({
      outcome: "failed",
      output_summary: "",
      should_continue: true,
      discovered_constraints: [],
    });
    const diagnostics: SubmissionDiagnostic[] = [{
      path: "diagnostics",
      code: "diagnostics_truncated",
      handling: "truncated",
      detail: "loss list was truncated",
    }];
    const accounting = deriveFieldAccounting({
      submittedFields: [
        "outcome", "output_summary", "should_continue",
        "discovered_constraints",
      ],
      normalizationDiagnostics: diagnostics,
      evaluation,
    });
    assert.equal(accounting.incomplete, true);
    assert.ok(accounting.retained.includes("outcome"));
    assert.ok(accounting.retained.includes("should_continue"));
    assert.ok(!accounting.retained.includes("discovered_constraints"),
      "an empty value is uncertain when the loss list is truncated");
  });

  it("marks an unknown attempted path incomplete", () => {
    const accounting = deriveFieldAccounting({
      submittedFields: ["not_a_declared_field"],
      normalizationDiagnostics: [],
      evaluation: makeSelfEvaluation(BASE_CONTINUE),
    });
    assert.equal(accounting.incomplete, true);
  });
});
