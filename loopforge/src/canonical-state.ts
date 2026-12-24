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
import type { ConfiguredCapability } from "./protocol.js";
import type { LoopMemoryView } from "./protocol.js";
import {
  emptyLoopMemoryView,
  formatLoopMemorySummary,
} from "./loop-memory.js";
import {
  renderOperatorAssistanceState,
  type OperatorAssistanceFact,
} from "./operator-assistance.js";
import {
  formatEvidencePostureLines,
  formatLastWorkspaceChangeLine,
} from "./evidence-posture-view.js";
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
 *  v4.1.5: schema 13 adds the current round's answered Operator Assistance
 *  projection. The state file is regenerated every round; an older file is a
 *  stale view, not a legacy document to decode. */
export const CANONICAL_STATE_SCHEMA_VERSION = 16 as const;

/** v4.1.4: one committed governance rejection, as the state file's finding
 *  history lists it. Projected from the event; never re-derived. */
export interface RejectionFact {
  round: number;
  attempt: number;
  checkId: string;
  /** The gate's reason: an observed fact or declared combination that caused a retry. */
  reason: string;
  /** The stable `f-` ids of the attempt's findings. */
  findingIds: string[];
}

/** The state file lists at most this many recent rejections; explain carries
 *  every governance event. */
const FINDING_HISTORY_CAP = 10;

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

/** v4.1.4: the ONE criterion row renderer. It states the Operator's declared
 *  `verify_with` relation and the latest Agent claim; no machine labels or
 *  status icons exist. */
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
      parts.push(`verify_with: ${status.verify_with.join(", ")}`);
    }
    parts.push(status?.agent_claim
      ? `claim: ${status.agent_claim.outcome} @R${status.agent_claim.round}`
      : "claim: none");
    lines.push(`- [\`${id}\`] ${text} — ${parts.join(" · ")}`);
  }
  return { lines, ids };
}

export interface CanonicalLoopState {
  schemaVersion: typeof CANONICAL_STATE_SCHEMA_VERSION;
  loopId: string;
  round: number;
  maxRounds: number;
  goalId: string;
  objective: string;
  operatorTask: string;
  currentTask: string;
  /** v4.0.5: the trimmed host-provided user instruction for this invocation.
   *  Conditional presence keeps state hashes unchanged when none was given.
   *  It is invocation input, never loop identity: it does not rewrite the
   *  objective, criteria, constraints or goal. */
  currentUserInstruction?: string;
  inputNotes?: string;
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
  /** v4.1.5: the current round's ANSWERED Operator Assistance exchanges, in
   *  reference order. Derived from committed Vault records; the state file
   *  renders the full bodies and provenance, the prompt renders a section
   *  reference (or the bodies when the state file is disabled). Never Loop
   *  Memory, never machine evidence, never carried to a later round. */
  operatorAssistance: OperatorAssistanceFact[];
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
  /** The last committed postures (oldest → newest), at most 5.
   *  The state file's Evidence reference snapshot; the prompt carries only the
   *  previous round. */
  evidenceHistory?: EvidencePosture[];
  /** Committed rollback directives on the current branch. */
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
  /** The held retry's findings: the prompt's rejected-attempt section only. */
  verificationFlags: VerificationFlag[];
  /** v4.1.4: the committed governance rejection events, in event order — the
   *  state file's finding history. Present only when one exists. */
  rejectionHistory?: RejectionFact[];
  /** v4.1.4: Derived per-criterion rows (verify_with metadata + claim). */
  criterionStatuses: CriterionStatus[];
  /** v4.1.4: the latest committed round whose observation saw a workspace
   *  change; null when none is visible. A fact, never a stall verdict. */
  lastWorkspaceChangeRound: number | null;
  stateFilePath: string;
  /** v4.0.3: the compile/transport context. Attempt is derived context, not a
   *  committed fact. */
  context?: {
    round: number;
    attempt: number;
    mode: PromptContextMode;
    reason: PromptContextReason;
    /** The round this invocation began at; `<= round`. */
    invocationStartRound: number;
  };
  /** v4.1.4: the immutable Operator criterion bindings (metadata only). */
  criterionBindings?: CriterionVerificationBinding[];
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

const DECLARED_STATE_HASH = /State hash: `([0-9a-f]{64})`/;

/** v4.1.7: the full state hash a rendered state file declares about itself.
 *  `null` means the file is not one this runtime rendered (or was truncated
 *  before its preamble). This is display metadata, never proof that the
 *  body is current. */
export function declaredStateHash(markdown: string): string | null {
  const match = DECLARED_STATE_HASH.exec(markdown);
  return match ? match[1]! : null;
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
  const stateHash = hashCanonicalState(state);
  const hardCriteria = state.hardConstraints.filter(text => state.successCriteria.some(c => normalizeText(c) === normalizeText(text)));
  const operatorAssistance = renderOperatorAssistanceState(
    state.operatorAssistance,
    stateHash,
  );
  const lines: string[] = [
    `# LoopForge State — ${state.loopId}`,
    "",
    `> Derived reference, not authority and not memory. This round's facts and ` +
      `Loop Memory are in the prompt. Operator Assistance for this round, when ` +
      `present, is rendered below. State hash: \`${stateHash}\`.`,
    `**Round**: ${state.round}/${state.maxRounds} · **Goal ID**: ${state.goalId}`,
    `**Loop Memory (summary)**: ${formatLoopMemorySummary(state.loopMemory)}`,
    "",
    ...(operatorAssistance ? [operatorAssistance.trimEnd(), ""] : []),
    "## Governance",
    "",
    "### Original Operator Task",
    "",
    state.operatorTask,
    "",
    "### Working Objective",
    "",
    state.objective,
    "",
    "### Hard Constraints",
    "",
    ...constraintStateRows(partition.hard, state.constraintMetadata),
    ...hardCriteria.map(text => "- [" + deriveCriterionId(text) + "] " + text),
    ...(!partition.hard.length && !hardCriteria.length ? ["- none"] : []),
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
  } else {
    lines.push("- none", "");
  }
  lines.push("## Evidence", "");
  const history = state.evidenceHistory ??
    (state.previousEvidencePosture ? [state.previousEvidencePosture] : []);
  if (history.length === 0) {
    lines.push("- none", "");
  } else {
    // Each listed posture is labeled with its own round. The last observed
    // workspace change is ONE fact about the branch and renders once.
    for (const posture of history.slice(-5)) {
      lines.push(
        `- R${posture.round}${posture.kind === "rollback" ? " (rollback)" : ""}`,
        ...formatEvidencePostureLines(posture).map((line) => `  ${line}`),
      );
    }
    lines.push(formatLastWorkspaceChangeLine(state.lastWorkspaceChangeRound), "");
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
  lines.push("## Findings", "");
  // v4.1.4 (plan §一.7): the finding history is the committed governance
  // rejection events — never the held retry's in-flight projection, which the
  // retry prompt states once.
  const rejections = state.rejectionHistory ?? [];
  if (rejections.length === 0) {
    lines.push("- none", "");
  } else {
    const shown = rejections.slice(-FINDING_HISTORY_CAP);
    if (rejections.length > shown.length) {
      lines.push(
        `- (+${rejections.length - shown.length} earlier rejection(s); ` +
        "`loopforge_status view=explain` lists every governance event)",
      );
    }
    for (const fact of shown) {
      const ids = fact.findingIds.length > 0
        ? ` [${fact.findingIds.map((id) => `\`${id}\``).join(", ")}]`
        : "";
      lines.push(
        `- R${fact.round}.${fact.attempt} rejected \`${fact.checkId}\`: ` +
        `${fact.reason}${ids}`,
      );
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
    /** v4.1.4: the latest committed round that observably changed the
     *  workspace. */
    lastWorkspaceChangeRound?: number | null;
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
    inputNotes?: string;
    /** v4.0.3: the compile context boundary (derived by the compiler). */
    context?: CanonicalLoopState["context"];
    /** v4.1.1: recent committed postures and rollback directives for the
     *  state file's reference sections. */
    evidenceHistory?: EvidencePosture[];
    recoveryHistory?: CanonicalLoopState["recoveryHistory"];
    /** v4.1.4: committed governance rejection events (finding history). */
    rejectionHistory?: RejectionFact[];
    /** v4.1.5: the resolved answered Operator Assistance exchanges. The
     *  compiler resolves them from Vault records; this module never re-reads
     *  the Vault. */
    operatorAssistance?: OperatorAssistanceFact[];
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
      return criteriaKeys.has(key) || !observedCompile || activeConstraintKeys.has(key);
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
    operatorTask: response.operatorAcceptance?.task ?? request.task,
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
    ...(derived?.rejectionHistory && derived.rejectionHistory.length > 0
      ? { rejectionHistory: derived.rejectionHistory.map((fact) => ({
          ...fact,
          findingIds: [...fact.findingIds],
        })) }
      : {}),
    // v4.1.1: Loop Memory is unconditional. An empty view is the first-round
    // fact, and every prompt renders it ("0 entries").
    ...(derived?.inputNotes ? { inputNotes: derived.inputNotes } : {}),
    loopMemory: derived?.loopMemory ?? emptyLoopMemoryView(),
    // v4.1.5: an empty array is the normal no-assistance state. The array is
    // derived from Vault records, never from the Agent's declaration.
    operatorAssistance: derived?.operatorAssistance ?? [],
    criterionStatuses: response.criterion_statuses ?? [],
    lastWorkspaceChangeRound: derived?.lastWorkspaceChangeRound ?? null,
    stateFilePath,
    ...(derived?.context ? { context: derived.context } : {}),
    // v3.3: Conditional presence — empty/absent derived data must not add
    // keys, or every state hash would change for rounds without it.
    ...(derived?.recoveryBrief && derived.recoveryBrief.length > 0
      ? { recoveryBrief: [...derived.recoveryBrief] }
      : {}),
    ...(objective?.criterion_bindings && objective.criterion_bindings.length > 0
      ? { criterionBindings: [...objective.criterion_bindings] }
      : {}),
    capability,
  };
}
