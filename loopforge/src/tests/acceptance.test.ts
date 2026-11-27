/** v4.1.1 — Operator criterion bindings.
 *
 *  The Operator declares machine checks once at loop start; LoopForge freezes
 *  the command configuration and evaluates the bindings unconditionally on
 *  every round. These tests pin the fact/label rules: no gate ever reads them,
 *  and every uncertain boundary withholds `verified` instead of guessing.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  MAX_CRITERION_BINDINGS,
  boundCommandDrift,
  evaluateAcceptance,
  freezeBoundCommandHashes,
  validateCriterionBindings,
} from "../acceptance.js";
import type {
  CommandObservation,
  CriterionVerificationBinding,
  GitObservation,
} from "../protocol.js";
import type { ObservationDelta } from "../evidence-provider.js";
import type { LoopPolicy } from "../policy.js";
import { DEFAULT_POLICY, commandConfigHash } from "../policy.js";
import { deriveCriterionId } from "../token-utils.js";
import { testCommandProvider } from "./_helpers.js";

function policyWith(
  commands: ReturnType<typeof testCommandProvider>[],
): LoopPolicy {
  return {
    ...DEFAULT_POLICY,
    evidence: { ...DEFAULT_POLICY.evidence, commands },
  };
}

function gitObservation(phase: "before" | "after"): GitObservation {
  return {
    schemaVersion: 3,
    providerId: "git",
    kind: "git",
    phase,
    startedAt: 0,
    finishedAt: 1,
    status: "observed",
    files: [],
    data: {
      dirty: [],
      fingerprints: {},
      head: "aaa",
      coverage: "tracked_and_non_ignored_untracked",
    },
  };
}

function gitDelta(changedFiles: string[] | null): ObservationDelta {
  return {
    providerId: "git",
    kind: "git",
    before: gitObservation("before"),
    after: gitObservation("after"),
    changedFiles,
    progress: null,
  };
}

function commandObservation(
  commandId: string,
  status: CommandObservation["status"],
  overrides: Partial<CommandObservation["data"]> = {},
): CommandObservation {
  return {
    schemaVersion: 1,
    providerId: `command:${commandId}`,
    kind: "command",
    phase: "after",
    startedAt: 0,
    finishedAt: 1,
    status,
    files: [],
    data: {
      commandId,
      argv: ["node", "verify.js"],
      cwd: ".",
      configHash: "live-hash",
      required: false,
      exitCode: status === "passed" ? 0 : 2,
      signal: null,
      durationMs: 1,
      stdoutSha256: "0".repeat(64),
      stderrSha256: "0".repeat(64),
      stdoutExcerpt: "",
      stderrExcerpt: "",
      truncated: false,
      entrypointFiles: ["scripts/verify.js"],
      ...overrides,
    },
  };
}

function commandDelta(observation: CommandObservation): ObservationDelta {
  return {
    providerId: observation.providerId,
    kind: "command",
    before: null,
    after: observation,
    changedFiles: null,
    progress: null,
  };
}

const BINDINGS: CriterionVerificationBinding[] = [{
  criterion: "tests pass",
  verify_with: ["verify"],
}];

function evaluate(overrides: Partial<Parameters<typeof evaluateAcceptance>[0]> = {}) {
  const observation = commandObservation("verify", "passed");
  return evaluateAcceptance({
    bindings: BINDINGS,
    // What loop start freezes: the hash of the configuration that runs.
    boundCommandHashes: { verify: "live-hash" },
    afterEvidence: [observation],
    deltas: [commandDelta(observation)],
    ...overrides,
  });
}

describe("v4.1.1 — validateCriterionBindings", () => {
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
    assert.match(result.warnings[0] ?? "", /not required/,
      "a non-required command is a notice, never a rejection");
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

  it("freezes the normalized command hash at start", () => {
    const hashes = freezeBoundCommandHashes(BINDINGS, policy);
    assert.equal(hashes.verify, commandConfigHash(testCommandProvider()));
  });
});

describe("v4.1.1 — evaluateAcceptance", () => {
  it("verifies a passed observation without a Git boundary", () => {
    const result = evaluate();
    assert.deepEqual(result.criteria, [{
      id: deriveCriterionId("tests pass"),
      criterion: "tests pass",
      status: "verified",
      commands: ["verify"],
      reasons: [],
    }]);
    assert.equal(result.verifiedCount, 1);
  });

  it("is insufficient when the bound command produced no observation", () => {
    const result = evaluate({ afterEvidence: [], deltas: [] });
    assert.equal(result.criteria[0]?.status, "insufficient");
    assert.match(result.criteria[0]?.reasons[0] ?? "", /no after-phase observation/);
  });

  it("is contradicted by a failed observation and keeps the exit code", () => {
    const failed = commandObservation("verify", "failed", { exitCode: 7 });
    const result = evaluate({
      afterEvidence: [failed],
      deltas: [commandDelta(failed)],
    });
    assert.equal(result.criteria[0]?.status, "contradicted");
    assert.match(result.criteria[0]?.reasons[0] ?? "", /failed \(exit 7\)/);
    assert.equal(result.contradictedCount, 1);
  });

  it("is insufficient when the frozen hash no longer matches the observation", () => {
    const result = evaluate({ boundCommandHashes: { verify: "frozen-hash" } });
    assert.equal(result.criteria[0]?.status, "insufficient");
    assert.match(result.criteria[0]?.reasons[0] ?? "", /reconfigured after loop start/);
  });

  it("is insufficient when no hash was frozen for a bound command — never a skipped check", () => {
    for (const boundCommandHashes of [undefined, {}]) {
      const result = evaluate({ boundCommandHashes });
      assert.equal(result.criteria[0]?.status, "insufficient");
      assert.match(result.criteria[0]?.reasons[0] ?? "", /no configuration hash frozen/);
    }
  });

  it("is insufficient when the Git boundary is unobservable", () => {
    const observation = commandObservation("verify", "passed");
    const result = evaluate({
      afterEvidence: [observation],
      deltas: [gitDelta(null), commandDelta(observation)],
    });
    assert.equal(result.criteria[0]?.status, "insufficient");
    assert.match(result.criteria[0]?.reasons[0] ?? "", /Git boundary is unobservable/);
  });

  it("is contradicted when a bound entrypoint changed during the round", () => {
    const result = evaluate({ drifted: new Set(["scripts/verify.js"]) });
    assert.equal(result.criteria[0]?.status, "contradicted");
    assert.match(result.criteria[0]?.reasons[0] ?? "", /entrypoint changed/);
  });

  it("contradicted outranks insufficient across a criterion's commands", () => {
    const failed = commandObservation("verify-b", "failed");
    const result = evaluate({
      bindings: [{ criterion: "tests pass", verify_with: ["verify-a", "verify-b"] }],
      boundCommandHashes: { "verify-a": "live-hash", "verify-b": "live-hash" },
      afterEvidence: [failed],
      deltas: [commandDelta(failed)],
    });
    assert.equal(result.criteria[0]?.status, "contradicted");
  });

  it("evaluates unconditionally — no Agent claim is required", () => {
    const result = evaluate();
    assert.equal(result.criteria.length, 1,
      "the Operator binding alone decides what is evaluated");
  });
});

describe("v4.1.1 — boundCommandDrift", () => {
  const capability = {
    commands: [
      { commandId: "same", enabled: true, phase: "after" as const, required: false, configHash: "h1" },
      { commandId: "off", enabled: false, phase: "after" as const, required: false, configHash: "h2" },
      { commandId: "changed", enabled: true, phase: "both" as const, required: true, configHash: "h3-new" },
    ],
  };

  it("names each removed, disabled and reconfigured bound command once, in binding order", () => {
    // `enabled` is not part of the configuration hash, so a disabled command
    // must be its own kind or it would be invisible.
    const drift = boundCommandDrift(
      [
        { criterion: "a", verify_with: ["gone", "same", "off"] },
        { criterion: "b", verify_with: ["changed", "off"] },
      ],
      { gone: "h0", same: "h1", off: "h2", changed: "h3" },
      capability,
    );
    assert.deepEqual(drift, [
      { commandId: "gone", kind: "removed" },
      { commandId: "off", kind: "disabled" },
      { commandId: "changed", kind: "reconfigured" },
    ]);
  });

  it("is empty without bindings or when every bound command runs as frozen", () => {
    assert.deepEqual(boundCommandDrift(undefined, undefined, capability), []);
    assert.deepEqual(boundCommandDrift(
      [{ criterion: "a", verify_with: ["same"] }],
      { same: "h1" },
      capability,
    ), []);
  });
});
