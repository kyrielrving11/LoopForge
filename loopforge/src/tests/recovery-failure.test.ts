import { exportRecovery } from "../recovery-export.js";
import { getPolicy } from "../policy.js";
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

  it("exports a committed recovery backup without running abandoned after commands", async () => {
    const fileStore = new FileLoopStore(join(storeDir, ".loopforge"));
    const mgr = new SessionManager(fileStore);
    try {
      const loopId = "export-recovery";
      const cmd = getPolicy().evidence.commands[0]!;
      cmd.args = ["-e", "require('fs').writeFileSync('ran.txt','bad')"];
      cmd.executable = process.execPath;
      cmd.phase = "after";
      const start = await mgr.create({ loopId, task: "preserve the workspace" });
      const target = start.checkpoints![0]!;
      writeFileSync("baseline.txt", "staged");
      git(workspace, "add", "baseline.txt");
      writeFileSync("baseline.txt", "working");
      const redo = await mgr.recover(start.submissionHandle, {
        target_checkpoint_id: target.checkpointId, reason: "redo", memory_patch: {},
      });
      assert.ok(redo.prompt, JSON.stringify(redo.submissionError));
      const id = redo.recovery!.transaction_id!;
      const dest = join(storeDir, "export");
      exportRecovery(fileStore, loopId, id, dest);
      assert.equal(readFileSync(join(dest, "worktree", "baseline.txt"), "utf8"), "working");
      assert.equal(readFileSync(join(dest, "index", "baseline.txt"), "utf8"), "staged");
      assert.throws(() => exportRecovery(fileStore, loopId, id, dest));
      assert.equal(readFileSync("baseline.txt","utf8").trim(), "baseline");
      assert.throws(() => readFileSync("ran.txt"), {code: "ENOENT"});
    } finally { mgr.close(); }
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

  /** v4.1.4: the crash window between a committed rejection and its retry
   *  snapshot's save. Resume fails closed (stalled), and the two exits its
   *  refusal names must work from that stalled state. */
  async function decidedStall(loopId: string): Promise<{
    mgr: SessionManager;
    fileStore: FileLoopStore;
    heldHandle: NonNullable<ReturnType<SessionManager["getSubmissionHandle"]>>;
    targetCheckpointId: string;
    sessionId: string;
  }> {
    const fileStore = new FileLoopStore(join(storeDir, ".loopforge"));
    const checkpointStoreFor = (id: string): FileWorkspaceCheckpointStore =>
      new FileWorkspaceCheckpointStore(fileStore.loopDir(id), id);
    const first = new SessionManager(fileStore, undefined, checkpointStoreFor);
    const started = await first.create({ task: "Decided stall", loopId, maxRounds: 20 });
    const sessionId = String(started.sessionId);
    assert.ok((await first.advance(
      first.getSubmissionHandle(sessionId)!, "", flatEvaluation())).prompt);
    const heldHandle = first.getSubmissionHandle(sessionId)!;
    const targetCheckpointId =
      first.get(sessionId)!.roundSnapshot!.beforeCheckpoint!.checkpointId;
    const preRejection = fileStore.readSession(loopId)!;
    const rejected = await first.advance(heldHandle, "", evaluationFor({
      outcome: "success",
      shouldContinue: false,
    }));
    assert.equal(rejected.enforcementAction, "reject");
    // The rejection event is committed; the retry snapshot's save is lost.
    fileStore.writeSession(loopId, preRejection);
    first.close();

    const mgr = new SessionManager(fileStore, undefined, checkpointStoreFor);
    const resumed = await mgr.resume(loopId);
    assert.equal(resumed?.stopReason, "stalled");
    assert.equal(
      (resumed?.projectionError?.details as Record<string, unknown>).reason_code,
      "governance_recovery_incomplete",
    );
    assert.deepEqual(resumed?.submissionHandle, heldHandle);
    assert.equal(mgr.get(sessionId)!.status, "stalled");
    return { mgr, fileStore, heldHandle, targetCheckpointId, sessionId };
  }

  it("v4.1.4: a decided stall refuses resubmission and recompiles, and the named recovery exit works", async () => {
    const { mgr, fileStore, heldHandle, targetCheckpointId, sessionId } =
      await decidedStall("decided-recover");
    try {
      const resubmit = await mgr.advance(heldHandle, "", flatEvaluation());
      assert.equal(resubmit.submissionError?.code, "governance_attempt_already_decided",
        "not a lease conflict: the stall released the lease, the refusal comes first");
      const instructed = await mgr.recompileHeld(heldHandle, "Try another way");
      assert.equal(instructed.submissionError?.code, "governance_attempt_already_decided");

      const recovered = await mgr.recover(heldHandle, {
        target_checkpoint_id: targetCheckpointId,
        reason: "redo round 2 from its before-image",
        memory_patch: {},
      });
      assert.ok(recovered.prompt,
        JSON.stringify(recovered.submissionError ?? recovered.stopDetail ?? null));
      assert.equal(recovered.recovery?.redo_round, 2);
      assert.equal(mgr.get(sessionId)!.status, "running");
      assert.equal(readOnlyRollbacks(fileStore.listEntries("decided-recover")).length, 1);
    } finally {
      mgr.close();
    }
  });

  it("v4.1.4: loopforge_stop ends a stalled loop", async () => {
    const { mgr, fileStore, sessionId } = await decidedStall("decided-stop");
    try {
      assert.equal(mgr.delete(sessionId), true,
        "the stop re-claims the lease the stall released");
      assert.ok(fileStore.listEntries("decided-stop").some((entry) =>
        entry.task_type === "governance_event" &&
        (entry.governance_event as { kind?: string } | undefined)?.kind === "cancelled"),
      "the cancellation is committed");
    } finally {
      mgr.close();
    }
  });
});
