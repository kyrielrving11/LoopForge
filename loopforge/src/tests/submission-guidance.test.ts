/** v3.9.1: the field guide and the prompt's evaluation block. */
import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  GUIDANCE_ID,
  allFieldGuidePaths,
  computeGuidanceId,
  fieldExample,
  fieldGuide,
  fieldGuideDescription,
  guidanceIdFacts,
  isFieldApplicable,
  isFieldPrompted,
  promptedFieldPaths,
  renderSelfEvalBlock,
  renderSubmitLine,
  submittedFieldPaths,
  unknownExecutionReportFields,
  unknownTopLevelFields,
} from "../submission-guidance.js";
import { LOOP_MEMORY_LIMITS } from "../loop-memory.js";
import type {
  SelfEvalPromptContext,
} from "../submission-guidance.js";
import { TOOL_SCHEMAS } from "../mcp/tools.js";
import { buildLoopRequest } from "../mcp/round-lifecycle.js";
import type { McpSession } from "../mcp/round-lifecycle.js";
import type { CriterionStatus } from "../protocol.js";
import { deriveCriterionId } from "../token-utils.js";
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

describe("v4.1.3 — model-visible memory and execution-report structure", () => {
  type SchemaNode = Record<string, unknown>;

  function nextEvaluation(): SchemaNode {
    const next = TOOL_SCHEMAS.find((schema) => schema.name === "loopforge_next");
    assert.ok(next, "loopforge_next schema exists");
    return (next.inputSchema.properties as SchemaNode).evaluation as SchemaNode;
  }

  function memoryNode(read: SchemaNode): SchemaNode {
    return (read.properties as SchemaNode).memory_patch as SchemaNode;
  }

  it("publishes the same nested memory shape for evaluation and recovery", () => {
    const next = TOOL_SCHEMAS.find((schema) => schema.name === "loopforge_next")!;
    const evaluation = nextEvaluation();
    const recovery = (next.inputSchema.properties as SchemaNode).recovery as SchemaNode;
    for (const node of [memoryNode(evaluation), memoryNode(recovery)]) {
      assert.equal(node.type, "object");
      assert.equal(node.additionalProperties, true);
      assert.equal(node.required, undefined);
      assert.deepEqual(
        Object.keys(node.properties as SchemaNode).sort(),
        ["remove", "upsert"],
      );
      const upsert = (node.properties as SchemaNode).upsert as SchemaNode;
      assert.equal(upsert.type, undefined);
      assert.equal(upsert.required, undefined);
      const entry = upsert.items as SchemaNode;
      assert.equal(entry.required, undefined);
      assert.deepEqual(
        Object.keys(entry.properties as SchemaNode).sort(),
        ["id", "text"],
      );
      const remove = (node.properties as SchemaNode).remove as SchemaNode;
      assert.equal((remove.items as SchemaNode).type, undefined);
      assert.equal(Array.isArray(node.examples), true);
    }
  });

  it("generates the limits text from LOOP_MEMORY_LIMITS, not a second copy", () => {
    const memory = memoryNode(nextEvaluation());
    assert.equal(memory.description, fieldGuideDescription("memory_patch"));
    const description = String(memory.description);
    assert.ok(description.includes(LOOP_MEMORY_LIMITS.idPattern.source));
    assert.ok(description.includes(String(LOOP_MEMORY_LIMITS.entryMaxChars)));
    assert.ok(description.includes(String(LOOP_MEMORY_LIMITS.maxEntries)));
    assert.ok(description.includes(String(LOOP_MEMORY_LIMITS.totalMaxChars)));
    assert.ok(description.includes(String(LOOP_MEMORY_LIMITS.patchMaxOperations)));
  });

  it("publishes execution_report child meanings from the field guides", () => {
    const report = (nextEvaluation().properties as SchemaNode)
      .execution_report as SchemaNode;
    assert.equal(report.type, undefined);
    assert.deepEqual(
      Object.keys(report.properties as SchemaNode).sort(),
      ["claims", "files_changed"],
    );
    const files = (report.properties as SchemaNode).files_changed as SchemaNode;
    const claims = (report.properties as SchemaNode).claims as SchemaNode;
    assert.equal(files.description,
      fieldGuideDescription("execution_report.files_changed"));
    assert.equal(claims.description,
      fieldGuideDescription("execution_report.claims"));
    assert.deepEqual(
      Object.keys((claims.items as SchemaNode).properties as SchemaNode).sort(),
      ["id", "outcome"],
    );
    assert.equal(Array.isArray(report.examples), true);
  });

  it("covers both rendered hints in GUIDANCE_ID", () => {
    const facts = guidanceIdFacts();
    assert.equal(computeGuidanceId(facts), GUIDANCE_ID);
    const memoryChanged = guidanceIdFacts();
    const memoryHint = (memoryChanged.memoryPatch as SchemaNode)
      .evaluationHint as SchemaNode;
    ((memoryHint.properties as SchemaNode).upsert as SchemaNode).description =
      "changed";
    assert.notEqual(computeGuidanceId(memoryChanged), GUIDANCE_ID);
    const reportChanged = guidanceIdFacts();
    const reportHint = (reportChanged.executionReport as SchemaNode)
      .hint as SchemaNode;
    ((reportHint.properties as SchemaNode).claims as SchemaNode).description =
      "changed";
    assert.notEqual(computeGuidanceId(reportChanged), GUIDANCE_ID);
  });

  it("does not render the schema tree into the prompt submission block", () => {
    const block = renderSelfEvalBlock({ round: 1, commands: [] });
    const line = renderSubmitLine({ round: 1, commands: [] });
    for (const text of [block, line]) {
      assert.doesNotMatch(text, /"upsert"/);
      assert.doesNotMatch(text, /"remove"/);
    }
  });
});

describe("v3.9.1 — submitted-field manifest", () => {
  it("lists known present paths and excludes unknown fields", () => {
    const paths = submittedFieldPaths({
      outcome: "success",
      output_summary: "done",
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
  const facts = (
    overrides: Partial<SelfEvalPromptContext> = {},
  ): SelfEvalPromptContext => ({
    round: 1,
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
    assert.equal(isFieldApplicable("gate_ids", facts({ gateEnabled: true })), true);
    assert.equal(isFieldApplicable("gate_ids", facts()), false);
  });

  it("keeps one level-independent optional-field set in FIELD_ORDER", () => {
    const compact = promptedFieldPaths(facts({ criteria: [criterion] }));
    assert.deepEqual(compact, [
      "output_summary",
      "execution_report.files_changed",
      "execution_report.claims",
      "objective_refinement",
      "discovered_constraints",
      "retracted_constraints",
      "worker_results",
      "blocker",
    ]);
  });

  it("uses a real criterion id and text, never the old placeholder", () => {
    const ctx = {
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

  it("renders the two legal shapes, optional names and a schema pointer", () => {
    const ctx: SelfEvalPromptContext = {
      round: 2,
      commands: ["verify"],
      gateEnabled: false,
      criteria: [criterion],
    };
    const block = renderSelfEvalBlock(ctx);
    assert.match(block,
      /Continuing: \{"outcome":"partial","should_continue":true,"next_context":"same_invocation","memory_patch":\{\}\}/);
    assert.match(block,
      /Stopping: \{"outcome":"success","should_continue":false,"memory_patch":\{\}\}/);
    assert.match(block, /Optional: execution_report, objective_refinement/);
    assert.match(block, /memory_patch` is required every round/);
    assert.match(block, /next_context` appears only while continuing/);
    assert.match(block, /`loopforge_next` tool schema/);
    assert.doesNotMatch(block, /cr-12345678/,
      "field semantics and criterion ids stay in tools/list and the prompt body");
    assert.doesNotMatch(block, /All tests pass/);
  });

  it("names the applicable optional fields without their prose", () => {
    const ctx: SelfEvalPromptContext = {
      round: 2,
      commands: ["verify"],
      gateEnabled: false,
      criteria: [criterion],
    };
    const block = renderSelfEvalBlock(ctx);
    for (const path of [
      "discovered_constraints",
      "worker_results",
      "retracted_constraints",
    ]) {
      assert.match(block, new RegExp(path.replace(/\./g, "\\.")),
        `the prompt must name the applicable field ${path}`);
    }
    assert.match(block, /next_context` appears only while continuing/);
    assert.doesNotMatch(block, /→ `objective_refinement`/,
      "the prompt no longer carries per-field trigger lines");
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
      gateEnabled: false,
      criteria: [criterion],
    };
    const block = renderSelfEvalBlock(ctx);
    assert.doesNotMatch(block, /Previous machine findings name these fields/);
    assert.doesNotMatch(block, /→ (Fix|Action):/);
  });

  it("never lists criteria or criterion ids in the submission contract", () => {
    const criteria = Array.from({ length: 5 }, (_, index) => ({
      ...criterion,
      id: `cr-0000000${index}`,
      text: `Criterion ${index}`,
    }));
    const ctx: SelfEvalPromptContext = {
      round: 2,
      commands: ["verify"],
      gateEnabled: false,
      criteria,
    };
    const block = renderSelfEvalBlock(ctx);
    assert.doesNotMatch(block, /cr-0000000/);
    assert.doesNotMatch(block, /Criterion [0-9]/);
  });
});
