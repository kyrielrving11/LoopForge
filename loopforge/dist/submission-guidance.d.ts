/** The evaluation field guide.
 *
 * This module is the ONE source for what an evaluation field means, when it
 * applies, what a legal example looks like, and where a submitted value goes.
 * The MCP tool schema and the round prompt's evaluation block read it; none of
 * them owns a second copy.
 *
 * It is an interface description, not state: it performs no I/O, persists
 * nothing, and makes no business decision. The runtime's submission boundary
 * remains the only validator.
 */
import type { CriterionStatus } from "./protocol.js";
export type FieldNature = "report" | "claim" | "proposal" | "transition" | "control";
export interface FieldGuide {
    /** Dotted path, e.g. `execution_report.files_changed`. */
    path: string;
    /** One-line meaning. */
    purpose: string;
    /** The event that makes this field applicable. */
    when: string;
    nature: FieldNature;
    /** Where a submitted value goes after it is committed. */
    downstream: string;
    /** The `loopforge_next.evaluation` schema description. */
    toolDescription: string;
    /** True when the value is saved as a report but never auto-expands into
     *  derived state (e.g. worker-reported discoveries). */
    reportOnly?: boolean;
    /** v4.0.3: the persisted value is an array. Field accounting reads this
     *  flag instead of keeping a second hardcoded path list. */
    array?: true;
    /** One of the two schema-strict decision fields. The MCP transport keeps
     *  the full declared schema for these; every other evaluation field is
     *  reduced to its description so the runtime can answer with the retryable
     *  `evaluation_invalid` envelope instead of a JSON-RPC argument error. */
    core?: boolean;
    /** v4.1.2: required by the submission contract (`next_context` is
     *  conditionally required). Excluded from the optional-field name list. */
    required?: true;
}
/** Field order used by the prompt, guidance and receipts. Core fields first,
 *  then the execution report, then the report/control fields, then terminal
 *  fields. Deterministic by design. */
/** v4.1.2: the two schema-STRICT decision fields. This is not the full
 *  required set — `memory_patch` is always required and `next_context` is
 *  required while continuing; those are delivered as descriptions so the
 *  runtime validates them and answers with `evaluation_invalid`. */
export declare const CORE_SELF_EVALUATION_FIELDS: ReadonlySet<string>;
export declare const FIELD_ORDER: readonly ["outcome", "should_continue", "output_summary", "execution_report.files_changed", "execution_report.claims", "objective_refinement", "discovered_constraints", "retracted_constraints", "memory_patch", "next_context", "worker_results", "gate_ids", "blocker", "no_change_reason"];
export type FieldPath = (typeof FIELD_ORDER)[number];
/** v4.1.2: every field the submission contract requires. `next_context` is
 *  conditionally required (continuing rounds only); it is still listed here
 *  so prompt templates and metrics never treat it as an optional opportunity. */
export declare const REQUIRED_SELF_EVALUATION_FIELDS: ReadonlySet<string>;
/** v4.1.2: the two minimal legal evaluation shapes. They are the base
 *  templates the L2 submission contract publishes; the L1/L0 one-line
 *  contract names the required fields without re-printing both objects. */
export declare const SUBMISSION_CONTINUE_BASE: string;
export declare const SUBMISSION_STOP_BASE = "{\"outcome\":\"success\",\"should_continue\":false,\"memory_patch\":{}}";
/** v4.1.1 (D7): the stable id of the field-meaning table. It is a hash of the
 *  normalized, path-sorted guide facts plus the base contract shapes; a
 *  semantic change to any field meaning or to what the prompt requires
 *  changes the id, which tells the host to refresh tools/list. */
export declare const GUIDANCE_ID: string;
/** v4.0.3: array-valued evaluation paths, derived from the SAME field
 *  metadata the prompt, MCP schema and receipts read. Field accounting uses
 *  this set instead of a second hardcoded list. */
export declare const ARRAY_SELF_EVALUATION_FIELDS: ReadonlySet<string>;
export declare function fieldGuide(path: string): FieldGuide | undefined;
export declare function fieldGuideDescription(path: string): string;
/** The current SelfEvaluation + ExecutionReport paths, for a schema-sync test. */
export declare function allFieldGuidePaths(): string[];
export interface FieldExampleContext {
    commands: ReadonlyArray<string>;
    criteria?: ReadonlyArray<CriterionStatus>;
}
/** A legal minimal example for a field, or null when the current facts make the
 *  field unusable (no real id/command to cite). The renderer omits nulls; it
 *  never invents an id. */
export declare function fieldExample(path: string, ctx: FieldExampleContext): unknown | null;
/** Semantic applicability — the ONE rule, deliberately independent of prompt
 *  level. Core fields and the two baseline execution-report fields are always
 *  applicable; the rest depend on facts the runtime can actually observe.
 *  Future events (delegation, a subtask boundary, a falsified assumption)
 *  remain conditional opportunities, not render-time facts. */
export declare function isFieldApplicable(path: string, facts: SelfEvalPromptContext): boolean;
/** Optional-field membership: a non-core, non-required, applicable field.
 *  The level is deliberately absent — L0/L1/L2 offer the same fields; only
 *  state density changes. */
export declare function isFieldPrompted(path: string, facts: SelfEvalPromptContext): boolean;
/** Deterministic optional-field order, shared by the renderer and tests. */
export declare function promptedFieldPaths(facts: SelfEvalPromptContext): string[];
export interface SelfEvalPromptContext {
    round: number;
    maxRounds?: number;
    commands: ReadonlyArray<string>;
    gateEnabled?: boolean;
    criteria?: ReadonlyArray<CriterionStatus>;
}
/** The fresh-conversation (L2) submission contract: two minimal legal shapes,
 *  the optional field NAMES, and one sentence for the context decision. */
export declare function renderSelfEvalBlock(ctx: SelfEvalPromptContext): string;
/** The continuing-invocation (L1/L0) submission contract: ONE line. The
 *  conversation already holds the fresh prompt's explanation, and the MCP
 *  instructions hold the routing rules, so only the call shape repeats. */
export declare function renderSubmitLine(ctx: SelfEvalPromptContext): string;
/** The ATTEMPTED manifest: known paths present in the raw payload, in
 *  FIELD_ORDER. Presence means the key is an own property with a defined
 *  value; an explicit `null` is still an attempt (the normalizer diagnoses
 *  whether it survived). Unknown fields are NOT in the manifest; the
 *  diagnostic channel owns them. */
export declare function submittedFieldPaths(raw: Record<string, unknown>): string[];
export declare function unknownExecutionReportEntryFields(report: Record<string, unknown>): string[];
export declare function unknownExecutionReportFields(raw: Record<string, unknown>): string[];
export declare function unknownTopLevelFields(raw: Record<string, unknown>): string[];
//# sourceMappingURL=submission-guidance.d.ts.map