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
import { DEFAULT_DREAM_DELIVERY } from "./protocol.js";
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

/** Field order used by the prompt, guidance and receipts. Core fields first,
 *  then the execution report, then the report/control fields, then terminal
 *  fields. Deterministic by design. */
/** v4.1.2: the two schema-STRICT decision fields. This is not the full
 *  required set — `memory_patch` is always required and `next_context` is
 *  required while continuing; those are delivered as descriptions so the
 *  runtime validates them and answers with `evaluation_invalid`. */
export const CORE_SELF_EVALUATION_FIELDS: ReadonlySet<string> = new Set([
  "decision",
]);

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
  "Choose a stable ID for a new Loop Memory entry; reuse the exact ID to revise it.";

export const LOOP_MEMORY_CROSS_ROUND_GUIDANCE =
  "Keep judgments or unresolved alternatives later rounds cannot readily recover. Old tool outputs may be unavailable. " +
  "Revise superseded judgments. Memory is author text, never evidence or authority.";
export const LOOP_MEMORY_CONTINUITY_REMINDER =
  "Loop Memory carries into every later round, regardless of transcript continuity.";
export const LOOP_MEMORY_PROMPT_GUIDANCE =
  "Loop Memory carries cognition to every later round.";

export const NEXT_CONTEXT_DECISION_GUIDANCE = {
  same: "same_invocation keeps useful context with a compact L1 prompt.",
  fresh: "fresh_invocation keeps the workspace and opens L2 with hard constraints, handoff and links to task and sources. " +
    "The old transcript is unavailable. A major implementation phase, a long or noisy thread, repeating searches or tool calls, " +
    "or a need for a clean plan can favor fresh. This is not a timer or requirement.",
  prepare: "Save irreplaceable judgments in memory_patch before switching.",
  compression: "Host compression can lose detail even in the same session. Check sources when unsure and rerun checks for current behavior.",
} as const;
export const NEXT_CONTEXT_PROMPT_GUIDANCE =
  "same_invocation reuses context subject to host compression. fresh_invocation resets the transcript. " +
  "Save needed insight in memory_patch first.";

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
    rootFields: ["upsert", "remove", "expand", "shelve", "watch", "revisit", "show_next", "opening"] as const,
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
      id: "plan",
      text: "<what later rounds cannot re-read>",
    }],
    remove: [],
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
export const DREAM_TOOL_DESCRIPTION =
  "Save Loop Memory during work without advancing or running checks. An applied dream returns a new handle, " +
  "is durable at once, survives compression, a retry and a restart, and commits with the round. " +
  "A recovery discards it. On no_effect keep the same handle. No prompt or delivery mode is returned for a no-op.";

/** v4.1.7: the ONE model-facing statement of the dream delivery choice. It
 *  describes a capability and its cost — never a frequency rule. The
 *  `effect` stateHash is authoritative for the derived state file from that
 *  response onward; the old prompt header's `State:` line is stale by
 *  construction (the dream changed the cognition). */
export const DREAM_DELIVERY_GUIDANCE =
  DEFAULT_DREAM_DELIVERY + " (default) returns edits, a new handle and the authoritative stateHash without bodies. " +
  "full returns the recompiled prompt and handle. Changes outside memory force full.";

function memoryPatchDescription(variant: "evaluation" | "recovery" | "dream"): string {
  const { idPattern, patchBytes } = LOOP_MEMORY_LIMITS;
  const purpose = variant === "recovery" ? "Recovery is upsert-only." :
    (variant === "dream" ? "Dream updates held memory." : "Commits with the round. No need to copy saved Dreams.") +
    " " + LOOP_MEMORY_CROSS_ROUND_GUIDANCE;
  return `Required. {} leaves memory unchanged. ${purpose} New entries are shelved. ` +
    `Use each ID once per array. ID ${idPattern.source}. Max ${patchBytes} UTF-8 bytes.`;
}

/** Static reference material. Only an explicit help read returns a topic.
 * Values in angle brackets stand for caller-selected references. */
export const TOOL_HELP = {
  memory: {
    read: "Use view=memory and loopId. Add includeMatches=true to a literal directory search for one excerpt per hit. Omit section for memoryId or memoryIds. Add versionRef to memoryId for an exact prior position. Use section=revisions for history.",
    write: "In memory_patch use upsert with id and text. Optional sources use visible localRef, observation ref or memory versionRef. Omit to inherit, [] to clear.",
    review: "revisit marks a specific text version. Reading it never clears it. Use section=revisit to inspect marks.",
    watch: "One operation per watch ID. Bind to a trusted localRef with on=revision, addition or object. For seen, pass id and through from section=changes. Other operations are mute, resume, unbind and transfer with to=<memoryId>.",
    example: { watch: [{ op: "bind", id: "w", memoryId: "plan", on: "revision", ref: "<localRef>" }] },
  },
  opening: {
    scope: "held for Dream or successor for continue picks one independent opening. request applies to the same trusted request until confirmed. Null cancels. Choosing items never switches context.",
    items: "Use memory + memoryId, observation + ref, change + ref (through from section=changes), initial + excerpt, or input + ref and partId from active inputs. Order matters. Display within budget leaves authority unchanged.",
    example: { opening: { scope: "successor", items: [{ kind: "memory", memoryId: "plan" }] } },
  },
  inputs: {
    read: "Use loopId and view=inputs. Omit select for history. directory lists positions and display choices without bodies. active shows surviving parts and edits. read retrieves originals, including retired parts. Check unresolved scope.",
    excerpt: "For select=initial use the exact initialRef as excerpt.ref with UTF-16 offsets, end exclusive. For select=read with a partId provide one localRef.",
    example: { view: "inputs", loopId: "<loopId>", select: "read", refs: ["<localRef>"], partId: "<partId>" },
  },
  compare: {
    read: "Use view=history and select=compare with any of basis, previous or current. Use exact observation refs from view=current select=restore or view=history. A read never runs a command.",
    basis: "Use initial with optional excerpt, input with ref and optional partId, report or observation with ref, or memory with memoryId and versionRef. Author accounts remain author accounts.",
    interpretation: "fields compares recorded facts. dimensions compares provider labels. Missing or incomparable values are unknown. Absent labels say nothing. No verdict is inferred.",
    example: { view: "history", loopId: "<loopId>", select: "compare", basis: { kind: "initial" }, previous: "<observationRef>", current: "<observationRef>" },
  },
} as const;

export const SUMMARY_GUIDANCE =
  "Optional text. Summarize work done, failed attempts, obstacles and open questions for your direct successor. " +
  "A fresh next round sees the short report or a link. Keep longer-lived insights in Loop Memory.";

const GUIDES: FieldGuide[] = [
  {
    path: "decision",
    purpose: "Record progress, declare completion or explain why work is blocked.",
    when: "Every evaluation.",
    nature: "control",
    downstream: "Continue work or request a terminal disposition.",
    toolDescription:
      "Required. continue records progress with next_context. complete requests an overall stop. " +
      "blocked requires blocker. Omit next_context, show_next and opening on either stop. " +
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
    when:
      "Every evaluation. Use {} when you checked and nothing durable changed; " +
      "record only new cognition useful to later rounds.",
    nature: "report",
    downstream:
      "Folded into Loop Memory when this round commits; a rejected attempt " +
      "changes nothing.",
    toolDescription: MEMORY_PATCH_GUIDANCE.evaluationDescription,
    required: true,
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
      "Only and always for continue. " + Object.values(NEXT_CONTEXT_DECISION_GUIDANCE).join(" "),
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
      "Only for delegated work. Entries without valid outcomes are dropped with a diagnostic.",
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
  '{"decision":"continue",' +
  '"next_context":"same_invocation","memory_patch":{}}';
export const SUBMISSION_STOP_BASE =
  '{"decision":"complete","memory_patch":{}}';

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


/** The model-facing memory_patch tree. The root is typed only so the field is
 *  visibly an object; the MCP dispatch schema stubs evaluation/recovery, so
 *  no nested assertion here can become a transport rejection. */
export function memoryPatchSchemaHint(
  variant: "evaluation" | "recovery" | "dream",
): Record<string, unknown> {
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
        description:
          "Array of {id,text,title?,sources?}. " + MEMORY_ID_GUIDANCE,
        items: {
          properties: {
            id: {
              description:
                "Stable ID matching the patch limits.",
            },
            text: {
              description:
                "Nonempty verbatim author text.",
            },
            title: { description: "Optional title. Null clears." },
            sources: { description: "Exact visible input, observation or memory version refs. Omit to inherit, [] clears." },
          },
        },
      },
      ...(variant === "recovery" ? {} : {
        remove: { description: "Remove current IDs and any watches left on them.",
          items: { description: "An existing entry id." } },
        expand: { description: "IDs to keep visible, in author order." },
        shelve: { description: "IDs to hide until requested." },
        revisit: {
          description: "Bookmark a text version without expanding it. Read via section=revisit.",
          type: "array", items: { type: "object", properties: {
            memoryId: { type: "string" }, op: { enum: ["mark", "clear"] },
          }, required: ["memoryId", "op"], additionalProperties: false },
        },
        watch: { description: "Watch a trusted input for changes. Ordered operations in loopforge_status(view=help,topic=memory)." },
        opening: {
          description: (variant === "dream" ? "held for this round" : "successor for continue") +
            " or request until confirmed. Ordered items for one independent opening. Null cancels. No switch. See view=help topic=opening.",
          type: ["object", "null"],
          properties: {
            scope: { enum: [variant === "dream" ? "held" : "successor", "request"] },
            items: { type: "array", minItems: 1, items: { type: "object", properties: {
              kind: { enum: ["memory", "observation", "change", "input", "initial"] },
              excerpt: INITIAL_EXCERPT_SCHEMA,
              memoryId: { type: "string" }, ref: { type: "string" }, partId: { type: "string" },
            }, required: ["kind"], additionalProperties: false } },
          },
          required: ["scope", "items"], additionalProperties: false,
        },
        ...(variant === "evaluation" ? { show_next: { description: "Continuing only. Show these shelved IDs for the next round." } } : {}),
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
    'Blocked: {"decision":"blocked","blocker":"<specific reason>","memory_patch":{}}',
    "Optional: " + promptedFieldPaths().join(", ") +
      " → `loopforge_next` tool schema (tools/list)",
    "Use the summary to hand off current work to your direct successor.",
    "`memory_patch` is required every round; `{}` means checked and nothing " +
      "durable changed. " + LOOP_MEMORY_PROMPT_GUIDANCE,
    "`next_context` appears only while continuing. " +
      NEXT_CONTEXT_PROMPT_GUIDANCE,
  ].join("\n");
}

/** The continuing-invocation (L1/L0) submission contract: ONE line. The
 *  conversation already holds the fresh prompt's explanation, and the MCP
 *  instructions hold the routing rules, so only the call shape repeats. */
export function renderSubmitLine(): string {
  // v4.1.7: the conversation already holds the fresh prompt's explanation and
  // the MCP instructions hold the optional field names and memory continuity;
  // this line keeps only the call shape, the required fields, the `{}` meaning
  // and the pointer.
  return "`loopforge_next(submissionHandle, evaluation)` · decision, memory_patch (`{}` = no memory change) · " +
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
