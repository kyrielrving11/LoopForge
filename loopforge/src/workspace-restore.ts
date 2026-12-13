import { gitIndexPath, gitBranch, indexEntries, sameIndex, readIndex, prepareIndex, installIndex, digest, cleanBytes, stageBlob } from "./git-index.js";
/** v3.9.8: deterministic workspace restore.
 *
 * This module is the ONLY place LoopForge mutates the working tree. It runs
 * only after a typed rollback directive has been committed, restores the
 * declared Git boundary (content + HEAD), and verifies the result exactly.
 * It never chooses a target and never interprets the Agent's reason.
 *
 * Preconditions are checked before the destructive part: manifest/content
 * hashes, path containment, index state, target HEAD reachability, and
 * directory/type conflicts. File-by-file restore is not atomic; every retry
 * re-plans from the directive + manifest and is idempotent.
 */

import { createHash } from "node:crypto";
import {
  chmodSync,
  closeSync,
  copyFileSync,
  createReadStream,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  rmdirSync,
  symlinkSync,
  unlinkSync,
} from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { CHECKPOINT_SCHEMA_VERSION } from "./protocol.js";
import type {
  MachineObservation,
  WorkspaceBoundaryObject,
  WorkspaceCheckpointManifest,
} from "./protocol.js";
import type { BoundaryCapture } from "./git-boundary.js";
import { captureBoundary, runGitCommandStatus } from "./git-boundary.js";
import type { GitCommandStatus } from "./git-boundary.js";
import { containInWorkspace } from "./workspace.js";
import type { FileWorkspaceCheckpointStore } from "./workspace-checkpoint.js";
import {
  checkpointContentHash,
  deriveCheckpointId,
} from "./workspace-checkpoint.js";
import {
  boundaryFingerprintMap,
  workspaceBoundaryHash,
} from "./workspace-boundary.js";
import type { BoundaryObjectStore } from "./workspace-boundary.js";
import { EvidenceCollector } from "./evidence-provider.js";

export class RestoreFailure extends Error {
  constructor(
    readonly reasonCode: string,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "RestoreFailure";
  }
}

export interface RestorePreflight {
  manifest: WorkspaceCheckpointManifest;
  /** The immutable boundary object the manifest references. */
  boundary: WorkspaceBoundaryObject;
  currentBoundary: BoundaryCapture;
  originalIndex: ReturnType<typeof indexEntries>;
  targetHead?: string;
  currentHead?: string;
  /** Target HEAD is an ancestor of current HEAD (moving backwards). */
  backward: boolean;
}

export interface RestoreResult {
  status: "verified";
  checkpointId: string;
  redoRound: number;
  head?: string;
  previousHead?: string;
  safetyRef?: string;
  filesWritten: number;
  filesDeleted: number;
  verifiedAt: number;
  /** The post-restore evidence, reused as the redo transaction's before
   *  baseline. */
  baseline: MachineObservation[];
  /** The boundary captured by the same pass, when a Git provider was active.
   *  Used to build the redo's own before checkpoint. */
  baselineBoundary?: BoundaryCapture;
  /** The command entrypoint baseline captured while the restore workspace
   *  mutex is still held. */
  entrypointTrust?: Record<string, string>;
}

interface RestoreContext {
  workspace: string;
  store: FileWorkspaceCheckpointStore;
  /** Runtime state directory, relative or absolute; restore never touches it. */
  stateDir?: string;
  exclude?: (path: string) => boolean;
  signal?: AbortSignal;
  timeoutMs?: number;
}

function sha256File(path: string): Promise<string> {
  return new Promise((resolveHash, reject) => {
    const hash = createHash("sha256");
    const stream = createReadStream(path, { highWaterMark: 64 * 1024 });
    stream.on("data", (chunk: string | Buffer) => hash.update(chunk));
    stream.on("error", reject);
    stream.on("end", () => resolveHash(hash.digest("hex")));
  });
}

function isRuntimePath(
  abs: string,
  workspace: string,
  stateDir: string | undefined,
  exclude: ((path: string) => boolean) | undefined,
): boolean {
  if (exclude?.(abs)) return true;
  if (!stateDir) return false;
  const stateAbs = resolve(workspace, stateDir);
  const rel = relative(stateAbs, abs);
  return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== "..");
}

function safeTargetPath(path: string, context: RestoreContext): string {
  if (!path || path.includes("\0")) {
    throw new RestoreFailure("unsafe_path", "path is empty or contains NUL");
  }
  // Git paths are workspace-relative and use forward slashes. Reject the
  // Windows separator and drive-relative/absolute forms instead of letting
  // path.resolve reinterpret them after the parent check.
  if (path.includes("\\") || isAbsolute(path) || /^[A-Za-z]:/.test(path)) {
    throw new RestoreFailure("unsafe_path", `path ${path} is not a workspace-relative Git path`);
  }
  if (path.split("/").some((part) => part === "..")) {
    throw new RestoreFailure("unsafe_path", `path ${path} contains a parent traversal`);
  }
  if (path === ".git" || path.startsWith(".git/") || path === ".git\\" ||
      path.startsWith(".git\\")) {
    throw new RestoreFailure("unsafe_path", `refusing to restore .git path ${path}`);
  }
  // Validate the lexical parent and its realpath ancestors, but return the
  // LEXICAL path: the final component may be a symlink that must be replaced,
  // not followed. A symlink whose link text points outside is a valid target
  // state; writing THROUGH a symlinked parent is what must be refused.
  const parent = path.includes("/")
    ? path.slice(0, path.lastIndexOf("/")) || "."
    : ".";
  try {
    containInWorkspace(context.workspace, parent);
  } catch (error) {
    throw new RestoreFailure(
      "unsafe_path",
      `path ${path} leaves the workspace: ${String(error)}`,
    );
  }
  const abs = resolve(context.workspace, path);
  if (isRuntimePath(abs, context.workspace, context.stateDir, context.exclude)) {
    throw new RestoreFailure("unsafe_path", `refusing to restore runtime path ${path}`);
  }
  return abs;
}

function fingerprintKind(fingerprint: string):
  | { kind: "file"; mode: number; hash: string }
  | { kind: "symlink"; hash: string }
  | { kind: "missing" }
  | { kind: "gitlink" }
  | { kind: "dir" }
  | { kind: "unsupported" } {
  if (fingerprint === "missing") return { kind: "missing" };
  if (fingerprint.startsWith("link:")) {
    return { kind: "symlink", hash: fingerprint.slice(5) };
  }
  if (fingerprint.startsWith("gitlink:")) return { kind: "gitlink" };
  if (fingerprint.startsWith("dir:")) return { kind: "dir" };
  const match = /^(\d+):([a-f0-9]{64})$/.exec(fingerprint);
  if (match) {
    return { kind: "file", mode: Number(match[1]), hash: match[2] };
  }
  return { kind: "unsupported" };
}

export function verifyBackupIndex(manifest: WorkspaceCheckpointManifest, store: FileWorkspaceCheckpointStore) {
  const index = readIndex(store.loopDir, manifest.indexHash);
  for (const entry of index.entries) {
    if (!entry.blob || digest(readFileSync(store.blobPath(entry.blob))) !== entry.blob)
      throw new RestoreFailure("backup_invalid", entry.path);
  }
  return index;
}

export async function verifyBlobs(
  manifest: WorkspaceCheckpointManifest,
  boundary: WorkspaceBoundaryObject,
  store: FileWorkspaceCheckpointStore,
): Promise<void> {
  const fingerprints = boundaryFingerprintMap(boundary);
  for (const path of manifest.contents) {
    const fingerprint = fingerprints[path];
    const parsed = fingerprintKind(fingerprint);
    if (parsed.kind !== "file" && parsed.kind !== "symlink") {
      throw new RestoreFailure(
        "manifest_invalid",
        `content path ${path} has unsupported fingerprint ${fingerprint}`,
      );
    }
    const blob = store.blobPath(parsed.hash);
    if (!existsSync(blob)) {
      throw new RestoreFailure("blob_missing", `content blob for ${path} is missing`);
    }
    const actual = await sha256File(blob);
    if (actual !== parsed.hash) {
      throw new RestoreFailure("blob_corrupt", `content blob for ${path} failed its hash check`);
    }
  }
}

function assertSafeAncestors(abs: string, context: RestoreContext): void {
  const rel = relative(context.workspace, abs);
  const parts = rel.split(sep);
  let current = context.workspace;
  for (let i = 0; i < parts.length - 1; i++) {
    current = resolve(current, parts[i]);
    try {
      const stat = lstatSync(current);
      if (stat.isSymbolicLink()) {
        throw new RestoreFailure(
          "unsafe_path",
          `refusing to write through symlink parent ${current}`,
        );
      }
      if (!stat.isDirectory()) {
        throw new RestoreFailure(
          "path_conflict",
          `parent ${current} is not a directory`,
        );
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        mkdirSync(current);
        continue;
      }
      throw error;
    }
  }
}

function removePath(abs: string, allowDir = false): boolean {
  let stat;
  try {
    stat = lstatSync(abs);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw new RestoreFailure("restore_io_error", `cannot stat ${abs}: ${String(error)}`);
  }
  if (stat.isDirectory()) {
    if (!allowDir) {
      throw new RestoreFailure(
        "path_conflict",
        `refusing to delete non-empty directory ${abs}`,
      );
    }
    try {
      if (readdirSync(abs).length > 0) {
        throw new RestoreFailure(
          "path_conflict",
          `directory ${abs} contains out-of-boundary content`,
        );
      }
      rmdirSync(abs);
      return true;
    } catch (error) {
      if (error instanceof RestoreFailure) throw error;
      throw new RestoreFailure("restore_io_error", `cannot remove ${abs}: ${String(error)}`);
    }
  }
  try {
    if (stat.isFile() || stat.isSymbolicLink()) {
      try {
        unlinkSync(abs);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EPERM" ||
            (error as NodeJS.ErrnoException).code === "EACCES") {
          chmodSync(abs, 0o666);
          unlinkSync(abs);
        } else {
          throw error;
        }
      }
      return true;
    }
    throw new RestoreFailure("restore_io_error", `unsupported file type at ${abs}`);
  } catch (error) {
    if (error instanceof RestoreFailure) throw error;
    throw new RestoreFailure("restore_io_error", `cannot remove ${abs}: ${String(error)}`);
  }
}

function planDeletions(
  target: WorkspaceBoundaryObject,
  current: BoundaryCapture,
  context: RestoreContext,
): string[] {
  const targetMap = boundaryFingerprintMap(target);
  const targetPaths = new Set(Object.keys(targetMap));
  const deletions = Object.keys(current.fingerprints)
    .filter((path) => !targetPaths.has(path))
    .sort((a, b) => b.length - a.length);
  // Preflight type conflicts before any mutation: a target file/missing path
  // that is currently a directory may only be removed when every entry in it
  // is also scheduled for deletion.
  const deletionSet = new Set(deletions);
  for (const path of Object.keys(targetMap)) {
    const kind = fingerprintKind(targetMap[path]);
    if (kind.kind === "dir" || kind.kind === "gitlink") continue;
    const abs = safeTargetPath(path, context);
    let stat;
    try {
      stat = lstatSync(abs);
    } catch {
      continue;
    }
    if (!stat.isDirectory() || stat.isSymbolicLink()) continue;
    for (const entry of readdirSync(abs)) {
      const childRel = `${path}/${entry}`;
      if (!deletionSet.has(childRel) && !targetPaths.has(childRel)) {
        throw new RestoreFailure(
          "path_conflict",
          `target ${path} is a directory containing ${childRel}, which is outside the restore boundary`,
        );
      }
    }
  }
  return deletions;
}

function shortHead(head: string | undefined): string | null {
  return head ? head.slice(0, 12) : null;
}

async function gitStatus(
  args: readonly string[],
  context: RestoreContext,
): Promise<GitCommandStatus> {
  return runGitCommandStatus(args, {
    cwd: context.workspace,
    ...(context.signal ? { signal: context.signal } : {}),
    ...(context.timeoutMs !== undefined ? { timeoutMs: context.timeoutMs } : {}),
  });
}

async function headRelation(
  targetHead: string,
  currentHead: string,
  context: RestoreContext,
): Promise<"equal" | "backward" | "forward" | "diverged"> {
  if (targetHead === currentHead) return "equal";
  const backward = await gitStatus(
    ["merge-base", "--is-ancestor", targetHead, currentHead],
    context,
  );
  if (backward.code === 0) return "backward";
  const forward = await gitStatus(
    ["merge-base", "--is-ancestor", currentHead, targetHead],
    context,
  );
  if (forward.code === 0) return "forward";
  return "diverged";
}

/** Read-only restore preflight. Throws RestoreFailure with a stable reason. */
export async function preflightRestore(input: {
  manifest: WorkspaceCheckpointManifest;
  /** The immutable boundary object. The caller resolves it from the store;
   *  a missing/tampered object must fail before this point. */
  boundary: WorkspaceBoundaryObject;
  workspace: string;
  store: FileWorkspaceCheckpointStore;
  stateDir?: string;
  exclude?: (path: string) => boolean;
  signal?: AbortSignal;
  timeoutMs?: number;
}): Promise<RestorePreflight> {
  if (input.manifest.schemaVersion !== CHECKPOINT_SCHEMA_VERSION ||
      input.manifest.coverage !== "tracked_and_non_ignored_untracked") {
    throw new RestoreFailure("manifest_invalid", "unsupported checkpoint manifest schema");
  }
  // The object is the boundary; the manifest is only a pointer to it.
  // Recompute the object identity and the manifest content identity. A
  // caller-supplied or tampered manifest must never be trusted merely because
  // its stored hash/id look well-formed.
  if (workspaceBoundaryHash(input.boundary) !== input.manifest.boundaryHash) {
    throw new RestoreFailure(
      "manifest_invalid",
      "checkpoint manifest does not reference the supplied boundary object",
    );
  }
  const recomputedHash = checkpointContentHash({
    indexHash: input.manifest.indexHash,
    boundaryHash: input.manifest.boundaryHash,
    contents: input.manifest.contents,
  });
  const recomputedId = deriveCheckpointId({
    loopId: input.manifest.loopId,
    round: input.manifest.round,
    role: input.manifest.role,
    contentHash: recomputedHash,
  });
  if (recomputedHash !== input.manifest.contentHash ||
      recomputedId !== input.manifest.checkpointId) {
    throw new RestoreFailure(
      "manifest_invalid",
      "checkpoint manifest id/content hash does not match its boundary",
    );
  }
  const targetFingerprints = boundaryFingerprintMap(input.boundary);
  const context: RestoreContext = {
    workspace: input.workspace,
    store: input.store,
    ...(input.stateDir ? { stateDir: input.stateDir } : {}),
    ...(input.exclude ? { exclude: input.exclude } : {}),
    ...(input.signal ? { signal: input.signal } : {}),
    ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
  };
  // Paths first: never hash content for a target that could escape.
  const resolved = new Map<string, string>();
  const caseInsensitive = process.platform === "win32";
  for (const path of Object.keys(targetFingerprints)) {
    const abs = safeTargetPath(path, context);
    const key = caseInsensitive ? abs.toLowerCase() : abs;
    if (resolved.has(key) && resolved.get(key) !== abs) {
      throw new RestoreFailure("path_conflict", `duplicate path after normalization: ${path}`);
    }
    resolved.set(key, abs);
    const kind = fingerprintKind(targetFingerprints[path]);
    if (kind.kind === "unsupported") {
      throw new RestoreFailure(
        "unsupported_boundary",
        `path ${path} has an unrestorable fingerprint`,
      );
    }
  }
  // `contents` is checkpoint-specific materialization; every entry must be a
  // dirty regular file/symlink inside this SAME boundary object. This is the
  // one place the membership fact is checked, in the same read that resolved
  // the object.
  for (const path of input.manifest.contents) {
    const fingerprint = targetFingerprints[path];
    if (!fingerprint) {
      throw new RestoreFailure(
        "manifest_invalid",
        `checkpoint content path ${path} is not in its boundary`,
      );
    }
    const kind = fingerprintKind(fingerprint);
    if (kind.kind !== "file" && kind.kind !== "symlink") {
      throw new RestoreFailure(
        "manifest_invalid",
        `checkpoint content path ${path} has unsupported fingerprint ${fingerprint}`,
      );
    }
  }
  if (input.boundary.head !== undefined &&
      !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(input.boundary.head)) {
    throw new RestoreFailure("target_head_invalid", "checkpoint HEAD is not a Git hash");
  }
  await verifyBlobs(input.manifest, input.boundary, input.store);

  const unmerged = await gitStatus(["ls-files", "-u", "-z"], context);
  if (unmerged.code !== 0) {
    throw new RestoreFailure("git_unavailable", "cannot read the Git index");
  }
  if (unmerged.stdout.length > 0) {
    throw new RestoreFailure("index_unmerged", "the Git index has unmerged entries");
  }
  const verbose = await gitStatus(["ls-files", "-v", "-z"], context);
  if (verbose.code !== 0) {
    throw new RestoreFailure("git_unavailable", "cannot read Git index flags");
  }
  for (const record of verbose.stdout.split("\0").filter(Boolean)) {
    const tag = record[0] ?? "";
    const path = record.slice(2);
    if (tag === "S" || (tag >= "a" && tag <= "z")) {
      throw new RestoreFailure(
        "index_unsupported",
        `path ${path} has skip-worktree/assume-unchanged state a checkpoint cannot represent`,
      );
    }
  }
  if (input.boundary.head) {
    const exists = await gitStatus(
      ["rev-parse", "--verify", `${input.boundary.head}^{commit}`],
      context,
    );
    if (exists.code !== 0) {
      throw new RestoreFailure(
        "target_head_missing",
        `checkpoint HEAD ${input.boundary.head} is not present in this repository`,
      );
    }
  }
  if (input.stateDir) {
    const rel = relative(input.workspace, resolve(input.workspace, input.stateDir));
    if (rel && !rel.startsWith("..") && !resolve(rel).startsWith("..")) {
      const tracked = await gitStatus(["ls-files", "-z", "--", rel], context);
      if (tracked.code === 0 && tracked.stdout.length > 0) {
        throw new RestoreFailure(
          "state_dir_tracked",
          "the runtime state directory is tracked by Git; refusing a destructive restore",
        );
      }
    }
  }

  const current = await captureBoundary({
    cwd: input.workspace,
    ...(input.signal ? { signal: input.signal } : {}),
    ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
    ...(input.exclude ? { exclude: input.exclude } : {}),
  });
  if (!current.ok) {
    throw new RestoreFailure(
      "git_unavailable",
      `cannot observe the current workspace: ${current.detail}`,
    );
  }
  if (current.boundary.materializationError) {
    // No materializer was requested; a leftover error means an index/model
    // problem that makes the current boundary unsafe to mutate.
    throw new RestoreFailure(
      "current_boundary_unsupported",
      current.boundary.materializationError.detail,
    );
  }
  const currentHead = current.boundary.head;
  if ((input.boundary.head === undefined) !== (currentHead === undefined)) {
    throw new RestoreFailure(
      "target_head_invalid",
      "cannot switch between unborn and committed HEAD",
    );
  }
  let backward = false;
  if (input.boundary.head && currentHead) {
    const relation = await headRelation(input.boundary.head, currentHead, context);
    if (relation === "diverged") {
      throw new RestoreFailure(
        "head_diverged",
        `checkpoint HEAD ${shortHead(input.boundary.head)} is not an ancestor/descendant of current HEAD ${shortHead(currentHead)}`,
      );
    }
    backward = relation === "backward";
  }
  const targetIndex = readIndex(input.store.loopDir, input.manifest.indexHash);
  if (existsSync(gitIndexPath(input.workspace) + ".lock"))
    throw new RestoreFailure("index_locked", "Git index is locked");
  if (gitBranch(input.workspace) !== targetIndex.branch)
    throw new RestoreFailure("branch_mismatch", "Git branch differs from checkpoint");
  const originalIndex = indexEntries(input.workspace);
  const byPath = new Map(targetIndex.entries.map(e => [e.path, e]));
  for (const e of targetIndex.entries) {
    safeTargetPath(e.path, context);
    if (e.blob) {
      const data = readFileSync(input.store.blobPath(e.blob));
      const oid = createHash(e.oid.length === 40 ? "sha1" : "sha256")
        .update("blob " + data.length + "\0").update(data).digest("hex");
      if (digest(data) !== e.blob || oid !== e.oid) throw new RestoreFailure("blob_corrupt", e.path);
    }
  }
  const materialized = new Set(input.manifest.contents);
  for (const path of Object.keys(targetFingerprints)) {
    if (!Object.hasOwn(current.boundary.fingerprints, path)) {
      const abs = safeTargetPath(path, context);
      try {
        const stat = lstatSync(abs);
        if (!stat.isDirectory()) throw new RestoreFailure("restore_workspace_drift", "Out-of-boundary file: " + path);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
  }
  const staging = input.store.createMaterializer();
  for (const [path, fp] of Object.entries(targetFingerprints)) {
    const kind = fingerprintKind(fp);
    if (kind.kind !== "file" && kind.kind !== "symlink") continue;
    if (materialized.has(path) || current.boundary.fingerprints[path] === fp) continue;
    const entry = byPath.get(path);
    if (!entry) throw new RestoreFailure("manifest_invalid", path);
    const bytes = cleanBytes(input.workspace, entry, kind.hash);
    if (digest(bytes) !== kind.hash) throw new RestoreFailure("clean_content_mismatch", path);
    stageBlob(staging, bytes);
    if (await sha256File(input.store.blobPath(kind.hash)) !== kind.hash) throw new RestoreFailure("blob_corrupt", path);
  }
  // Type-conflict planning is part of the preflight: no mutation yet.
  planDeletions(input.boundary, current.boundary, context);
  return {
    manifest: input.manifest,
    boundary: input.boundary,
    currentBoundary: current.boundary, originalIndex,
    ...(input.boundary.head ? { targetHead: input.boundary.head } : {}),
    ...(currentHead ? { currentHead } : {}),
    backward,
  };
}

function sameBoundary(
  boundary: WorkspaceBoundaryObject,
  actual: BoundaryCapture,
): { ok: true } | { ok: false; detail: string } {
  const expectedHead = boundary.head ?? null;
  const actualHead = actual.head ?? null;
  if (expectedHead !== actualHead) {
    return {
      ok: false,
      detail: `HEAD mismatch: expected ${expectedHead ?? "<none>"}, got ${actualHead ?? "<none>"}`,
    };
  }
  const expected = boundaryFingerprintMap(boundary);
  const expectedKeys = Object.keys(expected).sort();
  const actualKeys = Object.keys(actual.fingerprints).sort();
  if (expectedKeys.length !== actualKeys.length ||
      expectedKeys.some((key, index) => key !== actualKeys[index])) {
    const missing = expectedKeys.filter((key) => !(key in actual.fingerprints)).slice(0, 10);
    const extra = actualKeys.filter((key) => !(key in expected)).slice(0, 10);
    return {
      ok: false,
      detail: `boundary key mismatch; missing=[${missing.join(", ")}] extra=[${extra.join(", ")}]`,
    };
  }
  const mismatched = expectedKeys.filter(
    (key) => expected[key] !== actual.fingerprints[key],
  );
  if (mismatched.length > 0) {
    return {
      ok: false,
      detail: `fingerprint mismatch at ${mismatched.slice(0, 10).join(", ")}`,
    };
  }
  return { ok: true };
}

function writeTarget(
  path: string,
  fingerprint: string,
  abs: string,
  context: RestoreContext,
): "written" | "unchanged" {
  const parsed = fingerprintKind(fingerprint);
  if (parsed.kind === "unsupported") {
    throw new RestoreFailure("unsupported_boundary", `cannot restore ${path}`);
  }
  assertSafeAncestors(abs, context);
  if (parsed.kind === "missing") {
    removePath(abs, true);
    return "written";
  }
  if (parsed.kind === "gitlink" || parsed.kind === "dir") {
    try {
      const stat = lstatSync(abs);
      if (stat.isSymbolicLink() || stat.isFile()) removePath(abs);
      else if (!stat.isDirectory()) {
        throw new RestoreFailure("path_conflict", `${path} has an unsupported type`);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        if (error instanceof RestoreFailure) throw error;
        throw new RestoreFailure("restore_io_error", `cannot inspect ${path}: ${String(error)}`);
      }
    }
    mkdirSync(abs, { recursive: true });
    return "written";
  }
  // A regular file or symlink replaces any existing non-directory entry.
  try {
    const stat = lstatSync(abs);
    if (stat.isDirectory() && !stat.isSymbolicLink()) {
      // An empty directory may be replaced by a file/symlink; a non-empty one
      // was rejected by planDeletions.
      removePath(abs, true);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      if (error instanceof RestoreFailure) throw error;
    }
  }
  if (parsed.kind === "symlink") {
    removePath(abs);
    const text = readFileSync(context.store.blobPath(parsed.hash), "utf8");
    try {
      symlinkSync(text, abs);
    } catch (error) {
      throw new RestoreFailure(
        "symlink_failed",
        `cannot create symlink ${path}: ${String(error)}`,
      );
    }
    return "written";
  }
  // Regular file: copy the verified blob to a temp sibling, then rename.
  const temp = `${abs}.lf-restore-${process.pid}-${Date.now()}`;
  try {
    copyFileSync(context.store.blobPath(parsed.hash), temp);
    const fd = openSync(temp, "r+");
    try { fsyncSync(fd); } finally { closeSync(fd); }
    chmodSync(temp, parsed.mode & 0o7777);
    renameSync(temp, abs);
  } catch (error) {
    try { rmSync(temp, { force: true }); } catch { /* best effort */ }
    throw new RestoreFailure(
      "restore_io_error",
      `cannot write ${path}: ${String(error)}`,
    );
  }
  return "written";
}

/** Execute the restore. The caller must have committed the directive first. */
export async function executeRestore(input: {
  manifest: WorkspaceCheckpointManifest;
  boundary: WorkspaceBoundaryObject;
  workspace: string;
  store: FileWorkspaceCheckpointStore;
  directiveTransactionId: string;
  stateDir?: string;
  exclude?: (path: string) => boolean;
  signal?: AbortSignal;
  timeoutMs?: number;
  loopId?: string;
  boundaryStore?: BoundaryObjectStore;
  preflight?: RestorePreflight;
  backup?: import("./protocol.js").RecoveryBackupRef;
}): Promise<RestoreResult> {
  const context: RestoreContext = {
    workspace: input.workspace,
    store: input.store,
    ...(input.stateDir ? { stateDir: input.stateDir } : {}),
    ...(input.exclude ? { exclude: input.exclude } : {}),
    ...(input.signal ? { signal: input.signal } : {}),
    ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
  };
  const preflight = input.preflight ?? await preflightRestore({
    manifest: input.manifest,
    boundary: input.boundary,
    workspace: input.workspace,
    store: input.store,
    ...(input.stateDir ? { stateDir: input.stateDir } : {}),
    ...(input.exclude ? { exclude: input.exclude } : {}),
    ...(input.signal ? { signal: input.signal } : {}),
    ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
  });
  const { manifest, boundary, currentBoundary } = preflight;
  const targetFingerprints = boundaryFingerprintMap(boundary);
  const targetHead = boundary.head;
  const currentHead = currentBoundary.head;
  const index = readIndex(input.store.loopDir, manifest.indexHash);
  if (input.backup) {
    const backup = input.store.readManifest(input.backup.checkpointId);
    if (!backup || backup.contentHash !== input.backup.contentHash) throw new RestoreFailure("backup_invalid", "Missing or corrupt recovery backup");
    const source = input.store.readBoundary(backup.boundaryHash);
    await verifyBlobs(backup, source, input.store);
    const before = boundaryFingerprintMap(source);
    const startingIndex = verifyBackupIndex(backup, input.store);
    const drift = (path: string): never => { throw new RestoreFailure("restore_workspace_drift", "Unexpected change: " + path); };
    if (currentHead !== source.head && currentHead !== targetHead) drift("HEAD");
    if (!sameIndex(preflight.originalIndex, startingIndex.entries) && !sameIndex(preflight.originalIndex, index.entries)) drift("Git index");
    for (const path of new Set([...Object.keys(before), ...Object.keys(targetFingerprints), ...Object.keys(currentBoundary.fingerprints)])) {
      const actual = currentBoundary.fingerprints[path] ?? "missing";
      if (actual !== (before[path] ?? "missing") && actual !== (targetFingerprints[path] ?? "missing")) drift(path);
    }
  }
  const prepared = sameIndex(index.entries, preflight.originalIndex) ? undefined
    : prepareIndex(input.workspace, index, hash => readFileSync(input.store.blobPath(hash)));
  let safetyRef: string | undefined;
  if (preflight.backward && currentHead) {
    safetyRef = `refs/loopforge/restore-backup/${input.directiveTransactionId}`;
    const created = await gitStatus(
      ["update-ref", safetyRef, currentHead],
      context,
    );
    if (created.code !== 0) {
      throw new RestoreFailure(
        "safety_ref_failed",
        `cannot preserve the pre-restore HEAD: ${created.stderr || created.error || "git update-ref failed"}`,
      );
    }
  }
  const fresh = await captureBoundary({cwd: input.workspace, exclude: input.exclude, timeoutMs: input.timeoutMs});
  if (!fresh.ok || fresh.boundary.head !== currentHead ||
      JSON.stringify(Object.entries(fresh.boundary.fingerprints).sort()) !== JSON.stringify(Object.entries(currentBoundary.fingerprints).sort()))
    throw new RestoreFailure("restore_workspace_drift", "Workspace changed after preflight");
  if (gitBranch(input.workspace) !== index.branch || !sameIndex(indexEntries(input.workspace), preflight.originalIndex))
    throw new RestoreFailure("restore_workspace_drift", "Branch or index changed before restore");
  const deletions = planDeletions(boundary, currentBoundary, context);
  let filesDeleted = 0;
  for (const path of deletions) {
    const abs = safeTargetPath(path, context);
    // Only boundary file/symlink paths are deleted here; a directory path
    // (gitlink) is out-of-boundary content and fails rather than recursing.
    if (removePath(abs, fingerprintKind(
      currentBoundary.fingerprints[path],
    ).kind === "gitlink" || fingerprintKind(
      currentBoundary.fingerprints[path],
    ).kind === "dir")) {
      filesDeleted++;
    }
  }
  let filesWritten = 0;
  for (const path of Object.keys(targetFingerprints).sort()) {
    if (targetFingerprints[path] === currentBoundary.fingerprints[path]) continue;
    const abs = safeTargetPath(path, context);
    if (writeTarget(path, targetFingerprints[path], abs, context) === "written") {
      filesWritten++;
    }
  }

  if (targetHead && targetHead !== currentHead) {
    const moved = await gitStatus(["update-ref", index.branch ?? "HEAD", targetHead, currentHead ?? ""], context);
    if (moved.code !== 0) throw new RestoreFailure("restore_workspace_drift", "HEAD changed");
  }
  if (prepared) installIndex(input.workspace, prepared, preflight.originalIndex);
  if (gitBranch(input.workspace) !== index.branch || !sameIndex(indexEntries(input.workspace), index.entries))
    throw new RestoreFailure("restore_verification_failed", "Git branch or index mismatch");
  const verified = await captureBoundary({cwd: input.workspace, exclude: input.exclude, timeoutMs: input.timeoutMs});
  if (!verified.ok || !sameBoundary(boundary, verified.boundary).ok)
    throw new RestoreFailure("restore_verification_failed", "Restored worktree differs from target");
  // Verification is complete. Redo uses ordinary before ordering so a command
  // cannot change which workspace the restore was verified against.
  const verifiedAt = Date.now();
  let baselineBoundary: BoundaryCapture | undefined;
  const materializer = input.store.createMaterializer();
  const baseline = await EvidenceCollector.fromPolicy().collectAsync({
    phase: "before",
    verificationScope: { branchId: input.directiveTransactionId, round: manifest.round, attempt: 1 },
    cwd: input.workspace,
    ...(input.loopId !== undefined ? { loopId: input.loopId } : {}),
    ...(input.signal ? { signal: input.signal } : {}),
    ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
    materializer,
    boundarySink: (boundary) => { baselineBoundary = boundary; },
    ...(input.boundaryStore ? { boundaryStore: input.boundaryStore } : {}),
  });
  if (!baselineBoundary && !baseline.some(item => item.kind === "git")) {
    const direct = await captureBoundary({
      cwd: input.workspace,
      ...(input.signal ? { signal: input.signal } : {}),
      ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
      ...(input.exclude ? { exclude: input.exclude } : {}),
      materializer,
    });
    if (!direct.ok) {
      throw new RestoreFailure(
        "restore_unobservable",
        `post-restore Git boundary is unavailable: ${direct.detail}`,
      );
    }
    // Even with the Git evidence provider disabled, the internal boundary is
    // the same pass that verified HEAD/content; let the redo carry its own
    // before-image from it.
    baselineBoundary = direct.boundary;
  }
  return {
    status: "verified",
    checkpointId: manifest.checkpointId,
    redoRound: manifest.round,
    ...(boundary.head ? { head: boundary.head } : {}),
    ...(currentHead ? { previousHead: currentHead } : {}),
    ...(safetyRef ? { safetyRef } : {}),
    filesWritten,
    filesDeleted,
    verifiedAt,
    baseline,
    ...(baselineBoundary ? { baselineBoundary } : {}),
  };
}
