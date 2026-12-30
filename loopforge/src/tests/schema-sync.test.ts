/** Tests for schema synchronization between the hand-written MCP tool
 *  schemas (src/mcp/tools.ts) and the generated protocol schema
 *  (loopforge-protocol.json).
 *
 *  The MCP evaluation input schema must expose exactly the SelfEvaluation
 *  fields of the wire protocol. The evaluation object is open
 *  (`additionalProperties: true`) so future optional report fields are not
 *  silently rejected, while the required core fields remain pinned. The
 *  generated protocol schema is the single source of truth; this test makes
 *  any future divergence fail the suite.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  START_INPUT_KEYS,
  TOOL_OUTPUT_SCHEMAS,
  TOOL_SCHEMAS, HOSTED_TOOL_SCHEMAS,
  validateToolDispatchInput,
} from "../mcp/tools.js";
import { TOOL_HELP } from "../submission-guidance.js";
import { evaluationContractIssues } from "../self-eval.js";
import { parseHistoryFilter } from "../history-query.js";
import {
  PROMPT_ARTIFACT_SCHEMA_VERSION,
  PROMPT_CONTEXT_MODES,
  PROMPT_CONTEXT_REASONS,
  WORKSPACE_BOUNDARY_SCHEMA_VERSION,
} from "../protocol.js";
import { CONTEXT_MODE_DESCRIPTION } from "../round-guidance.js";
import { ROUND_TRANSACTION_SCHEMA_VERSION } from "../round-transaction.js";
import { CANONICAL_STATE_SCHEMA_VERSION } from "../canonical-state.js";
import { POLICY_SCHEMA_VERSION } from "../policy.js";
import { CHECKPOINT_SCHEMA_VERSION } from "../workspace-checkpoint.js";
import { OPERATOR_ASSISTANCE_SCHEMA_VERSION } from "../operator-assistance.js";
import { LOOP_STORE_SCHEMA_VERSION } from "../loop-store.js";
import { HISTORY_SEGMENT_FORMAT } from "../history-segment.js";

// In npm scripts, process.cwd() is the package root (loopforge/).
// The generated schema is written to the repo root (../loopforge-protocol.json).
const schema = JSON.parse(
  readFileSync(resolve(process.cwd(), "..", "loopforge-protocol.json"), "utf-8"),
) as Record<string, unknown>;

type SchemaNode = Record<string, unknown>;

it("the error vocabulary includes paged reads as well as writes", () => {
  const codes = (schema.$defs as Record<string, SchemaNode>).ToolErrorCode.enum as string[];
  for (const code of ["source_unavailable", "view_unavailable", "cursor_expired", "restore_failed", "assistance_invalid"])
    assert.ok(codes.includes(code), code);
});

it("published guides use live MCP names and cover the help catalog", () => {
  const names = new Set<string>(TOOL_SCHEMAS.map(tool => tool.name));
  const status = TOOL_SCHEMAS.find(tool => tool.name === "loopforge_status")!;
  const fields = status.inputSchema.properties as Record<string, SchemaNode>;
  const topics = Object.keys(TOOL_HELP);
  assert.deepEqual([...(fields.topic.enum as string[])].sort(), topics.sort());
  for (const [topic, help] of Object.entries(TOOL_HELP)) {
    validateToolDispatchInput("loopforge_status", { view: "help", topic });
    if ("tool" in help) {
      validateToolDispatchInput(help.tool, help.example);
      assert.match(help.binding, /submissionHandle.*view=handle/);
      assert.deepEqual(evaluationContractIssues(help.example.evaluation), []);
    } else validateToolDispatchInput("loopforge_status", help.example);
  }
  for (const file of ["../README.md", "../README.zh-CN.md", "README.md", "skills/forge/SKILL.md",
    "skills/forge/references/evidence-and-acceptance.md", "skills/forge/references/recovery-and-views.md"]) {
    const text = readFileSync(resolve(file), "utf8");
    const documented = new Set(text.match(/\bloopforge_[a-z_]+\b/g) ?? []);
    if (file === "README.md") assert.deepEqual(documented, names, "package guide should cover every MCP tool");
    for (const name of documented)
      assert.ok(names.has(name), file + " names unavailable tool " + name);
    for (const [, field, option] of text.matchAll(/\b(view|select|section|topic)"?\s*[:=]\s*"?([a-z_]+)\b/g))
      assert.ok((fields[field].enum as string[]).includes(option), file + " names unknown " + field + " " + option);
    if (file.includes("/references/")) continue;
    const help = text.split(/\r?\n\s*\r?\n/).find(p => p.includes('loopforge_status(view="help")'));
    for (const topic of topics) assert.ok(help?.includes(topic), file + " omits help topic " + topic);
  }
});

it("keeps the standalone relay receipt path and requires positive history round numbers", () => {
  validateToolDispatchInput("loopforge_next", { currentUserInstruction: "new input",
    submissionHandle: { sessionId: "s", roundId: "r", transactionId: "t" }, evaluation: { decision: "complete" } });
  for (const round of [-1, 0, 1.5]) assert.throws(() =>
    validateToolDispatchInput("loopforge_status", { loopId: "l", view: "history", round }));
});

it("HistoryFilter has the same closed nonblank contract in JSON Schema, both status views and dispatch", () => {
  const { description, ...wire } = (schema.$defs as Record<string, SchemaNode>).HistoryFilter;
  assert.equal(wire.minProperties, 1);
  assert.equal(wire.additionalProperties, false);
  for (const field of Object.values(wire.properties as Record<string, SchemaNode>)) {
    assert.equal(field.type, "string");
    assert.equal(field.pattern, "\\S");
  }
  for (const view of ["history", "explain"]) {
    const name = "loopforge_status";
    const input = TOOL_SCHEMAS.find(tool => tool.name === name)!.inputSchema as SchemaNode;
    const { description: help, ...published } = (input.properties as Record<string, SchemaNode>).filter;
    assert.deepEqual(published, wire);
    const args = { loopId: "test", view, ...(view === "history" && { select: "timeline" }) };
    for (const filter of [{}, { filePath: "" }, { commandId: "\t \n" }, { memoryId: 7 },
      { commandId: "ok", bad: "extra" }, { constructor: "inherited" }]) {
      assert.throws(() => validateToolDispatchInput(name, { ...args, filter }));
      assert.throws(() => parseHistoryFilter(filter));
    }
    const filter = { filePath: " a b ", commandId: "test" };
    validateToolDispatchInput(name, { ...args, filter });
    assert.deepEqual(parseHistoryFilter(filter), filter);
  }
});

function evaluationSchema(): SchemaNode {
  const tool = TOOL_SCHEMAS.find((t) => t.name === "loopforge_next");
  assert.ok(tool, "loopforge_next tool schema must exist");
  const input = tool.inputSchema as SchemaNode;
  return (input.properties as SchemaNode).evaluation as SchemaNode;
}

function evaluationProps(): SchemaNode {
  return evaluationSchema().properties as SchemaNode;
}

function protocolSelfEvalProps(): SchemaNode {
  const defs = schema.$defs as SchemaNode;
  const selfEval = defs.SelfEvaluation as SchemaNode;
  assert.ok(selfEval, "protocol schema must define SelfEvaluation");
  const [report, choices] = selfEval.allOf as SchemaNode[];
  return Object.assign({}, report.properties, ...(choices.anyOf as SchemaNode[]).map(c => c.properties));
}

describe("MCP schema ↔ protocol schema sync", () => {
  it("publishes operator-assistance status fields and operation branches", () => {
    const status = TOOL_OUTPUT_SCHEMAS.loopforge_status as SchemaNode;
    const statusProps = status.properties as SchemaNode;
    for (const field of [
      "pauseReason",
      "pendingOperatorRequest",
      "operatorAssistance",
      "operatorAssistanceDiagnostics",
    ]) {
      assert.ok(field in statusProps, `status output must publish ${field}`);
    }
    for (const name of ["loopforge_operator_assist", "loopforge_resume"]) {
      const properties = TOOL_OUTPUT_SCHEMAS[name].properties as SchemaNode;
      for (const field of ["pauseReason", "pendingOperatorRequest"])
        assert.deepEqual(properties[field], statusProps[field], name + " should describe the saved wait");
    }
    const assist = TOOL_SCHEMAS.find((tool) =>
      tool.name === "loopforge_operator_assist");
    assert.ok(assist);
    const input = assist.inputSchema as SchemaNode;
    const branches = input.oneOf as SchemaNode[];
    assert.equal(branches.length, 2);
    assert.ok((branches[0]!.required as string[]).includes("question"));
    assert.ok((branches[0]!.required as string[]).includes("blocker"));
    assert.ok((branches[1]!.required as string[]).includes("requestId"));
    assert.ok((branches[1]!.required as string[]).includes("response"));
  });

  it("v4.1.4: no tool or output description names a removed verdict concept", () => {
    const published = JSON.stringify([TOOL_SCHEMAS, TOOL_OUTPUT_SCHEMAS]);
    for (const removed of [
      /machine facts for that criterion/,
      /evidence-status/,
      /verification audit/,
      /acceptance facts/,
      /never a verified fact/,
      /recorded as insufficient/,
    ]) {
      assert.doesNotMatch(published, removed);
    }
  });

  it("evaluation schema exposes every SelfEvaluation protocol field", () => {
    const evalProps = evaluationProps();
    const protocolProps = protocolSelfEvalProps();
    const missing = Object.keys(protocolProps).filter((k) => !(k in evalProps));
    assert.deepEqual(
      missing, [],
      "fields in protocol SelfEvaluation missing from the MCP evaluation " +
      "schema (strict clients reject them): " + missing.join(", "),
    );
  });

  it("evaluation schema has no fields absent from SelfEvaluation", () => {
    const evalProps = evaluationProps();
    const protocolProps = protocolSelfEvalProps();
    const extra = Object.keys(evalProps).filter((k) => !(k in protocolProps));
    assert.deepEqual(
      extra, [],
      "fields in the MCP evaluation schema that do not exist in protocol " +
      "SelfEvaluation: " + extra.join(", "),
    );
  });

  it("submissionHandle schema matches the protocol SubmissionHandle", () => {
    const tool = TOOL_SCHEMAS.find((t) => t.name === "loopforge_next");
    assert.ok(tool, "loopforge_next tool schema must exist");
    const input = tool.inputSchema as SchemaNode;
    const handle = (input.properties as SchemaNode).submissionHandle as SchemaNode;
    const defs = schema.$defs as SchemaNode;
    const protocol = defs.SubmissionHandle as SchemaNode;
    assert.ok(handle, "the tool schema must expose submissionHandle");
    assert.ok(protocol, "the protocol schema must define SubmissionHandle");
    assert.deepEqual(
      Object.keys(handle.properties as SchemaNode).sort(),
      Object.keys(protocol.properties as SchemaNode).sort(),
    );
    assert.deepEqual(
      [...(handle.required as string[])].sort(),
      [...(protocol.required as string[])].sort(),
    );
  });

  it("start schema exposes exactly the accepted start arguments", () => {
    const tool = TOOL_SCHEMAS.find((t) => t.name === "loopforge_start");
    assert.ok(tool, "loopforge_start tool schema must exist");
    const input = tool.inputSchema as SchemaNode;
    const properties = input.properties as SchemaNode;
    assert.deepEqual(
      Object.keys(properties).sort(),
      [...START_INPUT_KEYS].sort(),
      "the advertised start arguments and the handler guard must be one list",
    );
  });

  it("keeps the evaluation object open with the required fields pinned", () => {
    const evaluation = evaluationSchema();
    assert.equal(
      evaluation.additionalProperties,
      true,
      "optional Agent report fields must not be rejected by strict clients",
    );
    assert.deepEqual(
      [...(evaluation.required as string[])].sort(),
      ["decision"],
    );
  });

  it("memory shows its input types while persistence owns generated IDs", () => {
    const evaluation = evaluationSchema();
    const memory = (evaluation.properties as SchemaNode).memory_patch as SchemaNode;
    const defs = schema.$defs as SchemaNode;
    const entry = defs.LoopMemoryEntry as SchemaNode;
    const patch = defs.MemoryChanges as SchemaNode;
    assert.equal(memory.type, "object");
    assert.equal(memory.additionalProperties, true);
    assert.deepEqual(
      Object.keys(memory.properties as SchemaNode).sort(),
      [...Object.keys(patch.properties as SchemaNode), "show_next", "opening"].sort(),
    );
    const upsert = (memory.properties as SchemaNode).upsert as SchemaNode;
    const remove = (memory.properties as SchemaNode).remove as SchemaNode;
    const upsertEntry = upsert.items as SchemaNode;
    assert.deepEqual(
      Object.keys(upsertEntry.properties as SchemaNode).sort(),
      Object.keys(entry.properties as SchemaNode).sort(),
    );
    assert.equal(upsert.type, "array");
    assert.equal(upsertEntry.type, entry.type);
    assert.deepEqual(upsertEntry.required, (entry.required as string[]).filter(k => k !== "id"));
    assert.equal(remove.type, "array");
    assert.equal((remove.items as SchemaNode).type, "string");
    for (const key of ["id", "text", "sources"]) {
      const field = (upsertEntry.properties as SchemaNode)[key] as SchemaNode;
      assert.equal(field.type, ((entry.properties as SchemaNode)[key] as SchemaNode).type);
    }
    assert.equal(Array.isArray(memory.examples), true);
  });

  it("removes the retired claim channel", () => {
    assert.equal((schema.$defs as SchemaNode).CriterionClaim, undefined);
    assert.equal((evaluationSchema().properties as SchemaNode).claims, undefined);
  });

  it("v4.1.4: the posture publishes observations only", () => {
    const defs = schema.$defs as SchemaNode;
    assert.equal(defs.EvidencePostureStatus, undefined,
      "the aggregated posture status is gone");
    const posture = defs.EvidencePosture as SchemaNode;
    const props = posture.properties as SchemaNode;
    for (const key of [
      "status", "machineBackedSuccess", "verificationConfigured", "files",
      "acceptance", "findings", "no_change_reason", "execution_report",
      "files_changed", "bound_command_hashes", "agent_success_claim",
    ]) {
      assert.equal(key in props, false, `${key} is not a posture field`);
    }
    // The removed verdicts and self-reports are gone from EVERY published
    // shape, not only from the posture. (`status`, `files` and
    // `verificationConfigured` remain legitimate observation/capability
    // fields elsewhere.)
    const removed = new Set([
      "machineBackedSuccess", "machine_backed_success", "no_change_reason",
      "execution_report", "files_changed", "bound_command_hashes",
      "agent_success_claim", "agentSuccessClaim", "gateContradicted",
      "files_reconciliation",
    ]);
    const found: string[] = [];
    const walk = (node: unknown, path: string): void => {
      if (Array.isArray(node)) {
        node.forEach((item, index) => walk(item, `${path}[${index}]`));
        return;
      }
      if (node === null || typeof node !== "object") return;
      for (const [key, value] of Object.entries(node)) {
        if (key === "properties" && value !== null && typeof value === "object") {
          for (const name of Object.keys(value)) {
            if (removed.has(name)) found.push(`${path}.${name}`);
          }
        }
        walk(value, `${path}.${key}`);
      }
    };
    walk(schema, "$");
    walk(TOOL_SCHEMAS, "tools");
    walk(TOOL_OUTPUT_SCHEMAS, "outputs");
    assert.deepEqual(found, [], "no published shape carries a removed verdict field");
    assert.equal(defs.VerificationResult, undefined, "the verdict type is gone");
    const commands = (props.commands as SchemaNode).items as SchemaNode;
    const commandProps = commands.properties as SchemaNode;
    assert.ok("exitCode" in commandProps);
    assert.ok("entrypointChanged" in commandProps);
  });

  it("pins the published schema versions to the runtime constants", () => {
    const defs = schema.$defs as SchemaNode;
    const artifactProps = (defs.PromptArtifact as SchemaNode).properties as SchemaNode;
    assert.equal(
      (artifactProps.schemaVersion as SchemaNode).const,
      PROMPT_ARTIFACT_SCHEMA_VERSION,
    );
    const manifestProps =
      (defs.WorkspaceCheckpointManifest as SchemaNode).properties as SchemaNode;
    assert.equal(
      (manifestProps.schemaVersion as SchemaNode).const,
      CHECKPOINT_SCHEMA_VERSION,
    );
    const boundaryProps =
      (defs.WorkspaceBoundaryObject as SchemaNode).properties as SchemaNode;
    assert.equal(
      (boundaryProps.schemaVersion as SchemaNode).const,
      WORKSPACE_BOUNDARY_SCHEMA_VERSION,
    );
    assert.equal(ROUND_TRANSACTION_SCHEMA_VERSION, 23);
    assert.equal(CANONICAL_STATE_SCHEMA_VERSION, 22);
    assert.equal(POLICY_SCHEMA_VERSION, "18");
    assert.equal(OPERATOR_ASSISTANCE_SCHEMA_VERSION, 1);
    assert.equal(CHECKPOINT_SCHEMA_VERSION, 3);
    assert.equal(WORKSPACE_BOUNDARY_SCHEMA_VERSION, 1);
    // v4.1.7 storage boundary: the store schema and the history segment
    // format are versioned separately and must move together.
    assert.equal(LOOP_STORE_SCHEMA_VERSION, 3);
    assert.equal(HISTORY_SEGMENT_FORMAT, 1);
  });

  it("v4.0.9: machine backtrack is absent from the protocol schema", () => {
    const text = readFileSync(
      resolve(process.cwd(), "..", "loopforge-protocol.json"),
      "utf-8",
    );
    assert.ok(!text.includes('"backtrack"'),
      "no runtime action or type may carry a machine backtrack");
    assert.ok(!text.includes('"backtracked"'),
      "the disposition is recovery, not backtracked");
    const defs = schema.$defs as SchemaNode;
    assert.ok(defs.GovernanceEventKind, "governance events are published");
    assert.ok(defs.InterRoundDrift, "the three-state drift fact is published");
  });

  it("requires the context boundary and carries no per-prompt memory projection", () => {
    const defs = schema.$defs as SchemaNode;
    const artifact = defs.PromptArtifact as SchemaNode;
    const required = artifact.required as string[];
    assert.ok(required.includes("contextMode"));
    assert.ok(required.includes("contextReason"));
    assert.ok(!("workingMemory" in (artifact.properties as SchemaNode)),
      "v4.1.1: Loop Memory rides on the state and the loop_memory section");
  });

  it("publishes the decision contract and drops retired fields", () => {
    const defs = schema.$defs as SchemaNode;
    const contextMode = defs.PromptContextMode as SchemaNode;
    assert.deepEqual([...(contextMode.enum as string[])].sort(), [
      "fresh_invocation",
      "same_invocation",
      "same_round_retry",
    ]);
    const selfEvalProps = protocolSelfEvalProps();
    assert.ok("decision" in selfEvalProps);
    assert.ok(!("outcome" in selfEvalProps));
    const [base, own] = (defs.SubmissionReceipt as SchemaNode).allOf as SchemaNode[];
    assert.equal(base.$ref, "#/$defs/SubmissionReceiptBase");
    const receiptProps = {
      ...(defs.SubmissionReceiptBase as SchemaNode).properties as SchemaNode,
      ...own.properties as SchemaNode,
    };
    assert.ok("loop_stop_reason" in receiptProps);
    assert.ok("decision" in receiptProps);
    assert.ok(!("objective_refinement" in receiptProps));
    assert.ok(!("agent_stop_reason" in receiptProps),
      "the receipt no longer carries an Agent stop reason");
    assert.ok(!("machineBackedSuccess" in receiptProps),
      "the receipt never duplicates the posture's machine fact");
    assert.ok(!JSON.stringify(schema).includes("fresh_round"));
  });

  it("v4.0.5: publishes the shared reason whitelist and an optional instruction", () => {
    const defs = schema.$defs as SchemaNode;
    const reason = defs.PromptContextReason as SchemaNode;
    assert.deepEqual(
      [...(reason.enum as string[])].sort(),
      [...PROMPT_CONTEXT_REASONS].sort(),
      "the generated enum and the runtime whitelist must not drift",
    );
    const artifact = defs.PromptArtifact as SchemaNode;
    const props = artifact.properties as SchemaNode;
    assert.ok("currentUserInstruction" in props);
    assert.ok(!(artifact.required as string[]).includes("currentUserInstruction"));

    // The tool surfaces expose the same facts and the same output enum.
    const nextInput = TOOL_SCHEMAS.find((tool) => tool.name === "loopforge_next")!
      .inputSchema as SchemaNode;
    assert.ok("currentUserInstruction" in (nextInput.properties as SchemaNode));
    const resumeInput = TOOL_SCHEMAS.find((tool) => tool.name === "loopforge_resume")!
      .inputSchema as SchemaNode;
    const resumeProps = resumeInput.properties as SchemaNode;
    assert.ok("currentUserInstruction" in resumeProps);
    assert.deepEqual(resumeProps.currentUserInstruction, (nextInput.properties as SchemaNode).currentUserInstruction);
    assert.ok("invocationLost" in resumeProps);
    const outputProps =
      (TOOL_OUTPUT_SCHEMAS.loopforge_next as SchemaNode).properties as SchemaNode;
    assert.deepEqual(
      [...((outputProps.contextReason as SchemaNode).enum as string[])].sort(),
      [...PROMPT_CONTEXT_REASONS].sort(),
      "the MCP output enum must match the runtime reason whitelist",
    );
  });

  it("v4.0.4: read-view names never become persisted protocol fields", () => {
    const defs = JSON.stringify(schema.$defs);
    for (const readOnly of ["agentStopReason", "loopStopReason", "sessionStatus"]) {
      assert.ok(!defs.includes(`"${readOnly}"`),
        `${readOnly} is a response/read-view fact, not a protocol $def`);
    }
    const selfEvalProps = protocolSelfEvalProps();
    assert.ok("decision" in selfEvalProps);
    assert.ok(!("success" in selfEvalProps));
    assert.ok(!("agent_stop_reason" in selfEvalProps));
  });

  it("v4.1.7: every output keeps the context enum; the long description has ONE home", () => {
    // v4.1.7: the full context-mode prose is published once, on the primary
    // `loopforge_next` output. Start/resume/dream keep the enum (and the same
    // runtime whitelist) without repeating the paragraph in every tool.
    const full = TOOL_OUTPUT_SCHEMAS.loopforge_next as SchemaNode;
    const fullContext = (full.properties as SchemaNode).contextMode as SchemaNode;
    assert.equal(fullContext.description, CONTEXT_MODE_DESCRIPTION,
      "loopforge_next carries the one full description");
    for (const reason of PROMPT_CONTEXT_REASONS) {
      assert.ok((fullContext.description as string).includes(reason));
    }
    for (const tool of [
      "loopforge_start",
      "loopforge_resume",
      "loopforge_dream",
    ]) {
      const output = TOOL_OUTPUT_SCHEMAS[tool] as SchemaNode;
      const props = output.properties as SchemaNode;
      const contextMode = props.contextMode as SchemaNode;
      assert.deepEqual(
        [...(contextMode.enum as string[])].sort(),
        [...PROMPT_CONTEXT_MODES].sort(),
        `${tool} contextMode enum must match the runtime whitelist`,
      );
      assert.equal(contextMode.description, undefined,
        `${tool} does not repeat the long context description`);
    }
  });

  it("every explicit submission handle points to the same read-only lookup", () => {
    const status = TOOL_SCHEMAS.find((tool) => tool.name === "loopforge_status")!;
    const view = ((status.inputSchema as SchemaNode).properties as SchemaNode)
      .view as SchemaNode;
    assert.ok((view.enum as string[]).includes("handle"));
    const next = TOOL_SCHEMAS.find((tool) => tool.name === "loopforge_next")!;
    const nextHandle = ((next.inputSchema as SchemaNode).properties as SchemaNode)
      .submissionHandle as SchemaNode;
    assert.match(String(nextHandle.description), /loopforge_status view="handle"/);
    for (const name of ["loopforge_dream", "loopforge_checkpoint", "loopforge_operator_assist"]) {
      const tool = TOOL_SCHEMAS.find((item) => item.name === name)!;
      const handle = ((tool.inputSchema as SchemaNode).properties as SchemaNode)
        .submissionHandle as SchemaNode;
      assert.match(String(handle.description), /loopforge_status view="handle"/, name);
    }
  });

  it("hosted tools expose only choices while private dispatch retains exact identity", () => {
    const inputs = (name: string) => HOSTED_TOOL_SCHEMAS.find(t => t.name === "loopforge_" + name)!.inputSchema;
    for (const name of ["next", "checkpoint", "dream", "operator_assist", "status"]) {
      assert.doesNotMatch(JSON.stringify(inputs(name)), /"submissionHandle"|"sessionId"|"loopId"|"requestId"/);
      const fields = inputs(name).properties as SchemaNode;
      for (const key of ["loopId", "sessionId", "submissionHandle", "requestId"]) assert.ok(!(key in fields), key);
      assert.equal(inputs(name).additionalProperties, false);
      assert.ok((inputs(name).required as string[]).every(key => key in fields));
    }
    assert.deepEqual(inputs("checkpoint").properties, {});
    assert.deepEqual(inputs("operator_assist").required, ["operation"]);
    assert.deepEqual((inputs("operator_assist").oneOf as SchemaNode[]).map(branch => branch.required),
      [["operation", "question", "blocker"], ["operation", "response"]]);
    const views = ((inputs("status").properties as SchemaNode).view as SchemaNode).enum as string[];
    assert.ok(!views.includes("all") && !views.includes("handle") && views.includes("current"));
    for (const name of ["next", "dream", "checkpoint", "operator_assist"]) {
      assert.ok((TOOL_SCHEMAS.find(t => t.name === "loopforge_" + name)!.inputSchema.required as string[]).includes("submissionHandle"));
    }
  });

  it("hosted Dream hides internal fields and leaves standalone dispatch strict", () => {
    const hosted = HOSTED_TOOL_SCHEMAS.find(tool => tool.name === "loopforge_dream")!;
    const original = TOOL_SCHEMAS.find(tool => tool.name === hosted.name)!;
    assert.deepEqual(Object.keys(hosted.inputSchema.properties as SchemaNode).sort(), ["delivery", "memory_patch"]);
    assert.deepEqual(hosted.inputSchema.required, ["memory_patch"]);
    assert.equal(hosted.inputSchema.additionalProperties, false);
    assert.doesNotMatch(hosted.description, /submissionHandle/);
    assert.deepEqual(original.inputSchema.required, ["submissionHandle", "memory_patch"]);
    assert.ok(!("outputSchema" in hosted));
  });
});
