/** Tests for auto-generated JSON Schema.
 *
 * Validates that the schema generated from protocol.ts is structurally correct,
 * has proper type mappings (boolean, number, array, $ref), and includes all
 * expected $defs.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { PROMPT_ARTIFACT_SCHEMA_VERSION } from "../protocol.js";

// In npm scripts, process.cwd() is the package root (loopforge/).
// The generated schema is written to the repo root (../loopforge-protocol.json).
const schema = JSON.parse(
  readFileSync(resolve(process.cwd(), "..", "loopforge-protocol.json"), "utf-8"),
) as Record<string, unknown>;

const defs = (schema.$defs ?? {}) as Record<string, Record<string, unknown>>;

// Helper: typed access to defs + properties
function def(name: string): Record<string, unknown> {
  return defs[name] as Record<string, unknown>;
}
function props(name: string): Record<string, Record<string, unknown>> {
  return (def(name).properties ?? {}) as Record<string, Record<string, unknown>>;
}
function required(name: string): string[] {
  return (def(name).required ?? []) as string[];
}

// ═══════════════════════════════════════════════════════════════════════════
// v3.8.1: fidelity invariants — the schema must not lose type information
// ═══════════════════════════════════════════════════════════════════════════

/** Every property name a def declares, following `allOf` `$ref` branches —
 *  how a concrete type states what it inherits. */
function resolvedPropertyNames(name: string, seen = new Set<string>()): string[] {
  if (seen.has(name)) return [];
  seen.add(name);
  const node = def(name);
  const out = Object.keys((node.properties ?? {}) as Record<string, unknown>);
  for (const branch of (node.allOf ?? []) as Array<Record<string, unknown>>) {
    const ref = typeof branch.$ref === "string" ? branch.$ref : "";
    if (ref.startsWith("#/$defs/")) {
      out.push(...resolvedPropertyNames(ref.slice("#/$defs/".length), seen));
    }
    if (branch.properties) out.push(...Object.keys(branch.properties as Record<string, unknown>));
  }
  return out;
}

describe("v3.8.1 — schema fidelity", () => {
  it("an extended interface publishes every inherited field", () => {
    // `extends` used to be ignored entirely: GitObservation lost
    // schemaVersion/providerId/phase/startedAt/finishedAt/status/files — the
    // fields EVERY observation must carry — and MachineObservationBase was
    // referenced by nothing.
    const inherited = Object.keys(props("MachineObservationBase"));
    assert.ok(inherited.length >= 7, `base declares the shared fields: ${inherited.join(", ")}`);
    for (const concrete of ["GitObservation", "CommandObservation", "CustomObservation"]) {
      const names = resolvedPropertyNames(concrete);
      for (const field of inherited) {
        assert.ok(names.includes(field),
          `${concrete} must publish the inherited field "${field}"`);
      }
      const refs = ((def(concrete).allOf ?? []) as Array<Record<string, unknown>>)
        .map((branch) => branch.$ref).filter(Boolean);
      assert.ok(refs.includes("#/$defs/MachineObservationBase"),
        `${concrete} must compose the base definition, not copy it`);
    }
  });

  it("encodes all three branches and forbids invalid combinations in JSON Schema", () => {
    const [, choices] = def("SelfEvaluation").allOf as Record<string, unknown>[];
    const branches = choices.anyOf as Array<{ properties: Record<string, {enum?: string[]; not?: unknown}>;
      required: string[] }>;
    assert.deepEqual(branches.map(b => b.properties.decision.enum?.[0]), ["continue", "complete", "blocked"]);
    assert.ok(branches[0].required.includes("next_context"));
    assert.deepEqual(branches[0].properties.blocker.not, {});
    assert.ok(branches[2].required.includes("blocker"));
    for (const branch of branches.slice(1)) assert.deepEqual(branch.properties.next_context.not, {});
    assert.deepEqual(def("RoundDecision").enum, ["continue", "complete", "blocked"]);
    assert.match(JSON.stringify(def("TerminalPatch")), /"show_next":\{"not":\{\}\}/);
  });
  it("resolves all references and describes the shared receipt fields", () => {
    for (const [, name] of JSON.stringify(schema).matchAll(/"\$ref":"#\/\$defs\/([^"]+)"/g)) {
      assert.ok(Object.hasOwn(defs, name), "missing definition " + name);
    }
    for (const name of ["SubmissionReceipt", "SubmissionReceiptSummary"]) {
      const keys = resolvedPropertyNames(name);
      for (const key of ["decision", "context", "record", "reports", "effects", "loop_stop_reason"]) {
        assert.ok(keys.includes(key), name + " must expose " + key);
      }
      assert.doesNotMatch(JSON.stringify(def(name)), /Not representable/);
    }
    assert.ok(required("SubmissionReceiptBase").includes("decision"));
    assert.equal(props("SubmissionReceiptBase").context.type, "object");
  });


  it("a `typeof CONST` is published as the constant it is", () => {
    // The envelope version is a HARD break at the runtime: a client generated
    // from a schema that called it a string would serialize a String and have
    // every round rejected. The source keeps ONE version source; the schema
    // must read it rather than guess.
    const version = props("PromptArtifact").schemaVersion;
    assert.equal(version.type, "number", "the artifact schema version is a number");
    assert.equal(version.const, PROMPT_ARTIFACT_SCHEMA_VERSION);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// Top-level structure
// ═══════════════════════════════════════════════════════════════════════════

describe("Generated JSON Schema — top-level", () => {
  it("is draft 2020-12", () => {
    assert.equal(schema.$schema, "https://json-schema.org/draft/2020-12/schema");
  });

  it("has $id and title", () => {
    assert.ok(String(schema.$id ?? "").includes("loopforge"));
    assert.ok(String(schema.title ?? "").includes("LoopForge"));
  });

  it("includes the PromptArtifact wire contract", () => {
    const names = Object.keys(defs);
    assert.ok(names.includes("RecoveryBackupRef"));
    assert.ok(names.includes("GitIndexObject"));
    assert.equal(names.length, 102);
    assert.ok(!names.includes("MemoryWatch") && !names.includes("MemoryWatchOp"));
    assert.deepEqual(Object.keys(props("MemoryChanges")).sort(), ["display", "remove", "revisit", "upsert"]);
    assert.deepEqual(required("TaskDeclaration"), ["revision", "initial", "planConstraints", "requirements", "unresolved", "withdrawn"]);
    for (const name of ["InputPart", "TaskRequirement"]) {
      assert.equal((def(name).allOf as { $ref: string }[])[0]?.$ref, "#/$defs/InputPosition");
    }
    assert.ok(names.includes("ComparisonBasis"));
    assert.deepEqual(required("ToolObservation"), ["providerId", "resultId", "observedAt", "material"]);
    assert.deepEqual(required("InitialExcerpt"), ["ref", "start", "end"]);
    assert.ok(props("InputPartSpec").scope);
    assert.ok(props("InputPosition").inactiveBy);
    const opening = def("OpeningItem").anyOf as { required: string[] }[];
    assert.deepEqual(opening.find(o => o.required.includes("partId"))?.required, ["kind", "ref", "partId"]);
    assert.equal(props("InputPartSpec").shareKey.type, "string");
    assert.ok(props("DeliveryItem").sharedWith);
    assert.ok(props("DeliveryItem").bodyRange);
    assert.deepEqual(props("DeliveryItem").sourceSpan.required, ["start", "end"]);
    assert.equal(props("DeliveryItem").backgroundRef.type, "string");
    assert.deepEqual(props("DeliveryPlan").continuation.required, ["baseDeliveryRef", "fullDeliveryRef", "savedBytes"]);
    assert.deepEqual(required("OperatorFocus"), ["selected", "updated", "continuingParts", "revalidationParts"]);
    for (const name of ["TrustedInput", "ReceivedInput"]) {
      assert.equal(props(name).focusRequestIds.type, "array");
      assert.ok(!required(name).includes("focusRequestIds"));
      assert.equal(props(name).inactiveRequestIds.type, "array");
      assert.ok(!required(name).includes("inactiveRequestIds"));
    }
    const example = props("MemoryDirectoryHint").readCurrentExample;
    assert.deepEqual(example.required, ["loopId", "view", "memoryIds"]);
    assert.deepEqual((example.properties as Record<string, { enum: string[] }>).view.enum, ["memory"]);
    assert.deepEqual(required("MemoryMatchExcerpt"), ["matchedField", "excerpt", "range"]);
    assert.equal(props("InputPosition").supplementOf.type, "string");
    assert.ok(!required("InputPosition").includes("supplementOf"));
    assert.ok(props("InputPosition").requiresRevalidation);
    for (const name of ["HostControl", "HostInstance"]) assert.ok(names.includes(name));
    for (const name of ["SourceKey", "InputRelation", "TrustedInput", "ReceivedInput",
      "RoundSources", "MemoryVersion", "IntakeReceipt"]) assert.ok(names.includes(name));
    assert.deepEqual(Object.keys(props("HistoryFilter")).sort(), [
      "checkpointId", "commandId", "filePath", "memoryId", "transactionId",
    ]);
    assert.ok(names.includes("NextContext"));
    assert.ok(names.includes("SubmissionReceiptSummary"));
    assert.ok(names.includes("WorkspaceBoundaryObject"));
    assert.ok(names.includes("WorkspaceBoundaryHash"));
    assert.ok(names.includes("PersistedGitObservationDataV3"));
    assert.ok(names.includes("RuntimeGitObservationDataV3"));
    assert.ok(!names.includes("CriterionClaim"));
    assert.ok(names.includes("CriterionVerificationBinding"));
    assert.ok(!names.includes("ExecutionReport"));
    assert.ok(!names.includes("ContractItemClaim"));
    assert.ok(!names.includes("ContractTransition"));
    assert.ok(!names.includes("ContractSupersede"));
    assert.ok(!names.includes("GateActionDescriptor"));
    assert.ok(!names.includes("DerivedGate"));
    assert.ok(!names.includes("GateDecision"));
    assert.ok(!names.includes("RejectionGovernanceView"));
    assert.ok(!names.includes("RoundContractProposal"));
    assert.ok(!names.includes("ContractBinding"));
    assert.ok(!names.includes("ContractItemStatus"));
    assert.ok(names.includes("SubmissionHandle"));
    assert.ok(names.includes("PromptArtifact"));
    assert.ok(names.includes("RoundDecision"));
    assert.ok(names.includes("MachineObservationBase"));
    assert.ok(names.includes("ConfiguredCapability"));
    assert.ok(names.includes("EvidenceCapability"));
    assert.ok(!names.includes("SubmissionGuidance"),
      "v4.1.1 deleted the per-round guidance projection");
    assert.ok(names.includes("LoopMemoryEntry"));
    assert.ok(names.includes("LoopMemoryPatch"));
    assert.ok(names.includes("LoopMemoryView"));
    assert.ok(names.includes("LoopMemoryViewEntry"));
    assert.ok(!names.includes("WorkingMemorySourceCounts"),
      "v4.1.1 deleted the derived Working Memory projection");
    assert.ok(!names.includes("PromptWorkingMemoryProjection"));
    assert.ok(names.includes("SubmissionReceipt"));
    assert.ok(names.includes("SubmissionDiagnostic"));
    assert.ok(names.includes("ProgressCoverage"));
    assert.ok(names.includes("CompiledRoundFacts"));
    assert.ok(names.includes("PromptCoverage"));
    assert.ok(names.includes("ToolError"));
    assert.ok(names.includes("ToolErrorCode"));
    assert.ok(names.includes("GovernanceEvent"));
    assert.ok(names.includes("GovernanceEventKind"));
    assert.ok(names.includes("EnforcementRejectedEvent"));
    assert.ok(names.includes("CancelledEvent"));
    assert.ok(names.includes("TerminalGovernanceView"));
    assert.ok(names.includes("InterRoundDrift"));
  });

  it("L5: every $ref resolves to a defined $defs entry", () => {
    // Draft 2020-12 validators reject unresolved references at compile
    // time — a dangling $ref (a type imported from outside protocol.ts,
    // referenced but never collected) silently breaks the wire contract.
    // v3.8.1: PresentedStateSnapshot was the historical instance (referenced
    // but never collected) and is now deleted outright, so the sweep must
    // simply keep finding nothing.
    const dangling: string[] = [];
    const walk = (node: unknown): void => {
      if (!node || typeof node !== "object") return;
      const record = node as Record<string, unknown>;
      if (typeof record.$ref === "string") {
        const match = /^#\/\$defs\/(.+)$/.exec(record.$ref);
        if (match && !(match[1] in defs)) dangling.push(record.$ref);
      }
      if (record.properties) {
        for (const child of Object.values(record.properties)) walk(child);
      }
      if (record.items) walk(record.items);
      if (Array.isArray(record.anyOf)) {
        for (const child of record.anyOf) walk(child);
      }
    };
    walk(schema);
    assert.deepEqual(dangling, [],
      `every $ref must resolve: ${dangling.join(", ")}`);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// Enums
// ═══════════════════════════════════════════════════════════════════════════

describe("Enums", () => {
  it("AgentStatus — 3 values", () => {
    assert.equal(def("AgentStatus").type, "string");
    assert.deepEqual(def("AgentStatus").enum, ["ok", "error", "stalled"]);
  });

});

// ═══════════════════════════════════════════════════════════════════════════
// Interfaces — type correctness (fixes hand-written schema bugs)
// ═══════════════════════════════════════════════════════════════════════════

describe("Interface type correctness", () => {
  it("LoopCompileRequest — numbers are number", () => {
    const p = props("LoopCompileRequest");
    assert.equal(p.round.type, "number");
  });

  it("LoopRoundResult publishes round and decision", () => {
    const p = props("LoopRoundResult");
    assert.equal(p.round.type, "number");
    assert.ok(!("agentSuccessClaim" in p), "the derived success boolean is gone");
    assert.ok(p.agentDecision, "the Agent outcome is published");
    assert.ok(!("claims" in p));
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// Array properties
// ═══════════════════════════════════════════════════════════════════════════

describe("Array properties", () => {
  it("LoopObjective — success_criteria and hard_constraints are string arrays", () => {
    const p = props("LoopObjective");
    assert.equal(p.success_criteria.type, "array");
    assert.equal((p.success_criteria.items as Record<string, unknown>).type, "string");
    assert.equal(p.hard_constraints.type, "array");
    assert.equal((p.hard_constraints.items as Record<string, unknown>).type, "string");
  });

  it("LoopCompileResponse — warnings are a string array", () => {
    const p = props("LoopCompileResponse");
    assert.equal(p.warnings.type, "array");
    assert.equal((p.warnings.items as Record<string, unknown>).type, "string");
  });

});

// ═══════════════════════════════════════════════════════════════════════════
// $ref links (interface/enum references)
// ═══════════════════════════════════════════════════════════════════════════

describe("$ref links", () => {
  it("LoopCompileRequest.loop_objective → LoopObjective | null (anyOf)", () => {
    const loProp = props("LoopCompileRequest").loop_objective;
    assert.ok(loProp.anyOf, "loop_objective should use anyOf for T | null");
    const refs = (loProp.anyOf as Record<string, unknown>[]).map((x) => x.$ref).filter(Boolean);
    const nulls = (loProp.anyOf as Record<string, unknown>[]).filter((x) => x.type === "null");
    assert.ok(refs.includes("#/$defs/LoopObjective"));
    assert.equal(nulls.length, 1);
  });

});

// ═══════════════════════════════════════════════════════════════════════════
// Index signature → additionalProperties
// ═══════════════════════════════════════════════════════════════════════════

// ═══════════════════════════════════════════════════════════════════════════
// required arrays
// ═══════════════════════════════════════════════════════════════════════════

describe("required arrays", () => {
  it("LoopCompileRequest requires nullable keys unless explicitly optional", () => {
    const req = required("LoopCompileRequest");
    assert.ok(req.includes("loop_id"));
    assert.ok(req.includes("round"));
    assert.ok(req.includes("task"));
    assert.ok(req.includes("loop_objective"));
    assert.ok(!req.includes("plan_source"));
    assert.ok(!req.includes("new_since_last_round"));
    assert.ok(!("new_since_last_round" in props("LoopCompileRequest")),
      "v3.9.5 removed the caller narrative field from the protocol");
  });

});
