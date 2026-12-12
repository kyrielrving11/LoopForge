/** v4.1.0: control during a destructive workspace restore.
 *
 * File-by-file restore is not atomic. A stop requested inside that region is
 * deferred until the bounded restore settles:
 * - success → the stop is applied (the workspace is consistent);
 * - failure → the loop stays stalled and resumable, with no terminal event.
 */

import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "../mcp/session.js";
import { FileLoopStore } from "../loop-store.js";
import {
  FileWorkspaceCheckpointStore,
} from "../workspace-checkpoint.js";
import { VaultSessionStateStore } from "../storage.js";
import {
  DEFAULT_POLICY,
  resetPolicy,
  setPolicyForTest,
} from "../policy.js";

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "lf-control",
  GIT_AUTHOR_EMAIL: "lf-control@example.invalid",
  GIT_COMMITTER_NAME: "lf-control",
  GIT_COMMITTER_EMAIL: "lf-control@example.invalid",
};

function runGit(dir: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd: dir,
    encoding: "utf8",
    env: GIT_ENV,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function initRepo(dir: string): void {
  runGit(dir, "init", "-q");
  writeFileSync(join(dir, ".gitignore"), ".loopforge/\n");
  writeFileSync(join(dir, "a.ts"), "export const a = 1;\n");
  runGit(dir, "add", ".");
  runGit(dir, "commit", "-q", "-m", "baseline");
}

/** A checkpoint store whose blob reads can be made to fail AFTER preflight. */
class SabotagableCheckpointStore extends FileWorkspaceCheckpointStore {
  sabotage = false;

  override blobPath(hash: string): string {
    const path = super.blobPath(hash);
    return this.sabotage ? `${path}.missing` : path;
  }
}

interface CriticalObserver {
  activeOperations: Map<string, Set<{ critical: boolean }>>;
}

async function waitForCritical(
  mgr: SessionManager,
  loopId: string,
  // Full backup and verification precede the critical section, even on slow disks.
  timeoutMs = 30_000,
): Promise<boolean> {
  const observer = mgr as unknown as CriticalObserver;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const operations = observer.activeOperations.get(loopId);
    if (operations && [...operations].some((operation) => operation.critical)) {
      return true;
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, 2));
  }
  return false;
}

describe("v4.1.0 — stop during a destructive restore", () => {
  let workspace = "";
  let storeRoot = "";
  let originalCwd = "";

  beforeEach(() => {
    resetPolicy();
    originalCwd = process.cwd();
    workspace = mkdtempSync(join(tmpdir(), "loopforge-restore-control-"));
    storeRoot = mkdtempSync(join(tmpdir(), "loopforge-restore-store-"));
    initRepo(workspace);
    process.chdir(workspace);
    setPolicyForTest({
      ...DEFAULT_POLICY,
      evidence: {
        ...DEFAULT_POLICY.evidence,
        providers: ["git"],
        commands: [],
      },
    });
  });

  afterEach(() => {
    process.chdir(originalCwd);
    for (const path of [workspace, storeRoot]) {
      try {
        rmSync(path, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
      } catch {
        // The platform temp directory owns cleanup.
      }
    }
    resetPolicy();
  });

  async function setupRecoverableLoop(): Promise<{
    mgr: SessionManager;
    sessionId: string;
    loopId: string;
    checkpointId: string;
    store: SabotagableCheckpointStore;
    handle: unknown;
  }> {
    const loopId = "restore-control";
    const fileStore = new FileLoopStore(join(storeRoot, "store"));
    const stores = new Map<string, SabotagableCheckpointStore>();
    const checkpointStoreFor = (id: string): SabotagableCheckpointStore => {
      let store = stores.get(id);
      if (!store) {
        store = new SabotagableCheckpointStore(fileStore.loopDir(id), id);
        stores.set(id, store);
      }
      return store;
    };
    const mgr = new SessionManager(
      fileStore,
      new VaultSessionStateStore(fileStore),
      checkpointStoreFor,
    );
    const started = await mgr.create({ task: "restore control", loopId });
    const sessionId = started.sessionId;
    let handle = mgr.getSubmissionHandle(sessionId)!;

    // A substantial dirty/untracked boundary makes the destructive region
    // observable (the restore writes each stored blob).
    writeFileSync(join(workspace, "a.ts"), "export const a = 2;\n");
    for (let index = 0; index < 250; index++) {
      writeFileSync(
        join(workspace, `work-${String(index).padStart(3, "0")}.txt`),
        `checkpoint content ${index}\n`.repeat(64),
      );
    }
    const checkpoint = await mgr.checkpoint(handle) as Record<string, unknown>;
    assert.equal(checkpoint.error, undefined, String(checkpoint.errorMessage ?? ""));
    const checkpointId = String(checkpoint.checkpointId);

    // Drift away from the savepoint; the restore must bring this back.
    writeFileSync(join(workspace, "a.ts"), "export const a = 3;\n");
    writeFileSync(join(workspace, "work-000.txt"), "drifted away\n");
    handle = mgr.getSubmissionHandle(sessionId)!;
    return { mgr, sessionId, loopId, checkpointId, store: checkpointStoreFor(loopId), handle };
  }

  it("applies a stop after the restore succeeds", async () => {
    const loop = await setupRecoverableLoop();
    try {
      const recovering = loop.mgr.recover(loop.handle, {
        target_checkpoint_id: loop.checkpointId,
        reason: "control test",
        memory_patch: {},
      });
      assert.ok(await waitForCritical(loop.mgr, loop.loopId),
        "the restore reached its destructive region");
      assert.equal(loop.mgr.delete(loop.sessionId), true);
      assert.ok(loop.mgr.get(loop.sessionId),
        "the stop is deferred; the session is not removed mid-restore");

      const result = await recovering;
      assert.equal(result.sessionStatus, "stopped");
      assert.equal(result.prompt, null);
      assert.equal(loop.mgr.get(loop.sessionId), undefined,
        "the stop is applied once the restore settles");
      assert.equal(readFileSync(join(workspace, "a.ts"), "utf8"),
        "export const a = 2;\n",
        "the workspace is the verified restored boundary");
      assert.equal(readFileSync(join(workspace, "work-000.txt"), "utf8"),
        "checkpoint content 0\n".repeat(64));
      assert.equal(loop.mgr.getStoppedLoopSummary(loop.loopId)?.stopReason,
        "cancelled",
        "the deferred stop is one committed terminal decision");
    } finally {
      loop.mgr.close();
    }
  });

  it("keeps the loop stalled and resumable when the restore fails", async () => {
    const loop = await setupRecoverableLoop();
    try {
      const recovering = loop.mgr.recover(loop.handle, {
        target_checkpoint_id: loop.checkpointId,
        reason: "control failure test",
        memory_patch: { upsert: [{ id: "lesson", text: "restore needs a healthy store" }] },
      });
      assert.ok(await waitForCritical(loop.mgr, loop.loopId),
        "the restore reached its destructive region");
      loop.store.sabotage = true;
      assert.equal(loop.mgr.delete(loop.sessionId), true);

      const result = await recovering;
      assert.equal(result.stopReason, "stalled");
      assert.ok(loop.mgr.get(loop.sessionId),
        "a failed restore leaves the session resumable");
      assert.equal(loop.mgr.get(loop.sessionId)?.status, "stalled");
      assert.equal(loop.mgr.getStoppedLoopSummary(loop.loopId), null,
        "a failed restore writes no terminal decision");

      // Retry the SAME pending directive; the store is healthy again.
      loop.store.sabotage = false;
      const resumed = await loop.mgr.resume(loop.loopId);
      assert.ok(resumed?.prompt, "resume retries the restore and prepares the redo");
      // The resumed directive's receipt measures its patch against the
      // recovery base: a real upsert, never `null` or a no-op.
      assert.deepEqual(resumed?.submission_receipt?.effects.memory, {
        upserted: ["lesson"],
        removed: [],
        entries_after: 1,
        chars_after: "restore needs a healthy store".length,
      });
      assert.equal(loop.mgr.get(loop.sessionId)?.status, "running");
      assert.equal(readFileSync(join(workspace, "a.ts"), "utf8"),
        "export const a = 2;\n");
    } finally {
      loop.mgr.close();
    }
  });
});
