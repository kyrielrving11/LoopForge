/** Canonical cognitive state used to render both prompts and state projections.
 *
 * The canonical state is data, not Markdown. Prompt and state-file renderers
 * consume the same value so they cannot silently drift apart.
 */

import { createHash } from "node:crypto";
import type {
  ConstraintMeta,
  CriterionStatus,
  EvidencePosture,
  RecurringFlag,
  LoopCompileRequest,
  LoopCompileResponse,
  LoopRoundResult,
  PromptContextMode,
  PromptContextReason,
  SubGoal,
  VerificationFlag,
} from "./protocol.js";
import {
  deriveCriterionId,
  deriveItemId,
  normalizeText,
  STABLE_ID_RE,
  unique,
  uniqueNormalized,
} from "./token-utils.js";
import { claimedMetCriteria, claimedRemainingCriteria } from "./self-eval.js";
import { getPolicy } from "./policy.js";
import type { CriterionVerificationBinding } from "./protocol.js";
import { deriveConfiguredCapability } from "./policy.js";
import type { ConfiguredCapability } from "./protocol.js";
import type { LoopMemoryView } from "./protocol.js";
import {
  emptyLoopMemoryView,
  formatLoopMemorySummary,
} from "./loop-memory.js";
import { isOpenQuestionId } from "./open-question.js";
import {
  MACHINE_EVIDENCE_AUTHORITY,
  formatEvidencePostureLines,
} from "./evidence-posture-view.js";
import { formatContextBoundaryLabel } from "./round-guidance.js";

/** v4.0.3: schema 7 adds the previous/retry evidence posture, explicitly split
 *  reported progress/issues/warnings, compile context and Working Memory
 *  source counts. v4.0.4: schema 8 records the renamed context vocabulary
 *  (`fresh_invocation`) in the derived declaration and stateHash. v4.0.5:
 *  schema 9 adds the optional `currentUserInstruction` projection; schema 10
 *  (v4.0.6) makes the objective the WORKING objective, falls back to it for
 *  the Current Task, and removes the Agent-reported test counts. The state
 *  file is regenerated every round; an older file is a stale view, not a
 *  legacy document to decode. */
export const CANONICAL_STATE_SCHEMA_VERSION = 11 as const;

/** v4.0.5: the ONE wording for "the host supplied no instruction". Prompt and
 *  state file both render it; neither infers an instruction from the old task
 *  or transcript. */
export const CURRENT_USER_INSTRUCTION_NOT_PROVIDED =
  "not provided for this invocation (the Objective and Current Task remain operative).";

/** v4.0.5: the protected section's fixed authority note. The instruction is
 *  invocation input; it never edits the loop's objective or acceptance. */
export const CURRENT_USER_INSTRUCTION_AUTHORITY =
  "Host-provided current user instruction for this invocation. It does not " +
  "rewrite the working Objective, Success Criteria or hard constraints. The " +
  "working Objective changes only through a committed `objective_refinement`; " +
  "changing Operator Acceptance requires a new loop.";

/** v3.7.1: Presentation view of sub-goals shared by prompts and the state
 *  file (one derivation, no second copy). Only ACTIVE items render as rows
 *  — pending/in_progress/blocked — ordered blocked → in_progress → pending
 *  (priority ascending, then most recently changed first) and trimmed to
 *  `cap`. done/canceled never render as items: they stay in the vault, in
 *  replay, and in these counts. */
export function activeSubGoalView(
  subGoals: SubGoal[],
  cap: number,
): {
  active: SubGoal[];
  activeTotal: number;
  done: number;
  canceled: number;
  total: number;
} {
  const rank = (s: SubGoal): number =>
    s.status === "blocked" ? 0 : s.status === "in_progress" ? 1 : 2;
  const active = subGoals
    .filter((s) => s.status !== "done" && s.status !== "canceled")
    .sort((a, b) =>
      rank(a) - rank(b) ||
      a.priority - b.priority ||
      b.status_changed_at_round - a.status_changed_at_round ||
      (a.id < b.id ? -1 : 1));
  return {
    active: active.slice(0, cap),
    activeTotal: active.length,
    done: subGoals.filter((s) => s.status === "done").length,
    canceled: subGoals.filter((s) => s.status === "canceled").length,
    total: subGoals.length,
  };
}

/** v3.9.4: the ONE active-constraint partition. `criteria` is the active
 *  success-criteria set; `hard` is the active hard set minus criteria;
 *  `other` is every remaining active constraint. The three groups are
 *  mutually exclusive and partition the active constraint texts that are
 *  rendered by the prompt/state file. */
export interface ActiveConstraintPartition {
  criteria: string[];
  hard: string[];
  other: string[];
}

export function partitionActiveConstraints(state: {
  successCriteria: ReadonlyArray<string>;
  hardConstraints: ReadonlyArray<string>;
  activeConstraints: ReadonlyArray<string>;
}): ActiveConstraintPartition {
  const criteriaKeys = new Set(state.successCriteria.map((text) => normalizeText(text)));
  const hardKeys = new Set(state.hardConstraints.map((text) => normalizeText(text)));
  const hard: string[] = [];
  const other: string[] = [];
  for (const text of state.activeConstraints) {
    const key = normalizeText(text);
    if (criteriaKeys.has(key)) continue;
    if (hardKeys.has(key)) hard.push(text);
    else other.push(text);
  }
  return { criteria: [...state.successCriteria], hard, other };
}

/** v4.1.1: the dual-axis row marker. A bound criterion shows its machine
 *  fact; an unbound criterion shows only the Agent claim axis. */
function criterionIcon(status: CriterionStatus | undefined): string {
  if (!status) return "❔";
  if (status.verify_with.length === 0) {
    if (status.agent_claim?.outcome === "met") return "🟡";
    if (status.agent_claim?.outcome === "remaining") return "⬜";
    return "❔";
  }
  switch (status.machine?.status) {
    case "verified": return "✅";
    case "insufficient": return "🟠";
    case "contradicted": return "⛔";
    default: return "⏳";
  }
}

/** v3.9.4/v4.1.1: the ONE criterion row renderer for the normative prompt
 *  section. It consumes the same `successCriteria`/`criterionStatuses` pair
 *  the state file uses and reports the exact ids it emitted so prompt
 *  coverage can prove them. */
export function formatCriterionRows(
  statuses: ReadonlyArray<CriterionStatus>,
  successCriteria: ReadonlyArray<string>,
): { lines: string[]; ids: string[] } {
  const byText = new Map(
    statuses.map((status) => [normalizeText(status.text), status] as const),
  );
  const seen = new Set<string>();
  const lines: string[] = [];
  const ids: string[] = [];
  for (const text of successCriteria) {
    const status = byText.get(normalizeText(text));
    const id = status?.id ?? deriveCriterionId(text);
    if (seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
    const parts: string[] = [];
    if (status && status.verify_with.length > 0) {
      parts.push(`bound: ${status.verify_with.join(", ")}`);
      parts.push(status.machine
        ? `machine: ${status.machine.status} @R${status.machine.round}`
        : "machine: not evaluated yet");
    } else {
      parts.push("unbound");
    }
    parts.push(status?.agent_claim
      ? `claim: ${status.agent_claim.outcome} @R${status.agent_claim.round}`
      : "claim: none");
    lines.push(
      `- ${criterionIcon(status)} [\`${id}\`] ${text} — ${parts.join(" · ")}`,
    );
  }
  if (lines.length > 0) {
    lines.push(
      "> ✅ bound + verified · 🟠 insufficient · ⛔ contradicted · " +
      "⏳ bound, no observation yet · 🟡 Agent claim met · " +
      "⬜ Agent-reported remaining · ❔ unknown/unbound",
    );
  }
  return { lines, ids };
}

/** v3.9.4: the ONE active-sub-goal formatter shared by the prompt and the
 *  state file. Rows past `cap` lose their descriptions but NEVER their ids:
 *  the overflow line lists every remaining `sg-*`. */
export function formatActiveSubGoals(
  subGoals: ReadonlyArray<SubGoal>,
  round: number,
  cap: number = getPolicy().evolution.max_active_subgoals,
): { lines: string[]; ids: string[] } {
  const view = activeSubGoalView([...subGoals], Number.POSITIVE_INFINITY);
  const visible = view.active;
  const shown = visible.slice(0, Math.max(0, cap));
  const hidden = visible.slice(shown.length);
  const lines: string[] = [];
  for (const sg of shown) {
    const statusIcon =
      sg.status === "in_progress" ? "🔄" :
      sg.status === "blocked" ? "🚫" : "⏳";
    const stale = sg.status === "pending" &&
      round - sg.declared_at_round >= 10 ? " ⚠️ stale" : "";
    const detail = sg.status === "in_progress"
      ? ` (since R${sg.status_changed_at_round})`
      : sg.status === "pending"
      ? ` (since R${sg.declared_at_round})`
      : ` (blocked R${sg.status_changed_at_round})`;
    lines.push(`- ${statusIcon} [\`${sg.id}\`] ${sg.description}${detail}${stale}`);
  }
  if (hidden.length > 0) {
    lines.push(
      `- also active (ids only): ${hidden.map((sg) => `\`${sg.id}\``).join(", ")}`,
    );
  }
  lines.push(
    `> ${view.total} total · ${view.activeTotal} active · ` +
    `${view.done} done · ${view.canceled} canceled`,
  );
  return { lines, ids: visible.map((sg) => sg.id) };
}

/** v3.3/v3.9.7: provider-neutral machine progress over the last committed
 *  rounds. Display-only companion to the stall signal. Optional: absent for
 *  an incomplete window or when no progress provider participated. */
export interface MachineStatus {
  windowRounds: number;
  machineProgress: "changed" | "unchanged" | "unknown" | "not_applicable";
  changedRounds: number;
  providers: string[];
}

export interface CanonicalLoopState {
  schemaVersion: typeof CANONICAL_STATE_SCHEMA_VERSION;
  loopId: string;
  round: number;
  maxRounds: number;
  goalId: string;
  objective: string;
  currentTask: string;
  /** v4.0.5: the trimmed host-provided user instruction for this invocation.
   *  Conditional presence keeps state hashes unchanged when none was given.
   *  It is invocation input, never loop identity: it does not rewrite the
   *  objective, criteria, constraints or goal. */
  currentUserInstruction?: string;
  successCriteria: string[];
  hardConstraints: string[];
  activeConstraints: string[];
  retiredConstraints: string[];
  /** v2.3: Per-constraint lifecycle metadata. */
  constraintMetadata: ConstraintMeta[];
  /** v4.1.1: the committed Loop Memory projection. ALWAYS present (an empty
   *  view on a first round), because every prompt renders it; it is a derived
   *  projection, never a second factual source and never persisted as its own
   *  store. */
  loopMemory: LoopMemoryView;
  /** Current retry's enforcement notice. A protected protocol fact for the
   *  next prompt, not a committed history field. */
  rejectionNotice: string | null;
  /** Committed rollback recovery brief, present only in a recovery window.
   *  Derived from the pending directive; prompt and state file share it. */
  recoveryBrief?: string[];
  /** v4.0.3: the previous committed evaluation's evidence posture. The prompt
   *  and state file render it as Machine Evidence; it is never re-derived. */
  previousEvidencePosture?: EvidencePosture;
  /** v4.0.3: a fresh retry's transient posture (not committed). Rendered only
   *  as "rejected attempt (not committed)". */
  retryEvidencePosture?: EvidencePosture;
  /** v4.0.3: Agent-reported blockers (`blocker` + constraint violations).
   *  Explicitly distinct from compiler warnings. */
  reportedIssues: string[];
  /** v4.0.3: compiler warnings — machine/compile facts, not Agent reports. */
  warnings: string[];
  verificationFlags: VerificationFlag[];
  /** v2.2: Structured sub-goals with compiler-managed lifecycle. */
  subGoals: SubGoal[];
  /** v3.2: Derived per-criterion status (goal → criteria → evidence view). */
  criterionStatuses: CriterionStatus[];
  /** v3.8.1: THE repeated-fact list (see RecurringFlag). One derivation
   *  replaces the former Lessons list and the rolling summary's
   *  "recurring_issues" window; renderers filter it. */
  recurringFlags: RecurringFlag[];
  stateFilePath: string;
  /** v4.0.3: Agent-reported progress. Every field is a claim; the Machine
   *  Evidence section is the machine side. */
  reportedProgress: {
    criteriaMet: string[];
    criteriaRemaining: string[];
    /** The same claim set, named for the state-file "remaining" section. */
    agentReportedRemaining: string[];
    filesChanged: string[];
  };
  /** v4.0.3: stable `oq-` ids the last committed round reported as resolved.
   *  Agent report — display only; Working Memory removes the matching open
   *  questions. Bounded at render time. */
  resolvedOpenQuestionIds?: string[];
  /** v4.0.3: the compile/transport context. Attempt is derived context, not a
   *  committed fact. */
  context?: {
    round: number;
    attempt: number;
    mode: PromptContextMode;
    reason: PromptContextReason;
    /** v4.1.1 (D5): the round this invocation began at; `<= round`. */
    invocationStartRound: number;
  };
  /** v3.3: Machine git-motion cross-check for the progress dashboard.
   *  Conditional presence: absent when no committed git snapshots exist. */
  machineStatus?: MachineStatus;
  /** v4.1.1: the immutable Operator criterion bindings and their frozen
   *  command hashes. Conditional presence keeps first-round hashes stable. */
  criterionBindings?: CriterionVerificationBinding[];
  boundCommandHashes?: Record<string, string>;
  /** v3.8: The static verification capability (policy-derived). Unconditional:
   *  it is part of the round's verification context, so every state hash
   *  changes once, deliberately. */
  capability: ConfiguredCapability;
}

// unique() imported from token-utils.ts

/** Deterministic JSON serialization used by state and prompt hashes. */
export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(",")}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  return `{${keys.map((key) =>
    `${JSON.stringify(key)}:${stableStringify(record[key])}`,
  ).join(",")}}`;
}

export function hashCanonicalState(state: CanonicalLoopState): string {
  return createHash("sha256").update(stableStringify(state)).digest("hex");
}

/** v3.8.1: how many recurring flags the state file lists before folding the
 *  rest into a count. The prompt keeps its own, smaller cap (Active Warnings)
 *  over a different slice of the same list. */
const RECURRING_RENDER_CAP = 8;

/** v3.8.1: the state file's recurring slice — only facts that actually
 *  RECURRED (present in >= 2 rounds). The prompt shows the recent tail
 *  instead; both read the same `RecurringFlag` list. */
function recurringOnly(flags: RecurringFlag[]): RecurringFlag[] {
  return flags.filter((flag) => flag.rounds.length >= 2);
}

function addList(lines: string[], title: string, values: string[]): void {
  if (values.length === 0) return;
  lines.push(`## ${title}`, "");
  for (const value of values) lines.push(`- ${value}`);
  lines.push("");
}

/** v2.11: Derive a stable 8-char hex ID from text using SHA-256.
 *  Same hash strategy as computeGoalTextHash in loop-compiler.ts. */

/** v2.11: Render a list with ID prefixes. Each item gets a
 *  [prefix-XXXXXXXX] tag derived from its text hash. Items that already look
 *  like IDs (e.g. "cr-a3f2b1c0") are rendered as-is.
 *  v3.8.1: IDs are always rendered — the `constraint_id_enabled` escape hatch
 *  was deleted (it never switched the MATCHING strategy, only the rendering,
 *  so it could only ever produce a prompt whose items the agent could not
 *  name). */
function addListWithIds(
  lines: string[],
  title: string,
  values: string[],
  prefix: string,
): void {
  if (values.length === 0) return;
  lines.push(`## ${title}`, "");
  for (const value of values) {
    const trimmed = value.trim();
    if (!trimmed) continue;
    // If the value is already an ID, render it as-is
    if (STABLE_ID_RE.test(trimmed)) {
      lines.push(`- [\`${trimmed}\`] ${trimmed}`);
    } else {
      lines.push(`- [\`${prefix}-${deriveItemId(trimmed)}\`] ${trimmed}`);
    }
  }
  lines.push("");
}

/** v3.3.1: Identity-aware variant of addListWithIds for the merged active
 *  constraint set (hard/plan/criteria/discovered texts together). Each
 *  item's ID comes from constraint metadata — criteria texts keep their
 *  cr-XXXXXXXX identity, matching the Success Criteria section and the
 *  verification gate's ID-first criterion matching. Keeps the state file in
 *  the same identity namespace as the prompts (module contract: both
 *  renderers cannot drift apart). */
function addListWithIdentities(
  lines: string[],
  title: string,
  values: string[],
  metadata: ConstraintMeta[],
): void {
  if (values.length === 0) return;
  const metaByText = new Map(metadata.map((meta) => [meta.text, meta]));
  lines.push(`## ${title}`, "");
  for (const value of values) {
    const trimmed = value.trim();
    if (!trimmed) continue;
    const meta = metaByText.get(trimmed);
    if (STABLE_ID_RE.test(trimmed)) {
      lines.push(`- [\`${trimmed}\`] ${trimmed}`);
    } else {
      const id = meta?.id ?? `c-${deriveItemId(trimmed)}`;
      const provenance = constraintProvenanceLabel(meta);
      lines.push(`- [\`${id}\`] ${trimmed}${provenance}`);
    }
  }
  lines.push("");
}

/** v3.9.7: the ONE constraint provenance label shared by the state file and
 *  the prompt. A discovered/preserved constraint is an Agent report, never a
 *  machine-verified fact. */
export function constraintProvenanceLabel(meta: ConstraintMeta | undefined): string {
  if (!meta) return "";
  const round = meta.source_round !== undefined && meta.source_round >= 1
    ? ` R${meta.source_round}`
    : "";
  switch (meta.source) {
    case "discovered":
      return ` (Agent-declared${round}; report, not machine-verified)`;
    case "preserved":
      return ` (Agent discovery preserved by rollback${round}; report)`;
    case "plan":
      return ` (plan/carried${round})`;
    case "unrecorded":
      return " (origin not recorded in committed rounds)";
    default:
      return "";
  }
}

/** v3.8.1: the one-line phase position — which phase the loop is in, and how
 *  far the next boundary is.
 *
 *  This is all that survives of v3.3's "roadmap": of its four lines, three
 *  (met/remaining criteria with ids, sub-goal activity) were already rendered
 *  in full by the sections that own them. Returns "" when no milestone exists,
 *  so the caller renders no section at all — bare position is already in the
 *  prompt header.
 *
 *  Shared by the state-file and prompt renderers so they cannot drift apart
// ═══════════════════════════════════════════════════════════════════════════
// v3.3.1: Shared presentation atoms
// ═══════════════════════════════════════════════════════════════════════════

// ═══════════════════════════════════════════════════════════════════════════
// State-file tiering (v3.7.1)
// ═══════════════════════════════════════════════════════════════════════════

/** v3.7.1: every state-file section belongs to one of three conceptual
 *  tiers. Deterministic static map — the renderer never reorders content,
 *  it only groups and demotes the headings. Unknown titles default to
 *  Recent so a future section can never silently disappear. */
type StateTier = "Current" | "Recent" | "Historical Summary";

const STATE_SECTION_TIER: Record<string, StateTier> = {
  // Current — what the next round must hold in working memory.
  "Loop Objective": "Current",
  "Current Task": "Current",
  "Current User Instruction": "Current",
  "Success Criteria": "Current",
  "Hard Constraints": "Current",
  "Active Constraints": "Current",
  // v4.0.3: Agent-reported blockers and remaining claims are one report
  // surface; compile warnings are a separate machine/compile surface.
  "Agent-Reported Blockers": "Current",
  "Agent-Reported Remaining Criteria": "Current",
  "Agent-Reported Resolutions": "Recent",
  "Sub-Goal Dashboard": "Current",
  // v3.8.1: the one-line phase position (the only fact the deleted Roadmap
  // section carried that no other section renders). It is orientation for the
  // NEXT round, so it belongs with the working-memory tier — and it must be
  // listed here at all: an unlisted title is not a heading, so `## Phase` was
  // absorbed into whatever section happened to precede it (its body even kept
  // a raw `## ` line) and inherited that section's tier.
  // Recent — this round's boundary facts (and, in a recovery window, the
  // derived Recovery Brief injected at the top of this tier).
  "Progress Dashboard": "Recent",
  Verification: "Recent",
  // v4.0.3: the retry/governance facts and machine evidence live next to the
  // round boundary they describe.
  "Retry Requirements": "Recent",
  "Compile Warnings": "Recent",
  "Machine Evidence": "Recent",
  "Rejected Attempt Evidence": "Recent",
  // v4.0.2: bounded committed working memory. It replaces the former
  // Corrections/Discoveries sections; discovered constraints remain visible
  // through active-constraint provenance.
  "Loop Memory": "Recent",
  // Historical Summary — the loop's memory skeleton, kept under existing
  // milestone/window caps.
  "Goal → Criteria": "Historical Summary",
  "Recurring Flags": "Historical Summary",
  "Retired Constraints": "Historical Summary",
};

const STATE_TIER_ORDER: StateTier[] = ["Current", "Recent", "Historical Summary"];

/** Options that vary per render: the retry attempt (single version of the
 *  file across attempts is impossible — the attempt IS part of the derived
 *  view) and the recovery-window Recovery Brief lines (W5, present only
 *  while a committed Agent recovery directive is the current round's record). */
export interface StateFileRenderOptions {
  attempt?: number;
  recoveryBrief?: string[];
  /** v4.0.3: compile context when the caller built the state without one. */
  context?: CanonicalLoopState["context"];
}

/** Human/Agent-readable materialized view. It is always reproducible from the
 *  canonical state and is never consulted as transaction truth.
 *
 *  v3.8.1: this is where the diagnostics live — the progress dashboard, the
 *  criterion list, round stats, the FULL recurring-flag history and the phase
 *  history. The prompt carries only what the next round needs. */
export function renderCanonicalStateMarkdown(
  state: CanonicalLoopState,
  options?: StateFileRenderOptions,
): string {
  const context = state.context ?? options?.context;
  const preamble = [
    `# LoopForge State — ${state.loopId}`,
    "",
    `**Schema**: ${state.schemaVersion}`,
    `**Round**: ${state.round}/${state.maxRounds}`,
    `**Goal ID**: ${state.goalId}`,
    ...(state.currentUserInstruction
      ? []
      : [`**Current user instruction**: ${CURRENT_USER_INSTRUCTION_NOT_PROVIDED}`]),
    ...(context
      ? [
          `**Context**: ${formatContextBoundaryLabel(
            context.mode,
            context.reason,
            { recoveryBoundary: (state.recoveryBrief?.length ?? 0) > 0 },
          )}, attempt ${context.attempt}`,
        ]
      : []),
    "**Derived**: true",
    `**Source**: round ${state.round} (attempt ${context?.attempt ?? options?.attempt ?? 1})`,
    "**Authority**: committed typed rounds are the factual source; this file is a derived view.",
    "**Round commit**: a LoopForge round commit is not a Git commit; it does not verify every workspace change.",
    "**Evidence**: machine evidence = providers, command observations and Operator-bound acceptance facts. Agent reports = outcome/files/claims.",
    "**Loop memory**: summary only in this derived reference; the body renders in every prompt.",
    `**State hash**: ${hashCanonicalState(state).slice(0, 12)}`,
    "",
  ];
  const sections = flatStateSections(state);
  const recoveryBrief = state.recoveryBrief ?? options?.recoveryBrief;
  if (recoveryBrief && recoveryBrief.length > 0) {
    sections.unshift({ title: "Recovery Brief", body: recoveryBrief });
  }
  const byTier = new Map<StateTier, Array<{ title: string; body: string[] }>>();
  for (const tier of STATE_TIER_ORDER) byTier.set(tier, []);
  for (const section of sections) {
    const tier = STATE_SECTION_TIER[section.title] ?? "Recent";
    byTier.get(tier)!.push(section);
  }
  const out: string[] = [...preamble];
  for (const tier of STATE_TIER_ORDER) {
    const tierSections = byTier.get(tier)!;
    if (tierSections.length === 0) continue;
    out.push(`## ${tier}`, "");
    for (const section of tierSections) {
      out.push(`### ${section.title}`, "");
      for (const line of section.body) out.push(line);
      out.push("");
    }
  }
  return out.join("\n").trimEnd() + "\n";
}

/** Render the flat section list (title + body) that the tier wrapper
 *  groups. Each builder keeps its original heading text; only the heading
 *  level is demoted by the wrapper. */
function flatStateSections(state: CanonicalLoopState): Array<{ title: string; body: string[] }> {
  const lines: string[] = [];
  lines.push(
    "## Loop Objective", "", state.objective, "",
    "## Current Task", "", state.currentTask,
  );
  // The host's invocation instruction renders as its own section only when
  // it is not already visible in Current Task or Objective.
  if (state.currentUserInstruction &&
      state.currentUserInstruction !== state.currentTask.trim() &&
      state.currentUserInstruction !== state.objective.trim()) {
    lines.push(
      "## Current User Instruction", "",
      state.currentUserInstruction, "",
      `> ${CURRENT_USER_INSTRUCTION_AUTHORITY}`,
    );
  }
  // v2.11: Success Criteria and Constraints render with stable IDs for exact
  // agent matching. v3.9.4: the three groups are the SAME mutually exclusive
  // partition the prompt uses, so one text never appears with two prefixes.
  const constraintPartition = partitionActiveConstraints(state);
  addListWithIds(lines, "Success Criteria", constraintPartition.criteria, "cr");
  addListWithIdentities(lines, "Hard Constraints", constraintPartition.hard, state.constraintMetadata);
  addListWithIdentities(lines, "Active Constraints", constraintPartition.other, state.constraintMetadata);
  if (state.rejectionNotice) {
    lines.push("## Retry Requirements", "", state.rejectionNotice.trim(), "");
  }
  addList(lines, "Compile Warnings", state.warnings);
  if (state.previousEvidencePosture) {
    lines.push(
      "## Machine Evidence", "",
      ...formatEvidencePostureLines(state.previousEvidencePosture),
      "",
      `> ${MACHINE_EVIDENCE_AUTHORITY}`,
      "",
    );
  }
  if (state.retryEvidencePosture) {
    lines.push(
      "## Rejected Attempt Evidence", "",
      "> Not committed; it exists only for the current retry.",
      "",
      ...formatEvidencePostureLines(state.retryEvidencePosture),
      "",
    );
  }
  // v4.1.1: the state file is a derived reference, not the memory channel.
  // It carries the Loop Memory SUMMARY only; the body belongs to the prompt.
  lines.push(
    "## Loop Memory",
    "",
    formatLoopMemorySummary(state.loopMemory),
    "",
  );
  const reported = state.reportedProgress;
  const posture = state.previousEvidencePosture;
  if (
    reported.criteriaMet.length > 0 ||
    reported.criteriaRemaining.length > 0 ||
    reported.filesChanged.length > 0 ||
    state.machineStatus !== undefined ||
    posture !== undefined
  ) {
    const total = reported.criteriaMet.length + reported.criteriaRemaining.length;
    lines.push("## Progress Dashboard", "");
    if (total > 0) {
      lines.push(`**Agent-reported criteria**: ${reported.criteriaMet.length}/${total}`);
    }
    if (state.criterionStatuses.length > 0) {
      const bound = state.criterionStatuses.filter(
        (criterion) => criterion.verify_with.length > 0);
      const verifiedCount = bound.filter(
        (criterion) => criterion.machine?.status === "verified").length;
      lines.push(
        `**Machine-verified bound criteria**: ${verifiedCount}/${bound.length}` +
        ` (${state.criterionStatuses.length} criteria total)`,
      );
    }
    if (reported.filesChanged.length > 0) {
      lines.push("", "**Agent-reported files**:");
      for (const file of reported.filesChanged) lines.push(`- ${file}`);
    }
    if (posture) {
      const observed = posture.workspace.status === "observed"
        ? `${posture.workspace.changedPathCount}`
        : posture.workspace.status === "unknown" ? "unknown" : "not applicable";
      lines.push(`**Observed changes (last committed round)**: ${observed}`);
      lines.push(
        `**Files reconciliation**: ${posture.files?.reconciliation ?? "not_applicable"}`,
      );
    }
    // v3.3: machine side of the comparison — git motion over committed rounds
    // (v3.6: the object always carries definite values — no "unavailable" arm).
    if (state.machineStatus) {
      const ms = state.machineStatus;
      const providers = ms.providers.length > 0
        ? ` (providers: ${ms.providers.join(", ")})`
        : "";
      const progress = ms.machineProgress === "changed"
        ? `changes observed in ${ms.changedRounds}/${ms.windowRounds} recent committed rounds${providers}`
        : ms.machineProgress === "unknown"
          ? `not observable in the last ${ms.windowRounds} committed rounds${providers}`
          : `no machine-observed progress in the last ${ms.windowRounds} committed rounds${providers}`;
      lines.push(`**Machine progress**: ${progress}`);
    }
    lines.push("");
  }
  // v3.2: Goal → criteria → evidence vertical view. IDs are always rendered.
  if (state.criterionStatuses.length > 0) {
    lines.push("## Goal → Criteria", "");
    for (const cs of state.criterionStatuses) {
      const icon = criterionIcon(cs);
      const idTag = ` [\`${cs.id}\`]`;
      // v4.1.1: BOTH axes are shown. A bound criterion names its commands
      // and latest machine fact; an unbound one says so explicitly. The
      // Agent claim axis is independent.
      const machine = cs.verify_with.length === 0
        ? "unbound"
        : `bound: ${cs.verify_with.join(", ")}; ` +
          (cs.machine
            ? `machine: ${cs.machine.status} @R${cs.machine.round}`
            : "machine: not evaluated yet");
      const claim = cs.agent_claim
        ? `claim: ${cs.agent_claim.outcome} @R${cs.agent_claim.round}`
        : "claim: none";
      lines.push(`- ${icon}${idTag} ${cs.text} (${machine}; ${claim})`);
    }
    lines.push("");
  }
  if (reported.agentReportedRemaining.length > 0) {
    addListWithIds(
      lines,
      "Agent-Reported Remaining Criteria",
      reported.agentReportedRemaining,
      "cr",
    );
  }
  addList(lines, "Agent-Reported Blockers", state.reportedIssues);
  if (state.resolvedOpenQuestionIds && state.resolvedOpenQuestionIds.length > 0) {
    const shown = state.resolvedOpenQuestionIds.slice(0, 6);
    lines.push(
      "## Agent-Reported Resolutions", "",
      `- ${state.resolvedOpenQuestionIds.length} open question(s) resolved in the ` +
      "last committed round (Agent report):",
      ...shown.map((id) => `  - \`${id}\``),
    );
    if (state.resolvedOpenQuestionIds.length > shown.length) {
      lines.push(
        `  - ... and ${state.resolvedOpenQuestionIds.length - shown.length} more ` +
        "(replay/explain shows every id)",
      );
    }
    lines.push("");
  }
  const recurring = recurringOnly(state.recurringFlags);
  // v3.8.1: ONE recurring-facts section. "Recurring Issues" (the last 5
  // rounds' raw violations, no threshold) and "Lessons Learned" (the whole
  // history, count >= 2) were two windows over one fact set rendered as two
  // headings. The state file keeps the genuinely recurring set; the prompt
  // shows the recent tail of the same derivation.
  if (recurring.length > 0) {
    lines.push("## Recurring Flags", "");
    for (const flag of recurring.slice(0, RECURRING_RENDER_CAP)) {
      const icon = flag.kind === "constraint_violation"
        ? "🚫"
        : flag.kind === "verification_error" ? "⚠️" : "ℹ️";
      const subject = flag.ref ? `${flag.subject} [${flag.ref}]` : flag.subject;
      const source = flag.kind === "constraint_violation"
        ? "Agent-reported violation"
        : "machine finding";
      lines.push(
        `- ${icon} ${subject} — ${flag.count}× (R${flag.rounds.join(", R")}) — ${source}`,
      );
    }
    if (recurring.length > RECURRING_RENDER_CAP) {
      lines.push(`- ... and ${recurring.length - RECURRING_RENDER_CAP} more`);
    }
    lines.push("");
  }
  if (state.retiredConstraints.length > 0) {
    lines.push("## Retired Constraints", "");
    for (const constraint of state.retiredConstraints) {
      lines.push(`- ${constraint} (Agent report)`);
    }
    lines.push("");
  }
  if (state.verificationFlags.length > 0) {
    lines.push("## Verification", "");
    for (const flag of state.verificationFlags) {
      lines.push(
        `- [${flag.severity}] [${flag.check}] \`${flag.field}\` — ${flag.detail}` +
        (flag.ref ? ` [ref: \`${flag.ref}\`]` : ""),
      );
    }
    lines.push("");
  }
  if (state.subGoals.length > 0) {
    // v3.9.4: the SAME formatter the prompt uses. Rows past the display cap
    // keep their ids in an overflow line, so the state file's active id set
    // can never be narrower than the prompt's.
    // L8: the heading is emitted whenever sub-goals exist — with every
    // sub-goal terminal (0 active rows) the counts line must still live
    // under its own section instead of leaking into the previous one.
    lines.push("## Sub-Goal Dashboard", "");
    lines.push(...formatActiveSubGoals(state.subGoals, state.round).lines, "");
  }
  // Split the flat markdown into titled sections for tier grouping. Every
  // builder above emits `## <Title>` headings over their content — but only
  // the KNOWN section titles are headings. Free-text bodies (objective,
  // external context, milestone outcomes) may contain their own markdown
  // lines starting with "## "; splitting on any such line would cut the
  // body into a phantom section and re-tier everything that follows.
  const knownSectionTitles = new Set([
    ...Object.keys(STATE_SECTION_TIER),
    "Recovery Brief",
  ]);
  const sections: Array<{ title: string; body: string[] }> = [];
  let current: { title: string; body: string[] } | null = null;
  let inBody = false;
  for (const line of lines) {
    const heading = /^## (.+)$/.exec(line);
    if (heading && knownSectionTitles.has(heading[1]!)) {
      current = { title: heading[1]!, body: [] };
      sections.push(current);
      inBody = false;
      continue;
    }
    if (!current) continue;
    if (!inBody) {
      if (line.trim() === "") continue; // drop leading blanks after the heading
      inBody = true;
    }
    current.body.push(line);
  }
  for (const section of sections) {
    while (section.body.length > 0 && section.body[section.body.length - 1] === "") {
      section.body.pop();
    }
  }
  return sections;
}

export function createCanonicalLoopState(
  request: LoopCompileRequest,
  response: LoopCompileResponse,
  stateFilePath: string,
  /** v3.3: Display-only derived data. Optional 4th param — callers that
   *  predate v3.3 stay on 3-arg calls. */
  derived?: {
    machineStatus?: MachineStatus;
    /** 3.9.3: the compile's ONE previous-round bundle. Structural subset of
     *  `PreviousRoundFacts` so this module never imports the compiler. When
     *  absent (direct/library callers) the request fields remain the
     *  fallback. */
    previousRound?: {
      result: LoopRoundResult | null;
      verificationFlags: VerificationFlag[];
      /** v3.9.5: true only when `result` came from a committed round view.
       *  Agent reports (wrong assumptions, blockers) enter the prompt/state
       *  projection only under this flag; a library fallback is in-flight. */
      committed?: boolean;
      /** v4.0.3: the committed view's persisted posture. */
      view?: { evidencePosture?: EvidencePosture | null } | null;
    };
    /** v3.9.7: committed recovery brief, derived from the pending rollback
     *  directive. Conditional — absent outside a recovery window. */
    recoveryBrief?: string[];
    /** v4.1.1: the compiler's ONE Loop Memory derivation. This module never
     *  re-reads the Vault or re-interprets history. */
    loopMemory?: LoopMemoryView;
    /** v4.0.3: the compile context boundary (derived by the compiler). */
    context?: CanonicalLoopState["context"];
  },
): CanonicalLoopState {
  const last = derived?.previousRound?.result ?? null;
  const objective = response.loop_objective;
  const verificationFlags = derived?.previousRound?.verificationFlags ??
    request.verification_flags ?? [];
  // v3.9.5: only committed previous-round reports enter the projection. The
  // compiler no longer has an uncommitted fallback at all.
  const committed = derived?.previousRound?.committed === true;
  // Keep the report projection behind the same boundary as corrections and
  // blockers.  The fallback result may still be consumed by compiler
  // evolution, but an uncommitted/rejected attempt cannot become durable
  // progress, discovery, or criterion state.
  const executionReport = committed ? last?.execution_report : undefined;

  // v4.0.3: blockers are Agent reports; warnings are compiler facts. They
  // were previously merged into one `blockers` list.
  const reportedIssues = unique([
    ...(committed ? (last?.constraint_violations ?? []) : []),
    ...(committed && last?.blocker ? [last.blocker] : []),
  ]);
  const warnings = unique(response.warnings);
  const committedPosture =
    committed ? derived?.previousRound?.view?.evidencePosture ?? null : null;
  const retryPosture = request.retry_evidence_posture ?? null;
  // v4.0.3: the Agent's resolved-question report is bounded and rendered as a
  // separate provenance line; it never silently disappears into Working
  // Memory's active-set filtering.
  const resolvedOpenQuestionIds = committed
    ? unique(last?.resolved_open_question_ids ?? [])
        .filter(isOpenQuestionId)
    : [];

  // v4.1.1: the Current Task is the host's explicit invocation instruction,
  // otherwise the working objective. Operator bindings never rename it.
  const capability = deriveConfiguredCapability(getPolicy());
  // v4.0.5: the host's explicit invocation input. Empty/whitespace is "not
  // provided", never a second task. Conditional presence keeps the state hash
  // byte-identical when no instruction was given.
  const currentUserInstruction =
    request.current_user_instruction?.trim() || undefined;
  // v3.9.4: the rendered criterion/hard sets are ACTIVE sets. The compile
  // response's `criterion_statuses` is the active criterion reference space
  // (loop-compiler filters it); `constraints_active` is the active constraint
  // set. A direct caller that omits `criterion_statuses` gets the objective
  // fallback so library-level state construction still works.
  const activeConstraints = uniqueNormalized(response.constraints_active);
  const activeConstraintKeys = new Set(
    activeConstraints.map((text) => normalizeText(text)),
  );
  const observedCompile = response.criterion_statuses !== undefined;
  const successCriteria = observedCompile
    ? uniqueNormalized(response.criterion_statuses!.map((criterion) => criterion.text))
    : uniqueNormalized(objective?.success_criteria ?? []);
  const criteriaKeys = new Set(successCriteria.map((text) => normalizeText(text)));
  const hardConstraints = uniqueNormalized(objective?.hard_constraints ?? [])
    .filter((text) => {
      const key = normalizeText(text);
      return !criteriaKeys.has(key) &&
        (!observedCompile || activeConstraintKeys.has(key));
    });

  return {
    schemaVersion: CANONICAL_STATE_SCHEMA_VERSION,
    loopId: response.loop_id || request.loop_id,
    round: response.round || request.round,
    maxRounds: request.max_rounds ?? getPolicy().engine.max_rounds,
    goalId: response.goal_id,
    objective: objective?.objective || request.task,
    // v4.1.1: an explicit invocation instruction wins; otherwise the working
    // objective is the task. Machine acceptance never renames the task.
    currentTask: currentUserInstruction ?? objective?.objective ?? request.task,
    ...(currentUserInstruction ? { currentUserInstruction } : {}),
    successCriteria,
    hardConstraints,
    activeConstraints,
    retiredConstraints: unique(response.constraints_retired),
    constraintMetadata: response.constraint_metadata ?? [],
    rejectionNotice: request.rejection_notice.trim() ? request.rejection_notice : null,
    // v4.0.3: conditional presence keeps hashes stable for a first round.
    ...(committedPosture ? { previousEvidencePosture: committedPosture } : {}),
    ...(retryPosture ? { retryEvidencePosture: retryPosture } : {}),
    reportedIssues,
    warnings,
    verificationFlags,
    // v4.1.1: Loop Memory is unconditional. An empty view is the first-round
    // fact, and every prompt renders it ("0 entries").
    loopMemory: derived?.loopMemory ?? emptyLoopMemoryView(),
    subGoals: response.sub_goals ?? [],
    criterionStatuses: response.criterion_statuses ?? [],
    recurringFlags: response.recurring_flags ?? [],
    stateFilePath,
    reportedProgress: {
      criteriaMet: unique(claimedMetCriteria(executionReport)),
      criteriaRemaining: unique(claimedRemainingCriteria(executionReport)),
      agentReportedRemaining: unique(claimedRemainingCriteria(executionReport)),
      filesChanged: unique(executionReport?.files_changed ?? []),
    },
    ...(resolvedOpenQuestionIds.length > 0
      ? { resolvedOpenQuestionIds }
      : {}),
    ...(derived?.context ? { context: derived.context } : {}),
    // v3.3: Conditional presence — empty/absent derived data must not add
    // keys, or every state hash would change for rounds without it.
    ...(derived?.recoveryBrief && derived.recoveryBrief.length > 0
      ? { recoveryBrief: [...derived.recoveryBrief] }
      : {}),
    ...(derived?.machineStatus ? { machineStatus: derived.machineStatus } : {}),
    ...(objective?.criterion_bindings && objective.criterion_bindings.length > 0
      ? { criterionBindings: [...objective.criterion_bindings] }
      : {}),
    ...(objective?.bound_command_hashes &&
        Object.keys(objective.bound_command_hashes).length > 0
      ? { boundCommandHashes: { ...objective.bound_command_hashes } }
      : {}),
    capability,
  };
}
