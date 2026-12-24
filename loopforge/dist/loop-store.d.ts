/** Typed per-loop persistence — Loop Store schema 3.
 *
 * Layout:
 *   .loopforge/loops/<sha256(loopId)>/metadata.json      directory (only locator)
 *   .loopforge/loops/<sha256(loopId)>/session.json
 *   .loopforge/loops/<sha256(loopId)>/history/rounds/<sha256>.json
 *   .loopforge/loops/<sha256(loopId)>/history/governance/<sha256>.json
 *   .loopforge/loops/<sha256(loopId)>/{boundaries,checkpoints,indexes,objects}/
 *
 * History is split into immutable, content-addressed 64-document segments.
 * `metadata.json` names the current segments and is the one publication point;
 * a segment file that the directory does not reference is an uncommitted
 * orphan, never history. Markdown state files are derived views; these JSON
 * documents are the only durable transaction truth.
 */
import type { PromptArtifact, WorkspaceBoundaryHash, WorkspaceBoundaryObject } from "./protocol.js";
import type { BoundaryObjectStore } from "./workspace-boundary.js";
import type { RoundTransactionSnapshot } from "./round-transaction.js";
import { type LeaseToken } from "./lease.js";
import { type GovernanceAppendResult, type LoopGovernanceDocument } from "./governance-events.js";
export { LegacyStoreError, StorageCorruptionError } from "./errors.js";
export type { StorageCorruptionKind } from "./errors.js";
/** Loose per-loop entry shape shared by session documents, round documents,
 *  and the flat list view. The single durable truth is the typed per-loop
 *  documents; entries are what the runtime writes into them. */
export interface VaultEntry {
    id?: string;
    task_id?: string;
    version_tag?: string;
    is_active?: boolean;
    timestamp?: string;
    user_intent?: string;
    task_type?: string;
    success?: boolean;
    skill_used?: string;
    loop_id?: string;
    loop_lineage?: Record<string, unknown>;
    loop_objective?: Record<string, unknown> | null;
    execution_feedback?: string;
    task?: string;
    output_summary?: string;
    tags?: string[];
    full_prompt?: string;
    [key: string]: unknown;
}
export declare const LOOP_STORE_SCHEMA_VERSION: 3;
/** One loop directory a bulk scan could not read. It is reported, never
 *  guessed at, and never hides a readable sibling loop. */
export interface UnreadableLoop {
    /** The loop directory name (sha256 of the loop id). */
    directory: string;
    loopId: string | null;
    reason: "legacy_store" | "corrupt";
    storeVersion: number | null;
    detail: string;
}
export interface LoopListing {
    loopIds: string[];
    unreadable: UnreadableLoop[];
}
export interface LoopSessionDocument {
    schemaVersion: typeof LOOP_STORE_SCHEMA_VERSION;
    loopId: string;
    updatedAt: string;
    entry: VaultEntry;
}
export interface LoopRoundDocument {
    loopId: string;
    round: number;
    feedback?: VaultEntry;
    /** DERIVED ON READ from feedback.loop_lineage.round_transaction; never
     *  persisted. The factual copy lives in the feedback entry (one copy). */
    transaction?: RoundTransactionSnapshot;
    /** DERIVED ON READ from the transaction snapshot; never persisted. */
    promptArtifact?: PromptArtifact;
    events: VaultEntry[];
}
export interface LoopStore {
    withLock<T>(fn: () => T): T;
    /** Run a callback under the store lock only while the current lease fence
     *  still matches. Used for writes that publish referenced objects before a
     *  document but must leave no stale-owner side effects. */
    withLease<T>(loopId: string, token: LeaseToken, fn: () => T): T;
    /** Every loop directory, classified independently. One unreadable or legacy
     *  loop never throws away the others. */
    listLoops(): LoopListing;
    /** v4.1.0: immutable, content-addressed workspace boundary objects. The
     *  reference shape persists in round/session documents; the object itself is
     *  written before any document that names it. */
    putBoundary(loopId: string, object: WorkspaceBoundaryObject): WorkspaceBoundaryHash;
    readBoundary(loopId: string, hash: WorkspaceBoundaryHash): WorkspaceBoundaryObject;
    /** The ONE flat entry view over the durable documents. `verify: true` reads
     *  and validates every referenced segment instead of trusting the process
     *  cache. */
    listEntries(loopId: string, opts?: {
        verify?: boolean;
    }): VaultEntry[];
    /** A fenced append. The fence is checked inside the SAME store lock as the
     *  write; a stale owner/epoch must leave no entry behind. */
    appendEntry(entry: VaultEntry, opts?: {
        fence?: LeaseToken;
    }): void;
    /** Append several entries in one call. Within one loop the round writes are
     *  merged and published in ONE directory revision. */
    appendEntries(entries: VaultEntry[], opts?: {
        fence?: LeaseToken;
    }): number;
    /** Append one loop-level governance event. Idempotent by eventId; terminal
     *  events are loop-exclusive. The fence is checked in the same lock. */
    appendGovernanceEvent(document: LoopGovernanceDocument, opts: {
        fence: LeaseToken;
    }): GovernanceAppendResult;
    readSession(loopId: string): LoopSessionDocument | null;
    writeSession(loopId: string, document: LoopSessionDocument): void;
    readRound(loopId: string, round: number): LoopRoundDocument | null;
    /** Every committed logical round. Used by `cli inspect` and tests. */
    listRoundDocuments(loopId: string): number[];
}
/** Own the exact durable JSON value at the commit boundary. A store that
 *  retains references must not let later mutations of the session, snapshot
 *  or caller's evaluation alter a committed transaction. Deserialized entries
 *  still need independent validation by the reader. */
export declare function committedEntryCopy(entry: VaultEntry, loopId: string, round: number): VaultEntry;
export declare function isVerifiedHistoryEntry(value: unknown): boolean;
/** v4.1.0: a loop-scoped boundary object store over any LoopStore. */
export declare function boundaryStoreFor(store: Pick<LoopStore, "putBoundary" | "readBoundary">, loopId: string): BoundaryObjectStore;
/** v4.1.0: a loop-scoped read-only resolver for committed-history views. */
export declare function boundaryResolverFor(store: Pick<LoopStore, "readBoundary">, loopId: string): {
    read: (hash: WorkspaceBoundaryHash) => WorkspaceBoundaryObject;
};
export declare class FileLoopStore implements LoopStore {
    readonly root: string;
    private lockDepth;
    private lastStableDirectory?;
    /** Path-based stores share the immutable object directory; caching the
     *  instance is a convenience, never a correctness requirement. */
    private readonly boundaryStores;
    /** Discardable read acceleration. Every entry is re-fingerprinted before
     *  use; a miss only costs a read. */
    private readonly segmentCache;
    /** Loops whose next read must fully validate every referenced segment. */
    private readonly needsVerification;
    /** One orphan sweep per loop per process, on the first successful publish. */
    private readonly sweptLoops;
    /** Stable flat governance entries per validated segment, so repeated reads
     *  return identical objects (phase 2's decode memory keys on identity). */
    private readonly governanceEntries;
    constructor(root?: string);
    putBoundary(loopId: string, object: WorkspaceBoundaryObject): WorkspaceBoundaryHash;
    readBoundary(loopId: string, hash: WorkspaceBoundaryHash): WorkspaceBoundaryObject;
    private boundaryStore;
    withLock<T>(fn: () => T): T;
    withLease<T>(loopId: string, token: LeaseToken, fn: () => T): T;
    /** Classify every loop directory independently. A v1 loop is reported as
     *  legacy; a corrupt directory is reported with its own detail; neither can
     *  throw away a readable sibling. */
    listLoops(): LoopListing;
    private classifyLoopDirectory;
    readSession(loopId: string): LoopSessionDocument | null;
    private validateSessionEntry;
    writeSession(loopId: string, document: LoopSessionDocument): void;
    /** Publish the empty directory document for a NEW loop. A v1 session is a
     *  legacy error; a v2 session without its directory is corruption — neither
     *  is ever converted or repaired in place. */
    private ensureDirectory;
    readRound(loopId: string, round: number): LoopRoundDocument | null;
    private roundFromDirectory;
    listRoundDocuments(loopId: string): number[];
    private roundNumbers;
    listEntries(loopId: string, opts?: {
        verify?: boolean;
    }): VaultEntry[];
    appendEntry(entry: VaultEntry, opts?: {
        fence?: LeaseToken;
    }): void;
    appendEntries(entries: VaultEntry[], opts?: {
        fence?: LeaseToken;
    }): number;
    /** Active loops require every flat append to carry the current fence. The
     *  initial session and offline history seeding have no lease to compare. */
    private assertEntryFenceIfOwned;
    appendGovernanceEvent(document: LoopGovernanceDocument, opts: {
        fence: LeaseToken;
    }): GovernanceAppendResult;
    /** Decode every committed governance document for the append path. An
     *  unsupported schema refuses the append (never appends on top of history
     *  this runtime cannot read). */
    private readAllGovernanceEvents;
    /** Merge one append batch per loop and publish it in one directory
     *  revision. All copying happens before any mutation: cached segment
     *  objects are frozen and shared. */
    private writeEntries;
    private commitRoundEntries;
    /** The 4.1.6 `writeEntry` merge rules, applied to an explicit copy. */
    private mergeRoundEntry;
    /** Read the directory, publishing nothing. `null` means the loop has no
     *  store directory yet; a v1 directory is a hard legacy error. */
    private readDirectory;
    /** A read that must not silently treat a current session-without-directory as an
     *  empty loop. */
    private readDirectoryOrCorrupt;
    /** One consistent read window over the directory and every segment it
     *  references. A directory change mid-read restarts the read (at most three
     *  attempts); a segment reclaimed by a concurrent GC also restarts it. */
    private withStableDirectory;
    private readHistory;
    private governanceEntryList;
    /** Full read, hash verification, structural validation, deep freeze and
     *  cache admission for one referenced segment. */
    private loadSegment;
    /** Validate the serialized documents before the directory can reference
     *  them. A failed directory publish may leave an orphan, but a cache entry
     *  is usable only for the exact hash named by the current directory. */
    private publishSegment;
    private registerSegmentEntries;
    private publishImmutable;
    private publishDirectory;
    /** Reclaim segments the just-published directory no longer references. The
     *  directory is re-read and confirmed first; a removal failure keeps the
     *  orphan for a later maintenance pass. */
    private collectGarbage;
    private segmentMissing;
    private segmentKey;
    private cachePrefix;
    private directoryPath;
    private segmentPath;
    /** The loop's durable directory. Public so the checkpoint store can place
     *  content-addressed recovery material under the SAME runtime state root. */
    loopDir(loopId: string): string;
    private atomicWrite;
}
//# sourceMappingURL=loop-store.d.ts.map