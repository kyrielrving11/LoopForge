/** v3.9.4 — ID-level prompt coverage. */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { assemblePromptArtifact } from "../prompt-assembler.js";
import {
  assertPromptCoverage,
  derivePromptCoverage,
  publishedCoverage,
  ProjectionCoverageError,
} from "../prompt-coverage.js";
import {
  CANONICAL_STATE_SCHEMA_VERSION,
  renderCanonicalStateMarkdown,
  type CanonicalLoopState,
} from "../canonical-state.js";
import type { ConstraintMeta } from "../protocol.js";
import { makeConstraintMeta } from "../protocol.js";
import { deriveCriterionId } from "../token-utils.js";
import { DEFAULT_POLICY, deriveConfiguredCapability } from "../policy.js";
import { emptyLoopMemoryView } from "../loop-memory.js";
import { applyToolEnvelope } from "../mcp/server.js";

const AUTH = "auth works";
const API = "api works";
const AUTH_ID = deriveCriterionId(AUTH);
const API_ID = deriveCriterionId(API);

function meta(
  text: string,
  source: ConstraintMeta["source"],
  id: string,
): ConstraintMeta {
  return makeConstraintMeta({ id, text, source });
}


function state(overrides: Partial<CanonicalLoopState> = {}): CanonicalLoopState {
  const base: CanonicalLoopState = {
    schemaVersion: CANONICAL_STATE_SCHEMA_VERSION,
    loopId: "coverage-loop",
    round: 3,
    goalId: "goal",
    objective: "Ship auth",
    rejectionNotice: null,
    operatorTask: "Ship auth",
    currentTask: "Ship auth",
    successCriteria: [AUTH, API],
    hardConstraints: ["no runtime deps"],
    activeConstraints: [AUTH, API, "no runtime deps", "plan rule"],
    constraintMetadata: [
      meta(AUTH, "criteria", AUTH_ID),
      meta(API, "criteria", API_ID),
      meta("no runtime deps", "hard", "c-11111111"),
      meta("plan rule", "plan", "c-22222222"),
    ],
    warnings: [],
    lastWorkspaceChangeRound: null,
    verificationFlags: [],
    criterionStatuses: [
      { id: AUTH_ID, text: AUTH, verify_with: [], },
      { id: API_ID, text: API, verify_with: [], },
    ],
    stateFilePath: ".loopforge/state/coverage-state.md",
    loopMemory: emptyLoopMemoryView(),
    operatorAssistance: [],
    capability: deriveConfiguredCapability(DEFAULT_POLICY),
    ...overrides,
  };
  return base;
}

function artifact(level: "l0" | "l1" | "l2", value = state()) {
  // v4.1.1: the level belongs to its boundary; coverage must be identical at
  // every legal level.
  return assemblePromptArtifact({
    state: value,
    level,
    attempt: level === "l0" ? 2 : 1,
    contextMode: level === "l2"
      ? "fresh_invocation"
      : level === "l1" ? "same_invocation" : "same_round_retry",
    contextReason: level === "l2"
      ? "agent_requested"
      : level === "l1" ? "agent_continuation" : "enforcement_retry",
  });
}

describe("v3.9.4 — PromptCoverage", () => {
  it("covers each stable id once as inline or on demand across L0/L1/L2", () => {
    const artifacts = (["l0", "l1", "l2"] as const).map((level) => artifact(level));
    const expected = JSON.stringify(artifacts[0]!.coverage.active);
    for (const current of artifacts) {
      assert.equal(current.coverage.complete, true);
      assert.equal(JSON.stringify(current.coverage.active), expected,
        "the active normative set must not depend on the level");
    }
    for (const { coverage, renderedPrompt } of artifacts) {
      assert.deepEqual(coverage.rendered, ["c-11111111"]);
      assert.deepEqual(coverage.onDemand, [AUTH_ID, API_ID, "c-22222222"].sort());
      assert.match(renderedPrompt, /c-11111111/);
      for (const id of coverage.onDemand) assert.ok(!renderedPrompt.includes(id));
      assert.match(renderedPrompt, /view=current, select=task/);
    }
  });



  it("refuses overlapping, unaccounted and invented coverage on read", () => {
    const proof = artifact("l2").coverage;
    assert.ok(publishedCoverage(proof));
    assert.equal(publishedCoverage({ ...proof, onDemand: undefined }), false);
    for (const replacement of [proof.rendered[0], "invented"]) {
      assert.equal(publishedCoverage({ ...proof, onDemand: [replacement, ...proof.onDemand.slice(1)] }), false);
    }
  });

  it("reports omitted ids with a deterministic reason and fails closed", () => {
    const coverage = derivePromptCoverage({
      active: [
        { id: "cr-aaaaaaaa", kind: "criterion" },
        { id: "never-rendered", kind: "recovery" },
      ],
      rendered: ["cr-aaaaaaaa"],
    });
    assert.equal(coverage.complete, false);
    assert.deepEqual(coverage.omitted, [{ id: "never-rendered", reason: "defect" }]);
    assert.throws(
      () => assertPromptCoverage(coverage),
      (error: unknown) =>
        error instanceof ProjectionCoverageError &&
        error.code === "projection_incomplete" &&
        error.coverage.omitted.length === 1,
    );
  });

  it("routes criterion ids and bindings to the task independently of currentTask", () => {
    const rebuilt = state({
      currentTask: "Ship auth",
      criterionStatuses: [
        { id: AUTH_ID, text: AUTH, verify_with: ["verify"], },
        { id: API_ID, text: API, verify_with: [], },
      ],
    });
    for (const level of ["l2", "l1"] as const) {
      const result = artifact(level, rebuilt);
      assert.ok(result.coverage.onDemand.includes(AUTH_ID));
      assert.ok(!result.renderedPrompt.includes(AUTH_ID));
      assert.doesNotMatch(result.renderedPrompt, /verify_with: verify/);
      assert.match(result.renderedPrompt, /#task-declaration/);
    }
    // The pointer target is a real fixed heading in the derived reference.
    const md = renderCanonicalStateMarkdown(rebuilt);
    assert.ok(md.includes("## Task declaration"));
    assert.ok(md.includes("### Criteria"));
  });

  it("renders all active ids even when the protected set overflows the budget", () => {
    const many = Array.from({ length: 80 }, (_, index) => `constraint ${index}`);
    const value = state({
      hardConstraints: many,
      activeConstraints: [...many, AUTH, API, "no runtime deps", "plan rule"],
      constraintMetadata: [
        ...many.map((text, index) => meta(text, "hard", `c-${String(index).padStart(8, "0")}`)),
        meta(AUTH, "criteria", AUTH_ID),
        meta(API, "criteria", API_ID),
        meta("no runtime deps", "hard", "c-11111111"),
        meta("plan rule", "plan", "c-22222222"),
      ],
    });
    const current = assemblePromptArtifact({
      state: value,
      level: "l0",
      attempt: 2,
      contextMode: "same_round_retry",
      contextReason: "enforcement_retry",
      budgets: { l0: 1 },
    });
    assert.equal(current.protectedOverflow, true);
    assert.equal(current.coverage.complete, true);
    for (const text of many) {
      assert.ok(current.renderedPrompt.includes(text), `protected text ${text} renders`);
    }
  });


  it("is deterministic for the same state", () => {
    const left = artifact("l1");
    const right = artifact("l1");
    assert.equal(left.renderedPrompt, right.renderedPrompt);
    assert.equal(left.promptHash, right.promptHash);
    assert.equal(left.stateHash, right.stateHash);
    assert.deepEqual(left.coverage, right.coverage);
  });

  it("maps a projectionError to the stable non-retryable MCP envelope", () => {
    const envelope = applyToolEnvelope({
      projectionError: {
        code: "projection_incomplete",
        details: { coverage: { active: [], rendered: [], onDemand: [], omitted: [], complete: false } },
      },
      stopDetail: "prompt projection incomplete — missing cr-aaaaaaaa",
    }) as { ok: boolean; error: { code: string; retryable: boolean; details: unknown } };
    assert.equal(envelope.ok, false);
    assert.equal(envelope.error.code, "projection_incomplete");
    assert.equal(envelope.error.retryable, false);
    assert.ok(envelope.error.details);
  });


  it("keeps the same stable ids in the state file", () => {
    const value = state();
    const current = artifact("l1", value);
    const markdown = renderCanonicalStateMarkdown(value);
    for (const entry of current.coverage.active) {
      if (entry.kind === "finding") continue; // findings render check/detail, not the coverage key
      assert.ok(markdown.includes(entry.id),
        `state file must carry ${entry.kind} ${entry.id}`);
    }
  });

  it("includes a recovery marker and the restore facts when present", () => {
    const current = assemblePromptArtifact({
      state: state(),
      level: "l2",
      attempt: 1,
      contextMode: "fresh_invocation",
      contextReason: "recovery_redo",
      recoveryBrief: [
        "- **Trigger**: progress_stall",
        "- **Restored checkpoint**: `ck-0123456789abcdef01234567` (machine-verified by LoopForge)",
        "- **Redo round**: 3",
        "- **Files changed in failed rounds**:",
        "  - `src/a.ts`",
      ],
    });
    assert.equal(current.coverage.complete, true);
    assert.ok(current.coverage.active.some((entry) => entry.kind === "recovery"));
    assert.ok(current.renderedPrompt.includes("Recovery Brief"));
    assert.ok(current.renderedPrompt.includes("Restored checkpoint"));
    assert.ok(current.renderedPrompt.includes("src/a.ts"));
  });
});
