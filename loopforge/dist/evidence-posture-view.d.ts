/** v4.1.4: the ONE renderer of a persisted evidence posture.
 *
 *  The prompt's Machine Evidence section and the state file's Machine Evidence
 *  section read the same formatter, so a committed round cannot be described
 *  two different ways. `compact` only shortens the displayed arrays; it never
 *  changes the posture or its counts. The renderer states observations only:
 *  command statuses and exit codes, entrypoint changes, the workspace delta
 *  and the last round that observably changed the workspace.
 */
import type { EvidencePosture } from "./protocol.js";
export interface EvidencePostureViewOptions {
    /** Prompt/profile display: shorter arrays and no provider list. */
    compact?: boolean;
    /** Prompt display: omit rows whose collections were observed empty. */
    omitEmptyCollections?: boolean;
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
/** Render the body lines of a Machine Evidence section. The caller owns the
 *  heading and the authority sentence. */
export declare function formatEvidencePostureLines(posture: EvidencePosture, options?: EvidencePostureViewOptions): string[];
/** ONE line for an in-context continuation or a rejected attempt. The full
 *  posture stays pullable through explain/state. */
export declare function formatEvidencePostureSummary(posture: EvidencePosture, options?: Pick<EvidencePostureViewOptions, "omitEmptyCollections">): string;
/** The fixed sentence that keeps Machine Evidence distinct from a judgment of
 *  the Agent's work. */
export declare const MACHINE_EVIDENCE_AUTHORITY: string;
//# sourceMappingURL=evidence-posture-view.d.ts.map