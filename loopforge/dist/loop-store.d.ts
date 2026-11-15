/** Typed per-loop persistence.
 *
 * Layout:
 *   .loopforge/loops/<sha256(loopId)>/session.json
 *   .loopforge/loops/<sha256(loopId)>/rounds/<round>.json
 *
 * Markdown state files are derived views. These JSON documents are the only
 * durable transaction truth.
 */
import type { PromptArtifact, WorkspaceBoundaryHash, WorkspaceBoundaryObject } from "./protocol.js";
import type { BoundaryObjectStore } from "./workspace-boundary.js";
import type { RoundTransactionSnapshot } from "./round-transaction.js";
import { type LeaseToken } from "./lease.js";
import { type GovernanceAppendResult, type LoopGovernanceDocument } from "./governance-events.js";
/** Loose per-loop entry shape shared by session documents, round documents,
 *  and the flat list views (listEntries/queryLoopEntries). The single
 *  durable truth is the typed per-loop documents; entries are what the
 *  runtime writes into them. */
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
    constraint_violations?: string[];
    tags?: string[];
    full_prompt?: string;
    [key: string]: unknown;
}
export declare const LOOP_STORE_SCHEMA_VERSION: 1;
/** v2.12: Storage corruption taxonomy. Only sequence gaps/duplicates are
 *  recoverable (manual file deletion etc.); structural corruption is not. */
export type StorageCorruptionKind = "invalid_json" | "invalid_format" | "sequence_gap" | "sequence_duplicate" | "sequence_cross_loop" | "sequence_invalid";
export type StorageCorruptionSeverity = "recoverable" | "corrupted";
/** v2.12: Typed corruption error carrying a severity class. Callers may
 *  recover from `recoverable` errors (record and continue) but must surface
 *  `corrupted` errors — the runtime never silently repairs storage. */
export declare class StorageCorruptionError extends Error {
    readonly code: "storage_corruption";
    readonly kind: StorageCorruptionKind;
    readonly severity: StorageCorruptionSeverity;
    constructor(kind: StorageCorruptionKind, message: string);
    get recoverable(): boolean;
}
export interface LoopSessionDocument {
    schemaVersion: typeof LOOP_STORE_SCHEMA_VERSION;
    loopId: string;
    updatedAt: string;
    entry: VaultEntry;
}
export interface LoopRoundDocument {
    schemaVersion: typeof LOOP_STORE_SCHEMA_VERSION;
    loopId: string;
    round: number;
    /** v2.12: Monotonic round stamp distinguishing new-format loops (strict
     *  continuity checked) from legacy loops (no stamp → exempt). */
    sequence?: number;
    updatedAt: string;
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
    listLoopIds(): string[];
    /** v4.1.0: immutable, content-addressed workspace boundary objects. The
     *  reference shape persists in round/session documents; the object itself is
     *  written before any document that names it. */
    putBoundary(loopId: string, object: WorkspaceBoundaryObject): WorkspaceBoundaryHash;
    readBoundary(loopId: string, hash: WorkspaceBoundaryHash): WorkspaceBoundaryObject;
    /** Flat entry view over the durable documents. v3.0.1: `sinceRound` skips
     *  round documents older than the given round (the session document is
     *  always included) — used by incremental compile hydration. */
    listEntries(loopId?: string, opts?: {
        sinceRound?: number;
    }): VaultEntry[];
    /** A fenced append. The fence is checked inside the SAME store lock as the
     *  write; a stale owner/epoch must leave no entry behind. */
    appendEntry(entry: VaultEntry, opts?: {
        fence?: LeaseToken;
    }): void;
    /** Append several entries in one call. Part of the public store contract
     *  (implementers may batch atomically); the LoopForge runtime itself
     *  always goes through appendEntry — per-entry error isolation keeps one
     *  bad write from masking the others, so callers of the library should
     *  prefer the single-entry path too. */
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
    /** v2.12: Per-round sequence stamps for continuity checking. Backends
     *  without round documents return []. v3.7: all loops are stamped — the
     *  legacy exemption and the vault migration API were removed. */
    listRoundSequences(loopId: string): Array<{
        round: number;
        sequence?: number;
    }>;
}
/** Filter a loop's flat entry view with the legacy VaultBackend query
 *  options. Derived read-only view over the single durable truth (typed
 *  session/round documents) — never a separate write path. Feedback
 *  entries are excluded by default, mirroring the historical
 *  queryEntries({ feedbackOnly }) semantics. */
export declare function queryLoopEntries(store: LoopStore, loopId: string, opts?: {
    prefix?: string;
    feedbackOnly?: boolean;
    /** v3.0.1: only entries from round documents >= this round. Passed
     *  through to listEntries so incremental hydration skips old docs. */
    sinceRound?: number;
}): VaultEntry[];
/** v2.12: Ordered round sequence for a loop. Throws StorageCorruptionError
 *  on gaps (recoverable) or mixed-format corruption; returns [] for loops
 *  with no rounds. Consumed by audit (sequenceComplete) and resume. */
export declare function eventSequence(store: LoopStore, loopId: string): number[];
/** v4.1.0: a loop-scoped boundary object store over any LoopStore. */
export declare function boundaryStoreFor(store: Pick<LoopStore, "putBoundary" | "readBoundary">, loopId: string): BoundaryObjectStore;
/** v4.1.0: a loop-scoped read-only resolver for committed-history views. */
export declare function boundaryResolverFor(store: Pick<LoopStore, "readBoundary">, loopId: string): {
    read: (hash: WorkspaceBoundaryHash) => WorkspaceBoundaryObject;
};
/** v2.12/v3.7: Validate that a loop's round documents form a contiguous
 *  sequence 1..max where every document carries a valid stamp
 *  (sequence === round). An unstamped/mismatched document is corrupted
 *  (sequence_invalid); missing rounds are a recoverable gap (sequence_gap,
 *  autoResumeAll skips the loop gracefully). v3.7: the legacy exemptions
 *  (all-unstamped loops, monotonic upgrade from an unstamped prefix) were
 *  removed together with the legacy vault migration API — all loops are
 *  new-format and stamping is mandatory. Throws StorageCorruptionError. */
export declare function checkRoundSequence(store: LoopStore, loopId: string): {
    complete: true;
};
export declare class FileLoopStore implements LoopStore {
    readonly root: string;
    private lockDepth;
    /** Path-based stores share the immutable object directory; caching the
     *  instance is a convenience, never a correctness requirement. */
    private readonly boundaryStores;
    constructor(root?: string);
    putBoundary(loopId: string, object: WorkspaceBoundaryObject): WorkspaceBoundaryHash;
    readBoundary(loopId: string, hash: WorkspaceBoundaryHash): WorkspaceBoundaryObject;
    private boundaryStore;
    withLock<T>(fn: () => T): T;
    withLease<T>(loopId: string, token: LeaseToken, fn: () => T): T;
    listLoopIds(): string[];
    readSession(loopId: string): LoopSessionDocument | null;
    writeSession(loopId: string, document: LoopSessionDocument): void;
    readRound(loopId: string, round: number): LoopRoundDocument | null;
    listRoundSequences(loopId: string): Array<{
        round: number;
        sequence?: number;
    }>;
    listEntries(loopId?: string, opts?: {
        sinceRound?: number;
    }): VaultEntry[];
    /** Flat governance entries for the history loader. Unsupported documents
     *  become explicit unavailable entries rather than disappearing. */
    private listGovernanceEntries;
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
    /** Decode all committed governance documents. Unsupported schemas make the
     *  projection incomplete: the writer refuses to append on top of them. */
    private readGovernanceEvents;
    private writeEntry;
    /** The loop's durable directory. Public so the checkpoint store can place
     *  content-addressed recovery material under the SAME runtime state root. */
    loopDir(loopId: string): string;
    /** Read a JSON document, distinguishing missing from corrupt or JSON null.
     *  ENOENT → sentinel (missing); parse failure → StorageCorruptionError. */
    private readJson;
    private readMetadata;
    private atomicWrite;
}
//# sourceMappingURL=loop-store.d.ts.map