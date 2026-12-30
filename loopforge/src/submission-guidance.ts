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

import { createHash } from "node:crypto";
import { DEFAULT_DREAM_DELIVERY, type OpeningItem } from "./protocol.js";
import { LOST_HANDLE_ROUTING } from "./recovery-guidance.js";
import { LOOP_MEMORY_LIMITS } from "./loop-memory.js";

// ═══════════════════════════════════════════════════════════════════════════
// Field guide
// ═══════════════════════════════════════════════════════════════════════════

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

export const FIELD_ORDER = [
  "decision",
  "output_summary",
  "memory_patch",
  "next_context",
  "worker_results",
  "blocker",
] as const;

export type FieldPath = (typeof FIELD_ORDER)[number];

export const NEXT_ACTIONS =
  "Always pass the held submissionHandle. Submit either evaluation or recovery, " +
  "never both. With just the handle and currentUserInstruction, recompile " +
  "without submitting or advancing.";

export const MEMORY_ID_GUIDANCE =
  "Omit id to add a note. Reuse the exact id to edit. Supply id to reference a new note in this patch.";

export const LOOP_MEMORY_CROSS_ROUND_GUIDANCE =
  "Keep reusable methods, judgments or open questions that would be hard to rediscover. " +
  "When useful, say how to verify them. Old tool outputs may be unavailable. " +
  "Revise superseded judgments. Memory is author text, never evidence or authority.";
export const LOOP_MEMORY_CONTINUITY_REMINDER =
  "Loop Memory survives a fresh start. Shelved notes are available on demand.";
export const LOOP_MEMORY_PROMPT_GUIDANCE =
  "Save hard-to-rediscover methods or judgments in Loop Memory.";

export const NEXT_CONTEXT_DECISION_GUIDANCE = {
  same: "same_invocation keeps useful conversation context.",
  fresh: "fresh_invocation drops the transcript but keeps the workspace, handoff and Loop Memory. Use it when old discussion gets in the way.",
  prepare: "To highlight a shelved note next round in either mode, use memory_patch.show_next.",
  compression: "After compression, check sources for missing details.",
} as const;
export const NEXT_CONTEXT_PROMPT_GUIDANCE =
  "same_invocation reuses context subject to host compression. fresh_invocation resets the transcript.";

/** The ONE memory_patch shape descriptor. The guide text, the tools/list
 *  schema hint and GUIDANCE_ID all read this object plus LOOP_MEMORY_LIMITS;
 *  no other module restates the shape or the numeric limits. */
export const INITIAL_EXCERPT_SCHEMA = {
  type: "object", additionalProperties: false, required: ["ref", "start", "end"],
  properties: { ref: { type: "string" }, start: { type: "integer", minimum: 0 }, end: { type: "integer", minimum: 1 } },
  description: "Use the initialRef from inputs select=initial or directory with UTF-16 task offsets, end exclusive.",
};

export const MEMORY_PATCH_GUIDANCE = {
  shape: {
    rootFields: ["upsert", "remove", "display", "revisit", "show_next", "opening"] as const,
    entryFields: ["id", "text", "title", "sources"] as const,
  },
  limits: {
    idPattern: LOOP_MEMORY_LIMITS.idPattern.source,
    patchBytes: LOOP_MEMORY_LIMITS.patchBytes,
    displayBytes: LOOP_MEMORY_LIMITS.displayBytes,
    pageBytes: LOOP_MEMORY_LIMITS.pageBytes,
  },
  example: {
    upsert: [{
      text: "<what later rounds would have to rediscover>",
    }],
  },
  evaluationDescription: memoryPatchDescription("evaluation"),
  recoveryDescription: memoryPatchDescription("recovery"),
  dreamDescription: memoryPatchDescription("dream"),
} as const;

/** v4.1.4: the ONE model-facing description of `loopforge_dream`. It states
 *  purpose and durability only — never a per-round hint or a fixed checklist.
 *  The durability sentence is a fact about the held snapshot, not advice on
 *  what to save: an applied dream is already persisted, so a retry, a restart
 *  or a host-compressed transcript LoopForge cannot observe does not lose it.
 *  It still commits only with the round, and a recovery discards it. */
export const HOSTED_DREAM_GUIDANCE =
  "Send memory_patch and optionally delivery. ";

export const DREAM_TOOL_DESCRIPTION =
  "Save a method or finding now if it could be lost before handoff. Stays in this round and runs no checks. A change is durable at once, survives compression, a retry and a restart, " +
  "and commits with the round. A recovery discards it. no_effect returns no prompt.";

export const DREAM_DELIVERY_GUIDANCE =
  DEFAULT_DREAM_DELIVERY + " (default) returns edits without bodies. " +
  "full returns the recompiled prompt. Changes outside memory force full.";

function memoryPatchDescription(variant: "evaluation" | "recovery" | "dream"): string {
  const { idPattern, patchBytes } = LOOP_MEMORY_LIMITS;
  const purpose = variant === "recovery" ? "Recovery is upsert-only." :
    (variant === "dream" ? "Dream saves now." : "Save at handoff. A rejection discards this patch. Skip edits already saved by Dream.") +
    " " + LOOP_MEMORY_CROSS_ROUND_GUIDANCE;
  const usage = variant === "dream" ? "Required. {} leaves memory unchanged." : "Omit when unchanged.";
  return `${usage} ${purpose} New notes stay shelved, readable via view=memory. ` +
    `Use each ID once per array. ID ${idPattern.source}. Max ${patchBytes} UTF-8 bytes.`;
}

/** Static reference material. Only an explicit help read returns a topic.
 * Values in angle brackets stand for caller-selected references. */
export const TOOL_HELP = {
  memory: {
    read: "Use view=memory. Omit filters for a directory, search for case-sensitive excerpts, or pass memoryIds for current texts. For one ID add versionRef for details or section=revisions for history.",
    write: "Save now with loopforge_dream.memory_patch or at handoff with loopforge_next.evaluation.memory_patch. Use upsert with text. " + MEMORY_ID_GUIDANCE,
    sources: "Use visible localRef, observation ref or memory versionRef. Omit to inherit, [] to clear.",
    display: "On continue, show_next lists shelved IDs for the next round only. For repeated display use display=[{id,expanded:true}]. Set false to shelve. Read omitted text by ID.",
    review: 'Use revisit=[{"id":"plan","op":"mark"}] to bookmark the current text for your own review. Reading leaves the mark intact. Use op="clear" to remove it.',
    compare: "In section=revisit, earlierText=true means the note has changed. Read the marked version with memoryIds=[id] and versionRef=mark.markedAt. Omit versionRef for the current text. Mark again to move the bookmark.",
    changes: "For additions and revisions in receipt order use section=changes and sourceRef from a trusted input. Links by sourceRef or a single ID use section=links.",
    example: { loopId: "<loopId>", view: "memory", memoryIds: ["plan"] },
  },
  opening: {
    tool: "loopforge_next",
    binding: "Replace the entire submissionHandle with the latest one from the held work or view=handle.",
    usage: 'For a shelved note next round, evaluation.memory_patch.show_next=["plan"] works even with fresh_invocation. Use opening when display depends on a fresh start or you need inputs or observations. Replace plan with your note ID.',
    scope: "Use held in Dream for a fresh conversation in this round, including after a retry. Use successor on continue for the next round, or request for the same trusted request until confirmed. Null cancels. Choosing items never switches context.",
    items: "Use memory + memoryId, observation + ref, initial + excerpt {ref,start,end}, or input + ref and partId from active inputs. Order matters. Display within budget leaves authority unchanged.",
    example: {
      submissionHandle: { sessionId: "<sessionId>", roundId: "<roundId>", transactionId: "<transactionId>" },
      evaluation: {
        decision: "continue", next_context: "fresh_invocation",
        memory_patch: { opening: { scope: "successor", items: [{ kind: "memory", memoryId: "plan" }] } },
      },
    },
  },
  inputs: {
    read: "Use view=inputs. Omit select for history. directory lists positions and display choices without bodies. active shows surviving parts and edits. read retrieves originals, including retired parts. Check unresolved scope.",
    excerpt: "For select=initial use the exact initialRef as excerpt.ref with UTF-16 offsets, end exclusive. For select=read with a partId provide one localRef.",
    example: { view: "inputs", loopId: "<loopId>", select: "read", refs: ["<localRef>"], partId: "<partId>" },
  },
  history: {
    read: "Use view=history for reports. Pass round or exact refs for a record. Select timeline for an ordered index including rollbacks, with optional inclusive start/end and detail=true for retained evidence.",
    example: { loopId: "<loopId>", view: "history", select: "timeline", start: 2, end: 5 },
  },
  compare: {
    read: "Use view=history and select=compare with any of basis, previous or current. Use exact observation refs from view=current select=details or view=history. A read never runs a command.",
    basis: "Use initial with optional excerpt, input with ref and optional partId, report or observation with ref, or memory with memoryId and versionRef. Author accounts remain author accounts.",
    interpretation: "fields compares recorded facts. dimensions compares provider labels. Missing or incomparable values are unknown. Absent labels say nothing. No verdict is inferred.",
    example: { view: "history", loopId: "<loopId>", select: "compare", basis: { kind: "initial" }, previous: "<observationRef>", current: "<observationRef>" },
  },
} as const;

export const SUMMARY_GUIDANCE =
  "Optional handoff. Summarize results, failed attempts or open questions that spare your direct successor repeated exploration. " +
  "A fresh conversation sees the report or a link. Save reusable methods in Loop Memory.";

const GUIDES: FieldGuide[] = [
  {
    path: "decision",
    purpose: "Record progress, declare completion or explain why work is blocked.",
    when: "Every evaluation.",
    nature: "control",
    downstream: "Continue work or request a terminal disposition.",
    toolDescription:
      "Required. continue records progress with next_context. complete requests an overall stop. " +
      "blocked requires blocker and ends the loop. Omit next_context, show_next and opening on either stop. " +
      "A non-passing required after-command rejects only complete.",
    core: true,
    required: true,
  },
  {
    path: "output_summary",
    purpose: SUMMARY_GUIDANCE,
    when: "Omit when there is nothing useful to report.",
    nature: "report",
    downstream: "Committed history and direct handoff only. An author report is a claim.",
    toolDescription: SUMMARY_GUIDANCE,
  },
  {
    path: "memory_patch",
    purpose: "Your Loop Memory — the loop's persistent cognition.",
    when: "Omit when nothing durable changed.",
    nature: "report",
    downstream:
      "Folded into Loop Memory when this round commits; a rejected attempt " +
      "changes nothing.",
    toolDescription: MEMORY_PATCH_GUIDANCE.evaluationDescription,
  },
  {
    path: "next_context",
    purpose:
      "Decide whether the NEXT round continues this model conversation or " +
      "starts a new one.",
    when:
      "Required when decision=continue. Omit for complete and blocked.",
    nature: "control",
    downstream:
      "The next compile derives same_invocation / agent_continuation (L1) or " +
      "fresh_invocation / agent_requested (L2).",
    toolDescription:
      "Required only for continue. " + Object.values(NEXT_CONTEXT_DECISION_GUIDANCE).join(" "),
    required: true,
  },
  {
    path: "worker_results",
    array: true,
    purpose: "Results of sub-agent / worker delegations.",
    when: "Only when work was actually delegated.",
    nature: "report",
    downstream: "Audit report; never auto-promoted.",
    toolDescription:
      "Only for delegated work. Include agentId only if known. Entries without valid outcomes are dropped.",
    reportOnly: true,
  },
  {
    path: "blocker",
    purpose: "A concrete description of what blocks the work.",
    when: "Only for blocked.",
    required: true,
    nature: "report",
    downstream: "Stop reason.",
    toolDescription: "Required only for blocked. Give a concrete reason in 1–500 UTF-16 code units after trimming.",
  },
];

const GUIDE_BY_PATH = new Map(GUIDES.map((guide) => [guide.path, guide]));

/** Includes decision-dependent requirements (next_context and blocker). */
export const REQUIRED_SELF_EVALUATION_FIELDS: ReadonlySet<string> = new Set(
  GUIDES.filter((guide) => guide.required === true).map((guide) => guide.path),
);

/** Minimal continuing and completed submissions. */
export const SUBMISSION_CONTINUE_BASE =
  '{"evaluation":{"decision":"continue","next_context":"same_invocation"}}';
export const SUBMISSION_STOP_BASE =
  '{"evaluation":{"decision":"complete"}}';

/** v4.0.3: array-valued evaluation paths, derived from the SAME field
 *  metadata the prompt, MCP schema and receipts read. Field accounting uses
 *  this set instead of a second hardcoded list. */
export const ARRAY_SELF_EVALUATION_FIELDS: ReadonlySet<string> = new Set(
  GUIDES.filter((guide) => guide.array === true).map((guide) => guide.path),
);

export function fieldGuide(path: string): FieldGuide | undefined {
  return GUIDE_BY_PATH.get(path);
}

export function fieldGuideDescription(path: string): string {
  return GUIDE_BY_PATH.get(path)?.toolDescription ?? "";
}


function openingItem(kind: OpeningItem["kind"], fields: Record<string, unknown>) {
  return {
    type: "object", additionalProperties: false, required: ["kind", ...Object.keys(fields)],
    properties: { kind: { const: kind }, ...fields },
  };
}

/** One model-facing patch shape. Only the text of a new note is required.
 * Dispatch keeps runtime validation and its actionable error messages. */
export function memoryPatchSchemaHint(
  variant: "evaluation" | "recovery" | "dream",
): Record<string, unknown> {
  const memoryId = { type: "string", pattern: LOOP_MEMORY_LIMITS.idPattern.source };
  const description = variant === "recovery"
    ? MEMORY_PATCH_GUIDANCE.recoveryDescription
    : variant === "dream"
      ? MEMORY_PATCH_GUIDANCE.dreamDescription
      : MEMORY_PATCH_GUIDANCE.evaluationDescription;
  return {
    type: "object",
    additionalProperties: true,
    description,
    properties: {
      upsert: {
        type: "array",
        description: MEMORY_ID_GUIDANCE,
        items: {
          type: "object",
          required: ["text"],
          additionalProperties: false,
          properties: {
            id: memoryId,
            text: { type: "string", pattern: "\\S", description: "Nonempty verbatim author text." },
            title: { type: ["string", "null"], pattern: "\\S", description: "Helps find a shelved note in the directory. Null clears." },
            sources: { type: "array", uniqueItems: true, items: { type: "string", pattern: "\\S" },
              description: "Exact visible input, observation or memory version refs. Omit to inherit, [] clears." },
          },
        },
      },
      ...(variant === "recovery" ? {} : {
        remove: { type: "array", uniqueItems: true, items: memoryId, description: "Current IDs to remove." },
        display: {
          description: "Set expanded=true to request repeated display as space permits. Set false to shelve without deleting.",
          type: "array", items: { type: "object", properties: {
            id: memoryId, expanded: { type: "boolean" },
          }, required: ["id", "expanded"], additionalProperties: false },
        },
        revisit: {
          description: "When a judgment needs rechecking, mark this text version for later review without expanding it. Reading section=revisit leaves marks in place. If earlierText is true, use mark.markedAt as versionRef to read the marked text.",
          type: "array", items: { type: "object", properties: {
            id: memoryId, op: { enum: ["mark", "clear"] },
          }, required: ["id", "op"], additionalProperties: false },
        },
        opening: {
          type: ["object", "null"], additionalProperties: false, required: ["scope", "items"],
          description: "Select material for a fresh conversation. This does not switch context. " +
            (variant === "evaluation" ? "For a shelved note needed next round regardless of context, use show_next. " : "") +
            "Null cancels. Example via topic=opening.",
          properties: {
            scope: {
              enum: [variant === "dream" ? "held" : "successor", "request"],
              description: (variant === "dream" ? "held covers this round, including retries." : "successor covers the next round on continue.") +
                " request follows the same active trusted request until the opening is confirmed.",
            },
            items: {
              type: "array", minItems: 1, uniqueItems: true, description: "Choose distinct references in priority order.",
              items: { oneOf: [
                openingItem("memory", { memoryId }),
                openingItem("input", { ref: { type: "string", description: "localRef from select=active." }, partId: { type: "string" } }),
                openingItem("observation", { ref: { type: "string" } }),
                openingItem("initial", { excerpt: INITIAL_EXCERPT_SCHEMA }),
              ] },
            },
          },
        },
        ...(variant === "evaluation" ? { show_next: {
          type: "array", uniqueItems: true, items: memoryId, description: "On continue, request these shelved IDs for the next round only, in either context mode.",
        } } : {}),
      }),
    },
    examples: [structuredClone(variant === "recovery"
      ? { upsert: MEMORY_PATCH_GUIDANCE.example.upsert }
      : MEMORY_PATCH_GUIDANCE.example)],
  };
}

/** Hash the exact stable field-meaning facts. Kept pure so a test can prove
 *  that a hint/limit change moves GUIDANCE_ID. */
export function computeGuidanceId(payload: unknown): string {
  return "g-" + createHash("sha256")
    .update(JSON.stringify(payload))
    .digest("hex")
    .slice(0, 16);
}

/** A fresh, JSON-safe copy of everything GUIDANCE_ID covers: the field guide
 *  facts, both shape hints (including their examples and generated limits),
 *  and the two base contract shapes. */
export function guidanceIdFacts(): Record<string, unknown> {
  return structuredClone({
    fields: [...GUIDES]
      .sort((left, right) =>
        left.path < right.path ? -1 : left.path > right.path ? 1 : 0)
      .map((guide) => ({
        path: guide.path,
        purpose: guide.purpose,
        when: guide.when,
        nature: guide.nature,
        downstream: guide.downstream,
        array: guide.array === true,
        reportOnly: guide.reportOnly === true,
        core: guide.core === true,
        required: guide.required === true,
        toolDescription: guide.toolDescription,
      })),
    memoryPatch: {
      descriptor: MEMORY_PATCH_GUIDANCE,
      evaluationHint: memoryPatchSchemaHint("evaluation"),
      recoveryHint: memoryPatchSchemaHint("recovery"),
      dreamHint: memoryPatchSchemaHint("dream"),
    },
    // v4.1.7: the dream tool's model-facing contract. The delivery choice is
    // part of the tool semantics, so changing it must move GUIDANCE_ID.
    nextActions: NEXT_ACTIONS,
    help: TOOL_HELP,
    dream: {
      toolDescription: DREAM_TOOL_DESCRIPTION,
      hosted: HOSTED_DREAM_GUIDANCE,
      delivery: DREAM_DELIVERY_GUIDANCE,
    },
    // v4.1.7: the lost-handle route is part of tool semantics now that the
    // dedicated view carries it.
    lostHandleRouting: LOST_HANDLE_ROUTING,
    continueBase: SUBMISSION_CONTINUE_BASE,
    stopBase: SUBMISSION_STOP_BASE,
  });
}

/** The stable id of the field-meaning table. It covers the
 *  normalized, path-sorted guide facts, both model-visible shape hints (with
 *  their limits/examples), and the base contract shapes; a semantic change to
 *  any of them tells the host to refresh tools/list. */
export const GUIDANCE_ID = computeGuidanceId(guidanceIdFacts());

/** The current SelfEvaluation + ExecutionReport paths, for a schema-sync test. */
export function allFieldGuidePaths(): string[] {
  return GUIDES.map((guide) => guide.path);
}

/** Optional fields have the same order at every prompt level. */
export function promptedFieldPaths(): string[] {
  return GUIDES.filter((guide) => !guide.core && !guide.required).map((guide) => guide.path);
}

/** The fresh-conversation (L2) submission contract: the minimal legal shapes,
 *  the optional fields, handoff guidance and the context decision. */
export function renderSelfEvalBlock(): string {
  return [
    "### LoopForge Evaluation",
    "",
    `Continuing: ${SUBMISSION_CONTINUE_BASE}`,
    `Complete: ${SUBMISSION_STOP_BASE}`,
    'Blocked: {"evaluation":{"decision":"blocked","blocker":"<specific reason>"}}',
    "Optional: put " + promptedFieldPaths().join(", ") +
      " inside evaluation → `loopforge_next` tool schema (tools/list)",
    "Use output_summary for the next round if it saves repeated work.",
    "Omit `memory_patch` when unchanged. " + LOOP_MEMORY_PROMPT_GUIDANCE,
    "`next_context` appears only while continuing. " +
      NEXT_CONTEXT_PROMPT_GUIDANCE,
  ].join("\n");
}

/** The continuing-invocation (L1/L0) submission contract: ONE line. The
 *  conversation already holds the fresh prompt's explanation, and the MCP
 *  instructions hold the routing rules, so only the call shape repeats. */
export function renderSubmitLine(): string {
  return "`loopforge_next` · inside evaluation use decision · " +
    "next_context only for continue · blocker only for blocked · → tools/list";
}

// ═══════════════════════════════════════════════════════════════════════════
// Submitted-field manifest (used by diagnostics/receipts)
// ═══════════════════════════════════════════════════════════════════════════

const TOP_LEVEL_KNOWN = new Set(
  GUIDES.map((guide) => guide.path.split(".")[0]),
);

/** The ATTEMPTED manifest: known paths present in the raw payload, in
 *  FIELD_ORDER. Presence means the key is an own property with a defined
 *  value; an explicit `null` is still an attempt (the normalizer diagnoses
 *  whether it survived). Unknown fields are NOT in the manifest; the
 *  diagnostic channel owns them. */
export function submittedFieldPaths(raw: Record<string, unknown>): string[] {
  const paths: string[] = [];
  for (const path of FIELD_ORDER) {
    if (Object.hasOwn(raw, path) && raw[path] !== undefined && TOP_LEVEL_KNOWN.has(path)) {
      paths.push(path);
    }
  }
  return paths;
}

export function unknownTopLevelFields(raw: Record<string, unknown>): string[] {
  return Object.keys(raw)
    .filter((key) => !TOP_LEVEL_KNOWN.has(key))
    .sort();
}
