import { saveIndex } from "./git-index.js";
import { atomicWriteFile, publishFile } from "./durable-file.js";
/** Workspace checkpoints: content-addressed recovery material.
 *
 * A checkpoint is NOT history and NOT progress. It is the before-image of a
 * transaction (role `before`) or an Agent-created savepoint (role `mid`).
 * The manifest records the exact Git boundary; blobs hold only the content
 * HEAD cannot reproduce (dirty/untracked regular files and symlinks). The
 * transaction snapshot's `CheckpointRef` is the authority for visibility,
 * ownership and the redo round.
 */

import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import { join } from "node:path";
import { CHECKPOINT_SCHEMA_VERSION } from "./protocol.js";
import type {
  CheckpointRef,
  CheckpointRole,
  WorkspaceBoundaryHash,
  WorkspaceBoundaryObject,
  WorkspaceCheckpointManifest,
} from "./protocol.js";
import { captureBoundary } from "./git-boundary.js";
import type {
  BoundaryCapture,
  BoundaryMaterializer,
} from "./git-boundary.js";
import {
  boundaryObjectFromCapture,
  FileWorkspaceBoundaryStore,
} from "./workspace-boundary.js";
import { isRecord } from "./token-utils.js";

export { CHECKPOINT_SCHEMA_VERSION };
export const CHECKPOINT_ID_RE = /^ck-[a-f0-9]{24}$/;
export const CONTENT_HASH_RE = /^[a-f0-9]{64}$/;

/** Module constants, not policy knobs. A checkpoint that exceeds them is
 *  explicitly unavailable; the boundary is never truncated. */
export const CHECKPOINT_MAX_PATHS = 200_000;
export const CHECKPOINT_MAX_NEW_BYTES = 1024 * 1024 * 1024;
/** Module constant: one capture cannot run forever. Callers may shorten it,
 *  never extend it beyond this bound. */
export const CHECKPOINT_MAX_CAPTURE_MS = 120_000;

export class CheckpointError extends Error {
  constructor(
    readonly code:
      | "checkpoint_invalid"
      | "checkpoint_unavailable"
      | "checkpoint_failed"
      | "checkpoint_limit",
    readonly reasonCode: string,
    message: string,
  ) {
    super(message);
    this.name = "CheckpointError";
  }
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/** Deterministic JSON for the content hash. The boundary is bound by its
 *  immutable content address; `createdAt`/`dirty` are metadata and never
 *  authoritative. `contents` stays here because it is checkpoint-specific
 *  materialization, not part of the boundary object. */
export function checkpointContentHash(input: {
  indexHash: string;
  boundaryHash: WorkspaceBoundaryHash;
  contents: string[];
}): string {
  return sha256(JSON.stringify({
    schemaVersion: CHECKPOINT_SCHEMA_VERSION,
    indexHash: input.indexHash,
    boundaryHash: input.boundaryHash,
    contents: [...input.contents].sort(),
  }));
}

export function deriveCheckpointId(input: {
  loopId: string;
  round: number;
  role: CheckpointRole;
  contentHash: string;
}): string {
  return `ck-${sha256(
    `${input.loopId}\n${input.round}\n${input.role}\n${input.contentHash}`,
  ).slice(0, 24)}`;
}

/** Validate a persisted manifest without trusting arbitrary disk data.
 *
 *  v4.1.0: the manifest carries no fingerprint map, so this function validates
 *  only the manifest/ref binding. `contents ⊆ boundary` membership and the
 *  content fingerprints are checked by the restore preflight, in the SAME
 *  read that resolves the boundary object. */
export function parseCheckpointManifest(value: unknown): WorkspaceCheckpointManifest | null {
  if (!isRecord(value)) return null;
  if (value.schemaVersion !== CHECKPOINT_SCHEMA_VERSION) return null;
  if (typeof value.checkpointId !== "string" ||
      !CHECKPOINT_ID_RE.test(value.checkpointId)) return null;
  if (typeof value.loopId !== "string" || value.loopId.length === 0) return null;
  if (!Number.isInteger(value.round) || (value.round as number) < 1) return null;
  if (value.role !== "before" && value.role !== "mid") return null;
  if (typeof value.createdAt !== "number") return null;
  if (!Array.isArray(value.dirty) ||
      !value.dirty.every((item) => typeof item === "string")) return null;
  if (typeof value.boundaryHash !== "string" ||
      !CONTENT_HASH_RE.test(value.boundaryHash)) return null;
  if (!Array.isArray(value.contents) ||
      !value.contents.every((item) => typeof item === "string")) return null;
  if (new Set(value.contents).size !== value.contents.length) return null;
  if (value.coverage !== "tracked_and_non_ignored_untracked") return null;
  if (typeof value.contentHash !== "string" ||
      !CONTENT_HASH_RE.test(value.contentHash)) return null;
  if (typeof value.indexHash !== "string" || !CONTENT_HASH_RE.test(value.indexHash)) return null;
  const manifest = value as unknown as WorkspaceCheckpointManifest;
  const recomputedHash = checkpointContentHash({
    indexHash: manifest.indexHash,
    boundaryHash: manifest.boundaryHash,
    contents: manifest.contents,
  });
  if (recomputedHash !== manifest.contentHash) return null;
  const recomputedId = deriveCheckpointId({
    loopId: manifest.loopId,
    round: manifest.round,
    role: manifest.role,
    contentHash: manifest.contentHash,
  });
  if (recomputedId !== manifest.checkpointId) return null;
  return manifest;
}


/** Per-loop content-addressed checkpoint store.
 *
 *  Layout (under the loop's runtime directory):
 *    checkpoints/<checkpointId>/manifest.json
 *    objects/<sha256>
 *
 *  The store must live under the runtime state directory (or outside the
 *  workspace), so its writes never enter the Git boundary. */
export class FileWorkspaceCheckpointStore {
  readonly checkpointsDir: string;
  readonly objectsDir: string;
  /** The checkpoint store and the loop store may each instantiate a path-based
   *  store over the same directory; objects are immutable, so this is safe. */
  readonly boundaries: FileWorkspaceBoundaryStore;

  constructor(
    readonly loopDir: string,
    readonly loopId: string,
  ) {
    this.checkpointsDir = join(loopDir, "checkpoints");
    this.objectsDir = join(loopDir, "objects");
    this.boundaries = new FileWorkspaceBoundaryStore(loopDir);
  }

  readBoundary(hash: WorkspaceBoundaryHash): WorkspaceBoundaryObject {
    return this.boundaries.read(hash);
  }

  /** One budget per boundary capture, shared by the index and worktree. */
  createMaterializer(maxNewBytes = CHECKPOINT_MAX_NEW_BYTES): BoundaryMaterializer {
    if (!Number.isSafeInteger(maxNewBytes) || maxNewBytes < 0 ||
        maxNewBytes > CHECKPOINT_MAX_NEW_BYTES) {
      throw new RangeError("invalid checkpoint byte limit");
    }
    let remaining = maxNewBytes;
    return {
      hasBlob: (hash) => existsSync(this.blobPath(hash)),
      tempPath: () => {
        mkdirSync(this.objectsDir, { recursive: true });
        return join(this.objectsDir, `.tmp-${randomUUID().replace(/-/g, "")}`);
      },
      commitBlob: (hash, tempPath) => {
        remaining -= this.publishBlob(hash, tempPath, remaining, maxNewBytes);
      },
      discardTemp: (tempPath) => this.discardTemp(tempPath),
    };
  }

  private publishBlob(hash: string, tempPath: string, remaining: number, limit: number): number {
    if (!CONTENT_HASH_RE.test(hash)) {
      this.discardTemp(tempPath);
      throw new CheckpointError("checkpoint_failed", "invalid_blob_hash", `invalid blob hash ${hash}`);
    }
    const target = this.blobPath(hash);
    if (existsSync(target)) {
      this.discardTemp(tempPath);
      return 0;
    }
    // Durability: the content was streamed by the boundary capture; fsync the
    // temporary file before publishing the content-addressed name.
    const fd = openSync(tempPath, "r+");
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    const size = statSync(tempPath).size;
    if (size > remaining) {
      this.discardTemp(tempPath);
      throw new CheckpointError(
        "checkpoint_limit",
        "content_too_large",
        `checkpoint content exceeds ${limit} bytes`,
      );
    }
    try {
      publishFile(tempPath, target, true);
      return size;
    } catch (error) {
      // A concurrent capture may have published the same content first.
      if ((error as NodeJS.ErrnoException).code === "EEXIST" && existsSync(target)) {
        this.discardTemp(tempPath);
        return 0;
      }
      this.discardTemp(tempPath);
      throw error;
    }
  }

  private discardTemp(tempPath: string): void {
    try { rmSync(tempPath, { force: true }); } catch { /* best effort */ }
  }

  blobPath(hash: string): string {
    return join(this.objectsDir, hash);
  }

  manifestPath(checkpointId: string): string {
    return join(this.checkpointsDir, checkpointId, "manifest.json");
  }

  readManifest(checkpointId: string): WorkspaceCheckpointManifest | null {
    if (!CHECKPOINT_ID_RE.test(checkpointId)) return null;
    const path = this.manifestPath(checkpointId);
    if (!existsSync(path)) return null;
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(path, "utf8"));
    } catch {
      return null;
    }
    const manifest = parseCheckpointManifest(raw);
    if (!manifest || manifest.checkpointId !== checkpointId ||
        manifest.loopId !== this.loopId) return null;
    return manifest;
  }

  writeManifest(manifest: WorkspaceCheckpointManifest): void {
    // The referenced object must exist and verify before the manifest that
    // names it is published. A missing/tampered object fails closed.
    this.boundaries.read(manifest.boundaryHash);
    const path = this.manifestPath(manifest.checkpointId);
    if (existsSync(path)) {
      const existing = this.readManifest(manifest.checkpointId);
      if (!existing || existing.contentHash !== manifest.contentHash) {
        throw new CheckpointError(
          "checkpoint_failed",
          "manifest_conflict",
          `checkpoint ${manifest.checkpointId} exists with different content`,
        );
      }
      return;
    }
    atomicWriteFile(path, JSON.stringify(manifest, null, 2), true);
  }

  /** Capture a checkpoint using the shared Git boundary. The boundary's
   *  fingerprints are exactly the manifest's fingerprints. */
  async capture(input: {
    round: number;
    role: CheckpointRole;
    fullBackup?: boolean;
    cwd: string;
    signal?: AbortSignal;
    timeoutMs?: number;
    exclude?: (path: string) => boolean;
    maxPaths?: number;
  }): Promise<WorkspaceCheckpointManifest> {
    const result = await captureBoundary({
      fullBackup: input.fullBackup,
      cwd: input.cwd,
      ...(input.signal ? { signal: input.signal } : {}),
      timeoutMs: Math.min(
        input.timeoutMs ?? CHECKPOINT_MAX_CAPTURE_MS,
        CHECKPOINT_MAX_CAPTURE_MS,
      ),
      ...(input.exclude ? { exclude: input.exclude } : {}),
      materializer: this.createMaterializer(),
      refreshIndex: true,
      maxPaths: input.maxPaths ?? CHECKPOINT_MAX_PATHS,
    });
    if (!result.ok) {
      throw new CheckpointError(
        result.status === "timeout" || result.status === "aborted"
          ? "checkpoint_failed"
          : "checkpoint_unavailable",
        result.status,
        result.detail,
      );
    }
    const boundary = result.boundary;
    if (boundary.materializationError) {
      throw new CheckpointError(
        boundary.materializationError.code === "too_many_paths"
          ? "checkpoint_limit"
          : "checkpoint_unavailable",
        boundary.materializationError.code,
        boundary.materializationError.detail,
      );
    }
    return this.persistManifest(input.round, input.role, boundary);
  }

  persistManifest(
    round: number,
    role: CheckpointRole,
    boundary: BoundaryCapture,
  ): WorkspaceCheckpointManifest {
    if (Object.keys(boundary.fingerprints).length > CHECKPOINT_MAX_PATHS) {
      throw new CheckpointError(
        "checkpoint_limit",
        "too_many_paths",
        `boundary has more than ${CHECKPOINT_MAX_PATHS} paths`,
      );
    }
    // Object first, manifest second: a manifest never names an object that
    // was not durably published.
    let boundaryHash: WorkspaceBoundaryHash;
    try {
      boundaryHash = this.boundaries.put(boundaryObjectFromCapture({
        ...(boundary.head ? { head: boundary.head } : {}),
        fingerprints: boundary.fingerprints,
      }));
    } catch (error) {
      throw new CheckpointError(
        "checkpoint_unavailable",
        (error as { code?: string }).code ?? "boundary_store_failed",
        `workspace boundary object could not be stored: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
    const contents = [...boundary.contents].sort();
    if (!boundary.index) throw new Error("Checkpoint requires a captured Git index");
    const indexHash = saveIndex(this.loopDir, boundary.index);
    const contentHash = checkpointContentHash({ boundaryHash, indexHash, contents });
    const checkpointId = deriveCheckpointId({
      loopId: this.loopId,
      round,
      role,
      contentHash,
    });
    const manifest: WorkspaceCheckpointManifest = {
      schemaVersion: CHECKPOINT_SCHEMA_VERSION,
      checkpointId, indexHash,
      loopId: this.loopId,
      round,
      role,
      createdAt: Date.now(),
      dirty: [...boundary.dirty].sort(),
      boundaryHash,
      contents,
      coverage: "tracked_and_non_ignored_untracked",
      contentHash,
    };
    this.writeManifest(manifest);
    return this.readManifest(checkpointId) ?? manifest;
  }
}

/** Build the transaction-snapshot reference for a manifest. */
export function buildCheckpointRef(
  manifest: WorkspaceCheckpointManifest,
  input: {
    transactionId: string;
    branchId: string;
    roundId?: string;
    createdAt?: number;
  },
): CheckpointRef {
  return {
    checkpointId: manifest.checkpointId,
    contentHash: manifest.contentHash,
    role: manifest.role,
    round: manifest.round,
    roundId: input.roundId ?? `loop:${manifest.loopId}:round:${manifest.round}`,
    transactionId: input.transactionId,
    branchId: input.branchId,
    redoRound: manifest.round,
    createdAt: input.createdAt ?? manifest.createdAt,
  };
}
