/** Persistence adapters for session state and committed round lookup. */
import type { LoopStore, VaultEntry } from "./loop-store.js";
import { type LeaseToken } from "./lease.js";
export interface SessionStateStore {
    load(loopId: string): VaultEntry | undefined;
    list(): VaultEntry[];
    save(entry: VaultEntry, options: SessionSaveOptions): void;
    acquireLease?(loopId: string, ownerId: string, leaseMs: number, now?: number): VaultEntry | undefined;
    renewLease?(loopId: string, token: LeaseToken, leaseMs: number, now?: number): boolean;
    releaseLease?(loopId: string, token: LeaseToken): boolean;
}
export type PersistedSessionStatus = "running" | "stopped" | "stalled" | "paused";
export interface SessionSaveOptions {
    /** The exact owner+epoch allowed to write. Required for every save; the
     *  create path uses the initial `{ownerId, leaseEpoch: 0}` token. */
    expectedLease: LeaseToken;
    /** Reject the write when ANY session document already exists. This is the
     *  atomic "create only" gate: the preflight read is not enough under a
     *  concurrent start. */
    expectAbsent?: boolean;
    /** v4.1.0: durable control fence. A mutation save is only allowed while the
     *  PERSISTED session still carries this status. A pause/stop writes the new
     *  status first; a late save that still assumes `running` then fails closed
     *  instead of overwriting the control decision. In-process operations are
     *  already guarded synchronously; this is the cross-process/defense-in-depth
     *  arm and adds no persisted scheduling field. */
    expectedStatus?: PersistedSessionStatus;
    /** v4.1.5: release the session lease immediately after this write. An
     *  operator-assistance pause holds no write authority while it waits for the
     *  operator; stopped/stalled sessions release unconditionally. */
    releaseLease?: boolean;
}
export declare class SessionLeaseConflictError extends Error {
    readonly loopId: string;
    constructor(loopId: string);
}
export interface RoundTransactionEnvelope {
    schema_version: number;
    round_id: string;
    snapshot: unknown;
    result: unknown;
}
export interface RoundCommitStore {
    find(loopId: string, round: number): VaultEntry[];
    findRollback(loopId: string, round: number, transactionId: string): VaultEntry | null;
    appendFeedback(loopId: string, round: number, envelope: RoundTransactionEnvelope, lease: LeaseToken): VaultEntry;
    appendRollbackDirective(loopId: string, round: number, transactionId: string, envelope: RoundTransactionEnvelope, lease: LeaseToken): VaultEntry;
}
export declare class VaultSessionStateStore implements SessionStateStore {
    private readonly store;
    constructor(store: LoopStore);
    load(loopId: string): VaultEntry | undefined;
    list(): VaultEntry[];
    save(entry: VaultEntry, options: SessionSaveOptions): void;
    acquireLease(loopId: string, ownerId: string, leaseMs: number, now?: number): VaultEntry | undefined;
    renewLease(loopId: string, token: LeaseToken, leaseMs: number, now?: number): boolean;
    releaseLease(loopId: string, token: LeaseToken): boolean;
    private lineage;
}
export declare class VaultRoundCommitStore implements RoundCommitStore {
    private readonly store;
    constructor(store: LoopStore);
    find(loopId: string, round: number): VaultEntry[];
    findRollback(loopId: string, round: number, transactionId: string): VaultEntry | null;
    appendFeedback(loopId: string, round: number, envelope: RoundTransactionEnvelope, lease: LeaseToken): VaultEntry;
    /** v4.1.0: put every observed Git boundary BEFORE the document that names
     *  it. A put failure fails the write closed; there is no inline fallback and
     *  no document is written. */
    private encodeBoundaries;
    /** v4.1.0: the commit store's durable status arm. Feedback and rollback
     *  directives are round writes; a persisted paused/stopped/stalled session
     *  must refuse them even if the in-process guard was bypassed. The status
     *  read and the append share one store lock. */
    private appendRunningLocked;
    private assertRunningStatus;
    appendRollbackDirective(loopId: string, round: number, transactionId: string, envelope: RoundTransactionEnvelope, lease: LeaseToken): VaultEntry;
}
//# sourceMappingURL=storage.d.ts.map