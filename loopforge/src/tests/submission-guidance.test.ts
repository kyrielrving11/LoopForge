/** v3.9.1: the field guide and the prompt's evaluation block. */
import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  allFieldGuidePaths,
  fieldExample,
  fieldGuide,
  fieldGuideDescription,
  isFieldApplicable,
  isFieldPrompted,
  promptedFieldPaths,
  renderSelfEvalBlock,
  submittedFieldPaths,
  unknownExecutionReportFields,
  unknownTopLevelFields,
} from "../submission-guidance.js";
import type {
  SelfEvalPromptContext,
} from "../submission-guidance.js";
import { TOOL_SCHEMAS } from "../mcp/tools.js";
import { buildLoopRequest } from "../mcp/round-lifecycle.js";
import type { McpSession } from "../mcp/round-lifecycle.js";
import type {
  CriterionStatus,
  SubGoal,
} from "../protocol.js";
import { deriveCriterionId } from "../token-utils.js";
import { deriveEmergedItems } from "../subgoal-state.js";
import { committedFeedbackRound } from "./_helpers.js";
import { decodeCommittedRound } from "../committed-round.js";
import { DEFAULT_POLICY, resetPolicy, setPolicyForTest } from "../policy.js";


function withVerifyCommand(): void {
  setPolicyForTest({
    ...DEFAULT_POLICY,
    evidence: {
      ...DEFAULT_POLICY.evidence,
      commands: [{
        name: "verify",
        enabled: true,
        executable: "node",
        args: ["--version"],
        phase: "after",
        required: true,
        timeout_ms: 1000,
        max_output_chars: 2000,
        success_exit_codes: [0],
      }],
    },
  });
}

function sessionView(overrides: Partial<McpSession> = {}): McpSession {
  return {
    sessionId: "s1",
    loopId: "guidance-loop",
    task: "Build the thing",
    engine: {} as McpSession["engine"],
    currentRound: 2,
    maxRounds: 20,
    status: "running",
    createdAt: 0,
    consecutiveRejections: 0,
    lastRejectionCheck: "",
    roundSnapshot: {
      schemaVersion: 3,
      roundId: "loop:guidance-loop:round:2",
      loopId: "guidance-loop",
      round: 2,
      attempt: 1,
      phase: "prompted",
      beforeEvidence: [],
      createdAt: 0,
      updatedAt: 0,
    },
    ...overrides,
  } as McpSession;
}

afterEach(() => resetPolicy());

describe("v3.9.1 — FIELD_GUIDES and tool schema", () => {
  it("every top-level guide path is present with the guide's own description", () => {
    const next = TOOL_SCHEMAS.find((schema) => schema.name === "loopforge_next");
    assert.ok(next, "next schema exists");
    const evaluation = (next.inputSchema.properties as Record<string, unknown>)
      .evaluation as Record<string, unknown>;
    const properties = evaluation.properties as Record<string, { description?: string }>;
    for (const path of allFieldGuidePaths()) {
      if (path.startsWith("execution_report.")) continue;
      assert.ok(path in properties, `tool schema must advertise ${path}`);
      assert.equal(properties[path].description, fieldGuideDescription(path),
        `${path} description must come from FIELD_GUIDES`);
    }
  });

  it("does not advertise retired fields as evaluation properties", () => {
    const next = TOOL_SCHEMAS.find((schema) => schema.name === "loopforge_next");
    const evaluation = (next!.inputSchema.properties as Record<string, unknown>)
      .evaluation as Record<string, unknown>;
    const properties = evaluation.properties as Record<string, unknown>;
    assert.ok(!("progress_estimate" in properties));
    assert.ok(!("next_action" in properties));
  });

  it("v4.0.9: current guidance copy names no removed outcome token", () => {
    for (const path of allFieldGuidePaths()) {
      const guide = fieldGuide(path)!;
      const copy = [
        guide.purpose,
        guide.when,
        guide.downstream,
        guide.toolDescription,
      ].join(" ");
      for (const removed of ["needs_human_input", "success=true", "success=false"]) {
        assert.ok(!copy.includes(removed),
          `${path} guidance must not name the removed token ${removed}`);
      }
    }
  });

  it("unknown evaluation keys are allowed to reach the runtime normalizer", () => {
    const next = TOOL_SCHEMAS.find((schema) => schema.name === "loopforge_next");
    const evaluation = (next!.inputSchema.properties as Record<string, unknown>)
      .evaluation as Record<string, unknown>;
    assert.equal(evaluation.additionalProperties, true,
      "the runtime, not the transport, diagnoses unknown optional fields");
  });
});

describe("v3.9.1 — submitted-field manifest", () => {
  it("lists known present paths and excludes unknown fields", () => {
    const paths = submittedFieldPaths({
      outcome: "success",
      output_summary: "done",
      constraint_violations: [],
      should_continue: false,
      execution_report: { files_changed: ["src/a.ts"], bogus: 1 },
      progress_estimate: 0.5,
    });
    assert.ok(paths.includes("execution_report.files_changed"));
    assert.ok(paths.includes("outcome"));
    assert.ok(!paths.includes("progress_estimate"));
  });

  it("separates unknown top-level and execution_report keys", () => {
    assert.deepEqual(
      unknownTopLevelFields({ outcome: "success", progress_estimate: 1, next_action: "x" }),
      ["next_action", "progress_estimate"],
    );
    assert.deepEqual(
      unknownExecutionReportFields({ execution_report: { files_changed: [], foo: 1 } }),
      ["foo"],
    );
  });
});

describe("3.9.3 — MCP requests carry current-round context only", () => {
  it("buildLoopRequest carries current-round context only", () => {
    const request = buildLoopRequest(sessionView());
    assert.equal(request.attempt, 1);
    assert.equal(request.consecutive_rejections, 0);
    assert.equal(request.loop_id, "guidance-loop");
  });

  it("restores the held attempt only while the snapshot belongs to the current round", () => {
    const session = sessionView({
      currentRound: 3,
      roundSnapshot: {
        ...(sessionView().roundSnapshot as object),
        round: 2,
        attempt: 2,
      } as McpSession["roundSnapshot"],
    });
    assert.equal(buildLoopRequest(session).attempt, 1,
      "a next-round compile must not inherit the previous round's retry");
    session.currentRound = 2;
    assert.equal(buildLoopRequest(session).attempt, 2,
      "an in-flight retry keeps its attempt");
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// v3.9.2 — compact trigger guidance and real criteria
// ═══════════════════════════════════════════════════════════════════════════

describe("v3.9.2 — compact trigger guidance", () => {
  const criterion: CriterionStatus = {
    id: "cr-12345678",
    text: "All tests pass",
    verify_with: [],
    machine: null,
    agent_claim: { outcome: "remaining", round: 1 },
  };
  const activeSubGoal: SubGoal = {
    id: "sg-12345678",
    description: "login works",
    status: "in_progress",
    declared_at_round: 1,
    status_changed_at_round: 1,
    priority: 0,
  };
  const doneSubGoal: SubGoal = { ...activeSubGoal, status: "done" };

  const facts = (
    overrides: Partial<SelfEvalPromptContext> = {},
  ): SelfEvalPromptContext => ({
    round: 1,
    subGoals: [],
    commands: ["verify"],
    gateEnabled: false,
    criteria: [],
    ...overrides,
  });

  it("applies the semantic applicability rules", () => {
    assert.equal(isFieldApplicable("execution_report.claims", facts()), false);
    assert.equal(
      isFieldApplicable("execution_report.claims", facts({ criteria: [criterion] })),
      true,
    );
    assert.equal(isFieldApplicable("no_change_reason", facts()), false);
    assert.equal(isFieldApplicable("no_change_reason", facts({ commands: [] })), true);

    assert.equal(isFieldApplicable("subgoal_updates", facts({ subGoals: [doneSubGoal] })), false);
    assert.equal(isFieldApplicable("subgoal_updates", facts({ subGoals: [activeSubGoal] })), true);
    assert.equal(isFieldApplicable("gate_ids", facts({ gateEnabled: true })), true);
    assert.equal(isFieldApplicable("gate_ids", facts()), false);
  });

  it("keeps one level-independent compact subset", () => {
    const compact = promptedFieldPaths(facts({ criteria: [criterion] }));
    assert.deepEqual(compact, [
      "execution_report.claims",
      "objective_refinement",
      "discovered_constraints",
      "wrong_assumptions",
      "open_questions",
      "resolved_open_question_ids",
      "emerged_subtasks",
      "worker_results",
      "subtask_boundary",
    ]);
    assert.ok(compact.length <= 9, "the compact checklist is structurally max nine");
    assert.equal(isFieldPrompted("subgoal_updates", facts({ subGoals: [activeSubGoal] })), false,
      "the dedicated sub-goal renderer owns this field");
  });

  it("uses a real criterion id and text, never the old placeholder", () => {
    const ctx = {
      activeSubGoals: [],
      commands: [],
      criteria: [criterion],
    };
    assert.deepEqual(
      fieldExample("execution_report.claims", ctx),
      [{ id: "cr-12345678", outcome: "met" }],
    );
    assert.equal(
      fieldExample("execution_report.claims", { ...ctx, criteria: [] }),
      null,
    );
  });

  it("renders the minimal block with real claim ids and a tool-schema pointer", () => {
    const ctx: SelfEvalPromptContext = {
      round: 2,
      commands: ["verify"],
      subGoals: [],
      gateEnabled: false,
      criteria: [criterion],
    };
    const block = renderSelfEvalBlock(ctx);
    assert.match(block, /Optional event fields/);
    assert.match(block, /cr-12345678/);
    assert.doesNotMatch(block, /All tests pass/,
      "the prompt does not repeat the criterion list");
    assert.match(block, /objective_refinement/);
    assert.match(block, /`loopforge_next` tool schema/);
  });

  it("keeps the optional field interface discoverable at every density", () => {
    const ctx: SelfEvalPromptContext = {
      round: 2,
      commands: ["verify"],
      subGoals: [],
      gateEnabled: false,
      criteria: [criterion],
    };
    const block = renderSelfEvalBlock(ctx);
    for (const path of [
      "discovered_constraints",
      "wrong_assumptions",
      "open_questions",
      "emerged_subtasks",
      "worker_results",
      "subtask_boundary",
    ]) {
      assert.match(block, new RegExp(path.replace(/\./g, "\\.")),
        `the prompt must name the applicable field ${path}`);
    }
    assert.match(block, /cr-12345678/);
  });

  it("pairs every optional event with its shared trigger and omits downstream prose", () => {
    const ctx: SelfEvalPromptContext = {
      round: 2,
      commands: ["verify"],
      subGoals: [],
      criteria: [criterion],
    };
    const block = renderSelfEvalBlock(ctx);
    const lines = block.split("\n");
    const events: ReadonlyArray<[string, RegExp]> = [
      ["objective_refinement", /overall objective.*evolved/i],
      ["discovered_constraints", /limit.*not known before/i],
      ["wrong_assumptions", /evidence.*falsified.*earlier assumption/i],
      ["open_questions", /question.*affects later work/i],
      ["resolved_open_question_ids", /rendered open question.*resolved/i],
      ["emerged_subtasks", /new work.*work item.*split/i],
      ["worker_results", /work.*actually delegated/i],
      ["subtask_boundary", /subtask boundary.*L2/i],
    ];
    for (const [path, trigger] of events) {
      const line = lines.find((candidate) => candidate.endsWith(`→ \`${path}\``));
      assert.ok(line, `${path} must have its own event cue`);
      assert.match(line, trigger, `${path} must state when to report it`);
      const guide = fieldGuide(path)!;
      assert.ok(line.includes(guide.when), `${path} uses the existing when source`);
      assert.ok(!line.includes(guide.downstream), `${path} does not repeat its effect`);
    }
    assert.match(block, /only when the event happened/i);
  });

  it("keeps the file observation scope visible in the field description", () => {
    const guide = fieldGuide("execution_report.files_changed")!;
    for (const text of [guide.when, fieldGuideDescription(guide.path)]) {
      assert.match(text, /net content\/type change from round start/i);
      assert.match(text, /including deletions/i);
      assert.match(text, /commit alone adds nothing/i);
      assert.match(text, /only tracked and non-ignored untracked paths/i);
    }
  });

  it("leaves finding fields and actions to the Verification Gate", () => {
    const ctx: SelfEvalPromptContext = {
      round: 2,
      commands: ["verify"],
      subGoals: [],
      gateEnabled: false,
      criteria: [criterion],
    };
    const block = renderSelfEvalBlock(ctx);
    assert.doesNotMatch(block, /Previous machine findings name these fields/);
    assert.doesNotMatch(block, /→ (Fix|Action):/);
  });

  it("uses one real claim id and never lists the criteria", () => {
    const criteria = Array.from({ length: 5 }, (_, index) => ({
      ...criterion,
      id: `cr-0000000${index}`,
      text: `Criterion ${index}`,
    }));
    const ctx: SelfEvalPromptContext = {
      round: 2,
      commands: ["verify"],
      subGoals: [],
      gateEnabled: false,
      criteria,
    };
    const block = renderSelfEvalBlock(ctx);
    assert.match(block, /cr-00000000/);
    assert.doesNotMatch(block, /cr-00000003/);
    assert.doesNotMatch(block, /Criterion 3/);
  });
});
