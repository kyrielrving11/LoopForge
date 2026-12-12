import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { ChildProcess, spawn, spawnSync } from "node:child_process";
import { readFileSync, readdirSync, renameSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface, Interface } from "node:readline";
import { randomUUID } from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";
import { readOnlyRollbacks } from "../committed-round.js";
import { FileLoopStore } from "../loop-store.js";
import { markerFailingCommand, writeCommandEvidencePolicy } from "./_helpers.js";

interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: number;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}

const CLI_PATH = resolve(dirname(fileURLToPath(import.meta.url)), "..", "cli.js");
const CRASH_HOOK_URL = pathToFileURL(
  resolve(dirname(fileURLToPath(import.meta.url)), "crash-hook.js"),
).href;
const cleanup: string[] = [];

afterEach(() => {
  while (cleanup.length > 0) rmSync(cleanup.pop()!, { recursive: true, force: true });
});

class McpProcess {
  private readonly proc: ChildProcess;
  private readonly rl: Interface;
  private readonly pending = new Map<number, {
    resolve: (response: JsonRpcResponse) => void;
    reject: (error: Error) => void;
  }>();
  private nextId = 1;
  readonly exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;

  constructor(cwd: string, crashMode?: string) {
    const nodeOptions = [process.env.NODE_OPTIONS, `--import=${CRASH_HOOK_URL}`]
      .filter(Boolean)
      .join(" ");
    this.proc = spawn(process.execPath, [CLI_PATH, "mcp"], {
      cwd,
      stdio: ["pipe", "pipe", "pipe"],
      env: {
        ...process.env,
        NODE_OPTIONS: nodeOptions,
        ...(crashMode ? { LOOPFORGE_CRASH_MODE: crashMode } : {}),
      },
    });
    this.exited = new Promise((resolve) => {
      this.proc.once("exit", (code, signal) => resolve({ code, signal }));
    });
    this.proc.once("exit", (code, signal) => {
      for (const pending of this.pending.values()) {
        pending.reject(new Error(`MCP process exited (${code ?? signal})`));
      }
      this.pending.clear();
    });
    this.rl = createInterface({ input: this.proc.stdout! });
    this.rl.on("line", (line) => {
      try {
        const response = JSON.parse(line) as JsonRpcResponse;
        const pending = this.pending.get(response.id);
        if (!pending) return;
        this.pending.delete(response.id);
        pending.resolve(response);
      } catch {
        // Ignore non-JSON diagnostics on stdout.
      }
    });
  }

  async call(method: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Timed out waiting for ${method}`));
      }, 60_000);
      this.pending.set(id, {
        resolve: (response) => {
          clearTimeout(timer);
          if (response.error) reject(new Error(response.error.message));
          else resolve(response.result ?? {});
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
      this.proc.stdin!.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  }

  async tool(name: string, args: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    const response = await this.call("tools/call", { name, arguments: args });
    if (response.structuredContent && typeof response.structuredContent === "object") {
      return response.structuredContent as Record<string, unknown>;
    }
    const content = (response.content as Array<Record<string, unknown>> | undefined) ?? [];
    for (const item of content) {
      if (typeof item.text !== "string") continue;
      try {
        const result = JSON.parse(item.text) as Record<string, unknown>;
        if (content.length === 2 && item === content[1]) result.prompt = content[0].text;
        return result;
      } catch {
        // Tool results may also include a human-readable prompt block.
      }
    }
    return response;
  }

  async close(): Promise<void> {
    this.rl.close();
    if (this.proc.exitCode === null && this.proc.signalCode === null) this.proc.kill();
    await this.exited;
  }
}

function git(cwd: string, args: string[]): void {
  const result = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "LoopForge experiment",
      GIT_AUTHOR_EMAIL: "experiment@example.invalid",
      GIT_COMMITTER_NAME: "LoopForge experiment",
      GIT_COMMITTER_EMAIL: "experiment@example.invalid",
    },
  });
  assert.equal(result.status, 0, result.stderr);
}

async function initialize(client: McpProcess): Promise<void> {
  await client.call("initialize", {
    protocolVersion: "2024-11-05",
    capabilities: {},
    clientInfo: { name: "crash-experiment", version: "1" },
  });
}

const evaluation = {
  outcome: "partial",
  output_summary: "Crash-recovery experiment round.",
  should_continue: true,
  next_context: "same_invocation",
  memory_patch: { upsert: [], remove: [] },
};

async function crashAt(mode: "before-round-rename" | "after-round-rename" | "before-session" | "after-session") {
  const root = mkdtempSync(join(tmpdir(), `loopforge-crash-${randomUUID()}-`));
  cleanup.push(root);
  writeCommandEvidencePolicy(root, {
    commands: [markerFailingCommand(join(root, ".never-fail"))],
  });
  writeFileSync(join(root, ".gitignore"), ".loopforge/\n");
  git(root, ["init"]);
  git(root, ["add", ".gitignore"]);
  git(root, ["commit", "-m", "experiment baseline"]);

  const loopId = `crash-${mode}-${randomUUID()}`;
  const store = new FileLoopStore(join(root, ".loopforge"));
  const crashing = new McpProcess(root, mode);
  try {
    await initialize(crashing);
    const started = await crashing.tool("loopforge_start", {
      task: "Validate process crash recovery.",
      loopId,
      maxRounds: 3,
    });
    assert.ok(started.submissionHandle, JSON.stringify(started));
    const originalPrompt = started.prompt;
    assert.ok(originalPrompt);
    const originalHandle = started.submissionHandle;
    await assert.rejects(crashing.tool("loopforge_next", {
      submissionHandle: originalHandle,
      evaluation,
    }));
    const exit = await crashing.exited;
    assert.deepEqual(exit, { code: 86, signal: null });
    return { root, loopId, store, originalPrompt, originalHandle };
  } finally {
    await crashing.close();
  }
}

describe("real MCP process crash recovery", () => {
  it("a crash before the round rename leaves no committed feedback and resumes the same round", async () => {
    const { root, loopId, store, originalPrompt, originalHandle } =
      await crashAt("before-round-rename");
    assert.equal(store.readRound(loopId, 1), null,
      "the temp document is not a committed round");

    const resumedProcess = new McpProcess(root);
    try {
      await initialize(resumedProcess);
      const resumed = await resumedProcess.tool("loopforge_resume", { loopId });
      assert.equal(resumed.round, 1);
      assert.equal(resumed.prompt, originalPrompt);
      assert.deepEqual(resumed.submissionHandle, originalHandle);
      assert.equal(store.readRound(loopId, 1), null);

      const advanced = await resumedProcess.tool("loopforge_next", {
        submissionHandle: resumed.submissionHandle,
        evaluation,
      });
      assert.equal(advanced.round, 2);
      assert.ok(store.readRound(loopId, 1)?.feedback);
      assert.equal(store.listRoundSequences(loopId).length, 1);
    } finally {
      await resumedProcess.close();
    }
  });

  for (const mode of ["after-round-rename", "before-session", "after-session"] as const) {
    it(mode + " replays the commit once and rejects the old handle", async () => {
      const { root, loopId, store, originalHandle } = await crashAt(mode);
      const committed = store.readRound(loopId, 1)?.feedback;
      assert.ok(committed, "the round document was atomically published before process exit");
      assert.equal(store.listRoundSequences(loopId).length, 1);

      const resumedProcess = new McpProcess(root);
      try {
        await initialize(resumedProcess);
        const resumed = await resumedProcess.tool("loopforge_resume", { loopId });
        assert.equal(resumed.round, 2,
          "resume reconciles the committed round and prepares exactly the next round");
        assert.equal(store.listRoundSequences(loopId).length, 1);
        assert.equal(store.readRound(loopId, 2), null,
          "preparing round 2 does not commit it");

        const stale = await resumedProcess.tool("loopforge_next", {
          submissionHandle: originalHandle,
          evaluation,
        });
        assert.equal(stale.round, 2);
        assert.deepEqual(stale.submissionHandle, resumed.submissionHandle);
        assert.equal(store.listRoundSequences(loopId).length, 1);
        assert.equal(store.readRound(loopId, 1)?.feedback?.task_id, committed.task_id);
        assert.equal(store.readRound(loopId, 2), null);
      } finally {
        await resumedProcess.close();
      }
    });
  }
});

describe("committed recovery survives process exit", () => {
  for (const mode of ["before-work", "after-work", "before-index", "after-index"]) {
    it(mode + " preserves unknown writes and retries exactly one directive", async () => {
      const root = mkdtempSync(join(tmpdir(), "lf-interrupt-"));
      const quarantine = mkdtempSync(join(tmpdir(), "lf-isolate-"));
      cleanup.push(root, quarantine);
      writeCommandEvidencePolicy(root, { commands: [] });
      const loopId = "interrupt";
      const store = new FileLoopStore(join(root, ".loopforge"));
      const a = join(root, "a.txt");
      const b = join(root, "b.txt");
      writeFileSync(join(root, ".gitignore"), ".loopforge/\n");
      writeFileSync(a, "original");
      writeFileSync(b, "original");
      git(root, ["init", "-q"]);
      git(root, ["add", "."]);
      git(root, ["commit", "-qm", "base"]);
      const child = new McpProcess(root, mode);
      try {
        await initialize(child);
        const start = await child.tool("loopforge_start", { loopId, task: "restore", maxRounds: 3 });
        const point = await child.tool("loopforge_checkpoint", { submissionHandle: start.submissionHandle });
        assert.ok(point.checkpointId, JSON.stringify(point));
        writeFileSync(a, "staged");
        git(root, ["add", "a.txt"]);
        writeFileSync(a, "abandoned");
        writeFileSync(b, "abandoned");
        await assert.rejects(child.tool("loopforge_next", {
          submissionHandle: start.submissionHandle,
          recovery: { target_checkpoint_id: point.checkpointId, reason: "interrupt", memory_patch: {} },
        }), /MCP process exited/);
        assert.equal((await child.exited).code, 86);
      } finally { await child.close(); }

      const directives = () => readOnlyRollbacks(store.listEntries(loopId)).map(view => view.recovery);
      const committed = directives();
      assert.equal(committed.length, 1);
      assert.ok(committed[0]?.transaction_id);
      // The child has exited. Simulate the end of its workspace lease without
      // sleeping 30s per case. The new process must still reclaim the lock.
      const ownerPath = join(root, ".loopforge", "workspace.lock", "owner.json");
      const owner = JSON.parse(readFileSync(ownerPath, "utf8"));
      writeFileSync(ownerPath, JSON.stringify({ ...owner, expiresAt: Date.now() - 1 }));
      assert.equal(readFileSync(a, "utf8"), mode === "before-work" ? "abandoned" : "original");
      assert.equal(readFileSync(b, "utf8"), mode.endsWith("work") ? "abandoned" : "original");
      const staged = () => spawnSync("git", ["show", ":a.txt"], { cwd: root, encoding: "utf8" }).stdout;
      assert.equal(staged(), mode === "after-index" ? "original" : "staged");
      const restarted = new McpProcess(root);
      try {
        await initialize(restarted);
        const resume = () => restarted.tool("loopforge_resume", { loopId });
        if (mode.startsWith("before")) {
          const path = mode === "before-index" ? join(root, ".git", "index.lock")
            : join(root, readdirSync(root).find(p => p.startsWith("a.txt.lf-restore-"))!);
          const orphan = readFileSync(path);
          const blocked = await resume();
          assert.ok(!blocked.prompt, JSON.stringify(blocked));
          assert.match(JSON.stringify(blocked), /stalled|restore_failed|recovery_unavailable/);
          assert.deepEqual(readFileSync(path), orphan);
          assert.deepEqual(directives(), committed);
          // Only the test operator can attribute these bytes to the dead child.
          renameSync(path, join(quarantine, "preserved"));
        }
        const redo = await resume();
        assert.ok(redo.prompt, JSON.stringify(redo));
        assert.equal(redo.contextReason, "recovery_redo");
        assert.equal(redo.round, 1);
        assert.equal(readFileSync(a, "utf8"), "original");
        assert.equal(readFileSync(b, "utf8"), "original");
        assert.equal(staged(), "original");
        assert.deepEqual(directives(), committed);
        const next = await restarted.tool("loopforge_next", { submissionHandle: redo.submissionHandle, evaluation });
        assert.equal(next.round, 2, JSON.stringify(next));
        assert.deepEqual(directives(), committed);
      } finally { await restarted.close(); }
    });
  }
});
