/** End-to-end MCP integration test.
 *
 * Spawns a real loopforge mcp server subprocess and drives a complete
 * multi-round loop lifecycle through JSON-RPC over stdio:
 *
 *   start → next(accept) → next(reject) → next(accept after retry)
 *   → pause → resume → next(completed) → status → replay → health
 *
 * Each tool call is verified against the structured output schema.
 * This is the definitive "does it work end-to-end" test.
 */

import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { ChildProcess, execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import { SessionManager } from "../mcp/session.js";
import { DEFAULT_POLICY, resetPolicy, setPolicyForTest } from "../policy.js";
import { testCommandProvider } from "./_helpers.js";
import { FileLoopStore } from "../loop-store.js";
import type { RoundTransactionSnapshot } from "../round-transaction.js";
import { join, resolve, dirname } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { createInterface, Interface } from "node:readline";
import {
  writeCommandEvidencePolicy,
  markerFailingCommand,
} from "./_helpers.js";
import { fileURLToPath } from "node:url";

// ── MCP stdio client ─────────────────────────────────────────────────────────

interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: number;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}

/** Absolute path to the compiled CLI entry point. */
const CLI_PATH = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "cli.js",
);

/** v4.1.2: the e2e fixtures predate the required contract fields; a test
 *  submission is contract-valid unless it explicitly overrides a field. */
function withRequiredContractArgs(
  name: string,
  args: Record<string, unknown>,
): Record<string, unknown> {
  if (name !== "loopforge_next") return args;
  let out = args;
  const evaluation = args.evaluation;
  if (evaluation && typeof evaluation === "object" && !Array.isArray(evaluation)) {
    const raw = { ...(evaluation as Record<string, unknown>) };
    if (!("memory_patch" in raw)) raw.memory_patch = { upsert: [], remove: [] };
    if (raw.decision === "continue" && !("next_context" in raw)) {
      raw.next_context = "same_invocation";
    }
    out = { ...out, evaluation: raw };
  }
  const recovery = args.recovery;
  if (recovery && typeof recovery === "object" && !Array.isArray(recovery)) {
    const raw = { ...(recovery as Record<string, unknown>) };
    if (!("memory_patch" in raw)) {
      out = { ...out, recovery: { ...raw, memory_patch: {} } };
    }
  }
  return out;
}

class McpClient {
  private proc: ChildProcess;
  private rl: Interface;
  private pending = new Map<number, {
    resolve: (value: JsonRpcResponse) => void;
    reject: (error: Error) => void;
  }>();
  private nextId = 1;
  private stderr = "";

  constructor(storeDir: string) {
    mkdirSync(storeDir, { recursive: true });
    this.proc = spawn(
      process.execPath,
      [CLI_PATH, "mcp"],
      {
        cwd: storeDir,
        stdio: ["pipe", "pipe", "pipe"],
        env: { ...process.env },
      },
    );
    this.proc.stderr?.on("data", (chunk: Buffer) => {
      this.stderr += chunk.toString("utf8");
    });
    this.proc.once("exit", (code) => {
      for (const [, pending] of this.pending) {
        pending.reject(new Error(`Server exited with code ${code}: ${this.stderr.slice(-500)}`));
      }
      this.pending.clear();
    });
    this.rl = createInterface({ input: this.proc.stdout! });
    this.rl.on("line", (line: string) => {
      try {
        const parsed = JSON.parse(line) as JsonRpcResponse;
        const pending = this.pending.get(parsed.id);
        if (pending) {
          this.pending.delete(parsed.id);
          pending.resolve(parsed);
        }
      } catch {
        // Ignore non-JSON lines.
      }
    });
  }

  /** Send a JSON-RPC request and wait for the response. */
  async call(method: string, params?: Record<string, unknown>): Promise<Record<string, unknown>> {
    const id = this.nextId++;
    const request = JSON.stringify({
      jsonrpc: "2.0",
      id,
      method,
      params: params ?? {},
    });
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Request ${method} timed out after 15s`));
      }, 15_000);
      this.pending.set(id, {
        resolve: (response: JsonRpcResponse) => {
          clearTimeout(timer);
          if (response.error) {
            reject(new Error(
              `JSON-RPC error ${response.error.code}: ${response.error.message}`,
            ));
            return;
          }
          resolve((response.result ?? {}) as Record<string, unknown>);
        },
        reject: (error: Error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
      this.proc.stdin!.write(request + "\n");
    });
  }

  /** Call a LoopForge tool by name. */
  async tool(name: string, args: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    const result = await this.call("tools/call", {
      name,
      arguments: withRequiredContractArgs(name, args),
    });
    // Extract structured content from MCP tool result envelope.
    if (result.structuredContent && typeof result.structuredContent === "object") {
      return result.structuredContent as Record<string, unknown>;
    }
    if (result.content && Array.isArray(result.content)) {
      let prompt: string | undefined;
      for (const item of result.content) {
        const text = (item as Record<string, unknown>).text;
        if (typeof text === "string") {
          try {
            const parsed = JSON.parse(text) as Record<string, unknown>;
            return prompt && parsed.prompt === undefined ? { ...parsed, prompt } : parsed;
          } catch {
            prompt ??= text;
          }
        }
      }
    }
    return result;
  }

  getStderr(): string { return this.stderr; }

  async shutdown(): Promise<void> {
    if (this.proc.exitCode !== null || this.proc.signalCode !== null) return;
    const closed = once(this.proc, "close");
    this.proc.stdin!.end();
    await closed;
  }

  close(): void {
    this.rl.close();
    this.proc.stdin?.end();
    this.proc.kill();
  }
}

// ── Test ─────────────────────────────────────────────────────────────────────

it("B2: trusted revisions, a long held fold and changes survive a cold MCP start and commit", async () => {
  const partsById = { X: "保留本地校验。", Y: "允许发送报告。" };
  const original = `  ${partsById.X}\r\n${partsById.Y}  `;
  const withdrawal = "撤回报告发送许可。";
  const note = { id: "validation", text: "还需检查第二组记录。" };
  const cwd = mkdtempSync(join(tmpdir(), "loopforge-b1-"));
  const loopId = "held-input";
  const root = join(cwd, ".loopforge");
  const store = new FileLoopStore(root);
  const command = { ...testCommandProvider(), phase: "both" as const, name: "import-17" };
  resetPolicy();
  setPolicyForTest({ ...DEFAULT_POLICY,
    state_file: { ...DEFAULT_POLICY.state_file, enabled: false },
    evidence: { ...DEFAULT_POLICY.evidence, providers: [], commands: [command] },
  });
  const manager = new SessionManager(store);
  let client: McpClient | undefined;
  try {
    const requestId = "validation-job";
    const sourceKey = { source: "test", messageId: "original", revision: "1" };
    const start = await manager.create({ loopId, task: "校验两组记录。" });
    const parts = Object.entries(partsById).map(([id, text]) => {
      const start = original.indexOf(text);
      return { id, start, end: start + text.length };
    });
    const a = await manager.receiveInput(start.submissionHandle, {
      original, sourceKey, requestId, parts, relation: { kind: "new" },
    });
    assert.equal(a.incoming?.status, "stored");
    const before = (manager.getSourceView(loopId, "current", { select: "restore" }).items as Record<string, unknown>[])[0]!;
    const obs = (before.observations as { ref: string; commandId: string; exitCode: number }[])[0]!;
    assert.equal(obs.commandId, command.name);
    assert.equal(obs.exitCode, 0);
    const dream = await manager.dream(a.submissionHandle,
      { upsert: [{ ...note, sources: [obs.ref, a.incoming!.localRef!] }],
        watch: [{ id: "updates", op: "bind", on: "revision", ref: a.incoming!.localRef!, memoryId: note.id }],
      }, "effect");
    assert.equal(dream.dream?.applied, true);
    const b = await manager.receiveInput(dream.submissionHandle, {
      original: withdrawal, sourceKey: { ...sourceKey, messageId: "withdrawal" },
      requestId, relation: { kind: "withdraw", target: sourceKey,
        range: { partIds: ["Y"] } },
    });
    assert.equal(b.incoming?.status, "stored");
    assert.ok(b.prompt?.includes(partsById.X));
    assert.ok(!b.prompt?.includes(partsById.Y));
    assert.ok(b.prompt?.includes(withdrawal));
    let handle = b.submissionHandle;
    for (let i = 0; i < 12; i++) {
      const updated = await manager.dream(handle, { upsert: [{ id: "pending", text: "revision-" + i }] });
      assert.equal(updated.dream?.applied, true);
      handle = updated.submissionHandle;
    }
    manager.pause(start.sessionId);
    manager.close();
    client = new McpClient(cwd);
    await client.call("initialize", { protocolVersion: "2024-11-05" });
    const resumed = await client.tool("loopforge_resume", { loopId });
    assert.equal(typeof resumed.deliveryRef, "string");
    assert.equal(resumed.round, 1);
    assert.ok(String(resumed.prompt).includes(partsById.X));
    const session = store.readSession(loopId);
    const read = (view: string, extra = {}) => client!.tool("loopforge_status", { loopId, view, ...extra });
    const help = await client.tool("loopforge_status", { view: "help" });
    assert.deepEqual(help.topics, ["memory", "opening", "inputs", "compare"]);
    for (const topic of help.topics as string[]) {
      const result = await client.tool("loopforge_status", { view: "help", topic });
      assert.equal(result.ok, true);
      assert.equal(result.topic, topic);
      assert.ok((result.guide as Record<string, unknown>).example);
      assert.doesNotMatch(JSON.stringify(result), /submissionHandle|revision-11/);
    }
    const currentPage = await read("current");
    const current = (currentPage.items as Record<string, unknown>[])[0]!;
    assert.equal(currentPage.view, "current");
    assert.equal(current.heldId, before.heldId);
    assert.equal(current.attempt, before.attempt);
    assert.equal(current.committedThrough, 0);
    const focus = await read("current", { select: "focus" });
    assert.equal(focus.purpose, "read");
    assert.equal(focus.snapshotRef, currentPage.snapshotRef);
    const located = (focus.items as { work: { read: { initial: Record<string, unknown> };
      active: { partId: string }[]; forOrientationOnly: boolean } }[])[0].work;
    assert.equal(located.forOrientationOnly, true);
    assert.deepEqual(located.active.map(p => p.partId), ["X"]);
    const initial = await client.tool("loopforge_status", located.read.initial);
    assert.equal((initial.items as { task: string }[])[0].task, "校验两组记录。");
    assert.equal(initial.snapshotRef, currentPage.snapshotRef);
    assert.equal(currentPage.purpose, "read");
    assert.doesNotMatch(JSON.stringify(currentPage), /校验两组记录|acceptance|observations/);
    const full = await read("current", { select: "restore" });
    assert.equal(full.purpose, "restore");
    assert.equal(full.snapshotRef, currentPage.snapshotRef);
    assert.match(JSON.stringify(full), /校验两组记录/);
    const inputsPage = await read("inputs");
    const inputs = (inputsPage.items as Record<string, unknown>[])[0]!;
    assert.deepEqual((inputs.active as {partId:string}[]).map(p => p.partId), ["X"]);
    assert.deepEqual((inputs.retired as {partId:string}[]).map(p => p.partId), ["Y"]);
    const exact = await read("inputs", { select: "read", refs: [b.incoming!.localRef, a.incoming!.localRef] });
    assert.deepEqual((exact.items as {original:string}[]).map(i => i.original), [withdrawal, original]);
    const directory = await read("memory", { search: note.id });
    assert.deepEqual(directory.readCurrentExample, { loopId, view: "memory", memoryIds: [note.id] });
    const preview = await read("memory", { search: "第二组" });
    const hit = (preview.items as { excerpt: string; versionRef: string }[])[0]!;
    assert.equal(hit.excerpt, note.text);
    assert.equal(hit.versionRef, (directory.items as { versionRef: string }[])[0]!.versionRef);
    const badRead = await read("memory", { section: "all", memoryIds: [note.id] });
    const error = badRead.error as { code: string; message: string; retryable: boolean; details: unknown };
    assert.equal(error.code, "invalid_argument");
    assert.equal(error.retryable, true);
    assert.deepEqual(error.details, { retry: "change_parameters" });
    assert.match(error.message, /omit section.*current text.*section=revisions/);
    assert.equal(badRead.items, undefined);
    const memory = await client.tool("loopforge_status", directory.readCurrentExample as Record<string, unknown>);
    assert.equal((memory.items as { text: string }[])[0]!.text, note.text);
    const detail = await read("memory", { memoryIds: [note.id], versionRef: hit.versionRef });
    const linked = (detail.items as { entry: unknown; basis: unknown[]; held: boolean }[])[0]!;
    assert.deepEqual(linked.entry, { ...note, round: 1 });
    assert.equal(linked.held, true);
    assert.deepEqual(linked.basis, [obs, { ref: a.incoming!.localRef, kind: "input" }]);
    const history = await read("history");
    assert.deepEqual(history.items, []);
    for (const view of [inputsPage, exact, memory, history]) assert.equal(view.snapshotRef, currentPage.snapshotRef);
    assert.deepEqual(store.readSession(loopId), session, "views did not save or renew the lease");
    assert.deepEqual(store.listRoundDocuments(loopId), []);
    const denied = await read("inputs", { select: "read", refs: ["another-loop/u1"] });
    assert.equal((denied.error as {code: string}).code, "source_unavailable");
    const changeQuery = { section: "changes", watchId: "updates" };
    const changes = await read("memory", changeQuery);
    const [row] = changes.items as { change: string; through: string }[];
    assert.equal(row!.change, "withdraw");
    const page = await read("memory", { pageSize: 1 });
    assert.ok(page.nextCursor);
    const tail = await read("memory", { pageSize: 1, cursor: page.nextCursor });
    assert.equal(tail.coverage, "complete");
    assert.doesNotMatch(JSON.stringify(tail), /revision-11/);
    assert.deepEqual(store.readSession(loopId), session);
    const revised = await client.tool("loopforge_dream", {
      submissionHandle: resumed.submissionHandle, delivery: "effect",
      memory_patch: { remove: ["pending"], watch: [{ op: "seen", id: "updates", through: row!.through }] },
    });
    assert.equal(revised.ok, true);
    const expired = await read("memory", { pageSize: 1, cursor: page.nextCursor });
    assert.equal((expired.error as { code: string }).code, "cursor_expired");
    assert.deepEqual((await read("memory", changeQuery)).items, []);
    const next = await client.tool("loopforge_next", { submissionHandle: revised.submissionHandle,
      evaluation: { decision: "continue", next_context: "fresh_invocation", memory_patch: {
        show_next: [note.id], opening: { scope: "successor",
          items: [{ kind: "memory", memoryId: note.id }] },
      } } });
    assert.equal(next.round, 2);
    assert.equal(String(next.prompt).split(note.text).length, 2);
    const why = await read("explain", { section: "delivery", memoryIds: [note.id],
      deliveryRef: next.deliveryRef });
    assert.equal(why.view, "explain");
    const [reason] = why.items as { item: { reasons: string[] }; stage: string }[];
    assert.equal(reason!.stage, "compiled");
    assert.deepEqual(reason!.item.reasons, ["show_next", "opening"]);
    await assert.rejects(read("future_view"), /-32602/);
    const past = await read("memory", { section: "revisions", memoryIds: ["pending"] });
    assert.equal((past.items as unknown[]).length, 13);
    assert.equal((past.items as { removed: boolean }[]).at(-1)?.removed, true);
    const exactOld = await read("history", { refs: [obs.ref] });
    const [raw] = exactOld.items as Array<Record<string, unknown>>;
    const { stdoutExcerpt, stderrExcerpt, stdoutSha256, stderrSha256, ...summary } = raw!;
    assert.deepEqual(summary, obs);
    assert.equal(typeof stdoutExcerpt, "string");
    assert.equal(typeof stderrExcerpt, "string");
    assert.match(String(stdoutSha256), /^[0-9a-f]{64}$/);
    assert.match(String(stderrSha256), /^[0-9a-f]{64}$/);
  } finally {
    if (client) await client.shutdown();
    manager.close();
    resetPolicy();
    rmSync(cwd, { recursive: true, force: true });
  }
});

describe("MCP session takeover", () => {
  for (const withDream of [false, true]) {
    it(`A → B → A preserves the latest ${withDream ? "dream and checkpoint" : "checkpoint even with an unchanged handle"}`, async () => {
      const cwd = mkdtempSync(join(tmpdir(), "loopforge-takeover-"));
      const loopId = "takeover";
      const store = new FileLoopStore(join(cwd, ".loopforge"));
      const snapshot = () => store.readSession(loopId)!.entry.loop_lineage!
        .round_snapshot as RoundTransactionSnapshot;
      const clients: McpClient[] = [];
      const start = async () => {
        const client = new McpClient(cwd);
        clients.push(client);
        await client.call("initialize", { protocolVersion: "2024-11-05" });
        return client;
      };
      try {
        writeFileSync(join(cwd, ".gitignore"), ".loopforge/\n");
        writeFileSync(join(cwd, "notes.txt"), "one\n");
        for (const args of [
          ["init", "-q"], ["add", "."],
          ["-c", "user.name=Test", "-c", "user.email=test@example.invalid",
            "-c", "commit.gpgSign=false", "commit", "-qm", "baseline"],
        ]) execFileSync("git", args, { cwd, stdio: "pipe" });

        const a = await start();
        const original = await a.tool("loopforge_start", { task: "Review notes", loopId });
        await a.tool("loopforge_pause", { sessionId: original.sessionId });
        const b = await start();
        const resumed = await b.tool("loopforge_resume", { loopId });
        const latest = withDream ? await b.tool("loopforge_dream", {
          submissionHandle: resumed.submissionHandle,
          memory_patch: { upsert: [{ id: "format", text: "Keep newlines" }] },
        }) : resumed;
        await b.tool("loopforge_checkpoint", { submissionHandle: latest.submissionHandle });
        await b.tool("loopforge_pause", { sessionId: resumed.sessionId });
        await b.shutdown();
        const saved = snapshot();
        assert.equal(saved.checkpoints?.length, 1);
        assert.equal(saved.dreams.length, withDream ? 1 : 0);
        const git = saved.beforeEvidence.find((obs) => obs.kind === "git")!;
        assert.equal(typeof git.data.boundaryHash, "string");
        assert.equal("fingerprints" in git.data, false);
        const back = await a.tool("loopforge_resume", { loopId });
        assert.deepEqual(back.submissionHandle, latest.submissionHandle);
        assert.deepEqual(snapshot(), saved);
        assert.equal(store.readSession(loopId)!.entry.loop_lineage!.pause_reason, null);
        if (withDream) {
          const before = store.listEntries(loopId);
          const stale = await a.tool("loopforge_dream", {
            submissionHandle: original.submissionHandle, memory_patch: {},
          });
          assert.equal((stale.error as { code: string }).code, "submission_handle_mismatch");
          assert.deepEqual(store.listEntries(loopId), before);
        } else {
          assert.deepEqual(back.submissionHandle, original.submissionHandle);
        }
      } finally {
        await Promise.all(clients.map((client) => client.shutdown()));
        rmSync(cwd, { recursive: true, force: true, maxRetries: 3 });
      }
    });
  }
});

describe("E2E MCP lifecycle", () => {
  let client: McpClient;
  let storeDir: string;

  before(() => {
    storeDir = join(tmpdir(), `loopforge-e2e-${randomUUID()}`);
    // The CLI subprocess loads policy from its own cwd, so write the command
    // observation policy into the temporary workspace.
    // v4.0.6/v4.1.1: this suite exercises lifecycle/tool transport, not
    // Operator acceptance. The required command fails on demand (while the
    // marker file exists) to produce a genuine required-command rejection
    // without breaking the success stops around it.
    writeCommandEvidencePolicy(storeDir, {
      commands: [markerFailingCommand(join(storeDir, ".fail-verify"))],
    });
    client = new McpClient(storeDir);
  });

  after(() => {
    client.close();
    try { rmSync(storeDir, { recursive: true }); } catch { /* best effort */ }
  });

  it("initializes and lists tools", async () => {
    const init = await client.call("initialize", { protocolVersion: "2024-11-05" });
    assert.equal(init.protocolVersion, "2024-11-05");
    assert.ok(init.capabilities);

    const list = await client.call("tools/list");
    const tools = list.tools as Array<{ name: string }>;
    assert.ok(Array.isArray(tools), "tools must be an array");
    // v3.7.1: seven tools are always exposed; the two gate tools are
    // opt-in (policy.gate.enabled) and hidden by default.
    assert.ok(tools.length >= 7, `expected >=7 tools, got ${tools.length}`);
    const names = tools.map((t) => t.name);
    for (const expected of [
      "loopforge_start",
      "loopforge_next",
      "loopforge_checkpoint",
      "loopforge_status",
      "loopforge_stop",
      "loopforge_pause",
      "loopforge_replay",
      "loopforge_resume",
    ]) {
      assert.ok(names.includes(expected), `tool ${expected} must be registered`);
    }
    assert.ok(!names.includes("loopforge_gate_check"), "gate_check hidden by default");
    assert.ok(!names.includes("loopforge_gate_resolve"), "gate_resolve hidden by default");
  });

  // ── Round 1: Start ──────────────────────────────────────────────────────────

  let sessionId: string;
  let loopId: string;
  /** v4.0.0: the ONE held-round anchor, threaded through every next call. */
  let submissionHandle: unknown;

  it("round 1 — loopforge_start compiles the first prompt (L2)", async () => {
    const result = await client.tool("loopforge_start", {
      task: "Audit src/verification-gate.ts for correctness bugs. Fix confirmed issues. Preserve the public API.",
      constraints: [
        "Do not change the public API",
        "Do not introduce runtime dependencies",
        "Run npm test before claiming completion",
      ],
    });

    assert.ok(!result.error, `unexpected error: ${String(result.error)}`);
    assert.ok(typeof result.sessionId === "string" && result.sessionId.length > 0);
    assert.equal(result.round, 1);
    assert.equal(String(result.level).toUpperCase(), "L2");
    assert.ok(typeof result.prompt === "string" && result.prompt.length > 100);
    assert.ok(result.submissionHandle && typeof result.submissionHandle === "object");
    // v4.1.1: no per-round guidance projection; field semantics live in the
    // tool schema returned by tools/list.
    assert.equal("submission_guidance" in result, false,
      "start does not carry a per-round guidance projection");
    // Assign module-level variables BEFORE any assertion that could throw.
    sessionId = String(result.sessionId);
    submissionHandle = result.submissionHandle;
    // Extract loopId from the status query, which has a stable loopId field.
    const status = await client.tool("loopforge_status", { sessionId });
    loopId = String(status.loopId ?? "");
    assert.ok(loopId.length > 0, "loopId must be non-empty");
  });

  // ── Round 2: Successful work ────────────────────────────────────────────────

  it("round 2 — loopforge_next accepts honest work and advances", async () => {
    const result = await client.tool("loopforge_next", {
      submissionHandle,
      evaluation: {
        decision: "continue",
        output_summary:
          "Inspected verification-gate.ts. Found no correctness bugs in the main check functions. " +
          "Added cross-validation note for command evidence output.",
        execution_report: {
          files_changed: ["src/verification-gate.ts"],

          success_criteria_remaining: [
            "Fix any confirmed correctness bugs",
            "Preserve the public API",
          ],
        },
        // v3.9.1: a retired field must reach the RUNTIME and be diagnosed,
        // not fail as a JSON-RPC argument error.
        progress_estimate: 0.9,
      },
    });

    assert.ok(!result.error, `unexpected error: ${String(result.error)}`);
    assert.equal(result.sessionId, sessionId);
    assert.equal(result.round, 2);
    assert.ok(typeof result.prompt === "string" && result.prompt.length > 50);
    // Round 2 is L1 (normal continuation).
    assert.equal(String(result.level).toUpperCase(), "L1");
    // v4.1.1: the continue result carries no per-round guidance projection.
    assert.equal("submission_guidance" in result, false);
    // v4.1.1: the model-facing receipt summary names the disposition and only
    // the reports that were not simply saved; machine evidence is in the
    // prompt and the Agent's own report is not echoed back.
    const receipt = result.submission_receipt as Record<string, unknown> | undefined;
    assert.ok(receipt, "continue returns submission_receipt");
    assert.equal(receipt.disposition, "accepted");
    const reports = receipt.reports as Array<{ path: string; handling: string }>;
    assert.ok(!reports.some((report) => report.handling === "saved"),
      "a plainly saved report is the default and is not listed");
    assert.ok(reports.some((report) =>
      report.path === "progress_estimate" && report.handling === "dropped"),
    "the retired field is diagnosed, not silently accepted");
    for (const echoed of ["evidencePosture", "agentDecision"]) {
      assert.equal(echoed in result, false, `${echoed} is not repeated per round`);
    }
    assert.equal(receipt.record, "committed");
    assert.equal(receipt.decision, "continue");
    assert.equal(receipt.entered_history, true);
    assert.equal(typeof receipt.transaction_id, "string");
    assert.equal((receipt.context as { status: string }).status, "prepared");
    for (const full of ["verification", "prompt"]) {
      assert.equal(full in receipt, false, `${full} stays on the full receipt`);
    }
    // The full receipt remains one call away.
    const status = await client.tool("loopforge_status", { sessionId });
    const full = status.last_submission as Record<string, unknown> | undefined;
    assert.equal(full?.record, "committed");
    assert.equal(full?.transaction_id, receipt.transaction_id);
    assert.ok((full?.reports as Array<{ path: string; handling: string }>).some((report) =>
      report.path === "output_summary" && report.handling === "saved"));
    assert.ok((full?.reports as Array<{ path: string; handling: string }>).some((report) =>
      report.path === "execution_report" && report.handling === "dropped"),
    "the removed report field is diagnosed, never retained");
    // enforcementAction is only present on reject/terminate; accept is the default.
    if (result.enforcementAction) {
      assert.notEqual(result.enforcementAction, "reject");
    }
    // Move the anchor to the next held round.
    submissionHandle = result.submissionHandle;
  });

  // ── Round 2 (attempt 1): Failed required command → rejected ────────────────────

  it("enforcement rejects a round whose required command fails", async () => {
    // v4.1.4: the rejection fixture is a success declaration contradicted by
    // a failed required command (the marker makes `verify` exit non-zero).
    writeFileSync(join(storeDir, ".fail-verify"), "");
    let result: Record<string, unknown>;
    try {
      result = await client.tool("loopforge_next", {
        submissionHandle,
        evaluation: {
          decision: "complete",
          output_summary: "Changed internal function signature.",
        },
      });
    } finally {
      rmSync(join(storeDir, ".fail-verify"), { force: true });
    }

    assert.ok(!result.error, `unexpected error: ${String(result.error)}`);
    assert.equal(result.sessionId, sessionId);
    // Rejection prompt tells the agent what to fix.
    assert.ok(typeof result.prompt === "string" && result.prompt.length > 20);
    assert.equal(result.enforcementAction, "reject");
    assert.ok(typeof result.enforcementReason === "string");
    // A rejected attempt applies nothing: the disposition says so, and no
    // effect is reported.
    const receipt = result.submission_receipt as Record<string, unknown> | undefined;
    assert.ok(receipt, "reject returns submission_receipt");
    assert.equal(receipt.disposition, "rejected");
    assert.equal(receipt.decision, "complete");
    assert.equal(receipt.record, "none");
    assert.equal(receipt.entered_history, false);
    assert.equal(receipt.transaction_id, undefined);
    assert.equal(receipt.rejection_check, "required_command_failed");
    assert.equal(receipt.effects, undefined, "a rejected attempt changes nothing");
    assert.equal(receipt.reports, undefined,
      "not_applied is the rejected default and is not listed");
    // Rejection keeps the logical round but rebinds the attempt.
    assert.equal(
      (result.submissionHandle as { roundId?: string } | undefined)?.roundId,
      (submissionHandle as { roundId?: string } | undefined)?.roundId,
    );
    submissionHandle = result.submissionHandle;
  });

  // ── Round 2 (attempt 3): Redo with honest evaluation → accepted ─────────────

  it("retry — redo rejected work honestly and get accepted", async () => {
    const result = await client.tool("loopforge_next", {
      submissionHandle,
      evaluation: {
        decision: "continue",
        output_summary:
          "Reverted the accidental public API change. Restored original signatures. Tests pass.",
        execution_report: {
          files_changed: ["src/verification-gate.ts"],

          success_criteria_remaining: [
            "Fix any confirmed correctness bugs",
          ],
        },
      },
    });

    assert.ok(!result.error, `unexpected error: ${String(result.error)}`);
    assert.equal(result.sessionId, sessionId);
    // After retry is accepted, enforcementAction is absent.
    if (result.enforcementAction) {
      assert.notEqual(result.enforcementAction, "reject");
    }
    // The accepted retry advanced the loop — re-anchor.
    submissionHandle = result.submissionHandle;
  });

  it("status by loopId re-anchors the live handle without advancing", async () => {
    const result = await client.tool("loopforge_status", { loopId });

    assert.ok(!result.error, `unexpected error: ${String(result.error)}`);
    assert.deepEqual(result.submissionHandle, submissionHandle,
      "status by loopId returns the current held handle");
    const receipt = result.last_submission as { record?: string } | null;
    assert.equal(receipt?.record, "committed");
    assert.ok(!("prompt" in result), "status never returns the held prompt");
  });

  // ── Pause and resume ────────────────────────────────────────────────────────

  it("pause suspends the session at the round boundary", async () => {
    const result = await client.tool("loopforge_pause", { sessionId });

    assert.ok(!result.error, `unexpected error: ${String(result.error)}`);
    assert.equal(result.status, "paused");
    assert.equal(result.sessionId, sessionId);
  });

  it("resume restores a paused session and returns the next prompt", async () => {
    const result = await client.tool("loopforge_resume", { loopId });

    assert.ok(!result.error, `unexpected error: ${String(result.error)}`);
    assert.ok(typeof result.prompt === "string" && result.prompt.length > 20);
    // Resume returns the anchor for the round it hands over.
    submissionHandle = result.submissionHandle;
  });

  // ── Final round: Task complete ──────────────────────────────────────────────

  it("final round — completed when the agent submits complete", async () => {
    const result = await client.tool("loopforge_next", {
      submissionHandle,
      evaluation: {
        decision: "complete",
        output_summary:
          "Completed audit of verification-gate.ts. All checks verified, no " +
          "correctness bugs found. All constraints preserved. All tests pass.",
        execution_report: {
          files_changed: ["src/verification-gate.ts"],

          success_criteria_met: [
            "Audited verification-gate.ts",
            "Fix any confirmed correctness bugs — none found",
            "Preserve the public API",
          ],
        },
      },
    });

    assert.ok(!result.error, `unexpected error: ${String(result.error)}`);
    // A completed loop returns a stop reason and no prompt.
    assert.ok(
      result.stopReason === "completed",
      `expected completed stopReason, got ${String(result.stopReason)}`,
    );
    assert.equal(result.prompt, null);
  });

  // ── Post-completion inspection ──────────────────────────────────────────────

  it("status reflects completed state", async () => {
    const result = await client.tool("loopforge_status", { sessionId });

    assert.ok(!result.error, `unexpected error: ${String(result.error)}`);
    // After completion, status should be "stopped".
    // (If the round was already complete from a previous run, it may be "paused".)
    assert.ok(
      result.status === "stopped" || result.status === "paused",
      `expected stopped or paused, got ${String(result.status)}`,
    );
    // v3.9.1: the latest committed submission is rebuilt for status.
    const last = result.last_submission as Record<string, unknown> | null;
    assert.ok(last, "status exposes the latest committed receipt");
    assert.equal(last.record, "committed");
    assert.equal(last.entered_history, true);
  });

  it("replay returns auditable round timeline", async () => {
    const result = await client.tool("loopforge_replay", { sessionId, detail: true });

    assert.ok(!result.error, `unexpected error: ${String(result.error)}`);
    assert.equal(result.sessionId, sessionId);
    assert.ok(typeof result.loopId === "string");
    const timeline = result.items as Array<Record<string, unknown>>;
    assert.ok(Array.isArray(timeline), "timeline must be an array");
    assert.ok(timeline.length >= 1, `expected >=1 entries in timeline, got ${timeline.length}`);
    // v3.9.1: the shared delta and explicit legacy reporting.
    assert.ok(Array.isArray(result.gaps), "coverage gaps are explicit");
    for (const row of timeline) {
      if (row.legacy === true) continue;
      assert.ok(
        row.files_changed === null || Array.isArray(row.files_changed),
        "each row carries files_changed, or null when the boundary is unknown",
      );
    }
  });

  it("replay and explain select the same committed transaction over stdio", async () => {
    const page = await client.tool("loopforge_replay", { sessionId });
    const [first] = page.items as Array<{ transaction_id: string }>;
    assert.equal(typeof first.transaction_id, "string");
    const filter = { transactionId: first.transaction_id };
    const replay = await client.tool("loopforge_replay", { loopId, filter });
    const explain = await client.tool("loopforge_status", { loopId, view: "explain", filter });
    assert.deepEqual(replay.items, [first]);
    assert.deepEqual(replay.query, { filter, matchedEvaluations: 1, matchedDirectives: 0 });
    assert.deepEqual(explain.query, replay.query);
    const rounds = (explain.items as Array<{ kind: string; transactionId: string }>).filter(r => r.kind === 'evaluation');
    assert.deepEqual(rounds.map(row => row.transactionId), [first.transaction_id]);
  });

  it("health returns machine counts for the loop", async () => {
    const result = await client.tool("loopforge_status", { loopId, view: "loop" });

    assert.ok(!result.error, `unexpected error: ${String(result.error)}`);
    // v3.8.1: counted facts only — the alignment/continuity/drift scores are
    // gone with the rest of the text-similarity verdicts.
    assert.ok(typeof result.loopId === "string");
    assert.equal(typeof result.committed_rounds, "number");
    assert.equal(typeof result.rounds_by_workspace_status, "object");
  });

  it("loopforge_list includes the completed session", async () => {
    const result = await client.tool("loopforge_status", { view: "all" });

    assert.ok(!result.error, `unexpected error: ${String(result.error)}`);
    const sessions = result.sessions as Array<Record<string, unknown>>;
    assert.ok(Array.isArray(sessions), "sessions must be an array");
    const found = sessions.find((s) => s.loopId === loopId || s.sessionId === sessionId);
    assert.ok(found, "completed loop must appear in list");
  });
});

// ── v4.1.1: per-round context on the wire ─────────────────────────────────────

describe("v4.1.1 — per-round context budget (prompt + response JSON)", () => {
  let client: McpClient;
  let storeDir: string;

  before(() => {
    storeDir = join(tmpdir(), `loopforge-budget-${randomUUID()}`);
    writeCommandEvidencePolicy(storeDir, {
      commands: [markerFailingCommand(join(storeDir, ".fail-verify"))],
    });
    client = new McpClient(storeDir);
  });

  after(() => {
    client.close();
    try { rmSync(storeDir, { recursive: true }); } catch { /* best effort */ }
  });

  /** Everything the model reads from one tool call: every content item. */
  async function onWire(
    name: string,
    args: Record<string, unknown>,
  ): Promise<{ chars: number; meta: Record<string, unknown> }> {
    const result = await client.call("tools/call", {
      name,
      arguments: withRequiredContractArgs(name, args),
    });
    const texts = (result.content as Array<{ text?: string }>)
      .map((item) => item.text ?? "");
    return {
      chars: texts.reduce((sum, text) => sum + text.length, 0),
      meta: JSON.parse(texts[texts.length - 1]!) as Record<string, unknown>,
    };
  }

  it("keeps a continuing round and an in-context retry small on the wire", async (t) => {
    await client.call("initialize", { protocolVersion: "2024-11-05" });
    const started = await onWire("loopforge_start", {
      task: "Ship the parser and keep the public API stable",
      constraints: ["Do not change the public API"],
    });
    // A continuing round: the model reads the L1 prompt plus the response.
    const continuing = await onWire("loopforge_next", {
      submissionHandle: started.meta.submissionHandle,
      evaluation: {
        decision: "continue",
        memory_patch: { upsert: [{ id: "plan", text: "parse, then test, then stop" }] },
      },
    });
    assert.equal(continuing.meta.level, "l1");
    t.diagnostic(`L1 round on the wire: ${continuing.chars} chars`);
    // Measured at ~2,300 with a one-entry memory (~6,000 before the 4.1.1
    // prompt and receipt slimming); the ceiling fails any return of repeated
    // prose, a full receipt or the evidence posture.
    assert.ok(continuing.chars <= 2_400,
      `an L1 round put ${continuing.chars} chars on the wire`);
    // An in-context retry: the L0 prompt plus the rejection response. The
    // marker makes the required command fail, so the success stop is rejected.
    writeFileSync(join(storeDir, ".fail-verify"), "");
    let rejected: Awaited<ReturnType<typeof onWire>>;
    try {
      rejected = await onWire("loopforge_next", {
        submissionHandle: continuing.meta.submissionHandle,
        evaluation: {
          decision: "complete",
        },
      });
    } finally {
      rmSync(join(storeDir, ".fail-verify"), { force: true });
    }
    assert.equal(rejected.meta.level, "l0");
    assert.equal(rejected.meta.enforcementAction, "reject");
    t.diagnostic(`L0 retry on the wire: ${rejected.chars} chars`);
    // Measured at ~3,090 (~8,200 before): one rejected-attempt section and a
    // receipt summary.
    assert.ok(rejected.chars <= 3_500,
      `an L0 retry put ${rejected.chars} chars on the wire`);
  });
});
