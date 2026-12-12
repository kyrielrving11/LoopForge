/** v4.1.0: the per-request history read budget.
 *
 * One full `listEntries` is the request-phase snapshot; a mutation that
 * commits exactly one post-write refresh; a zero-write request never reloads;
 * a stale handle never reads history at all.
 */

import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CountingLoopStore, committedFeedbackRound } from "./_helpers.js";
import { SessionManager } from "../mcp/session.js";
import { TOOL_HANDLERS } from "../mcp/tools.js";
import { FileWorkspaceCheckpointStore } from "../workspace-checkpoint.js";
import { VaultSessionStateStore } from "../storage.js";
import {
  DEFAULT_POLICY,
  resetPolicy,
  setPolicyForTest,
} from "../policy.js";
import {
  historyRevision,
  loadHistoryContext,
  refreshHistoryContext,
  type PostWriteHistoryContext,
} from "../history-context.js";
import { buildCommittedHistory, loadCommittedHistory } from "../history.js";
import { derivePolicyMetrics } from "../policy-metrics.js";

const CONTINUE_EVALUATION = {
  outcome: "failed",
  output_summary: "still working",
  should_continue: true,
  next_context: "same_invocation",
  memory_patch: { upsert: [], remove: [] },
};

beforeEach(() => {
  resetPolicy();
  // No machine provider: continuing failed rounds are accepted without a
  // contract, so the tests measure history reads rather than subprocesses.
  setPolicyForTest({
    ...DEFAULT_POLICY,
    evidence: {
      ...DEFAULT_POLICY.evidence,
      providers: [],
      commands: [],
    },
  });
});

afterEach(() => {
  resetPolicy();
});

function freshManager(): { store: CountingLoopStore; mgr: SessionManager } {
  const store = new CountingLoopStore();
  return { store, mgr: new SessionManager(store) };
}

describe("v4.1.0 — history read budget", () => {
  it("start reads history once", async () => {
    const { store, mgr } = freshManager();
    try {
      store.resetListEntries();
      const started = await mgr.create({ task: "read budget start", loopId: "read-start" });
      assert.ok(started.prompt);
      assert.equal(store.countListEntries("read-start"), 1,
        "create uses one request-phase snapshot for existence, compile and guidance");
    } finally {
      mgr.close();
    }
  });

  it("v4.1.3: Loop Memory metrics never resolve boundary objects", () => {
    let reads = 0;
    const resolver = () => {
      reads++;
      throw new Error("Loop Memory metrics must not read a boundary");
    };
    const history = buildCommittedHistory([
      committedFeedbackRound(1, {
        loopId: "lm-read-budget",
        memoryPatch: { upsert: [{ id: "a", text: "A" }] },
      }),
    ], resolver as never);
    reads = 0;
    const metrics = derivePolicyMetrics("lm-read-budget", history);
    assert.equal(reads, 0);
    assert.equal(metrics.loopMemory?.evaluationPatches, 1);
  });

  it("a successful next reads exactly twice (request + one post-write refresh)", async () => {
    const { store, mgr } = freshManager();
    try {
      const started = await mgr.create({ task: "read budget next", loopId: "read-next" });
      const handle = mgr.getSubmissionHandle(started.sessionId);
      store.resetListEntries();
      const next = await mgr.advance(handle, "", CONTINUE_EVALUATION);
      assert.equal(next.stopReason, undefined);
      assert.equal(typeof next.prompt, "string");
      assert.equal(store.countListEntries("read-next"), 2);
    } finally {
      mgr.close();
    }
  });

  it("a rejected attempt reads exactly twice", async () => {
    setPolicyForTest({
      ...DEFAULT_POLICY,
      evidence: {
        ...DEFAULT_POLICY.evidence,
        providers: [],
        commands: [{
          name: "fail-verify",
          enabled: true,
          executable: process.execPath,
          args: ["-e", "process.exit(1)"],
          phase: "after",
          required: true,
          timeout_ms: 5_000,
          max_output_chars: 1_000,
          success_exit_codes: [0],
        }],
      },
    });
    const { store, mgr } = freshManager();
    try {
      const started = await mgr.create({ task: "read budget reject", loopId: "read-reject" });
      const handle = mgr.getSubmissionHandle(started.sessionId);
      store.resetListEntries();
      const result = await mgr.advance(
        handle,
        "",
        {
          outcome: "success",
          output_summary: "premature",
          should_continue: false,
          memory_patch: {},
        },
      );
      assert.equal(result.enforcementAction, "reject");
      assert.equal(store.countListEntries("read-reject"), 2);
    } finally {
      mgr.close();
    }
  });

  it("a terminating attempt reads exactly twice", async () => {
    setPolicyForTest({
      ...DEFAULT_POLICY,
      evidence: {
        ...DEFAULT_POLICY.evidence,
        providers: [],
        commands: [{
          name: "fail-verify",
          enabled: true,
          executable: process.execPath,
          args: ["-e", "process.exit(1)"],
          phase: "after",
          required: true,
          timeout_ms: 5_000,
          max_output_chars: 1_000,
          success_exit_codes: [0],
        }],
      },
    });
    const { store, mgr } = freshManager();
    try {
      const started = await mgr.create({ task: "read budget terminate", loopId: "read-terminate" });
      let result: Awaited<ReturnType<SessionManager["advance"]>> | undefined;
      for (let attempt = 0; attempt < 4; attempt++) {
        const handle = mgr.getSubmissionHandle(started.sessionId);
        store.resetListEntries();
        result = await mgr.advance(handle, "", {
          outcome: "success",
          output_summary: "premature",
          should_continue: false,
          memory_patch: {},
        });
      }
      assert.equal(result?.enforcementAction, "reject",
        "a repeated rejection stays a retry and never terminates");
      assert.ok(result?.prompt, "the retry prompt is returned");
      assert.equal(store.countListEntries("read-terminate"), 2);
    } finally {
      mgr.close();
    }
  });

  it("resume reads once and does not reload during reconstruction or guidance", async () => {
    const { store, mgr } = freshManager();
    try {
      const started = await mgr.create({ task: "read budget resume", loopId: "read-resume" });
      mgr.pause(started.sessionId);
      mgr.close();

      const restarted = new SessionManager(store);
      store.resetListEntries();
      const resumed = await restarted.unpause("read-resume");
      assert.ok(resumed?.prompt);
      assert.equal(store.countListEntries("read-resume"), 1);
      restarted.close();
    } finally {
      mgr.close();
    }
  });

  it("instruction recompile reads once", async () => {
    const { store, mgr } = freshManager();
    try {
      const started = await mgr.create({ task: "read budget recompile", loopId: "read-recompile" });
      const handle = mgr.getSubmissionHandle(started.sessionId);
      store.resetListEntries();
      const result = await mgr.recompileHeld(
        handle,
        "new host instruction for the same attempt",
      );
      assert.equal(typeof result.prompt, "string");
      assert.equal(store.countListEntries("read-recompile"), 1);
    } finally {
      mgr.close();
    }
  });

  it("an invalid payload reads once and commits nothing", async () => {
    const { store, mgr } = freshManager();
    try {
      const started = await mgr.create({ task: "read budget invalid", loopId: "read-invalid" });
      const handle = mgr.getSubmissionHandle(started.sessionId);
      store.resetListEntries();
      const result = await mgr.advance(
        handle,
        "",
        {
          outcome: "failed",
          output_summary: "x",
          should_continue: false,
          // Structurally valid, but it cannot compose with the empty branch:
          // the boundary must read history once to observe that base.
          memory_patch: { remove: ["ghost"] },
        },
      );
      assert.equal(result.submissionError?.code, "evaluation_invalid");
      assert.equal(store.countListEntries("read-invalid"), 1);
      assert.equal(store.readRound("read-invalid", 1), null);
    } finally {
      mgr.close();
    }
  });

  it("v4.1.4: a dream reads history once", async () => {
    const { store, mgr } = freshManager();
    try {
      const started = await mgr.create({
        task: "read budget dream",
        loopId: "read-dream",
      });
      const handle = mgr.getSubmissionHandle(started.sessionId);
      store.resetListEntries();
      const result = await mgr.dream(handle, {
        upsert: [{ id: "plan", text: "P" }],
      });
      assert.equal(result.dream?.applied, true);
      assert.equal(store.countListEntries("read-dream"), 1,
        "the guards, validation and compile share one request-phase snapshot");
      assert.equal(store.readRound("read-dream", 1), null,
        "a dream writes no Vault round");
    } finally {
      mgr.close();
    }
  });

  it("a stale handle performs zero history reads", async () => {
    const { store, mgr } = freshManager();
    try {
      const started = await mgr.create({ task: "read budget stale", loopId: "read-stale" });
      const handle = mgr.getSubmissionHandle(started.sessionId)!;
      store.resetListEntries();
      const result = await mgr.advance(
        { ...handle, transactionId: "tx-stale" },
        "",
        CONTINUE_EVALUATION,
      );
      assert.equal(typeof result.prompt, "string",
        "the current held prompt is re-delivered");
      assert.equal(store.countListEntries("read-stale"), 0);
      assert.equal(store.readRound("read-stale", 1), null);
    } finally {
      mgr.close();
    }
  });

  it("status and replay each read once for a live loop", async () => {
    const { store, mgr } = freshManager();
    try {
      const started = await mgr.create({ task: "read budget views", loopId: "read-views" });
      await mgr.advance(
        mgr.getSubmissionHandle(started.sessionId),
        "",
        CONTINUE_EVALUATION,
      );

      store.resetListEntries();
      const status = await TOOL_HANDLERS.loopforge_status(mgr, {
        sessionId: started.sessionId,
      });
      assert.equal(status.ok, undefined);
      assert.equal(store.countListEntries("read-views"), 1,
        "status composes every projection from one snapshot");

      store.resetListEntries();
      const replay = await TOOL_HANDLERS.loopforge_replay(mgr, {
        loopId: "read-views",
      });
      assert.equal(replay.error, undefined);
      assert.equal(store.countListEntries("read-views"), 1,
        "replay page, rollbacks and legacy rows share one snapshot");
    } finally {
      mgr.close();
    }
  });

  it("view=all reads at most once per loop", async () => {
    const { store, mgr } = freshManager();
    try {
      await mgr.create({ task: "read budget all A", loopId: "read-all-a" });
      await mgr.create({ task: "read budget all B", loopId: "read-all-b" });
      store.resetListEntries();
      const result = await TOOL_HANDLERS.loopforge_status(mgr, { view: "all" });
      const sessions = result.sessions as unknown[];
      assert.equal(sessions.length, 2);
      assert.equal(store.countListEntries("read-all-a"), 1);
      assert.equal(store.countListEntries("read-all-b"), 1);
    } finally {
      mgr.close();
    }
  });

  it("a stopped-loop summary reads once", async () => {
    const { store, mgr } = freshManager();
    try {
      const started = await mgr.create({ task: "read budget stopped", loopId: "read-stopped" });
      mgr.delete(started.sessionId);
      store.resetListEntries();
      const status = await TOOL_HANDLERS.loopforge_status(mgr, {
        loopId: "read-stopped",
      });
      assert.equal(status.status, "stopped");
      assert.equal(store.countListEntries("read-stopped"), 1);
    } finally {
      mgr.close();
    }
  });

  it("brands a request snapshot as unusable for a post-write consumer", () => {
    const { store, mgr } = freshManager();
    try {
      const request = loadHistoryContext(store, "phase-brand");
      // @ts-expect-error a request-phase snapshot is not a post-write snapshot
      const post: PostWriteHistoryContext = request;
      // The assertion runs only after the compile-time guard above passed.
      assert.equal(post.phase, "request");
    } finally {
      mgr.close();
    }
  });

  it("refreshHistoryContext projects the same history as a fresh load", async () => {
    const { store, mgr } = freshManager();
    try {
      const started = await mgr.create({ task: "refresh projection", loopId: "refresh-eq" });
      const request = loadHistoryContext(store, "refresh-eq");
      await mgr.advance(
        mgr.getSubmissionHandle(started.sessionId),
        "",
        CONTINUE_EVALUATION,
      );
      const refreshed = refreshHistoryContext(store, request);
      const fresh = loadCommittedHistory(store, "refresh-eq");
      assert.notEqual(refreshed.revision, request.revision,
        "a committed round changes the revision");
      assert.equal(refreshed.revision, historyRevision(fresh));
      assert.deepEqual(refreshed.history.rounds, fresh.rounds);
      assert.deepEqual(refreshed.history.governance, fresh.governance);
      assert.deepEqual(refreshed.history.branch, fresh.branch);
    } finally {
      mgr.close();
    }
  });

  it("v4.1.7: resume, unpause, audit and startup reconstruction verify fully; hot paths do not", async () => {
    const verifyFlags = (store: CountingLoopStore, loopId: string): boolean[] =>
      store.listEntriesCalls
        .filter((call) => call.loopId === loopId)
        .map((call) => call.opts?.verify === true);

    const { store, mgr } = freshManager();
    try {
      const started = await mgr.create({ task: "verify boundaries", loopId: "verify-loop" });
      const handle = mgr.getSubmissionHandle(started.sessionId);

      store.resetListEntries();
      await mgr.advance(handle, "", CONTINUE_EVALUATION);
      await mgr.dream(mgr.getSubmissionHandle(started.sessionId), {
        upsert: [{ id: "plan", text: "P" }],
      });
      await TOOL_HANDLERS.loopforge_status(mgr, { sessionId: started.sessionId });
      assert.deepEqual(verifyFlags(store, "verify-loop").filter(Boolean), [],
        "next, dream and status are hot reads");

      mgr.pause(started.sessionId);
      mgr.close();
      const restarted = new SessionManager(store);
      store.resetListEntries();
      await restarted.unpause("verify-loop");
      assert.ok(verifyFlags(store, "verify-loop").every(Boolean),
        "unpause (a lease takeover) verifies every segment");
      assert.ok(verifyFlags(store, "verify-loop").length > 0);

      store.resetListEntries();
      await TOOL_HANDLERS.loopforge_status(restarted, {
        loopId: "verify-loop", view: "audit",
      });
      assert.ok(verifyFlags(store, "verify-loop").every(Boolean),
        "a full audit verifies every segment");
      assert.ok(verifyFlags(store, "verify-loop").length > 0);
      restarted.close();
    } finally {
      mgr.close();
    }
  });

  it("v4.1.7: autoResumeAll reconstructs with full verification", async () => {
    const { store, mgr } = freshManager();
    try {
      // Leave a persisted running session behind without a live manager.
      await mgr.create({ task: "startup verify", loopId: "verify-startup" });
      mgr.close();
      const restarted = new SessionManager(store);
      store.resetListEntries();
      restarted.autoResumeAll();
      const flags = store.listEntriesCalls
        .filter((call) => call.loopId === "verify-startup")
        .map((call) => call.opts?.verify === true);
      assert.ok(flags.length > 0);
      assert.ok(flags.every(Boolean), "startup reconstruction verifies fully");
      restarted.close();
    } finally {
      mgr.close();
    }
  });
});

describe("v4.1.0 — recovery read budget", () => {
  let workspace = "";
  let storeRoot = "";
  let originalCwd = "";

  function git(dir: string, ...args: string[]): void {
    execFileSync("git", args, {
      cwd: dir,
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "lf-read",
        GIT_AUTHOR_EMAIL: "lf-read@example.invalid",
        GIT_COMMITTER_NAME: "lf-read",
        GIT_COMMITTER_EMAIL: "lf-read@example.invalid",
      },
    });
  }

  beforeEach(() => {
    resetPolicy();
    setPolicyForTest({
      ...DEFAULT_POLICY,
      evidence: {
        ...DEFAULT_POLICY.evidence,
        providers: ["git"],
        commands: [],
      },
    });
    originalCwd = process.cwd();
    workspace = mkdtempSync(join(tmpdir(), "loopforge-read-recover-"));
    storeRoot = mkdtempSync(join(tmpdir(), "loopforge-read-store-"));
    git(workspace, "init", "-q");
    writeFileSync(join(workspace, ".gitignore"), ".loopforge/\n");
    writeFileSync(join(workspace, "a.ts"), "export const a = 1;\n");
    git(workspace, "add", ".");
    git(workspace, "commit", "-q", "-m", "baseline");
    process.chdir(workspace);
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

  it("recover reads exactly twice (request + one post-directive refresh)", async () => {
    const loopId = "read-recover";
    const store = new CountingLoopStore();
    const checkpointStoreFor = (id: string): FileWorkspaceCheckpointStore =>
      new FileWorkspaceCheckpointStore(join(storeRoot, id), id);
    const mgr = new SessionManager(
      store,
      new VaultSessionStateStore(store),
      checkpointStoreFor,
    );
    try {
      const started = await mgr.create({ task: "recover read budget", loopId });
      writeFileSync(join(workspace, "a.ts"), "export const a = 2;\n");
      const checkpoint = await mgr.checkpoint(
        mgr.getSubmissionHandle(started.sessionId)) as Record<string, unknown>;
      assert.equal(checkpoint.error, undefined);
      writeFileSync(join(workspace, "a.ts"), "export const a = 3;\n");
      const handle = mgr.getSubmissionHandle(started.sessionId);

      store.resetListEntries();
      const recovered = await mgr.recover(handle, {
        target_checkpoint_id: String(checkpoint.checkpointId),
        reason: "read budget",
        memory_patch: {},
      });
      assert.ok(recovered.recovery, "the committed directive and verified restore are reported");
      assert.equal(typeof recovered.prompt, "string");
      assert.equal(store.countListEntries(loopId), 2);
    } finally {
      mgr.close();
    }
  });
});
