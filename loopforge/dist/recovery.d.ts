/** v3.9.7: checkpoint selection and committed rollback-directive facts.
 *
 * The Agent owns the decision to abandon a branch and the checkpoint it
 * selects. This module only resolves a checkpoint reference against the
 * current branch, validates the reference/manifest binding, and derives the
 * rollback directive facts. It never chooses a target, never judges a reason,
 * and never mutates the workspace. Restore execution lives in
 * `workspace-restore.ts`.
 */
import type { CheckpointRef, RecoveryDirective, WorkspaceBoundaryObject, WorkspaceCheckpointManifest } from "./protocol.js";
import { type CommittedRoundView } from "./committed-round.js";
import type { RoundTransactionSnapshot } from "./round-transaction.js";
export interface CheckpointTargetResult {
    ok: true;
    ref: CheckpointRef;
}
export type CheckpointTargetFailure = {
    ok: false;
    code: "recovery_invalid" | "recovery_unavailable";
    reason: string;
    detail: string;
};
/** Resolve a checkpoint id against the held transaction and the current
 *  branch's committed evaluation transactions. The held reference wins when
 *  the same state also appears in committed history (retry re-binding).
 *
 *  This function is pure: it only uses committed read models and the held
 *  snapshot. The caller loads and validates the manifest. */
export declare function findCheckpointRef(input: {
    entries: ReadonlyArray<unknown>;
    /** v4.1.0: already-decoded records (the request's HistoryContext). When
     *  supplied, no second decode pass happens — and the caller's resolved
     *  boundary views are the ones used. */
    views?: ReadonlyArray<CommittedRoundView>;
    held?: RoundTransactionSnapshot | null;
    checkpointId: string;
}): CheckpointTargetResult | CheckpointTargetFailure;
/** Validate the manifest against its reference. Content/blob/HEAD checks
 *  belong to the restore preflight (they need the workspace and object store). */
export declare function validateCheckpointManifest(ref: CheckpointRef, manifest: WorkspaceCheckpointManifest | null): {
    ok: true;
    manifest: WorkspaceCheckpointManifest;
} | CheckpointTargetFailure;
/** Derive the committed directive. Pure: the caller has validated the target
 *  and collected the abandoned/current machine evidence. `skipped_files` is
 *  report data (never a restore gate) and contains ONLY machine-observed
 *  differences; LoopForge copies no Agent-cognitive text into the directive. */
export declare function deriveRecoveryDirective(input: {
    reason: string;
    transactionId: string;
    targetRef: CheckpointRef;
    /** The immutable boundary object the target manifest references. */
    targetBoundary: WorkspaceBoundaryObject;
    abandonedRounds: ReadonlyArray<CommittedRoundView>;
    backupBoundary: WorkspaceBoundaryObject;
    backup: import("./protocol.js").RecoveryBackupRef;
    /** v4.1.2: the validated, normalized upsert-only memory patch. `{}` is a
     *  legal no-op ("no new recovery cognition"). */
    memoryPatch: import("./protocol.js").LoopMemoryPatch;
}): RecoveryDirective;
/** v3.8.1 / v4.1.4: the ONE Recovery Brief renderer, moved here with the
 *  round gate so the shared fact renderer for the prompt's protected
 *  `recovery` section and the state file's Recent tier lives beside the
 *  recovery facts it describes. Every directive is an Agent recovery, so the
 *  initiator/trigger are fixed facts. */
export declare function recoveryBriefLines(input: {
    /** The first round of the child branch. The workspace was restored to the
     *  selected checkpoint BEFORE this prompt was compiled. */
    redoRound: number;
    checkpointId?: string;
    restoreVerified?: boolean;
    /** The Agent's reason, recorded verbatim (report only). */
    reason?: string;
    /** Rounds abandoned by the directive. */
    abandonedRounds: number[];
    /** Machine-observed files differing from the restored checkpoint. Only the
     *  COUNT renders here; the state file's recovery reference carries the list. */
    skippedFilesCount?: number;
    /** Loop Memory entries the directive carried (ids only). */
    memoryUpsertedIds?: string[];
    recoveryRoundId?: string;
}): string[];
//# sourceMappingURL=recovery.d.ts.map