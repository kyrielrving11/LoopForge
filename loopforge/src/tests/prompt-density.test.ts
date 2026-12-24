/** v4.0.8 — prompt/guidance density and same-fact deduplication.
 *
 *  The baselines are the 4.0.7 measurements recorded in the release plan.
 *  They are test data only; no baseline file is read at runtime. Fixture
 *  ceilings include the restored stop rules, file scope and event cues;
 *  runtime prompt budgets are unchanged.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { assemblePromptArtifact } from "../prompt-assembler.js";
import {
  CANONICAL_STATE_SCHEMA_VERSION,
  type CanonicalLoopState,
} from "../canonical-state.js";
import { compileLoop } from "../loop-compiler.js";
import { makeLoopCompileRequest, makeLoopObjective } from "../protocol.js";
import type { CriterionStatus } from "../protocol.js";
import {
  emptyLoopMemoryView,
  formatLoopMemoryPrompt,
  loopMemoryView,
} from "../loop-memory.js";
import { deriveConfiguredCapability, DEFAULT_POLICY, resetPolicy } from "../policy.js";
import { deriveCriterionId } from "../token-utils.js";
import {
  committedFeedbackRound,
  fixtureEvidencePosture,
} from "./_helpers.js";
import { MACHINE_EVIDENCE_AUTHORITY } from "../evidence-posture-view.js";
import { renderInvocationLostCheck } from "../round-guidance.js";

const FIRST_ROUND_BASELINE = 7_225;
const SECOND_ROUND_BASELINE = 7_203;
const L0_RETRY_BASELINE = 5_317;

// v4.1.7 phase 0: the 4.1.6 NON-memory portion of the L1 and L0 fixtures
// below (prompt length minus the Loop Memory section), measured on the exact
// fixtures in this file: L1 1,351 − 265; L0 1,548 − 264. Phase 5 (WP4) uses
// these to assert the non-memory portion shrinks at least 15%.
const V416_L1_NON_MEMORY = 1_086;
const V416_L0_NON_MEMORY = 1_284;

function reduction(baseline: number, current: number): number {
  return 1 - current / baseline;
}

function occurrences(text: string, marker: string): number {
  return text.split(marker).length - 1;
}

/** v4.1.7: the prompt portion that is NOT the Loop Memory section. */
function nonMemoryChars(prompt: string, loopId: string): number {
  const section =
    `### Loop Memory — yours · loop \`${loopId}\` · current branch\n` +
    formatLoopMemoryPrompt(emptyLoopMemoryView()) + "\n\n";
  assert.ok(prompt.includes(section), "the Loop Memory section is present");
  return prompt.length - section.length;
}

function testMemory() {
  return loopMemoryView([{
    id: "plan",
    text: "UNIQUE_WORKING_MEMORY_MARKER",
    round: 1,
  }]);
}

function testCriteria(): CriterionStatus[] {
  return [{
    id: deriveCriterionId("all tests pass"),
    text: "all tests pass",
    verify_with: ["verify"],
        agent_claim: null,
  }];
}

function minimalState(overrides: Partial<CanonicalLoopState> = {}): CanonicalLoopState {
  return {
    schemaVersion: CANONICAL_STATE_SCHEMA_VERSION,
    loopId: "density-loop",
    round: 2,
    maxRounds: 20,
    goalId: "goal-density",
    objective: "Density objective",
    operatorTask: "Density task",
    currentTask: "Density task",
    rejectionNotice: null,
    successCriteria: ["all tests pass"],
    hardConstraints: ["no runtime deps"],
    activeConstraints: ["no runtime deps", "all tests pass"],
    retiredConstraints: [],
    constraintMetadata: [],
    warnings: [],
    verificationFlags: [],
    criterionStatuses: testCriteria(),
    lastWorkspaceChangeRound: null,
    stateFilePath: ".loopforge/state/density-loop-state.md",
    loopMemory: emptyLoopMemoryView(),
    operatorAssistance: [],
    capability: deriveConfiguredCapability(DEFAULT_POLICY),
    ...overrides,
  };
}

function assemble(
  state: CanonicalLoopState,
  options: {
    level?: "l0" | "l1" | "l2";
    contextMode?: "fresh_invocation" | "same_invocation" | "same_round_retry";
    contextReason?: "first_round" | "agent_requested" | "agent_continuation" |
      "recovery_redo" | "enforcement_retry" | "rejection_escalation" |
      "invocation_recovery";
    attempt?: number;
  } = {},
) {
  const level = options.level ?? "l2";
  const contextMode = options.contextMode ??
    (level === "l2" ? "fresh_invocation"
      : level === "l1" ? "same_invocation" : "same_round_retry");
  const contextReason = options.contextReason ??
    (contextMode === "same_invocation"
      ? "agent_continuation"
      : contextMode === "same_round_retry"
        ? "enforcement_retry"
        : state.round === 1 ? "first_round" : "agent_requested");
  const attempt = options.attempt ?? (level === "l0" ? 2 : 1);
  const ctx = {
    round: state.round,
    maxRounds: state.maxRounds,
    commands: ["verify"],
    criteria: state.criterionStatuses,
  };
  return assemblePromptArtifact({
    state,
    level,
    attempt,
    contextMode,
    contextReason,
    submission: ctx,
  });
}

describe("v4.1.1 — prompt density budgets", () => {
  // Measured on the reference fixtures below (empty Loop Memory): L2 3,200;
  // L1 1,351; L0 1,548. A continuing invocation (L1/L0) carries no
  // completion steps, round-boundary rules or state-file explanation — the
  // conversation already holds them from its fresh prompt. The ceilings leave
  // headroom for a small memory while failing any regression to that prose.
  it("keeps first-round decision cues under 3,200 chars and 50% smaller", () => {
    resetPolicy();
    const response = compileLoop(makeLoopCompileRequest({
      loop_id: "density-first",
      round: 1,
      task: "Ship the parser",
      loop_objective: makeLoopObjective({
        loop_id: "density-first",
        objective: "Ship the parser",
        success_criteria: ["all tests pass"],
        hard_constraints: ["no runtime deps"],
      }),
    }), null);
    assert.equal(response.prompt_artifact?.level, "l2");
    assert.equal(response.prompt_artifact?.contextReason, "first_round");
    assert.ok(response.prompt.length <= 3_200,
      `first-round prompt was ${response.prompt.length} chars`);
    assert.ok(reduction(FIRST_ROUND_BASELINE, response.prompt.length) >= 0.50,
      `first-round reduction was ${reduction(FIRST_ROUND_BASELINE, response.prompt.length)}`);
  });

  it("keeps second-round decision cues under 1,500 chars and 75% smaller", () => {
    resetPolicy();
    const loopId = "density-second";
    const response = compileLoop(makeLoopCompileRequest({
      loop_id: loopId,
      round: 2,
      task: "Ship the parser",
    }), {
      results: [committedFeedbackRound(1, { loopId, outcome: "partial" })],
    });
    assert.equal(response.prompt_artifact?.level, "l1");
    assert.equal(response.prompt_artifact?.contextMode, "same_invocation");
    assert.ok(response.prompt.length <= 1_100,
      `second-round prompt was ${response.prompt.length} chars`);
    assert.ok(reduction(SECOND_ROUND_BASELINE, response.prompt.length) >= 0.75,
      `second-round reduction was ${reduction(SECOND_ROUND_BASELINE, response.prompt.length)}`);
    const l1NonMemory = nonMemoryChars(response.prompt, loopId);
    assert.ok(l1NonMemory <= V416_L1_NON_MEMORY * 0.85,
      `L1 non-memory portion ${l1NonMemory} vs 4.1.6 ${V416_L1_NON_MEMORY} ` +
      "(target >= 15% reduction)");
  });

  it("keeps the minimal L0 retry prompt under 1,600 chars", () => {
    resetPolicy();
    const loopId = "density-retry";
    const response = compileLoop(makeLoopCompileRequest({
      loop_id: loopId,
      round: 2,
      task: "Ship the parser",
      attempt: 2,
      invocation_start_round: 2,
      rejection_notice: "fix the finding",
    }), {
      results: [committedFeedbackRound(1, { loopId, outcome: "partial" })],
    });
    assert.equal(response.prompt_artifact?.contextMode, "same_round_retry");
    assert.ok(response.prompt.length <= 1_300,
      `L0 retry prompt was ${response.prompt.length} chars`);
    assert.ok(reduction(L0_RETRY_BASELINE, response.prompt.length) >= 0.70,
      `L0 retry reduction was ${reduction(L0_RETRY_BASELINE, response.prompt.length)}`);
    const l0NonMemory = nonMemoryChars(response.prompt, loopId);
    assert.ok(l0NonMemory <= V416_L0_NON_MEMORY * 0.85,
      `L0 non-memory portion ${l0NonMemory} vs 4.1.6 ${V416_L0_NON_MEMORY} ` +
      "(target >= 15% reduction)");
  });

  it("is deterministic for identical inputs", () => {
    resetPolicy();
    const request = makeLoopCompileRequest({
      loop_id: "density-deterministic",
      round: 1,
      task: "Ship the parser",
      loop_objective: makeLoopObjective({
        loop_id: "density-deterministic",
        objective: "Ship the parser",
        success_criteria: ["all tests pass"],
      }),
    });
    const first = compileLoop(request, null);
    const second = compileLoop(request, null);
    assert.equal(first.prompt, second.prompt);
    assert.equal(first.prompt_artifact?.promptHash, second.prompt_artifact?.promptHash);
    assert.deepEqual(first.prompt_artifact?.sections, second.prompt_artifact?.sections);
  });
});

describe("v4.0.8 — same-fact deduplication and fact preservation", () => {
  it("merges an identical objective and current task exactly once", () => {
    const marker = "UNIQUE_OBJECTIVE_MARKER";
    const state = minimalState({ objective: marker, currentTask: marker });
    const artifact = assemble(state);
    assert.equal(occurrences(artifact.renderedPrompt, marker), 1);
    assert.ok(artifact.renderedPrompt.includes("Objective / Current Task"));
    assert.ok(artifact.sections.includes("objective"));
    assert.ok(!artifact.sections.includes("current_task"));
  });

  it("keeps different objective and current task separate", () => {
    const state = minimalState({
      objective: "OVERALL_OBJECTIVE",
      currentTask: "CURRENT_SLICE",
    });
    const artifact = assemble(state);
    assert.ok(artifact.renderedPrompt.includes("### Objective\nOVERALL_OBJECTIVE"));
    assert.ok(artifact.renderedPrompt.includes("### Current Task\nCURRENT_SLICE"));
  });

  it("names every active fact exactly where it belongs", () => {
    const state = minimalState({
      round: 2,
      loopMemory: testMemory(),
      recoveryBrief: ["**Restored checkpoint**: ck-123456789012345678901234"],
    });
    const artifact = assemble(state);
    const prompt = artifact.renderedPrompt;
    const currentFacts = prompt.slice(0, prompt.indexOf("### LoopForge Evaluation"));

    // A bound criterion names its command exactly once in the current facts.
    assert.equal(occurrences(currentFacts, "verify_with: verify"), 1,
      "bound criterion appears once in the current-fact region");
    assert.ok(prompt.includes("Recovery Brief"));
    assert.ok(!prompt.includes("UNIQUE_WORKING_MEMORY_MARKER"));
    assert.ok(prompt.includes("1 shelved"));
    assert.ok(prompt.includes(deriveCriterionId("all tests pass")));
    assert.ok(prompt.includes("clean context — agent chose fresh"));
    assert.ok(prompt.includes("`submissionHandle`"));
    for (const path of [
      "objective_refinement",
      "discovered_constraints",
      "worker_results",
    ]) {
      assert.ok(prompt.includes(path), `optional field ${path} stays discoverable`);
    }
  });

  it("renders the invocation-lost rule once, not in both header and footer", () => {
    const state = minimalState();
    const artifact = assemble(state, {
      level: "l0",
      attempt: 2,
      contextMode: "same_round_retry",
      contextReason: "enforcement_retry",
    });
    assert.equal(
      occurrences(
        artifact.renderedPrompt,
        renderInvocationLostCheck(artifact.invocationStartRound),
      ),
      1,
      "the loss check appears once, in the header",
    );
  });

  it("renders one action per check and preserves every finding detail", () => {
    const state = minimalState({
      verificationFlags: [
        {
          severity: "error",
          field: "outcome",
          check: "required_command_failed",
          detail: "FIRST_FINDING_DETAIL",
          ref: "verify",
        },
        {
          severity: "error",
          field: "outcome",
          check: "required_command_failed",
          detail: "SECOND_FINDING_DETAIL",
          ref: "lint",
        },
      ],
    });
    const artifact = assemble(state, { level: "l0" });
    assert.ok(artifact.renderedPrompt.includes("FIRST_FINDING_DETAIL"));
    assert.ok(artifact.renderedPrompt.includes("SECOND_FINDING_DETAIL"));
    assert.equal(occurrences(artifact.renderedPrompt, "→ Fix:"), 1);
  });

  it("renders the Machine Evidence authority once for both postures", () => {
    const state = minimalState({
      round: 3,
      context: {
        round: 3,
        attempt: 2,
        mode: "fresh_invocation",
        reason: "rejection_escalation",
        invocationStartRound: 3,
      },
      previousEvidencePosture: fixtureEvidencePosture(2),
      retryEvidencePosture: fixtureEvidencePosture(3),
    });
    const artifact = assemble(state, {
      level: "l2",
      attempt: 2,
      contextMode: "fresh_invocation",
      contextReason: "rejection_escalation",
    });
    assert.equal(occurrences(artifact.renderedPrompt, MACHINE_EVIDENCE_AUTHORITY), 1);
  });

  it("does not repeat criteria excerpts in the evaluation block", () => {
    const artifact = assemble(minimalState());
    assert.equal(occurrences(artifact.renderedPrompt, "Real criteria"), 0);
    assert.equal(occurrences(
      artifact.renderedPrompt,
      ".loopforge/state/density-loop-state.md",
    ), 1);
  });

  for (const level of ["l0", "l1", "l2"] as const) {
    it(`${level} carries the minimal submission contract without per-field prose`, () => {
      const prompt = assemble(minimalState({ stateFilePath: "" }), { level }).renderedPrompt;
      // Every level names the required fields and the optional field names;
      // L2 spells the minimal continuing/stopping shapes out once, L1/L0 keep
      // it to one line.
      if (level === "l2") {
        assert.match(prompt,
          /Continuing: \{"outcome":"partial","should_continue":true,"next_context":"same_invocation","memory_patch":\{\}\}/);
        assert.match(prompt,
          /Stopping: \{"outcome":"success","should_continue":false,"memory_patch":\{\}\}/);
        assert.match(prompt, /`loopforge_next` tool schema/);
        assert.match(prompt, /[Oo]ptional: .*claims/);
        assert.match(prompt, /[Oo]ptional: .*discovered_constraints/);
        assert.match(prompt, /[Oo]ptional: .*worker_results/);
        assert.doesNotMatch(prompt, /[Oo]ptional: .*memory_patch/,
          "a required field is not listed as optional");
      } else {
        // v4.1.7: a continuing invocation keeps only the call shape and the
        // required fields; the optional names live at L2 and in tools/list.
        assert.match(prompt,
          /required outcome, should_continue, memory_patch, next_context when continuing/);
        assert.match(prompt, /→ tools\/list/);
        assert.match(prompt, /`\{\}` = no memory change/);
        assert.doesNotMatch(prompt, /[Oo]ptional: /);
        assert.doesNotMatch(prompt, /Loop Memory carries into every later round/);
      }
      assert.doesNotMatch(prompt, /success\/blocked require should_continue=false/,
        "field semantics live in tools/list, not every prompt");
    });
  }
});
