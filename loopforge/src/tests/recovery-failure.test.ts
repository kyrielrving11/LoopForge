/** v3.9.7 — a restore that fails after the directive is committed must stay
 *  pending, persist `stalled`, and be retried idempotently after a restart.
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
import { FileWorkspaceCheckpointStore } from "../workspace-checkpoint.js";
import { resetPolicy } from "../policy.js";
import { readOnlyRollbacks } from "../committed-round.js";
import { evaluationFor, installFailingRequiredCommand } from "./_helpers.js";

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "lf-failure",
  GIT_AUTHOR_EMAIL: "lf-failure@example.invalid",
  GIT_COMMITTER_NAME: "lf-failure",
  GIT_COMMITTER_EMAIL: "lf-failure@example.invalid",
};

function git(dir: string, ...args: string[]): void {
  execFileSync("git", args, {
    cwd: dir,
    env: GIT_ENV,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function flatEvaluation() {
  return evaluationFor({
    outcome: "failed",
    outputSummary: "no change",
    files: [],
  });
}

describe("v3.9.7 — failed restore stays pending and resumes", () => {
  let workspace = "";
  let storeDir = "";
  let originalCwd = "";

  beforeEach(() => {
    resetPolicy();
    // v4.1.4: a failed required command produces the round-4 rejection
    // without the removed progress-stall rule.
    installFailingRequiredCommand();
    originalCwd = process.cwd();
    workspace = mkdtempSync(join(tmpdir(), "lf-restore-failure-ws-"));
    storeDir = mkdtempSync(join(tmpdir(), "lf-restore-failure-store-"));
    process.chdir(workspace);
    git(workspace, "init", "-q");
    writeFileSync(join(workspace, ".gitignore"), ".loopforge/\n");
    writeFileSync(join(workspace, "baseline.txt"), "baseline\n");
    git(workspace, "add", ".");
    git(workspace, "commit", "-q", "-m", "baseline");
    // A pre-existing untracked work-in-progress file makes every before-image
    // carry content, including the machine backtrack target.
    writeFileSync(join(workspace, "precious.txt"), "precious\n");
  });

  afterEach(() => {
    process.chdir(originalCwd);
    for (const path of [workspace, storeDir]) {
      try {
        rmSync(path, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
      } catch {
        // Platform temp cleanup is the backstop.
      }
    }
    resetPolicy();
  });

  it("keeps the directive pending, stalls, then completes after the blob is restored", async () => {
    const fileStore = new FileLoopStore(join(storeDir, ".loopforge"));
    const checkpointStoreFor = (loopId: string): FileWorkspaceCheckpointStore =>
      new FileWorkspaceCheckpointStore(fileStore.loopDir(loopId), loopId);
    let mgr = new SessionManager(fileStore, undefined, checkpointStoreFor);
    const loopId = "restore-failure";
    try {
      const started = await mgr.create({ task: "Recover after a failed restore", loopId, maxRounds: 20 });
      const sessionId = String(started.sessionId);
      let held = mgr.get(sessionId)!.roundSnapshot!;
      let heldHandle = mgr.getSubmissionHandle(sessionId)!;

      // Three committed rounds establish the held round.
      for (let round = 1; round <= 3; round++) {
        const result = await mgr.advance(heldHandle, "", flatEvaluation());
        assert.ok(result.prompt, `round ${round} must advance`);
        held = mgr.get(sessionId)!.roundSnapshot!;
        heldHandle = mgr.getSubmissionHandle(sessionId)!;
      }

      // First round-4 submission: the required command fails, so the success
      // declaration is rejected and the attempt is held for a retry.
      const rejected = await mgr.advance(heldHandle, "", evaluationFor({
        outcome: "success",
        shouldContinue: false,
      }));
      assert.equal(rejected.enforcementAction, "reject");
      held = mgr.get(sessionId)!.roundSnapshot!;
      heldHandle = mgr.getSubmissionHandle(sessionId)!;
      const targetRef = held.beforeCheckpoint!;
      assert.ok(targetRef, "round 4 has a before-image");

      const store = checkpointStoreFor(loopId);
      const manifest = store.readManifest(targetRef.checkpointId);
      assert.ok(manifest);
      const fingerprint = store.readBoundary(manifest.boundaryHash)
        .fingerprints.find(([path]) => path === "precious.txt")?.[1];
      assert.ok(fingerprint);
      assert.match(fingerprint, /^\d+:[a-f0-9]{64}$/);
      const hash = fingerprint.split(":")[1]!;
      const blob = store.blobPath(hash);
      const content = readFileSync(blob);
      rmSync(blob);

      // The Agent explicitly requests recovery from the retry attempt. The
      // directive commits, but the post-commit preflight cannot read the
      // target content.
      const failed = await mgr.recover(heldHandle, {
        target_checkpoint_id: targetRef.checkpointId,
        reason: "abandon the stalled approach",
        memory_patch: {},
      });
      assert.equal(failed.prompt, null, "no redo prompt is issued without a verified restore");
      assert.equal(failed.submissionError?.code, "recovery_unavailable");
      assert.equal(failed.submissionError?.details.reason_code, "blob_missing");
      assert.equal(readOnlyRollbacks(fileStore.listEntries(loopId)).length, 0,
        "a failed preflight commits no directive");
      assert.equal(mgr.get(sessionId)!.status, "running");
      assert.ok(mgr.get(sessionId)!.roundSnapshot, "the held retry attempt remains");

      mgr.close();
      // Simulate repairing the content store outside the process.
      writeFileSync(blob, content);

      mgr = new SessionManager(fileStore, undefined, checkpointStoreFor);
      const resumed = await mgr.resume(loopId);
      assert.ok(resumed?.prompt, "resume delivers the held retry prompt");
      const retried = await mgr.recover(resumed!.submissionHandle, {
        target_checkpoint_id: targetRef.checkpointId,
        reason: "abandon the stalled approach",
        memory_patch: {},
      });
      assert.ok(retried.prompt, "the repaired checkpoint restores and redoes");
      assert.equal(retried.recovery?.target_checkpoint_id, targetRef.checkpointId);
      assert.equal(retried.recovery?.redo_round, 4);
      assert.equal(
        mgr.get(retried.sessionId)!.status,
        "running",
        "a completed retry returns the session to running",
      );
      assert.equal(readOnlyRollbacks(fileStore.listEntries(loopId)).length, 1,
        "recovery commits exactly one directive");
    } finally {
      mgr.close();
    }
  });
});
