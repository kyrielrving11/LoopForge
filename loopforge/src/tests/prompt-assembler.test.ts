/** Tests for prompt-assembler — single-pass prompt rendering. */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  assemblePromptArtifact,
  DEFAULT_PROMPT_BUDGETS,
  roundGateActionFor,
  truncatedSectionsOf,
} from "../prompt-assembler.js";
import { LOST_HANDLE_ROUTING } from "../recovery-guidance.js";
import { PROMPT_ARTIFACT_SCHEMA_VERSION } from "../protocol.js";
import type { PromptAssemblyInput } from "../prompt-assembler.js";
import {
  CANONICAL_STATE_SCHEMA_VERSION,
  CURRENT_USER_INSTRUCTION_AUTHORITY,
  type CanonicalLoopState,
} from "../canonical-state.js";
import type { ConstraintMeta, LoopMemoryView } from "../protocol.js";
import { emptyLoopMemoryView, loopMemoryView } from "../loop-memory.js";
import { fixtureEvidencePosture } from "./_helpers.js";
import { deriveItemId } from "../token-utils.js";
import { deriveConfiguredCapability, getPolicy, resetPolicy, setPolicyForTest, DEFAULT_POLICY } from "../policy.js";
import { GUIDANCE_ID } from "../submission-guidance.js";
import { SERVER_INSTRUCTIONS } from "../mcp/server.js";
// The round gate's stable check list: the coverage test below iterates it so
// a new check can never silently lack an action entry.
import { ROUND_GATE_CHECKS } from "../round-gate.js";
import {
  HOST_INVOCATION_CONTRACT,
  ROUND_BOUNDARY_PRINCIPLE,
  ROUND_BOUNDARY_SUBMISSION,
  renderInvocationLostCheck,
  renderRoundGuidance,
} from "../round-guidance.js";

// ═══════════════════════════════════════════════════════════════════════════
// Helpers
// ═══════════════════════════════════════════════════════════════════════════

function memory(
  entries: ReadonlyArray<{ id: string; text: string; round?: number }> = [{
    id: "plan",
    text: "implemented the parser and ran the suite",
  }],
): LoopMemoryView {
  return loopMemoryView(entries.map((entry) => ({
    ...entry,
    round: entry.round ?? 1,
  })));
}

function minimalState(overrides: Partial<CanonicalLoopState> = {}): CanonicalLoopState {
  return {
    schemaVersion: CANONICAL_STATE_SCHEMA_VERSION,
    loopId: "test-loop",
    round: 1,
    maxRounds: 20,
    goalId: "goal-1",
    objective: "Test the assembler",
    rejectionNotice: null,
    operatorTask: "Write tests for the assembler",
    currentTask: "Write tests for the assembler",
    successCriteria: ["all tests pass"],
    hardConstraints: ["no runtime deps"],
    activeConstraints: ["no runtime deps", "all tests pass"],
    retiredConstraints: [],
    constraintMetadata: [],
    warnings: [],
    verificationFlags: [],
    criterionStatuses: [],
    lastWorkspaceChangeRound: null,
    stateFilePath: ".loopforge/state/test.md",
    loopMemory: emptyLoopMemoryView(),
    operatorAssistance: [],
    capability: deriveConfiguredCapability(DEFAULT_POLICY),
    ...overrides,
  };
}

function input(overrides: Partial<PromptAssemblyInput> = {}): PromptAssemblyInput {
  // v4.1.1: the level and the boundary are one legal tuple. Tests that ask
  // for a level get the boundary that owns it.
  const { state: stateOverride, ...rest } = overrides;
  const requested = stateOverride ?? minimalState();
  const level = overrides.level ?? "l2";
  const attempt = overrides.attempt ?? (level === "l0" ? 2 : 1);
  const contextMode = overrides.contextMode ??
    (level === "l2" ? "fresh_invocation"
      : level === "l1" ? "same_invocation" : "same_round_retry");
  const contextReason = overrides.contextReason ??
    (contextMode === "same_invocation"
      ? "agent_continuation"
      : contextMode === "same_round_retry"
        ? "enforcement_retry"
        : requested.round === 1 && attempt === 1
          ? "first_round"
          : attempt > 1 ? "rejection_escalation" : "agent_requested");
  const state = contextMode === "same_invocation" && requested.round <= 1
    ? { ...requested, round: 2 }
    : requested;
  return {
    state,
    level,
    attempt,
    contextMode,
    contextReason,
    submission: { round: state.round, commands: [] },
    ...rest,
  };
}

// ═══════════════════════════════════════════════════════════════════════════
// L0 assembly
// ═══════════════════════════════════════════════════════════════════════════

describe("assemblePromptArtifact — L0", () => {
  it("includes mandatory objective and task sections", () => {
    const artifact = assemblePromptArtifact(input({ level: "l0" }));
    assert.ok(artifact.renderedPrompt.includes("Objective"));
    assert.ok(artifact.renderedPrompt.includes("Current Task"));
    assert.equal(artifact.level, "l0");
  });

  it("states the rejected attempt once: notice, findings, memory line", () => {
    const state = minimalState({
      rejectionNotice: "fix progress regression",
      verificationFlags: [{
        severity: "error",
        field: "outcome",
        check: "required_command_failed",
        detail: "UNIQUE_FINDING_DETAIL",
      }],
    });
    const artifact = assemblePromptArtifact(input({ level: "l0", state }));
    const prompt = artifact.renderedPrompt;
    assert.ok(artifact.sections.includes("rejected_attempt"));
    assert.ok(!artifact.sections.includes("verification"),
      "the findings render inside the rejected-attempt section, not twice");
    const sectionText = prompt.slice(prompt.indexOf("### Rejected attempt"));
    assert.ok(sectionText.indexOf("fix progress regression") <
      sectionText.indexOf("UNIQUE_FINDING_DETAIL"), "decision first, then findings");
    assert.equal(prompt.split("UNIQUE_FINDING_DETAIL").length - 1, 1);
    assert.equal(prompt.split("→ Fix:").length - 1, 1, "one action per check");
    assert.ok(prompt.includes("did not take effect"));
    assert.ok(!prompt.includes("## ⛔"), "no nested top-level rejection heading");
  });

  it("an in-context retry states that another rejection continues in clean context", () => {
    // The Agent neither chooses nor can prepare for the escalation after the
    // fact, so the last in-context attempt names it beside the dream fact.
    const state = minimalState({ rejectionNotice: "fix the finding" });
    const inContext = assemblePromptArtifact(input({ level: "l0", state }))
      .renderedPrompt;
    assert.match(inContext,
      /dreams recorded for this round remain\. Another rejection continues this round in clean context\./);
    assert.equal(
      inContext.split("Another rejection continues this round").length - 1, 1,
      "stated once");

    // A clean-context retry is already past that boundary: it is not news.
    const escalated = assemblePromptArtifact(input({
      level: "l2", attempt: 3, state,
    }));
    assert.equal(escalated.contextReason, "rejection_escalation");
    assert.ok(escalated.renderedPrompt.includes("did not take effect"));
    assert.ok(!escalated.renderedPrompt.includes("Another rejection continues"));
  });

  it("states a rejected attempt's findings as facts without a verdict line", () => {
    const state = minimalState({
      rejectionNotice: "the round gate rejected round 1",
      verificationFlags: [{
        severity: "error",
        field: "outcome",
        check: "required_command_failed",
        detail: "Agent claims success but required command \"test\" failed (exit 1)",
      }],
    });
    const prompt = assemblePromptArtifact(input({ level: "l0", state }))
      .renderedPrompt;
    assert.ok(prompt.includes("required command \"test\" failed (exit 1)"),
      "the finding renders as the machine fact");
    assert.doesNotMatch(prompt, /Gate Verdict/i);
    assert.doesNotMatch(prompt, /CONTRADICTED/);
  });

  it("keeps L0 prompts within the L0 budget", () => {
    const artifact = assemblePromptArtifact(input({ level: "l0" }));
    assert.ok(artifact.renderedPrompt.length <= DEFAULT_PROMPT_BUDGETS.l0);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// L1 assembly
// ═══════════════════════════════════════════════════════════════════════════

describe("assemblePromptArtifact — L1", () => {
  it("uses a high safety ceiling so fresh prompts do not drop ordinary context", () => {
    assert.equal(DEFAULT_PROMPT_BUDGETS.l1, 50000);
    assert.equal(DEFAULT_PROMPT_BUDGETS.l2, 100000);
    const warning = "w".repeat(22000);
    const artifact = assemblePromptArtifact(input({
      level: "l1",
      state: minimalState({ warnings: [warning] }),
    }));
    assert.ok(artifact.renderedPrompt.includes(warning));
    assert.equal(artifact.droppedSections.length, 0);
    assert.equal(artifact.protectedOverflow, false);
  });

  it("includes mandatory sections", () => {
    const artifact = assemblePromptArtifact(input({ level: "l1" }));
    assert.ok(artifact.renderedPrompt.includes("Objective"));
    assert.ok(artifact.renderedPrompt.includes("Current Task"));
    assert.equal(artifact.level, "l1");
  });

  it("keeps L1 prompts within the L1 budget", () => {
    const artifact = assemblePromptArtifact(input({ level: "l1" }));
    assert.ok(artifact.renderedPrompt.length <= DEFAULT_PROMPT_BUDGETS.l1);
  });

});

// ═══════════════════════════════════════════════════════════════════════════
// L2 assembly
// ═══════════════════════════════════════════════════════════════════════════

describe("assemblePromptArtifact — L2", () => {

  it("keeps L2 prompts within the L2 budget", () => {
    const artifact = assemblePromptArtifact(input({ level: "l2" }));
    assert.ok(artifact.renderedPrompt.length <= DEFAULT_PROMPT_BUDGETS.l2);
  });

  it("v3.9.5: L2 always renders structured sections, never the state blob", () => {
    const state = minimalState({
      retiredConstraints: ["old-rule"],
    });
    const artifact = assemblePromptArtifact(input({ level: "l2", state }));
    assert.ok(!artifact.renderedPrompt.includes("Phase Anchors"),
      "v3.9.6 removes LoopForge-authored phase narrative");
    assert.ok(!artifact.renderedPrompt.includes("Active Sub-Goals"));
    assert.ok(!artifact.renderedPrompt.includes("Progress Dashboard"));
    assert.ok(!artifact.renderedPrompt.includes("Retired Constraints"));
    assert.ok(!artifact.renderedPrompt.includes("Agent Trust"));
    assert.ok(!artifact.renderedPrompt.includes("Full Rehydrated State"));
  });

  it("names the state file once with its derived-view and stale-hash rule", () => {
    const artifact = assemblePromptArtifact(input({
      level: "l2",
    }));
    const path = ".loopforge/state/test.md";
    assert.equal(artifact.renderedPrompt.split(path).length - 1, 1,
      "the state-file path appears exactly once");
    assert.ok(artifact.renderedPrompt.includes("not an independent ledger"));
    assert.ok(artifact.renderedPrompt.includes("treat it as stale"));
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// v3.9.5 — memory boundary
// ═══════════════════════════════════════════════════════════════════════════

describe("assemblePromptArtifact — memory boundary", () => {
  it("renders the fresh-context principles only at L2", () => {
    const l2 = assemblePromptArtifact(input({ level: "l2" })).renderedPrompt;
    assert.ok(l2.includes("## New conversation"));
    assert.ok(l2.includes("not a workspace reset"));
    assert.ok(l2.includes("Loop Memory is your own declaration"));
    for (const level of ["l0", "l1"] as const) {
      const prompt = assemblePromptArtifact(input({ level })).renderedPrompt;
      assert.ok(!prompt.includes("## New conversation"),
        `${level} continues a conversation and carries no fresh-context prose`);
      assert.ok(!prompt.includes("LoopForge authority boundary"));
    }
  });

  it("does not confuse the working Objective with Operator Acceptance", () => {
    assert.match(CURRENT_USER_INSTRUCTION_AUTHORITY, /working Objective/);
    assert.match(CURRENT_USER_INSTRUCTION_AUTHORITY, /objective_refinement/);
    assert.match(CURRENT_USER_INSTRUCTION_AUTHORITY, /Operator Acceptance/);
    assert.ok(!CURRENT_USER_INSTRUCTION_AUTHORITY.includes("changed objective"),
      "the authority note must not forbid objective_refinement");
  });

  it("does not call the state file the source of truth", () => {
    const artifact = assemblePromptArtifact(input({
      level: "l2",
    }));
    assert.ok(artifact.renderedPrompt.includes("derived, not an independent ledger"));
    assert.ok(!artifact.renderedPrompt.includes("the state file is the source of truth"));
  });

  it("renders the Loop Memory section in full in every prompt level", () => {
    for (const level of ["l0", "l1", "l2"] as const) {
      const artifact = assemblePromptArtifact(input({
        level,
        state: minimalState({
          loopMemory: memory([
            { id: "plan", text: "Corrected assumption: old belief" },
            { id: "danger", text: "never touch the migration path" },
          ]),
        }),
      }));
      assert.ok(artifact.renderedPrompt.includes(
        "Loop Memory — yours · loop `test-loop` · current branch"),
        `${level} renders the Loop Memory title`);
      assert.ok(artifact.renderedPrompt.includes("2 entries · "),
        `${level} states the entry count`);
      assert.ok(artifact.renderedPrompt.includes("- [plan] (r1) Corrected assumption: old belief"),
        `${level} renders every entry in full`);
      assert.ok(artifact.renderedPrompt.includes("- [danger] (r1) never touch the migration path"));
      assert.ok(artifact.sections.includes("loop_memory"),
        `${level} records the section`);
    }
  });

  it("renders an explicit empty Loop Memory rather than omitting it", () => {
    const artifact = assemblePromptArtifact(input({ level: "l1" }));
    assert.ok(artifact.renderedPrompt.includes("0 entries · 0/12000 chars"));
    assert.ok(artifact.sections.includes("loop_memory"));
  });

  it("labels Loop Memory and carries no recurring findings", () => {
    const artifact = assemblePromptArtifact(input({
      level: "l2",
      state: minimalState({ loopMemory: memory() }),
    }));
    assert.ok(!artifact.renderedPrompt.includes("Recurring Findings"));
    assert.ok(artifact.renderedPrompt.includes("Loop Memory — yours"));
  });

  it("renders the last observed workspace-change round in the L2 evidence block", () => {
    const artifact = assemblePromptArtifact(input({
      level: "l2",
      state: minimalState({
        lastWorkspaceChangeRound: 7,
        previousEvidencePosture: fixtureEvidencePosture(8),
      }),
    }));
    assert.match(artifact.renderedPrompt, /last observed workspace change: R7/);
  });

  it("records no removed narrative sections", () => {
    const artifact = assemblePromptArtifact(input({
      level: "l2",
      state: minimalState({
        loopMemory: memory(),
        retiredConstraints: ["old rule"],
      }),
    }));
    for (const id of [
      "changes", "rolling_outcomes", "discoveries", "failed_patterns",
      "retired_constraints", "full_state", "corrections",
    ]) {
      assert.ok(!artifact.sections.includes(id), `${id} must not render`);
    }
  });

});

// ═══════════════════════════════════════════════════════════════════════════
// Artifact metadata
// ═══════════════════════════════════════════════════════════════════════════

describe("assemblePromptArtifact — metadata", () => {
  it("stamps the artifact schema version and the budget accounting", () => {
    const artifact = assemblePromptArtifact(input());
    assert.equal(artifact.schemaVersion, PROMPT_ARTIFACT_SCHEMA_VERSION);
    // v3.8.1: the artifact records what THIS prompt did.
    assert.equal(artifact.round, 1);
    assert.ok(Array.isArray(artifact.sections));
    assert.ok(Array.isArray(artifact.droppedSections));
    assert.equal(typeof artifact.protectedOverflow, "boolean");
    assert.equal(typeof artifact.budget, "number");
    // `renderedChars` measures the BUDGETED section area; `renderedPrompt`
    // also carries the fixed header, the self-evaluation block and the footer.
    assert.ok(artifact.renderedChars > 0);
    assert.ok(artifact.renderedChars <= artifact.renderedPrompt.length);
    assert.ok(artifact.budget > 0);
    assert.ok(artifact.sections.includes("objective"));
  });

  it("generates a prompt hash", () => {
    const artifact = assemblePromptArtifact(input());
    assert.ok(artifact.promptHash.length > 0);
    assert.equal(typeof artifact.promptHash, "string");
  });

  it("generates a state hash", () => {
    const artifact = assemblePromptArtifact(input());
    assert.ok(artifact.stateHash.length > 0);
  });

  it("produces deterministic hashes for identical input", () => {
    const a = assemblePromptArtifact(input());
    const b = assemblePromptArtifact(input());
    assert.equal(a.promptHash, b.promptHash);
    assert.equal(a.stateHash, b.stateHash);
  });

  it("drops optional sections under a tight budget", () => {
    const state = minimalState({ warnings: ["a compile warning"] });
    const tight = assemblePromptArtifact(input({ level: "l1", budgets: { l1: 10 }, state }));
    const ample = assemblePromptArtifact(input({ level: "l1", state }));
    assert.ok(ample.renderedPrompt.includes("Compile Warnings (machine facts)"));
    assert.ok(!tight.renderedPrompt.includes("Compile Warnings (machine facts)"));
    assert.ok(tight.renderedPrompt.includes("Current Task"));
  });

  it("carries one guidance id in the header and the artifact", () => {
    const artifact = assemblePromptArtifact(input({ level: "l2" }));
    assert.ok(artifact.renderedPrompt.includes(`Guidance: ${GUIDANCE_ID}`));
    assert.equal(artifact.guidanceId, GUIDANCE_ID);
    assert.ok(SERVER_INSTRUCTIONS.includes(GUIDANCE_ID),
      "tools/list instructions publish the same field-meaning id");
  });

  it("includes the minimal how-to-complete footer", () => {
    const artifact = assemblePromptArtifact(input());
    assert.ok(artifact.renderedPrompt.includes("How to Complete This Round"));
    assert.ok(artifact.renderedPrompt.includes("current `submissionHandle`"));
    assert.ok(artifact.renderedPrompt.includes(LOST_HANDLE_ROUTING),
      "the footer carries the shared lost-handle routing rule");
    assert.match(LOST_HANDLE_ROUTING, /loopId from Loop Memory's heading/);
    assert.ok(artifact.renderedPrompt.includes("Loop Memory — yours · loop `" + input().state.loopId + "`"));
    assert.ok(!artifact.renderedPrompt.includes("progress_estimate`"));
    assert.ok(!artifact.renderedPrompt.includes("Evaluation Rules"));
  });

  it("mandatory sections are always included even under budget", () => {
    const artifact = assemblePromptArtifact(input({
      level: "l0",
      budgets: { l0: 50 },
    }));
    // objective and current_task should still be included
    assert.ok(artifact.renderedPrompt.includes("Objective"));
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// v3.2 — verification flag actions
// ═══════════════════════════════════════════════════════════════════════════

describe("v3.2 — verification flag actions", () => {
  const flag = (severity: "info" | "warn" | "error", check: string): CanonicalLoopState["verificationFlags"][number] => ({
    severity,
    field: "field",
    check,
    detail: `detail for ${check}`,
  });

  it("appends a Fix continuation to error flags on a retry", () => {
    const artifact = assemblePromptArtifact(input({
      level: "l0",
      state: minimalState({
        rejectionNotice: "fix it",
        verificationFlags: [flag("error", "required_command_failed")],
      }),
    }));
    assert.match(artifact.renderedPrompt,
      /→ Fix: Re-run the required verification command/);
    // The base line keeps its machine prefix (and carries the f- id).
    assert.match(
      artifact.renderedPrompt,
      /🚫 \[required_command_failed\] `field` — detail for required_command_failed\n  → Fix:/,
    );
  });

  it("an L0 retry cites the finding's machine ref", () => {
    const artifact = assemblePromptArtifact(input({
      level: "l0",
      state: minimalState({
        rejectionNotice: "fix it",
        verificationFlags: [{
          ...flag("error", "required_command_failed"),
          ref: "verify",
        }],
      }),
    }));
    assert.match(artifact.renderedPrompt,
      /— detail for required_command_failed \[ref: `verify`\]\n  → Fix:/);
  });

  it("does not append a continuation to info flags", () => {
    const artifact = assemblePromptArtifact(input({
      level: "l0",
      state: minimalState({
        rejectionNotice: "fix it",
        verificationFlags: [flag("info", "user_gate_unresolved")],
      }),
    }));
    assert.ok(!artifact.renderedPrompt.includes("→ Fix:"), "info flags must not carry a Fix continuation");
    assert.ok(!artifact.renderedPrompt.includes("→ Action:"), "info flags must not carry an Action continuation");
    assert.match(artifact.renderedPrompt, /ℹ️ \[user_gate_unresolved\]/);
  });

  it("L0 rejected-attempt findings include action guidance", () => {
    const artifact = assemblePromptArtifact(input({
      level: "l0",
      state: minimalState({
        verificationFlags: [
          flag("error", "required_command_failed"),
        ],
      }),
    }));
    assert.match(artifact.renderedPrompt,
      /→ Fix: Re-run the required verification command/);
    assert.ok(artifact.renderedPrompt.includes("🚫"));
  });

  it("renders the nonterminal stop veto action on retry", () => {
    const artifact = assemblePromptArtifact(input({
      level: "l0",
      state: minimalState({
        rejectionNotice: "retry this round",
        verificationFlags: [flag("error", "nonterminal_outcome_stop")],
      }),
    }));
    assert.match(artifact.renderedPrompt,
      /Continue the round with should_continue=true/);
  });

  it("adds no action for an unmapped check", () => {
    const artifact = assemblePromptArtifact(input({
      level: "l0",
      state: minimalState({
        rejectionNotice: "fix it",
        verificationFlags: [flag("error", "future_check_name")],
      }),
    }));
    assert.ok(!artifact.renderedPrompt.includes("→ Fix:"));
  });

  it("covers every round-gate check (no name drift)", () => {
    assert.deepEqual(
      [...ROUND_GATE_CHECKS],
      ["required_command_failed", "nonterminal_outcome_stop"],
      "the round gate has exactly two narrow checks",
    );
    for (const check of ROUND_GATE_CHECKS) {
      const action = roundGateActionFor(check);
      assert.ok(
        typeof action === "string" && action.length > 10,
        `missing action for check "${check}"`,
      );
    }
    assert.equal(roundGateActionFor("__unknown__"), null,
      "an unmapped check has no action rather than a generic one");
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// v3.2 — L1 diff-collapse
// ═══════════════════════════════════════════════════════════════════════════

// ═══════════════════════════════════════════════════════════════════════════
// v3.3 — Roadmap section, machine dashboard rows, round stats
// ═══════════════════════════════════════════════════════════════════════════

describe("v3.3 — Roadmap section", () => {
  const roadmapState = (): CanonicalLoopState => minimalState({
    round: 7,
    criterionStatuses: [
      { id: "cr-11111111", text: "all tests pass", verify_with: ["verify"],
        agent_claim: null },
      { id: "cr-22222222", text: "no regressions", verify_with: [],
        agent_claim: { outcome: "remaining" as const, round: 2 } },
    ],
  });

  it("empty roadmap renders nothing (L2)", () => {
    const artifact = assemblePromptArtifact(input({
      level: "l2", state: minimalState(),
    }));
    assert.ok(!artifact.renderedPrompt.includes("Roadmap"));
  });

});

describe("v3.3 — machine dashboard rows and round stats", () => {
  it("v3.8.1: the L2 prompt carries neither the Progress Dashboard nor Round Stats", () => {
    // Both sections were re-compositions of facts the prompt already states
    // elsewhere, mixed with the agent’s OWN numbers (completion estimate,
    // test counts, per-round progress deltas). The criterion list and the
    // machine git/criteria rows still render in the STATE FILE, where a human
    // or external tool reads them — see canonical-state.test.ts.
    const state = minimalState({
      criterionStatuses: [
        { id: "cr-11111111", text: "all tests pass", verify_with: ["verify"],
          agent_claim: null },
      ],
    });
    const artifact = assemblePromptArtifact(input({
      level: "l2", state,
    }));
    const prompt = artifact.renderedPrompt;
    assert.ok(!prompt.includes("Progress Dashboard"));
    assert.ok(!prompt.includes("Round Stats"));
    assert.ok(!prompt.includes("Machine (git)"));
    assert.ok(!prompt.includes("Goal → Criteria"));
    assert.ok(!prompt.includes("self-reported estimate"));
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// v3.8.1 — fixed priority, protected set, deterministic truncation
// ═══════════════════════════════════════════════════════════════════════════

describe("assemblePromptArtifact — budget determinism", () => {
  it("keeps the direct-assembler fallback budgets aligned with policy", () => {
    assert.deepEqual(DEFAULT_PROMPT_BUDGETS, {
      l0: DEFAULT_POLICY.prompt.l0_max_chars,
      l1: DEFAULT_POLICY.prompt.l1_max_chars,
      l2: DEFAULT_POLICY.prompt.l2_max_chars,
    });
  });

  /** A state with plenty of optional content at every priority. */
  const loadedState = () => minimalState({
    rejectionNotice: "a blocker",
    warnings: ["a compile warning"],
    loopMemory: memory(),
    retiredConstraints: ["an old rule"],
  });

  it("renders the protected set even when the budget cannot hold it", () => {
    // 200 chars is far below the protected content of a loaded L2 prompt.
    const artifact = assemblePromptArtifact(input({
      level: "l2", state: loadedState(),
      budgets: { l2: 200 },
    }));
    const prompt = artifact.renderedPrompt;
    for (const heading of ["Objective", "Current Task", "Active Hard Constraints"]) {
      assert.ok(prompt.includes(heading), `${heading} is protected and must render`);
    }
    assert.ok(artifact.protectedOverflow,
      "protected content over the ceiling is RECORDED, never silently exceeded");
    // The optional tail is what gets cut.
    assert.ok(artifact.droppedSections.length > 0, "optional sections are dropped");
    assert.ok(!artifact.droppedSections.includes("objective"));
  });

  it("drops the optional compile warnings before any protected section", () => {
    const state = minimalState({
      rejectionNotice: "a rejection",
      warnings: [`a compile warning ${"x".repeat(2000)}`],
      loopMemory: memory(),
    });
    const artifact = assemblePromptArtifact(input({
      level: "l2", state,
      budgets: { l2: 3000 },
    }));
    assert.ok(artifact.sections.includes("loop_memory"));
    assert.ok(artifact.sections.includes("rejected_attempt"));
    if (artifact.droppedSections.length > 0) {
      assert.ok(artifact.droppedSections.includes("compile_warnings"));
    }
  });

  it("v4.1.7: a partially rendered optional section is recorded as truncated, not dropped", () => {
    const state = minimalState({ warnings: [`a compile warning ${"x".repeat(2000)}`] });
    let found = null as ReturnType<typeof assemblePromptArtifact> | null;
    for (let budget = 500; budget <= 6000; budget += 50) {
      const artifact = assemblePromptArtifact(input({
        level: "l2", state, budgets: { l2: budget },
      }));
      if (truncatedSectionsOf(artifact).includes("compile_warnings")) {
        found = artifact;
        break;
      }
    }
    assert.ok(found, "some budget partially renders compile_warnings");
    assert.ok(found!.sections.includes("compile_warnings"));
    assert.ok(!found!.droppedSections.includes("compile_warnings"),
      "a truncated section is counted as included, so it is not in droppedSections");
  });

  it("is deterministic: identical input gives an identical prompt and artifact", () => {
    const make = () => assemblePromptArtifact(input({
      level: "l2", state: loadedState(),
      budgets: { l2: 2000 },
    }));
    const a = make();
    const b = make();
    assert.equal(a.renderedPrompt, b.renderedPrompt);
    assert.equal(a.promptHash, b.promptHash);
    assert.deepEqual(a.sections, b.sections);
    assert.deepEqual(a.droppedSections, b.droppedSections);
    assert.equal(a.protectedOverflow, b.protectedOverflow);
  });

  it("never truncates mid-line", () => {
    const artifact = assemblePromptArtifact(input({
      level: "l2", state: loadedState(),
      budgets: { l2: 1400 },
    }));
    // A truncated section is cut at a newline, so the budgeted area ends a
    // line cleanly rather than in the middle of a bullet.
    const area = artifact.renderedPrompt.slice(0, artifact.renderedChars);
    assert.ok(area.length > 0);
    assert.ok(!/\n\s*$/.test(area.slice(0, -1)) || area.endsWith("\n"));
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// v3.9.1 — prompt request effects (output facts, never control state)
// ═══════════════════════════════════════════════════════════════════════════

describe("v3.9.7 — rejection notice is protected at every level", () => {
  for (const level of ["l0", "l1", "l2"] as const) {
    it(`renders the enforcement fix at ${level}`, () => {
      const artifact = assemblePromptArtifact(input({
        level,
        state: minimalState({
          rejectionNotice: "Required fix: restore the entrypoint",
        }),
        budgets: { l0: 1, l1: 1, l2: 1 },
      }));
      if (level === "l1") {
        // An in-context continuation has no rejected attempt; the notice is
        // not replayed there.
        assert.ok(!artifact.sections.includes("rejected_attempt"));
        return;
      }
      assert.ok(artifact.renderedPrompt.includes("restore the entrypoint"));
      assert.ok(artifact.sections.includes("rejected_attempt"));
    });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// v4.0.4 — runtime round guidance and context-pair fail-closed
// ═══════════════════════════════════════════════════════════════════════════

describe("v4.0.4 — round guidance in the fixed footer", () => {
  it("L0 IS the in-context retry boundary", () => {
    const artifact = assemblePromptArtifact(input({ level: "l0" }));
    assert.equal(artifact.contextMode, "same_round_retry");
    assert.equal(artifact.contextReason, "enforcement_retry");
    assert.match(artifact.renderedPrompt, /Context: in-context repair/);
    // A continuing invocation already holds the fresh prompt's rules (and the
    // MCP instructions carry them): no completion steps, no round-boundary
    // footer — one submit line.
    assert.ok(!artifact.renderedPrompt.includes("## Round Boundary"));
    assert.ok(!artifact.renderedPrompt.includes("## How to Complete This Round"));
    assert.ok(!artifact.renderedPrompt.includes(ROUND_BOUNDARY_PRINCIPLE),
      "the fresh-only principle prose stays out of an in-context retry");
    assert.ok(artifact.renderedPrompt.includes("### Submit"));
    assert.ok(artifact.renderedPrompt.includes(
      renderInvocationLostCheck(artifact.invocationStartRound)));
  });

  it("a clean-context prompt states both workspace continuity and transcript exclusion", () => {
    const artifact = assemblePromptArtifact(input({
      level: "l2",
      state: minimalState({ round: 2 }),
      contextMode: "fresh_invocation",
      contextReason: "agent_requested",
    }));
    assert.match(artifact.renderedPrompt,
      /Context: clean context — agent chose fresh/);
    assert.ok(artifact.renderedPrompt.includes("not a workspace reset"));
    assert.ok(artifact.renderedPrompt.includes("workspace and committed history continue"));
    assert.ok(artifact.renderedPrompt.includes("transcript and uncommitted reasoning are gone"));
    assert.ok(!artifact.renderedPrompt.includes(HOST_INVOCATION_CONTRACT),
      "the host-only invocation contract stays out of the per-round prompt");
  });

  it("only a fresh prompt carries the round-boundary rules and completion steps", () => {
    const fresh = assemblePromptArtifact(input({
      level: "l2",
      state: minimalState({ round: 2 }),
      contextMode: "fresh_invocation",
      contextReason: "agent_requested",
    })).renderedPrompt;
    assert.ok(fresh.includes("## How to Complete This Round"));
    assert.ok(fresh.includes(renderRoundGuidance("prompt")));
    assert.match(fresh, /`evaluation` .* or request `recovery`, never both/);
    assert.ok(fresh.includes("### LoopForge Evaluation\n"));
    assert.ok(!fresh.includes("### LoopForge Evaluation (Required)"));
    for (const level of ["l0", "l1"] as const) {
      const prompt = assemblePromptArtifact(input({
        level,
        attempt: level === "l0" ? 2 : 1,
        state: minimalState({ round: 2 }),
        contextMode: level === "l0" ? "same_round_retry" : "same_invocation",
        contextReason: level === "l0" ? "enforcement_retry" : "agent_continuation",
      })).renderedPrompt;
      assert.ok(!prompt.includes(ROUND_BOUNDARY_SUBMISSION), level);
      assert.ok(!prompt.includes("### LoopForge Evaluation"), level);
      assert.match(prompt,
        /### Submit\n`loopforge_next\(submissionHandle, evaluation\)` · required/, level);
    }
  });

  it("rejects a level that does not belong to the boundary", () => {
    assert.throws(() => assemblePromptArtifact(input({
      level: "l2",
      attempt: 2,
      contextMode: "same_round_retry",
      contextReason: "enforcement_retry",
    })), /same_round_retry requires level l0/);
    assert.throws(() => assemblePromptArtifact(input({
      level: "l0",
      contextMode: "fresh_invocation",
      contextReason: "first_round",
    })), /fresh_invocation requires level l2/);
  });

  it("charges the guidance against the default budget without protected overflow", () => {
    for (const level of ["l0", "l1", "l2"] as const) {
      const artifact = assemblePromptArtifact(input({ level }));
      assert.ok(artifact.renderedChars <= artifact.budget,
        `${level}: renderedChars ${artifact.renderedChars} <= budget ${artifact.budget}`);
      assert.equal(artifact.protectedOverflow, false,
        `${level}: protected content must fit beside the footer`);
      assert.ok(artifact.budget < DEFAULT_PROMPT_BUDGETS[level],
        "the footer is excluded from the section budget");
    }
  });

  it("keeps a real L0 enforcement retry inside the L0 budget", () => {
    const artifact = assemblePromptArtifact(input({
      level: "l0",
      attempt: 2,
      contextMode: "same_round_retry",
      contextReason: "enforcement_retry",
      state: minimalState({ rejectionNotice: "fix the finding" }),
    }));
    assert.ok(artifact.renderedPrompt.length <= DEFAULT_PROMPT_BUDGETS.l0,
      `L0 retry prompt was ${artifact.renderedPrompt.length} chars`);
  });
});
