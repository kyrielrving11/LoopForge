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
 *  committed history window the prompt was compiled from, so the prompt, the
 *  boundary and `submission_guidance` cannot disagree about them.
 */
import type { LoopStore } from "../loop-store.js";
import type { OperatorAcceptance, SubGoal } from "../protocol.js";
import type { ActiveContractView } from "../round-contract.js";
import type { CommittedHistory } from "../history.js";
import { normalizeSelfEvaluation } from "../self-eval.js";
import type { SubmissionDiagnostic } from "../protocol.js";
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
        compiled?: {
            constraintsActive: string[];
            constraintsRetired: string[];
        };
    } | null;
}
/** The sub-goal set an agent may legitimately reference: the committed set the
 *  prompt carried, PLUS this submission's own `emerged_subtasks` — a sub-goal
 *  may be created and referenced (or transitioned) in one round. Null when it
 *  cannot be observed. */
export declare function knownSubGoalsFor(session: CompileContextSession, emerged: string[], knownSubGoals: ReadonlyArray<SubGoal> | null): SubGoal[] | null;
/** The ACTIVE Round Contract governing a session's next round — ONE
 *  derivation, shared by the session's public view and the boundary. */
export declare function activeContractFrom(history: CommittedHistory, session: {
    loopId: string;
    currentRound: number;
}): ActiveContractView | null;
/** Compatibility wrapper for callers without a request context: ONE read. */
export declare function activeContractOf(store: LoopStore, session: {
    loopId: string;
    currentRound: number;
}): ActiveContractView | null;
/** The boundary's outcome. `submissionError` is shaped for `AdvanceResult` so
 *  a caller maps it straight onto its error envelope. */
export type SubmissionBoundary = {
    ok: true;
    evaluation: ReturnType<typeof normalizeSelfEvaluation>["evaluation"];
    diagnostics: SubmissionDiagnostic[];
    submittedFields: string[];
} | {
    ok: false;
    stopDetail: string;
    submissionError: NonNullable<AdvanceResult["submissionError"]>;
};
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
export declare function validateSubmission(store: LoopStore, session: CompileContextSession | undefined, submission: unknown,
/** v4.1.0: the request's ONE history snapshot. When absent, this boundary
 *  loads exactly once (library/test callers). */
history?: CommittedHistory): SubmissionBoundary;
//# sourceMappingURL=submission-boundary.d.ts.map