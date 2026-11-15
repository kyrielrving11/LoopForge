/** Cross-process write fencing for the loop's single owner.
 *
 * The session lease names the process that may mutate a loop. `ownerId`
 * identifies that process; `leaseEpoch` changes only when another process
 * takes the lease over. A write is allowed only when the persisted pair
 * exactly matches the caller's token. Lease expiry is NOT a write fence:
 * expiry decides when a takeover may happen, and the epoch increment makes
 * every stale token permanently invalid.
 */
export interface LeaseToken {
    ownerId: string;
    leaseEpoch: number;
}
export declare class LeaseFenceError extends Error {
    readonly loopId: string;
    readonly expected: LeaseToken | null;
    readonly actual: LeaseToken | null;
    readonly code: "lease_conflict";
    constructor(loopId: string, expected: LeaseToken | null, actual: LeaseToken | null);
}
/** Read a lease token from a session lineage. Missing fields are not a token:
 *  an unleased session can never satisfy a fence. */
export declare function leaseTokenOf(lineage: unknown): LeaseToken | null;
/** The ONE fence comparison. Callers must already hold the store lock. */
export declare function assertLeaseFence(loopId: string, lineage: unknown, token: LeaseToken | null | undefined): void;
//# sourceMappingURL=lease.d.ts.map