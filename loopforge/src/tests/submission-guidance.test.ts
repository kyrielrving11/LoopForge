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
  fieldGuide,
  fieldGuideDescription,
  guidanceIdFacts,
  promptedFieldPaths,
  renderSelfEvalBlock,
  renderSubmitLine,
  submittedFieldPaths,
  unknownTopLevelFields,
} from "../submission-guidance.js";
import { LOOP_MEMORY_LIMITS } from "../loop-memory.js";
import { SERVER_INSTRUCTIONS } from "../mcp/server.js";
import { HOSTED_TOOL_SCHEMAS, TOOL_SCHEMAS } from "../mcp/tools.js";
import { buildLoopRequest } from "../mcp/round-lifecycle.js";
import type { McpSession } from "../mcp/round-lifecycle.js";
import { resetPolicy } from "../policy.js";

function sessionView(overrides: Partial<McpSession> = {}): McpSession {
  return {
    sessionId: "s1",
    loopId: "guidance-loop",
    task: "Build the thing",
    engine: {} as McpSession["engine"],
    currentRound: 2,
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

  it("describes conditional decision fields", () => {
    const decision = fieldGuideDescription("decision");
    assert.match(decision, /continue records progress with next_context/);
    assert.match(decision, /blocked requires blocker/);
    assert.match(decision, /rejects only complete/);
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
    assert.match(next.description, /held submissionHandle/);
    assert.match(next.description, /either evaluation or recovery, never both/);
    assert.match(next.description, /handle and currentUserInstruction, recompile without submitting/);
    assert.doesNotMatch(SERVER_INSTRUCTIONS, /either evaluation or recovery/);
    assert.deepEqual(next.inputSchema.required, ["submissionHandle"]);
    assert.ok(!("output" in (next.inputSchema.properties as SchemaNode)));
    const report = (nextEvaluation().properties as SchemaNode).output_summary as SchemaNode;
    const instruction = fieldGuideDescription("output_summary");
    assert.equal(report.description, instruction);
    assert.match(instruction, /failed attempts.*open questions.*direct successor/);
    assert.match(renderSelfEvalBlock(), /output_summary for the next round/);
    assert.ok(!renderSelfEvalBlock().includes(instruction));
    assert.match(String(nextEvaluation().description), /Omit for recovery or instruction-only/);
  });

  it("all three patches create unnamed entries and require an explicit target for edits", () => {
    assert.doesNotMatch(SERVER_INSTRUCTIONS, /use only IDs rendered/);
    assert.match(SERVER_INSTRUCTIONS, /supplied IDs for existing references/);
    const next = TOOL_SCHEMAS.find(t => t.name === "loopforge_next")!;
    const dream = TOOL_SCHEMAS.find(t => t.name === "loopforge_dream")!;
    const recovery = (next.inputSchema.properties as SchemaNode).recovery as SchemaNode;
    for (const parent of [nextEvaluation(), recovery, dream.inputSchema]) {
      const upsert = (memoryNode(parent).properties as SchemaNode).upsert as SchemaNode;
      assert.match(String(upsert.description), /Omit id .*Reuse the exact id/);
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
        parent === recovery ? ["upsert"] : ["display", "opening", "remove", "revisit",
          ...(parent === evaluation ? ["show_next"] : []), "upsert"],
      );
      const upsert = (node.properties as SchemaNode).upsert as SchemaNode;
      assert.equal(upsert.type, "array");
      assert.equal(upsert.required, undefined);
      const entry = upsert.items as SchemaNode;
      assert.equal(entry.type, "object");
      assert.equal(entry.additionalProperties, false);
      const fields = entry.properties as Record<string, SchemaNode>;
      assert.equal(fields.id.pattern, LOOP_MEMORY_LIMITS.idPattern.source);
      assert.equal(fields.text.pattern, "\\S");
      assert.equal(fields.title.pattern, "\\S");
      assert.equal(fields.sources.uniqueItems, true);
      assert.deepEqual(entry.required, ["text"]);
      assert.deepEqual(
        Object.keys(entry.properties as SchemaNode).sort(),
        ["id", "sources", "text", "title"],
      );
      assert.equal(Array.isArray(node.examples), true);
      if (parent === recovery) {
        assert.match(String(node.description), /upsert-only/);
        assert.doesNotMatch(JSON.stringify(node.examples), /"remove"/);
      } else {
        const remove = (node.properties as SchemaNode).remove as SchemaNode;
        assert.equal(remove.type, "array");
        assert.equal(remove.uniqueItems, true);
        assert.deepEqual(remove.items, fields.id);
        if (parent === evaluation) {
          const show = (node.properties as SchemaNode).show_next as SchemaNode;
          assert.equal(show.uniqueItems, true);
          assert.deepEqual(show.items, fields.id);
        }
        assert.equal((remove.items as SchemaNode).type, "string");
      }
    }
  });

  it("generates the limits text from LOOP_MEMORY_LIMITS, not a second copy", () => {
    const memory = memoryNode(nextEvaluation());
    assert.equal(memory.description, fieldGuideDescription("memory_patch"));
    const description = String(memory.description);
    assert.ok(description.includes(LOOP_MEMORY_LIMITS.idPattern.source));
    assert.ok(description.includes(String(LOOP_MEMORY_LIMITS.patchBytes)));
  });

  it("keeps advanced examples opt-in and covers them in the guidance identifier", () => {
    const facts = guidanceIdFacts();
    const help = facts.help as Record<string, { example: unknown }>;
    const status = TOOL_SCHEMAS.find(t => t.name === "loopforge_status")!;
    const fields = status.inputSchema.properties as Record<string, SchemaNode>;
    assert.deepEqual(fields.topic.enum, Object.keys(help));
    const advertised = JSON.stringify(TOOL_SCHEMAS);
    for (const info of Object.values(help)) {
      assert.ok(!advertised.includes(JSON.stringify(info.example)));
      assert.ok(!SERVER_INSTRUCTIONS.includes(JSON.stringify(info.example)));
    }
    help.opening.example = {};
    assert.notEqual(computeGuidanceId(facts), GUIDANCE_ID);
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
  });

  it("does not render the schema tree into the prompt submission block", () => {
    const block = renderSelfEvalBlock();
    const line = renderSubmitLine();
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

  it("exposes optional method reuse and direct handoff in both tool catalogs without requiring the skill", () => {
    for (const tools of [TOOL_SCHEMAS, HOSTED_TOOL_SCHEMAS]) {
      const properties = (name: string) =>
        tools.find(tool => tool.name === name)!.inputSchema.properties as Record<string, SchemaNode>;
      const evaluation = properties("loopforge_next").evaluation;
      const fields = evaluation.properties as Record<string, SchemaNode>;
      assert.match(String(fields.output_summary.description), /direct successor.*repeated exploration/);
      assert.match(String(fields.next_context.description), /shelved note.*memory_patch\.show_next/);
      for (const patch of [fields.memory_patch, properties("loopforge_dream").memory_patch]) {
        assert.match(String(patch.description), /reusable methods.*hard to rediscover/);
        assert.match(String(patch.description), /how to verify.*never evidence or authority/);
      }
      assert.deepEqual(evaluation.required, ["decision"]);
    }
    assert.match(renderSelfEvalBlock(), /methods or judgments/);
    assert.doesNotMatch(renderSubmitLine(), /methods or judgments/);
  });

  it("distinguishes saving, surfacing and marking a note in both live tool catalogs", () => {
    for (const tools of [TOOL_SCHEMAS, HOSTED_TOOL_SCHEMAS]) {
      const next = tools.find(tool => tool.name === "loopforge_next")!;
      const dream = tools.find(tool => tool.name === "loopforge_dream")!;
      const fields = (next.inputSchema.properties as Record<string, SchemaNode>).evaluation.properties as Record<string, SchemaNode>;
      const edits = fields.memory_patch.properties as Record<string, SchemaNode>;
      const now = memoryNode(dream.inputSchema);
      assert.match(String(fields.decision.description), /blocked.*ends the loop/);
      assert.match(String(fields.memory_patch.description), /handoff.*rejection.*Dream/);
      assert.match(String(now.description), /saves now.*shelved.*view=memory/);
      assert.match(String(edits.show_next.description), /shelved.*next round only.*either context/);
      assert.ok(!("show_next" in (now.properties as SchemaNode)));
      for (const patch of [fields.memory_patch, now]) {
        const ops = patch.properties as Record<string, SchemaNode>;
        assert.match(String(ops.display.description), /true.*repeated display.*false.*shelve/);
        assert.match(String(ops.revisit.description), /text version.*without expanding.*section=revisit/);
        assert.match(String(ops.opening.description), /fresh conversation.*does not switch context/);
      }
    }
  });

  it("offers only the opening scopes and reference shapes usable in each tool", () => {
    const dream = TOOL_SCHEMAS.find(t => t.name === "loopforge_dream")!;
    for (const [parent, scope] of [[dream.inputSchema, "held"], [nextEvaluation(), "successor"]] as const) {
      const patch = memoryNode(parent).properties as Record<string, SchemaNode>;
      const opening = patch.opening.properties as Record<string, SchemaNode>;
      assert.deepEqual(patch.opening.required, ["scope", "items"]);
      assert.deepEqual(opening.scope.enum, [scope, "request"]);
      if (scope === "held") assert.match(String(opening.scope.description), /this round.*retries/);
      assert.equal(opening.items.minItems, 1);
      const choices = (opening.items.items as SchemaNode).oneOf as SchemaNode[];
      const byKind = Object.fromEntries(choices.map(item => [
        (item.properties as Record<string, SchemaNode>).kind.const, item.required,
      ]));
      assert.deepEqual(byKind, {
        memory: ["kind", "memoryId"], input: ["kind", "ref", "partId"],
        observation: ["kind", "ref"], initial: ["kind", "excerpt"],
      });
    }
  });

  it("teaches that Loop Memory spans rounds independently of conversation choice", () => {
    const memory = fieldGuideDescription("memory_patch");
    const nextContext = fieldGuideDescription("next_context");
    const l2 = renderSelfEvalBlock();
    const l1 = renderSubmitLine();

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

  it("shows the context choices and optional worker report without requiring a worker ID", () => {
    const fields = nextEvaluation().properties as SchemaNode;
    const choices = fields.next_context as SchemaNode;
    assert.deepEqual(choices.enum, ["same_invocation", "fresh_invocation"]);
    assert.match(String(choices.description), /keeps useful conversation context/);
    assert.match(String(choices.description), /drops the transcript but keeps the workspace/);
    assert.doesNotMatch(String(choices.description), /L[012]|every [0-9]/);
    const reports = fields.worker_results as SchemaNode;
    assert.equal(reports.type, "array");
    const item = reports.items as SchemaNode;
    assert.deepEqual(item.required, ["subTask", "resultSummary", "outcome"]);
    assert.deepEqual(((item.properties as SchemaNode).outcome as SchemaNode).enum, ["success", "partial", "failed"]);
  });
});

describe("v3.9.1 — submitted-field manifest", () => {
  it("lists known present paths and excludes unknown fields", () => {
    const paths = submittedFieldPaths({
      decision: "complete",
      output_summary: "done",
      progress_estimate: 0.5,
    });
    assert.ok(paths.includes("decision"));
    assert.ok(!paths.includes("claims"));
    assert.ok(!paths.includes("progress_estimate"));
  });

  it("reports unknown top-level fields, including the removed report", () => {
    assert.deepEqual(
      unknownTopLevelFields({
        decision: "complete",
        progress_estimate: 1,
        execution_report: { },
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
  it("keeps one level-independent optional-field set in FIELD_ORDER", () => {
    const compact = promptedFieldPaths();
    assert.deepEqual(compact, [
      "output_summary",
      "memory_patch",
      "worker_results",
    ]);
  });

  it("renders all three minimal shapes, optional names and a schema pointer", () => {
    const block = renderSelfEvalBlock();
    assert.match(block,
      /Continuing: .*"decision":"continue".*"next_context":"same_invocation"/);
    assert.match(block,
      /Complete: .*"decision":"complete"/);
    assert.match(block, /Blocked: .*"decision":"blocked"/);
    const examples = block.split("\n").filter(line => /^(Continuing|Complete|Blocked):/.test(line));
    assert.deepEqual(examples.map(line => JSON.parse(line.slice(line.indexOf("{")))), [
      { evaluation: { decision: "continue", next_context: "same_invocation" } },
      { evaluation: { decision: "complete" } },
      { evaluation: { decision: "blocked", blocker: "<specific reason>" } },
    ]);
    assert.doesNotMatch(block, /"memory_patch":/);
    assert.match(block, /Optional: .*memory_patch.*inside evaluation/);
    assert.match(block, /Omit `memory_patch` when unchanged/);
    assert.match(block, /next_context` appears only while continuing/);
    assert.doesNotMatch(block, /partial\/failed may continue or stop/);
    assert.match(block, /`loopforge_next` tool schema/);
    assert.doesNotMatch(block, /cr-12345678/,
      "field semantics and criterion ids stay in tools/list and the prompt body");
    assert.doesNotMatch(block, /All tests pass/);
  });

  it("names the applicable optional fields and gives one handoff instruction", () => {
    const block = renderSelfEvalBlock();
    for (const path of [
      "output_summary",
      "worker_results",
    ]) {
      assert.match(block, new RegExp(path.replace(/\./g, "\\.")),
        `the prompt must name the applicable field ${path}`);
    }
    assert.match(block, /next_context` appears only while continuing/);
    assert.doesNotMatch(block, /→ `objective_refinement`/,
      "the prompt no longer carries per-field trigger lines");
  });

  it("does not repeat finding fields or actions in the submission contract", () => {
    const block = renderSelfEvalBlock();
    assert.doesNotMatch(block, /Previous machine findings name these fields/);
    assert.doesNotMatch(block, /→ (Fix|Action):/);
  });

  it("never lists criteria or criterion ids in the submission contract", () => {
    const block = renderSelfEvalBlock();
    assert.doesNotMatch(block, /cr-0000000/);
    assert.doesNotMatch(block, /Criterion [0-9]/);
  });
});
