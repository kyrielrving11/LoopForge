/** Process-level tests for the JSON-RPC stdio boundary. */

import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  CONTEXT_MODE_DESCRIPTION,
  HOST_INVOCATION_CONTRACT,
} from "../round-guidance.js";
import { POLICY_SCHEMA_VERSION } from "../policy.js";

/** A workspace policy with one slow after-capable command. The subprocess
 *  server loads loop_policy.json from its cwd. */
function writeSlowCommandPolicy(dir: string, delayMs = 1500): void {
  writeFileSync(join(dir, "loop_policy.json"), JSON.stringify({
    version: POLICY_SCHEMA_VERSION,
    evidence: {
      providers: ["git"],
      timeout_ms: 30_000,
      commands: [{
        name: "slow-verify",
        enabled: true,
        executable: process.execPath,
        args: ["-e", `setTimeout(() => console.log("slow verification ok"), ${delayMs})`],
        phase: "after",
        required: false,
        timeout_ms: 20_000,
        max_output_chars: 2_000,
        success_exit_codes: [0],
      }],
    },
  }, null, 2));
}

function toolPayload(response: Record<string, unknown>): Record<string, unknown> {
  const result = response.result as Record<string, unknown>;
  const content = result.content as Array<{ text: string }>;
  const text = content[content.length - 1]!.text;
  return JSON.parse(text) as Record<string, unknown>;
}

function firstToolPayload(response: Record<string, unknown>): Record<string, unknown> {
  const result = response.result as Record<string, unknown>;
  const content = result.content as Array<{ text: string }>;
  return JSON.parse(content[0]!.text) as Record<string, unknown>;
}

const STOP_EVALUATION = {
  decision: "complete",
  output_summary: "no more work",
  memory_patch: { upsert: [], remove: [] },
};

interface RpcResponse {
  id?: string | number | null;
  result?: {
    serverInfo?: { name?: string };
    protocolVersion?: string;
    capabilities?: Record<string, unknown>;
    instructions?: string;
  };
  error?: { code?: number };
}

function spawnRpcServer(cwd = process.cwd(), env = process.env) {
  const child = spawn(process.execPath, [resolve("dist/cli.js"), "mcp"], {
    cwd, env,
    stdio: ["pipe", "pipe", "pipe"],
  });
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  let buffer = "";
  let nextId = 1;
  const pending = new Map<number, (response: Record<string, unknown>) => void>();
  child.stdout.on("data", (chunk: string) => {
    buffer += chunk;
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      if (!line) continue;
      const response = JSON.parse(line) as Record<string, unknown>;
      const id = response.id;
      if (typeof id === "number") {
        pending.get(id)?.(response);
        pending.delete(id);
      }
    }
  });
  return {
    child,
    request(method: string, params: Record<string, unknown> = {}) {
      const id = nextId++;
      return new Promise<Record<string, unknown>>((resolveResponse, reject) => {
        const timeout = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`RPC timeout: ${method}`));
        }, 5000);
        pending.set(id, (response) => {
          clearTimeout(timeout);
          resolveResponse(response);
        });
        child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
      });
    },
    async close() {
      child.stdin.end();
      await new Promise<void>((resolveExit) => child.once("exit", () => resolveExit()));
    },
  };
}

describe("MCP stdio input boundary", () => {
  it("resolves unambiguous read selectors in standalone calls while still requiring loop identity", async () => {
    const workspace = mkdtempSync(join(tmpdir(), "loopforge-reads-"));
    const rpc = spawnRpcServer(workspace);
    try {
      await rpc.request("initialize");
      const { loopId, submissionHandle } = toolPayload(await rpc.request("tools/call", {
        name: "loopforge_start", arguments: { task: "Review imports" },
      }));
      const read = async (args: object) => firstToolPayload(await rpc.request("tools/call", {
        name: "loopforge_status", arguments: args,
      }));
      const empty = await read({ loopId, select: "timeline" });
      assert.equal((empty.error as { code: string }).code, "state_unavailable");
      const next = toolPayload(await rpc.request("tools/call", {
        name: "loopforge_next", arguments: { submissionHandle,
          evaluation: { decision: "continue", next_context: "same_invocation" } },
      }));
      assert.ok(next.submissionHandle);
      for (const [view, query] of [
        ["inputs", { select: "active" }], ["current", { select: "task" }],
        ["history", { select: "timeline" }], ["memory", { search: "seed" }],
        ["memory", { memoryIds: ["missing"] }],
      ] as const) {
        const expected = await read({ loopId, view, ...query });
        assert.equal(expected.ok, true, view + " " + JSON.stringify(expected.error));
        assert.deepEqual(await read({ loopId, ...query }), expected);
      }
      assert.equal((await read({ select: "task" })).ok, false);
    } finally {
      await rpc.close();
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it("only a private, matching answer can reconnect to a saved operator wait", async () => {
    const workspace = mkdtempSync(join(tmpdir(), "loopforge-wait-"));
    let rpc = spawnRpcServer(workspace);
    try {
      await rpc.request("initialize");
      const started = toolPayload(await rpc.request("tools/call", {
        name: "loopforge_start", arguments: { task: "Choose release" },
      }));
      const waiting = toolPayload(await rpc.request("tools/call", {
        name: "loopforge_operator_assist", arguments: { operation: "request",
          submissionHandle: started.submissionHandle, question: "Which release?", blocker: "Two candidates" },
      }));
      const command = { action: "answer", loopId: started.loopId, generation: 0,
        requestId: waiting.requestId, response: "Use release A" };
      assert.equal(waiting.sessionStatus, "paused");
      assert.ok((await rpc.request("loopforge/host", command)).error);
      await rpc.close();
      const channel = "private-test";
      rpc = spawnRpcServer(workspace, { ...process.env, LOOPFORGE_HOST_CHANNEL: channel });
      await rpc.request("initialize");
      for (const invalid of [{ channel: "wrong" }, { generation: 1 }, { requestId: "wrong" }, { response: " " }])
        assert.ok((await rpc.request("loopforge/host", { ...command, channel, ...invalid })).error);
      const answered = toolPayload(await rpc.request("loopforge/host", { ...command, channel }));
      assert.equal(answered.ok, true);
      assert.equal(answered.round, started.round);
      assert.notDeepEqual(answered.submissionHandle, started.submissionHandle);
      assert.ok((await rpc.request("loopforge/host", { ...command, channel })).error);
    } finally {
      await rpc.close();
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it("rejects primitive JSON without crashing the server", async () => {
    const child = spawn(process.execPath, [resolve("dist/cli.js"), "mcp"], {
      cwd: process.cwd(),
      stdio: ["pipe", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => { stdout += chunk; });
    child.stderr.on("data", (chunk: string) => { stderr += chunk; });

    const exited = new Promise<number | null>((resolveExit, reject) => {
      child.once("error", reject);
      child.once("exit", resolveExit);
    });

    child.stdin.write("null\n");
    child.stdin.write("[]\n");
    child.stdin.write("1\n");
    child.stdin.write(`${JSON.stringify({
      jsonrpc: "2.0",
      id: 7,
      method: "initialize",
      params: { protocolVersion: "2024-11-05" },
    })}\n`);
    child.stdin.end();

    const timeout = setTimeout(() => child.kill(), 5_000);
    const code = await exited;
    clearTimeout(timeout);

    assert.equal(code, 0, stderr);
    const responses = stdout
      .trim()
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => JSON.parse(line) as RpcResponse);

    assert.equal(responses.length, 4, stdout);
    assert.deepEqual(
      responses.slice(0, 3).map((response) => response.error?.code),
      [-32600, -32600, -32600],
    );
    assert.equal(responses[3]?.id, 7);
    assert.equal(responses[3]?.result?.serverInfo?.name, "loopforge-mcp");
    assert.equal(responses[3]?.result?.protocolVersion, "2024-11-05");
    assert.equal(responses[3]?.result?.capabilities?.tasks, undefined);
    assert.match(responses[3]?.result?.instructions ?? "", /loopforge_start/);
    assert.match(responses[3]?.result?.instructions ?? "", /loopforge_next/);
  });

  it("returns retryable evaluation errors while rejecting other invalid arguments", async () => {
    const workspace = mkdtempSync(join(tmpdir(), "loopforge-rpc-"));
    const rpc = spawnRpcServer(workspace);
    try {
      const initialized = await rpc.request("initialize", {
        protocolVersion: "2025-06-18",
      });
      assert.equal(
        (initialized.result as Record<string, unknown>).protocolVersion,
        "2025-06-18",
      );
      const started = await rpc.request("tools/call", {
        name: "loopforge_start",
        arguments: { task: "stdio evaluation boundary" },
      });
      const startResult = started.result as Record<string, unknown>;
      const startContent = startResult.content as Array<{ text: string }>;
      const startMeta = JSON.parse(startContent[1]!.text) as Record<string, unknown>;
      const submissionHandle = startMeta.submissionHandle;
      assert.ok(submissionHandle, "start returns the held submissionHandle");

      const wrongType = await rpc.request("tools/call", {
        name: "loopforge_next",
        arguments: {
          submissionHandle,
          evaluation: {
            decision: "nope",
            output_summary: "done",
          },
        },
      });
      assert.equal(wrongType.error, undefined);
      const wrongTypeResult = wrongType.result as Record<string, unknown>;
      assert.equal(wrongTypeResult.isError, true);
      const wrongTypeContent = wrongTypeResult.content as Array<{ text: string }>;
      const evaluationError = JSON.parse(wrongTypeContent[0]!.text) as Record<string, unknown>;
      assert.equal(evaluationError.ok, false);
      const toolError = evaluationError.error as Record<string, unknown>;
      assert.equal(toolError.code, "evaluation_invalid");
      assert.equal(toolError.retryable, true, "a payload defect is retryable with the same handle");
      assert.deepEqual(
        ((toolError.details as Record<string, unknown>).invalid as Array<Record<string, unknown>>)
          .map((item) => item.field),
        ["decision"],
      );

      const unknownField = await rpc.request("tools/call", {
        name: "loopforge_status",
        arguments: { view: "bogus" },
      });
      assert.equal(
        (unknownField.error as Record<string, unknown>).code,
        -32602,
      );

      // v4.0.0: every submission must carry the one submissionHandle.
      const missingHandle = await rpc.request("tools/call", {
        name: "loopforge_next",
        arguments: {
          evaluation: {
            decision: "complete",
            output_summary: "done",
          },
        },
      });
      assert.equal(
        (missingHandle.error as Record<string, unknown>).code,
        -32602,
      );
    } finally {
      await rpc.close();
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it("returns a retryable evaluation_invalid for a malformed nested memory patch", async () => {
    const workspace = mkdtempSync(join(tmpdir(), "loopforge-rpc-memory-"));
    const rpc = spawnRpcServer(workspace);
    try {
      await rpc.request("initialize", { protocolVersion: "2025-06-18" });
      const started = await rpc.request("tools/call", {
        name: "loopforge_start",
        arguments: { task: "nested memory shape" },
      });
      const startContent = (started.result as Record<string, unknown>)
        .content as Array<{ text: string }>;
      const startMeta = JSON.parse(startContent[1]!.text) as Record<string, unknown>;
      const handle = startMeta.submissionHandle as Record<string, unknown>;
      assert.ok(handle);

      const malformed = await rpc.request("tools/call", {
        name: "loopforge_next",
        arguments: {
          submissionHandle: handle,
          evaluation: {
            decision: "continue",
            next_context: "same_invocation",
            memory_patch: { upsert: "not an array", remove: [{ id: "x" }] },
          },
        },
      });
      assert.equal(malformed.error, undefined,
        "a nested memory defect must not become a JSON-RPC argument error");
      const malformedResult = malformed.result as Record<string, unknown>;
      assert.equal(malformedResult.isError, true);
      const errorContent = malformedResult.content as Array<{ text: string }>;
      const envelope = JSON.parse(errorContent[0]!.text) as Record<string, unknown>;
      assert.equal(envelope.ok, false);
      const toolError = envelope.error as Record<string, unknown>;
      assert.equal(toolError.code, "evaluation_invalid");
      assert.equal(toolError.retryable, true);
      assert.deepEqual(toolError.submissionHandle, handle,
        "the refusal carries the current held handle");
      const details = toolError.details as Record<string, unknown>;
      assert.ok(Array.isArray(details.memory_errors));
      assert.ok((details.memory_errors as unknown[]).length > 0);

      // The same handle retries the same round once the shape is fixed.
      const retry = await rpc.request("tools/call", {
        name: "loopforge_next",
        arguments: {
          submissionHandle: handle,
          evaluation: {
            decision: "continue",
            next_context: "same_invocation",
            memory_patch: {},
          },
        },
      });
      assert.equal(retry.error, undefined);
      const retryResult = retry.result as Record<string, unknown>;
      assert.notEqual(retryResult.isError, true);
      const retryContent = retryResult.content as Array<{ text: string }>;
      assert.ok(retryContent.length >= 2, "the accepted retry carries the next prompt");
      const retryMeta = JSON.parse(retryContent[1]!.text) as Record<string, unknown>;
      assert.ok(retryMeta.submissionHandle);
    } finally {
      await rpc.close();
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it("answers every in-band error with a stable code and a separate human message", async () => {
    const rpc = spawnRpcServer();
    try {
      await rpc.request("initialize");
      const call = async (name: string, args: Record<string, unknown>) => {
        const response = await rpc.request("tools/call", { name, arguments: args });
        const result = response.result as Record<string, unknown>;
        const content = result.content as Array<{ text: string }>;
        const parsed = JSON.parse(content[0]!.text) as Record<string, unknown>;
        assert.equal(parsed.ok, false);
        return parsed.error as Record<string, unknown>;
      };

      // A malformed request is retryable — the fix is a corrected payload, and
      // the human sentence must not double as the code.
      const missingLoopId = await call("loopforge_status", { view: "audit" });
      assert.equal(missingLoopId.code, "invalid_argument");
      assert.equal(missingLoopId.retryable, true);
      assert.equal(missingLoopId.message, "loopId is required for view=audit",
        "the human sentence rides in message, never as the code");

      const noLiveSession = await call("loopforge_status", { loopId: "ghost-loop" });
      assert.equal(noLiveSession.code, "session_not_found");
      assert.equal(noLiveSession.submissionHandle, undefined,
        "status must not fabricate a handle without a live session");
      assert.equal(noLiveSession.prompt, undefined,
        "status never returns the held prompt");

      // A state condition is not retryable.
      const unknownSession = await call("loopforge_stop", { sessionId: "nope" });
      assert.equal(unknownSession.code, "session_not_found");
      assert.equal(unknownSession.retryable, false);
      assert.equal(unknownSession.sessionId, "nope");
      assert.match(String(unknownSession.message), /session not found: nope/);

      const unknownLoop = await call("loopforge_status", { view: "loop", loopId: "ghost-loop" });
      assert.equal(unknownLoop.code, "state_unavailable");
      assert.equal(unknownLoop.retryable, false);

      const unresumable = await call("loopforge_resume", { loopId: "ghost-loop" });
      assert.equal(unresumable.code, "state_unavailable");
      assert.match(String(unresumable.message), /no saved session found/);

      const missingReplay = await call("loopforge_status", { view: "history", select: "timeline", loopId: "ghost-loop" });
      assert.equal(missingReplay.code, "state_unavailable");
      assert.match(String(missingReplay.message), /no committed rounds found/);
    } finally {
      await rpc.close();
    }
  });

  it("advertises timeline on both channels and keeps diagnostics standalone", async () => {
    for (const hosted of [false, true]) {
      const rpc = spawnRpcServer(process.cwd(), { ...process.env, LOOPFORGE_HOST_CHANNEL: hosted ? "test" : "" });
      try {
        const init = await rpc.request("initialize");
        const result = init.result as { instructions: string; capabilities: { experimental: Record<string, {
          selectors: { history: string[] }; explainSection?: string;
        }> } };
        assert.match(result.instructions, /dream\.applied/);
        assert.match(result.instructions, /uncertain.*view=session.*view=history.*before retrying/);
        assert.equal(result.instructions.includes("without a reply"), hosted);
        const context = result.capabilities.experimental["loopforge/context"]!;
        assert.deepEqual(context.selectors.history, ["timeline", "compare"]);
        assert.equal(context.explainSection, hosted ? undefined : "delivery");
        const list = (await rpc.request("tools/list")).result as { tools: { name: string; inputSchema: {
          properties: Record<string, { enum: string[] }>;
        } }[] };
        const fields = list.tools.find(t => t.name === "loopforge_status")!.inputSchema.properties;
        assert.ok(!list.tools.some(t => t.name === "loopforge_replay"));
        const selectors = Object.values(context.selectors).flat();
        assert.equal(new Set(selectors).size, selectors.length, "each selector has exactly one view");
        assert.deepEqual([...fields.select!.enum].sort(), selectors.sort());
        assert.equal(fields.section!.enum.includes("delivery"), !hosted);
        for (const name of ["explain", "audit"]) assert.equal(fields.view!.enum.includes(name), !hosted);
      } finally { await rpc.close(); }
    }
  });

  it("returns protocol-compatible tool output and rejects MCP task execution", async () => {
    const rpc = spawnRpcServer();
    try {
      const initialized = await rpc.request("initialize");
      const initResult = initialized.result as Record<string, unknown>;
      assert.equal(initResult.protocolVersion, "2025-06-18");
      assert.equal((initResult.capabilities as Record<string, unknown>).tasks, undefined);
      const instructions = initResult.instructions as string;
      assert.ok(instructions.includes(HOST_INVOCATION_CONTRACT),
        "initialize instructions carry the shared host invocation contract");
      assert.match(instructions, /model conversation/);
      assert.match(instructions, /not a new host or tool runtime/);
      assert.match(instructions, /warm runtime is not model memory/);

      const listed = await rpc.request("tools/list");
      const tools = ((listed.result as Record<string, unknown>).tools as Array<Record<string, unknown>>);
      const nextTool = tools.find((tool) => tool.name === "loopforge_next");
      assert.ok(nextTool, "loopforge_next must be advertised");
      const nextOutput = nextTool.outputSchema as Record<string, unknown>;
      const contextMode = (nextOutput.properties as Record<string, unknown>)
        .contextMode as Record<string, unknown>;
      assert.deepEqual(contextMode.enum, [
        "fresh_invocation",
        "same_invocation",
        "same_round_retry",
      ]);
      assert.equal(contextMode.description, CONTEXT_MODE_DESCRIPTION,
        "tools/list must use the one shared contextMode description");
      assert.match(String(contextMode.description), /first_round/);
      assert.match(String(contextMode.description), /recovery_redo/);
      assert.match(String(contextMode.description), /provider prompt\/KV caches/);
      assert.match(String(contextMode.description), /implicit model habits/);
      // Standalone MCP retains operator assistance.
      const assist = tools.find((tool) => tool.name === "loopforge_operator_assist");
      assert.ok(assist, "loopforge_operator_assist must be advertised");
      assert.equal(
        tools.find((tool) => tool.name === "loopforge_gate_check"),
        undefined,
        "the retired gate tool is never advertised",
      );
      const removed = await rpc.request("tools/call", {
        name: "loopforge_gate_check",
        arguments: {},
      });
      assert.equal((removed.error as Record<string, unknown>).code, -32602);

      const direct = await rpc.request("tools/call", {
        name: "loopforge_status",
        arguments: { view: "all" },
      });
      const directResult = direct.result as Record<string, unknown>;
      assert.equal(directResult.isError, undefined);
      assert.equal(directResult.structuredContent, undefined);
      const content = directResult.content as Array<{ text: string }>;
      const structured = JSON.parse(content[0].text) as Record<string, unknown>;
      assert.equal(structured.ok, true, "every successful result carries ok:true");
      assert.ok(Array.isArray(structured.sessions));

      const rejectedTask = await rpc.request("tools/call", {
        name: "loopforge_status",
        arguments: { loopId: "missing-task-loop", view: "loop" },
        task: { ttl: 60_000 },
      });
      assert.equal((rejectedTask.error as Record<string, unknown>).code, -32602);
      const taskMethod = await rpc.request("tasks/get", { taskId: "missing" });
      assert.equal((taskMethod.error as Record<string, unknown>).code, -32601);
    } finally {
      await rpc.close();
    }
  });

  it("falls back to the latest synchronous revision for unsupported versions", async () => {
    const rpc = spawnRpcServer();
    try {
      const initialized = await rpc.request("initialize", {
        protocolVersion: "2025-11-25",
      });
      assert.equal(
        (initialized.result as Record<string, unknown>).protocolVersion,
        "2025-06-18",
      );
    } finally {
      await rpc.close();
    }
  });
});

describe("MCP concurrency — read-only and control lanes", () => {
  async function slowLoop(
    rpc: ReturnType<typeof spawnRpcServer>,
  ): Promise<{
    sessionId: string;
    loopId: string;
    submissionHandle: Record<string, unknown>;
  }> {
    await rpc.request("initialize");
    const started = await rpc.request("tools/call", {
      name: "loopforge_start",
      arguments: { task: "slow evidence concurrency" },
    });
    const meta = toolPayload(started);
    return {
      sessionId: String(meta.sessionId),
      loopId: String(meta.loopId),
      submissionHandle: meta.submissionHandle as Record<string, unknown>,
    };
  }

  it("answers status while a slow next is still collecting after evidence", async () => {
    const workspace = mkdtempSync(join(tmpdir(), "loopforge-concurrent-status-"));
    writeSlowCommandPolicy(workspace, 1500);
    const rpc = spawnRpcServer(workspace);
    try {
      const loop = await slowLoop(rpc);
      const startedAt = Date.now();
      const next = rpc.request("tools/call", {
        name: "loopforge_next",
        arguments: {
          submissionHandle: loop.submissionHandle,
          evaluation: STOP_EVALUATION,
        },
      });
      const status = rpc.request("tools/call", {
        name: "loopforge_status",
        arguments: { sessionId: loop.sessionId },
      });
      const winner = await Promise.race([
        status.then(() => "status" as const),
        next.then(() => "next" as const),
      ]);
      assert.equal(winner, "status",
        "a read-only request must not queue behind a long evidence command");
      assert.ok(Date.now() - startedAt < 1000,
        "status answers before the slow after-command settles");
      const statusPayload = toolPayload(await status);
      assert.equal(statusPayload.status, "running");
      const nextPayload = toolPayload(await next);
      assert.equal(nextPayload.stopReason, "completed",
        "the slow next still completes after status answered");
    } finally {
      await rpc.close();
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it("pause returns before a slow next and no feedback or round is committed", async () => {
    const workspace = mkdtempSync(join(tmpdir(), "loopforge-concurrent-pause-"));
    writeSlowCommandPolicy(workspace, 1500);
    const rpc = spawnRpcServer(workspace);
    try {
      const loop = await slowLoop(rpc);
      const next = rpc.request("tools/call", {
        name: "loopforge_next",
        arguments: {
          submissionHandle: loop.submissionHandle,
          evaluation: STOP_EVALUATION,
        },
      });
      await new Promise((resolveWait) => setTimeout(resolveWait, 80));
      const pausedAt = Date.now();
      const pause = await rpc.request("tools/call", {
        name: "loopforge_pause",
        arguments: { sessionId: loop.sessionId },
      });
      const pausePayload = firstToolPayload(pause);
      assert.equal(pausePayload.status, "paused");
      assert.ok(Date.now() - pausedAt < 1000,
        "pause does not wait for the evidence timeout");

      const nextPayload = toolPayload(await next);
      assert.equal(nextPayload.prompt, null);
      assert.equal(nextPayload.sessionStatus, "paused");

      const status = toolPayload(await rpc.request("tools/call", {
        name: "loopforge_status",
        arguments: { sessionId: loop.sessionId },
      }));
      assert.equal(status.status, "paused");
      assert.equal(status.round, 1, "the paused round is still round 1");
      assert.equal(status.last_submission ?? null, null,
        "the cancelled attempt committed no feedback");

      const replay = toolPayload(await rpc.request("tools/call", {
        name: "loopforge_status",
        arguments: { view: "history", select: "timeline", loopId: loop.loopId },
      }));
      assert.equal((replay.error as Record<string, unknown>).code,
        "state_unavailable",
        "no committed round exists after the pause");
    } finally {
      await rpc.close();
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it("stop returns before a slow next and commits no round", async () => {
    const workspace = mkdtempSync(join(tmpdir(), "loopforge-concurrent-stop-"));
    writeSlowCommandPolicy(workspace, 1500);
    const rpc = spawnRpcServer(workspace);
    try {
      const loop = await slowLoop(rpc);
      const next = rpc.request("tools/call", {
        name: "loopforge_next",
        arguments: {
          submissionHandle: loop.submissionHandle,
          evaluation: STOP_EVALUATION,
        },
      });
      await new Promise((resolveWait) => setTimeout(resolveWait, 80));
      const stoppedAt = Date.now();
      const stop = toolPayload(await rpc.request("tools/call", {
        name: "loopforge_stop",
        arguments: { sessionId: loop.sessionId },
      }));
      assert.equal(stop.sessionStatus, "stopped");
      assert.equal(stop.loopStopReason, "cancelled");
      assert.ok(Date.now() - stoppedAt < 1000,
        "stop does not wait for the evidence timeout");

      const nextPayload = toolPayload(await next);
      assert.equal(nextPayload.prompt, null);
      assert.equal(nextPayload.sessionStatus, "stopped");

      const replay = toolPayload(await rpc.request("tools/call", {
        name: "loopforge_status",
        arguments: { view: "history", select: "timeline", loopId: loop.loopId },
      }));
      assert.equal((replay.error as Record<string, unknown>).code,
        "state_unavailable",
        "a stopped in-flight attempt committed no round");
    } finally {
      await rpc.close();
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it("shuts down promptly when stdin closes during a slow next", async () => {
    const workspace = mkdtempSync(join(tmpdir(), "loopforge-shutdown-"));
    writeSlowCommandPolicy(workspace, 3000);
    const child = spawn(process.execPath, [resolve("dist/cli.js"), "mcp"], {
      cwd: workspace,
      stdio: ["pipe", "pipe", "pipe"],
    });
    try {
      const rpc = {
        request(method: string, params: Record<string, unknown> = {}) {
          const id = Math.floor(Math.random() * 1e9);
          return new Promise<Record<string, unknown>>((resolveResponse, reject) => {
            let buffer = "";
            const onData = (chunk: string): void => {
              buffer += chunk;
              const lines = buffer.split(/\r?\n/);
              buffer = lines.pop() ?? "";
              for (const line of lines) {
                if (!line) continue;
                const response = JSON.parse(line) as Record<string, unknown>;
                if (response.id !== id) continue;
                child.stdout.off("data", onData);
                resolveResponse(response);
              }
            };
            child.stdout.setEncoding("utf8");
            child.stdout.on("data", onData);
            setTimeout(() => {
              child.stdout.off("data", onData);
              reject(new Error(`RPC timeout: ${method}`));
            }, 5000).unref();
            child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
          });
        },
      };
      const started = toolPayload(await rpc.request("tools/call", {
        name: "loopforge_start",
        arguments: { task: "shutdown during evidence" },
      }));
      const next = rpc.request("tools/call", {
        name: "loopforge_next",
        arguments: {
          submissionHandle: started.submissionHandle,
          evaluation: STOP_EVALUATION,
        },
      });
      await new Promise((resolveWait) => setTimeout(resolveWait, 100));
      const closingAt = Date.now();
      child.stdin.end();
      next.catch(() => {});
      const code = await new Promise<number | null>((resolveExit) => {
        child.once("exit", resolveExit);
        setTimeout(() => child.kill(), 5000).unref();
      });
      assert.equal(code, 0, "shutdown is a clean exit");
      assert.ok(Date.now() - closingAt < 4000,
        "shutdown aborts in-flight evidence instead of waiting for its timeout");
    } finally {
      child.kill();
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it("survives EPIPE when the client closes the response pipe", async () => {
    const rpc = spawnRpcServer();
    const { child } = rpc;
    try {
      await rpc.request("initialize");
      child.stdout.destroy();
      child.stdin.write(`${JSON.stringify({
        jsonrpc: "2.0",
        id: 9999,
        method: "tools/call",
        params: { name: "loopforge_status", arguments: { view: "all" } },
      })}\n`);
      await new Promise((resolveWait) => setTimeout(resolveWait, 400));
      assert.equal(child.exitCode, null,
        "a closed stdout pipe must not crash the server");
    } finally {
      child.kill();
      child.stdin.end();
      await new Promise<void>((resolveExit) => {
        if (child.exitCode !== null) { resolveExit(); return; }
        child.once("exit", () => resolveExit());
      });
    }
  });
});
