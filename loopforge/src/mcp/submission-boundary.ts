/** The runtime's submission boundary — every check a submission must pass
 *  before a round may advance.
 *
 *  v3.8.1: it lives here, not in the MCP tool handler. `SessionManager` is the
 *  runtime's public entry point (`index.ts` exports it) and `RoundLifecycle`
 *  is internal, so a boundary in the transport meant a library caller, a
 *  future CLI command, or any direct `mgr.advance()` got NONE of it. The
 *  handler now only maps the result onto its tool envelope.
 *
 *  The placement is also what makes the ordering invariants hold. v4.0.0:
 *  `SessionManager` validates the `submissionHandle` (shape, session, exact
 *  held snapshot) BEFORE this boundary and before its queue/lease heartbeat.
 *  A stale handle short-circuits; only a matching handle's payload is judged
 *  here. AGENTS.md's durable-effect invariant is unchanged: an invalid
 *  evaluation must not save session state, write the Vault, run verification
 *  or enforcement gates, increment rejection state, or record metrics. The
 *  whole boundary still runs before the session queue and before the lease
 *  heartbeat.
 *
 *  This module derives the reference spaces the boundary reads from the same
 *  committed history window the prompt was compiled from, so the prompt and
 *  the boundary cannot disagree about them.
 */

import type { LoopStore } from "../loop-store.js";
import type {
  OperatorAcceptance,
  SubGoal,
} from "../protocol.js";
import type { ActiveContractView } from "../round-contract.js";
import { deriveActiveRoundContract } from "../round-contract.js";
import { deriveContractRequirement } from "../contract-requirement.js";
import type { CommittedHistory } from "../history.js";
import { historyWindow, loadCommittedHistory } from "../history.js";
import {
  boundedEmergedSubtasks,
  normalizeSelfEvaluation,
  parseSubGoalUpdates,
  validateContractShape,
  validateCoreSelfEvaluation,
  validateSubGoalUpdatesShape,
} from "../self-eval.js";
import type { ContractValidationError } from "../self-eval.js";
import type { SubmissionDiagnostic } from "../protocol.js";
import {
  deriveEmergedItems,
  deriveSubGoals,
  validateSubGoalUpdates,
} from "../subgoal-state.js";
import { deriveConfiguredCapability, isConfiguredCommand } from "../policy.js";
import {
  deriveLoopMemory,
  emptyLoopMemoryView,
  validateLoopMemoryPatch,
} from "../loop-memory.js";
import {
  canonicalContractItemText,
  deriveCriterionId,
  isRecord,
  uniqueNormalized,
} from "../token-utils.js";
import { latestObjective } from "../loop-compiler.js";
import {
  deriveConstraintProvenance,
  resolveConstraintRetractions,
  type ConstraintProvenance,
} from "../constraint-lifecycle.js";
import { getPolicy } from "../policy.js";
import type { AdvanceResult } from "./round-lifecycle.js";

/** What the submission boundary needs from a session. Structural, so both the
 *  session manager and the boundary can pass their own view of it. */
export interface CompileContextSession {
  loopId: string;
  currentRound: number;
  maxRounds?: number;
  roundSnapshot?: {
    attempt?: number;
    operatorAcceptance?: OperatorAcceptance;
    compiled?: { constraintsActive: string[]; constraintsRetired: string[] };
  } | null;
}

/** The reference spaces a submission is judged against, derived from the SAME
 *  committed history window the prompt was compiled from. One store read and
 *  one derivation; a space is `null` only when it cannot be observed. */
interface SubmissionReferenceFacts {
  subGoals: SubGoal[] | null;
  criteria: ReadonlyArray<{ id: string; text: string }> | null;
  /** The current prompt's active constraints with derived provenance. */
  constraints: ReadonlyArray<{ text: string; provenance: ConstraintProvenance }> | null;
  /** Retractions already committed on the current branch. */
  previouslyRetired: ReadonlyArray<string>;
}

function referenceFactsFor(
  history: CommittedHistory,
  session: CompileContextSession,
): SubmissionReferenceFacts {
  try {
    const entries = history.entries;
    const windowRounds = historyWindow(history, session.currentRound);
    const subGoals = deriveSubGoals({
      loopId: session.loopId,
      currentRound: session.currentRound,
      rounds: windowRounds,
    });
    // v3.9.6: the held acceptance is the operator fact. Committed objective
    // lineage is the fallback for a snapshot that predates it — never a
    // second compile of mutable session state.
    const objective = session.roundSnapshot?.operatorAcceptance
      ? {
          objective: session.roundSnapshot.operatorAcceptance.task,
          success_criteria: session.roundSnapshot.operatorAcceptance.success_criteria,
          hard_constraints: session.roundSnapshot.operatorAcceptance.hard_constraints,
          created_at_round: 1,
          loop_id: session.loopId,
        }
      : latestObjective(
          session.loopId,
          { results: entries },
          history,
        );
    const criteriaTexts: ReadonlyArray<string> | null =
      objective?.success_criteria ?? null;
    const criteria = criteriaTexts === null
      ? null
      : uniqueNormalized([...criteriaTexts]).map((text) => ({
          id: deriveCriterionId(text),
          text,
        }));

    // The held prompt's compile stamped the exact active set it rendered.
    // This is the same text set the prompt carried; provenance is re-derived
    // from the committed window, never from a second ledger.
    const rawActive = session.roundSnapshot?.compiled?.constraintsActive ?? null;
    const pending = history.pendingDirective?.recovery?.target.redo_round ===
        session.currentRound
      ? history.pendingDirective
      : null;
    const preservedDiscoveries = pending?.recovery &&
      getPolicy().engine.recovery_preserve_discoveries
      ? pending.recovery.skipped_discoveries
      : [];
    const roundOnePlan = session.currentRound === 1
      ? objective?.hard_constraints ?? []
      : [];
    const constraints = rawActive === null
      ? null
      : uniqueNormalized(rawActive).map((text) => ({
          text,
          provenance: deriveConstraintProvenance({
            text,
            objective,
            windowRounds,
            roundOnePlan,
            preservedDiscoveries,
            preservedRound: pending?.round,
          }),
        }));
    const previouslyRetired = uniqueNormalized(
      windowRounds.flatMap((round) =>
        round.compiledRetirements ?? round.retractedConstraints ?? []),
    );
    return { subGoals, criteria, constraints, previouslyRetired };
  } catch {
    return {
      subGoals: null,
      criteria: null,
      constraints: null,
      previouslyRetired: [],
    }; // projection degrades gracefully
  }
}

/** The sub-goal set an agent may legitimately reference: the committed set the
 *  prompt carried, PLUS this submission's own `emerged_subtasks` — a sub-goal
 *  may be created and referenced (or transitioned) in one round. Null when it
 *  cannot be observed. */
export function knownSubGoalsFor(
  session: CompileContextSession,
  emerged: string[],
  knownSubGoals: ReadonlyArray<SubGoal> | null,
): SubGoal[] | null {
  if (!knownSubGoals) return null;
  const known = [...knownSubGoals];
  for (const item of deriveEmergedItems(session.loopId, session.currentRound, emerged)) {
    if (!known.some((subGoal) => subGoal.id === item.id)) {
      known.push({
        id: item.id,
        description: item.description,
        status: "pending",
        declared_at_round: session.currentRound,
        status_changed_at_round: session.currentRound,
        priority: known.length,
      });
    }
  }
  return known;
}

/** The ACTIVE Round Contract governing a session's next round — ONE
 *  derivation, shared by the session's public view and the boundary. */
export function activeContractFrom(
  history: CommittedHistory,
  session: { loopId: string; currentRound: number },
): ActiveContractView | null {
  return deriveActiveRoundContract(
    historyWindow(history, session.currentRound),
  );
}

/** Compatibility wrapper for callers without a request context: ONE read. */
export function activeContractOf(
  store: LoopStore,
  session: { loopId: string; currentRound: number },
): ActiveContractView | null {
  return activeContractFrom(
    loadCommittedHistory(store, session.loopId),
    session,
  );
}

/** The boundary's outcome. `submissionError` is shaped for `AdvanceResult` so
 *  a caller maps it straight onto its error envelope. */
export type SubmissionBoundary =
  | {
      ok: true;
      evaluation: ReturnType<typeof normalizeSelfEvaluation>["evaluation"];
      diagnostics: SubmissionDiagnostic[];
      submittedFields: string[];
    }
  | {
      ok: false;
      stopDetail: string;
      submissionError: NonNullable<AdvanceResult["submissionError"]>;
    };

/** Map a strict boundary error onto the same diagnostic vocabulary, without
 *  persisting it. Strict failures are returned only for that attempt. */
function rejectedDiagnostic(
  path: string,
  code: string,
  detail: string,
): SubmissionDiagnostic {
  return { path, code, handling: "rejected", detail };
}

const EVALUATION_REQUIRED =
  "A structured evaluation object is required. Resubmit the same submissionHandle " +
  "with outcome, output_summary, constraint_violations, and should_continue.";

/** A contract refusal is either a malformed declaration or a coverage/stop
 *  rule. The detailed reason is always in `contract_errors`; this top-level
 *  sentence must not call a coverage refusal "malformed". */
function contractRefusalDetail(errors: ContractValidationError[]): string {
  if (errors.some((error) => error.reason === "contract_on_stop")) {
    return "A stopping or blocked round cannot leave a round_contract for the " +
      "next round. Remove it and resubmit the same submissionHandle.";
  }
  if (errors.some((error) => error.reason === "contract_required")) {
    return "This continuing round must leave an active Round Contract for the " +
      "next round. Submit round_contract with a work_item and at least one " +
      "item bound to a configured command, then resubmit the same " +
      "submissionHandle.";
  }
  return "The Round Contract declaration or its item claims are malformed. " +
    "Fix them and resubmit the same submissionHandle.";
}

/** THE submission boundary. Five checks, in this order, all of them before
 *  anything durable happens.
 *
 *  Two are STRUCTURAL boundaries that REJECT rather than normalize:
 *  `subgoal_updates` (machine-processable state transitions) and the Round
 *  Contract declaration together with its item claims. Everything else about
 *  an evaluation is normalized leniently by `buildSelfEvaluation` instead of
 *  rejecting a round over a reporting detail — that split is deliberate and is
 *  the whole of the strict/lenient contract.
 *
 *  The reference spaces (active item ids, known sub-goal ids) are facts about
 *  the loop, not properties of the payload, so each is `null` — fail open,
 *  shape checks still strict — when it cannot be observed. An unobserved
 *  session is different from a session with no active contract: the latter is
 *  an observed EMPTY space and an item claim in it is false. */
export function validateSubmission(
  store: LoopStore,
  session: CompileContextSession | undefined,
  submission: unknown,
  /** v4.1.0: the request's ONE history snapshot. When absent, this boundary
   *  loads exactly once (library/test callers). */
  history?: CommittedHistory,
): SubmissionBoundary {
  if (!isRecord(submission)) {
    return {
      ok: false,
      stopDetail: EVALUATION_REQUIRED,
      submissionError: {
        code: "evaluation_invalid",
        details: {
          missing: ["evaluation"],
          invalid: [{ field: "evaluation", expected: "object" }],
          diagnostics: [
            rejectedDiagnostic("evaluation", "invalid_value",
              "expected an evaluation object"),
          ],
        },
      },
    };
  }
  const core = validateCoreSelfEvaluation(submission);
  if (core.missing.length > 0 || core.invalid.length > 0) {
    return {
      ok: false,
      stopDetail: EVALUATION_REQUIRED,
      submissionError: {
        code: "evaluation_invalid",
        details: {
          ...core,
          diagnostics: [
            ...core.missing.map((field) =>
              rejectedDiagnostic(field, "required", "core field is required")),
            ...core.invalid.map((item) =>
              rejectedDiagnostic(item.field, "invalid_value",
                `expected ${item.expected}`)),
          ],
        },
      },
    };
  }
  // The emerged set is part of BOTH referential spaces below. It goes through
  // the SAME normalization the committed evaluation uses: the sub-goal ids are
  // derived by ORDINAL over this list, so bounding it differently here let the
  // boundary accept a transition to a sub-goal the prompt never carried.
  const emerged = boundedEmergedSubtasks(submission.emerged_subtasks);
  const subgoalShapeErrors = validateSubGoalUpdatesShape(submission);
  if (subgoalShapeErrors.length > 0) {
    return {
      ok: false,
      stopDetail: "subgoal_updates is malformed. Fix the entries and resubmit the same submissionHandle.",
      submissionError: {
        code: "evaluation_invalid",
        details: {
          missing: [],
          invalid: [],
          subgoal_errors: subgoalShapeErrors,
          diagnostics: subgoalShapeErrors.map((error) =>
            rejectedDiagnostic(error.field, error.reason, error.detail)),
        },
      },
    };
  }
  const referenceHistory = session
    ? history ?? loadCommittedHistory(store, session.loopId)
    : undefined;
  const facts = session && referenceHistory
    ? referenceFactsFor(referenceHistory, session)
    : null;
  // v4.1.1: Loop Memory is validated against the same committed branch the
  // prompt was compiled from. A malformed patch is a structural defect: the
  // round is refused with zero side effects (no memory change, no Vault
  // write, no round advance). Recovery requests validate their upsert-only
  // patch the same way in the recovery action.
  const memoryIssues = submission.memory_patch === undefined
    ? []
    : validateLoopMemoryPatch(
        submission.memory_patch,
        session && referenceHistory
          ? deriveLoopMemory(referenceHistory, session.currentRound)
          : emptyLoopMemoryView(),
        { allowRemove: true },
      ).issues;
  if (memoryIssues.length > 0) {
    return {
      ok: false,
      stopDetail:
        "memory_patch is malformed or over its limits. Fix the entries and " +
        "resubmit the same submissionHandle.",
      submissionError: {
        code: "evaluation_invalid",
        details: {
          missing: [],
          invalid: [],
          memory_errors: memoryIssues,
          diagnostics: memoryIssues.map((issue) =>
            rejectedDiagnostic(issue.path, issue.code, issue.detail)),
        },
      },
    };
  }
  const known = session ? knownSubGoalsFor(session, emerged, facts?.subGoals ?? null) : null;
  const updates = parseSubGoalUpdates(submission.subgoal_updates);
  if (updates.length > 0 && known) {
    const referentialErrors = validateSubGoalUpdates(known, updates).map((error) => ({
      field: "subgoal_updates",
      reason: error.reason,
      detail: `${error.reason.replace(/_/g, " ")}: ${error.id}`,
    }));
    if (referentialErrors.length > 0) {
      return {
        ok: false,
        stopDetail:
          "subgoal_updates references a sub-goal this loop does not have, a " +
          "terminal one, or an illegal transition. Fix the entries and " +
          "resubmit the same submissionHandle.",
        submissionError: {
          code: "evaluation_invalid",
          details: {
            missing: [],
            invalid: [],
            subgoal_errors: referentialErrors,
            diagnostics: referentialErrors.map((error) =>
              rejectedDiagnostic(error.field, error.reason, error.detail)),
          },
        },
      };
    }
  }
  const retraction = resolveSubmissionRetractions(facts, submission);
  if (retraction.errors.length > 0) {
    return {
      ok: false,
      stopDetail:
        "retracted_constraints may only name active Agent-discovered constraints; " +
        "operator criteria/hard constraints and plan constraints are not retractable. " +
        "Remove them and resubmit the same submissionHandle.",
      submissionError: {
        code: "evaluation_invalid",
        details: {
          missing: [],
          invalid: [],
          retraction_errors: retraction.errors,
          diagnostics: retraction.errors.map((error) =>
            rejectedDiagnostic(error.field, error.reason, error.detail)),
        },
      },
    };
  }
  const contractErrors = contractShapeErrors(
    session,
    submission,
    facts?.criteria ?? null,
    referenceHistory,
  );
  if (contractErrors.length > 0) {
    return {
      ok: false,
      stopDetail: contractRefusalDetail(contractErrors),
      submissionError: {
        code: "contract_invalid",
        details: {
          missing: [],
          invalid: [],
          contract_errors: contractErrors,
          diagnostics: contractErrors.map((error) =>
            rejectedDiagnostic(error.field, error.reason, error.detail)),
        },
      },
    };
  }
  const normalized = normalizeSelfEvaluation(submission, {
    knownCriterionRefs: facts?.criteria ?? null,
    maxDiscoveredConstraints:
      getPolicy().evolution.max_discovered_constraints_per_round,
  });
  return {
    ok: true,
    evaluation: normalized.evaluation,
    // No-op retractions are visible as diagnostics; they never reject and
    // never appear as effective effects.
    diagnostics: [
      ...retraction.noopDiagnostics,
      ...normalized.diagnostics,
    ],
    submittedFields: normalized.submittedFields,
  };
}

function resolveSubmissionRetractions(
  facts: SubmissionReferenceFacts | null,
  submission: Record<string, unknown>,
): {
  errors: Array<{ field: string; reason: string; detail: string }>;
  noopDiagnostics: SubmissionDiagnostic[];
} {
  const targets = Array.isArray(submission.retracted_constraints)
    ? submission.retracted_constraints.filter(
        (item): item is string => typeof item === "string")
    : [];
  if (targets.length === 0 || !facts?.constraints) {
    return { errors: [], noopDiagnostics: [] };
  }
  const newDiscoveries = Array.isArray(submission.discovered_constraints)
    ? submission.discovered_constraints.filter(
        (item): item is string => typeof item === "string")
    : [];
  const resolved = resolveConstraintRetractions({
    targets,
    active: facts.constraints,
    newDiscoveries,
    previouslyRetired: facts.previouslyRetired,
  });
  return {
    errors: resolved.errors.map((error) => ({
      field: "retracted_constraints",
      reason: error.reason,
      detail: error.detail,
    })),
    noopDiagnostics: resolved.noops.map((noop) => ({
      path: "retracted_constraints",
      code: noop.reason,
      handling: "dropped",
      detail: `${noop.target}: ${noop.reason.replace(/_/g, " ")}`,
    })),
  };
}

function contractShapeErrors(
  session: CompileContextSession | undefined,
  submission: Record<string, unknown>,
  criteria: ReadonlyArray<{ id: string; text: string }> | null,
  history: CommittedHistory | undefined,
): ContractValidationError[] {
  const active = session && history ? activeContractFrom(history, session) : null;
  const shapeErrors = validateContractShape(submission, {
    activeItemIds: session
      ? new Set((active?.items ?? []).map((item) => item.id))
      : null,
    // v4.0.6: the `supersedes` modifier is a STRUCTURAL boundary like the
    // contract itself. Target identity and "successor acceptance content
    // actually changed" are checked only when the active contract was
    // observable; structure stays strict either way.
    observed: session !== undefined,
    activeContractId: session ? active?.id ?? null : null,
    activeItemIdentities: active
      ? new Set(active.items.map((item) => canonicalContractItemText(item)))
      : null,
    knownCriterionIds: criteria
      ? new Set(criteria.map((criterion) => criterion.id))
      : null,
    isConfiguredCommand,
  });
  if (!session) return shapeErrors;

  // v4.0.6: contract coverage BEFORE round advancement, always with
  // closure="open" — this attempt's evidence cannot be assumed to close the
  // active contract. `contract_required` uses the SAME derivation as the
  // post-evidence gate.
  const errors: ContractValidationError[] = [...shapeErrors];
  const proposalPresent = submission.round_contract !== undefined;
  const shouldContinue = submission.should_continue !== false;
  const blocked = submission.outcome === "blocked";
  const requirement = deriveContractRequirement({
    shouldContinue,
    blocked,
    proposalPresent,
    activeContract: active,
    closure: "open",
    contractCapability:
      deriveConfiguredCapability(getPolicy()).verificationConfigured,
    successorRoundAvailable:
      session.maxRounds === undefined || session.currentRound < session.maxRounds,
  });
  if (requirement.required) {
    errors.push({
      field: "round_contract",
      reason: "contract_required",
      detail:
        requirement.reason === "no_active_contract"
          ? "an after-capable verification command is configured and this round " +
            "continues, but no Round Contract is active for the next round and " +
            "none was proposed; submit round_contract (work_item + items with " +
            "verify_with)"
          : "the active Round Contract closed and this round continues, but no " +
            "successor round_contract was proposed; submit the next slice's " +
            "contract",
    });
  }
  if (proposalPresent && (!shouldContinue || blocked)) {
    errors.push({
      field: "round_contract",
      reason: "contract_on_stop",
      detail: !shouldContinue
        ? "round_contract activates a NEXT-round contract; it cannot be submitted " +
          "with should_continue=false — a stopping round must not leave an " +
          "unused contract"
        : "round_contract cannot be submitted with outcome=blocked — a blocked " +
          "round closes the contract and must not leave an unused successor",
    });
  }
  if (proposalPresent && shouldContinue && !blocked &&
      session.maxRounds !== undefined && session.currentRound >= session.maxRounds) {
    errors.push({
      field: "round_contract",
      reason: "contract_on_stop",
      detail:
        "This is the final configured round and has no successor consumer; " +
        "remove round_contract and resubmit the same submissionHandle.",
    });
  }
  return errors;
}
