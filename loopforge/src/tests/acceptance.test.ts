/** v4.1.1 / v4.1.4 — Operator criterion bindings are declaration metadata.
 *
 *  The Operator declares which commands a criterion is verified with, once at
 *  loop start. LoopForge validates the declaration and renders `verify_with`
 *  beside the criterion. It never evaluates the bindings per round, never
 *  labels criteria and never rejects on them.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  MAX_CRITERION_BINDINGS,
  validateCriterionBindings,
} from "../acceptance.js";
import type { LoopPolicy } from "../policy.js";
import { DEFAULT_POLICY } from "../policy.js";
import { testCommandProvider } from "./_helpers.js";

function policyWith(
  commands: ReturnType<typeof testCommandProvider>[],
): LoopPolicy {
  return {
    ...DEFAULT_POLICY,
    evidence: { ...DEFAULT_POLICY.evidence, commands },
  };
}

describe("v4.1.4 — validateCriterionBindings", () => {
  const policy = policyWith([
    { ...testCommandProvider(), name: "verify", required: false },
    { ...testCommandProvider(), name: "off", enabled: false },
  ]);

  it("normalizes the criterion to the Operator's declared text and dedupes commands", () => {
    const result = validateCriterionBindings(
      [{ criterion: "  Tests   Pass ", verifyWith: ["verify", "verify"] }],
      ["tests pass"],
      policy,
    );
    assert.deepEqual(result.issues, []);
    assert.deepEqual(result.bindings, [{
      criterion: "tests pass",
      verify_with: ["verify"],
    }]);
    assert.equal("warnings" in result, false,
      "a non-required bound command is not special-cased: strictness comes " +
      "only from the command's own required flag");
  });

  it("rejects an unknown criterion, a duplicate criterion and an unusable command", () => {
    const unknownCriterion = validateCriterionBindings(
      [{ criterion: "no such criterion", verifyWith: ["verify"] }],
      ["tests pass"],
      policy,
    );
    assert.ok(unknownCriterion.issues.some((issue) =>
      issue.reason === "unknown_criterion"));

    const duplicate = validateCriterionBindings(
      [
        { criterion: "tests pass", verifyWith: ["verify"] },
        { criterion: "Tests Pass", verifyWith: ["verify"] },
      ],
      ["tests pass"],
      policy,
    );
    assert.ok(duplicate.issues.some((issue) =>
      issue.reason === "duplicate_criterion"));

    for (const commandId of ["missing", "off"]) {
      const unusable = validateCriterionBindings(
        [{ criterion: "tests pass", verifyWith: [commandId] }],
        ["tests pass"],
        policy,
      );
      assert.ok(unusable.issues.some((issue) =>
        issue.reason === "unknown_command"), commandId);
    }
  });

  it("rejects an empty command list and more than the code cap", () => {
    const empty = validateCriterionBindings(
      [{ criterion: "tests pass", verifyWith: [] }],
      ["tests pass"],
      policy,
    );
    assert.ok(empty.issues.some((issue) => issue.reason === "invalid_value"));

    const criteria = Array.from(
      { length: MAX_CRITERION_BINDINGS + 1 },
      (_, index) => `criterion ${index}`,
    );
    const tooMany = validateCriterionBindings(
      criteria.map((criterion) => ({ criterion, verifyWith: ["verify"] })),
      criteria,
      policy,
    );
    assert.ok(tooMany.issues.some((issue) => issue.reason === "too_many"));
  });

  it("rejects unknown binding fields", () => {
    const result = validateCriterionBindings(
      [{ criterion: "tests pass", verifyWith: ["verify"], frozen: true }],
      ["tests pass"],
      policy,
    );
    assert.ok(result.issues.some((issue) => issue.reason === "unknown_field"));
  });
});
