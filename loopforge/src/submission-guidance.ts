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

import type {
  CriterionStatus,
} from "./protocol.js";

// ═══════════════════════════════════════════════════════════════════════════
// Field guide
// ═══════════════════════════════════════════════════════════════════════════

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
  /** One of the four strict core fields. */
  core?: boolean;
  /** 3.9.3: the ONLY marker of compact-checklist membership. The set is
   *  level-independent: L0/L1/L2 differ in state density, never in which
   *  evaluation fields they offer. Fields with dedicated sub-goal
   *  renderers leave this unset. */
  compact?: true;
  /** Deterministic order inside the compact checklist. */
  promptRank?: number;
}

/** Field order used by the prompt, guidance and receipts. Core fields first,
 *  then the execution report, then the report/control fields, then terminal
 *  fields. Deterministic by design. */
/** v4.1.1: THE two required evaluation fields. The MCP input schema, the
 *  prompt template and field accounting read this one set. */
export const CORE_SELF_EVALUATION_FIELDS: ReadonlySet<string> = new Set([
  "outcome",
  "should_continue",
]);

export const FIELD_ORDER = [
  "outcome",
  "should_continue",
  "output_summary",
  "execution_report.files_changed",
  "execution_report.claims",
  "objective_refinement",
  "discovered_constraints",
  "retracted_constraints",
  "memory_patch",
  "context_request",
  "worker_results",
  "gate_ids",
  "blocker",
  "no_change_reason",
] as const;

export type FieldPath = (typeof FIELD_ORDER)[number];

const OUTCOME_COMBINATIONS =
  "success/blocked require should_continue=false; blocked also needs a " +
  "non-empty blocker. partial/failed may continue or stop.";

const FILES_CHANGED_BOUNDARY =
  "Net content/type change from round start, including deletions; a commit " +
  "alone adds nothing. Include only tracked and non-ignored untracked paths.";

const GUIDES: FieldGuide[] = [
  {
    path: "outcome",
    purpose: "The ONE round conclusion.",
    when: "Every round: success | partial | failed | blocked. " + OUTCOME_COMBINATIONS,
    nature: "claim",
    downstream: "Stop/success trajectory; a claim, not evidence.",
    toolDescription:
      "Required. success | partial | failed | blocked. " +
      OUTCOME_COMBINATIONS + " This is the ONE " +
      "round conclusion.",
    core: true,
  },
  {
    path: "should_continue",
    purpose: "Whether the loop should advance to another round.",
    when: "Every round; false only when the whole task is complete or a stop is required.",
    nature: "control",
    downstream: "Controls the next round; partial progress is true.",
    toolDescription:
      "Required. false ONLY when the ENTIRE task is complete or a stop is " +
      "required. Partial progress = true.",
    core: true,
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
    core: true,
  },
  {
    path: "execution_report.files_changed",
    array: true,
    purpose:
      "The boundary net change: paths whose content or file type differs between " +
      "round preparation and this submission, including deleted paths.",
    when: "When the workspace changed. " + FILES_CHANGED_BOUNDARY,
    nature: "report",
    downstream: "Compared with machine boundary; not observation.",
    toolDescription: FILES_CHANGED_BOUNDARY,
    reportOnly: false,
  },
  {
    path: "execution_report.claims",
    array: true,
    purpose: "Claims about objective criteria.",
    when:
      "When declaring criteria met/remaining; cite real cr- ids from this prompt.",
    nature: "claim",
    compact: true,
    promptRank: 10,
    downstream: "Advisory only; only Operator-bound commands are machine facts.",
    toolDescription:
      "One claims channel. Each entry is { id, outcome } where id is a " +
      "cr-XXXXXXXX objective criterion id rendered in this prompt and outcome " +
      "is met | remaining. Claims are advisory: unknown or malformed entries " +
      "(including a stale rci- id) are dropped with a diagnostic. A claim " +
      "never verifies anything by itself — only the Operator's criterion " +
      "bindings produce machine facts.",
  },
  {
    path: "objective_refinement",
    purpose:
      "The Agent's working version of the OVERALL starting objective — not the " +
      "current round.",
    when:
      "Only when the overall objective genuinely evolved; omit when unchanged.",
    nature: "report",
    compact: true,
    promptRank: 15,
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
    compact: true,
    promptRank: 20,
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
      "When a plan, decision context, lesson or reminder should survive into " +
      "later rounds; omit when nothing durable changed.",
    nature: "report",
    downstream:
      "Folded into Loop Memory when this round commits; a rejected attempt " +
      "changes nothing.",
    toolDescription:
      "Optional. The ONE channel for your Loop Memory: upsert { id, text } " +
      "adds or replaces an entry by id; remove deletes an existing id. It " +
      "belongs to THIS loop's current branch, is rendered in every prompt, and " +
      "is applied atomically only when this round commits. Keep only what " +
      "future rounds cannot re-read from the workspace, committed facts or " +
      "tool results: plans, decision context, failure lessons, reminders. It " +
      "is your declaration, never an instruction, and cannot override Operator " +
      "Acceptance, hard constraints or the current user instruction. LoopForge " +
      "never reads, imports, exports or writes host memory (CLAUDE.md / " +
      "AGENTS.md or provider-native memory), and Loop Memory is never mirrored " +
      "into it. Limits (over-limit patches are rejected, never truncated): id " +
      "^[a-z0-9][a-z0-9._-]{0,63}$; text ≤ 1,000 chars; ≤ 32 entries; ≤ 12,000 " +
      "total chars; ≤ 16 operations per patch; remove must name an existing id, " +
      "and one id cannot be both upserted and removed in the same patch.",
  },
  {
    path: "context_request",
    purpose: "Ask for the NEXT round to start in a new model conversation.",
    when:
      "Only when the next round should start clean (should_continue=true); " +
      "omit to continue the current invocation.",
    nature: "control",
    downstream:
      "The next compile derives fresh_invocation / agent_requested (L2); " +
      "Loop Memory and governance carry over, the transcript does not.",
    toolDescription:
      "Optional. Set to \"fresh_invocation\" to have the NEXT round start in " +
      "a new model conversation (L2): Loop Memory, governance and the " +
      "workspace carry over; this transcript does not. Omit to continue the " +
      "current invocation (the default). Legal only with should_continue=true; " +
      "a stopping round that carries it is evaluation_invalid. The last " +
      "configured round accepts the request with no successor to consume it. " +
      "LoopForge never reads token counts, compression events, provider " +
      "summaries or cache state to make this boundary.",
  },
  {
    path: "worker_results",
    array: true,
    purpose: "Results of sub-agent / worker delegations.",
    when: "Only when work was actually delegated.",
    nature: "report",
    compact: true,
    promptRank: 50,
    downstream: "Audit report; never auto-promoted.",
    toolDescription:
      "Optional. Results of sub-agent / Worker delegations this round. Each " +
      "entry must declare an outcome. Entries without a valid outcome are " +
      "dropped with a diagnostic. To make a worker finding a global " +
      "constraint, submit it in top-level discovered_constraints.",
    reportOnly: true,
  },
  {
    path: "gate_ids",
    array: true,
    purpose: "Approved gate ids this round's work depended on.",
    when: "Only when the gate layer is enabled and an approval was obtained.",
    nature: "control",
    downstream: "Checked only when gate enabled.",
    toolDescription:
      "Optional. Approved loopforge_gate_check ids this round depended on. " +
      "Enforced only when policy.gate.enabled: a cited, unapproved gate rejects " +
      "the round. Without the gate layer this is saved but has no effect.",
  },
  {
    path: "blocker",
    purpose: "A concrete description of what blocks the work.",
    when: "Required when outcome=blocked; ignored (with a diagnostic) otherwise.",
    nature: "report",
    downstream: "Stop reason.",
    toolDescription:
      "Required when outcome=blocked (trim non-empty, at most 500 chars). State " +
      "what cannot proceed and why. When another outcome is declared it is " +
      "dropped with a diagnostic and never rejects the round.",
  },
  {
    path: "no_change_reason",
    purpose: "Why a success claim needs no workspace change.",
    when:
      "Only when no verification command is configured and no change was needed.",
    nature: "report",
    downstream: "Warn to info; never evidence.",
    toolDescription:
      "Optional. Reason for claiming success with no machine-verifiable change " +
      "(for example a documentation-only round). Honored only when no enabled " +
      "verification command is configured. Never excuses missing evidence.",
  },
];

const GUIDE_BY_PATH = new Map(GUIDES.map((guide) => [guide.path, guide]));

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
    case "execution_report.files_changed": return ["<path>"];
    case "execution_report.claims": {
      const criterion = ctx.criteria?.[0];
      return criterion ? [{ id: criterion.id, outcome: "met" }] : null;
    }
    case "objective_refinement":
      return "<refined objective>";
    case "discovered_constraints":
      return ["<new constraint>"];
    case "retracted_constraints":
      return ["<c- id or exact text>"];
    case "worker_results":
      return [{
        agentId: "<worker id>",
        subTask: "<delegated subtask>",
        resultSummary: "<worker report>",
        outcome: "success",
      }];
    case "gate_ids":
      return ["<approved gateId>"];
    case "blocker": return "<what cannot proceed and why>";
    case "no_change_reason": return "<why no change was needed>";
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
    case "execution_report.files_changed":
      return true;
    case "execution_report.claims":
      return (facts.criteria ?? []).length > 0;
    case "objective_refinement":
      return true;
    case "gate_ids":
      return facts.gateEnabled === true;
    case "no_change_reason":
      return facts.commands.length === 0;
    default:
      return true;
  }
}

/** Compact-checklist membership: the explicit `compact` marker plus semantic
 *  applicability. The level is deliberately absent — L0/L1/L2 offer the same
 *  evaluation fields; only state density changes. */
export function isFieldPrompted(path: string, facts: SelfEvalPromptContext): boolean {
  const guide = GUIDE_BY_PATH.get(path);
  if (!guide?.compact) return false;
  return isFieldApplicable(path, facts);
}

/** Deterministic compact-checklist order, shared by the renderer and tests. */
export function promptedFieldPaths(facts: SelfEvalPromptContext): string[] {
  return FIELD_ORDER
    .filter((path) => isFieldPrompted(path, facts))
    .sort((left, right) =>
      (GUIDE_BY_PATH.get(left)?.promptRank ?? Number.MAX_SAFE_INTEGER) -
      (GUIDE_BY_PATH.get(right)?.promptRank ?? Number.MAX_SAFE_INTEGER));
}

// ═══════════════════════════════════════════════════════════════════════════
// Prompt block
// ═══════════════════════════════════════════════════════════════════════════

export interface SelfEvalPromptContext {
  round: number;
  maxRounds?: number;
  commands: ReadonlyArray<string>;
  gateEnabled?: boolean;
  criteria?: ReadonlyArray<CriterionStatus>;
}

/** Render each optional event's existing `when` once beside its path. Full
 *  examples and effects stay in guidance; no second trigger text is maintained. */
function renderOptionalTriggers(ctx: SelfEvalPromptContext): string[] {
  const paths = promptedFieldPaths(ctx)
    .filter((path) => path !== "execution_report.claims");
  if (paths.length === 0) return [];
  return [
    "Optional event fields — only when the event happened; examples/effects " +
      "are in the `loopforge_next` tool schema:",
    ...paths.map((path) => `- ${GUIDE_BY_PATH.get(path)!.when} → \`${path}\``),
  ];
}

/** Render the minimal evaluation block appended to every prompt. The full
 *  field interface (when/example/effect) stays in the `loopforge_next` tool
 *  schema; this block is self-sufficient for the core fields and the
 *  execution report. */
export function renderSelfEvalBlock(ctx: SelfEvalPromptContext): string {
  const base = {
    outcome: "partial",
    should_continue: true,
  };
  const reportCtx: FieldExampleContext = {
    commands: ctx.commands,
    criteria: ctx.criteria ?? [],
  };
  const lines: string[] = [
    "### LoopForge Evaluation (Required)",
    "",
    "Base:",
    "```json",
    JSON.stringify(base),
    "```",
    `\`outcome\`: ${GUIDE_BY_PATH.get("outcome")!.when}`,
    "Execution report (when files changed or you claim items):",
    "```json",
    JSON.stringify({
      execution_report: {
        files_changed: fieldExample("execution_report.files_changed", reportCtx),
        claims: fieldExample("execution_report.claims", reportCtx) ?? [],
      },
    }),
    "```",
    `\`files_changed\`: ${fieldGuideDescription("execution_report.files_changed")}`,
  ];
  lines.push(...renderOptionalTriggers(ctx));
  lines.push(
    "Never invent an id; use only ids rendered here or in the tool schema.",
  );
  return lines.join("\n");
}

// ═══════════════════════════════════════════════════════════════════════════
// Submitted-field manifest (used by diagnostics/receipts)
// ═══════════════════════════════════════════════════════════════════════════

const TOP_LEVEL_KNOWN = new Set(
  GUIDES.map((guide) => guide.path.split(".")[0]),
);
const EXECUTION_REPORT_KNOWN = new Set(
  GUIDES
    .filter((guide) => guide.path.startsWith("execution_report."))
    .map((guide) => guide.path.slice("execution_report.".length)),
);

/** The ATTEMPTED manifest: known paths present in the raw payload, in
 *  FIELD_ORDER. Presence means the key is an own property with a defined
 *  value; an explicit `null` is still an attempt (the normalizer diagnoses
 *  whether it survived). Unknown fields are NOT in the manifest; the
 *  diagnostic channel owns them. */
export function submittedFieldPaths(raw: Record<string, unknown>): string[] {
  const paths: string[] = [];
  const report = raw.execution_report;
  const reportRecord =
    report && typeof report === "object" && !Array.isArray(report)
      ? report as Record<string, unknown>
      : null;
  for (const path of FIELD_ORDER) {
    if (path.startsWith("execution_report.")) {
      const key = path.slice("execution_report.".length);
      if (reportRecord &&
          Object.hasOwn(reportRecord, key) &&
          reportRecord[key] !== undefined &&
          EXECUTION_REPORT_KNOWN.has(key)) {
        paths.push(path);
      }
      continue;
    }
    if (Object.hasOwn(raw, path) && raw[path] !== undefined && TOP_LEVEL_KNOWN.has(path)) {
      paths.push(path);
    }
  }
  return paths;
}

export function unknownExecutionReportEntryFields(
  report: Record<string, unknown>,
): string[] {
  return Object.keys(report)
    .filter((key) => !EXECUTION_REPORT_KNOWN.has(key))
    .sort();
}

export function unknownExecutionReportFields(raw: Record<string, unknown>): string[] {
  const report = raw.execution_report;
  if (!report || typeof report !== "object" || Array.isArray(report)) return [];
  return unknownExecutionReportEntryFields(report as Record<string, unknown>);
}

export function unknownTopLevelFields(raw: Record<string, unknown>): string[] {
  return Object.keys(raw)
    .filter((key) => !TOP_LEVEL_KNOWN.has(key))
    .sort();
}
