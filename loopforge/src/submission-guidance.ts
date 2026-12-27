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
  "Loop Memory is your selective cognition for later rounds, whether they " +
  "continue this conversation or start fresh. Keep judgments later action " +
  "depends on and cannot readily recover. Old tool outputs may be unavailable. " +
  "Revise superseded judgments without losing distinctions that still matter. " +
  "If the next step would be unclear, you can briefly note it and why. " +
  "Memory is your declaration, never a transcript, instruction, evidence or governance.";
export const LOOP_MEMORY_CONTINUITY_REMINDER =
  "Loop Memory carries into every later round, regardless of transcript continuity.";
export const LOOP_MEMORY_PROMPT_GUIDANCE =
  "Loop Memory carries cognition to every later round.";

export const NEXT_CONTEXT_DECISION_GUIDANCE = {
  same:
    "same_invocation keeps this conversation's transcript, reasoning, and " +
    "tool context and uses a compact L1 prompt; choose it when that context is " +
    "still clear and useful.",
  fresh:
    "fresh_invocation starts a new conversation with an L2 prompt that restores " +
    "current governance, visible memory and a memory directory entry point, plus the previous committed " +
    "evidence posture when available; the same workspace remains available, " +
    "but the old transcript, tool outputs, and uncommitted reasoning do not " +
    "carry. Prefer it as a soft choice when crossing a major implementation " +
    "phase, when the transcript has become long or noisy, when compression may " +
    "have made earlier details unreliable, when you are repeating searches or " +
    "tool calls because the working thread is unclear, or when the next phase " +
    "needs a clean plan. It is not a timer or requirement; keep " +
    "same_invocation while the current thread remains clear and useful.",
  prepare:
    "Before choosing fresh, put useful judgments not recoverable from the " +
    "workspace or committed facts in memory_patch.",
  compression:
    "same_invocation does not guarantee an intact transcript: the host/provider " +
    "may compress it, and LoopForge cannot observe what was retained or choose " +
    "compression. If your next step depends on an earlier conclusion whose " +
    "basis is unclear, check the committed observations. If you need to " +
    "verify current behavior, rerun the relevant check and report the " +
    "result as a new observation.",
} as const;
export const NEXT_CONTEXT_PROMPT_GUIDANCE =
  "same_invocation reuses context; the host may compress it. fresh_invocation " +
  "resets transcript and restores governance + Loop Memory. Choose fresh for " +
  "a major phase change or a long/noisy thread; save needed insight in " +
  "memory_patch first.";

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
  "Save a fragile finding or unresolved alternative now without waiting for handoff. Pin sources per upsert using visible localRef, observation ref or memory versionRef. " +
  "Rewrite held Loop Memory with submissionHandle and memory_patch, without " +
  "a round or command. For committed memory operations use loopforge_replay " +
  "for IDs, loopforge_status(loopId, view=memory, memoryId) for current text. Add section=revisions for history. " +
  "Reports are claims, not observations. An applied dream returns a new handle " +
  "and is durable at once: it survives compression, a retry and a restart, " +
  "and commits with the round; a recovery discards it. On no_effect ({} or " +
  "unchanged fields), keep the same handle; no prompt is returned.";

/** v4.1.7: the ONE model-facing statement of the dream delivery choice. It
 *  describes a capability and its cost — never a frequency rule. The
 *  `effect` stateHash is authoritative for the derived state file from that
 *  response onward; the old prompt header's `State:` line is stale by
 *  construction (the dream changed the cognition). */
export const DREAM_DELIVERY_GUIDANCE =
  "Only when applied: full returns the recompiled prompt and its " +
  "new handle; effect (default) returns the updated handle, edits and review marks, " +
  "entry and character counts, dreams_this_round and the full stateHash — no " +
  "prompt or memory bodies. After effect, check the state file against that " +
  "stateHash, not the old State line. If the recompile changed anything " +
  "outside Loop Memory, LoopForge delivers full and names the fallback. " +
  "delivery never changes the transaction, prompt hash or cognition.";

function memoryPatchDescription(
  variant: "evaluation" | "recovery" | "dream",
): string {
  const limits = LOOP_MEMORY_LIMITS;
  return [
    "Required. {} means checked, nothing durable changed.",
    variant === "recovery"
      ? "Recovery is upsert-only. Delete entries in the redo round."
      : variant === "dream"
        ? "Only an applied dream recompiles the held prompt and changes the handle."
        : "Applied atomically on commit. Only a continuing evaluation may show_next shelved IDs.",
    LOOP_MEMORY_CROSS_ROUND_GUIDANCE,
    "You can preserve a counterexample or competing interpretations before reaching a conclusion. No need to copy a saved Dream.",
    "It cannot override Operator Acceptance, hard constraints or current user input.",
    "New entries are shelved. Read loopforge_status(loopId, view=memory) to discover and retrieve them.",
    `ID ${limits.idPattern.source}. Patch JSON limit ${limits.patchBytes} UTF-8 bytes. Use each ID once per array.`,
  ].join(" ");
}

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
    purpose: "Useful results, unsuccessful tests and open questions.",
    when: "Optional; omit when there is nothing useful to report.",
    nature: "report",
    downstream: "Committed record; never machine evidence.",
    toolDescription:
      "Optional historical report. Future rounds can look it up but do not automatically see it. Keep reusable findings or open doubts in Loop Memory.",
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
      "Required when decision=continue. Omit for complete and blocked. " +
      NEXT_CONTEXT_DECISION_GUIDANCE.same + " " +
      NEXT_CONTEXT_DECISION_GUIDANCE.fresh + " " +
      NEXT_CONTEXT_DECISION_GUIDANCE.prepare + " " +
      NEXT_CONTEXT_DECISION_GUIDANCE.compression + " The choice is " +
      "committed. Held retries, recovery, first round and host changes have separate boundaries. " +
      "LoopForge never reads token counts, compression events, provider " +
      "summaries or cache state to make this boundary.",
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
      "Optional. Results of sub-agent / Worker delegations this round. Each " +
      "entry must declare an outcome. Entries without a valid outcome are " +
      "dropped with a diagnostic. Record durable findings in memory.",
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
          "Optional. Entries: { id, text, title?, sources? }. " + MEMORY_ID_GUIDANCE,
        items: {
          description: "One entry: { id, text }.",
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
          description: "Optional author bookmark. Mark the current text for later review or clear the bookmark. No effect on completion or body visibility. See view=memory section=revisit.",
          type: "array", items: { type: "object", properties: {
            memoryId: { type: "string" }, op: { enum: ["mark", "clear"] },
          }, required: ["memoryId", "op"], additionalProperties: false },
        },
        watch: { description: "Ordered operations. {op:bind,id,memoryId,on:object|revision|addition,ref:trusted localRef}, {op:seen,id,through:checkpoint from changes}, {op:transfer,id,to:memoryId}, or {op:mute|resume|unbind,id}." },
        opening: {
          description: "Optional ordered refs for one independent opening. " +
            (variant === "dream" ? "held: this round." : "Continue only. successor: direct next round.") +
            " request: same trusted request until the first confirmed opening. Null cancels. Does not switch context. " +
            "Use {kind:memory,memoryId}, {kind:observation,ref}, {kind:change,ref} with through from view=memory section=changes, " +
            "{kind:initial,excerpt:{ref,start,end}} for original task offsets (UTF-16, end exclusive), " +
            "or {kind:input,ref,partId} with a surviving localRef and named part from view=inputs select=active. " +
            "An input opens in place for review within budget and retains its original scope.",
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
 *  the optional field NAMES, and one sentence for the context decision. */
export function renderSelfEvalBlock(): string {
  return [
    "### LoopForge Evaluation",
    "",
    `Continuing: ${SUBMISSION_CONTINUE_BASE}`,
    `Complete: ${SUBMISSION_STOP_BASE}`,
    'Blocked: {"decision":"blocked","blocker":"<specific reason>","memory_patch":{}}',
    "Optional: " + promptedFieldPaths().join(", ") +
      " → `loopforge_next` tool schema (tools/list)",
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
