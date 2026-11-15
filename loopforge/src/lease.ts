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

export class LeaseFenceError extends Error {
  readonly code = "lease_conflict" as const;
  constructor(
    readonly loopId: string,
    readonly expected: LeaseToken | null,
    readonly actual: LeaseToken | null,
  ) {
    super(
      `Loop "${loopId}" is fenced: expected lease ${expected
        ? `${expected.ownerId}#${expected.leaseEpoch}`
        : "a supplied owner token"}, ` +
      `found ${actual ? `${actual.ownerId}#${actual.leaseEpoch}` : "no session"}.`,
    );
    this.name = "LeaseFenceError";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Read a lease token from a session lineage. Missing fields are not a token:
 *  an unleased session can never satisfy a fence. */
export function leaseTokenOf(
  lineage: unknown,
): LeaseToken | null {
  if (!isRecord(lineage)) return null;
  const owner = lineage.lease_owner;
  const epoch = lineage.lease_epoch;
  if (typeof owner !== "string" || owner.length === 0) return null;
  if (typeof epoch !== "number" || !Number.isInteger(epoch) || epoch < 0) return null;
  return { ownerId: owner, leaseEpoch: epoch };
}

/** The ONE fence comparison. Callers must already hold the store lock. */
export function assertLeaseFence(
  loopId: string,
  lineage: unknown,
  token: LeaseToken | null | undefined,
): void {
  const actual = leaseTokenOf(lineage);
  if (!token || !actual ||
      actual.ownerId !== token.ownerId ||
      actual.leaseEpoch !== token.leaseEpoch) {
    throw new LeaseFenceError(loopId, token ?? null, actual);
  }
}
