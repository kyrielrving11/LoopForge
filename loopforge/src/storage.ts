/** Persistence adapters for session state and committed round lookup. */

import { randomUUID } from "node:crypto";
import { LoopExistsError } from "./errors.js";
import type { LoopStore, LoopSessionDocument, VaultEntry } from "./loop-store.js";
import { committedEntryCopy, LOOP_STORE_SCHEMA_VERSION } from "./loop-store.js";
import { transactionIdentityIssue } from "./transaction-identity.js";
import { encodeRoundTransactionSnapshot } from "./boundary-codec.js";
import type { RoundTransactionSnapshot } from "./round-transaction.js";
import {
  leaseTokenOf,
  type LeaseToken,
} from "./lease.js";

function isLeaseOwnerAlive(ownerId: string, leaseExpiresAt?: number): boolean {
  const match = ownerId.match(/^(\d+):/);
  if (!match) return true; // No PID in ownerId — assume alive (safety)
  const pid = Number(match[1]);
  if (!Number.isInteger(pid) || pid <= 0) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EPERM") {
      // Windows may return EPERM for dead processes. If the lease has
      // expired or is within 5 s of expiry, treat the owner as dead
      // regardless so a new owner can acquire the session.
      if (leaseExpiresAt !== undefined && leaseExpiresAt <= Date.now() + 5000) {
        return false;
      }
      return true; // EPERM with lease remaining — assume alive
    }
    return false; // ESRCH or other — definitely dead
  }
}

export interface SessionStateStore {
  load(loopId: string): VaultEntry | undefined;
  list(): VaultEntry[];
  save(entry: VaultEntry, options: SessionSaveOptions): void;
  acquireLease?(
    loopId: string,
    ownerId: string,
    leaseMs: number,
    now?: number,
  ): VaultEntry | undefined;
  renewLease?(
    loopId: string,
    token: LeaseToken,
    leaseMs: number,
    now?: number,
  ): boolean;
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

export class SessionLeaseConflictError extends Error {
  constructor(readonly loopId: string) {
    super(`Session lease is owned by another process: ${loopId}`);
    this.name = "SessionLeaseConflictError";
  }
}

export interface RoundTransactionEnvelope {
  schema_version: number;
  round_id: string;
  snapshot: unknown;
  result: unknown;
}

export interface RoundCommitStore {
  find(loopId: string, round: number): VaultEntry[];
  findRollback(
    loopId: string,
    round: number,
    transactionId: string,
  ): VaultEntry | null;
  appendFeedback(
    loopId: string,
    round: number,
    envelope: RoundTransactionEnvelope,
    lease: LeaseToken,
  ): VaultEntry;
  appendRollbackDirective(
    loopId: string,
    round: number,
    transactionId: string,
    envelope: RoundTransactionEnvelope,
    lease: LeaseToken,
  ): VaultEntry;
}

export class VaultSessionStateStore implements SessionStateStore {
  constructor(private readonly store: LoopStore) {}

  load(loopId: string): VaultEntry | undefined {
    const session = this.store.readSession(loopId);
    return session?.entry;
  }

  list(): VaultEntry[] {
    const result: VaultEntry[] = [];
    // Unreadable directories never hide a readable sibling; they are reported
    // separately through `LoopStore.listLoops().unreadable`.
    for (const loopId of this.store.listLoops().loopIds) {
      const session = this.store.readSession(loopId);
      if (session) result.push(session.entry);
    }
    return result;
  }

  save(entry: VaultEntry, options: SessionSaveOptions): void {
    const loopId = entry.loop_id;
    if (typeof loopId !== "string" || !loopId) {
      throw new Error("Session state entry requires loop_id");
    }
    const write = () => {
      const existing = this.store.readSession(loopId);
      if (existing && options.expectAbsent) {
        throw new LoopExistsError(loopId, "session");
      }
      if (!existing && !options.expectAbsent) {
        // A deleted/stopped session must not be resurrected by a stale save.
        throw new SessionLeaseConflictError(loopId);
      }
      let nextEntry = entry;
      if (existing) {
        const lineage = this.lineage(existing.entry);
        const actual = leaseTokenOf(lineage);
        if (!actual ||
            actual.ownerId !== options.expectedLease.ownerId ||
            actual.leaseEpoch !== options.expectedLease.leaseEpoch) {
          throw new SessionLeaseConflictError(loopId);
        }
        // The persisted status is the control lane's durable record. Check it
        // inside the same lock as the write so a pause/stop cannot be
        // overwritten by a save that was prepared before it.
        if (options.expectedStatus !== undefined &&
            lineage.status !== options.expectedStatus) {
          throw new SessionLeaseConflictError(loopId);
        }
        // The lease fields have exactly one writer: acquire/renew/release.
        // A normal session save preserves them and only stamps the epoch.
        nextEntry = {
          ...entry,
          loop_lineage: {
            ...this.lineage(entry),
            lease_owner: actual.ownerId,
            lease_expires_at: lineage.lease_expires_at,
            lease_epoch: options.expectedLease.leaseEpoch,
          },
        };
      } else {
        const lineage = this.lineage(entry);
        nextEntry = {
          ...entry,
          loop_lineage: {
            ...lineage,
            lease_owner: options.expectedLease.ownerId,
            lease_epoch: options.expectedLease.leaseEpoch,
            lease_expires_at: typeof lineage.lease_expires_at === "number"
              ? lineage.lease_expires_at
              : 0,
          },
        };
      }
      const doc: LoopSessionDocument = {
        schemaVersion: LOOP_STORE_SCHEMA_VERSION,
        loopId,
        updatedAt: new Date().toISOString(),
        entry: nextEntry,
      };
      this.store.writeSession(loopId, doc);
    };
    this.store.withLock(write);
  }

  acquireLease(
    loopId: string,
    ownerId: string,
    leaseMs: number,
    now = Date.now(),
  ): VaultEntry | undefined {
    let claimed: VaultEntry | undefined;
    const write = () => {
      const session = this.store.readSession(loopId);
      if (!session) return;
      const entry = session.entry;
      const lineage = this.lineage(entry);
      const owner = typeof lineage.lease_owner === "string"
        ? lineage.lease_owner
        : "";
      const expiresAt = typeof lineage.lease_expires_at === "number"
        ? lineage.lease_expires_at
        : 0;
      // A paused session is not executing work by contract (an in-flight
      // advance may still be finishing, but a takeover fences that commit).
      // Another process may claim it without waiting for the lease to expire.
      const paused = lineage.status === "paused";
      if (
        !paused &&
        owner &&
        owner !== ownerId &&
        expiresAt > now &&
        isLeaseOwnerAlive(owner)
      ) return;
      const previousEpoch = typeof lineage.lease_epoch === "number"
        ? lineage.lease_epoch
        : 0;
      const updated: VaultEntry = {
        ...entry,
        timestamp: new Date(now).toISOString(),
        loop_lineage: {
          ...lineage,
          lease_owner: ownerId,
          lease_expires_at: now + Math.max(1, leaseMs),
          lease_epoch: owner === ownerId ? previousEpoch : previousEpoch + 1,
        },
      };
      const doc: LoopSessionDocument = {
        schemaVersion: LOOP_STORE_SCHEMA_VERSION,
        loopId,
        updatedAt: new Date(now).toISOString(),
        entry: updated,
      };
      this.store.writeSession(loopId, doc);
      claimed = updated;
    };
    this.store.withLock(write);
    return claimed;
  }

  renewLease(
    loopId: string,
    token: LeaseToken,
    leaseMs: number,
    now = Date.now(),
  ): boolean {
    let renewed = false;
    const write = () => {
      const session = this.store.readSession(loopId);
      if (!session) return;
      const entry = session.entry;
      const lineage = this.lineage(entry);
      const actual = leaseTokenOf(lineage);
      if (!actual ||
          actual.ownerId !== token.ownerId ||
          actual.leaseEpoch !== token.leaseEpoch) return;
      const updated: VaultEntry = {
        ...entry,
        loop_lineage: {
          ...lineage,
          lease_expires_at: now + Math.max(1, leaseMs),
        },
      };
      const doc: LoopSessionDocument = {
        schemaVersion: LOOP_STORE_SCHEMA_VERSION,
        loopId,
        updatedAt: new Date(now).toISOString(),
        entry: updated,
      };
      this.store.writeSession(loopId, doc);
      renewed = true;
    };
    this.store.withLock(write);
    return renewed;
  }

  releaseLease(loopId: string, token: LeaseToken): boolean {
    let released = false;
    const write = () => {
      const session = this.store.readSession(loopId);
      if (!session) return;
      const entry = session.entry;
      const lineage = this.lineage(entry);
      const actual = leaseTokenOf(lineage);
      if (!actual ||
          actual.ownerId !== token.ownerId ||
          actual.leaseEpoch !== token.leaseEpoch) return;
      const updated: VaultEntry = {
        ...entry,
        loop_lineage: {
          ...lineage,
          lease_owner: "",
          lease_expires_at: 0,
        },
      };
      const doc: LoopSessionDocument = {
        schemaVersion: LOOP_STORE_SCHEMA_VERSION,
        loopId,
        updatedAt: new Date().toISOString(),
        entry: updated,
      };
      this.store.writeSession(loopId, doc);
      released = true;
    };
    this.store.withLock(write);
    return released;
  }

  private lineage(entry: VaultEntry): Record<string, unknown> {
    return entry.loop_lineage &&
      typeof entry.loop_lineage === "object" &&
      !Array.isArray(entry.loop_lineage)
      ? entry.loop_lineage
      : {};
  }
}

export class VaultRoundCommitStore implements RoundCommitStore {
  constructor(private readonly store: LoopStore) {}

  find(loopId: string, round: number): VaultEntry[] {
    const feedback = this.store.readRound(loopId, round)?.feedback;
    return feedback ? [feedback] : [];
  }

  findRollback(
    loopId: string,
    round: number,
    transactionId: string,
  ): VaultEntry | null {
    const taskId = `loop:${loopId}:r${round}:rollback:${transactionId}`;
    const doc = this.store.readRound(loopId, round);
    return doc?.events.find((entry) =>
      entry.task_id === taskId && entry.task_type === "rollback_directive",
    ) ?? null;
  }

  appendFeedback(
    loopId: string,
    round: number,
    envelope: RoundTransactionEnvelope,
    lease: LeaseToken,
  ): VaultEntry {
    if (!lease) throw new SessionLeaseConflictError(loopId);
    return this.store.withLease(loopId, lease, () => {
      this.assertRunningStatus(loopId);
      const candidate: VaultEntry = {
        task_id: `loop:${loopId}:r${round}:feedback`,
        task_type: "feedback",
        loop_id: loopId,
        loop_lineage: {
          round,
          round_id: envelope.round_id,
          round_transaction: envelope,
        },
      };
      const issue = transactionIdentityIssue(candidate, { loopId, round });
      if (issue) throw new Error(`Refusing invalid feedback transaction: ${issue}`);
      const durable = this.encodeBoundaries(loopId, envelope);
      const entry: VaultEntry = {
        ...candidate,
        id: randomUUID(),
        timestamp: new Date().toISOString(),
        loop_lineage: {
          round,
          round_id: durable.round_id,
          round_transaction: durable,
        },
      };
      return this.appendRunningLocked(loopId, round, entry, lease);
    });
  }

  /** v4.1.0: put every observed Git boundary BEFORE the document that names
   *  it. A put failure fails the write closed; there is no inline fallback and
   *  no document is written. */
  private encodeBoundaries(
    loopId: string,
    envelope: RoundTransactionEnvelope,
  ): RoundTransactionEnvelope {
    const snapshot = envelope.snapshot as RoundTransactionSnapshot;
    return {
      ...envelope,
      snapshot: encodeRoundTransactionSnapshot(
        snapshot,
        (object) => this.store.putBoundary(loopId, object),
      ),
    };
  }

  /** v4.1.0: the commit store's durable status arm. Feedback and rollback
   *  directives are round writes; a persisted paused/stopped/stalled session
   *  must refuse them even if the in-process guard was bypassed. The status
   *  read and the append share one store lock. */
  private appendRunningLocked(
    loopId: string,
    round: number,
    entry: VaultEntry,
    lease: LeaseToken,
  ): VaultEntry {
    this.assertRunningStatus(loopId);
    const committed = committedEntryCopy(entry, loopId, round);
    this.store.appendEntry(committed, { fence: lease });
    return committed;
  }

  private assertRunningStatus(loopId: string): void {
    const lineage = this.store.readSession(loopId)?.entry.loop_lineage;
    const status = lineage && typeof lineage === "object" &&
        !Array.isArray(lineage)
      ? (lineage as Record<string, unknown>).status
      : undefined;
    if (status !== undefined && status !== "running") {
      throw new SessionLeaseConflictError(loopId);
    }
  }

  appendRollbackDirective(
    loopId: string,
    round: number,
    transactionId: string,
    envelope: RoundTransactionEnvelope,
    lease: LeaseToken,
  ): VaultEntry {
    if (!lease) throw new SessionLeaseConflictError(loopId);
    return this.store.withLease(loopId, lease, () => {
      this.assertRunningStatus(loopId);
      const candidate: VaultEntry = {
        task_id: `loop:${loopId}:r${round}:rollback:${transactionId}`,
        task_type: "rollback_directive",
        loop_id: loopId,
        loop_lineage: {
          round,
          round_id: envelope.round_id,
          round_transaction: envelope,
        },
      };
      const issue = transactionIdentityIssue(candidate, {
        loopId,
        round,
        transactionId,
      });
      if (issue) throw new Error(`Refusing invalid rollback transaction: ${issue}`);
      const durable = this.encodeBoundaries(loopId, envelope);
      const entry: VaultEntry = {
        ...candidate,
        id: randomUUID(),
        timestamp: new Date().toISOString(),
        loop_lineage: {
          round,
          round_id: durable.round_id,
          round_transaction: durable,
        },
      };
      return this.appendRunningLocked(loopId, round, entry, lease);
    });
  }
}
