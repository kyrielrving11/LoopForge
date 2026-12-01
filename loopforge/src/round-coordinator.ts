/** RoundCoordinator — the round-boundary pipeline (v1.17 / v4.1.4).
 *
 *  Three steps, in this order:
 *
 *    round gate → evidence posture → stop declaration mapping
 *
 *  The gate has exactly two machine vetoes (`evaluateRoundGate`). The posture
 *  is a pure observation projection, derived once here and persisted with the
 *  accepted transaction. The stop reason is a pure mapping of the Agent's
 *  declaration — `completed` means the success stop passed the gate, never a
 *  machine verification verdict.
 *
 *  Persistence is owned by round-transaction.ts so reject paths remain
 *  side-effect free and accepted decisions can be replayed idempotently.
 */

import type { LoopStore } from "./loop-store.js";
import {
  emptyCommittedHistory,
  historyWindow,
  loadCommittedHistory,
  type CommittedHistory,
} from "./history.js";
import type { MachineObservation } from "./protocol.js";
import type { ObservationDelta } from "./evidence-provider.js";
import type {
  EnforcementResult,
  EvidencePosture,
  RoundOutcome,
  SelfEvaluation,
  StopReason,
  VerificationFlag,
} from "./protocol.js";
import {
  afterObservations,
  deriveInterRoundDrift,
  driftedEntrypoints,
} from "./evidence-provider.js";
import type { RoundTransactionSnapshot } from "./round-transaction.js";
import { declaresBlocked, effectiveOutcome } from "./round-outcome.js";
import { buildRejectionPrompt, evaluateRoundGate } from "./round-gate.js";
import { logEvent } from "./observability.js";
import { deriveEvidencePosture } from "./evidence-posture.js";
import { getPolicy } from "./policy.js";

// ── Types ──────────────────────────────────────────────────────────────────

/** Input to a single round processing step. */
export interface RoundProcessInput {
  loopId: string;
  currentRound: number;
  maxRounds: number;
  /** The pre-commit history loaded once by the advance path. When absent,
   *  this coordinator loads it itself (direct/library callers). */
  history?: CommittedHistory;
  /** The agent's self-evaluation for this round. */
  selfEval: SelfEvaluation;
  /** How many consecutive rounds have been rejected by enforcement. */
  consecutiveRejections: number;
  /** Which check rejected the previous round — the ladder counts the check's
   *  own streak. */
  lastRejectionCheck?: string;
  /** Evidence snapshots from configured providers. */
  evidenceDeltas?: ObservationDelta[];
  /** Full round-start observations for drift facts. */
  beforeEvidence?: MachineObservation[];
  /** Present when this round is a verified recovery redo. */
  restore?: RoundTransactionSnapshot["restore"];
  /** This submission's after observations. */
  afterEvidence?: MachineObservation[];
  /** The trusted round-start fingerprint of every configured command's
   *  entrypoint files. Its presence makes an observably unchanged entrypoint
   *  a fact (`entrypointChanged: false`). */
  entrypointTrust?: Record<string, string>;
}

/** Result of processing a round through the coordinator. */
export interface RoundProcessResult {
  /** What the caller should do next. */
  action: "continue" | "stop" | "reject" | "terminate" | "recovery";
  /** The Agent's recovery reason (recovery directives only). */
  reason?: string;
  /** Committed rollback directive facts. */
  recovery?: import("./protocol.js").RecoveryDirective;
  /** Reason for stop (set when action is "stop" or "terminate"). */
  stopReason?: StopReason;
  /** Rejection prompt (set when action is "reject"). */
  rejectionPrompt?: string;
  /** The rejected/terminated attempt's findings. v4.1.4 (D14): present ONLY
   *  on a rejected or terminated attempt. An accepted round, a stop and a
   *  rollback directive commit without it — the gate has no warn/info
   *  checks, so there is nothing to commit. */
  verificationFlags?: VerificationFlag[];
  /** Enforcement reason (set when rejected or terminated). */
  enforcementReason?: string;
  /** The Agent-declared outcome; null only for a rollback directive. */
  agentOutcome: RoundOutcome | null;
  /** The ONE evidence posture, derived once per attempt and persisted with
   *  the accepted transaction. */
  evidencePosture: EvidencePosture;
  /** Which gate check fired (set when action is "reject" or "terminate"). */
  rejectionCheck?: string;
}

// ── RoundCoordinator ───────────────────────────────────────────────────────

export class RoundCoordinator {
  private store: LoopStore | undefined;

  constructor(store?: LoopStore) {
    this.store = store;
  }

  /** Process a single round's self-evaluation through the decision pipeline:
   *  gate → posture → stop declaration mapping. */
  processRound(
    input: RoundProcessInput,
  ): RoundProcessResult {
    const {
      loopId, currentRound, maxRounds,
      selfEval,
      consecutiveRejections,
      evidenceDeltas,
    } = input;

    const agentOutcome = effectiveOutcome(selfEval);

    // ── 1. Load committed history once ──────────────────────────────────
    const history = input.history ?? (this.store
      ? loadCommittedHistory(this.store, loopId)
      : emptyCommittedHistory(loopId));

    // The previous committed branch round, never a session copy.
    const committedRounds = historyWindow(history, currentRound);
    const previousCommittedView = committedRounds.length > 0
      ? committedRounds[committedRounds.length - 1]!
      : null;
    const interRoundDrift = deriveInterRoundDrift({
      previousRound: previousCommittedView?.round ?? null,
      previousAfter: previousCommittedView?.afterEvidence ?? null,
      currentBefore: input.beforeEvidence ?? null,
      restore: input.restore !== undefined,
      gitConfigured: (getPolicy().evidence.providers ?? []).includes("git"),
    });
    const deltas = evidenceDeltas ?? [];
    const after = input.afterEvidence ?? afterObservations(deltas);

    // The entrypoint drift is derived ONCE. It reads the filesystem, so a
    // second call could disagree with itself.
    const drifted = driftedEntrypoints(input.entrypointTrust);
    const driftedSet = new Set(drifted.map((entry) => entry.file));

    // ── 2. The ONE round gate ───────────────────────────────────────────
    const roundGate = evaluateRoundGate({
      selfEval,
      afterEvidence: after,
      gateEntries: history.entries.filter((entry) =>
        String(entry.task_id ?? "").startsWith(`loop:${loopId}:gate:`)),
      rejectionStreak: {
        checkId: input.lastRejectionCheck ?? null,
        consecutive: consecutiveRejections,
      },
    });
    const verificationFlags = roundGate.findings;

    // ── 3. The ONE evidence posture ─────────────────────────────────────
    const evaluationPosture = deriveEvidencePosture({
      round: currentRound,
      kind: "evaluation",
      afterEvidence: after,
      evidenceDeltas: deltas,
      entrypointDrift: driftedSet,
      entrypointBaselineAvailable: input.entrypointTrust !== undefined,
      interRoundDrift,
    });
    const evaluationResult = (
      result: Omit<RoundProcessResult, "evidencePosture" | "agentOutcome">,
    ): RoundProcessResult => ({
      ...result,
      evidencePosture: evaluationPosture,
      agentOutcome,
    });

    if (roundGate.decision.action === "reject") {
      const enforceResult: EnforcementResult = roundGate.decision;
      const newRejections = consecutiveRejections + 1;
      const rejectionPrompt = buildRejectionPrompt(
        currentRound, enforceResult, verificationFlags,
      );
      logEvent("enforcement_reject", {
        loopId,
        round: currentRound,
        reason: enforceResult.reason.slice(0, 120),
        check: enforceResult.check ?? "",
        consecutiveRejections: newRejections,
      });
      return evaluationResult({
        action: "reject",
        rejectionPrompt,
        verificationFlags,
        enforcementReason: enforceResult.reason,
        rejectionCheck: enforceResult.check,
      });
    }

    if (roundGate.decision.action === "terminate") {
      const enforceResult: EnforcementResult = roundGate.decision;
      const terminateReason: StopReason = "enforcement_terminated";
      logEvent("session_end", {
        loopId,
        stopReason: terminateReason,
        round: currentRound,
      });
      return evaluationResult({
        action: "terminate",
        stopReason: terminateReason,
        verificationFlags,
        enforcementReason: enforceResult.reason,
        rejectionCheck: enforceResult.check,
      });
    }

    // ── 4. Stop declaration mapping ─────────────────────────────────────
    //   blocked  → blocked
    //   success  → completed
    //   partial  → incomplete
    //   failed   → failed
    // The mapping is correct by construction; `completed` is the Agent's
    // success stop having passed the gate, never a machine verdict.
    if (!selfEval.should_continue) {
      const reason: StopReason = declaresBlocked(selfEval)
        ? "blocked"
        : agentOutcome === "success"
          ? "completed"
          : agentOutcome === "partial"
            ? "incomplete"
            : "failed";
      return evaluationResult({
        action: "stop",
        stopReason: reason,
      });
    }

    // Max rounds is an independent hard boundary.
    if (currentRound >= maxRounds) {
      return evaluationResult({
        action: "stop",
        stopReason: "max_rounds",
      });
    }

    // ── 5. Continue — caller compiles next round ────────────────────────
    return evaluationResult({
      action: "continue",
    });
  }
}
