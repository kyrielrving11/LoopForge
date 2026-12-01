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
import { emptyCommittedHistory, historyWindow, loadCommittedHistory, } from "./history.js";
import { afterObservations, deriveInterRoundDrift, driftedEntrypoints, } from "./evidence-provider.js";
import { declaresBlocked, effectiveOutcome } from "./round-outcome.js";
import { buildRejectionPrompt, evaluateRoundGate } from "./round-gate.js";
import { logEvent } from "./observability.js";
import { deriveEvidencePosture } from "./evidence-posture.js";
import { getPolicy } from "./policy.js";
// ── RoundCoordinator ───────────────────────────────────────────────────────
export class RoundCoordinator {
    store;
    constructor(store) {
        this.store = store;
    }
    /** Process a single round's self-evaluation through the decision pipeline:
     *  gate → posture → stop declaration mapping. */
    processRound(input) {
        const { loopId, currentRound, maxRounds, selfEval, consecutiveRejections, evidenceDeltas, } = input;
        const agentOutcome = effectiveOutcome(selfEval);
        // ── 1. Load committed history once ──────────────────────────────────
        const history = input.history ?? (this.store
            ? loadCommittedHistory(this.store, loopId)
            : emptyCommittedHistory(loopId));
        // The previous committed branch round, never a session copy.
        const committedRounds = historyWindow(history, currentRound);
        const previousCommittedView = committedRounds.length > 0
            ? committedRounds[committedRounds.length - 1]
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
            gateEntries: history.entries.filter((entry) => String(entry.task_id ?? "").startsWith(`loop:${loopId}:gate:`)),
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
        const evaluationResult = (result) => ({
            ...result,
            evidencePosture: evaluationPosture,
            agentOutcome,
        });
        if (roundGate.decision.action === "reject") {
            const enforceResult = roundGate.decision;
            const newRejections = consecutiveRejections + 1;
            const rejectionPrompt = buildRejectionPrompt(currentRound, enforceResult, verificationFlags);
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
            const enforceResult = roundGate.decision;
            const terminateReason = "enforcement_terminated";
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
            const reason = declaresBlocked(selfEval)
                ? "blocked"
                : agentOutcome === "success"
                    ? "completed"
                    : agentOutcome === "partial"
                        ? "incomplete"
                        : "failed";
            return evaluationResult({
                action: "stop",
                stopReason: reason,
                verificationFlags: [],
            });
        }
        // Max rounds is an independent hard boundary.
        if (currentRound >= maxRounds) {
            return evaluationResult({
                action: "stop",
                stopReason: "max_rounds",
                verificationFlags: [],
            });
        }
        // ── 5. Continue — caller compiles next round ────────────────────────
        return evaluationResult({
            action: "continue",
            verificationFlags: [],
        });
    }
}
//# sourceMappingURL=round-coordinator.js.map