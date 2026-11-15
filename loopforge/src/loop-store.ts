/** Typed per-loop persistence.
 *
 * Layout:
 *   .loopforge/loops/<sha256(loopId)>/session.json
 *   .loopforge/loops/<sha256(loopId)>/rounds/<round>.json
 *
 * Markdown state files are derived views. These JSON documents are the only
 * durable transaction truth.
 */

import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import type {
  GovernanceEvent,
  PromptArtifact,
  WorkspaceBoundaryHash,
  WorkspaceBoundaryObject,
} from "./protocol.js";
import { GOVERNANCE_EVENT_SCHEMA_VERSION } from "./protocol.js";
import {
  FileWorkspaceBoundaryStore,
} from "./workspace-boundary.js";
import type { BoundaryObjectStore } from "./workspace-boundary.js";
import type { RoundTransactionSnapshot } from "./round-transaction.js";
import { parseRoundTransactionSnapshot } from "./round-transaction.js";
import { validateLoopId } from "./policy.js";
import { isRecord } from "./token-utils.js";
import { transactionIdentityIssue } from "./transaction-identity.js";
import { assertLeaseFence, type LeaseToken } from "./lease.js";
import {
  decodeGovernanceEntry,
  deriveGovernanceEventId,
  governancePayloadHash,
  type GovernanceAppendResult,
  type LoopGovernanceDocument,
} from "./governance-events.js";

const GOVERNANCE_EVENT_FILE = /^evt-[0-9a-f]{24}\.json$/;
/** `atomicWrite` stages `<document>.tmp.<8hex>` beside its target. A crash
 *  between write and rename leaves that file behind; it is never a decision. */
const GOVERNANCE_ATOMIC_TEMP = /^evt-[0-9a-f]{24}\.json\.tmp\.[0-9a-f]{8}$/;

// ── Store lock timing ──────────────────────────────────────────────────────
//
// Three DIFFERENT staleness rules, not one constant repeated. They are named
// separately because collapsing them would either stretch the ownerless grace
// to the Windows case or drop a promise the smaller one makes.
//
// The wait budget and the dead-owner grace are a pair: a reclaim that needs
// more age than the budget allows can never run, which is what left a crashed
// process's lock unreclaimable and made a quick restart fail outright.

/** A lock directory with no owner.json — a crash inside mkdir→write. The
 *  window is microseconds, so a short grace proves the lock stale. */
const LOCK_OWNERLESS_STALE_MS = 500;
/** The owner pid is gone. `process.kill(pid, 0)` is the real signal; this
 *  grace only guards against pid reuse catching an unrelated new process, so
 *  it stays small enough to be reachable within LOCK_WAIT_MS. */
const LOCK_DEAD_OWNER_STALE_MS = 750;
/** kill() answered EPERM: on Windows that can mean a dead process owned by
 *  another user. Death cannot be proven, so the age bar is higher. */
const LOCK_WINDOWS_EPERM_STALE_MS = 10_000;
/** How long to wait for the lock before failing. Must exceed
 *  LOCK_DEAD_OWNER_STALE_MS or the reclaim branch is unreachable — and is
 *  deliberately far below LOCK_WINDOWS_EPERM_STALE_MS: this wait blocks the
 *  whole (single-threaded) server, so a lock held by a LIVE process must fail
 *  fast rather than hang, and a long stall would also widen the window in
 *  which another process may steal the session lease. */
const LOCK_WAIT_MS = 1_500;
/** Sleep between attempts (see the file's `sleepSync`). Without it the loop
 *  is a CPU spin. */
const LOCK_RETRY_SLEEP_MS = 25;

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

export const LOOP_STORE_SCHEMA_VERSION = 1 as const;
const MISSING_JSON = Symbol("missing_json");

/** v2.12: Storage corruption taxonomy. Only sequence gaps/duplicates are
 *  recoverable (manual file deletion etc.); structural corruption is not. */
export type StorageCorruptionKind =
  | "invalid_json"
  | "invalid_format"
  | "sequence_gap"
  | "sequence_duplicate"
  | "sequence_cross_loop"
  | "sequence_invalid";

export type StorageCorruptionSeverity = "recoverable" | "corrupted";

const SEVERITY_MAP: Record<StorageCorruptionKind, StorageCorruptionSeverity> = {
  sequence_gap: "recoverable",
  sequence_duplicate: "recoverable",
  invalid_json: "corrupted",
  invalid_format: "corrupted",
  sequence_cross_loop: "corrupted",
  sequence_invalid: "corrupted",
};

/** v2.12: Typed corruption error carrying a severity class. Callers may
 *  recover from `recoverable` errors (record and continue) but must surface
 *  `corrupted` errors — the runtime never silently repairs storage. */
export class StorageCorruptionError extends Error {
  readonly code = "storage_corruption" as const;
  readonly kind: StorageCorruptionKind;
  readonly severity: StorageCorruptionSeverity;

  constructor(kind: StorageCorruptionKind, message: string) {
    super(message);
    this.name = "StorageCorruptionError";
    this.kind = kind;
    this.severity = SEVERITY_MAP[kind];
  }

  get recoverable(): boolean {
    return this.severity === "recoverable";
  }
}

/** Zero-dependency synchronous sleep (Atomics.wait on a shared slot). */
function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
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
  putBoundary(
    loopId: string,
    object: WorkspaceBoundaryObject,
  ): WorkspaceBoundaryHash;
  readBoundary(
    loopId: string,
    hash: WorkspaceBoundaryHash,
  ): WorkspaceBoundaryObject;
  /** Flat entry view over the durable documents. v3.0.1: `sinceRound` skips
   *  round documents older than the given round (the session document is
   *  always included) — used by incremental compile hydration. */
  listEntries(loopId?: string, opts?: { sinceRound?: number }): VaultEntry[];
  /** A fenced append. The fence is checked inside the SAME store lock as the
   *  write; a stale owner/epoch must leave no entry behind. */
  appendEntry(entry: VaultEntry, opts?: { fence?: LeaseToken }): void;
  /** Append several entries in one call. Part of the public store contract
   *  (implementers may batch atomically); the LoopForge runtime itself
   *  always goes through appendEntry — per-entry error isolation keeps one
   *  bad write from masking the others, so callers of the library should
   *  prefer the single-entry path too. */
  appendEntries(entries: VaultEntry[], opts?: { fence?: LeaseToken }): number;
  /** Append one loop-level governance event. Idempotent by eventId; terminal
   *  events are loop-exclusive. The fence is checked in the same lock. */
  appendGovernanceEvent(
    document: LoopGovernanceDocument,
    opts: { fence: LeaseToken },
  ): GovernanceAppendResult;
  readSession(loopId: string): LoopSessionDocument | null;
  writeSession(loopId: string, document: LoopSessionDocument): void;
  readRound(loopId: string, round: number): LoopRoundDocument | null;
  /** v2.12: Per-round sequence stamps for continuity checking. Backends
   *  without round documents return []. v3.7: all loops are stamped — the
   *  legacy exemption and the vault migration API were removed. */
  listRoundSequences(loopId: string): Array<{ round: number; sequence?: number }>;
}

/** Filter a loop's flat entry view with the legacy VaultBackend query
 *  options. Derived read-only view over the single durable truth (typed
 *  session/round documents) — never a separate write path. Feedback
 *  entries are excluded by default, mirroring the historical
 *  queryEntries({ feedbackOnly }) semantics. */
export function queryLoopEntries(
  store: LoopStore,
  loopId: string,
  opts?: {
    prefix?: string;
    feedbackOnly?: boolean;
    /** v3.0.1: only entries from round documents >= this round. Passed
     *  through to listEntries so incremental hydration skips old docs. */
    sinceRound?: number;
  },
): VaultEntry[] {
  return store.listEntries(loopId, { sinceRound: opts?.sinceRound }).filter((entry) => {
    const taskId = String(entry.task_id ?? "");
    if (opts?.feedbackOnly && !taskId.endsWith(":feedback")) return false;
    if (!opts?.feedbackOnly && taskId.endsWith(":feedback")) return false;
    if (opts?.prefix) {
      if (!taskId.startsWith(opts.prefix)) return false;
      // Guard against ambiguous prefix matches: "loop:x:r1" must not
      // match "loop:x:r10" or "loop:x:r11". Only check when the prefix
      // itself ends with a digit (indicating a specific round number).
      // Prefixes ending in non-digits (e.g. "loop:x:r") match any round
      // and should NOT be filtered.
      const lastChar = opts.prefix[opts.prefix.length - 1];
      if (lastChar !== undefined && /^\d$/.test(lastChar)) {
        const after = taskId[opts.prefix.length];
        if (after !== undefined && /^\d$/.test(after)) return false;
      }
    }
    return true;
  });
}

/** v2.12: Ordered round sequence for a loop. Throws StorageCorruptionError
 *  on gaps (recoverable) or mixed-format corruption; returns [] for loops
 *  with no rounds. Consumed by audit (sequenceComplete) and resume. */
export function eventSequence(store: LoopStore, loopId: string): number[] {
  checkRoundSequence(store, loopId);
  return store.listRoundSequences(loopId).map((doc) => doc.round);
}

/** v4.1.0: a loop-scoped boundary object store over any LoopStore. */
export function boundaryStoreFor(
  store: Pick<LoopStore, "putBoundary" | "readBoundary">,
  loopId: string,
): BoundaryObjectStore {
  return {
    put: (object) => store.putBoundary(loopId, object),
    read: (hash) => store.readBoundary(loopId, hash),
  };
}

/** v4.1.0: a loop-scoped read-only resolver for committed-history views. */
export function boundaryResolverFor(
  store: Pick<LoopStore, "readBoundary">,
  loopId: string,
): { read: (hash: WorkspaceBoundaryHash) => WorkspaceBoundaryObject } {
  return {
    read: (hash) => store.readBoundary(loopId, hash),
  };
}

/** v2.12/v3.7: Validate that a loop's round documents form a contiguous
 *  sequence 1..max where every document carries a valid stamp
 *  (sequence === round). An unstamped/mismatched document is corrupted
 *  (sequence_invalid); missing rounds are a recoverable gap (sequence_gap,
 *  autoResumeAll skips the loop gracefully). v3.7: the legacy exemptions
 *  (all-unstamped loops, monotonic upgrade from an unstamped prefix) were
 *  removed together with the legacy vault migration API — all loops are
 *  new-format and stamping is mandatory. Throws StorageCorruptionError. */
export function checkRoundSequence(
  store: LoopStore,
  loopId: string,
): { complete: true } {
  const docs = store.listRoundSequences(loopId);
  for (const doc of docs) {
    if (doc.sequence !== doc.round) {
      throw new StorageCorruptionError(
        "sequence_invalid",
        `Loop ${loopId}: round ${doc.round} is missing or has an invalid ` +
        `sequence stamp (expected ${doc.round}, got ${String(doc.sequence)})`,
      );
    }
  }
  const rounds = docs.map((doc) => doc.round).sort((a, b) => a - b);
  const max = rounds.length > 0 ? rounds[rounds.length - 1] : 0;
  const present = new Set(rounds);
  for (let round = 1; round <= max; round++) {
    if (!present.has(round)) {
      throw new StorageCorruptionError(
        "sequence_gap",
        `Loop ${loopId}: round sequence gap at ${round} (max ${max})`,
      );
    }
  }
  return { complete: true };
}

function loopIdFromEntry(entry: VaultEntry): string | null {
  if (typeof entry.loop_id === "string" && entry.loop_id) return entry.loop_id;
  const taskId = String(entry.task_id ?? "");
  if (!taskId.startsWith("loop:")) return null;
  const session = taskId.match(/^loop:(.+):session$/);
  if (session) return session[1];
  const round = taskId.match(/^loop:(.+):r\d+(?::.+)?$/);
  return round?.[1] ?? null;
}

function roundFromEntry(entry: VaultEntry): number | null {
  const data = entry.loop_lineage;
  if (data && typeof data.round === "number" && Number.isInteger(data.round)) {
    return data.round;
  }
  const match = String(entry.task_id ?? "").match(/:r(\d+)(?::|$)/);
  return match ? Number(match[1]) : null;
}

export class FileLoopStore implements LoopStore {
  readonly root: string;
  private lockDepth = 0;
  /** Path-based stores share the immutable object directory; caching the
   *  instance is a convenience, never a correctness requirement. */
  private readonly boundaryStores = new Map<string, FileWorkspaceBoundaryStore>();

  constructor(root = ".loopforge") {
    this.root = resolve(root);
  }

  putBoundary(
    loopId: string,
    object: WorkspaceBoundaryObject,
  ): WorkspaceBoundaryHash {
    validateLoopId(loopId);
    return this.boundaryStore(loopId).put(object);
  }

  readBoundary(
    loopId: string,
    hash: WorkspaceBoundaryHash,
  ): WorkspaceBoundaryObject {
    validateLoopId(loopId);
    return this.boundaryStore(loopId).read(hash);
  }

  private boundaryStore(loopId: string): FileWorkspaceBoundaryStore {
    const dir = this.loopDir(loopId);
    let store = this.boundaryStores.get(dir);
    if (!store) {
      store = new FileWorkspaceBoundaryStore(dir);
      this.boundaryStores.set(dir, store);
    }
    return store;
  }

  withLock<T>(fn: () => T): T {
    if (this.lockDepth > 0) {
      this.lockDepth++;
      try { return fn(); } finally { this.lockDepth--; }
    }
    mkdirSync(this.root, { recursive: true });
    const lockPath = join(this.root, ".store.lock");
    const ownerPath = join(lockPath, "owner.json");
    const token = randomUUID();
    const deadline = Date.now() + LOCK_WAIT_MS;
    for (;;) {
      try {
        mkdirSync(lockPath);
        writeFileSync(ownerPath, JSON.stringify({ token, pid: process.pid, createdAt: Date.now() }));
        break;
      } catch {
        let stale = false;
        let age = 0;
        try { age = Date.now() - statSync(lockPath).mtimeMs; } catch { age = 0; }
        let owner: { pid?: unknown } | null = null;
        try {
          owner = JSON.parse(readFileSync(ownerPath, "utf8")) as { pid?: unknown };
        } catch {
          // v2.14: a crash between mkdir(lock) and write(owner.json) leaves
          // a lock directory without an owner. That window is microseconds,
          // so after a short grace the lock is provably stale — previously
          // this state caused a permanent lock until manual deletion.
          stale = age > LOCK_OWNERLESS_STALE_MS;
        }
        if (!stale && owner && age > LOCK_DEAD_OWNER_STALE_MS &&
            typeof owner.pid === "number") {
          try { process.kill(owner.pid, 0); }
          catch (error) {
            // On Windows, EPERM may be returned for dead cross-user
            // processes. We cannot prove death there, so the age bar is
            // higher than for ESRCH — but it still has to be reachable inside
            // LOCK_WAIT_MS, or the crash-recovery promise is empty.
            const code = (error as NodeJS.ErrnoException).code;
            stale = code === "ESRCH"
              || (code === "EPERM" && age > LOCK_WINDOWS_EPERM_STALE_MS);
          }
        }
        if (stale) {
          try { rmSync(lockPath, { recursive: true }); } catch { /* race */ }
          continue;
        }
        if (Date.now() >= deadline) {
          throw new Error(`LoopStore lock timeout (${LOCK_WAIT_MS}ms)`);
        }
        // Without this the loop is a CPU spin; `withLock` is synchronous, so
        // an async sleep is not available and blocking here costs nothing the
        // caller was not already paying.
        sleepSync(LOCK_RETRY_SLEEP_MS);
      }
    }
    this.lockDepth = 1;
    try {
      return fn();
    } finally {
      this.lockDepth = 0;
      try {
        const owner = JSON.parse(readFileSync(ownerPath, "utf8")) as { token?: unknown };
        if (owner.token === token) rmSync(lockPath, { recursive: true });
      } catch { /* never delete an unowned lock */ }
    }
  }

  withLease<T>(loopId: string, token: LeaseToken, fn: () => T): T {
    return this.withLock(() => {
      assertLeaseFence(loopId, this.readSession(loopId)?.entry.loop_lineage, token);
      return fn();
    });
  }

  listLoopIds(): string[] {
    const loops = join(this.root, "loops");
    if (!existsSync(loops)) return [];
    const result: string[] = [];
    for (const name of readdirSync(loops)) {
      const dir = join(loops, name);
      const metadata = this.readJson(join(dir, "metadata.json"));
      if (metadata !== MISSING_JSON &&
          (!isRecord(metadata) ||
           metadata.schemaVersion !== LOOP_STORE_SCHEMA_VERSION ||
           typeof metadata.loopId !== "string" ||
           metadata.loopId.length === 0)) {
        throw new StorageCorruptionError(
          "invalid_format",
          `Loop directory ${name}: metadata.json has an unexpected document shape`,
        );
      }
      if (isRecord(metadata) && typeof metadata.loopId === "string") {
        try {
          validateLoopId(metadata.loopId);
        } catch (error) {
          throw new StorageCorruptionError(
            "invalid_format",
            `Loop directory ${name}: metadata.json has an invalid loopId: ${(error as Error).message}`,
          );
        }
        const expectedName = createHash("sha256").update(metadata.loopId).digest("hex");
        if (name !== expectedName) {
          throw new StorageCorruptionError(
            "invalid_format",
            `Loop directory ${name}: metadata.json loopId does not match its directory`,
          );
        }
        result.push(metadata.loopId);
        continue;
      }
      // v2.14: orphaned loop dirs (sessions written before metadata
      // stamping) recover their loopId from the session document itself.
      const session = this.readJson(join(dir, "session.json"));
      if (session !== MISSING_JSON &&
          (!isRecord(session) ||
           session.schemaVersion !== LOOP_STORE_SCHEMA_VERSION ||
           typeof session.loopId !== "string" ||
           !isRecord(session.entry))) {
        throw new StorageCorruptionError(
          "invalid_format",
          `Loop directory ${name}: session.json has an unexpected document shape`,
        );
      }
      if (isRecord(session) && typeof session.loopId === "string") {
        try {
          validateLoopId(session.loopId);
        } catch (error) {
          throw new StorageCorruptionError(
            "invalid_format",
            `Loop directory ${name}: session.json has an invalid loopId: ${(error as Error).message}`,
          );
        }
        const expectedName = createHash("sha256").update(session.loopId).digest("hex");
        if (name !== expectedName) {
          throw new StorageCorruptionError(
            "invalid_format",
            `Loop directory ${name}: session.json loopId does not match its directory`,
          );
        }
        result.push(session.loopId);
      }
    }
    return result.sort();
  }

  readSession(loopId: string): LoopSessionDocument | null {
    validateLoopId(loopId);
    this.readMetadata(loopId);
    const value = this.readJson(join(this.loopDir(loopId), "session.json"));
    // readJson returns MISSING_JSON only for a missing file; an existing document
    // with an unexpected shape is structural corruption, never silently
    // treated as "missing" (which would let a later write overwrite it).
    if (value === MISSING_JSON) return null;
    if (!isRecord(value) || value.schemaVersion !== LOOP_STORE_SCHEMA_VERSION ||
        value.loopId !== loopId || !isRecord(value.entry)) {
      throw new StorageCorruptionError(
        "invalid_format",
        `Loop ${loopId}: session.json has an unexpected document shape`,
      );
    }
    return value as unknown as LoopSessionDocument;
  }

  writeSession(loopId: string, document: LoopSessionDocument): void {
    validateLoopId(loopId);
    this.readSession(loopId);
    const dir = this.loopDir(loopId);
    // v2.14: stamp metadata alongside the session document — a session with
    // no committed rounds yet (created, then crashed before round 1) must
    // still be discoverable via listLoopIds / auto-resume.
    this.atomicWrite(join(dir, "metadata.json"), {
      schemaVersion: LOOP_STORE_SCHEMA_VERSION,
      loopId,
    });
    this.atomicWrite(join(dir, "session.json"), document);
  }

  readRound(loopId: string, round: number): LoopRoundDocument | null {
    validateLoopId(loopId);
    if (!Number.isInteger(round) || round < 1) return null;
    this.readMetadata(loopId);
    const value = this.readJson(join(this.loopDir(loopId), "rounds", `${round}.json`));
    // readJson returns MISSING_JSON only for a missing file; an existing document
    // with an unexpected shape is structural corruption — surfacing it
    // (rather than returning null) prevents silent overwrite by writeEntry.
    if (value === MISSING_JSON) return null;
    if (!isRecord(value) || value.schemaVersion !== LOOP_STORE_SCHEMA_VERSION ||
        value.loopId !== loopId || value.round !== round ||
        typeof value.updatedAt !== "string" ||
        (value.sequence !== undefined && !Number.isInteger(value.sequence))) {
      throw new StorageCorruptionError(
        "invalid_format",
        `Loop ${loopId}: round ${round} document has an unexpected shape`,
      );
    }
    // v2.12: a stamped document whose stamp disagrees with its filename is
    // structural corruption, never silently repaired.
    if (typeof value.sequence === "number" && value.sequence !== round) {
      throw new StorageCorruptionError(
        "sequence_invalid",
        `Loop ${loopId}: round ${round} document carries sequence ${value.sequence}`,
      );
    }
    if (!Array.isArray(value.events) ||
        !value.events.every(isRecord) ||
        (value.feedback !== undefined && !isRecord(value.feedback))) {
      throw new StorageCorruptionError(
        "invalid_format",
        `Loop ${loopId}: round ${round} document has invalid feedback/events shape`,
      );
    }
    const events = value.events as VaultEntry[];
    const feedback = value.feedback as VaultEntry | undefined;
    if (feedback && (feedback.task_type !== "feedback" ||
        feedback.task_id !== `loop:${loopId}:r${round}:feedback` ||
        feedback.loop_id !== loopId)) {
      throw new StorageCorruptionError(
        "invalid_format",
        `Loop ${loopId}: round ${round} feedback slot has an unexpected identity`,
      );
    }
    for (const entry of [feedback, ...events]) {
      if (!entry) continue;
      const taskId = String(entry.task_id ?? "");
      const committedTransaction = entry.task_type === "feedback" ||
        entry.task_type === "rollback_directive" ||
        taskId === `loop:${loopId}:r${round}:feedback` ||
        taskId.startsWith(`loop:${loopId}:r${round}:rollback:`);
      if (committedTransaction &&
          !isRecord(entry.loop_lineage?.round_transaction)) {
        throw new StorageCorruptionError(
          "invalid_format",
          `Loop ${loopId}: round ${round} has a committed entry without a transaction envelope`,
        );
      }
      if (!isRecord(entry.loop_lineage?.round_transaction)) continue;
      const issue = transactionIdentityIssue(entry, { loopId, round });
      if (issue) {
        throw new StorageCorruptionError(
          "invalid_format",
          `Loop ${loopId}: round ${round} contains an invalid transaction identity: ${issue}`,
        );
      }
    }
    // v3.9.1: the feedback entry is the one persisted copy of the
    // transaction. `value.transaction` exists only in documents written by
    // older builds and is deliberately not read (no compatibility layer).
    const transactionRaw = feedback?.loop_lineage?.round_transaction;
    const transaction = parseRoundTransactionSnapshot(
      isRecord(transactionRaw) ? transactionRaw.snapshot : undefined,
      boundaryResolverFor(this, loopId),
    );
    return {
      schemaVersion: LOOP_STORE_SCHEMA_VERSION,
      loopId,
      round,
      sequence: typeof value.sequence === "number" ? value.sequence : undefined,
      updatedAt: typeof value.updatedAt === "string" ? value.updatedAt : "",
      feedback,
      transaction: transaction ?? undefined,
      promptArtifact: transaction?.promptArtifact,
      events,
    };
  }

  listRoundSequences(loopId: string): Array<{ round: number; sequence?: number }> {
    validateLoopId(loopId);
    const roundsDir = join(this.loopDir(loopId), "rounds");
    if (!existsSync(roundsDir)) return [];
    const result: Array<{ round: number; sequence?: number }> = [];
    for (const file of readdirSync(roundsDir).filter((name) => /^\d+\.json$/.test(name))) {
      const round = Number(file.slice(0, -5));
      if (!Number.isInteger(round) || round < 1 || file !== `${round}.json`) {
        throw new StorageCorruptionError(
          "invalid_format",
          `Loop ${loopId}: invalid round document filename ${file}`,
        );
      }
      const document = this.readRound(loopId, round);
      if (!document) {
        throw new StorageCorruptionError(
          "invalid_format",
          `Loop ${loopId}: round ${round} document disappeared while listing`,
        );
      }
      result.push({
        round,
        sequence: document.sequence,
      });
    }
    return result.sort((a, b) => a.round - b.round);
  }

  listEntries(loopId?: string, opts?: { sinceRound?: number }): VaultEntry[] {
    const ids = loopId ? [loopId] : this.listLoopIds();
    const result: VaultEntry[] = [];
    for (const id of ids) {
      const session = this.readSession(id);
      if (session) result.push(session.entry);
      const roundsDir = join(this.loopDir(id), "rounds");
      // Numeric sort — readdirSync order is filesystem-dependent and must
      // not leak into the flat entry view (rounds 1, 10, 2 … would be).
      if (existsSync(roundsDir)) {
        for (const file of readdirSync(roundsDir)
          .filter((name) => /^\d+\.json$/.test(name))
          .sort((a, b) => Number(a.slice(0, -5)) - Number(b.slice(0, -5)))) {
          const round = Number(file.slice(0, -5));
          // v3.0.1: incremental reads skip older round documents entirely —
          // this is what bounds per-compile I/O in long loops.
          if (opts?.sinceRound !== undefined && round < opts.sinceRound) continue;
          const doc = this.readRound(id, round);
          if (!doc) continue;
          if (doc.feedback) result.push(doc.feedback);
          result.push(...doc.events);
        }
      }
      result.push(...this.listGovernanceEntries(id));
    }
    return result;
  }

  /** Flat governance entries for the history loader. Unsupported documents
   *  become explicit unavailable entries rather than disappearing. */
  private listGovernanceEntries(loopId: string): VaultEntry[] {
    const dir = join(this.loopDir(loopId), "governance");
    if (!existsSync(dir)) return [];
    const entries: VaultEntry[] = [];
    for (const file of readdirSync(dir).sort()) {
      if (GOVERNANCE_ATOMIC_TEMP.test(file)) continue;
      if (!GOVERNANCE_EVENT_FILE.test(file)) {
        entries.push({
          task_id: `loop:${loopId}:governance:unavailable:${file}`,
          task_type: "governance_event",
          loop_id: loopId,
          governance_unavailable: { eventId: file, schemaVersion: -1 },
        });
        continue;
      }
      const eventId = file.slice(0, -5);
      const raw = this.readJson(join(dir, file));
      if (raw === MISSING_JSON) continue;
      if (!isRecord(raw) || raw.loopId !== loopId) {
        throw new StorageCorruptionError(
          "invalid_format",
          `Loop ${loopId}: governance document ${file} has an unexpected shape`,
        );
      }
      const schemaVersion = raw.schemaVersion;
      if (schemaVersion !== GOVERNANCE_EVENT_SCHEMA_VERSION) {
        entries.push({
          task_id: `loop:${loopId}:governance:${eventId}`,
          task_type: "governance_event",
          loop_id: loopId,
          governance_unavailable: {
            eventId,
            schemaVersion: typeof schemaVersion === "number" ? schemaVersion : -1,
          },
        });
        continue;
      }
      if (!isRecord(raw.event)) {
        throw new StorageCorruptionError(
          "invalid_format",
          `Loop ${loopId}: governance document ${file} has an unexpected shape`,
        );
      }
      const decoded = decodeGovernanceEntry({
        task_id: `loop:${loopId}:governance:${eventId}`,
        task_type: "governance_event",
        loop_id: loopId,
        timestamp: typeof raw.event.createdAt === "string"
          ? raw.event.createdAt
          : undefined,
        governance_event: raw.event,
      });
      if (!decoded) continue;
      if (decoded.status === "invalid") {
        throw new StorageCorruptionError(
          "invalid_format",
          `Loop ${loopId}: governance document ${file}: ${decoded.detail}`,
        );
      }
      if (decoded.status === "unavailable") {
        entries.push({
          task_id: `loop:${loopId}:governance:${eventId}`,
          task_type: "governance_event",
          loop_id: loopId,
          governance_unavailable: {
            eventId,
            schemaVersion: typeof schemaVersion === "number" ? schemaVersion : -1,
          },
        });
        continue;
      }
      const event = decoded.event;
      if (event.eventId !== eventId ||
          event.loopId !== loopId ||
          deriveGovernanceEventId(event) !== event.eventId ||
          governancePayloadHash(event) !== event.payloadHash) {
        throw new StorageCorruptionError(
          "invalid_format",
          `Loop ${loopId}: governance document ${file} has an invalid identity`,
        );
      }
      entries.push({
        task_id: `loop:${loopId}:governance:${eventId}`,
        task_type: "governance_event",
        loop_id: loopId,
        timestamp: event.createdAt,
        governance_event: event,
        event_sequence: event.eventSequence,
      });
    }
    return entries.sort((left, right) =>
      (left.event_sequence as number) - (right.event_sequence as number));
  }

  appendEntry(entry: VaultEntry, opts: { fence?: LeaseToken } = {}): void {
    this.withLock(() => {
      this.assertEntryFenceIfOwned(entry, opts.fence);
      this.writeEntry(entry);
    });
  }

  appendEntries(entries: VaultEntry[], opts: { fence?: LeaseToken } = {}): number {
    return this.withLock(() => {
      for (const entry of entries) this.assertEntryFenceIfOwned(entry, opts.fence);
      for (const entry of entries) this.writeEntry(entry);
      return entries.length;
    });
  }

  /** Active loops require every flat append to carry the current fence. The
   *  initial session and offline history seeding have no lease to compare. */
  private assertEntryFenceIfOwned(
    entry: VaultEntry,
    fence: LeaseToken | undefined,
  ): void {
    const loopId = loopIdFromEntry(entry);
    if (!loopId) {
      if (fence) throw new Error("fenced entry has no loop identity");
      return;
    }
    const session = this.readSession(loopId);
    if (fence || session) {
      assertLeaseFence(loopId, session?.entry.loop_lineage, fence);
    }
  }

  appendGovernanceEvent(
    document: LoopGovernanceDocument,
    opts: { fence: LeaseToken },
  ): GovernanceAppendResult {
    return this.withLock(() => {
      const loopId = document.loopId;
      validateLoopId(loopId);
      assertLeaseFence(loopId, this.readSession(loopId)?.entry.loop_lineage, opts?.fence);
      if (document.schemaVersion !== GOVERNANCE_EVENT_SCHEMA_VERSION ||
          document.event.loopId !== loopId ||
          document.event.schemaVersion !== GOVERNANCE_EVENT_SCHEMA_VERSION) {
        throw new StorageCorruptionError(
          "invalid_format",
          `Loop ${loopId}: governance event document identity is invalid`,
        );
      }
      const event = document.event;
      if (deriveGovernanceEventId(event) !== event.eventId ||
          governancePayloadHash(event) !== event.payloadHash) {
        throw new StorageCorruptionError(
          "invalid_format",
          `Loop ${loopId}: governance event id/payload hash is invalid`,
        );
      }
      const existing = this.readGovernanceEvents(loopId);
      const terminal = existing.find((item) =>
        item.kind === "enforcement_terminated" || item.kind === "cancelled");
      if ((event.kind === "enforcement_terminated" || event.kind === "cancelled") &&
          terminal) {
        return { status: "existing", event: terminal };
      }
      const sameId = existing.find((item) => item.eventId === event.eventId);
      if (sameId) {
        return sameId.payloadHash === event.payloadHash
          ? { status: "existing", event: sameId }
          : { status: "conflict", existing: sameId };
      }
      if (event.kind === "enforcement_rejected" && terminal) {
        return { status: "conflict", existing: terminal };
      }
      const sequence = existing.reduce(
        (max, item) => Math.max(max, item.eventSequence), 0) + 1;
      const persisted: GovernanceEvent = { ...event, eventSequence: sequence };
      const dir = join(this.loopDir(loopId), "governance");
      this.atomicWrite(join(this.loopDir(loopId), "metadata.json"), {
        schemaVersion: LOOP_STORE_SCHEMA_VERSION,
        loopId,
      });
      this.atomicWrite(join(dir, `${persisted.eventId}.json`), {
        schemaVersion: GOVERNANCE_EVENT_SCHEMA_VERSION,
        loopId,
        event: persisted,
      } satisfies LoopGovernanceDocument);
      return { status: "appended", event: persisted };
    });
  }

  /** Decode all committed governance documents. Unsupported schemas make the
   *  projection incomplete: the writer refuses to append on top of them. */
  private readGovernanceEvents(loopId: string): GovernanceEvent[] {
    const dir = join(this.loopDir(loopId), "governance");
    if (!existsSync(dir)) return [];
    const events: GovernanceEvent[] = [];
    for (const file of readdirSync(dir).sort()) {
      if (GOVERNANCE_ATOMIC_TEMP.test(file)) continue;
      if (!GOVERNANCE_EVENT_FILE.test(file)) {
        throw new StorageCorruptionError(
          "invalid_format",
          `Loop ${loopId}: unexpected governance entry ${file}`,
        );
      }
      const raw = this.readJson(join(dir, file));
      if (raw === MISSING_JSON) continue;
      if (!isRecord(raw) || !isRecord(raw.event) || raw.loopId !== loopId ||
          raw.event.loopId !== loopId) {
        throw new StorageCorruptionError(
          "invalid_format",
          `Loop ${loopId}: governance document ${file} has an unexpected shape`,
        );
      }
      if (raw.schemaVersion !== GOVERNANCE_EVENT_SCHEMA_VERSION) {
        throw new StorageCorruptionError(
          "invalid_format",
          `Loop ${loopId}: governance document ${file} has unsupported schema ` +
          `${String(raw.schemaVersion)}`,
        );
      }
      const decoded = decodeGovernanceEntry({
        task_id: `loop:${loopId}:governance:${file.slice(0, -5)}`,
        task_type: "governance_event",
        loop_id: loopId,
        governance_event: raw.event,
      });
      if (!decoded) continue;
      if (decoded.status !== "ok") {
        throw new StorageCorruptionError(
          "invalid_format",
          `Loop ${loopId}: governance document ${file} is unavailable or invalid`,
        );
      }
      const event = decoded.event;
      if (event.eventId !== file.slice(0, -5) ||
          deriveGovernanceEventId(event) !== event.eventId ||
          governancePayloadHash(event) !== event.payloadHash) {
        throw new StorageCorruptionError(
          "invalid_format",
          `Loop ${loopId}: governance document ${file} has an invalid identity`,
        );
      }
      events.push(event);
    }
    return events.sort((left, right) => left.eventSequence - right.eventSequence);
  }

  private writeEntry(entry: VaultEntry): void {
    const loopId = loopIdFromEntry(entry);
    if (!loopId) throw new Error("LoopStore only accepts loop-scoped entries");
    validateLoopId(loopId);
    const now = new Date().toISOString();
    const dir = this.loopDir(loopId);
    if (entry.task_type === "session_state" || entry.task_id === `loop:${loopId}:session`) {
      this.readSession(loopId);
      this.atomicWrite(join(dir, "metadata.json"), {
        schemaVersion: LOOP_STORE_SCHEMA_VERSION,
        loopId,
      });
      this.atomicWrite(join(dir, "session.json"), {
        schemaVersion: LOOP_STORE_SCHEMA_VERSION,
        loopId,
        updatedAt: now,
        entry,
      } satisfies LoopSessionDocument);
      return;
    }
    const round = roundFromEntry(entry);
    if (!round) throw new Error(`Loop entry has no round: ${entry.task_id ?? "unknown"}`);
    const incomingTransaction = entry.loop_lineage?.round_transaction;
    if (incomingTransaction !== undefined &&
        (!isRecord(incomingTransaction) ||
         parseRoundTransactionSnapshot(incomingTransaction.snapshot) === null)) {
      throw new Error(
        "LoopStore refuses an unreadable round transaction; only a complete committed snapshot may be written",
      );
    }
    const taskId = String(entry.task_id ?? "");
    const committedTransaction = entry.task_type === "feedback" ||
      entry.task_type === "rollback_directive" ||
      taskId === `loop:${loopId}:r${round}:feedback` ||
      taskId.startsWith(`loop:${loopId}:r${round}:rollback:`);
    if (committedTransaction && !isRecord(incomingTransaction)) {
      throw new StorageCorruptionError(
        "invalid_format",
        `Loop ${loopId}: committed round entry has no transaction envelope`,
      );
    }
    if (isRecord(entry.loop_lineage?.round_transaction)) {
      const issue = transactionIdentityIssue(entry, { loopId, round });
      if (issue) {
        throw new StorageCorruptionError(
          "invalid_format",
          `Loop ${loopId}: round ${round} transaction identity is invalid: ${issue}`,
        );
      }
    }
    // v2.12: monotonic write-time check — a stamped loop may not skip its
    // predecessor. v3.7: the legacy-import (allowGap) bypass was removed
    // with migrateLegacyVault; the load-time scan in checkRoundSequence
    // remains the backstop.
    if (round > 1) {
      const previous = this.readRound(loopId, round - 1);
      if (!previous && this.listRoundSequences(loopId).some((doc) => doc.sequence !== undefined)) {
        throw new StorageCorruptionError(
          "sequence_gap",
          `Loop ${loopId}: cannot write round ${round}; round ${round - 1} is missing`,
        );
      }
    }
    const current = this.readRound(loopId, round) ?? {
      schemaVersion: LOOP_STORE_SCHEMA_VERSION,
      loopId,
      round,
      sequence: round,
      updatedAt: now,
      events: [],
    };
    if (current.sequence === undefined) current.sequence = round;
    if (entry.task_type === "loop_lineage" ||
        taskId === `loop:${loopId}:r${round}`) {
      throw new Error(
        "LoopStore no longer accepts compile-lineage entries; a round is written only by its committed :feedback transaction",
      );
    }
    if (taskId === `loop:${loopId}:r${round}:feedback` &&
        entry.task_type === "feedback") current.feedback = entry;
    else if (taskId.endsWith(":feedback")) {
      throw new StorageCorruptionError(
        "invalid_format",
        `Loop ${loopId}: round ${round} feedback task identity is invalid`,
      );
    }
    else {
      current.events = [
        ...current.events.filter((event) => event.task_id !== entry.task_id),
        entry,
      ];
    }
    const transactionEntries = [current.feedback, entry].filter(
      (candidate): candidate is VaultEntry =>
        candidate !== undefined &&
        isRecord(candidate.loop_lineage?.round_transaction),
    );
    for (const transactionEntry of transactionEntries) {
      const issue = transactionIdentityIssue(transactionEntry, { loopId, round });
      if (issue) {
        throw new StorageCorruptionError(
          "invalid_format",
          `Loop ${loopId}: round ${round} transaction identity is invalid: ${issue}`,
        );
      }
    }
    const transactionRaw = current.feedback?.loop_lineage?.round_transaction ??
      entry.loop_lineage?.round_transaction;
    // Validate the envelope on write, but do NOT persist a second copy: the
    // feedback entry above already carries the one factual transaction. A
    // commit this runtime cannot parse must never reach the Vault.
    if (transactionRaw !== undefined &&
        (!isRecord(transactionRaw) ||
         parseRoundTransactionSnapshot(transactionRaw.snapshot) === null)) {
      throw new Error(
        "LoopStore refuses an unreadable round transaction; only a complete committed snapshot may be written",
      );
    }
    current.updatedAt = now;
    const persisted: LoopRoundDocument = {
      schemaVersion: current.schemaVersion,
      loopId: current.loopId,
      round: current.round,
      ...(current.sequence !== undefined ? { sequence: current.sequence } : {}),
      updatedAt: now,
      ...(current.feedback ? { feedback: current.feedback } : {}),
      events: current.events,
    };
    this.atomicWrite(join(dir, "metadata.json"), {
      schemaVersion: LOOP_STORE_SCHEMA_VERSION,
      loopId,
    });
    this.atomicWrite(join(dir, "rounds", `${round}.json`), persisted);
  }

  /** The loop's durable directory. Public so the checkpoint store can place
   *  content-addressed recovery material under the SAME runtime state root. */
  loopDir(loopId: string): string {
    const hash = createHash("sha256").update(loopId).digest("hex");
    return join(this.root, "loops", hash);
  }

  /** Read a JSON document, distinguishing missing from corrupt or JSON null.
   *  ENOENT → sentinel (missing); parse failure → StorageCorruptionError. */
  private readJson(path: string): unknown | typeof MISSING_JSON {
    try {
      return JSON.parse(readFileSync(path, "utf8"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return MISSING_JSON;
      throw new StorageCorruptionError(
        "invalid_json",
        `Corrupt JSON at ${path}: ${(error as Error).message}`,
      );
    }
  }

  private readMetadata(loopId: string): Record<string, unknown> | null {
    const value = this.readJson(join(this.loopDir(loopId), "metadata.json"));
    if (value === MISSING_JSON) return null;
    if (!isRecord(value) ||
        value.schemaVersion !== LOOP_STORE_SCHEMA_VERSION ||
        value.loopId !== loopId) {
      throw new StorageCorruptionError(
        "invalid_format",
        `Loop ${loopId}: metadata.json has an unexpected document shape or identity`,
      );
    }
    return value;
  }

  private atomicWrite(path: string, value: unknown): void {
    mkdirSync(dirname(path), { recursive: true });
    const writeOnce = (): void => {
      const temporary = `${path}.tmp.${randomUUID().slice(0, 8)}`;
      writeFileSync(temporary, JSON.stringify(value, null, 2), "utf8");
      renameSync(temporary, path);
    };
    // v2.12: transient I/O failures (Windows rename EPERM/EACCES) are
    // retried once after a short backoff; a second failure bubbles.
    try {
      writeOnce();
    } catch (first) {
      sleepSync(500);
      try {
        writeOnce();
      } catch (second) {
        throw second;
      }
    }
  }
}
