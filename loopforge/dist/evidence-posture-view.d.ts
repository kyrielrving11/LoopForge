/** Persisted observations for derived state and explicit result reads. */
import type { EvidencePosture } from "./protocol.js";
export interface EvidencePostureViewOptions {
    /** Shorten command lists and omit providers for terminal output. */
    compact?: boolean;
    /** The latest committed round whose workspace observation showed a change. */
    lastWorkspaceChangeRound?: number | null;
}
/** v4.1.4: the last committed round whose observation saw a workspace change,
 *  or null when none is visible. Unknown rounds never count. */
export declare function lastObservedWorkspaceChange(rounds: ReadonlyArray<{
    round: number;
    evidencePosture?: EvidencePosture | null;
}>): number | null;
/** v4.1.4: the ONE rendering of the last observed workspace change. It is a
 *  fact about the branch, not about one posture, so a section that lists
 *  several postures prints it once. */
export declare function formatLastWorkspaceChangeLine(round: number | null): string;
/** Render existing observations without running checks or deriving a verdict. */
export declare function formatEvidencePostureLines(posture: EvidencePosture, options?: EvidencePostureViewOptions): string[];
//# sourceMappingURL=evidence-posture-view.d.ts.map