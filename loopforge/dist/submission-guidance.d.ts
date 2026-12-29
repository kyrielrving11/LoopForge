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
export type FieldNature = "report" | "transition" | "control";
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
/** Only decision is required on every agent submission. */
export declare const CORE_SELF_EVALUATION_FIELDS: ReadonlySet<string>;
export declare const FIELD_ORDER: readonly ["decision", "output_summary", "memory_patch", "next_context", "worker_results", "blocker"];
export type FieldPath = (typeof FIELD_ORDER)[number];
export declare const NEXT_ACTIONS: string;
export declare const MEMORY_ID_GUIDANCE = "Choose a stable ID for a new Loop Memory entry; reuse the exact ID to revise it.";
export declare const LOOP_MEMORY_CROSS_ROUND_GUIDANCE: string;
export declare const LOOP_MEMORY_CONTINUITY_REMINDER = "Loop Memory carries into every later round, regardless of transcript continuity.";
export declare const LOOP_MEMORY_PROMPT_GUIDANCE = "Loop Memory carries cognition to every later round.";
export declare const NEXT_CONTEXT_DECISION_GUIDANCE: {
    readonly same: "same_invocation keeps useful context with a compact L1 prompt.";
    readonly fresh: string;
    readonly prepare: "Save irreplaceable judgments in memory_patch before switching.";
    readonly compression: "Host compression can lose detail even in the same session. Check sources when unsure and rerun checks for current behavior.";
};
export declare const NEXT_CONTEXT_PROMPT_GUIDANCE: string;
/** The ONE memory_patch shape descriptor. The guide text, the tools/list
 *  schema hint and GUIDANCE_ID all read this object plus LOOP_MEMORY_LIMITS;
 *  no other module restates the shape or the numeric limits. */
export declare const INITIAL_EXCERPT_SCHEMA: {
    type: string;
    additionalProperties: boolean;
    required: string[];
    properties: {
        ref: {
            type: string;
        };
        start: {
            type: string;
            minimum: number;
        };
        end: {
            type: string;
            minimum: number;
        };
    };
    description: string;
};
export declare const MEMORY_PATCH_GUIDANCE: {
    readonly shape: {
        readonly rootFields: readonly ["upsert", "remove", "display", "revisit", "show_next", "opening"];
        readonly entryFields: readonly ["id", "text", "title", "sources"];
    };
    readonly limits: {
        readonly idPattern: string;
        readonly patchBytes: number;
        readonly displayBytes: number;
        readonly pageBytes: number;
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
export declare const HOSTED_DREAM_GUIDANCE = "Send memory_patch and optionally delivery. The host binds this call to the held work. Omit submissionHandle. ";
export declare const DREAM_TOOL_DESCRIPTION: string;
/** v4.1.7: the ONE model-facing statement of the dream delivery choice. It
 *  describes a capability and its cost — never a frequency rule. The
 *  `effect` stateHash is authoritative for the derived state file from that
 *  response onward; the old prompt header's `State:` line is stale by
 *  construction (the dream changed the cognition). */
export declare const DREAM_DELIVERY_GUIDANCE: string;
/** Static reference material. Only an explicit help read returns a topic.
 * Values in angle brackets stand for caller-selected references. */
export declare const TOOL_HELP: {
    readonly memory: {
        readonly read: "Use loopId and view=memory. Omit filters for a directory, search for excerpts, or pass memoryIds for current texts. For one ID add versionRef for details or section=revisions for history.";
        readonly write: "In memory_patch use upsert with id and text. Optional sources use visible localRef, observation ref or memory versionRef. Omit to inherit, [] to clear.";
        readonly display: "New entries are shelved. Set display to an array of {id,expanded} for a persistent choice. On continue, show_next lists shelved IDs for the next round only.";
        readonly review: "Use revisit with an array of {memoryId,op}, where op is mark or clear. Reading a version never clears its mark. Inspect marks with section=revisit.";
        readonly changes: "For additions and revisions in receipt order use section=changes and sourceRef from a trusted input. Links by sourceRef or a single ID use section=links.";
        readonly example: {
            readonly loopId: "<loopId>";
            readonly view: "memory";
            readonly memoryIds: readonly ["plan"];
        };
    };
    readonly opening: {
        readonly scope: "held for Dream or successor for continue picks one independent opening. request applies to the same trusted request until confirmed. Null cancels. Choosing items never switches context.";
        readonly items: "Use memory + memoryId, observation + ref, initial + excerpt {ref,start,end}, or input + ref and partId from active inputs. Order matters. Display within budget leaves authority unchanged.";
        readonly example: {
            readonly opening: {
                readonly scope: "successor";
                readonly items: readonly [{
                    readonly kind: "memory";
                    readonly memoryId: "plan";
                }];
            };
        };
    };
    readonly inputs: {
        readonly read: "Use loopId and view=inputs. Omit select for history. directory lists positions and display choices without bodies. active shows surviving parts and edits. read retrieves originals, including retired parts. Check unresolved scope.";
        readonly excerpt: "For select=initial use the exact initialRef as excerpt.ref with UTF-16 offsets, end exclusive. For select=read with a partId provide one localRef.";
        readonly example: {
            readonly view: "inputs";
            readonly loopId: "<loopId>";
            readonly select: "read";
            readonly refs: readonly ["<localRef>"];
            readonly partId: "<partId>";
        };
    };
    readonly history: {
        readonly read: "Use loopId and view=history for reports. Pass round or exact refs for a record. Select timeline for an ordered index including rollbacks, with optional inclusive start/end and detail=true for retained evidence.";
        readonly example: {
            readonly loopId: "<loopId>";
            readonly view: "history";
            readonly select: "timeline";
            readonly start: 2;
            readonly end: 5;
        };
    };
    readonly compare: {
        readonly read: "Use view=history and select=compare with any of basis, previous or current. Use exact observation refs from view=current select=restore or view=history. A read never runs a command.";
        readonly basis: "Use initial with optional excerpt, input with ref and optional partId, report or observation with ref, or memory with memoryId and versionRef. Author accounts remain author accounts.";
        readonly interpretation: "fields compares recorded facts. dimensions compares provider labels. Missing or incomparable values are unknown. Absent labels say nothing. No verdict is inferred.";
        readonly example: {
            readonly view: "history";
            readonly loopId: "<loopId>";
            readonly select: "compare";
            readonly basis: {
                readonly kind: "initial";
            };
            readonly previous: "<observationRef>";
            readonly current: "<observationRef>";
        };
    };
};
export declare const SUMMARY_GUIDANCE: string;
/** Includes decision-dependent requirements (next_context and blocker). */
export declare const REQUIRED_SELF_EVALUATION_FIELDS: ReadonlySet<string>;
/** Minimal continuing and completed submissions. */
export declare const SUBMISSION_CONTINUE_BASE = "{\"decision\":\"continue\",\"next_context\":\"same_invocation\"}";
export declare const SUBMISSION_STOP_BASE = "{\"decision\":\"complete\"}";
/** v4.0.3: array-valued evaluation paths, derived from the SAME field
 *  metadata the prompt, MCP schema and receipts read. Field accounting uses
 *  this set instead of a second hardcoded list. */
export declare const ARRAY_SELF_EVALUATION_FIELDS: ReadonlySet<string>;
export declare function fieldGuide(path: string): FieldGuide | undefined;
export declare function fieldGuideDescription(path: string): string;
/** The model-facing memory_patch tree. The root is typed only so the field is
 *  visibly an object; the MCP dispatch schema stubs evaluation/recovery, so
 *  no nested assertion here can become a transport rejection. */
export declare function memoryPatchSchemaHint(variant: "evaluation" | "recovery" | "dream"): Record<string, unknown>;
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
/** Optional fields have the same order at every prompt level. */
export declare function promptedFieldPaths(): string[];
/** The fresh-conversation (L2) submission contract: the minimal legal shapes,
 *  the optional fields, handoff guidance and the context decision. */
export declare function renderSelfEvalBlock(): string;
/** The continuing-invocation (L1/L0) submission contract: ONE line. The
 *  conversation already holds the fresh prompt's explanation, and the MCP
 *  instructions hold the routing rules, so only the call shape repeats. */
export declare function renderSubmitLine(): string;
/** The ATTEMPTED manifest: known paths present in the raw payload, in
 *  FIELD_ORDER. Presence means the key is an own property with a defined
 *  value; an explicit `null` is still an attempt (the normalizer diagnoses
 *  whether it survived). Unknown fields are NOT in the manifest; the
 *  diagnostic channel owns them. */
export declare function submittedFieldPaths(raw: Record<string, unknown>): string[];
export declare function unknownTopLevelFields(raw: Record<string, unknown>): string[];
//# sourceMappingURL=submission-guidance.d.ts.map