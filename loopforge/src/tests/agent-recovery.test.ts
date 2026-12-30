/** v3.9.7 — checkpoint selection, manifest binding, and deterministic restore. */

import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  deriveRecoveryDirective,
  findCheckpointRef,
  recoveryBriefLines,
  validateCheckpointManifest,
} from "../recovery.js";
import type { CheckpointRef } from "../protocol.js";
import { CHECKPOINT_SCHEMA_VERSION } from "../protocol.js";
import { boundaryObjectFromCapture } from "../workspace-boundary.js";
import { prepareRoundTransaction, rootBranchId } from "../round-transaction.js";
import {
  FileWorkspaceCheckpointStore,
} from "../workspace-checkpoint.js";
import {
  executeRestore,
  preflightRestore,
} from "../workspace-restore.js";
import { SessionManager } from "../mcp/session.js";
import { TOOL_HANDLERS } from "../mcp/tools.js";
import { VaultSessionStateStore } from "../storage.js";
import { getPolicy, resetPolicy, setPolicyForTest } from "../policy.js";
import { MemoryLoopStore } from "./_helpers.js";
import { advanceWithHeld, evaluationFor, queryLoopEntries } from "./_helpers.js";
import {
  readOnlyRollbacks,
  readOnlyRounds,
} from "../committed-round.js";

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "lf-checkpoint",
  GIT_AUTHOR_EMAIL: "lf-checkpoint@example.invalid",
  GIT_COMMITTER_NAME: "lf-checkpoint",
  GIT_COMMITTER_EMAIL: "lf-checkpoint@example.invalid",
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

function ref(input: {
  id?: string;
  round?: number;
  role?: "before" | "mid";
  transactionId?: string;
} = {}): CheckpointRef {
  const round = input.round ?? 1;
  return {
    checkpointId: input.id ?? `ck-${"a".repeat(24)}`,
    contentHash: "a".repeat(64),
    role: input.role ?? "before",
    round,
    roundId: `loop:test:round:${round}`,
    transactionId: input.transactionId ?? "tx-test-1",
    branchId: rootBranchId("test"),
    redoRound: round,
    createdAt: 0,
  };
}

describe("v4.1.4 — Recovery Brief report escaping", () => {
  it("escapes backticks in the Agent's recovery reason so it cannot open inline code", () => {
    const lines = recoveryBriefLines({
      redoRound: 2,
      reason: "rerun `npm test`\nfrom   the clean state",
      abandonedRounds: [2],
    });
    const reasonLine = lines.find((line) => line.includes("Agent reason"));
    assert.ok(reasonLine, "the reason is reported");
    assert.ok(reasonLine.endsWith("rerun \\`npm test\\` from the clean state"),
      `every backtick is escaped and whitespace collapsed: ${reasonLine}`);
  });
});

describe("v3.9.7 — checkpoint selection predicates", () => {
  it("finds a held before-image and ignores an unknown id", () => {
    const held = {
      ...prepareRoundTransaction("test", 1, []),
      beforeCheckpoint: ref(),
    };
    const found = findCheckpointRef({
      entries: [],
      held,
      checkpointId: held.beforeCheckpoint.checkpointId,
    });
    assert.equal(found.ok, true);
    if (found.ok) assert.equal(found.ref.role, "before");

    const missing = findCheckpointRef({
      entries: [],
      held,
      checkpointId: `ck-${"b".repeat(24)}`,
    });
    assert.equal(missing.ok, false);
    if (!missing.ok) assert.equal(missing.reason, "target_not_visible");
  });

  it("rejects a manifest that does not match its transaction ref", () => {
    const checkpointRef = ref();
    const manifest = {
      schemaVersion: CHECKPOINT_SCHEMA_VERSION, indexHash: "a".repeat(64),
      checkpointId: checkpointRef.checkpointId,
      loopId: "test",
      round: checkpointRef.round,
      role: checkpointRef.role,
      createdAt: 0,
      dirty: ["a.ts"],
      boundaryHash: "a".repeat(64),
      contents: ["a.ts"],
      coverage: "tracked_and_non_ignored_untracked" as const,
      contentHash: checkpointRef.contentHash,
    };
    assert.equal(validateCheckpointManifest(checkpointRef, manifest).ok, true);
    assert.equal(
      validateCheckpointManifest(checkpointRef, {
        ...manifest,
        contentHash: "b".repeat(64),
      }).ok,
      false,
    );
    assert.equal(
      validateCheckpointManifest(checkpointRef, {
        ...manifest,
        round: checkpointRef.round + 1,
      }).ok,
      false,
    );
  });

  it("derives skipped files from the target manifest vs. the current boundary", () => {
    const targetRef = ref({ round: 2 });
    const directive = deriveRecoveryDirective({
      backup: {checkpointId: "ck-" + "b".repeat(24), contentHash: "b".repeat(64)},
      reason: "try another approach",
      transactionId: "tx-rollback",
      targetRef,
      targetBoundary: boundaryObjectFromCapture({
        head: "head",
        fingerprints: { "a.ts": "mode:1", "keep.ts": "mode:2" },
      }),
      abandonedRounds: [],
      backupBoundary: boundaryObjectFromCapture({ fingerprints: {
        "a.ts": "mode:changed",
        "keep.ts": "mode:2",
        "new.ts": "mode:new",
      } }),
      memoryPatch: { upsert: [], remove: [] },
    });
    assert.deepEqual(directive.skipped_files, ["a.ts", "new.ts"]);
    assert.equal(directive.target.redo_round, 2);
    assert.equal(directive.target.checkpoint_id, targetRef.checkpointId);
  });
});

describe("v3.9.7 — FileWorkspaceCheckpointStore + restore executor", () => {
  let dir = "";
  let originalCwd = "";

  beforeEach(() => {
    originalCwd = process.cwd();
    dir = mkdtempSync(join(tmpdir(), "loopforge-checkpoint-"));
    initRepo(dir);
    process.chdir(dir);
  });

  afterEach(() => {
    process.chdir(originalCwd);
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    } catch {
      // The platform temp directory owns cleanup.
    }
  });

  it("agent recovery still restores a selected checkpoint and verifies its full boundary", async () => {
    writeFileSync(join(dir, "a.ts"), "export const a = 2;\n");
    const store = new FileWorkspaceCheckpointStore(
      join(dir, ".loopforge", "loops", "test"),
      "test",
    );
    const manifest = await store.capture({
      round: 1,
      role: "before",
      cwd: dir,
      exclude: (path) => path.includes(".loopforge"),
    });
    assert.equal(manifest.round, 1);
    assert.equal(manifest.role, "before");
    const boundary = store.readBoundary(manifest.boundaryHash);
    assert.ok(boundary.fingerprints.some(([path]) => path === "a.ts"));
    assert.deepEqual(manifest.contents, ["a.ts"]);
    const persisted = store.readManifest(manifest.checkpointId);
    assert.ok(persisted);
    assert.equal(persisted.contentHash, manifest.contentHash);

    const preflight = await preflightRestore({
      manifest,
      boundary,
      workspace: dir,
      store,
      stateDir: join(dir, ".loopforge"),
      exclude: (path) => path.includes(".loopforge"),
    });
    assert.equal(preflight.currentHead, boundary.head);

    writeFileSync(join(dir, "a.ts"), "export const a = 3;\n");
    writeFileSync(join(dir, "scratch.txt"), "to be deleted\n");
    const restored = await executeRestore({
      manifest,
      boundary,
      workspace: dir,
      store,
      directiveTransactionId: "tx-rollback-test",
      stateDir: join(dir, ".loopforge"),
      exclude: (path) => path.includes(".loopforge"),
    });
    assert.equal(restored.status, "verified");
    assert.equal(readFileSync(join(dir, "a.ts"), "utf8"), "export const a = 2;\n");
    assert.throws(
      () => readFileSync(join(dir, "scratch.txt"), "utf8"),
      "an untracked file absent from the target is deleted",
    );
    assert.equal(restored.filesDeleted, 1);
  });
});

describe("v3.9.7 — SessionManager checkpoint recovery E2E", () => {
  let dir = "";
  let storeRoot = "";
  let originalCwd = "";

  beforeEach(() => {
    resetPolicy();
    originalCwd = process.cwd();
    dir = mkdtempSync(join(tmpdir(), "loopforge-recover-e2e-"));
    storeRoot = mkdtempSync(join(tmpdir(), "loopforge-recover-store-"));
    initRepo(dir);
    process.chdir(dir);
  });

  afterEach(() => {
    process.chdir(originalCwd);
    for (const path of [dir, storeRoot]) {
      try {
        rmSync(path, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
      } catch {
        // The platform temp directory owns cleanup.
      }
    }
    resetPolicy();
  });

  it("mid checkpoint and restore preserve project files beside a state file at workspace root", async () => {
    const loopId = "shared-directory";
    setPolicyForTest({ ...getPolicy(), state_file: { enabled: true, directory: "." } });
    const store = new MemoryLoopStore();
    const mgr = new SessionManager(store, new VaultSessionStateStore(store),
      id => new FileWorkspaceCheckpointStore(join(storeRoot, id), id));
    try {
      const started = await mgr.create({ loopId, task: "Shared state directory" });
      assert.ok(existsSync(loopId + "-state.md"));
      writeFileSync("a.ts", "checkpoint content");
      const mid = await TOOL_HANDLERS.loopforge_checkpoint(mgr, {
        submissionHandle: started.submissionHandle,
      });
      assert.equal(mid.ok, true);
      writeFileSync("a.ts", "discarded edit");
      const redo = await mgr.recover(started.submissionHandle, {
        target_checkpoint_id: String(mid.checkpointId),
        reason: "return to the mid checkpoint",
      });
      assert.ok(redo.prompt, JSON.stringify(redo.submissionError ?? redo.stopDetail));
      assert.equal(readFileSync("a.ts", "utf8"), "checkpoint content");
      assert.ok(existsSync(loopId + "-state.md"));
    } finally {
      mgr.close();
    }
  });

  it("B6 restores files without reviving an old permission, successor or request epoch", async () => {
    const loopId = "undo-permission";
    const store = new MemoryLoopStore();
    const checkpoint = (id: string) => new FileWorkspaceCheckpointStore(join(storeRoot, id), id);
    const fresh = () => new SessionManager(store, new VaultSessionStateStore(store), checkpoint);
    let manager = fresh();
    const sourceKey = { source: "desk", messageId: "U17", revision: "1" };
    const order = { sourceKey, original: "AUTHORIZE_A1", requestId: "import", focusRequestIds: ["import"],
      parts: [{ id: "permission", start: 0, end: "AUTHORIZE_A1".length, scope: "request" as const }],
      relation: { kind: "new" as const } };
    const external = join(storeRoot, "accepted");
    const advance = (handle: unknown) => manager.advance(handle, { decision: "continue",
      next_context: "same_invocation", memory_patch: {} });
    try {
      const start = await manager.create({ task: "Verify the local importer", loopId });
      const received = await manager.receiveInput(start.submissionHandle, order);
      const ref = received.incoming!.localRef!;
      const permission = { kind: "input", ref, partId: "permission" };
      const r2 = await manager.advance(received.submissionHandle, { decision: "continue",
        next_context: "same_invocation", memory_patch: {
          upsert: [{ id: "intent", text: "OLD_DELIVERY_PLAN" }], show_next: ["intent"],
          opening: { scope: "request", items: [{ kind: "memory", memoryId: "intent" }, permission] },
        } });
      assert.ok(r2.prompt?.includes("OLD_DELIVERY_PLAN"));
      const target = r2.checkpoints?.find(c => c.role === "before");
      assert.ok(target);
      writeFileSync(external, "D7 accepted once");
      writeFileSync("a.ts", "edited locally");
      const correction = await manager.receiveInput(r2.submissionHandle, {
        sourceKey: { ...sourceKey, messageId: "U18" }, original: "WITHDRAW_FROM_ABANDONED_BRANCH",
        requestId: order.requestId, relation: { kind: "withdraw", target: sourceKey, range: { whole: true } },
      });
      assert.equal(correction.incoming?.status, "stored");
      const r3 = await advance(correction.submissionHandle);
      assert.ok(!r3.prompt?.includes(order.original));
      const redo = await manager.recover(r3.submissionHandle, { target_checkpoint_id: target.checkpointId,
        reason: "Return to a known file version.", memory_patch: {} });
      assert.equal(redo.round, 2, JSON.stringify(redo.submissionError));
      assert.equal(readFileSync("a.ts", "utf8"), "export const a = 1;\n");
      assert.equal(readFileSync(external, "utf8"), "D7 accepted once");
      assert.doesNotMatch(redo.prompt!, /WITHDRAW_FROM_ABANDONED_BRANCH/);
      assert.doesNotMatch(redo.prompt!, /OLD_DELIVERY_PLAN/);
      assert.match(redo.prompt!, /Recheck.*permission/i);
      assert.doesNotMatch(redo.prompt!, /Active .*AUTHORIZE_A1/);
      assert.doesNotMatch(redo.prompt!, /source-selected requests/);
      const location = manager.getSourceView(loopId, "current", { select: "focus" });
      assert.doesNotMatch(JSON.stringify(location), /AUTHORIZE_A1|WITHDRAW_FROM_ABANDONED_BRANCH/);
      assert.match(JSON.stringify(location), /"revalidationParts":1/);
      assert.match(JSON.stringify(location), /"restored":true/);
      manager.close();
      manager = fresh();
      const cold = await manager.resume(loopId, { invocationLost: true });
      assert.ok(cold?.prompt);
      assert.match(cold.prompt, /Recheck.*permission/i);
      const read = (view: "current" | "inputs") => JSON.stringify(manager.getSourceView(loopId, view, view === "current" ? { select: "details" } : {}).items);
      for (const view of ["current", "inputs"] as const) {
        assert.doesNotMatch(read(view), /WITHDRAW_FROM_ABANDONED_BRANCH/);
        assert.match(read(view), /requiresRevalidation/);
      }
      const stale = await manager.dream(cold.submissionHandle, { opening: {
        scope: "request", items: [{ kind: "memory", memoryId: "intent" }] } });
      assert.ok(stale.submissionError);
      const part = manager.getSourceView(loopId, "inputs", { select: "read", refs: [ref], partId: "permission" });
      assert.match(JSON.stringify(part.items), /"status":"requires_revalidation"/);
      assert.match(JSON.stringify(part.items), /"requiresRevalidation":true/);
      const refused = await manager.dream(cold.submissionHandle, { opening: { scope: "held", items: [permission] } });
      assert.equal(refused.submissionError?.code, "dream_invalid");
      const continued = await advance(cold.submissionHandle);
      assert.match(continued.prompt!, /Recheck.*permission/i);
      const renewed = await manager.receiveInput(continued.submissionHandle, {
        sourceKey: { ...sourceKey, revision: "3" }, original: "LOCAL_ONLY", requestId: order.requestId,
        relation: { kind: "replace", target: sourceKey, range: { whole: true } },
      });
      assert.equal(renewed.incoming?.status, "stored");
      assert.match(renewed.prompt!, /Active .*LOCAL_ONLY/);
      assert.doesNotMatch(renewed.prompt!, /AUTHORIZE_A1/);
      assert.equal(readFileSync(external, "utf8"), "D7 accepted once");
    } finally { manager.close(); }
  });

  it("creates a mid checkpoint, rejects a stale transaction, restores, and survives a restart", async () => {
    const store = new MemoryLoopStore();
    const sessionStore = new VaultSessionStateStore(store);
    const checkpointStoreFor = (loopId: string): FileWorkspaceCheckpointStore =>
      new FileWorkspaceCheckpointStore(join(storeRoot, loopId), loopId);
    let mgr = new SessionManager(store, sessionStore, checkpointStoreFor);
    const readEntries = () => [
      ...queryLoopEntries(store, "recover-e2e", { prefix: "loop:recover-e2e:" }),
      ...queryLoopEntries(store, "recover-e2e", {
        prefix: "loop:recover-e2e:",
        feedbackOnly: true,
      }),
    ];
    const evaluation = (file: string) => evaluationFor({
      decision: "continue",
      outputSummary: `worked on ${file}`,
    });
    try {
      const started = await mgr.create({
        task: "Recover through a checkpoint",
        loopId: "recover-e2e",
      });
      const sessionId = String(started.sessionId);
      assert.ok(started.submissionHandle?.transactionId, "start returns a submissionHandle");
      assert.equal(started.checkpoints?.length, 1, "start holds its before-image");

      const mid = await TOOL_HANDLERS.loopforge_checkpoint(mgr, {
        submissionHandle: started.submissionHandle,
      });
      assert.equal(mid.ok, true, `checkpoint tool failed: ${JSON.stringify(mid)}`);
      assert.deepEqual(mid.submissionHandle, started.submissionHandle,
        "a checkpoint leaves the handle unchanged");
      assert.equal(mid.role, "mid");
      assert.match(String(mid.checkpointId), /^ck-[a-f0-9]{24}$/);

      const status = await TOOL_HANDLERS.loopforge_status(mgr, { sessionId });
      assert.equal(
        (status.submissionHandle as { transactionId?: string } | null)?.transactionId,
        started.submissionHandle?.transactionId,
      );
      assert.equal((status.checkpoints as unknown[]).length, 2,
        "status returns the before-image and the explicit savepoint");

      writeFileSync(join(dir, "r1.txt"), "round one\n");
      runGit(dir, "add", ".");
      runGit(dir, "-c", "user.name=lf", "-c", "user.email=lf@example.invalid",
        "commit", "-q", "-m", "round one");
      const round1 = await advanceWithHeld(
        mgr, sessionId, evaluation("r1.txt"), started.submissionHandle ?? undefined,
      );
      assert.ok(round1.prompt, "round 2 prompt");
      const round2Before = round1.checkpoints?.find((item) => item.role === "before");
      assert.ok(round2Before, "round 2 has a before-image");

      writeFileSync(join(dir, "r2.txt"), "round two\n");
      runGit(dir, "add", ".");
      runGit(dir, "-c", "user.name=lf", "-c", "user.email=lf@example.invalid",
        "commit", "-q", "-m", "round two");
      const round2 = await advanceWithHeld(
        mgr, sessionId, evaluation("r2.txt"), round1.submissionHandle ?? undefined,
      );
      assert.ok(round2.prompt, "round 3 prompt");
      const heldHandle = mgr.getSubmissionHandle(sessionId)!;

      const stale = await advanceWithHeld(mgr,
        sessionId, evaluation("r2.txt"),
        { ...heldHandle, transactionId: "tx-stale-attempt" },
      );
      assert.equal(stale.prompt, null);
      assert.equal(stale.submissionError?.code, "submission_handle_mismatch");
      assert.deepEqual(stale.submissionHandle, heldHandle);
      assert.equal(mgr.get(sessionId)!.currentRound, 3, "no round was consumed");

      const redo = await mgr.recover(
        heldHandle,
        {
          target_checkpoint_id: round2Before.checkpointId,
          reason: "abandon this approach",
          memory_patch: {},
        },
      );
      assert.ok(redo.prompt, "the redo prompt is delivered only after restore");
      assert.equal(redo.round, 2);
      assert.equal(redo.recovery?.target_checkpoint_id, round2Before.checkpointId);
      assert.equal(redo.recovery?.redo_round, 2);
      assert.equal(existsSync(join(dir, "r2.txt")), false,
        "the abandoned round's file was removed by the restore");
      assert.deepEqual(readOnlyRounds(readEntries()).map((view) => view.round), [1]);
      const directive = readOnlyRollbacks(readEntries())[0]!;
      assert.equal(
        mgr.get(sessionId)!.roundSnapshot?.branchId,
        directive.transactionId,
        "the redo transaction lives on the directive's child branch",
      );

      const repeat = await mgr.recover(
        redo.submissionHandle ?? undefined,
        {
          target_checkpoint_id: round2Before.checkpointId,
          reason: "repeat",
          memory_patch: {},
        },
      );
      assert.ok(repeat.prompt, "a repeated recovery returns the held redo prompt");
      assert.equal(readOnlyRollbacks(readEntries()).length, 1,
        "no second directive is committed");

      mgr.close();
      mgr = new SessionManager(
        store,
        new VaultSessionStateStore(store),
        checkpointStoreFor,
      );
      const resumed = await mgr.resume("recover-e2e");
      assert.ok(resumed?.prompt, "resume returns the held redo prompt");
      assert.equal(resumed?.round, 2);
      assert.equal(resumed?.submissionHandle?.transactionId, redo.submissionHandle?.transactionId);
      assert.match(resumed!.prompt, /abandon this approach/,
        "the held redo keeps its recovery facts across a restart");
      assert.equal(
        mgr.get(resumed!.sessionId)!.operatorAcceptance?.task,
        "Recover through a checkpoint",
        "the operator acceptance cursor survives the restore and restart",
      );
      assert.equal(readOnlyRollbacks(readEntries()).length, 1);

      // The next ordinary round must stay on the child branch, not fall back
      // to root after the redo commits.
      writeFileSync(join(dir, "r2b.txt"), "redo work\n");
      runGit(dir, "add", ".");
      runGit(dir, "-c", "user.name=lf", "-c", "user.email=lf@example.invalid",
        "commit", "-q", "-m", "redo work");
      const next = await advanceWithHeld(
        mgr, resumed!.sessionId, evaluation("r2b.txt"),
        resumed!.submissionHandle ?? undefined,
      );
      assert.equal(next.round, 3);
      assert.equal(
        mgr.get(resumed!.sessionId)!.roundSnapshot?.branchId,
        directive.transactionId,
        "later rounds remain on the recovery child branch",
      );

      // A second, deeper recovery selects a committed child-branch
      // before-image. The new directive fences the parent at redo_round 2,
      // so the effective history drops the redo commit itself.
      const round2View = readOnlyRounds(readEntries()).find((view) => view.round === 2);
      assert.ok(round2View?.beforeCheckpoint);
      const deep = await mgr.recover(
        next.submissionHandle ?? undefined,
        {
          target_checkpoint_id: round2View!.beforeCheckpoint!.checkpointId,
          reason: "go deeper",
          memory_patch: {},
        },
      );
      assert.ok(deep.prompt, "deep recovery returns a redo prompt");
      assert.equal(deep.round, 2);
      assert.equal(deep.recovery?.redo_round, 2);
      assert.equal(deep.recovery?.target_checkpoint_id,
        round2View!.beforeCheckpoint!.checkpointId);
      assert.deepEqual(
        readOnlyRounds(readEntries()).map((view) => view.round),
        [1],
        "the second directive fences the child branch before its redo round",
      );
      assert.equal(readOnlyRollbacks(readEntries()).length, 2);
      const secondDirective = readOnlyRollbacks(readEntries()).at(-1)!;
      assert.equal(
        mgr.get(resumed!.sessionId)!.roundSnapshot?.branchId,
        secondDirective.transactionId,
        "the deep redo starts on the second directive's child branch",
      );
    } finally {
      mgr.close();
    }
  });

  it("applies an upsert-only recovery memory_patch atomically and rejects remove", async () => {
    const store = new MemoryLoopStore();
    const sessionStore = new VaultSessionStateStore(store);
    const checkpointStoreFor = (loopId: string): FileWorkspaceCheckpointStore =>
      new FileWorkspaceCheckpointStore(join(storeRoot, loopId), loopId);
    const mgr = new SessionManager(store, sessionStore, checkpointStoreFor);
    const loopId = "recover-memory";
    const readEntries = () => [
      ...queryLoopEntries(store, loopId, { prefix: `loop:${loopId}:` }),
      ...queryLoopEntries(store, loopId, {
        prefix: `loop:${loopId}:`,
        feedbackOnly: true,
      }),
    ];
    const evaluation = (file: string) => evaluationFor({
      decision: "continue",
      outputSummary: `worked on ${file}`,
    });
    try {
      const started = await mgr.create({
        task: "Recover with memory",
        loopId,
      });
      const sessionId = String(started.sessionId);
      writeFileSync(join(dir, "r1.txt"), "round one\n");
      runGit(dir, "add", ".");
      runGit(dir, "-c", "user.name=lf", "-c", "user.email=lf@example.invalid",
        "commit", "-q", "-m", "round one");
      const round1 = await advanceWithHeld(
        mgr, sessionId, evaluation("r1.txt"), started.submissionHandle ?? undefined,
      );
      assert.ok(round1.prompt);
      const round2Before = round1.checkpoints?.find((item) => item.role === "before");
      assert.ok(round2Before);
      const handle = mgr.getSubmissionHandle(sessionId)!;

      const entriesBefore = readEntries().length;
      const invalid = await mgr.recover(handle, {
        target_checkpoint_id: round2Before.checkpointId,
        reason: "forget an entry",
        memory_patch: { remove: ["lesson"] },
      });
      assert.equal(invalid.submissionError?.code, "recovery_invalid");
      assert.equal(invalid.prompt, null);
      assert.equal(mgr.get(sessionId)?.currentRound, 2);
      assert.deepEqual(mgr.getSubmissionHandle(sessionId), handle);
      assert.equal(readEntries().length, entriesBefore,
        "an invalid recovery patch writes nothing");
      assert.equal(readOnlyRollbacks(readEntries()).length, 0);

      const malformed = await mgr.recover(handle, {
        target_checkpoint_id: round2Before.checkpointId,
        reason: "malformed recovery patch", memory_patch: null,
      });
      assert.equal(malformed.submissionError?.code, "recovery_invalid");
      assert.equal(
        (malformed.submissionError?.details as { reason_code?: string }).reason_code,
        "memory_patch_invalid",
      );
      assert.equal(malformed.prompt, null);
      assert.equal(mgr.get(sessionId)?.currentRound, 2);
      assert.deepEqual(mgr.getSubmissionHandle(sessionId), handle);
      assert.equal(readEntries().length, entriesBefore,
        "a malformed recovery patch writes nothing");
      assert.equal(readOnlyRollbacks(readEntries()).length, 0);

      // v4.1.4: a dream recorded in the held round is abandoned by the
      // recovery and must be reported, never leaked into the directive.
      const sample = await mgr.recordToolObservation(mgr.getSubmissionHandle(sessionId), {
        providerId: "fixture", resultId: "abandoned", observedAt: 42,
        material: { kind: "excerpt", start: 0, text: "ABANDONED_OBSERVATION" },
      });
      const ref = sample.toolReceipt!.ref;
      const dreamed = await TOOL_HANDLERS.loopforge_dream(mgr, {
        delivery: "full",
        submissionHandle: mgr.getSubmissionHandle(sessionId),
        memory_patch: {
          upsert: [{ id: "dream-only", text: "DISCARDED_DREAM_MARKER", sources: [ref] }],
          revisit: [{ id: "dream-only", op: "mark" }],
          opening: { scope: "held", items: [{ kind: "memory", memoryId: "dream-only" }] },
        },
      });
      assert.equal(dreamed.error, undefined);
      assert.ok(dreamed.prompt);
      const opening = await mgr.resume(loopId, { invocationLost: true });
      assert.match(opening!.prompt!, /DISCARDED_DREAM_MARKER/);
      const ack = await mgr.confirmOpening(opening!.submissionHandle, opening!.deliveryRef!, "test-host");
      assert.ok(ack.submissionHandle);

      const redo = await mgr.recover(mgr.getSubmissionHandle(sessionId), {
        target_checkpoint_id: round2Before.checkpointId,
        reason: "keep this lesson",
        memory_patch: {
          upsert: [{ text: "the flaky test needs a clean HOME" }],
        },
      });
      assert.ok(redo.prompt, "the valid recovery returns a redo prompt");
      assert.deepEqual(mgr.getSourceView(loopId, "history", { refs: [ref] }).items, [{ available: false }]);
      assert.deepEqual(mgr.getSourceView(loopId, "history", { select: "compare", previous: ref }).gaps,
        [{ reason: "previous_unavailable" }]);
      assert.deepEqual(mgr.getSourceView(loopId, "memory", { section: "revisit" }).items, []);
      assert.doesNotMatch(String(redo.prompt), /ABANDONED_OBSERVATION|marked for review/);
      assert.doesNotMatch(String(redo.prompt), /the flaky test needs a clean HOME/);
      const savedId = mgr.getLastSubmissionReceiptByLoopId(loopId)?.effects.memory?.upserted[0];
      assert.ok(savedId);
      assert.match(JSON.stringify(mgr.getSourceView(loopId, "memory", { memoryIds: [savedId] })),
        /the flaky test needs a clean HOME/);
      // The committed directive view (`loopforge_status.last_submission`)
      // reports the patch's real memory change, measured against the
      // recovery base — not a no-op against a base that already contains it.
      assert.deepEqual(mgr.getLastSubmissionReceiptByLoopId(loopId)?.effects.memory, {
        upserted: [savedId],
        removed: [],
        entries_after: 1,
        chars_after: "the flaky test needs a clean HOME".length,
      });
      const directive = readOnlyRollbacks(readEntries())[0]!;
      assert.deepEqual(directive.recovery?.memory_patch?.upsert, [
        { id: savedId, text: "the flaky test needs a clean HOME" },
      ]);
      assert.deepEqual(directive.recovery?.memory_patch?.remove ?? [], []);
      assert.equal(directive.sources?.openingAcks, undefined);
      const archived = mgr.getSourceView(loopId, "delivery", { deliveryRef: opening!.deliveryRef });
      assert.deepEqual(archived.items, []);
      assert.deepEqual(archived.gaps, [{ reason: "not_reconstructable" }]);
      assert.equal(redo.discardedDreams, 1,
        "the recovery reports the dream it abandoned");
      assert.deepEqual(directive.dreams, [],
        "a rollback directive never carries the held round's dreams");
      assert.doesNotMatch(String(redo.prompt), /DISCARDED_DREAM_MARKER/,
        "the redo prompt and directive baseline exclude the discarded dream");

      const pendingPatch = await mgr.recover(redo.submissionHandle ?? undefined, {
        target_checkpoint_id: round2Before.checkpointId,
        reason: "patch the pending redo",
        memory_patch: { upsert: [{ id: "second", text: "not applied" }] },
      });
      assert.equal(pendingPatch.submissionError?.code, "recovery_invalid");
      assert.equal(pendingPatch.prompt, null,
        "a pending redo is refused, not re-delivered");
      assert.equal(readOnlyRollbacks(readEntries()).length, 1);
    } finally {
      mgr.close();
    }
  });

  it("fails closed when the runtime state directory escapes the workspace", async () => {
    const store = new MemoryLoopStore();
    const sessionStore = new VaultSessionStateStore(store);
    const checkpointStoreFor = (loopId: string): FileWorkspaceCheckpointStore =>
      new FileWorkspaceCheckpointStore(join(storeRoot, loopId), loopId);
    const mgr = new SessionManager(store, sessionStore, checkpointStoreFor);
    try {
      const started = await mgr.create({
        task: "Reject unsafe checkpoint boundaries",
        loopId: "state-dir-fail-closed",
      });
      const before = started.checkpoints?.find((item) => item.role === "before");
      assert.ok(before, "the held transaction has a valid recovery target");

      setPolicyForTest({
        ...getPolicy(),
        backend: { root_dir: "../outside-state" },
      });
      const checkpoint = await mgr.checkpoint(started.submissionHandle ?? undefined);
      assert.equal(checkpoint.error, "checkpoint_unavailable");
      assert.equal(
        (checkpoint.details as Record<string, unknown>).reason_code,
        "state_directory_invalid",
      );

      const recovery = await mgr.recover(
        started.submissionHandle ?? undefined,
        {
          target_checkpoint_id: before.checkpointId,
          reason: "retry from known state",
          memory_patch: {},
        },
      );
      assert.equal(recovery.prompt, null);
      assert.equal(recovery.submissionError?.code, "recovery_unavailable");
      assert.equal(
        recovery.submissionError?.details.reason_code,
        "state_directory_invalid",
      );
      assert.equal(
        readOnlyRollbacks([
          ...queryLoopEntries(store, "state-dir-fail-closed", {
            prefix: "loop:state-dir-fail-closed:",
          }),
        ]).length,
        0,
        "invalid restore boundaries do not commit a rollback directive",
      );
    } finally {
      mgr.close();
    }
  });
});
