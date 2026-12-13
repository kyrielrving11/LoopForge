/** v3.9.8 — workspace checkpoints and deterministic restore.
 *
 * These tests use real temporary Git repositories: the checkpoint boundary is
 * only meaningful against Git's own index/worktree semantics. The checkpoint
 * store deliberately lives OUTSIDE the repository, mirroring the runtime
 * state-dir guarantee.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, join } from "node:path";
import { tmpdir } from "node:os";
import {
  CHECKPOINT_ID_RE,
  CheckpointError,
  FileWorkspaceCheckpointStore,
  buildCheckpointRef,
  checkpointContentHash,
  deriveCheckpointId,
  parseCheckpointManifest,
} from "../workspace-checkpoint.js";
import { CHECKPOINT_SCHEMA_VERSION } from "../protocol.js";
import { SessionManager } from "../mcp/session.js";
import { stageBlob } from "../git-index.js";
import { evaluationFor, MemoryLoopStore } from "./_helpers.js";
import type {
  WorkspaceBoundaryObject,
  WorkspaceCheckpointManifest,
} from "../protocol.js";
import { preflightRestore, executeRestore } from "../workspace-restore.js";
import {
  boundaryObjectFromCapture,
  workspaceBoundaryHash,
} from "../workspace-boundary.js";

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "lf-checkpoint",
  GIT_AUTHOR_EMAIL: "lf-checkpoint@example.invalid",
  GIT_COMMITTER_NAME: "lf-checkpoint",
  GIT_COMMITTER_EMAIL: "lf-checkpoint@example.invalid",
};

const LOOP_ID = "checkpoint-test";

function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

/** Windows can briefly hold a directory after a killed git child. */
function cleanup(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  } catch {
    // Platform temp cleanup is the backstop.
  }
}

function git(dir: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd: dir,
    encoding: "utf8",
    env: GIT_ENV,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function initRepo(dir: string, files: Record<string, string> = { "a.ts": "export const a = 1;\n" }): void {
  git(dir, "init", "-q", "-b", "main");
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(join(dir, path, ".."), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
  git(dir, "add", ".");
  git(dir, "commit", "-q", "-m", "baseline");
}

function storeFor(): FileWorkspaceCheckpointStore {
  return new FileWorkspaceCheckpointStore(tempDir("lf-checkpoint-store-"), LOOP_ID);
}

function boundaryOf(
  store: FileWorkspaceCheckpointStore,
  manifest: WorkspaceCheckpointManifest,
): Record<string, string> {
  const map: Record<string, string> = {};
  for (const [path, fingerprint] of store.readBoundary(manifest.boundaryHash).fingerprints) {
    map[path] = fingerprint;
  }
  return map;
}

function fingerprintOf(
  store: FileWorkspaceCheckpointStore,
  manifest: WorkspaceCheckpointManifest,
  path: string,
): string {
  const value = boundaryOf(store, manifest)[path];
  assert.equal(typeof value, "string", `manifest must cover ${path}`);
  return value;
}

function restoreBoundary(
  store: FileWorkspaceCheckpointStore,
  manifest: WorkspaceCheckpointManifest,
): WorkspaceBoundaryObject {
  return store.readBoundary(manifest.boundaryHash);
}

describe("workspace checkpoint capture", () => {
  it("isolates overlapping materializers and charges each new blob only once", () => {
    const store = storeFor();
    try {
      const first = store.createMaterializer(4);
      const second = store.createMaterializer(4);
      const hash = stageBlob(first, Buffer.from("data"));
      assert.equal(stageBlob(second, Buffer.from("data")), hash);
      stageBlob(second, Buffer.from("more"));
      assert.throws(() => stageBlob(first, Buffer.from("x")), /exceeds 4 bytes/);
      assert.throws(() => stageBlob(second, Buffer.from("y")), /exceeds 4 bytes/);
    } finally {
      cleanup(store.loopDir);
    }
  });

  it("gives each automatic before checkpoint a fresh byte budget, including after an overrun", async () => {
    const cwd = process.cwd();
    const repo = tempDir("lf-checkpoint-budget-");
    class SmallStore extends FileWorkspaceCheckpointStore {
      override createMaterializer() { return super.createMaterializer(4); }
    }
    const checkpoints = new SmallStore(tempDir("lf-budget-store-"), LOOP_ID);
    const manager = new SessionManager(new MemoryLoopStore(), undefined, () => checkpoints);
    try {
      initRepo(repo, { "a.txt": "base", ".gitignore": ".loopforge/\n" });
      process.chdir(repo);
      const file = join(repo, "a.txt");
      writeFileSync(file, "1111");
      const { sessionId } = await manager.create({
        task: "Check the new content", loopId: LOOP_ID, maxRounds: 5,
      });
      const next = async (text: string) => {
        writeFileSync(file, text);
        const result = await manager.advance(manager.getSubmissionHandle(sessionId), "",
          evaluationFor({ outcome: "partial" }));
        assert.ok(result.prompt, result.stopDetail);
        return manager.get(sessionId)!.roundSnapshot!;
      };
      assert.ok(manager.get(sessionId)!.roundSnapshot!.beforeCheckpoint);
      assert.ok((await next("2222")).beforeCheckpoint);
      const over = await next("33333");
      assert.equal(over.beforeCheckpoint, undefined);
      assert.match(over.beforeCheckpointError!.detail, /exceeds 4 bytes/);
      assert.ok((await next("4444")).beforeCheckpoint);
    } finally {
      manager.close();
      process.chdir(cwd);
      cleanup(repo);
      cleanup(checkpoints.loopDir);
    }
  });

  it("materializes only content HEAD cannot reproduce", async () => {
    const dir = tempDir("lf-checkpoint-repo-");
    const store = storeFor();
    try {
      initRepo(dir, {
        "a.ts": "export const a = 1;\n",
        "clean.ts": "export const clean = true;\n",
        "deleted.ts": "export const gone = true;\n",
      });
      writeFileSync(join(dir, "a.ts"), "export const a = 2;\n");
      writeFileSync(join(dir, "untracked.ts"), "export const u = 1;\n");
      writeFileSync(join(dir, ".gitignore"), "ignored.txt\n");
      writeFileSync(join(dir, "ignored.txt"), "not part of the boundary\n");
      unlinkSync(join(dir, "deleted.ts"));
      mkdirSync(join(dir, "状态"), { recursive: true });
      writeFileSync(join(dir, "状态", "文件.ts"), "export const unicode = 1;\n");

      const manifest = await store.capture({ round: 1, role: "before", cwd: dir });

      assert.match(manifest.checkpointId, CHECKPOINT_ID_RE);
      assert.equal(manifest.coverage, "tracked_and_non_ignored_untracked");
      assert.equal(manifest.dirty.includes("a.ts"), true);
      assert.equal(manifest.dirty.includes("untracked.ts"), true);
      assert.equal(manifest.dirty.includes("deleted.ts"), true);

      assert.equal(fingerprintOf(store, manifest, "deleted.ts"), "missing");
      assert.equal(manifest.contents.includes("a.ts"), true, "dirty tracked content is stored");
      assert.equal(manifest.contents.includes("untracked.ts"), true, "untracked content is stored");
      assert.equal(manifest.contents.includes("状态/文件.ts"), true, "non-ASCII path content is stored");
      assert.equal(manifest.contents.includes("clean.ts"), false, "clean tracked content stays in HEAD");
      assert.equal("ignored.txt" in boundaryOf(store, manifest), false, "ignored files are outside coverage");
      assert.equal(existsSync(store.blobPath(
        fingerprintOf(store, manifest, "a.ts").split(":")[1]!,
      )), true);

      assert.deepEqual(store.readManifest(manifest.checkpointId), manifest);
      assert.equal(restoreBoundary(store, manifest).head, git(dir, "rev-parse", "HEAD").trim());
    } finally {
      cleanup(dir);
      cleanup(store.loopDir);
    }
  });

  it("records symlink text and executable mode fingerprints", async () => {
    const dir = tempDir("lf-checkpoint-repo-");
    const store = storeFor();
    try {
      initRepo(dir);
      let symlinkCreated = false;
      try {
        symlinkSync("a.ts", join(dir, "link.ts"));
        symlinkCreated = true;
      } catch {
        // Windows without Developer Mode cannot create symlinks; the
        // fingerprint contract is still covered by the executable arm.
      }
      if (process.platform !== "win32") chmodSync(join(dir, "a.ts"), 0o755);

      const manifest = await store.capture({ round: 1, role: "mid", cwd: dir });

      if (symlinkCreated) {
        assert.match(fingerprintOf(store, manifest, "link.ts"), /^link:[a-f0-9]{64}$/);
        assert.equal(manifest.contents.includes("link.ts"), true);
      }
      if (process.platform !== "win32") {
        assert.match(fingerprintOf(store, manifest, "a.ts"), /^\d+:[a-f0-9]{64}$/);
      }
    } finally {
      cleanup(dir);
      cleanup(store.loopDir);
    }
  });

  it("is content-addressed and idempotent", async () => {
    const dir = tempDir("lf-checkpoint-repo-");
    const store = storeFor();
    try {
      initRepo(dir);
      writeFileSync(join(dir, "a.ts"), "export const a = 2;\n");
      const first = await store.capture({ round: 2, role: "before", cwd: dir });
      const second = await store.capture({ round: 2, role: "before", cwd: dir });
      assert.equal(second.checkpointId, first.checkpointId);
      assert.equal(second.contentHash, first.contentHash);

      writeFileSync(join(dir, "a.ts"), "export const a = 3;\n");
      const third = await store.capture({ round: 2, role: "before", cwd: dir });
      assert.notEqual(third.checkpointId, first.checkpointId);
      assert.notEqual(third.contentHash, first.contentHash);

      const ref = buildCheckpointRef(third, {
        transactionId: "tx-checkpoint-test",
        branchId: "loop:checkpoint-test:branch:root",
        roundId: "loop:checkpoint-test:round:2",
      });
      assert.equal(ref.round, 2);
      assert.equal(ref.redoRound, 2);
      assert.equal(ref.contentHash, third.contentHash);
    } finally {
      cleanup(dir);
      cleanup(store.loopDir);
    }
  });

  it("rejects a tampered manifest or content hash", async () => {
    const dir = tempDir("lf-checkpoint-repo-");
    const store = storeFor();
    try {
      initRepo(dir);
      writeFileSync(join(dir, "a.ts"), "export const a = 2;\n");
      const manifest = await store.capture({ round: 1, role: "before", cwd: dir });

      const tampered = { ...manifest, contentHash: "0".repeat(64) };
      assert.equal(parseCheckpointManifest(tampered), null);

      const parsed = parseCheckpointManifest(manifest);
      assert.equal(parsed?.checkpointId, manifest.checkpointId);
    } finally {
      cleanup(dir);
      cleanup(store.loopDir);
    }
  });

  it("fails closed when the index carries assume-unchanged state", async () => {
    const dir = tempDir("lf-checkpoint-repo-");
    const store = storeFor();
    try {
      initRepo(dir);
      git(dir, "update-index", "--assume-unchanged", "a.ts");
      await assert.rejects(
        () => store.capture({ round: 1, role: "before", cwd: dir }),
        (error: unknown) =>
          error instanceof CheckpointError &&
          error.reasonCode === "unsupported_index",
      );
    } finally {
      cleanup(dir);
      cleanup(store.loopDir);
    }
  });
});

describe("workspace restore", () => {
  it("restores dirty/untracked/deleted content and moves HEAD backwards", async () => {
    const dir = tempDir("lf-restore-repo-");
    const store = storeFor();
    try {
      initRepo(dir, {
        "a.ts": "export const a = 1;\n",
        "deleted.ts": "export const gone = true;\n",
      });
      const originalHead = git(dir, "rev-parse", "HEAD").trim();
      writeFileSync(join(dir, "a.ts"), "export const a = 2;\n");
      writeFileSync(join(dir, "untracked.ts"), "export const u = 1;\n");
      unlinkSync(join(dir, "deleted.ts"));
      const manifest = await store.capture({ round: 1, role: "before", cwd: dir });

      // A later commit abandons the checkpoint's state.
      git(dir, "add", "-A");
      git(dir, "commit", "-q", "-m", "later work");
      writeFileSync(join(dir, "a.ts"), "export const a = 3;\n");
      writeFileSync(join(dir, "extra.ts"), "export const extra = true;\n");
      unlinkSync(join(dir, "untracked.ts"));
      const abandonedHead = git(dir, "rev-parse", "HEAD").trim();

      const result = await executeRestore({
        manifest,
        boundary: restoreBoundary(store, manifest),
        workspace: dir,
        store,
        directiveTransactionId: "tx-restore-test",
      });

      assert.equal(result.status, "verified");
      assert.equal(result.head, originalHead);
      assert.equal(result.previousHead, abandonedHead);
      assert.ok(result.safetyRef);
      assert.equal(git(dir, "rev-parse", "HEAD").trim(), originalHead);
      assert.equal(
        git(dir, "rev-parse", result.safetyRef!).trim(),
        abandonedHead,
        "moving backwards preserves the abandoned HEAD",
      );
      assert.equal(readFileSync(join(dir, "a.ts"), "utf8"), "export const a = 2;\n");
      assert.equal(readFileSync(join(dir, "untracked.ts"), "utf8"), "export const u = 1;\n");
      assert.equal(existsSync(join(dir, "deleted.ts")), false);
      assert.equal(existsSync(join(dir, "extra.ts")), false);
      assert.equal(result.baseline.some((observation) => observation.kind === "git"), true);
      assert.ok(result.baselineBoundary);
      assert.deepEqual(
        result.baselineBoundary!.fingerprints,
        boundaryOf(store, manifest),
        "post-restore boundary equals the checkpoint boundary exactly",
      );
    } finally {
      cleanup(dir);
      cleanup(store.loopDir);
    }
  });

  it("restores a mid-round savepoint without moving HEAD", async () => {
    const dir = tempDir("lf-restore-repo-");
    const store = storeFor();
    try {
      initRepo(dir);
      writeFileSync(join(dir, "a.ts"), "export const a = " + "2".repeat(400) + ";\n");
      const manifest = await store.capture({ round: 1, role: "mid", cwd: dir });
      const head = git(dir, "rev-parse", "HEAD").trim();

      writeFileSync(join(dir, "a.ts"), "destroyed\n");
      writeFileSync(join(dir, "new.ts"), "new\n");
      const result = await executeRestore({
        manifest,
        boundary: restoreBoundary(store, manifest),
        workspace: dir,
        store,
        directiveTransactionId: "tx-mid-test",
      });

      assert.equal(result.head, head);
      assert.equal(git(dir, "rev-parse", "HEAD").trim(), head);
      assert.equal(
        readFileSync(join(dir, "a.ts"), "utf8"),
        "export const a = " + "2".repeat(400) + ";\n",
      );
      assert.equal(existsSync(join(dir, "new.ts")), false);
    } finally {
      cleanup(dir);
      cleanup(store.loopDir);
    }
  });

  it("fails closed on a corrupt blob before mutating the workspace", async () => {
    const dir = tempDir("lf-restore-repo-");
    const store = storeFor();
    try {
      initRepo(dir);
      writeFileSync(join(dir, "a.ts"), "export const a = 2;\n");
      const manifest = await store.capture({ round: 1, role: "before", cwd: dir });
      const blob = store.blobPath(fingerprintOf(store, manifest, "a.ts").split(":")[1]!);
      writeFileSync(blob, "tampered\n");
      writeFileSync(join(dir, "a.ts"), "work in progress\n");

      await assert.rejects(
        () => preflightRestore({
          manifest,
          boundary: restoreBoundary(store, manifest),
          workspace: dir,
          store,
        }),
        (error: unknown) => (error as { reasonCode?: string }).reasonCode === "blob_corrupt",
      );
      assert.equal(readFileSync(join(dir, "a.ts"), "utf8"), "work in progress\n");
    } finally {
      cleanup(dir);
      cleanup(store.loopDir);
    }
  });

  it("rejects a path that escapes the workspace before any mutation", async () => {
    const dir = tempDir("lf-restore-repo-");
    const store = storeFor();
    try {
      initRepo(dir);
      const boundary = boundaryObjectFromCapture({
        fingerprints: { "../outside.ts": "missing" },
      });
      const boundaryHash = workspaceBoundaryHash(boundary);
      const contentHash = checkpointContentHash({ boundaryHash, indexHash: "a".repeat(64), contents: [] });
      const manifest: WorkspaceCheckpointManifest = {
        schemaVersion: CHECKPOINT_SCHEMA_VERSION, indexHash: "a".repeat(64),
        checkpointId: deriveCheckpointId({ loopId: LOOP_ID, round: 1, role: "before", contentHash }),
        loopId: LOOP_ID,
        round: 1,
        role: "before",
        createdAt: 1,
        dirty: [],
        boundaryHash,
        contents: [],
        coverage: "tracked_and_non_ignored_untracked",
        contentHash,
      };
      await assert.rejects(
        () => preflightRestore({ manifest, boundary, workspace: dir, store }),
        (error: unknown) => (error as { reasonCode?: string }).reasonCode === "unsafe_path",
      );
      assert.equal(existsSync(join(dir, "..", "outside.ts")), false);
    } finally {
      cleanup(dir);
      cleanup(store.loopDir);
    }
  });

  it("fails closed on a short target HEAD", async () => {
    const dir = tempDir("lf-restore-repo-");
    const store = storeFor();
    try {
      initRepo(dir);
      const boundary = boundaryObjectFromCapture({
        head: "abc1234",
        fingerprints: {},
      });
      const boundaryHash = workspaceBoundaryHash(boundary);
      const contentHash = checkpointContentHash({ boundaryHash, indexHash: "a".repeat(64), contents: [] });
      const manifest: WorkspaceCheckpointManifest = {
        schemaVersion: CHECKPOINT_SCHEMA_VERSION, indexHash: "a".repeat(64),
        checkpointId: deriveCheckpointId({
          loopId: LOOP_ID,
          round: 1,
          role: "before",
          contentHash,
        }),
        loopId: LOOP_ID,
        round: 1,
        role: "before",
        createdAt: 1,
        dirty: [],
        boundaryHash,
        contents: [],
        coverage: "tracked_and_non_ignored_untracked",
        contentHash,
      };
      await assert.rejects(
        () => preflightRestore({ manifest, boundary, workspace: dir, store }),
        (error: unknown) => (error as { reasonCode?: string }).reasonCode === "target_head_invalid",
      );
    } finally {
      cleanup(dir);
      cleanup(store.loopDir);
    }
  });

  it("fails closed on a divergent target HEAD", async () => {
    const dir = tempDir("lf-restore-repo-");
    const store = storeFor();
    try {
      initRepo(dir);
      git(dir, "checkout", "-q", "-b", "other");
      writeFileSync(join(dir, "a.ts"), "other\n");
      git(dir, "add", "-A");
      git(dir, "commit", "-q", "-m", "other");
      const manifest = await store.capture({ round: 1, role: "before", cwd: dir });
      git(dir, "checkout", "-q", "main");
      writeFileSync(join(dir, "b.ts"), "main\n");
      git(dir, "add", "-A");
      git(dir, "commit", "-q", "-m", "main");

      await assert.rejects(
        () => preflightRestore({
          manifest,
          boundary: restoreBoundary(store, manifest),
          workspace: dir,
          store,
        }),
        (error: unknown) => (error as { reasonCode?: string }).reasonCode === "head_diverged",
      );
    } finally {
      cleanup(dir);
      cleanup(store.loopDir);
    }
  });
});

describe("workspace restore symlinks", () => {
  it("recreates symlink text when the platform allows it", async () => {
    const dir = tempDir("lf-restore-repo-");
    const store = storeFor();
    try {
      initRepo(dir);
      try {
        symlinkSync("a.ts", join(dir, "link.ts"));
      } catch {
        return; // Windows without symlink privilege.
      }
      const manifest = await store.capture({ round: 1, role: "before", cwd: dir });
      unlinkSync(join(dir, "link.ts"));
      writeFileSync(join(dir, "link.ts"), "not a link\n");

      const result = await executeRestore({
        manifest,
        boundary: restoreBoundary(store, manifest),
        workspace: dir,
        store,
        directiveTransactionId: "tx-symlink-test",
      });
      assert.equal(result.status, "verified");
      const stat = lstatSync(join(dir, "link.ts"));
      assert.equal(stat.isSymbolicLink(), true);
      assert.equal(readFileSync(join(dir, "link.ts"), "utf8"), "export const a = 1;\n");
    } finally {
      cleanup(dir);
      cleanup(store.loopDir);
    }
  });

  it("restores a symlink whose link text leaves the workspace", async () => {
    // A symlink is a boundary VALUE, not a path to write through. Restoring
    // `link -> ../outside` is legal; writing THROUGH a symlinked parent is not.
    const dir = tempDir("lf-restore-repo-");
    const store = storeFor();
    const outsideName = `${basename(dir)}-outside.txt`;
    const outsidePath = join(dir, "..", outsideName);
    try {
      initRepo(dir);
      writeFileSync(outsidePath, "outside\n");
      try {
        symlinkSync(`../${outsideName}`, join(dir, "outside-link.ts"));
      } catch {
        return; // Windows without symlink privilege.
      }
      const manifest = await store.capture({ round: 1, role: "before", cwd: dir });
      unlinkSync(join(dir, "outside-link.ts"));

      const result = await executeRestore({
        manifest,
        boundary: restoreBoundary(store, manifest),
        workspace: dir,
        store,
        directiveTransactionId: "tx-outside-symlink-test",
      });
      assert.equal(result.status, "verified");
      assert.equal(lstatSync(join(dir, "outside-link.ts")).isSymbolicLink(), true);
      assert.equal(readFileSync(join(dir, "outside-link.ts"), "utf8"), "outside\n");
    } finally {
      cleanup(dir);
      cleanup(store.loopDir);
      try { rmSync(outsidePath, { force: true }); } catch { /* best effort */ }
    }
  });
});

it("restores staged and worktree bytes independently and fences branch switches", async () => {
  const dir = tempDir("lf-index-");
  const store = storeFor();
  try {
    initRepo(dir);
    writeFileSync(join(dir,"a.ts"), "staged");
    git(dir,"add","a.ts");
    writeFileSync(join(dir,"a.ts"), "working");
    const manifest = await store.capture({round: 1, role: "before", cwd: dir});
    const boundary = restoreBoundary(store, manifest);
    git(dir,"add","a.ts");
    const second = await store.capture({round: 1, role: "before", cwd: dir});
    assert.notEqual(second.checkpointId, manifest.checkpointId);
    git(dir,"checkout","-qb","other");
    await assert.rejects(preflightRestore({workspace: dir, store, manifest, boundary}), {reasonCode: "branch_mismatch"});
    git(dir,"checkout","-q","main");
    writeFileSync(join(dir,"a.ts"), "later");
    await executeRestore({workspace: dir, store, manifest, boundary, directiveTransactionId:"test-index"});
    assert.equal(git(dir,"show",":a.ts"), "staged");
    assert.equal(readFileSync(join(dir,"a.ts"),"utf8"), "working");
  } finally { cleanup(dir); cleanup(store.loopDir); }
});

it("a pending restore cannot overwrite a third workspace state", async () => {
  const dir = tempDir("lf-drift-");
  const store = storeFor();
  try {
    initRepo(dir);
    const manifest = await store.capture({round:1, role:"before", cwd:dir});
    writeFileSync(join(dir,"a.ts"), "original");
    const backup = await store.capture({round:1, role:"mid", cwd:dir, fullBackup:true});
    writeFileSync(join(dir,"a.ts"), "external");
    await assert.rejects(executeRestore({workspace:dir, store, manifest, backup,
      boundary: restoreBoundary(store, manifest), directiveTransactionId:"test-drift"}),
      {reasonCode:"restore_workspace_drift"});
    assert.equal(readFileSync(join(dir,"a.ts"),"utf8"), "external");
  } finally { cleanup(dir); cleanup(store.loopDir); }
});

it("preserves staged deletion, rename, binary addition and independent worktree edits", async () => {
  const dir = tempDir("lf-index-composite-");
  const store = storeFor();
  try {
    initRepo(dir, {"retired.ts":"obsolete", "old.ts":"renamed"});
    git(dir, "mv", "old.ts", "new.ts");
    unlinkSync(join(dir, "retired.ts"));
    const binary = Buffer.from([0, 255, 1, 13, 10]);
    writeFileSync(join(dir, "asset.bin"), binary);
    git(dir, "add", "-A");
    writeFileSync(join(dir, "asset.bin"), "unstaged");
    const staged = git(dir, "ls-files", "--stage");
    const manifest = await store.capture({round: 1, role: "before", cwd: dir});
    git(dir, "read-tree", "HEAD");
    writeFileSync(join(dir, "retired.ts"), "back");
    writeFileSync(join(dir, "old.ts"), "back");
    writeFileSync(join(dir, "asset.bin"), "other");
    await executeRestore({workspace:dir, store, manifest, boundary: restoreBoundary(store, manifest),
      directiveTransactionId:"composite"});
    assert.equal(git(dir, "ls-files", "--stage"), staged);
    assert.equal(existsSync(join(dir, "retired.ts")), false);
    assert.equal(existsSync(join(dir, "old.ts")), false);
    assert.deepEqual(execFileSync("git", ["show", ":asset.bin"], {cwd:dir}), binary);
    assert.equal(readFileSync(join(dir, "asset.bin"), "utf8"), "unstaged");
  } finally { cleanup(dir); cleanup(store.loopDir); }
});

it("respects a linked worktree's own Git index lock before restore", async () => {
  const repo = tempDir("lf-main-");
  const workspace = tempDir("lf-linked-");
  const store = storeFor();
  try {
    initRepo(repo);
    git(repo, "worktree", "add", "-q", "--detach", workspace, "HEAD");
    const manifest = await store.capture({ round: 1, role: "before", cwd: workspace });
    const boundary = restoreBoundary(store, manifest);
    const lock = git(workspace, "rev-parse", "--git-path", "index").trim() + ".lock";
    writeFileSync(lock, "other writer", { flag: "wx" });
    await assert.rejects(preflightRestore({ workspace, store, manifest, boundary }), { reasonCode: "index_locked" });
    assert.equal(readFileSync(lock, "utf8"), "other writer");
  } finally {
    cleanup(workspace);
    cleanup(repo);
    cleanup(store.loopDir);
  }
});
