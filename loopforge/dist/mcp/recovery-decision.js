/** Pure recovery routing. The caller owns leases, I/O and all transitions.
 *  Only a committed directive can require a workspace restore. */
import { isHeldUpdate } from "../context-delivery.js";
/** The snapshot decoder already binds a restore marker to its branch and round. */
export function needsRestore(pending, snapshot) {
    return !!pending && (snapshot?.restore?.directiveTransactionId !== pending.transaction_id ||
        snapshot.round !== pending.target.redo_round);
}
/** Governance validity and terminal decisions are checked before this point.
 *  A verified redo falls through to normal held-round handling, including
 *  assistance and cold handoff. A missing retry prompt keeps its before-image. */
export function decideResume(facts) {
    if (facts.decidedAttempt)
        return { kind: "stalled" };
    if (facts.restoreRequired)
        return { kind: "restore" };
    if (facts.committed)
        return { kind: "reconcile" };
    if (facts.operatorRequest)
        return { kind: "operator" };
    if (facts.rejectedAttempt !== undefined) {
        return {
            kind: "retry",
            invocationRecovery: facts.invocationLost,
        };
    }
    if (!facts.heldContext)
        return { kind: "prepare" };
    // L2 describes how the attempt began. An in-place update still depends
    // on the lost conversation, as would an ordinary instruction refresh.
    if (facts.invocationLost && (facts.heldContext !== "fresh_invocation" ||
        facts.hasInstruction || (facts.heldEvent && isHeldUpdate(facts.heldEvent)))) {
        return { kind: "recover_invocation" };
    }
    return { kind: "redeliver" };
}
export function invocationRecoveryIssue(mode, attempt, retry) {
    if (mode === "same_invocation")
        return null;
    if (!retry) {
        return "The held in-context retry has no retry context, so the same attempt cannot be recompiled in cold context.";
    }
    if (retry.attempt !== attempt || retry.rejectedAttempt + 1 !== attempt) {
        return "The held retry context does not match the held attempt, so the same attempt cannot be recompiled in cold context.";
    }
    return null;
}
//# sourceMappingURL=recovery-decision.js.map