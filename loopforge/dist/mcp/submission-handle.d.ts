/** v4.0.0: the ONE submission-handle projection and validator.
 *
 *  A handle bundles the three identities a held-round call needs. It is derived
 *  from the persisted session snapshot on every response and is never written
 *  to durable state. This module is deliberately free of I/O and of the
 *  `McpSession` import: `round-lifecycle.ts` needs the factory, so importing
 *  that module here would create a cycle.
 */
import type { SubmissionHandle } from "../protocol.js";
import type { RoundTransactionSnapshot } from "../round-transaction.js";
/** The structural session view the handle predicate needs. */
export interface HeldSessionView {
    sessionId: string;
    currentRound: number;
    status: "running" | "stopped" | "stalled" | "paused";
    roundSnapshot?: RoundTransactionSnapshot | null;
}
/** THE held-prompt predicate. A snapshot is held only when it names the current
 *  round and the exact prompted attempt the artifact was rendered for. A
 *  committed/terminated/stopped/retrying snapshot must never expose a handle:
 *  returning a stale prompt as "held" is the failure mode this predicate
 *  closes. */
export declare function heldPromptSnapshot(session: HeldSessionView | undefined): RoundTransactionSnapshot | null;
/** Derive the handle from the held snapshot. Never recomputes the transaction
 *  id (the snapshot's identity is the authority), never reads the vault, and
 *  never mutates the session. */
export declare function makeSubmissionHandle(session: HeldSessionView | undefined): SubmissionHandle | null;
/** Strict shape parsing: a plain object with exactly the three non-empty
 *  string fields. No trimming, case folding, prefix matching, or defaults. */
export declare function parseSubmissionHandle(raw: unknown): SubmissionHandle | null;
export type SubmissionHandleMismatchReason = "no_held_prompt" | "session" | "round" | "transaction" | "attempt";
export type SubmissionHandleFailure = {
    ok: false;
    code: "submission_handle_required";
    reason: "shape";
    mismatched: [];
    current: null;
    detail: string;
} | {
    ok: false;
    code: "session_not_found";
    reason: "session";
    mismatched: [];
    current: null;
    detail: string;
} | {
    ok: false;
    code: "submission_handle_mismatch";
    reason: SubmissionHandleMismatchReason;
    mismatched: string[];
    current: SubmissionHandle | null;
    detail: string;
};
export type SubmissionHandleCheck = {
    ok: true;
    handle: SubmissionHandle;
    snapshot: RoundTransactionSnapshot;
} | SubmissionHandleFailure;
/** Exact comparison against the held snapshot. The caller resolves the session
 *  by `handle.sessionId`; this function owns every field comparison so no
 *  second anchor rule can appear in the lifecycle or transport. */
export declare function validateSubmissionHandle(raw: unknown, session: HeldSessionView | undefined): SubmissionHandleCheck;
/** The one deterministic warning used whenever a stale handle returns the
 *  held prompt. It names no ids and never changes with the attempt. */
export declare function staleHandleWarning(): string;
/** v4.1.7: why a held prompt's handle cannot (or should not) be delivered. */
export type HeldHandleReason = "no_held_prompt" | "stopped" | "governance_invalid" | "loop_terminal" | "attempt_decided" | "round_already_committed" | "lease_lost";
export type HeldHandleNext = "loopforge_next" | "loopforge_resume" | "loopforge_operator_assist";
/** The ONE deliverability projection shared by `loopforge_status` view=session
 *  and view=handle. The caller supplies the committed/projection facts; this
 *  function owns the order, so the two views can never disagree about whether
 *  the same held transaction may be used. */
export interface HeldHandleFacts {
    status: "running" | "stopped" | "stalled" | "paused";
    pauseReason?: "manual" | "operator_assistance";
    /** The derived handle, or null when no held prompt exists. */
    handle: SubmissionHandle | null;
    governanceValid: boolean;
    governanceTerminal: boolean;
    /** A rejection was recorded for this attempt with no retry snapshot. */
    attemptDecided: boolean;
    /** The held round already committed on its branch (crash window). */
    roundCommitted: boolean;
    /** Running, but this process no longer holds the durable lease. */
    leaseLost: boolean;
}
export interface HeldHandleState {
    handle: SubmissionHandle | null;
    reason?: HeldHandleReason;
    next: HeldHandleNext | null;
}
export declare function heldHandleState(facts: HeldHandleFacts): HeldHandleState;
//# sourceMappingURL=submission-handle.d.ts.map