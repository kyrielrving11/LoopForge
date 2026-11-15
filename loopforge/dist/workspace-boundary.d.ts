/** v4.1.0: immutable, content-addressed workspace boundary objects.
 *
 * A boundary object is the physical encoding of ONE complete Git workspace
 * boundary (HEAD + every tracked path + every non-ignored untracked path with
 * its content/type fingerprint). It is a derived, immutable artifact — never a
 * second history: committed round and governance documents remain the only
 * factual source, and they reference an object by content hash.
 *
 * Object identity excludes `dirty` display lists, checkpoint `contents` and the
 * loop identity, so the same boundary observed by a round's before evidence,
 * a checkpoint manifest and a later round's after evidence is stored ONCE.
 *
 * Reads are strict: a missing, malformed or hash-mismatched object fails
 * closed with a typed error. A boundary is never degraded to an empty map or
 * an unverified pass.
 */
import type { WorkspaceBoundaryHash, WorkspaceBoundaryObject } from "./protocol.js";
/** Module constant: one boundary object cannot exceed this serialized size.
 *  A larger boundary is an explicit failure, never a truncated map. */
export declare const WORKSPACE_BOUNDARY_MAX_BYTES: number;
/** Process-wide cache bounds. Objects are immutable, so eviction is always
 *  safe: a miss re-reads and re-verifies the same file. */
export declare const BOUNDARY_CACHE_MAX_OBJECTS = 64;
export declare const BOUNDARY_CACHE_MAX_BYTES: number;
/** The boundary object is absent or unreadable. Consumers fail closed. */
export declare class BoundaryUnavailableError extends Error {
    readonly boundaryHash: string;
    readonly code: "boundary_unavailable";
    constructor(boundaryHash: string, detail: string);
}
/** The stored object is malformed, tampered with, or does not match its hash. */
export declare class BoundaryCorruptionError extends Error {
    readonly boundaryHash: string;
    readonly code: "boundary_corrupt";
    constructor(boundaryHash: string, detail: string);
}
/** The boundary cannot be stored because it exceeds the object size cap. */
export declare class BoundaryTooLargeError extends Error {
    readonly boundaryHash: string;
    readonly bytes: number;
    readonly code: "boundary_too_large";
    constructor(boundaryHash: string, bytes: number);
}
/** The narrow read side every lazy observation/checkpoint consumer needs. */
export interface BoundaryResolver {
    read(hash: WorkspaceBoundaryHash): WorkspaceBoundaryObject;
}
export interface BoundaryObjectStore extends BoundaryResolver {
    /** Content-address the object, write it before any referencing document,
     *  and return its hash. Idempotent for an identical object. */
    put(object: WorkspaceBoundaryObject): WorkspaceBoundaryHash;
}
/** Validate an arbitrary persisted value as a boundary object. Returns the
 *  canonical (path-sorted, duplicate-free) object, or null. */
export declare function parseBoundaryObject(value: unknown): WorkspaceBoundaryObject | null;
/** The ONE object identity:
 *  sha256("loopforge.workspace-boundary.v1\n" + canonical JSON). The domain
 *  prefix separates boundary hashes from raw content-blob hashes. */
export declare function workspaceBoundaryHash(object: WorkspaceBoundaryObject): string;
/** Build the object for a captured boundary (fingerprints map + HEAD). */
export declare function boundaryObjectFromCapture(input: {
    head?: string;
    fingerprints: Record<string, string>;
}): WorkspaceBoundaryObject;
/** Plain fingerprint map for consumers that need a map (diffs, restore). */
export declare function boundaryFingerprintMap(object: WorkspaceBoundaryObject): Record<string, string>;
/** Test hook: drop the process-level cache. */
export declare function clearWorkspaceBoundaryCache(): void;
/** Per-loop content-addressed boundary store.
 *
 *  Layout: `<loopDir>/boundaries/<hash>.json`. Writes are temp → fsync →
 *  rename; a write never publishes a partially serialized object. Objects are
 *  immutable, so no store lock is required. */
export declare class FileWorkspaceBoundaryStore implements BoundaryObjectStore {
    readonly loopDir: string;
    readonly boundariesDir: string;
    constructor(loopDir: string);
    boundaryPath(hash: string): string;
    has(hash: string): boolean;
    put(object: WorkspaceBoundaryObject): WorkspaceBoundaryHash;
    read(hash: WorkspaceBoundaryHash): WorkspaceBoundaryObject;
}
/** Build the runtime data object for a persisted boundary reference. The
 *  fingerprint map is resolved on FIRST read through `resolver` and cached;
 *  with no resolver the getter raises a typed `boundary_unavailable`.
 *
 *  `head` and `coverage` are verified assertions: they must equal the object
 *  they claim to describe, or the observation is corrupt. */
export declare function lazyGitObservationData(input: {
    dirty: string[];
    head?: string;
    coverage: "tracked_and_non_ignored_untracked";
    boundaryHash: string;
    resolver?: BoundaryResolver;
}): Record<string, unknown>;
/** True when `data` carries a persisted boundary reference (lazy getter) rather
 *  than an inline runtime fingerprint map. Inspects the property descriptor so
 *  the getter is never invoked. */
export declare function isPersistedBoundaryData(data: unknown): boolean;
/** True when `data` carries an inline runtime fingerprint map. */
export declare function runtimeFingerprintsOf(data: unknown): Record<string, string> | null;
/** Serialized object size, for the store cap and tests. */
export declare function boundaryObjectBytes(object: WorkspaceBoundaryObject): number;
//# sourceMappingURL=workspace-boundary.d.ts.map