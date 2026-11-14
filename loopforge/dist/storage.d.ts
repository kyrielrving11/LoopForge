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
export interface SessionSaveOptions {
    /** The exact owner+epoch allowed to write. Required for every save; the
     *  create path uses the initial `{ownerId, leaseEpoch: 0}` token. */
    expectedLease: LeaseToken;
    /** Reject the write when ANY session document already exists. This is the
     *  atomic "create only" gate: the preflight read is not enough under a
     *  concurrent start. */
    expectAbsent?: boolean;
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
    appendFeedback(loopId: string, round: number, envelope: RoundTransactionEnvelope, lease?: LeaseToken): VaultEntry;
    appendRollbackDirective(loopId: string, round: number, transactionId: string, envelope: RoundTransactionEnvelope, lease?: LeaseToken): VaultEntry;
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
    appendFeedback(loopId: string, round: number, envelope: RoundTransactionEnvelope, lease?: LeaseToken): VaultEntry;
    appendRollbackDirective(loopId: string, round: number, transactionId: string, envelope: RoundTransactionEnvelope, lease?: LeaseToken): VaultEntry;
}
//# sourceMappingURL=storage.d.ts.map