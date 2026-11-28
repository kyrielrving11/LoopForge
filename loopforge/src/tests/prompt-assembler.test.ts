/** Tests for prompt-assembler — single-pass prompt rendering. */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { assemblePromptArtifact, DEFAULT_PROMPT_BUDGETS, verificationActionFor } from "../prompt-assembler.js";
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
import { deriveItemId } from "../token-utils.js";
import { deriveConfiguredCapability, getPolicy, resetPolicy, setPolicyForTest, DEFAULT_POLICY } from "../policy.js";
import { GUIDANCE_ID } from "../submission-guidance.js";
import { SERVER_INSTRUCTIONS } from "../mcp/server.js";
// Namespace import of the verification-gate CHECK_* constants: the coverage
// test below iterates them so a new constant can never silently lack an
// action entry. (Tests may import verification-gate freely — only the src
// modules must respect the prompt-assembler ← verification-gate cycle rule.)
import * as verificationGate from "../verification-gate.js";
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

function memory(entries: ReadonlyArray<{ id: string; text: string }> = [{
  id: "plan",
  text: "implemented the parser and ran the suite",
}]): LoopMemoryView {
  return loopMemoryView(entries);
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
    currentTask: "Write tests for the assembler",
    successCriteria: ["all tests pass"],
    hardConstraints: ["no runtime deps"],
    activeConstraints: ["no runtime deps", "all tests pass"],
    retiredConstraints: [],
    constraintMetadata: [],
    warnings: [],
    verificationFlags: [],
    criterionStatuses: [],
    recurringFlags: [],
    stateFilePath: ".loopforge/state/test.md",
    loopMemory: emptyLoopMemoryView(),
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
        check: "success_with_remaining_criteria",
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
      assert.ok(artifact.renderedPrompt.includes("- [plan] Corrected assumption: old belief"),
        `${level} renders every entry in full`);
      assert.ok(artifact.renderedPrompt.includes("- [danger] never touch the migration path"));
      assert.ok(artifact.sections.includes("loop_memory"),
        `${level} records the section`);
    }
  });

  it("renders an explicit empty Loop Memory rather than omitting it", () => {
    const artifact = assemblePromptArtifact(input({ level: "l1" }));
    assert.ok(artifact.renderedPrompt.includes("0 entries · 0/12000 chars"));
    assert.ok(artifact.sections.includes("loop_memory"));
  });

  it("leaves recurring history to the state file and labels Loop Memory", () => {
    const artifact = assemblePromptArtifact(input({
      level: "l2",
      state: minimalState({
        recurringFlags: [{
          subject: "test_files_modified",
          kind: "verification_warning",
          ref: "",
          count: 2,
          rounds: [1, 2],
        }],
        loopMemory: memory(),
      }),
    }));
    assert.ok(!artifact.renderedPrompt.includes("Recurring Findings"));
    assert.ok(artifact.renderedPrompt.includes("Loop Memory — yours"));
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

  it("appends a Fix continuation to error flags in L1", () => {
    const artifact = assemblePromptArtifact(input({
      level: "l1",
      state: minimalState({
        verificationFlags: [flag("error", "success_with_remaining_criteria")],
      }),
    }));
    assert.match(artifact.renderedPrompt, /→ Fix: Complete the remaining criteria/);
    // The base line keeps its machine prefix (and now carries the f- id).
    assert.match(
      artifact.renderedPrompt,
      /🚫 \[success_with_remaining_criteria\] `field` — detail for success_with_remaining_criteria\n  → Fix:/,
    );
  });

  it("appends an Action continuation to warn flags in L2", () => {
    const artifact = assemblePromptArtifact(input({
      level: "l2",
      state: minimalState({
        verificationFlags: [flag("warn", "success_without_verified_evidence")],
      }),
    }));
    assert.match(artifact.renderedPrompt, /→ Action: Back the success claim with machine-observable evidence/);
  });

  it("does not append a continuation to info flags", () => {
    const artifact = assemblePromptArtifact(input({
      level: "l2",
      state: minimalState({
        verificationFlags: [flag("info", "duplicate_constraint_discovery")],
      }),
    }));
    assert.ok(!artifact.renderedPrompt.includes("→ Fix:"), "info flags must not carry a Fix continuation");
    assert.ok(!artifact.renderedPrompt.includes("→ Action:"), "info flags must not carry an Action continuation");
    assert.match(artifact.renderedPrompt, /ℹ️ \[duplicate_constraint_discovery\]/);
  });

  it("L0 verification gate carries the action too", () => {
    const artifact = assemblePromptArtifact(input({
      level: "l0",
      state: minimalState({
        verificationFlags: [
          flag("error", "success_with_remaining_criteria"),
          flag("warn", "blocked_without_blocker"),
        ],
      }),
    }));
    assert.match(artifact.renderedPrompt, /→ Fix: Complete the remaining criteria/);
    assert.match(artifact.renderedPrompt, /→ Action: Re-examine the flagged claim/);
    assert.ok(artifact.renderedPrompt.includes("🚫"));
    assert.ok(artifact.renderedPrompt.includes("CONTRADICTED"));
  });

  it("keeps the Gate Verdict line and CONTRADICTED semantics", () => {
    const artifact = assemblePromptArtifact(input({
      level: "l2",
      state: minimalState({
        verificationFlags: [flag("error", "required_command_failed")],
      }),
    }));
    assert.ok(artifact.renderedPrompt.includes("Gate Verdict: CONTRADICTED"));
  });

  it("falls back to a generic action for unmapped checks", () => {
    const artifact = assemblePromptArtifact(input({
      level: "l1",
      state: minimalState({
        verificationFlags: [flag("error", "future_check_name")],
      }),
    }));
    assert.match(artifact.renderedPrompt, /→ Fix: Re-examine the flagged claim/);
  });

  it("covers every verification check constant (no name drift)", () => {
    // v3.3: iterate the module's CHECK_* exports instead of a hardcoded
    // list — a new constant can never silently miss an action entry again
    // (the pre-v3.3 list had already drifted behind by three v3.3 checks).
    // v3.7: the flag set converged 27 → 24 (progress_regression and
    // empty_change_with_passing removed, success_claim_conflict merged into
    // outcome_success_contradiction) — the floor follows the surviving set.
    const exports = verificationGate as unknown as Record<string, unknown>;
    const checks = Object.keys(exports)
      .filter((key) => key.startsWith("CHECK_") && typeof exports[key] === "string")
      .map((key) => exports[key] as string);
    // v3.7 note: CHECK_DOMAIN (the domain map) is also a CHECK_-prefixed
    // export but is not a check id — filtered above by the string check.
    // v4.1.1: 9 — the contract-coverage checks, the claim/retroactive checks
    // and the recurring-violation check were removed.
    assert.ok(checks.length === 9,
      `expected the 9 surviving CHECK_* constants, got ${checks.length}`);
    for (const check of checks) {
      const action = verificationActionFor(check);
      assert.ok(
        typeof action === "string" && action.length > 10,
        `missing action for check "${check}"`,
      );
      assert.notEqual(action, verificationActionFor("__unknown__"),
        `check "${check}" must not fall back to the generic action`);
    }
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
        machine: { status: "verified" as const, round: 3 },
        agent_claim: null },
      { id: "cr-22222222", text: "no regressions", verify_with: [],
        machine: null, agent_claim: { outcome: "remaining" as const, round: 2 } },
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
      machineStatus: {
        windowRounds: 3,
        machineProgress: "changed",
        changedRounds: 2,
        providers: ["git"],
      },
      criterionStatuses: [
        { id: "cr-11111111", text: "all tests pass", verify_with: ["verify"],
          machine: { status: "verified" as const, round: 3 },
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
    recurringFlags: [
      { subject: "test_files_modified", kind: "verification_warning", ref: "", count: 3, rounds: [1, 2, 3] },
    ],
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
    assert.ok(fresh.includes("### LoopForge Evaluation (Required)"));
    for (const level of ["l0", "l1"] as const) {
      const prompt = assemblePromptArtifact(input({
        level,
        attempt: level === "l0" ? 2 : 1,
        state: minimalState({ round: 2 }),
        contextMode: level === "l0" ? "same_round_retry" : "same_invocation",
        contextReason: level === "l0" ? "enforcement_retry" : "agent_continuation",
      })).renderedPrompt;
      assert.ok(!prompt.includes(ROUND_BOUNDARY_SUBMISSION), level);
      assert.ok(!prompt.includes("### LoopForge Evaluation (Required)"), level);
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
