/** The ONE machine-progress derivation.
 *
 * Progress is a Git workspace fact: a round either moved (file boundary or
 * HEAD), did not move, or could not be observed. Custom and command
 * observations are reports. A missing/unobservable signal is `unknown`, never
 * "no progress". There is no window verdict and no stall rule: replay is the
 * only consumer of the per-round fact.
 */
import type { ProgressState } from "./protocol.js";
import type { ObservationDelta } from "./evidence-provider.js";
export { gitMotionSignal, observedGitHead } from "./git-motion.js";
export { GIT_WORKSPACE_COVERAGE } from "./git-motion.js";
export interface RoundProgress {
    state: ProgressState;
    /** Every provider that participated in this round's verdict. */
    providers: string[];
    /** Stable coverage keys selected by this derivation (display only). */
    coverages: string[];
    /** Machine reason when state is unknown. */
    detail?: string;
}
/** The Git progress verdict for one round's observation deltas. */
export declare function deriveRoundProgress(deltas: ReadonlyArray<ObservationDelta>): RoundProgress;
//# sourceMappingURL=progress.d.ts.map