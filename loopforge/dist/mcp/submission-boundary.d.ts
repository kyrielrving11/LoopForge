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
 *  evaluation must not save session state, write the Vault, run the round
 *  gate, increment rejection state, collect evidence or record metrics. The
 *  whole boundary still runs before the session queue and before the lease
 *  heartbeat.
 *
 *  This module derives the reference spaces the boundary reads from the same
 *  committed history window the prompt was compiled from, so the prompt and
 *  the boundary cannot disagree about them.
 */
import type { LoopStore } from "../loop-store.js";
import type { LoopMemoryPatch, OperatorAcceptance } from "../protocol.js";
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
        /** v4.1.4: the held round's dreams, the same list the prompt compiled
         *  with. The evaluation patch is validated against the fold that
         *  includes them. */
        dreams?: LoopMemoryPatch[];
        sources?: import("../protocol.js").RoundSources;
        beforeEvidence?: readonly unknown[];
    } | null;
}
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
/** THE submission boundary. Every check runs before anything durable happens.
 *
 *  `memory_patch` is validated against the current branch and rejected whole
 *  on any defect. An evaluation is otherwise normalized leniently by
 *  `buildSelfEvaluation` instead of rejecting a round over a reporting detail.
 *
 *  The criterion reference space is a fact about the loop, not a property of
 *  the payload, so it is `null` — fail open — when it cannot be observed. */
export declare function validateSubmission(store: LoopStore, session: CompileContextSession | undefined, submission: unknown,
/** v4.1.0: the request's ONE history snapshot. When absent, this boundary
 *  loads exactly once (library/test callers). */
history?: CommittedHistory): SubmissionBoundary;
//# sourceMappingURL=submission-boundary.d.ts.map