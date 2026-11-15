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

import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  WORKSPACE_BOUNDARY_SCHEMA_VERSION,
} from "./protocol.js";
import type {
  WorkspaceBoundaryHash,
  WorkspaceBoundaryObject,
} from "./protocol.js";
import { isRecord } from "./token-utils.js";

/** Module constant: one boundary object cannot exceed this serialized size.
 *  A larger boundary is an explicit failure, never a truncated map. */
export const WORKSPACE_BOUNDARY_MAX_BYTES = 64 * 1024 * 1024;

/** Process-wide cache bounds. Objects are immutable, so eviction is always
 *  safe: a miss re-reads and re-verifies the same file. */
export const BOUNDARY_CACHE_MAX_OBJECTS = 64;
export const BOUNDARY_CACHE_MAX_BYTES = 32 * 1024 * 1024;

const BOUNDARY_HASH_RE = /^[a-f0-9]{64}$/;
const CANONICAL_PREFIX = "loopforge.workspace-boundary.v1\n";

/** The boundary object is absent or unreadable. Consumers fail closed. */
export class BoundaryUnavailableError extends Error {
  readonly code = "boundary_unavailable" as const;
  constructor(readonly boundaryHash: string, detail: string) {
    super(`Workspace boundary ${boundaryHash} is unavailable: ${detail}`);
    this.name = "BoundaryUnavailableError";
  }
}

/** The stored object is malformed, tampered with, or does not match its hash. */
export class BoundaryCorruptionError extends Error {
  readonly code = "boundary_corrupt" as const;
  constructor(readonly boundaryHash: string, detail: string) {
    super(`Workspace boundary ${boundaryHash} is corrupt: ${detail}`);
    this.name = "BoundaryCorruptionError";
  }
}

/** The boundary cannot be stored because it exceeds the object size cap. */
export class BoundaryTooLargeError extends Error {
  readonly code = "boundary_too_large" as const;
  constructor(readonly boundaryHash: string, readonly bytes: number) {
    super(
      `Workspace boundary ${boundaryHash} is ${bytes} bytes; ` +
        `the cap is ${WORKSPACE_BOUNDARY_MAX_BYTES}`,
    );
    this.name = "BoundaryTooLargeError";
  }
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

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/** Locale-independent path ordering (code units, never `localeCompare`). */
function compareCodeUnits(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function sortedPairs(
  fingerprints: ReadonlyArray<readonly [string, string]>,
): Array<[string, string]> {
  return [...fingerprints]
    .map(([path, fingerprint]) => [path, fingerprint] as [string, string])
    .sort((left, right) => compareCodeUnits(left[0], right[0]));
}

/** Validate an arbitrary persisted value as a boundary object. Returns the
 *  canonical (path-sorted, duplicate-free) object, or null. */
export function parseBoundaryObject(value: unknown): WorkspaceBoundaryObject | null {
  if (!isRecord(value)) return null;
  if (value.schemaVersion !== WORKSPACE_BOUNDARY_SCHEMA_VERSION) return null;
  // The canonical serialization represents an absent HEAD as `null`.
  if (value.head !== undefined && value.head !== null &&
      (typeof value.head !== "string" || value.head.length === 0)) return null;
  if (value.coverage !== "tracked_and_non_ignored_untracked") return null;
  if (!Array.isArray(value.fingerprints)) return null;
  const seen = new Set<string>();
  const pairs: Array<[string, string]> = [];
  for (const item of value.fingerprints) {
    if (!Array.isArray(item) || item.length !== 2) return null;
    const [path, fingerprint] = item;
    if (typeof path !== "string" || path.length === 0) return null;
    if (typeof fingerprint !== "string" || fingerprint.length === 0) return null;
    if (seen.has(path)) return null;
    seen.add(path);
    pairs.push([path, fingerprint]);
  }
  return {
    schemaVersion: WORKSPACE_BOUNDARY_SCHEMA_VERSION,
    ...(typeof value.head === "string" && value.head.length > 0
      ? { head: value.head }
      : {}),
    coverage: "tracked_and_non_ignored_untracked",
    fingerprints: sortedPairs(pairs),
  };
}

function canonicalBoundaryJson(object: WorkspaceBoundaryObject): string {
  return JSON.stringify({
    schemaVersion: object.schemaVersion,
    head: object.head ?? null,
    coverage: object.coverage,
    fingerprints: sortedPairs(object.fingerprints),
  });
}

/** The ONE object identity:
 *  sha256("loopforge.workspace-boundary.v1\n" + canonical JSON). The domain
 *  prefix separates boundary hashes from raw content-blob hashes. */
export function workspaceBoundaryHash(object: WorkspaceBoundaryObject): string {
  return sha256(`${CANONICAL_PREFIX}${canonicalBoundaryJson(object)}`);
}

/** Build the object for a captured boundary (fingerprints map + HEAD). */
export function boundaryObjectFromCapture(input: {
  head?: string;
  fingerprints: Record<string, string>;
}): WorkspaceBoundaryObject {
  return {
    schemaVersion: WORKSPACE_BOUNDARY_SCHEMA_VERSION,
    ...(input.head ? { head: input.head } : {}),
    coverage: "tracked_and_non_ignored_untracked",
    fingerprints: sortedPairs(Object.entries(input.fingerprints)),
  };
}

/** Plain fingerprint map for consumers that need a map (diffs, restore). */
export function boundaryFingerprintMap(
  object: WorkspaceBoundaryObject,
): Record<string, string> {
  const map: Record<string, string> = {};
  for (const [path, fingerprint] of object.fingerprints) map[path] = fingerprint;
  return map;
}

// ── Process-wide immutable-object cache ────────────────────────────────────
//
// FIFO eviction (insertion order): a hit does not refresh recency. Objects are
// immutable, so evicting one can only cost a re-read, never change a result.

interface CacheEntry {
  object: WorkspaceBoundaryObject;
  canonical: string;
  bytes: number;
}

const boundaryCache = new Map<string, CacheEntry>();
let boundaryCacheBytes = 0;

function cacheKey(path: string, hash: string): string {
  return `${path}\u0000${hash}`;
}

function immutableBoundary(object: WorkspaceBoundaryObject): WorkspaceBoundaryObject {
  const fingerprints = object.fingerprints.map((pair) =>
    Object.freeze([pair[0], pair[1]] as [string, string]),
  );
  return Object.freeze({
    ...object,
    fingerprints: Object.freeze(fingerprints),
  }) as WorkspaceBoundaryObject;
}

/** Cache entries are an optimization, never an integrity authority. Reading
 *  the file bytes on a hit detects external replacement without reparsing the
 *  JSON or trusting a stale process-local object. */
function cacheGet(path: string, hash: string): WorkspaceBoundaryObject | undefined {
  const entry = boundaryCache.get(cacheKey(path, hash));
  if (!entry) return undefined;
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    throw new BoundaryUnavailableError(
      hash,
      code === "ENOENT" ? "object is missing" : String(error),
    );
  }
  if (raw !== entry.canonical) {
    throw new BoundaryCorruptionError(
      hash,
      "object content changed after it was cached",
    );
  }
  return entry.object;
}

function cachePut(path: string, hash: string, object: WorkspaceBoundaryObject): void {
  const key = cacheKey(path, hash);
  if (boundaryCache.has(key)) return;
  const canonical = canonicalBoundaryJson(object);
  const bytes = Buffer.byteLength(canonical, "utf8");
  boundaryCache.set(key, {
    object: immutableBoundary(object),
    canonical,
    bytes,
  });
  boundaryCacheBytes += bytes;
  while (
    boundaryCache.size > BOUNDARY_CACHE_MAX_OBJECTS ||
    boundaryCacheBytes > BOUNDARY_CACHE_MAX_BYTES
  ) {
    const first = boundaryCache.keys().next();
    if (first.done) break;
    const entry = boundaryCache.get(first.value);
    boundaryCache.delete(first.value);
    if (entry) boundaryCacheBytes -= entry.bytes;
  }
}

/** Test hook: drop the process-level cache. */
export function clearWorkspaceBoundaryCache(): void {
  boundaryCache.clear();
  boundaryCacheBytes = 0;
}

// ── Strict file-backed store ───────────────────────────────────────────────

/** Per-loop content-addressed boundary store.
 *
 *  Layout: `<loopDir>/boundaries/<hash>.json`. Writes are temp → fsync →
 *  rename; a write never publishes a partially serialized object. Objects are
 *  immutable, so no store lock is required. */
export class FileWorkspaceBoundaryStore implements BoundaryObjectStore {
  readonly boundariesDir: string;

  constructor(readonly loopDir: string) {
    this.boundariesDir = join(loopDir, "boundaries");
  }

  boundaryPath(hash: string): string {
    return join(this.boundariesDir, `${hash}.json`);
  }

  has(hash: string): boolean {
    return BOUNDARY_HASH_RE.test(hash) && existsSync(this.boundaryPath(hash));
  }

  put(object: WorkspaceBoundaryObject): WorkspaceBoundaryHash {
    const normalized = parseBoundaryObject(object);
    if (!normalized) {
      throw new BoundaryCorruptionError("<input>", "invalid boundary object shape");
    }
    const text = canonicalBoundaryJson(normalized);
    const bytes = Buffer.byteLength(text, "utf8");
    const hash = workspaceBoundaryHash(normalized);
    if (bytes > WORKSPACE_BOUNDARY_MAX_BYTES) {
      throw new BoundaryTooLargeError(hash, bytes);
    }
    const path = this.boundaryPath(hash);
    if (existsSync(path) && cacheGet(path, hash)) return hash;
    if (existsSync(path)) {
      // Verify what is already there instead of trusting the file name. A
      // mismatched file is corruption, never overwritten silently.
      this.read(hash);
      return hash;
    }
    mkdirSync(this.boundariesDir, { recursive: true });
    const temp = `${path}.tmp-${randomUUID().slice(0, 12)}`;
    const fd = openSync(temp, "w", 0o600);
    try {
      writeFileSync(fd, text, "utf8");
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    try {
      renameSync(temp, path);
    } catch (error) {
      try { rmSync(temp, { force: true }); } catch { /* best effort */ }
      // A concurrent capture may have published the same object first; only
      // an unverifiable target is an error.
      if (!existsSync(path)) throw error;
      this.read(hash);
      return hash;
    }
    cachePut(path, hash, normalized);
    return hash;
  }

  read(hash: WorkspaceBoundaryHash): WorkspaceBoundaryObject {
    if (!BOUNDARY_HASH_RE.test(hash)) {
      throw new BoundaryCorruptionError(hash, "invalid boundary hash");
    }
    const cached = cacheGet(this.boundaryPath(hash), hash);
    if (cached) {
      return cached;
    }
    const path = this.boundaryPath(hash);
    let raw: string;
    try {
      raw = readFileSync(path, "utf8");
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      throw new BoundaryUnavailableError(
        hash,
        code === "ENOENT" ? "object is missing" : String(error),
      );
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new BoundaryCorruptionError(hash, "object is not valid JSON");
    }
    const object = parseBoundaryObject(parsed);
    if (!object) {
      throw new BoundaryCorruptionError(hash, "object shape is invalid");
    }
    if (workspaceBoundaryHash(object) !== hash) {
      throw new BoundaryCorruptionError(hash, "object content does not match its hash");
    }
    cachePut(path, hash, object);
    return cacheGet(path, hash)!;
  }
}

// ── Lazy persisted-observation data ────────────────────────────────────────

/** Build the runtime data object for a persisted boundary reference. The
 *  fingerprint map is resolved on FIRST read through `resolver` and cached;
 *  with no resolver the getter raises a typed `boundary_unavailable`.
 *
 *  `head` and `coverage` are verified assertions: they must equal the object
 *  they claim to describe, or the observation is corrupt. */
export function lazyGitObservationData(input: {
  dirty: string[];
  head?: string;
  coverage: "tracked_and_non_ignored_untracked";
  boundaryHash: string;
  resolver?: BoundaryResolver;
}): Record<string, unknown> {
  const { boundaryHash, resolver } = input;
  let cached: Record<string, string> | undefined;
  const data: Record<string, unknown> = {
    dirty: [...input.dirty],
    ...(input.head !== undefined ? { head: input.head } : {}),
    coverage: input.coverage,
    boundaryHash,
  };
  Object.defineProperty(data, "fingerprints", {
    enumerable: true,
    configurable: false,
    get(): Record<string, string> {
      if (cached) return cached;
      if (!resolver) {
        throw new BoundaryUnavailableError(
          boundaryHash,
          "no boundary resolver is attached to this history view",
        );
      }
      const object = resolver.read(boundaryHash);
      const objectHead = object.head ?? undefined;
      if (objectHead !== input.head) {
        throw new BoundaryCorruptionError(
          boundaryHash,
          "observation HEAD does not match the boundary object",
        );
      }
      if (object.coverage !== input.coverage) {
        throw new BoundaryCorruptionError(
          boundaryHash,
          "observation coverage does not match the boundary object",
        );
      }
      cached = boundaryFingerprintMap(object);
      return cached;
    },
  });
  return data;
}

/** True when `data` carries a persisted boundary reference (lazy getter) rather
 *  than an inline runtime fingerprint map. Inspects the property descriptor so
 *  the getter is never invoked. */
export function isPersistedBoundaryData(data: unknown): boolean {
  if (!isRecord(data)) return false;
  if (typeof data.boundaryHash !== "string") return false;
  const descriptor = Object.getOwnPropertyDescriptor(data, "fingerprints");
  return descriptor !== undefined && typeof descriptor.get === "function";
}

/** True when `data` carries an inline runtime fingerprint map. */
export function runtimeFingerprintsOf(
  data: unknown,
): Record<string, string> | null {
  if (!isRecord(data)) return null;
  const descriptor = Object.getOwnPropertyDescriptor(data, "fingerprints");
  const value = descriptor && "value" in descriptor
    ? descriptor.value
    : undefined;
  if (!isRecord(value)) return null;
  const map: Record<string, string> = {};
  for (const [path, fingerprint] of Object.entries(value)) {
    if (typeof fingerprint !== "string") return null;
    map[path] = fingerprint;
  }
  return map;
}

/** Serialized object size, for the store cap and tests. */
export function boundaryObjectBytes(object: WorkspaceBoundaryObject): number {
  return statSyncSize(canonicalBoundaryJson(object));
}

function statSyncSize(text: string): number {
  return Buffer.byteLength(text, "utf8");
}
