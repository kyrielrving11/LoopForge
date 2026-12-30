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
export declare const FIELD_ORDER: readonly ["decision", "output_summary", "memory_patch", "next_context", "worker_results", "blocker"];
export type FieldPath = (typeof FIELD_ORDER)[number];
export declare const NEXT_ACTIONS: string;
export declare const MEMORY_ID_GUIDANCE = "Omit id to add a note. Reuse the exact id to edit. Supply id to reference a new note in this patch.";
export declare const LOOP_MEMORY_CROSS_ROUND_GUIDANCE: string;
export declare const LOOP_MEMORY_CONTINUITY_REMINDER = "Loop Memory survives a fresh start. Shelved notes are available on demand.";
export declare const LOOP_MEMORY_PROMPT_GUIDANCE = "Save hard-to-rediscover methods or judgments in Loop Memory.";
export declare const NEXT_CONTEXT_DECISION_GUIDANCE: {
    readonly same: "same_invocation keeps useful conversation context.";
    readonly fresh: "fresh_invocation drops the transcript but keeps the workspace, handoff and Loop Memory. Use it when old discussion gets in the way.";
    readonly prepare: "To highlight a shelved note next round in either mode, use memory_patch.show_next.";
    readonly compression: "After compression, check sources for missing details.";
};
export declare const NEXT_CONTEXT_PROMPT_GUIDANCE = "same_invocation reuses context subject to host compression. fresh_invocation resets the transcript.";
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
            readonly text: "<what later rounds would have to rediscover>";
        }];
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
export declare const HOSTED_DREAM_GUIDANCE = "Send memory_patch and optionally delivery. ";
export declare const DREAM_TOOL_DESCRIPTION: string;
export declare const DREAM_DELIVERY_GUIDANCE: string;
/** Static reference material. Only an explicit help read returns a topic.
 * Values in angle brackets stand for caller-selected references. */
export declare const TOOL_HELP: {
    readonly memory: {
        readonly read: "Use view=memory. Omit filters for a directory, search for case-sensitive excerpts, or pass memoryIds for current texts. For one ID add versionRef for details or section=revisions for history.";
        readonly write: string;
        readonly sources: "Use visible localRef, observation ref or memory versionRef. Omit to inherit, [] to clear.";
        readonly display: "On continue, show_next lists shelved IDs for the next round only. For repeated display use display=[{id,expanded:true}]. Set false to shelve. Read omitted text by ID.";
        readonly review: "Use revisit=[{\"id\":\"plan\",\"op\":\"mark\"}] to bookmark the current text for your own review. Reading leaves the mark intact. Use op=\"clear\" to remove it.";
        readonly compare: "In section=revisit, earlierText=true means the note has changed. Read the marked version with memoryIds=[id] and versionRef=mark.markedAt. Omit versionRef for the current text. Mark again to move the bookmark.";
        readonly changes: "For additions and revisions in receipt order use section=changes and sourceRef from a trusted input. Links by sourceRef or a single ID use section=links.";
        readonly example: {
            readonly loopId: "<loopId>";
            readonly view: "memory";
            readonly memoryIds: readonly ["plan"];
        };
    };
    readonly opening: {
        readonly tool: "loopforge_next";
        readonly binding: "Replace the entire submissionHandle with the latest one from the held work or view=handle.";
        readonly usage: "For a shelved note next round, evaluation.memory_patch.show_next=[\"plan\"] works even with fresh_invocation. Use opening when display depends on a fresh start or you need inputs or observations. Replace plan with your note ID.";
        readonly scope: "Use held in Dream for a fresh conversation in this round, including after a retry. Use successor on continue for the next round, or request for the same trusted request until confirmed. Null cancels. Choosing items never switches context.";
        readonly items: "Use memory + memoryId, observation + ref, initial + excerpt {ref,start,end}, or input + ref and partId from active inputs. Order matters. Display within budget leaves authority unchanged.";
        readonly example: {
            readonly submissionHandle: {
                readonly sessionId: "<sessionId>";
                readonly roundId: "<roundId>";
                readonly transactionId: "<transactionId>";
            };
            readonly evaluation: {
                readonly decision: "continue";
                readonly next_context: "fresh_invocation";
                readonly memory_patch: {
                    readonly opening: {
                        readonly scope: "successor";
                        readonly items: readonly [{
                            readonly kind: "memory";
                            readonly memoryId: "plan";
                        }];
                    };
                };
            };
        };
    };
    readonly inputs: {
        readonly read: "Use view=inputs. Omit select for history. directory lists positions and display choices without bodies. active shows surviving parts and edits. read retrieves originals, including retired parts. Check unresolved scope.";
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
        readonly read: "Use view=history for reports. Pass round or exact refs for a record. Select timeline for an ordered index including rollbacks, with optional inclusive start/end and detail=true for retained evidence.";
        readonly example: {
            readonly loopId: "<loopId>";
            readonly view: "history";
            readonly select: "timeline";
            readonly start: 2;
            readonly end: 5;
        };
    };
    readonly compare: {
        readonly read: "Use view=history and select=compare with any of basis, previous or current. Use exact observation refs from view=current select=details or view=history. A read never runs a command.";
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
export declare const SUBMISSION_CONTINUE_BASE = "{\"evaluation\":{\"decision\":\"continue\",\"next_context\":\"same_invocation\"}}";
export declare const SUBMISSION_STOP_BASE = "{\"evaluation\":{\"decision\":\"complete\"}}";
/** v4.0.3: array-valued evaluation paths, derived from the SAME field
 *  metadata the prompt, MCP schema and receipts read. Field accounting uses
 *  this set instead of a second hardcoded list. */
export declare const ARRAY_SELF_EVALUATION_FIELDS: ReadonlySet<string>;
export declare function fieldGuide(path: string): FieldGuide | undefined;
export declare function fieldGuideDescription(path: string): string;
/** One model-facing patch shape. Only the text of a new note is required.
 * Dispatch keeps runtime validation and its actionable error messages. */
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