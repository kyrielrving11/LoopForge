/** Workspace checkpoints: content-addressed recovery material.
 *
 * A checkpoint is NOT history and NOT progress. It is the before-image of a
 * transaction (role `before`) or an Agent-created savepoint (role `mid`).
 * The manifest records the exact Git boundary; blobs hold only the content
 * HEAD cannot reproduce (dirty/untracked regular files and symlinks). The
 * transaction snapshot's `CheckpointRef` is the authority for visibility,
 * ownership and the redo round.
 */
import { CHECKPOINT_SCHEMA_VERSION } from "./protocol.js";
import type { CheckpointRef, CheckpointRole, WorkspaceBoundaryHash, WorkspaceBoundaryObject, WorkspaceCheckpointManifest } from "./protocol.js";
import type { BoundaryCapture, BoundaryMaterializer } from "./git-boundary.js";
import { FileWorkspaceBoundaryStore } from "./workspace-boundary.js";
export { CHECKPOINT_SCHEMA_VERSION };
export declare const CHECKPOINT_ID_RE: RegExp;
export declare const CONTENT_HASH_RE: RegExp;
/** Module constants, not policy knobs. A checkpoint that exceeds them is
 *  explicitly unavailable; the boundary is never truncated. */
export declare const CHECKPOINT_MAX_PATHS = 200000;
export declare const CHECKPOINT_MAX_NEW_BYTES: number;
/** Module constant: one capture cannot run forever. Callers may shorten it,
 *  never extend it beyond this bound. */
export declare const CHECKPOINT_MAX_CAPTURE_MS = 120000;
export declare class CheckpointError extends Error {
    readonly code: "checkpoint_invalid" | "checkpoint_unavailable" | "checkpoint_failed" | "checkpoint_limit";
    readonly reasonCode: string;
    constructor(code: "checkpoint_invalid" | "checkpoint_unavailable" | "checkpoint_failed" | "checkpoint_limit", reasonCode: string, message: string);
}
/** Deterministic JSON for the content hash. The boundary is bound by its
 *  immutable content address; `createdAt`/`dirty` are metadata and never
 *  authoritative. `contents` stays here because it is checkpoint-specific
 *  materialization, not part of the boundary object. */
export declare function checkpointContentHash(input: {
    boundaryHash: WorkspaceBoundaryHash;
    contents: string[];
}): string;
export declare function deriveCheckpointId(input: {
    loopId: string;
    round: number;
    role: CheckpointRole;
    contentHash: string;
}): string;
/** Validate a persisted manifest without trusting arbitrary disk data.
 *
 *  v4.1.0: the manifest carries no fingerprint map, so this function validates
 *  only the manifest/ref binding. `contents ⊆ boundary` membership and the
 *  content fingerprints are checked by the restore preflight, in the SAME
 *  read that resolves the boundary object. */
export declare function parseCheckpointManifest(value: unknown): WorkspaceCheckpointManifest | null;
/** Per-loop content-addressed checkpoint store.
 *
 *  Layout (under the loop's runtime directory):
 *    checkpoints/<checkpointId>/manifest.json
 *    objects/<sha256>
 *
 *  The store must live under the runtime state directory (or outside the
 *  workspace), so its writes never enter the Git boundary. */
export declare class FileWorkspaceCheckpointStore implements BoundaryMaterializer {
    readonly loopDir: string;
    readonly loopId: string;
    readonly checkpointsDir: string;
    readonly objectsDir: string;
    /** The checkpoint store and the loop store may each instantiate a path-based
     *  store over the same directory; objects are immutable, so this is safe. */
    readonly boundaries: FileWorkspaceBoundaryStore;
    private newBytes;
    constructor(loopDir: string, loopId: string);
    readBoundary(hash: WorkspaceBoundaryHash): WorkspaceBoundaryObject;
    hasBlob(hash: string): boolean;
    tempPath(): string;
    commitBlob(hash: string, tempPath: string): void;
    discardTemp(tempPath: string): void;
    blobPath(hash: string): string;
    manifestPath(checkpointId: string): string;
    readManifest(checkpointId: string): WorkspaceCheckpointManifest | null;
    writeManifest(manifest: WorkspaceCheckpointManifest): void;
    /** Capture a checkpoint using the shared Git boundary. The boundary's
     *  fingerprints are exactly the manifest's fingerprints. */
    capture(input: {
        round: number;
        role: CheckpointRole;
        cwd: string;
        signal?: AbortSignal;
        timeoutMs?: number;
        exclude?: (path: string) => boolean;
        maxPaths?: number;
    }): Promise<WorkspaceCheckpointManifest>;
    persistManifest(round: number, role: CheckpointRole, boundary: BoundaryCapture): WorkspaceCheckpointManifest;
}
/** Build the transaction-snapshot reference for a manifest. */
export declare function buildCheckpointRef(manifest: WorkspaceCheckpointManifest, input: {
    transactionId: string;
    branchId: string;
    roundId?: string;
    createdAt?: number;
}): CheckpointRef;
//# sourceMappingURL=workspace-checkpoint.d.ts.map