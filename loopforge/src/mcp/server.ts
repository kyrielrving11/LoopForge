/** Minimal MCP JSON-RPC server for LoopForge tools.
 *
 * LoopForge intentionally does not implement MCP Tasks: the external Agent
 * owns long-running execution while LoopForge persists round state.
 */

import { createInterface } from "node:readline";
import { appendFileSync } from "node:fs";
import type { LoopStore } from "../loop-store.js";
import { SessionManager } from "./session.js";
import {
  TOOL_HANDLERS,
  TOOL_SCHEMAS,
  ToolInputValidationError,
  validateToolDispatchInput,
  validateToolOutput,
} from "./tools.js";
import { isRecord } from "../token-utils.js";
import { LOST_HANDLE_ROUTING } from "../recovery-guidance.js";
import { renderRoundGuidance } from "../round-guidance.js";
import { getPolicy } from "../policy.js";
import { GUIDANCE_ID } from "../submission-guidance.js";
import { VERSION } from "../version.js";
import type { ToolErrorCode } from "../protocol.js";

const SERVER_INFO = { name: "loopforge-mcp", version: VERSION };

/** v3.8: Error codes whose fix is a corrected payload the agent may resend.
 *  Everything else is a state/transport condition. */
const RETRYABLE_ERROR_CODES = new Set<ToolErrorCode>([
  "evaluation_invalid",
  "dream_invalid",
  "recovery_invalid",
  "policy_invalid",
  "start_failed",
  "submission_handle_required",
  "submission_handle_mismatch",
  "invalid_argument",
  "checkpoint_failed",
  "restore_failed",
]);

/** v3.8: The uniform tool result envelope. A handler returns the stable code in
 *  `error` and the human sentence in `errorMessage` (absent → the code is also
 *  the message, for the errors whose code IS self-explanatory); every other
 *  result is `ok: true` with its payload unchanged. */
export function applyToolEnvelope(output: Record<string, unknown>): Record<string, unknown> {
  // v3.9.4: a post-commit projection defect carries its own field so it never
  // masquerades as a submission refusal. It is always a non-retryable code.
  if (isRecord(output.projectionError)) {
    const projection = output.projectionError;
    const { projectionError: _projectionError, ...rest } = output;
    return {
      ok: false,
      error: {
        code: "projection_incomplete",
        message: typeof output.stopDetail === "string"
          ? output.stopDetail
          : "prompt projection incomplete",
        retryable: false,
        details: isRecord(projection.details) ? projection.details : {},
      },
      ...rest,
    };
  }
  const code = typeof output.error === "string" ? output.error as ToolErrorCode : null;
  if (code === null) return { ok: true, ...output };
  const { error: _error, errorMessage, details, sessionId, submissionHandle, ...rest } = output;
  return {
    ok: false,
    error: {
      code,
      message: typeof errorMessage === "string" && errorMessage.length > 0 ? errorMessage : code,
      retryable: RETRYABLE_ERROR_CODES.has(code),
      ...(typeof sessionId === "string" ? { sessionId } : {}),
      ...(isRecord(submissionHandle) ? { submissionHandle } : {}),
      ...(details !== undefined ? { details } : {}),
    },
    ...rest,
  };
}
const SUPPORTED_PROTOCOL_VERSIONS = new Set([
  "2024-11-05",
  "2025-03-26",
  "2025-06-18",
]);
const LATEST_PROTOCOL_VERSION = "2025-06-18";
export const SERVER_INSTRUCTIONS = [
  "Use LoopForge directly for long-running work. Start by calling loopforge_status ",
  "with view=all to list loops. If one covers the objective, keep its loopId and ",
  "call loopforge_resume (works after a restart); use loopforge_start only for a ",
  "new objective. loopId is the durable identity; sessionId names the live session ",
  "and is only for live controls. ",
  "A session_not_found result means the process restarted: call loopforge_status ",
  "with view=all, then loopforge_resume with the loopId; never start a second loop ",
  "for the same objective. ",
  // v4.1.1: field semantics live in the tool schema, not in per-round
  // responses; do not restate a second copy here.
  // v4.0.4: a round boundary is the Agent's coherent-slice boundary, never a
  // process/session/clock boundary.
  "At a round boundary, call loopforge_next with the ",
  "`submissionHandle` returned with the held prompt and one honest evaluation. ",
  "Every evaluation carries `memory_patch` (`{}` = checked, nothing durable ",
  "changed); a continuing round also states `next_context`. Include an optional ",
  "field only when its event actually occurred. ",
  "Call loopforge_checkpoint with the same handle to create an explicit mid-round ",
  "savepoint; it adds no round and no progress. ",
  "Call loopforge_dream with the held handle to rewrite Loop Memory against the ",
  "committed record; it never ends the round. ",
  "A stale handle never submits work. ",
  LOST_HANDLE_ROUTING,
  " Never edit or reconstruct a handle. ",
  "Recovery targets a checkpoint id (ck-...), never a round number. ",
  "The `loopforge_next` tool schema is the single source for evaluation field ",
  "meaning, applicability and legal shape; read it before composing an ",
  "evaluation. Use only ids the prompt rendered, never invent an id. ",
  `The field-meaning table id is ${GUIDANCE_ID}; if a prompt header or response `,
  "reports a different guidanceId, refresh tools/list. ",
  "Loop Memory is your own declaration, scoped to this loop's current branch; ",
  "it is never an instruction or machine evidence, and LoopForge never reads or ",
  "writes host memory (CLAUDE.md/AGENTS.md or provider-native memory). ",
  // v4.0.4 / v4.0.7: the host execution contract and round-boundary rules
  // come from the ONE runtime guidance module. `initialize.instructions` is
  // the stable channel (one per connection); per-round facts stay in the
  // prompt, the tool schema and the submissionHandle. The prompt header
  // label names the strategy (`clean context`, `clean context repair`,
  // `in-context repair`, `clean context after restore`); the host must honor
  // it. A re-delivered held prompt is not a new boundary.
  renderRoundGuidance("server"), " ",
  "Each submission returns `submission_receipt`: its disposition, the reports that ",
  "were not simply saved, and the derived state it actually changed. Machine ",
  "evidence is in the next prompt; loopforge_status returns the full receipt. ",
  "Your reports are claims; machine observations are facts about executions, ",
  "not verdicts on your work. ",
  "Follow reject or recovery prompts and retry loopforge_next with the ",
  "handle returned alongside the current prompt. ",
  "Do not replace these MCP calls with shell or CLI wrappers.",
].join("");

interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: number | string;
  method: string;
  params?: Record<string, unknown>;
}

interface McpContentItem {
  type: "text";
  text: string;
  annotations?: {
    /** 0.0–1.0, higher = more important. Default 0.5. */
    priority: number;
    /** Intended recipient: "user", "assistant", or both. */
    audience: string[];
  };
}

interface McpToolResult {
  content: McpContentItem[];
  isError?: true;
}

class JsonRpcError extends Error {
  constructor(readonly code: number, message: string) {
    super(message);
    this.name = "JsonRpcError";
  }
}

function isJsonRpcRequest(value: unknown): value is JsonRpcRequest {
  if (!isRecord(value)) return false;
  if (value.jsonrpc !== "2.0" || typeof value.method !== "string") return false;
  if (
    "id" in value && value.id !== undefined &&
    typeof value.id !== "string" && typeof value.id !== "number"
  ) return false;
  return !("params" in value && value.params !== undefined && !isRecord(value.params));
}

function errorResponse(
  id: number | string | undefined,
  code: number,
  message: string,
): string {
  return JSON.stringify({ jsonrpc: "2.0", id: id ?? null, error: { code, message } });
}

function okResponse(
  id: number | string | undefined,
  result: Record<string, unknown>,
): string {
  return id === undefined ? "" : JSON.stringify({ jsonrpc: "2.0", id, result });
}

/** v4.1.0: every request is handled independently. JSON-RPC ids attribute
 *  responses; the per-loop queue and the synchronous control lane provide the
 *  ordering that matters. A global request promise chain would make one slow
 *  evidence command block status/pause/stop. */
type DispatchClass = "read-only" | "control" | "mutation";

const READ_ONLY_TOOLS = new Set(["loopforge_status", "loopforge_replay"]);
const CONTROL_TOOLS = new Set(["loopforge_pause", "loopforge_stop"]);

function dispatchClass(toolName: string | undefined): DispatchClass {
  if (toolName && READ_ONLY_TOOLS.has(toolName)) return "read-only";
  if (toolName && CONTROL_TOOLS.has(toolName)) return "control";
  return "mutation";
}

/** v4.1.0: a single writer for stdout with backpressure and EPIPE tolerance.
 *  Concurrent handlers may complete out of order; the writer keeps whole
 *  lines intact and shutdown drains it. */
class ResponseWriter {
  private tail: Promise<void> = Promise.resolve();
  private failed = false;

  write(line: string): void {
    if (!line || this.failed) return;
    this.tail = this.tail.then(() => new Promise<void>((resolveWrite) => {
      if (this.failed) {
        resolveWrite();
        return;
      }
      try {
        process.stdout.write(`${line}\n`, (error) => {
          if (error) this.fail(error);
          resolveWrite();
        });
      } catch (error) {
        this.fail(error);
        resolveWrite();
      }
    }));
  }

  /** A closed client pipe must not crash the server. Later responses are
   *  dropped; the process can finish its in-flight work and exit cleanly. */
  fail(error: unknown): void {
    if (this.failed) return;
    this.failed = true;
    process.stderr.write(`[loopforge-mcp] stdout closed: ${String(error)}\n`);
  }

  async drain(): Promise<void> {
    await this.tail.catch(() => {});
  }
}

export class McpServer {
  private readonly mgr: SessionManager;
  private readonly writer = new ResponseWriter();
  private interface: ReturnType<typeof createInterface> | undefined;
  private closing = false;
  private shutdownPromise: Promise<void> | undefined;

  constructor(store?: LoopStore) {
    this.mgr = new SessionManager(store);
  }

  start(): void {
    const resumed = this.mgr.autoResumeAll();
    if (resumed > 0) {
      process.stderr.write(`[loopforge-mcp] auto-resumed ${resumed} session(s)\n`);
    }
    // stdout errors (EPIPE in particular) must never surface as an unhandled
    // stream error.
    process.stdout.on("error", (error) => this.writer.fail(error));
    const rl = createInterface({ input: process.stdin });
    this.interface = rl;
    rl.on("line", (line: string) => {
      void this.handleLine(line).catch((error) => {
        process.stderr.write(`[loopforge-mcp] request error: ${String(error)}\n`);
      });
    });
    rl.once("close", () => { void this.shutdown(); });
    process.stderr.write(`[loopforge-mcp] v${SERVER_INFO.version} started\n`);
  }

  /** v4.1.0: closing = stop intake → abort/drain loop queues → flush terminal
   *  notifications → drain the writer → release leases. Idempotent. */
  async shutdown(options: { timeoutMs?: number } = {}): Promise<void> {
    if (this.shutdownPromise) return this.shutdownPromise;
    this.closing = true;
    this.shutdownPromise = (async () => {
      try {
        this.interface?.close();
      } catch {
        // Already closed.
      }
      await this.mgr.shutdown(options);
      await this.writer.drain();
      this.mgr.close();
    })();
    return this.shutdownPromise;
  }

  private emitResponse(response: string): void {
    this.trace("response", response);
    this.writer.write(response);
  }

  private async handleLine(line: string): Promise<void> {
    this.trace("request", line);
    if (this.closing) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      this.emitResponse(errorResponse(undefined, -32700, "Parse error"));
      return;
    }
    if (!isJsonRpcRequest(parsed)) {
      this.emitResponse(errorResponse(undefined, -32600, "Invalid Request"));
      return;
    }
    if (parsed.id === undefined) return;
    try {
      const result = await this.dispatch(parsed);
      this.emitResponse(okResponse(parsed.id, result));
    } catch (error) {
      if (this.closing) return;
      const message = error instanceof Error ? error.message : String(error);
      const code = error instanceof JsonRpcError ? error.code : -32603;
      this.emitResponse(errorResponse(parsed.id, code, message));
    }
  }

  private trace(direction: "request" | "response", payload: string): void {
    const path = process.env.LOOPFORGE_MCP_TRACE;
    if (!path || !payload) return;
    try {
      appendFileSync(path, `${JSON.stringify({ direction, payload })}\n`, "utf8");
    } catch {
      // Diagnostics must never change MCP behavior.
    }
  }

  private async dispatch(req: JsonRpcRequest): Promise<Record<string, unknown>> {
    if (req.method === "initialize") {
      const requestedVersion = typeof req.params?.protocolVersion === "string"
        ? req.params.protocolVersion
        : "";
      const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.has(requestedVersion)
        ? requestedVersion
        : LATEST_PROTOCOL_VERSION;
      return {
        // Negotiate the client's synchronous MCP revision. LoopForge does not
        // advertise Tasks, so newer task-capable revisions remain unsupported.
        protocolVersion,
        capabilities: { tools: {} },
        serverInfo: SERVER_INFO,
        instructions: SERVER_INSTRUCTIONS,
      };
    }
    // v3.7.1: the two gate tools are hidden when policy.gate.enabled=false
    // (the default) — they are opt-in governance, not a stable surface.
    if (req.method === "tools/list") {
      const tools = getPolicy().gate.enabled
        ? TOOL_SCHEMAS
        : TOOL_SCHEMAS.filter(
            (tool) => tool.name !== "loopforge_gate_check" &&
              tool.name !== "loopforge_gate_resolve",
          );
      return { tools };
    }
    if (req.method !== "tools/call") {
      throw new JsonRpcError(-32601, `Unknown method: ${req.method}`);
    }

    const params = req.params ?? {};
    if (typeof params.name !== "string" || !params.name) {
      throw new JsonRpcError(-32602, "tools/call requires a tool name");
    }
    if (params.arguments !== undefined && !isRecord(params.arguments)) {
      throw new JsonRpcError(-32602, "tools/call arguments must be an object");
    }
    if ("task" in params) {
      throw new JsonRpcError(
        -32602,
        "LoopForge tools do not support MCP Tasks; let the Agent drive the loop",
      );
    }
    // The lane is a transport property: read-only tools never queue, control
    // tools bump the loop generation synchronously, and mutations use the
    // per-loop FIFO. Their handlers own the scheduling; this call documents
    // the classification at the boundary.
    dispatchClass(params.name);
    return this.executeTool(
      params.name,
      (params.arguments as Record<string, unknown> | undefined) ?? {},
    ) as unknown as Record<string, unknown>;
  }

  private async executeTool(
    name: string,
    args: Record<string, unknown>,
  ): Promise<McpToolResult> {
    const handler = TOOL_HANDLERS[name];
    if (!handler) throw new JsonRpcError(-32602, `Unknown tool: ${name}`);
    try {
      validateToolDispatchInput(name, args);
    } catch (error) {
      if (error instanceof ToolInputValidationError) {
        throw new JsonRpcError(-32602, error.message);
      }
      throw error;
    }
    const output = await handler(this.mgr, args);
    // v3.8: the uniform tool result envelope — every tool answers with
    // { ok: true, ...payload } or { ok: false, error: ToolError }. Handlers
    // keep returning their in-band error string; this boundary is the single
    // place that turns it into the wire contract.
    const wrapped = applyToolEnvelope(output);
    // v2.14: enforce the declared output contracts — a handler output that
    // violates its outputSchema is a contract bug, surfaced as a clean
    // JSON-RPC error instead of silently shipping a schema-violating result.
    try {
      validateToolOutput(name, wrapped);
    } catch (error) {
      if (error instanceof ToolInputValidationError) {
        throw new JsonRpcError(-32603, `Tool "${name}" returned schema-violating output: ${error.message}`);
      }
      throw error;
    }
    const isError = wrapped.ok === false;

    // Extract the compiled prompt (present in start/next/resume responses).
    // MCP content annotations signal priority to the host so it can
    // preserve critical assistant-facing content during compaction.
    const prompt = typeof output.prompt === "string" && output.prompt.length > 0
      ? output.prompt
      : null;

    const content: McpContentItem[] = [];

    if (prompt) {
      // Primary: the actionable prompt as raw text — no JSON wrapper so
      // the model reads the instructions immediately.
      content.push({
        type: "text",
        text: prompt,
        annotations: { priority: 1.0, audience: ["assistant"] },
      });

      // Secondary: structured metadata (sessionId, round, level, warnings,
      // enforcementAction, etc.) without the prompt.
      const { prompt: _prompt, ...meta } = wrapped;
      content.push({
        type: "text",
        text: JSON.stringify(meta),
        annotations: { priority: 0.3, audience: ["assistant"] },
      });
    } else if (isError) {
      content.push({
        type: "text",
        text: JSON.stringify(wrapped),
        annotations: { priority: 1.0, audience: ["user", "assistant"] },
      });
    } else {
      // Non-prompt tools (status, list, replay, health, pause)
      content.push({
        type: "text",
        text: JSON.stringify(wrapped),
        annotations: { priority: 0.5, audience: ["assistant"] },
      });
    }

    // Protocol 2024-11-05 defines CallToolResult as content plus optional
    // isError. Newer structuredContent fields make strict older clients reject
    // otherwise valid success responses as an unknown result variant.
    return isError ? { content, isError: true } : { content };
  }
}
