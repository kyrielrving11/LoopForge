/** LoopForge cognitive-state compiler.
 *
 * The compiler evolves structured state and renders one prompt artifact.
 * L0/L1/L2 control state density only; the external Agent owns reasoning.
 */

import { createHash } from "node:crypto";
import { getPolicy, stateFileDigest } from "./policy.js";
import {
  AgentStatus,
  makeLoopCompileResponse,
  makeLoopObjective,
  type ConstraintMeta,
  type LoopCompileRequest,
  type LoopCompileResponse,
  type LoopObjective,
  type LoopRoundResult,
  type NextContext,
  type OperatorAcceptance,
  type VerificationFlag,
} from "./protocol.js";
import {
  createCanonicalLoopState,
  renderCanonicalStateMarkdown,
} from "./canonical-state.js";
import { lastObservedWorkspaceChange } from "./evidence-posture-view.js";
import {
  directHandoff,
  pendingRecoveryRecord,
  roundResultFromCommittedRound,
  type CommittedRoundView,
} from "./committed-round.js";
import {
  buildCommittedHistory,
  historyWindow,
  operatorAcceptanceKey,
  type CommittedHistory,
} from "./history.js";
import { LegacyHistoryError, OperatorAcceptanceConflictError } from "./errors.js";
import { deriveCriterionStatuses } from "./criterion-status.js";
import { recoveryBriefLines } from "./recovery.js";
import { toolLookup, toolView } from "./tool-observations.js";
import { initialInput } from "./initial-input.js";
import { boundaryChanges, digest, observationLookup } from "./context-delivery.js";
import { inputDigest, priorBranchRefs, toolDigest } from "./round-sources.js";
import { planInputs } from "./input-plan.js";
import { assemblePromptArtifact, truncatedSectionsOf } from "./prompt-assembler.js";
import { resolveOperatorAssistance } from "./operator-assistance.js";
import {
  ContextBoundaryUnresolvedError,
  derivePromptContextBoundary,
  levelForContext,
  type PromptContextBoundary,
} from "./context-boundary.js";
import {
  evaluationMemoryBase,
  isLoopMemoryPatchStructure,
} from "./loop-memory.js";
import {
  criterionRefMatches,
  deriveConstraintId,
  deriveCriterionId,
  normalizeText,
  unique,
  uniqueNormalized,
} from "./token-utils.js";

type Entry = Record<string, unknown>;

export interface PreviousRound {
  round: number;
  /** The goal identity used only to distinguish a goal change from an
   *  unobservable/empty goal. The other previous-round facts are read from
   *  `PreviousRoundFacts` (the committed view), never duplicated here. */
  goal_id: string;
}

/** ONE bundle of previous-round facts for a compile.
 *
 *  Every consumer (level policy, canonical state, evaluation block) reads
 *  this bundle instead of re-reading the caller's mutable projection. It is
 *  derived exclusively from the committed view; the typed request contributes
 *  only this attempt's verification findings. */
export interface PreviousRoundFacts {
  view: CommittedRoundView | null;
  result: LoopRoundResult | null;
  verificationFlags: VerificationFlag[];
  /** A committed Agent recovery directive targets this compile round's redo. */
  recoveryBoundary: boolean;
}

function contextEntries(context: Record<string, unknown> | null): Entry[] {
  if (!context || !Array.isArray(context.results)) return [];
  return context.results.filter(
    (value): value is Entry => value !== null && typeof value === "object" && !Array.isArray(value),
  );
}

export function computeGoalTextHash(text: string): string {
  const normalized = text.trim().replace(/\s+/g, " ").toLowerCase();
  return createHash("sha256").update(normalized).digest("hex").slice(0, 12);
}

/** Goal identity follows the immutable task. */
export function deriveGoalId(loopId: string, task: string): string {
  const slug = task.trim().toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 48);
  // Keep the readable prefix while making the identity depend on the full
  // normalized objective; shared prefixes must not collapse distinct goals.
  return `${loopId}:${slug || "goal"}:${computeGoalTextHash(task)}`;
}

export function getPreviousRound(
  round: number,
  context: Record<string, unknown> | null,
  history?: CommittedHistory,
): PreviousRound | null {
  const decoded = history ?? buildCommittedHistory(contextEntries(context));
  return previousRoundFromWindow(
    historyWindow(decoded, Number.POSITIVE_INFINITY),
    round,
  );
}

function previousRoundFromWindow(
  window: ReadonlyArray<CommittedRoundView>,
  round: number,
): PreviousRound | null {
  const view = window.find((candidate) => candidate.round === round);
  if (!view) return null;
  return {
    round,
    goal_id: view.compiled?.goalId ?? "",
  };
}

/** Reports cannot rewrite the operator task or its bindings. */
export function latestObjective(
  loopId: string,
  context: Record<string, unknown> | null,
  decodedHistory?: CommittedHistory,
): LoopObjective | null {
  const history = decodedHistory ?? buildCommittedHistory(contextEntries(context));
  const acceptanceView = history.rounds.find((view) => view.operatorAcceptance) ??
    history.views.find((view) => view.operatorAcceptance);
  if (!acceptanceView?.operatorAcceptance) return null;
  const acceptance = acceptanceView.operatorAcceptance;
  return objectiveFromAcceptance(acceptance, loopId);
}

/** Preserve the original operator task and declared bindings. */
function objectiveFromAcceptance(
  acceptance: OperatorAcceptance,
  loopId: string,
): LoopObjective {
  return makeLoopObjective({
    objective: acceptance.task,
    success_criteria: [...acceptance.success_criteria],
    hard_constraints: [...acceptance.hard_constraints],
    ...(acceptance.criterion_bindings
      ? { criterion_bindings: structuredClone(acceptance.criterion_bindings) }
      : {}),
    created_at_round: 1,
    loop_id: loopId,
  });
}

function evolveObjective(
  request: LoopCompileRequest,
  context: Record<string, unknown> | null,
  operatorAcceptance: OperatorAcceptance | null,
  decodedHistory?: CommittedHistory,
): LoopObjective {
  // v3.9.7: committed acceptance is authoritative once it exists. A transient
  // request may bootstrap the objective for round 1 or a library caller with
  // no committed objective; it may not rewrite operator acceptance after a
  // committed objective exists.
  const committed = latestObjective(request.loop_id, context, decodedHistory);
  const allowRequestObjective = request.loop_objective !== null &&
    (request.round === 1 || committed === null);
  const accepted = operatorAcceptance
    ? objectiveFromAcceptance(operatorAcceptance, request.loop_id)
    : null;
  const current = accepted ??
    (allowRequestObjective ? request.loop_objective : null) ??
    committed ??
    makeLoopObjective({
      objective: request.task,
      success_criteria: ["Task goal achieved with verifiable evidence"],
      hard_constraints: unique(
        request.round === 1 || committed === null ? request.constraints_from_plan : [],
      ),
      created_at_round: 1,
      loop_id: request.loop_id,
    });
  // The operator objective is the committed acceptance; no Agent report
  // rewrites it.
  return makeLoopObjective({
    ...current,
    objective: current.objective || request.task,
    success_criteria: uniqueNormalized(current.success_criteria),
    hard_constraints: uniqueNormalized(current.hard_constraints),
    loop_id: request.loop_id,
  });
}

export function criteriaMatch(a: string, b: string): boolean {
  // v3.9.2: ONE identity rule, shared with the prompt and submission boundary.
  return criterionRefMatches(a, b);
}

// v3.8.1/v3.9.7: the stable-id helpers live in token-utils.ts, where the
// criterion/constraint fact derivations can use them without an import
// cycle. Re-exported so this module's public surface is unchanged.
export {
  deriveConstraintId,
  deriveCriterionId,
  isCriterionId,
} from "./token-utils.js";

function requirements(objective: LoopObjective, plan: string[]) {
  const criteria = new Set(objective.success_criteria.map(normalizeText));
  const hard = new Set(objective.hard_constraints.map(normalizeText));
  const active = uniqueNormalized([...plan, ...objective.hard_constraints, ...objective.success_criteria]);
  const metadata = active.map((text): ConstraintMeta => {
    const key = normalizeText(text);
    if (criteria.has(key)) return { text, id: deriveCriterionId(text), source: "criteria" };
    return { text, id: deriveConstraintId(text), source: hard.has(key) ? "hard" : "plan" };
  });
  return { active, metadata };
}

/** Resolve the ONE previous-round fact bundle for a compile.
 *
 *  It is built from the committed window only. Findings exist only on a held
 *  retry (they are that attempt's rejection facts), never on a committed
 *  round. */
function resolvePreviousRoundFacts(
  request: LoopCompileRequest,
  entries: ReadonlyArray<Entry>,
  windowRounds: ReadonlyArray<CommittedRoundView>,
  /** An already-resolved pending-directive fact; undefined means "decode". */
  hasPendingRecovery?: boolean,
): PreviousRoundFacts {
  const view = windowRounds.find((round) => round.round === request.round - 1) ?? null;
  const recoveryBoundary = hasPendingRecovery ??
    (pendingRecoveryRecord(entries, request.round) !== null);
  return {
    view,
    result: view ? roundResultFromCommittedRound(view) : null,
    verificationFlags: request.verification_flags ?? [],
    recoveryBoundary,
  };
}

/** v3.7.1: Derived Recovery Brief for the state-file Recent tier. Present
 *  ONLY while a committed Agent recovery directive is the current round's record
 *  (the recovery window); the redo commit replaces that record, so the
 *  brief exits the projection by construction. Sources are the committed
 *  rollback decision's own fields — no new persistence, no rejected
 *  payloads. */
function committedRecoveryBrief(
  loopId: string,
  round: number,
  context: Record<string, unknown> | null,
  restoreVerified: boolean,
  resolvedPending?: CommittedRoundView | null,
): string[] | undefined {
  // The SAME pending-recovery lookup the recovery boundary uses: a deep
  // restore commits at the failed round while its redo targets
  // `recoveryTarget + 1`, so an exact-round match loses both the boundary
  // and this brief.
  const view = resolvedPending !== undefined
    ? resolvedPending
    : pendingRecoveryRecord(contextEntries(context), round);
  const record = view?.recovery;
  if (!record) return undefined;
  return recoveryBriefLines({
    redoRound: record.target.redo_round,
    checkpointId: record.target.checkpoint_id,
    restoreVerified,
    reason: record.reason,
    abandonedRounds: record.abandoned_rounds,
    skippedFilesCount: record.skipped_files.length,
    memoryUpsertedIds: (record.memory_patch?.upsert ?? []).map((entry) => entry.id),
    // The redo round's stable identity is a fact the old prepended prose
    // carried; keep it inside the artifact now.
    recoveryRoundId: `loop:${loopId}:round:${record.target.redo_round}`,
  });
}

/** v4.1.2: the previous committed round's Agent-chosen next context, or null
 *  when the committed value is absent/invalid. The boundary fails closed on
 *  null; it never defaults to continuation. */
function previousCommittedNextContext(
  view: CommittedRoundView | undefined,
): NextContext | null {
  const value = view?.evaluation?.next_context;
  return value === "same_invocation" || value === "fresh_invocation"
    ? value
    : null;
}

/** The round the current invocation began at. A fresh boundary
 *  starts a new invocation at this round; a continuation inherits the previous
 *  committed artifact's value; an in-context retry carries it in the request
 *  (the held/rejected artifact). A missing or out-of-range fact fails closed —
 *  never guessed. */
function deriveInvocationStartRound(
  request: LoopCompileRequest,
  boundary: PromptContextBoundary,
  committedRounds: ReadonlyArray<CommittedRoundView>,
): number {
  if (boundary.mode === "fresh_invocation") return request.round;
  if (boundary.mode === "same_invocation") {
    const artifact = committedRounds[committedRounds.length - 1]?.promptArtifact;
    const start = artifact?.invocationStartRound;
    if (typeof start !== "number" || !Number.isInteger(start) ||
        start < 1 || start > request.round) {
      throw new ContextBoundaryUnresolvedError(
        request.round,
        "the previous committed artifact carries no legal invocationStartRound",
      );
    }
    return start;
  }
  const start = request.invocation_start_round;
  if (typeof start !== "number" || !Number.isInteger(start) ||
      start < 1 || start > request.round) {
    throw new ContextBoundaryUnresolvedError(
      request.round,
      "an in-context retry must carry its invocationStartRound from the " +
        "held/rejected artifact",
    );
  }
  return start;
}

export function compileLoop(
  request: LoopCompileRequest,
  context: Record<string, unknown> | null,
  options: { operatorAcceptance?: OperatorAcceptance } = {},
  committedHistory?: CommittedHistory,
): LoopCompileResponse {
  const operatorAcceptance = options.operatorAcceptance ?? null;
  // ONE history window and ONE previous-round fact bundle for the whole
  // compile. Every consumer below reads these values; none re-derives the
  // window with a private rule.
  const entries = contextEntries(context);
  const history = committedHistory ?? buildCommittedHistory(entries);
  if (history.legacyRounds.length > 0) {
    throw new LegacyHistoryError(
      request.loop_id,
      history.legacyRounds.map((round) => round.round),
    );
  }
  // The operator surface is immutable. A caller-supplied copy that disagrees
  // with a committed copy is an integrity conflict — never a silent override.
  const committedAcceptance = history.views.find(
    (view) => view.operatorAcceptance !== null,
  )?.operatorAcceptance ?? null;
  if (operatorAcceptance && committedAcceptance &&
      operatorAcceptanceKey(operatorAcceptance) !==
        operatorAcceptanceKey(committedAcceptance)) {
    throw new OperatorAcceptanceConflictError(request.loop_id);
  }
  const windowRounds = historyWindow(history, request.round);
  // The SAME pending-recovery lookup the recovery boundary uses, resolved
  // from the single decoded history (no second branch walk).
  const pendingDirective = history.pendingDirective?.recovery?.target.redo_round ===
      request.round
    ? history.pendingDirective
    : null;
  const previous = resolvePreviousRoundFacts(
    request, entries, windowRounds, pendingDirective !== null);
  const objective = evolveObjective(request, context, operatorAcceptance, history);
  const goalId = deriveGoalId(request.loop_id, objective.objective);
  // v4.1.2: the ONE context boundary. The Agent's committed `next_context`
  // is an input for ordinary rounds; every other rule is a deterministic
  // fact. Density follows from the boundary, never the reverse.
  const boundary = derivePromptContextBoundary({
    round: request.round,
    attempt: request.attempt,
    recoveryBoundary: previous.recoveryBoundary,
    hasPreviousCommittedRound: windowRounds.length > 0,
    previousCommittedNextContext: previousCommittedNextContext(
      windowRounds[windowRounds.length - 1],
    ),
    invocationRecovery: request.invocation_recovery === true,
  });
  const level = levelForContext(boundary.mode);
  const invocationStartRound = deriveInvocationStartRound(
    request, boundary, windowRounds);
  const requestedPlan = uniqueNormalized(request.constraints_from_plan);
  const committedPlan = previous.view?.compiled?.planConstraints;
  const planConstraints = committedPlan ? uniqueNormalized(committedPlan) : requestedPlan;
  // A held replay supplies its own frozen plan. Reporting that as a new
  // proposal changes the prompt hash and forces an unnecessary full Dream.
  const ignoredPlan = committedPlan && requestedPlan.length > 0 &&
    (requestedPlan.length !== planConstraints.length || requestedPlan.some((v, i) => v !== planConstraints[i]));
  const constraints = requirements(objective, planConstraints);
  const criterionStatuses = deriveCriterionStatuses(objective);
  const policy = getPolicy();
  const warnings = unique([
    request.round > 1 && previous.view !== null && request.loop_objective !== null
      ? "uncommitted_objective_ignored: a committed objective exists; the request objective is ignored"
      : "",
    ignoredPlan
      ? "uncommitted_plan_ignored: a committed active set exists; request plan constraints are ignored"
      : "",
  ]);

  // v3.8.1: the agent trust score and trend are deleted. The score was
  // `1 - errors*0.15 - warns*0.03` — arbitrary weights with no machine
  // meaning, re-encoding flag counts that are already visible. "Trend" was
  // not the score's history at all. Neither fed a decision.
  // v4.1.1: ONE derivation of the committed Loop Memory for the whole
  // compile. State, prompt, artifact and every prompt-bearing response
  // project this value; none re-derives it.
  const heldDreams = request.held_dreams ?? [];
  for (const [index, patch] of heldDreams.entries()) {
    if (!isLoopMemoryPatchStructure(patch)) {
      throw new Error(`held_dreams[${index}] is not a structurally valid dream patch`);
    }
  }
  const acceptance = operatorAcceptance ?? committedAcceptance;
  const loopMemory = evaluationMemoryBase(history, request.round, heldDreams, {
    loopId: request.loop_id, operatorAcceptance: acceptance,
    sources: request.held_sources, beforeCount: request.held_before_count,
  });

  const response = makeLoopCompileResponse({
    status: AgentStatus.OK,
    recompile_level: level,
    constraints_active: constraints.active,
    constraint_metadata: constraints.metadata,
    loop_id: request.loop_id,
    round: request.round,
    goal_id: goalId,
    loop_objective: objective,
    criterion_statuses: criterionStatuses,
    warnings,
  });
  // L7 (v3.7.x): the state-file path is empty when the file is disabled —
  // prompts must never point at (or collapse content behind) a file that
  // writeStateFile will not create. An empty path propagates into the
  // assembler's pointer lines and the L1 collapse gate below. v4.1.7: the
  // same empty path is the inline fallback when LoopForge could not publish
  // the derived file (LoopForge's own fact, never Agent input).
  const stateFileAvailable = policy.state_file.enabled &&
    request.state_file_unavailable !== true;
  const statePath = stateFileAvailable
    ? `${policy.state_file.directory}/${request.loop_id}-state.md`
    : "";
  // The recovery brief is a current-round fact, computed once and shared by
  // the state file, the prompt and the evaluation block. It never becomes
  // prompt control state.
  const recoveryBrief = committedRecoveryBrief(
    request.loop_id,
    request.round,
    context,
    request.restore_verified === true,
    pendingDirective,
  );
  // v4.1.5: resolve the answered operator exchanges the held round references.
  // The Vault records are the authority; a missing/unreadable record makes the
  // compile fail closed before any prompt or artifact escapes.
  const operatorAssistance = resolveOperatorAssistance(
    history.entries,
    request.operator_assistance_request_ids ?? [],
    request.pending_operator_assistance_request_id,
    { loopId: request.loop_id, round: request.round },
  );
  response.operatorAcceptance = operatorAcceptance ?? committedAcceptance ?? {
    task: request.task,
    success_criteria: [...objective.success_criteria],
    hard_constraints: [...objective.hard_constraints],
    ...(objective.criterion_bindings
      ? { criterion_bindings: structuredClone(objective.criterion_bindings) }
      : {}),
  };
  const { plan: inputPlan } = planInputs([...windowRounds.flatMap(r =>
    r.sources?.inputs.filter(i => i.origin === "operator") ?? []), ...request.held_sources?.inputs ?? []],
    priorBranchRefs(history), request.held_sources);
  const state = createCanonicalLoopState(request, response, statePath, {
    lastWorkspaceChangeRound: lastObservedWorkspaceChange(windowRounds),
    // 3.9.3: the same previous-round bundle the level decision used. This is
    // what keeps corrections/blockers/remaining/progress identical on live,
    // resume, and unpause compiles.
    // v3.9.5: the committed flag is what keeps a caller fallback out of the
    // prompt/state narrative.
    previousRound: { ...previous, committed: previous.view !== null },
    recoveryBrief,
    loopMemory,
    inputPlan,
    context: {
      round: request.round,
      attempt: request.attempt,
      mode: boundary.mode,
      reason: boundary.reason,
      invocationStartRound,
    },
    evidenceHistory: windowRounds
      .map((view) => view.evidencePosture)
      .filter((posture): posture is NonNullable<typeof posture> => posture !== null)
      .slice(-5),
    recoveryHistory: history.directives.map((view) => ({
      round: view.round,
      redoRound: view.recovery?.target.redo_round ?? 0,
      targetCheckpointId: view.recovery?.target.checkpoint_id ?? "",
      reason: view.recovery?.reason ?? "",
      skippedFiles: [...(view.recovery?.skipped_files ?? [])],
      abandonedRounds: [...(view.recovery?.abandoned_rounds ?? [])],
      memoryUpsertedIds: (view.recovery?.memory_patch?.upsert ?? [])
        .map((entry) => entry.id),
    })),
    // v4.1.5: the answered operator exchanges for this round. Derived here,
    // from the committed Vault records, and shared by the state file and the
    // prompt assembler.
    operatorAssistance,
    // v4.1.4: the finding history is the committed governance rejection
    // events, exactly as explain lists them (an unreadable projection lists
    // none, as metrics do).
    rejectionHistory: (history.governance.valid ? history.governanceEvents : [])
      .flatMap((event) => event.kind === "enforcement_rejected" &&
          event.loopId === request.loop_id
        ? [{
            round: event.round,
            attempt: event.attempt,
            checkId: event.checkId,
            reason: event.reason,
            findingIds: [...event.findingIds],
          }]
        : []),
  });
  const markdown = stateFileAvailable ? renderCanonicalStateMarkdown(state, {
    // v3.7.1: retry attempts are marked in the derived view (attempt is
    // request context, not a committed fact). The Recovery Brief renders in
    // the Recent tier only while a committed Agent recovery directive is this
    // round's record; the redo commit removes it by construction.
    attempt: request.attempt,
    recoveryBrief,
    context: {
      round: request.round,
      attempt: request.attempt,
      mode: boundary.mode,
      reason: boundary.reason,
      invocationStartRound,
    },
  }) : undefined;

  // v3.8.1: the L2 budget is a FIXED ceiling. The v2.4 adaptive budget
  // scaled it by round count, milestone count and sub-goal count, which made
  // the prompt's allowed content depend on how long the loop had been running
  // rather than on the facts of this round — the same loop could render a
  // section at round 5 and silently drop it at round 50.
  //
  // v3.9.5: L2 never embeds the monolithic state markdown. The prompt is a
  // current-governance projection; full history stays in the optional state
  // file / replay / audit.
  const event = request.delivery_event ?? (boundary.reason === "invocation_recovery" ? "lost"
    : request.attempt > 1 ? "retry" : pendingDirective ? "redo" : request.round === 1 ? "first" : "continue");
  const independent = level === "l2" && ["continue", "lost", "takeover"].includes(event);
  const tools = toolLookup(windowRounds, { sources: request.held_sources });
  const artifact = assemblePromptArtifact({
    state,
    handoff: pendingDirective ? null : directHandoff(previous.view, request.round),
    delivery: { event, independent,
      initial: initialInput(request.loop_id, acceptance),
      toolAt(ref) {
        const row = tools(ref);
        return row && toolView(ref, row, true);
      },
      observationAt: observationLookup(windowRounds, {
        sources: request.held_sources, beforeEvidence: request.held_observations,
      }),
      changes: boundaryChanges(request.held_sources, previous.view?.evidencePosture),
      scope: request.held_sources?.heldId ?? response.loop_id,
      head: digest([windowRounds.at(-1)?.transactionId, history.governanceEvents.at(-1)?.eventId,
        request.held_sources, heldDreams.length, policy.version]) },
    level,
    budgets: {
      l0: policy.prompt.l0_max_chars,
      l1: policy.prompt.l1_max_chars,
      l2: policy.prompt.l2_max_chars,
    },
    attempt: request.attempt,
    warnings,
    // v3.9.4: the SAME committed Agent-recovery facts the state file renders. The
    // recovery section is part of the artifact, so the delivered prompt is
    // exactly `artifact.renderedPrompt` (no post-compile prepend).
    recoveryBrief,
    // v4.1.1: the ONE context boundary. Loop Memory rides on the canonical
    // state, so the assembler reads the same projection the state carries.
    contextMode: boundary.mode,
    contextReason: boundary.reason,
  });
  // Source identity is independent of the bytes selected for display.
  const sources = request.held_sources;
  if (sources?.toolObservations?.length) artifact.toolDigest = toolDigest(sources);
  if (sources && (sources.inputs.length || artifact.toolDigest))
    artifact.inputDigest = inputDigest(sources.inputs, artifact.toolDigest);
  response.prompt = artifact.renderedPrompt;
  response.prompt_artifact = artifact;
  if (markdown !== undefined) {
    artifact.stateFileDigest = stateFileDigest(statePath, markdown);
    response.state_file_content = markdown;
  }
  response.truncated_sections = truncatedSectionsOf(artifact);
  response.compiled = {
    task: objective.objective,
    goalId: response.goal_id,
    planConstraints,
  };
  return response;
}
