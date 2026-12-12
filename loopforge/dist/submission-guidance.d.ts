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
    /** Dotted path, e.g. `memory_patch.upsert[0].id`. */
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
export declare const FIELD_ORDER: readonly ["outcome", "should_continue", "output_summary", "claims", "objective_refinement", "discovered_constraints", "retracted_constraints", "memory_patch", "next_context", "worker_results", "blocker"];
export type FieldPath = (typeof FIELD_ORDER)[number];
export declare const NEXT_ACTIONS: string;
export declare const MEMORY_ID_GUIDANCE = "Choose a stable ID for a new Loop Memory entry; reuse the exact ID to revise it.";
export declare const LOOP_MEMORY_CROSS_ROUND_GUIDANCE: string;
export declare const LOOP_MEMORY_CONTINUITY_REMINDER = "Loop Memory carries into every later round, regardless of transcript continuity.";
export declare const LOOP_MEMORY_PROMPT_GUIDANCE = "Loop Memory carries cognition to every later round.";
export declare const NEXT_CONTEXT_DECISION_GUIDANCE: {
    readonly same: string;
    readonly fresh: string;
    readonly prepare: string;
    readonly compression: string;
};
export declare const NEXT_CONTEXT_PROMPT_GUIDANCE: string;
/** The ONE memory_patch shape descriptor. The guide text, the tools/list
 *  schema hint and GUIDANCE_ID all read this object plus LOOP_MEMORY_LIMITS;
 *  no other module restates the shape or the numeric limits. */
export declare const MEMORY_PATCH_GUIDANCE: {
    readonly shape: {
        readonly rootFields: readonly ["upsert", "remove"];
        readonly entryFields: readonly ["id", "text"];
    };
    readonly limits: {
        readonly idPattern: string;
        readonly entryMaxChars: 1000;
        readonly maxEntries: 32;
        readonly totalMaxChars: 12000;
        readonly patchMaxOperations: 16;
        readonly dreamPatchMaxOperations: 64;
        readonly maxDreamsPerRound: 4;
    };
    readonly example: {
        readonly upsert: readonly [{
            readonly id: "plan";
            readonly text: "<what later rounds cannot re-read>";
        }];
        readonly remove: readonly [];
    };
    readonly evaluationDescription: string;
    readonly recoveryDescription: string;
    readonly dreamDescription: string;
};
/** v4.1.4: the ONE model-facing description of `loopforge_dream`. It states
 *  purpose and durability only — never a per-round hint or a fixed checklist.
 *  The durability sentence is a fact about the held snapshot, not advice on
 *  what to save: an applied dream is already persisted, so a retry, a restart
 *  or a host-compressed transcript LoopForge cannot observe does not lose it.
 *  It still commits only with the round, and a recovery discards it. */
export declare const DREAM_TOOL_DESCRIPTION: string;
/** v4.1.7: the ONE model-facing statement of the dream delivery choice. It
 *  describes a capability and its cost — never a frequency rule. The
 *  `effect` stateHash is authoritative for the derived state file from that
 *  response onward; the old prompt header's `State:` line is stale by
 *  construction (the dream changed the cognition). */
export declare const DREAM_DELIVERY_GUIDANCE: string;
/** v4.1.2: every field the submission contract requires. `next_context` is
 *  conditionally required (continuing rounds only); it is still listed here
 *  so prompt templates and metrics never treat it as an optional opportunity. */
export declare const REQUIRED_SELF_EVALUATION_FIELDS: ReadonlySet<string>;
/** v4.1.2: the two minimal legal evaluation shapes. They are the base
 *  templates the L2 submission contract publishes; the L1/L0 one-line
 *  contract names the required fields without re-printing both objects. */
export declare const SUBMISSION_CONTINUE_BASE: string;
export declare const SUBMISSION_STOP_BASE = "{\"outcome\":\"success\",\"should_continue\":false,\"memory_patch\":{}}";
/** v4.0.3: array-valued evaluation paths, derived from the SAME field
 *  metadata the prompt, MCP schema and receipts read. Field accounting uses
 *  this set instead of a second hardcoded list. */
export declare const ARRAY_SELF_EVALUATION_FIELDS: ReadonlySet<string>;
export declare function fieldGuide(path: string): FieldGuide | undefined;
export declare function fieldGuideDescription(path: string): string;
/** The claims structure hint. Its child descriptions come from the same field
 *  guide the prompt and receipts use. Like the memory hint it is
 *  annotation-only below the root: the runtime normalizes advisory claims, so
 *  the advertised schema must not pre-reject them. */
export declare const CLAIMS_GUIDANCE: {
    readonly description: string;
    readonly example: readonly [{
        readonly id: "cr-12345678";
        readonly outcome: "met";
    }];
};
/** The model-facing memory_patch tree. The root is typed only so the field is
 *  visibly an object; the MCP dispatch schema stubs evaluation/recovery, so
 *  no nested assertion here can become a transport rejection. */
export declare function memoryPatchSchemaHint(variant: "evaluation" | "recovery" | "dream"): Record<string, unknown>;
/** The model-facing claims tree. Child descriptions are the field guide's own
 *  text; no nested type/required/enum assertion is published. */
export declare function claimsSchemaHint(): Record<string, unknown>;
/** Hash the exact stable field-meaning facts. Kept pure so a test can prove
 *  that a hint/limit change moves GUIDANCE_ID. */
export declare function computeGuidanceId(payload: unknown): string;
/** A fresh, JSON-safe copy of everything GUIDANCE_ID covers: the field guide
 *  facts, both shape hints (including their examples and generated limits),
 *  and the two base contract shapes. */
export declare function guidanceIdFacts(): Record<string, unknown>;
/** The stable id of the field-meaning table. It covers the
 *  normalized, path-sorted guide facts, both model-visible shape hints (with
 *  their limits/examples), and the base contract shapes; a semantic change to
 *  any of them tells the host to refresh tools/list. */
export declare const GUIDANCE_ID: string;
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
    criteria?: ReadonlyArray<CriterionStatus>;
}
/** The fresh-conversation (L2) submission contract: the minimal legal shapes,
 *  the optional field NAMES, and one sentence for the context decision. */
export declare function renderSelfEvalBlock(ctx: SelfEvalPromptContext): string;
/** The continuing-invocation (L1/L0) submission contract: ONE line. The
 *  conversation already holds the fresh prompt's explanation, and the MCP
 *  instructions hold the routing rules, so only the call shape repeats. */
export declare function renderSubmitLine(_ctx: SelfEvalPromptContext): string;
/** The ATTEMPTED manifest: known paths present in the raw payload, in
 *  FIELD_ORDER. Presence means the key is an own property with a defined
 *  value; an explicit `null` is still an attempt (the normalizer diagnoses
 *  whether it survived). Unknown fields are NOT in the manifest; the
 *  diagnostic channel owns them. */
export declare function submittedFieldPaths(raw: Record<string, unknown>): string[];
export declare function unknownTopLevelFields(raw: Record<string, unknown>): string[];
//# sourceMappingURL=submission-guidance.d.ts.map