/** Cross-process write fencing for the loop's single owner.
 *
 * The session lease names the process that may mutate a loop. `ownerId`
 * identifies that process; `leaseEpoch` changes only when another process
 * takes the lease over. A write is allowed only when the persisted pair
 * exactly matches the caller's token. Lease expiry is NOT a write fence:
 * expiry decides when a takeover may happen, and the epoch increment makes
 * every stale token permanently invalid.
 */
export class LeaseFenceError extends Error {
    loopId;
    expected;
    actual;
    code = "lease_conflict";
    constructor(loopId, expected, actual) {
        super(`Loop "${loopId}" is fenced: expected lease ${expected
            ? `${expected.ownerId}#${expected.leaseEpoch}`
            : "a supplied owner token"}, ` +
            `found ${actual ? `${actual.ownerId}#${actual.leaseEpoch}` : "no session"}.`);
        this.loopId = loopId;
        this.expected = expected;
        this.actual = actual;
        this.name = "LeaseFenceError";
    }
}
function isRecord(value) {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}
/** Read a lease token from a session lineage. Missing fields are not a token:
 *  an unleased session can never satisfy a fence. */
export function leaseTokenOf(lineage) {
    if (!isRecord(lineage))
        return null;
    const owner = lineage.lease_owner;
    const epoch = lineage.lease_epoch;
    if (typeof owner !== "string" || owner.length === 0)
        return null;
    if (typeof epoch !== "number" || !Number.isInteger(epoch) || epoch < 0)
        return null;
    return { ownerId: owner, leaseEpoch: epoch };
}
/** The ONE fence comparison. Callers must already hold the store lock. */
export function assertLeaseFence(loopId, lineage, token) {
    const actual = leaseTokenOf(lineage);
    if (!token || !actual ||
        actual.ownerId !== token.ownerId ||
        actual.leaseEpoch !== token.leaseEpoch) {
        throw new LeaseFenceError(loopId, token ?? null, actual);
    }
}
//# sourceMappingURL=lease.js.map