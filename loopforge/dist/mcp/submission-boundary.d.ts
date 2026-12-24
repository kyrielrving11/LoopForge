/** Validate before attempting lease acquisition, observation or advancement. */
import type { LoopStore } from "../loop-store.js";
import type { LoopMemoryPatch } from "../protocol.js";
import type { CommittedHistory } from "../history.js";
import { normalizeSelfEvaluation } from "../self-eval.js";
import type { SubmissionDiagnostic } from "../protocol.js";
import type { AdvanceResult } from "./round-lifecycle.js";
/** What the submission boundary needs from a session. Structural, so both the
 *  session manager and the boundary can pass their own view of it. */
export interface CompileContextSession {
    loopId: string;
    currentRound: number;
    roundSnapshot?: {
        attempt?: number;
        /** v4.1.4: the held round's dreams, the same list the prompt compiled
         *  with. The evaluation patch is validated against the fold that
         *  includes them. */
        dreams?: LoopMemoryPatch[];
        sources?: import("../protocol.js").RoundSources;
        beforeEvidence?: readonly unknown[];
    } | null;
}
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
/** Check the decision and the entire patch against committed and held memory
 * before any write. Optional reporting defects are returned as diagnostics. */
export declare function validateSubmission(store: LoopStore, session: CompileContextSession | undefined, submission: unknown,
/** v4.1.0: the request's ONE history snapshot. When absent, this boundary
 *  loads exactly once (library/test callers). */
history?: CommittedHistory): SubmissionBoundary;
//# sourceMappingURL=submission-boundary.d.ts.map