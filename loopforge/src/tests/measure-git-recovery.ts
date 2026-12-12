/** End-to-end opt-in benchmark. All Git writes are in a disposable repository. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { FileLoopStore } from "../loop-store.js";
import { SessionManager } from "../mcp/session.js";
import { getPolicy } from "../policy.js";
import { exportRecovery } from "../recovery-export.js";
import { readOnlyRollbacks } from "../committed-round.js";

function size(dir: string): number {
  return readdirSync(dir, { withFileTypes: true }).reduce((bytes, entry) => {
    const path = join(dir, entry.name);
    return bytes + (entry.isDirectory() ? size(path) : statSync(path).size);
  }, 0);
}

function git(...args: string[]) {
  return execFileSync("git", ["-c", "user.name=LoopForge", "-c", "user.email=test@example.invalid",
    "-c", "commit.gpgSign=false", ...args], { encoding: "utf8", stdio: "pipe" }).trim();
}

async function run(count: number) {
  assert.ok(Number.isSafeInteger(count) && count >= 10);
  const previous = process.cwd();
  const root = mkdtempSync(join(tmpdir(), "lf-scale-git-"));
  const workspace = join(root, "repo");
  const store = new FileLoopStore(join(root, "store"));
  const loopId = "git-scale";
  const file = (i: number) => "src/" + (i % 50) + "/" + i + ".txt";
  const original = (i: number) => "Tracked " + i + " " + "x".repeat(1000);
  const log = (stage: string, start: number) => console.log(JSON.stringify({
    count, stage, ms: Math.round(performance.now() - start), rss: process.memoryUsage().rss,
    storeBytes: size(store.root),
  }));
  mkdirSync(workspace);
  process.chdir(workspace);
  let mgr: SessionManager | undefined;
  try {
    git("init", "-q", "-b", "main");
    git("config", "core.autocrlf", "false");
    for (let i = 0; i < 50; i++) mkdirSync("src/" + i, {recursive: true});
    for (let i = 0; i < count; i++) writeFileSync(file(i), original(i));
    git("add", ".");
    git("commit", "-qm", "baseline");
    const head = git("rev-parse", "HEAD");
    const policy = getPolicy();
    policy.evidence = { ...policy.evidence, providers: ["git"], commands: [], timeout_ms: 120000 };
    policy.state_file.enabled = false;
    mgr = new SessionManager(store);
    let t = performance.now();
    const held = await mgr.create({ task: "Restore exact bytes", loopId });
    assert.ok(held.checkpoints?.length, JSON.stringify(held.checkpoints));
    log("clean-start", t);
    writeFileSync(file(0), "target staged");
    git("add", file(0));
    writeFileSync(file(0), "target working");
    writeFileSync("extra.bin", Buffer.from([0, 255, 1]));
    rmSync(file(1));
    t = performance.now();
    const target = await mgr.checkpoint(held.submissionHandle);
    assert.ok(target.checkpointId, JSON.stringify(target));
    log("dirty-checkpoint", t);
    const status = git("status", "--porcelain");
    const tree = git("write-tree");
    let checkpointId = target.checkpointId;
    for (let turn = 1; turn <= 2; turn++) {
      git("add", "-A");
      git("commit", "-qm", "abandoned " + turn);
      for (let i = 0; i < count; i += 100) writeFileSync(file(i), "abandoned " + turn);
      git("add", file(0));
      writeFileSync(file(0), "unstaged " + turn);
      writeFileSync("untracked", "save me");
      t = performance.now();
      const redo = await mgr.recover(mgr.getSubmissionHandle(held.sessionId)!, {
        target_checkpoint_id: checkpointId, reason: "repeat recovery", memory_patch: {},
      });
      assert.ok(redo.prompt && redo.recovery?.restore?.status === "verified", JSON.stringify(redo.submissionError ?? redo.stopDetail ?? redo));
      log("recover-" + turn, t);
      assert.equal(git("rev-parse", "HEAD"), head);
      assert.equal(git("symbolic-ref", "HEAD"), "refs/heads/main");
      assert.equal(git("write-tree"), tree);
      assert.equal(git("status", "--porcelain"), status);
      assert.equal(readFileSync(file(0), "utf8"), "target working");
      assert.deepEqual(readFileSync("extra.bin"), Buffer.from([0, 255, 1]));
      for (let i = 2; i < count; i++) assert.equal(readFileSync(file(i), "utf8"), original(i));
      assert.equal(readOnlyRollbacks(store.listEntries(loopId)).length, turn);
      if (turn === 1) {
        // Commit the redo before opening another independent recovery.
        const next: Awaited<ReturnType<SessionManager["advance"]>> = await mgr.advance(redo.submissionHandle!, "", {
          outcome: "partial", should_continue: true, next_context: "same_invocation",
          output_summary: "first redo", memory_patch: {},
        });
        assert.equal(next.round, 2);
        checkpointId = mgr.get(held.sessionId)!.roundSnapshot!.beforeCheckpoint!.checkpointId;
        t = performance.now();
        const out = join(root, "copy");
        exportRecovery(store, loopId, redo.recovery!.transaction_id!, out);
        log("export", t);
        assert.equal(readFileSync(join(out, "index", file(0)), "utf8"), "abandoned 1");
        assert.equal(readFileSync(join(out, "worktree", file(0)), "utf8"), "unstaged 1");
        assert.equal(readFileSync(join(out, "worktree", "untracked"), "utf8"), "save me");
      }
    }
    console.log(JSON.stringify({ count, verified: true }));
  } finally {
    mgr?.close();
    process.chdir(previous);
    rmSync(root, { recursive: true, force: true, maxRetries: 10 });
  }
}

for (const count of process.argv.slice(2).length ? process.argv.slice(2).map(Number) : [100, 1000, 10000]) {
  await run(count);
}
