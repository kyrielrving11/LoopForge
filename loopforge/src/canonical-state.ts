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
import { getPolicy } from "./policy.js";
import type { CriterionVerificationBinding } from "./protocol.js";
import { deriveConfiguredCapability } from "./policy.js";
import { boundCommandDrift, formatBoundCommandDrift } from "./acceptance.js";
import type { ConfiguredCapability } from "./protocol.js";
import type { LoopMemoryView } from "./protocol.js";
import {
  emptyLoopMemoryView,
  formatLoopMemorySummary,
} from "./loop-memory.js";
import { formatEvidencePostureSummary } from "./evidence-posture-view.js";
import {
  formatContextBoundaryLabel,
  renderInvocationSpan,
} from "./round-guidance.js";

/** v4.0.3: schema 7 adds the previous/retry evidence posture, explicitly split
 *  reported progress/issues/warnings, compile context and Working Memory
 *  source counts. v4.0.4: schema 8 records the renamed context vocabulary
 *  (`fresh_invocation`) in the derived declaration and stateHash. v4.0.5:
 *  schema 9 adds the optional `currentUserInstruction` projection; schema 10
 *  (v4.0.6) makes the objective the WORKING objective, falls back to it for
 *  the Current Task, and removes the Agent-reported test counts.
 *  v4.1.4: schema 12 replaces the aggregated machine status with the last
 *  observed workspace-change round and renders Loop Memory source rounds.
 *  The state file is regenerated every round; an older file is a stale view,
 *  not a legacy document to decode. */
export const CANONICAL_STATE_SCHEMA_VERSION = 12 as const;

/** v4.0.5: the protected section's fixed authority note. The instruction is
 *  invocation input; it never edits the loop's objective or acceptance. */
export const CURRENT_USER_INSTRUCTION_AUTHORITY =
  "Host-provided current user instruction for this invocation. It does not " +
  "rewrite the working Objective, Success Criteria or hard constraints. The " +
  "working Objective changes only through a committed `objective_refinement`; " +
  "changing Operator Acceptance requires a new loop.";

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
  /** v4.1.1 (D14): the last committed postures (oldest → newest), at most 5.
   *  The state file's Evidence reference snapshot; the prompt carries only the
   *  previous round. */
  evidenceHistory?: EvidencePosture[];
  /** v4.1.1 (D14): committed rollback directives on the current branch. */
  recoveryHistory?: Array<{
    round: number;
    redoRound: number;
    targetCheckpointId: string;
    reason: string;
    /** Machine-observed files that differ from the checkpoint. */
    skippedFiles: string[];
    abandonedRounds: number[];
    memoryUpsertedIds: string[];
  }>;
  /** v4.0.3: compiler warnings — machine/compile facts, not Agent reports. */
  warnings: string[];
  verificationFlags: VerificationFlag[];
  /** v3.2: Derived per-criterion status (goal → criteria → evidence view). */
  criterionStatuses: CriterionStatus[];
  /** v3.8.1: THE repeated-fact list (see RecurringFlag). One derivation
   *  replaces the former Lessons list and the rolling summary's
   *  "recurring_issues" window; renderers filter it. */
  recurringFlags: RecurringFlag[];
  stateFilePath: string;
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

/** v4.1.1: constraint rows for the state file's reference sections. */
function constraintStateRows(
  values: ReadonlyArray<string>,
  metadata: ReadonlyArray<ConstraintMeta>,
): string[] {
  const metaByText = new Map(metadata.map((meta) => [meta.text, meta]));
  const rows: string[] = [];
  for (const value of values) {
    const trimmed = value.trim();
    if (!trimmed) continue;
    const meta = metaByText.get(trimmed);
    if (STABLE_ID_RE.test(trimmed)) {
      rows.push(`- [\`${trimmed}\`] ${trimmed}`);
    } else {
      const id = meta?.id ?? `c-${deriveItemId(trimmed)}`;
      rows.push(`- [\`${id}\`] ${trimmed}${constraintProvenanceLabel(meta)}`);
    }
  }
  return rows;
}

/** v3.9.7: the ONE constraint provenance label shared by the state file and
 *  the prompt. A discovered constraint is an Agent report, never a
 *  machine-verified fact. */
export function constraintProvenanceLabel(meta: ConstraintMeta | undefined): string {
  if (!meta) return "";
  const round = meta.source_round !== undefined && meta.source_round >= 1
    ? ` R${meta.source_round}`
    : "";
  switch (meta.source) {
    case "discovered":
      return ` (Agent-declared${round}; report, not machine-verified)`;
    case "plan":
      return ` (plan/carried${round})`;
    case "unrecorded":
      return " (origin not recorded in committed rounds)";
    default:
      return "";
  }
}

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
  const partition = partitionActiveConstraints(state);
  const lines: string[] = [
    `# LoopForge State — ${state.loopId}`,
    "",
    `> Derived reference, not authority and not memory. This round's facts and ` +
      `Loop Memory are in the prompt. State hash: \`${hashCanonicalState(state).slice(0, 12)}\`.`,
    `**Round**: ${state.round}/${state.maxRounds} · **Goal ID**: ${state.goalId}`,
    `**Loop Memory (summary)**: ${formatLoopMemorySummary(state.loopMemory)}`,
    "",
    "## Governance",
    "",
    "### Working Objective",
    "",
    state.objective,
    "",
    "### Hard Constraints",
    "",
    ...(partition.hard.length > 0
      ? constraintStateRows(partition.hard, state.constraintMetadata)
      : ["- none"]),
    "",
    "### Active Constraints",
    "",
    ...(partition.other.length > 0
      ? constraintStateRows(partition.other, state.constraintMetadata)
      : ["- none"]),
    "",
    "### Retired Constraints",
    "",
    ...(state.retiredConstraints.length > 0
      ? state.retiredConstraints.map((text) => `- ${text} (Agent report)`)
      : ["- none"]),
    "",
    "## Criteria",
    "",
  ];
  if (state.successCriteria.length > 0) {
    const table = formatCriterionRows(state.criterionStatuses, state.successCriteria);
    lines.push(...table.lines, "");
    const hashes = state.boundCommandHashes ?? {};
    const bound = Object.entries(hashes)
      .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0);
    if (bound.length > 0) {
      lines.push("### Bound Commands (frozen at loop start)", "");
      for (const [commandId, hash] of bound) {
        lines.push(`- \`${commandId}\` — \`${String(hash).slice(0, 12)}\``);
      }
      lines.push("");
    }
  } else {
    lines.push("- none", "");
  }
  lines.push("## Evidence", "");
  const history = state.evidenceHistory ??
    (state.previousEvidencePosture ? [state.previousEvidencePosture] : []);
  if (history.length === 0) {
    lines.push("- none", "");
  } else {
    for (const posture of history.slice(-5)) {
      lines.push(`- ${formatEvidencePostureSummary(posture)}`);
    }
    lines.push("");
  }
  lines.push("## Recovery", "");
  const recoveryBrief = state.recoveryBrief ?? options?.recoveryBrief;
  if (recoveryBrief && recoveryBrief.length > 0) {
    lines.push(...recoveryBrief, "");
  }
  if ((state.recoveryHistory ?? []).length === 0) {
    lines.push("- none", "");
  } else {
    for (const directive of state.recoveryHistory!) {
      lines.push(
        `- R${directive.round} → redo R${directive.redoRound} ` +
        `(checkpoint \`${directive.targetCheckpointId}\`)`,
      );
      if (directive.reason.trim()) {
        lines.push(`  - reason (Agent report): ${directive.reason.slice(0, 200)}`);
      }
      if (directive.abandonedRounds.length > 0) {
        lines.push(`  - abandoned rounds: R${directive.abandonedRounds.join(", R")}`);
      }
      if (directive.skippedFiles.length > 0) {
        lines.push(`  - machine skipped files (${directive.skippedFiles.length}):`);
        for (const file of directive.skippedFiles.slice(0, 20)) {
          lines.push(`    - \`${file}\``);
        }
        if (directive.skippedFiles.length > 20) {
          lines.push(`    - … and ${directive.skippedFiles.length - 20} more`);
        }
      }
      if (directive.memoryUpsertedIds.length > 0) {
        lines.push(
          "  - Loop Memory carried: " +
          directive.memoryUpsertedIds.map((id) => `\`${id}\``).join(", "),
        );
      }
    }
    lines.push("");
  }
  lines.push("## Invocation", "");
  if (context) {
    lines.push(
      `- ${formatContextBoundaryLabel(
        context.mode,
        context.reason,
        {
          recoveryBoundary: (recoveryBrief?.length ?? 0) > 0,
          attempt: context.attempt,
        },
      )}, attempt ${context.attempt}`,
      `- ${renderInvocationSpan(state.round, context.invocationStartRound)}`,
      "",
    );
  } else {
    lines.push("- none", "");
  }
  lines.push("## Capability", "");
  if (state.capability.commands.length === 0) {
    lines.push("- no configured commands", "");
  } else {
    for (const command of state.capability.commands) {
      lines.push(
        `- \`${command.commandId}\`: ${command.enabled ? "enabled" : "disabled"}, ` +
        `${command.phase}, ${command.required ? "required" : "optional"}, ` +
        `hash \`${command.configHash.slice(0, 12)}\``,
      );
    }
    lines.push("");
  }
  // The ONE drift derivation compile warnings and `doctor` also render.
  const drift = boundCommandDrift(
    state.criterionBindings, state.boundCommandHashes, state.capability);
  if (drift.length > 0) {
    lines.push(
      "### Binding Drift (advisory; not a gate)", "",
      ...drift.map((item) => `- ${formatBoundCommandDrift(item)}`),
      "",
    );
  }
  lines.push("## Findings", "");
  const recurring = recurringOnly(state.recurringFlags);
  if (state.verificationFlags.length === 0 && recurring.length === 0) {
    lines.push("- none", "");
  } else {
    for (const flag of state.verificationFlags) {
      lines.push(
        `- [${flag.severity}] [${flag.check}] \`${flag.field}\` — ${flag.detail}` +
        (flag.ref ? ` [ref: \`${flag.ref}\`]` : ""),
      );
    }
    for (const flag of recurring.slice(0, RECURRING_RENDER_CAP)) {
      const icon = flag.kind === "verification_error" ? "⚠️" : "ℹ️";
      const subject = flag.ref ? `${flag.subject} [${flag.ref}]` : flag.subject;
      lines.push(
        `- ${icon} ${subject} — ${flag.count}× (R${flag.rounds.join(", R")}) — ` +
        "recurring machine finding",
      );
    }
    if (recurring.length > RECURRING_RENDER_CAP) {
      lines.push(`- ... and ${recurring.length - RECURRING_RENDER_CAP} more`);
    }
    lines.push("");
  }
  return lines.join("\n").trimEnd() + "\n";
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
    /** v4.1.1: recent committed postures and rollback directives for the
     *  state file's reference sections. */
    evidenceHistory?: EvidencePosture[];
    recoveryHistory?: CanonicalLoopState["recoveryHistory"];
  },
): CanonicalLoopState {
  const objective = response.loop_objective;
  const verificationFlags = derived?.previousRound?.verificationFlags ??
    request.verification_flags ?? [];
  // v3.9.5: only committed previous-round reports enter the projection. The
  // compiler no longer has an uncommitted fallback at all.
  const committed = derived?.previousRound?.committed === true;
  const warnings = unique(response.warnings);
  const committedPosture =
    committed ? derived?.previousRound?.view?.evidencePosture ?? null : null;
  const retryPosture = request.retry_evidence_posture ?? null;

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
    ...(derived?.evidenceHistory && derived.evidenceHistory.length > 0
      ? { evidenceHistory: derived.evidenceHistory }
      : {}),
    ...(derived?.recoveryHistory && derived.recoveryHistory.length > 0
      ? { recoveryHistory: derived.recoveryHistory }
      : {}),
    warnings,
    verificationFlags,
    // v4.1.1: Loop Memory is unconditional. An empty view is the first-round
    // fact, and every prompt renders it ("0 entries").
    loopMemory: derived?.loopMemory ?? emptyLoopMemoryView(),
    criterionStatuses: response.criterion_statuses ?? [],
    recurringFlags: response.recurring_flags ?? [],
    stateFilePath,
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
