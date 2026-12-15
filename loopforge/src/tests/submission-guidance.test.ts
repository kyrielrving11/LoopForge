/** v3.9.1: the field guide and the prompt's evaluation block. */
import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  GUIDANCE_ID,
  LOOP_MEMORY_CONTINUITY_REMINDER,
  LOOP_MEMORY_CROSS_ROUND_GUIDANCE,
  LOOP_MEMORY_PROMPT_GUIDANCE,
  NEXT_CONTEXT_DECISION_GUIDANCE,
  NEXT_CONTEXT_PROMPT_GUIDANCE,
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
  unknownTopLevelFields,
} from "../submission-guidance.js";
import { LOOP_MEMORY_LIMITS } from "../loop-memory.js";
import type {
  SelfEvalPromptContext,
} from "../submission-guidance.js";
import { SERVER_INSTRUCTIONS } from "../mcp/server.js";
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
    roundSnapshot: {
      schemaVersion: 3,
      roundId: "loop:guidance-loop:round:2",
      loopId: "guidance-loop",
      round: 2,
      attempt: 1,
      phase: "prompted",
      beforeEvidence: [],
      operatorAssistanceRequestIds: [],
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

  it("publishes the same terminal outcome rule in the field guide and tool schema", () => {
    const outcome = fieldGuideDescription("outcome");
    const shouldContinue = fieldGuideDescription("should_continue");
    assert.match(outcome, /partial\/failed require should_continue=true/);
    assert.match(shouldContinue, /outcome=blocked with a non-empty blocker/);
    assert.doesNotMatch(outcome, /partial\/failed may continue or stop/);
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

  it("next distinguishes both submissions from a held recompile and avoids duplicate output", () => {
    const next = TOOL_SCHEMAS.find((schema) => schema.name === "loopforge_next")!;
    for (const text of [SERVER_INSTRUCTIONS, next.description]) {
      assert.match(text, /held submissionHandle/);
      assert.match(text, /either evaluation or recovery, never both/);
      assert.match(text, /handle and currentUserInstruction, recompile without submitting/);
    }
    assert.deepEqual(next.inputSchema.required, ["submissionHandle"]);
    const output = (next.inputSchema.properties as SchemaNode).output as SchemaNode;
    assert.match(String(output.description), /evaluation.output_summary/);
    assert.match(String(nextEvaluation().description), /Omit for recovery or instruction-only/);
  });

  it("existing references use supplied IDs but the Agent names new memory in all three patches", () => {
    assert.doesNotMatch(SERVER_INSTRUCTIONS, /use only IDs rendered/);
    assert.match(SERVER_INSTRUCTIONS, /supplied IDs for existing references/);
    const next = TOOL_SCHEMAS.find(t => t.name === "loopforge_next")!;
    const dream = TOOL_SCHEMAS.find(t => t.name === "loopforge_dream")!;
    const recovery = (next.inputSchema.properties as SchemaNode).recovery as SchemaNode;
    for (const parent of [nextEvaluation(), recovery, dream.inputSchema]) {
      const upsert = (memoryNode(parent).properties as SchemaNode).upsert as SchemaNode;
      assert.match(String(upsert.description), /Choose a stable ID .*reuse the exact ID/);
    }
  });

  it("offers deletion only in evaluation and dream hints, keeping recovery upsert-only", () => {
    const next = TOOL_SCHEMAS.find((schema) => schema.name === "loopforge_next")!;
    const dream = TOOL_SCHEMAS.find((schema) => schema.name === "loopforge_dream")!;
    const evaluation = nextEvaluation();
    const recovery = (next.inputSchema.properties as SchemaNode).recovery as SchemaNode;
    for (const parent of [evaluation, recovery, dream.inputSchema]) {
      const node = memoryNode(parent);
      assert.equal(node.type, "object");
      assert.equal(node.additionalProperties, true);
      assert.equal(node.required, undefined);
      assert.deepEqual(
        Object.keys(node.properties as SchemaNode).sort(),
        parent === recovery ? ["upsert"] : ["remove", "upsert"],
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
      assert.equal(Array.isArray(node.examples), true);
      if (parent === recovery) {
        assert.match(String(node.description), /upsert-only/);
        assert.doesNotMatch(JSON.stringify(node.examples), /"remove"/);
      } else {
        const remove = (node.properties as SchemaNode).remove as SchemaNode;
        assert.equal((remove.items as SchemaNode).type, undefined);
      }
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

  it("publishes the claims shape from the field guides", () => {
    const claims = (nextEvaluation().properties as SchemaNode)
      .claims as SchemaNode;
    assert.equal(claims.type, undefined);
    assert.equal(claims.description, fieldGuideDescription("claims"));
    assert.deepEqual(
      Object.keys((claims.items as SchemaNode).properties as SchemaNode).sort(),
      ["id", "outcome"],
    );
    assert.equal(Array.isArray(claims.examples), true);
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
    const claimsChanged = guidanceIdFacts();
    const claimsHint = (claimsChanged.claims as SchemaNode).hint as SchemaNode;
    (((claimsHint.items as SchemaNode).properties as SchemaNode).id as SchemaNode)
      .description = "changed";
    assert.notEqual(computeGuidanceId(claimsChanged), GUIDANCE_ID);
  });

  it("does not render the schema tree into the prompt submission block", () => {
    const block = renderSelfEvalBlock({ round: 1, commands: [] });
    const line = renderSubmitLine({ round: 1, commands: [] });
    for (const text of [block, line]) {
      assert.doesNotMatch(text, /"upsert"/);
      assert.doesNotMatch(text, /"remove"/);
    }
  });

  it("keeps recovery instructions within 3900 bytes and delivers detailed decisions through next's input schema", () => {
    // Reserve space for a host prefix on clients that clip MCP instructions at 4096 characters.
    assert.ok(Buffer.byteLength(SERVER_INSTRUCTIONS) <= 3900);
    assert.ok(SERVER_INSTRUCTIONS.includes(LOOP_MEMORY_CONTINUITY_REMINDER));
    const evaluation = nextEvaluation();
    const context = (evaluation.properties as SchemaNode).next_context as SchemaNode;
    const memory = String(memoryNode(evaluation).description);
    assert.ok(memory.includes(LOOP_MEMORY_CROSS_ROUND_GUIDANCE));
    assert.ok(!SERVER_INSTRUCTIONS.includes(LOOP_MEMORY_CROSS_ROUND_GUIDANCE));
    for (const text of Object.values(NEXT_CONTEXT_DECISION_GUIDANCE)) {
      assert.ok(String(context.description).includes(text));
      assert.ok(!SERVER_INSTRUCTIONS.includes(text));
    }
  });

  it("teaches that Loop Memory spans rounds independently of conversation choice", () => {
    const memory = fieldGuideDescription("memory_patch");
    const nextContext = fieldGuideDescription("next_context");
    const l2 = renderSelfEvalBlock({ round: 1, commands: [] });
    const l1 = renderSubmitLine({ round: 2, commands: [] });

    assert.ok(memory.includes(LOOP_MEMORY_CROSS_ROUND_GUIDANCE));
    assert.ok(nextContext.includes(NEXT_CONTEXT_DECISION_GUIDANCE.same));
    assert.ok(nextContext.includes(NEXT_CONTEXT_DECISION_GUIDANCE.fresh));
    assert.ok(nextContext.includes(NEXT_CONTEXT_DECISION_GUIDANCE.prepare));
    assert.ok(nextContext.includes(NEXT_CONTEXT_DECISION_GUIDANCE.compression));
    assert.ok(l2.includes(LOOP_MEMORY_PROMPT_GUIDANCE));
    assert.ok(l2.includes(NEXT_CONTEXT_PROMPT_GUIDANCE));
    // v4.1.7: the continuing line is compact; the reminder lives in L2's
    // memory guidance and the tool schema.
    assert.ok(!l1.includes(LOOP_MEMORY_CONTINUITY_REMINDER));
    assert.ok(!l1.includes("optional:"));
    assert.ok(!l1.includes(NEXT_CONTEXT_DECISION_GUIDANCE.fresh),
      "L1 keeps the decision reminder compact");
  });

  it("gives a soft fresh-context trigger without making it a schedule", () => {
    const nextContext = fieldGuideDescription("next_context");
    for (const signal of [
      "major implementation phase",
      "long or noisy",
      "compression",
      "repeating searches or tool calls",
      "clean plan",
    ]) {
      assert.ok(nextContext.includes(signal),
        `next_context guidance should mention ${signal}`);
    }
    assert.match(nextContext, /not a timer or requirement/);
  });
});

describe("v3.9.1 — submitted-field manifest", () => {
  it("lists known present paths and excludes unknown fields", () => {
    const paths = submittedFieldPaths({
      outcome: "success",
      output_summary: "done",
      should_continue: false,
      claims: [{ id: "cr-12345678", outcome: "met" }],
      progress_estimate: 0.5,
    });
    assert.ok(paths.includes("claims"));
    assert.ok(paths.includes("outcome"));
    assert.ok(!paths.includes("progress_estimate"));
  });

  it("reports unknown top-level fields, including the removed report", () => {
    assert.deepEqual(
      unknownTopLevelFields({
        outcome: "success",
        progress_estimate: 1,
        execution_report: { claims: [] },
      }),
      ["execution_report", "progress_estimate"],
    );
  });
});

describe("3.9.3 — MCP requests carry current-round context only", () => {
  it("buildLoopRequest carries current-round context only", () => {
    const request = buildLoopRequest(sessionView());
    assert.equal(request.attempt, 1);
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
    agent_claim: { outcome: "remaining", round: 1 },
  };
  const facts = (
    overrides: Partial<SelfEvalPromptContext> = {},
  ): SelfEvalPromptContext => ({
    round: 1,
    commands: ["verify"],
    criteria: [],
    ...overrides,
  });

  it("applies the semantic applicability rules", () => {
    assert.equal(isFieldApplicable("claims", facts()), false);
    assert.equal(isFieldApplicable("claims", facts({ criteria: [criterion] })), true);
  });

  it("keeps one level-independent optional-field set in FIELD_ORDER", () => {
    const compact = promptedFieldPaths(facts({ criteria: [criterion] }));
    assert.deepEqual(compact, [
      "output_summary",
      "claims",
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
      fieldExample("claims", ctx),
      [{ id: "cr-12345678", outcome: "met" }],
    );
    assert.equal(fieldExample("claims", { ...ctx, criteria: [] }), null);
  });

  it("renders both minimal shapes, optional names and a schema pointer", () => {
    const ctx: SelfEvalPromptContext = {
      round: 2,
      commands: ["verify"],
      criteria: [criterion],
    };
    const block = renderSelfEvalBlock(ctx);
    assert.match(block,
      /Continuing: \{"outcome":"partial","should_continue":true,"next_context":"same_invocation","memory_patch":\{\}\}/);
    assert.match(block,
      /Stopping: \{"outcome":"success","should_continue":false,"memory_patch":\{\}\}/);
    assert.match(block, /Optional: claims, objective_refinement/);
    assert.match(block, /memory_patch` is required every round/);
    assert.match(block, /next_context` appears only while continuing/);
    assert.doesNotMatch(block, /partial\/failed may continue or stop/);
    assert.match(block, /`loopforge_next` tool schema/);
    assert.doesNotMatch(block, /cr-12345678/,
      "field semantics and criterion ids stay in tools/list and the prompt body");
    assert.doesNotMatch(block, /All tests pass/);
  });

  it("names the applicable optional fields without their prose", () => {
    const ctx: SelfEvalPromptContext = {
      round: 2,
      commands: ["verify"],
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

  it("does not repeat finding fields or actions in the submission contract", () => {
    const ctx: SelfEvalPromptContext = {
      round: 2,
      commands: ["verify"],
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
      criteria,
    };
    const block = renderSelfEvalBlock(ctx);
    assert.doesNotMatch(block, /cr-0000000/);
    assert.doesNotMatch(block, /Criterion [0-9]/);
  });
});
