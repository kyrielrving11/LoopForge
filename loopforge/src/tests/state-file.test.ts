import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_POLICY,
  getPolicy,
  resetPolicy,
  resolveStateDirectory,
  setPolicyForTest,
  writeStateFile,
} from "../policy.js";
import { SessionManager } from "../mcp/session.js";
import { VaultSessionStateStore } from "../storage.js";
import { FileLoopStore } from "../loop-store.js";
import { declaredStateHash } from "../canonical-state.js";
import {
  MemoryLoopStore,
  advanceWithHeld,
  evaluationFor,
} from "./_helpers.js";

describe("state file path boundary", () => {
  const tempDirs: string[] = [];
  const originalCwd = process.cwd();

  afterEach(() => {
    process.chdir(originalCwd);
    resetPolicy();
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function temp(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  it("accepts a normal directory inside the workspace", () => {
    const workspace = temp("loopforge-state-root-");
    assert.equal(
      resolveStateDirectory(workspace, ".loopforge/state"),
      join(workspace, ".loopforge", "state"),
    );
  });

  it("rejects lexical traversal outside the workspace", () => {
    const workspace = temp("loopforge-state-root-");
    assert.throws(
      () => resolveStateDirectory(workspace, "../outside"),
      /leaves the workspace/,
    );
  });

  it("rejects a symlink or junction that resolves outside the workspace", () => {
    const workspace = temp("loopforge-state-root-");
    const outside = temp("loopforge-state-outside-");
    mkdirSync(join(workspace, ".loopforge"), { recursive: true });
    symlinkSync(outside, join(workspace, ".loopforge", "state"), "junction");

    assert.throws(
      () => resolveStateDirectory(workspace, ".loopforge/state"),
      /resolves outside the workspace/,
    );
  });

  it("does not rewrite identical rendered content", () => {
    const workspace = temp("loopforge-state-write-");
    process.chdir(workspace);
    setPolicyForTest({
      ...DEFAULT_POLICY,
      state_file: { enabled: true, directory: ".state" },
    });

    writeStateFile("loop-a", "# State\n");
    const target = join(workspace, ".state", "loop-a-state.md");
    const first = statSync(target, { bigint: true }).mtimeNs;

    // If the implementation rewrote the file, its mtime would advance.
    const until = Date.now() + 25;
    while (Date.now() < until) { /* let the clock move */ }
    writeStateFile("loop-a", "# State\n");
    assert.equal(
      statSync(target, { bigint: true }).mtimeNs,
      first,
      "identical content must not be rewritten",
    );

    writeStateFile("loop-a", "# Changed\n");
    assert.notEqual(
      statSync(target, { bigint: true }).mtimeNs,
      first,
      "changed content is written",
    );
  });
});

describe("v4.1.7 — the state file is published after the save and repaired on resume", () => {
  const tempDirs: string[] = [];
  const originalCwd = process.cwd();

  afterEach(() => {
    process.chdir(originalCwd);
    resetPolicy();
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function workspace(): string {
    const dir = mkdtempSync(join(tmpdir(), "loopforge-state-life-"));
    tempDirs.push(dir);
    process.chdir(dir);
    return dir;
  }

  function continuing() {
    return evaluationFor({ decision: "continue" });
  }

  it("start publishes the state file after the save, and a deleted file is republished with the same handle", async () => {
    workspace();
    setPolicyForTest({
      ...DEFAULT_POLICY,
      state_file: { enabled: true, directory: ".state" },
    });
    const store = new MemoryLoopStore();
    const mgr = new SessionManager(store);
    try {
      const started = await mgr.create({ task: "state lifecycle", loopId: "state-life" });
      const target = join(process.cwd(), ".state", "state-life-state.md");
      assert.ok(existsSync(target), "start publishes the derived file after the save");
      const first = readFileSync(target, "utf8");
      const declared = declaredStateHash(first);
      assert.ok(declared && declared.length === 64, "the preamble declares the full hash");
      const session = mgr.get(started.sessionId)!;
      assert.equal(declared, session.roundSnapshot?.promptArtifact?.stateHash);

      rmSync(target);
      const resumed = await mgr.resume("state-life");
      assert.equal(resumed?.prompt, started.prompt, "the same held prompt is redelivered");
      assert.deepEqual(resumed?.submissionHandle, started.submissionHandle,
        "the handle is unchanged");
      const republished = readFileSync(target, "utf8");
      assert.equal(declaredStateHash(republished), declared,
        "the repaired file declares the same state hash");
    } finally {
      mgr.close();
    }
  });

  it("a stale file is repaired without changing the handle", async () => {
    workspace();
    setPolicyForTest({
      ...DEFAULT_POLICY,
      state_file: { enabled: true, directory: ".state" },
    });
    const store = new MemoryLoopStore();
    const mgr = new SessionManager(store);
    try {
      const started = await mgr.create({ task: "state stale", loopId: "state-stale" });
      const target = join(process.cwd(), ".state", "state-stale-state.md");
      const original = readFileSync(target, "utf8");
      writeFileSync(
        target,
        "> stale\nState hash: `" + "a".repeat(64) + "`\n",
        "utf8",
      );
      const resumed = await mgr.resume("state-stale");
      assert.deepEqual(resumed?.submissionHandle, started.submissionHandle);
      assert.equal(readFileSync(target, "utf8"), original,
        "the repaired content is the original derived view");
    } finally {
      mgr.close();
    }
  });

  it("repairs a modified body even with the correct state hash and switches to inline when disabled", async () => {
    workspace();
    setPolicyForTest({ ...DEFAULT_POLICY, state_file: { enabled: true, directory: ".state" } });
    const mgr = new SessionManager(new MemoryLoopStore());
    const loopId = "state-content";
    try {
      const started = await mgr.create({ loopId, task: "Repair the state body" });
      const path = join(".state", loopId + "-state.md");
      const expected = readFileSync(path, "utf8");
      writeFileSync(path, expected + "\nInjected text\n");
      const repaired = await mgr.resume(loopId);
      assert.deepEqual(repaired?.submissionHandle, started.submissionHandle);
      assert.equal(readFileSync(path, "utf8"), expected);
      getPolicy().state_file.enabled = false;
      rmSync(path);
      const inline = await mgr.resume(loopId);
      assert.ok(inline?.prompt);
      assert.ok(!inline.prompt.includes(loopId + "-state.md"));
      assert.notDeepEqual(inline.submissionHandle, started.submissionHandle);
      assert.equal(inline.round, started.round);
      assert.equal(existsSync(path), false);
    } finally {
      mgr.close();
    }
  });

  it("a changed compile input (state directory) recompiles with a new handle", async () => {
    workspace();
    setPolicyForTest({
      ...DEFAULT_POLICY,
      state_file: { enabled: true, directory: ".state" },
    });
    const store = new MemoryLoopStore();
    const mgr = new SessionManager(store);
    try {
      const started = await mgr.create({ task: "state moved", loopId: "state-moved" });
      getPolicy().state_file.directory = ".moved-state";
      const resumed = await mgr.resume("state-moved");
      assert.ok(resumed?.prompt, "a non-reproducible held prompt is recompiled");
      assert.match(resumed.prompt, /New conversation/);
      assert.match(resumed.prompt, /Initial operator task/);
      assert.notDeepEqual(resumed?.submissionHandle, started.submissionHandle,
        "the recompiled prompt carries a new handle");
      const target = join(process.cwd(), ".moved-state", "state-moved-state.md");
      assert.ok(existsSync(target), "the new directory receives the file");
      const session = mgr.get(String(resumed!.sessionId))!;
      assert.equal(
        declaredStateHash(readFileSync(target, "utf8")),
        session.roundSnapshot?.promptArtifact?.stateHash,
        "the new file matches the recompiled artifact",
      );
    } finally {
      mgr.close();
    }
  });

  it("an inline-fallback held prompt is redelivered unchanged", async () => {
    const root = workspace();
    setPolicyForTest({
      ...DEFAULT_POLICY,
      state_file: { enabled: true, directory: ".state" },
    });
    const store = new MemoryLoopStore();
    const mgr = new SessionManager(store);
    try {
      const started = await mgr.create({ task: "state inline", loopId: "state-inline" });
      const stateDir = join(root, ".state");
      rmSync(stateDir, { recursive: true, force: true });
      writeFileSync(stateDir, "not a directory", "utf8");
      const advanced = await advanceWithHeld(mgr, started.sessionId, continuing());
      assert.ok(advanced.submissionHandle, "the inline fallback carries a handle");
      const inlinePrompt = String(advanced.prompt);
      assert.ok(!inlinePrompt.includes("📄 State file:"),
        "the inline prompt carries no file reference");
      const resumed = await mgr.resume("state-inline");
      assert.equal(resumed?.prompt, inlinePrompt,
        "the inline prompt is reproduced and redelivered as-is");
      assert.deepEqual(resumed?.submissionHandle, advanced.submissionHandle);
    } finally {
      mgr.close();
    }
  });

  it("with the state file disabled nothing is written and resume is a no-op", async () => {
    workspace();
    setPolicyForTest({
      ...DEFAULT_POLICY,
      state_file: { enabled: false, directory: ".state" },
    });
    const store = new MemoryLoopStore();
    const mgr = new SessionManager(store);
    try {
      const started = await mgr.create({ task: "state off", loopId: "state-off" });
      assert.equal(existsSync(join(process.cwd(), ".state")), false,
        "no derived file is produced");
      const resumed = await mgr.resume("state-off");
      assert.deepEqual(resumed?.submissionHandle, started.submissionHandle);
      assert.equal(resumed?.prompt, started.prompt);
    } finally {
      mgr.close();
    }
  });

  it("a failed save publishes nothing: the old derived file stays current", async () => {
    workspace();
    setPolicyForTest({
      ...DEFAULT_POLICY,
      state_file: { enabled: true, directory: ".state" },
    });
    class FailingSessionStore extends VaultSessionStateStore {
      fail = false;
      override save(
        entry: Parameters<VaultSessionStateStore["save"]>[0],
        options: Parameters<VaultSessionStateStore["save"]>[1],
      ): void {
        if (this.fail) throw new Error("injected save failure");
        super.save(entry, options);
      }
    }
    const store = new MemoryLoopStore();
    const sessionStore = new FailingSessionStore(store);
    const mgr = new SessionManager(store, sessionStore);
    try {
      const started = await mgr.create({ task: "state save fail", loopId: "state-save-fail" });
      const target = join(process.cwd(), ".state", "state-save-fail-state.md");
      const before = readFileSync(target, "utf8");
      sessionStore.fail = true;
      const result = await mgr.recompileHeld(
        started.submissionHandle,
        "a new instruction that must not be published",
      );
      assert.equal(result.prompt, null, "the save failure stalls the recompile");
      assert.equal(readFileSync(target, "utf8"), before,
        "the derived file still belongs to the saved held prompt");
      assert.deepEqual(mgr.getSubmissionHandle(started.sessionId), started.submissionHandle,
        "the held handle is unchanged");
    } finally {
      sessionStore.fail = false;
      mgr.close();
    }
  });

  it("never delivers a dangling reference when publication and the inline save both fail", async () => {
    workspace();
    setPolicyForTest({ ...DEFAULT_POLICY, state_file: { enabled: true, directory: ".state" } });
    class FailSecondSave extends VaultSessionStateStore {
      saves = 0;
      override save(...args: Parameters<VaultSessionStateStore["save"]>): void {
        if (++this.saves === 2) throw new Error("inline save failed");
        super.save(...args);
      }
    }
    const store = new MemoryLoopStore();
    const mgr = new SessionManager(store, new FailSecondSave(store));
    const loopId = "state-double-failure";
    try {
      writeFileSync(".state", "occupied");
      await assert.rejects(mgr.create({ task: "Repair on resume", loopId }), /loopforge_resume/);
      assert.deepEqual(store.listRoundDocuments(loopId), []);
      assert.ok(store.readSession(loopId));
      rmSync(".state");
      const resumed = await mgr.resume(loopId);
      assert.ok(resumed?.prompt && resumed.submissionHandle);
      assert.equal(resumed.round, 1);
      assert.ok(existsSync(join(".state", loopId + "-state.md")));
    } finally {
      mgr.close();
    }
  });

  it("concurrent starts publish only the winner's state file", async () => {
    const root = workspace();
    setPolicyForTest({
      ...DEFAULT_POLICY,
      state_file: { enabled: true, directory: ".state" },
    });
    const a = new SessionManager(new FileLoopStore(join(root, "vault")));
    const b = new SessionManager(new FileLoopStore(join(root, "vault")));
    try {
      const results = await Promise.allSettled([
        a.create({ task: "concurrent A", loopId: "state-race" }),
        b.create({ task: "concurrent B", loopId: "state-race" }),
      ]);
      const winners = results.filter((item): item is PromiseFulfilledResult<Awaited<ReturnType<SessionManager["create"]>>> =>
        item.status === "fulfilled");
      assert.equal(winners.length, 1, "exactly one start wins");
      const winner = winners[0]!.value;
      const target = join(root, ".state", "state-race-state.md");
      assert.ok(existsSync(target), "only the winner's publication runs");
      const owner = a.get(winner.sessionId) ? a : b;
      const declared = (owner.getSourceView("state-race", "current", { select: "task" }).items as
        { task: import("../protocol.js").TaskDeclaration }[])[0]!.task;
      const file = readFileSync(target, "utf8");
      assert.equal(file.split(declared.initial.task).length, 2);
      assert.ok(file.includes(declared.revision));
      const winnerSession = owner.get(winner.sessionId)!;
      assert.equal(
        declaredStateHash(readFileSync(target, "utf8")),
        winnerSession.roundSnapshot?.promptArtifact?.stateHash,
        "the file belongs to the winner",
      );
    } finally {
      a.close();
      b.close();
    }
  });
});
