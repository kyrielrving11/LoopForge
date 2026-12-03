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

  it("v4.1.4: SelfEvaluation publishes the ONE claims channel", () => {
    const evaluation = props("SelfEvaluation") as Record<string, unknown>;
    assert.ok(!("execution_report" in evaluation), "the report is gone");
    assert.ok(!("no_change_reason" in evaluation));
    const claims = evaluation.claims as Record<string, unknown>;
    assert.equal(claims.type, "array");
    const item = claims.items as Record<string, unknown>;
    assert.equal(item.$ref, "#/$defs/CriterionClaim");
    const claim = (def("CriterionClaim").properties as Record<string, unknown>);
    assert.deepEqual(Object.keys(claim).sort(), ["id", "outcome"]);
  });

  it("a `typeof CONST` is published as the constant it is", () => {
    // The envelope version is a HARD break at the runtime: a client generated
    // from a schema that called it a string would serialize a String and have
    // every round rejected. The source keeps ONE version source; the schema
    // must read it rather than guess.
    const version = props("PromptArtifact").schemaVersion;
    assert.equal(version.type, "number", "the artifact schema version is a number");
    assert.equal(version.const, 14);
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
    // v3.3: RoundContract joined the $defs (37 → 38).
    // v3.7.1: SubGoalUpdate joined the $defs (38 → 39).
    // L5: PresentedStateSnapshot joined the $defs (39 → 40) — a cross-file
    // type that used to be referenced but never defined.
    // v3.8: the agent-report / contract-item / machine-observation /
    // capability surface replaced the legacy contract and evidence
    // definitions (40 → 59).
    // v3.8.0 fix batch: EvidenceCapability (the prepared round's capability
    // fact) and the ToolError/ToolErrorCode pair joined (59 → 62).
    // v3.8.1: LoopHealth and TaskAlignment were deleted — both were
    // text-similarity verdicts exposed as protocol types (62 → 60).
    // Then ActiveRoundContract/ActiveContractItem, duplicate declarations of
    // the runtime’s ActiveContractView that only the schema ever saw, were
    // deleted too (60 → 58... 57 with the second boundary deletion).
    // v3.9.1: SubmissionGuidance, the submission diagnostic/receipt types
    // and PromptRequestEffect joined (57 → 63).
    // v3.9.2: FilesReconciliation joined (63 → 64).
    // v3.9.4: PromptCoverage joined (64 → 65).
    // v3.9.6: LoopProjection, CriterionRevision, the external-context types,
    // RollingSummary and MilestoneSummary were deleted; RecoveryRequest,
    // OperatorAcceptance and RecoveryDirective joined (65 → 63).
    // v3.9.7: ProgressState, PromptFreshnessReason, PromptFreshness and
    // ProgressSnapshot joined (63 → 67).
    // v3.9.8: CheckpointRole, WorkspaceCheckpointManifest, CheckpointRef and
    // RecoveryTarget joined (67 → 71).
    // v3.9.9: ContractTransition and ProgressCoverage joined (71 → 73).
    // v4.0.0: SubmissionHandle joined (73 → 74).
    // v4.0.1: PromptRequests, PromptRequestEffect, ProgressSnapshot,
    // VerifiedSubGoalFact, LoopForgeRequest, LoopForgeResponse, SessionState,
    // AgentLoopResult and ExecutionFeedback were removed; CompiledRoundFacts
    // joined (65). v4.0.2: PromptContextMode, PromptContextReason and
    // PromptWorkingMemoryProjection joined (65 → 68).
    // v4.0.3: RoundVerificationStatus and EvidenceSnapshot were deleted;
    // EvidencePostureStatus/EvidencePosture/WorkingMemorySourceCounts joined
    // (68 → 69).
    // v4.0.6: CriterionClaim, ContractItemClaim and ContractTransition were
    // removed; ExecutionClaim and ContractSupersede joined (69 → 68).
    // v4.0.9: the governance event union, its two derived views and the
    // inter-round drift fact joined (68 → 77).
    // v4.1.0: the content-addressed workspace boundary types joined
    // (77 → 81).
    // v4.1.1: the per-round SubmissionGuidance projection was deleted
    // (81 → 80); LoopMemoryEntry/Patch/View joined and the two Working
    // Memory projection types were deleted in the same release (80 → 81);
    // the two PromptFreshness types were deleted with the density triggers
    // (81 → 79). v4.1.1 WP4: the Round Contract types were deleted and the
    // Operator binding types joined (79 → 76). v4.1.1 WP5: SubGoal and
    // SubGoalUpdate were deleted with the sub-goal channel (76 → 74).
    // v4.1.1: the model-facing SubmissionReceiptSummary joined (74 → 75).
    // v4.1.4: the aggregated verification/report types were deleted and
    // CriterionClaim joined (76 → 70). The dream-source view entry joined in
    // WP5 (70 → 71). v4.1.5: GateActionDescriptor, DerivedGate,
    // GateDecision and RejectionGovernanceView were deleted (71 → 67).
    assert.equal(names.length, 67, `expected 67, got ${names.length}: ${names.join(", ")}`);
    assert.ok(names.includes("NextContext"));
    assert.ok(names.includes("SubmissionReceiptSummary"));
    assert.ok(names.includes("WorkspaceBoundaryObject"));
    assert.ok(names.includes("WorkspaceBoundaryHash"));
    assert.ok(names.includes("PersistedGitObservationDataV3"));
    assert.ok(names.includes("RuntimeGitObservationDataV3"));
    assert.ok(names.includes("CriterionClaim"));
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
    assert.ok(names.includes("RoundOutcome"));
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
    assert.ok(names.includes("EnforcementTerminatedEvent"));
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

  it("LoopRoundResult — round is number and claims are published", () => {
    const p = props("LoopRoundResult");
    assert.equal(p.round.type, "number");
    assert.ok(!("agentSuccessClaim" in p), "the derived success boolean is gone");
    assert.ok(p.agentOutcome, "the Agent outcome is published");
    assert.equal((p.claims as Record<string, unknown>).type, "array");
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
  it("LoopCompileRequest — all non-optional fields are required, nullable not", () => {
    const req = required("LoopCompileRequest");
    assert.ok(req.includes("loop_id"));
    assert.ok(req.includes("round"));
    assert.ok(req.includes("task"));
    // Optional (nullable) fields should NOT be in required
    assert.ok(!req.includes("loop_objective"));
    assert.ok(!req.includes("plan_source"));
    assert.ok(!req.includes("new_since_last_round"));
    assert.ok(!("new_since_last_round" in props("LoopCompileRequest")),
      "v3.9.5 removed the caller narrative field from the protocol");
  });

});
