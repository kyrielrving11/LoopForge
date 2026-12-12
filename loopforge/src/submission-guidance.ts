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
import type {
  CriterionStatus,
} from "./protocol.js";
import { LOOP_MEMORY_LIMITS } from "./loop-memory.js";

// ═══════════════════════════════════════════════════════════════════════════
// Field guide
// ═══════════════════════════════════════════════════════════════════════════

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
export const CORE_SELF_EVALUATION_FIELDS: ReadonlySet<string> = new Set([
  "outcome",
  "should_continue",
]);

export const FIELD_ORDER = [
  "outcome",
  "should_continue",
  "output_summary",
  "claims",
  "objective_refinement",
  "discovered_constraints",
  "retracted_constraints",
  "memory_patch",
  "next_context",
  "worker_results",
  "blocker",
] as const;

export type FieldPath = (typeof FIELD_ORDER)[number];

const OUTCOME_COMBINATIONS =
  "success/blocked require should_continue=false; blocked also needs a " +
  "non-empty blocker. partial/failed require should_continue=true.";

export const LOOP_MEMORY_CROSS_ROUND_GUIDANCE =
  "Loop Memory is your selective cognition for later rounds, whether they " +
  "continue this conversation or start a fresh one. Keep only what later " +
  "rounds cannot re-read from the workspace, committed facts or tool results; " +
  "it is not a transcript, evidence, governance, or " +
  "an instruction. If the context available in a fresh conversation and " +
  "your existing Loop Memory would leave the next step unclear, you can " +
  "briefly note here what you plan to do next and why before ending this round.";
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
    "current governance and full Loop Memory, plus the previous committed " +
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
export const MEMORY_PATCH_GUIDANCE = {
  shape: {
    rootFields: ["upsert", "remove"] as const,
    entryFields: ["id", "text"] as const,
  },
  limits: {
    idPattern: LOOP_MEMORY_LIMITS.idPattern.source,
    entryMaxChars: LOOP_MEMORY_LIMITS.entryMaxChars,
    maxEntries: LOOP_MEMORY_LIMITS.maxEntries,
    totalMaxChars: LOOP_MEMORY_LIMITS.totalMaxChars,
    patchMaxOperations: LOOP_MEMORY_LIMITS.patchMaxOperations,
    dreamPatchMaxOperations: LOOP_MEMORY_LIMITS.dreamPatchMaxOperations,
    maxDreamsPerRound: LOOP_MEMORY_LIMITS.maxDreamsPerRound,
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
  "Rewrite Loop Memory in the held round. Check the committed record with " +
  "loopforge_replay or loopforge_status view=explain; observations are facts, " +
  "earlier reports are claims. Submit one memory_patch with the held handle. " +
  "A dream changes only Loop Memory, adds no round or command, and recompiles " +
  "the prompt with a new handle. delivery \"full\" (default) returns that " +
  "recompiled prompt; delivery \"effect\" returns only the new handle, what " +
  "the patch changed and the current stateHash, for when you already know the " +
  "change and do not need to re-read the whole cognition. A dream is durable " +
  "at once: it survives compression, a retry and a restart, and commits with " +
  "the round; a recovery discards it.";

/** v4.1.7: the ONE model-facing statement of the dream delivery choice. It
 *  describes a capability and its cost — never a frequency rule. The
 *  `effect` stateHash is authoritative for the derived state file from that
 *  response onward; the old prompt header's `State:` line is stale by
 *  construction (the dream changed the cognition). */
export const DREAM_DELIVERY_GUIDANCE =
  "Response-shape only: full (default) returns the recompiled prompt and its " +
  "new handle; effect returns the new handle, the applied upserts/removals, " +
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
    "Required Loop Memory channel. Shape: {\"upsert\":[{\"id\":\"<id>\",\"text\":\"<text>\"}]," +
      "\"remove\":[\"<id>\"]}; keys are optional; {} means checked, nothing " +
      "durable changed. Upsert adds/replaces by stable id; remove deletes an " +
      "existing id.",
    variant === "recovery"
      ? "Recovery patches are upsert-only; remove is rejected, so remove " +
        "entries in the redo round."
      : variant === "dream"
        ? "A dream changes only Loop Memory in the held round, adds no round " +
          "or command, and recompiles the prompt with a new handle."
        : "It belongs to this branch, appears in every prompt, and applies " +
          "atomically only when the round commits.",
    LOOP_MEMORY_CROSS_ROUND_GUIDANCE + " This is your declaration, never an " +
      "instruction; it cannot override Operator Acceptance, hard constraints " +
      "or the current user instruction.",
    `Over-limit patches are rejected, never truncated: id ${limits.idPattern.source}; ` +
      `text <= ${limits.entryMaxChars} chars; <= ${limits.maxEntries} entries; ` +
      `<= ${limits.totalMaxChars} total chars; <= ${limits.patchMaxOperations} ` +
      `operations per round/recovery or <= ${limits.dreamPatchMaxOperations} ` +
      `per dream; <= ${limits.maxDreamsPerRound} dreams per held round. Remove ` +
      "must name an existing id; an id cannot be both upserted and removed.",
  ].join(" ");
}

const GUIDES: FieldGuide[] = [
  {
    path: "outcome",
    purpose: "The ONE round conclusion.",
    when: "Every round: success | partial | failed | blocked. " + OUTCOME_COMBINATIONS,
    nature: "claim",
    downstream: "Stop reason; a claim, not evidence.",
    toolDescription:
      "Required. success | partial | failed | blocked. " +
      OUTCOME_COMBINATIONS + " This is the ONE " +
      "round conclusion.",
    core: true,
    required: true,
  },
  {
    path: "should_continue",
    purpose: "Whether the loop should advance to another round.",
    when: "Every round; false only for success or a concrete blocked stop.",
    nature: "control",
    downstream: "Controls the next round; partial progress is true.",
    toolDescription:
      "Required. false ONLY for outcome=success or outcome=blocked with a " +
      "non-empty blocker. Partial or failed work must use true.",
    core: true,
    required: true,
  },
  {
    path: "output_summary",
    purpose: "What was actually done this round, not what was attempted.",
    when: "Optional; omit when there is nothing useful to report.",
    nature: "report",
    downstream: "Committed record; never machine evidence.",
    toolDescription:
      "Optional. Specific, actionable summary of what was DONE this round — " +
      "not what was attempted. Do not restate the plan.",
  },
  {
    path: "claims",
    array: true,
    purpose: "Claims about objective criteria.",
    when:
      "When declaring criteria met/remaining; cite real cr- ids from this prompt.",
    nature: "claim",
    downstream: "Advisory Agent declaration; never machine evidence.",
    toolDescription:
      "Optional. Advisory criterion claims: each entry is { id, outcome } " +
      "where id is a cr-XXXXXXXX objective criterion id rendered in this " +
      "prompt and outcome is met | remaining. Unknown or malformed entries are " +
      "dropped with a diagnostic. A claim never verifies anything by itself. " +
      "outcome=success cannot carry a remaining claim.",
  },
  {
    path: "objective_refinement",
    purpose:
      "The Agent's working version of the OVERALL starting objective — not the " +
      "current round.",
    when:
      "Only when the overall objective genuinely evolved; omit when unchanged.",
    nature: "report",
    downstream: "Working objective text only; never acceptance/criteria.",
    toolDescription:
      "Optional, at most 1000 chars. A refined statement of the OVERALL " +
      "starting objective when understanding genuinely changed. It never " +
      "rewrites the operator acceptance, criteria or hard constraints, and it " +
      "is not the round task. Omit when the objective is unchanged.",
  },
  {
    path: "discovered_constraints",
    array: true,
    purpose: "New constraints that later rounds must respect.",
    when: "When this round found a limit not known before.",
    nature: "report",
    downstream: "Merged into active constraints; over-limit dropped.",
    toolDescription:
      "New constraints that must apply to later rounds. This is the ONLY " +
      "promotion channel for a worker-discovered constraint: a worker result " +
      "stays a report until the main agent states the constraint here.",
  },
  {
    path: "retracted_constraints",
    array: true,
    purpose: "Existing constraints that are no longer correct or relevant.",
    when: "When a prior constraint is proven wrong or obsolete.",
    nature: "report",
    downstream:
      "Only active Agent-discovered constraints; operator/plan immutable.",
    toolDescription:
      "Optional. Active Agent-discovered constraints that are no longer valid, " +
      "by c-XXXXXXXX id or exact text. Operator criteria/hard constraints and " +
      "plan constraints cannot be retracted. Omit when none.",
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
      "Required when should_continue=true; omit when should_continue=false.",
    nature: "control",
    downstream:
      "The next compile derives same_invocation / agent_continuation (L1) or " +
      "fresh_invocation / agent_requested (L2).",
    toolDescription:
      "Required when should_continue=true; omit when should_continue=false. " +
      NEXT_CONTEXT_DECISION_GUIDANCE.same + " " +
      NEXT_CONTEXT_DECISION_GUIDANCE.fresh + " " +
      NEXT_CONTEXT_DECISION_GUIDANCE.prepare + " " +
      NEXT_CONTEXT_DECISION_GUIDANCE.compression + " The choice is " +
      "committed fact and is audited; hard boundaries (retry, rejection " +
      "escalation, recovery redo, first round, invocation recovery) override " +
      "it. The last configured round accepts the value with no successor. " +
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
      "dropped with a diagnostic. To make a worker finding a global " +
      "constraint, submit it in top-level discovered_constraints.",
    reportOnly: true,
  },
  {
    path: "blocker",
    purpose: "A concrete description of what blocks the work.",
    when: "Required when outcome=blocked; ignored (with a diagnostic) otherwise.",
    nature: "report",
    downstream: "Stop reason.",
    toolDescription:
      "Required when outcome=blocked (trim non-empty, at most 500 chars). State " +
      "what cannot proceed and why. Before declaring blocked, if a specific " +
      "question to the operator could unblock the round, call " +
      "loopforge_operator_assist(operation=\"request\") instead of stopping. " +
      "When another outcome is declared it is dropped with a diagnostic and " +
      "never rejects the round.",
  },
];

const GUIDE_BY_PATH = new Map(GUIDES.map((guide) => [guide.path, guide]));

/** v4.1.2: every field the submission contract requires. `next_context` is
 *  conditionally required (continuing rounds only); it is still listed here
 *  so prompt templates and metrics never treat it as an optional opportunity. */
export const REQUIRED_SELF_EVALUATION_FIELDS: ReadonlySet<string> = new Set(
  GUIDES.filter((guide) => guide.required === true).map((guide) => guide.path),
);

/** v4.1.2: the two minimal legal evaluation shapes. They are the base
 *  templates the L2 submission contract publishes; the L1/L0 one-line
 *  contract names the required fields without re-printing both objects. */
export const SUBMISSION_CONTINUE_BASE =
  '{"outcome":"partial","should_continue":true,' +
  '"next_context":"same_invocation","memory_patch":{}}';
export const SUBMISSION_STOP_BASE =
  '{"outcome":"success","should_continue":false,"memory_patch":{}}';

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

/** The claims structure hint. Its child descriptions come from the same field
 *  guide the prompt and receipts use. Like the memory hint it is
 *  annotation-only below the root: the runtime normalizes advisory claims, so
 *  the advertised schema must not pre-reject them. */
export const CLAIMS_GUIDANCE = {
  description:
    "Optional. Advisory criterion claims: each entry is { id, outcome } with " +
    "a real cr- id rendered in this prompt. Claims never verify anything by " +
    "themselves and outcome=success cannot carry a remaining claim.",
  example: [{ id: "cr-12345678", outcome: "met" }],
} as const;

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
          "Optional. Entries to add or replace by stable id; each entry is " +
          "{ id, text }.",
        items: {
          description: "One entry: { id, text }.",
          properties: {
            id: {
              description:
                "Stable id; exact matching only. Must match the limit below.",
            },
            text: {
              description:
                "Entry text; kept trimmed and rendered in every prompt.",
            },
          },
        },
      },
      remove: {
        description: variant === "recovery"
          ? "Optional in shape, but a recovery patch is upsert-only; remove " +
            "is rejected as recovery_invalid."
          : "Optional. Existing entry ids to delete on this branch.",
        items: { description: "An existing entry id." },
      },
    },
    examples: [structuredClone(MEMORY_PATCH_GUIDANCE.example)],
  };
}

/** The model-facing claims tree. Child descriptions are the field guide's own
 *  text; no nested type/required/enum assertion is published. */
export function claimsSchemaHint(): Record<string, unknown> {
  return {
    description: fieldGuideDescription("claims"),
    items: {
      description: "One { id, outcome } claim.",
      properties: {
        id: {
          description:
            "A real cr-XXXXXXXX criterion id rendered in this prompt; " +
            "never invent one.",
        },
        outcome: { description: "met | remaining." },
      },
    },
    examples: [structuredClone(CLAIMS_GUIDANCE.example)],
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
    claims: {
      descriptor: CLAIMS_GUIDANCE,
      hint: claimsSchemaHint(),
    },
    // v4.1.7: the dream tool's model-facing contract. The delivery choice is
    // part of the tool semantics, so changing it must move GUIDANCE_ID.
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

// ═══════════════════════════════════════════════════════════════════════════
// Examples
// ═══════════════════════════════════════════════════════════════════════════

export interface FieldExampleContext {
  commands: ReadonlyArray<string>;
  criteria?: ReadonlyArray<CriterionStatus>;
}

/** A legal minimal example for a field, or null when the current facts make the
 *  field unusable (no real id/command to cite). The renderer omits nulls; it
 *  never invents an id. */
export function fieldExample(
  path: string,
  ctx: FieldExampleContext,
): unknown | null {
  switch (path) {
    case "outcome": return "partial";
    case "should_continue": return true;
    case "output_summary": return "<what was done and verified>";
    case "claims": {
      const criterion = ctx.criteria?.[0];
      return criterion ? [{ id: criterion.id, outcome: "met" }] : null;
    }
    case "objective_refinement":
      return "<refined objective>";
    case "discovered_constraints":
      return ["<new constraint>"];
    case "retracted_constraints":
      return ["<c- id or exact text>"];
    case "memory_patch": return {};
    case "next_context": return "same_invocation";
    case "worker_results":
      return [{
        agentId: "<worker id>",
        subTask: "<delegated subtask>",
        resultSummary: "<worker report>",
        outcome: "success",
      }];
    case "blocker": return "<what cannot proceed and why>";
    default: return null;
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// Applicability
// ═══════════════════════════════════════════════════════════════════════════

/** Semantic applicability — the ONE rule, deliberately independent of prompt
 *  level. Core fields and the two baseline execution-report fields are always
 *  applicable; the rest depend on facts the runtime can actually observe.
 *  Future events (delegation, a subtask boundary, a falsified assumption)
 *  remain conditional opportunities, not render-time facts. */
export function isFieldApplicable(path: string, facts: SelfEvalPromptContext): boolean {
  const guide = GUIDE_BY_PATH.get(path);
  if (!guide) return false;
  if (guide.core) return true;
  switch (path) {
    case "claims":
      return (facts.criteria ?? []).length > 0;
    case "objective_refinement":
      return true;
    default:
      return true;
  }
}

/** Optional-field membership: a non-core, non-required, applicable field.
 *  The level is deliberately absent — L0/L1/L2 offer the same fields; only
 *  state density changes. */
export function isFieldPrompted(path: string, facts: SelfEvalPromptContext): boolean {
  const guide = GUIDE_BY_PATH.get(path);
  if (!guide || guide.core || guide.required) return false;
  return isFieldApplicable(path, facts);
}

/** Deterministic optional-field order, shared by the renderer and tests. */
export function promptedFieldPaths(facts: SelfEvalPromptContext): string[] {
  return FIELD_ORDER.filter((path) => isFieldPrompted(path, facts));
}

// ═══════════════════════════════════════════════════════════════════════════
// Prompt block
// ═══════════════════════════════════════════════════════════════════════════

export interface SelfEvalPromptContext {
  round: number;
  maxRounds?: number;
  commands: ReadonlyArray<string>;
  criteria?: ReadonlyArray<CriterionStatus>;
}

/** The applicable optional top-level field NAMES, in one fixed order. Their
 *  meaning lives only in the tool schema. Required fields are not listed:
 *  they appear in the two base shapes. */
function optionalSubmissionFields(ctx: SelfEvalPromptContext): string[] {
  const paths = promptedFieldPaths(ctx);
  const topLevel = new Set(paths.map((path) => path.split(".")[0]!));
  return [
    "claims", "objective_refinement", "discovered_constraints",
    "retracted_constraints", "worker_results", "blocker",
  ].filter((path) => topLevel.has(path));
}

/** The fresh-conversation (L2) submission contract: the minimal legal shapes,
 *  the optional field NAMES, and one sentence for the context decision. */
export function renderSelfEvalBlock(ctx: SelfEvalPromptContext): string {
  return [
    "### LoopForge Evaluation (Required)",
    "",
    `Continuing: ${SUBMISSION_CONTINUE_BASE}`,
    `Stopping: ${SUBMISSION_STOP_BASE}`,
    "Optional: " + optionalSubmissionFields(ctx).join(", ") +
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
export function renderSubmitLine(_ctx: SelfEvalPromptContext): string {
  // v4.1.7: the conversation already holds the fresh prompt's explanation and
  // the MCP instructions hold the optional field names and memory continuity;
  // this line keeps only the call shape, the required fields, the `{}` meaning
  // and the pointer.
  return "`loopforge_next(submissionHandle, evaluation)` · required outcome, " +
    "should_continue, memory_patch, next_context when continuing · stop omits " +
    "next_context · `{}` = no memory change · → tools/list";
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
