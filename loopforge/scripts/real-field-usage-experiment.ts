/*
 * Stateless payload harness for LoopForge 4.1.2. It checks model output against
 * the live loopforge_next evaluation schema, but does not measure autonomous
 * field use or same-invocation continuity.
 *
 * Opt-in behavior experiment. Run after `npm run build` with:
 *   node --experimental-strip-types scripts/real-field-usage-experiment.ts
 *
 * The runner never invents an evaluation. A missing or malformed model
 * response is recorded as a failed experiment instead of being repaired.
 *
 * The runner starts a fresh `codex exec` process for EVERY round. A prompt
 * that continues an earlier model invocation is therefore recompiled first
 * with `loopforge_resume(loopId, invocationLost: true)` (D11); otherwise the
 * experiment would silently test a context boundary that does not exist.
 */
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

type Json = Record<string, unknown>;

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const cli = join(root, "dist", "cli.js");
const codex = process.platform === "win32" ? "codex.exe" : "codex";
const workspace = mkdtempSync(join(tmpdir(), "loopforge-real-fields-"));
const modelWorkspace = mkdtempSync(join(tmpdir(), "loopforge-field-model-"));
const modelSchema = join(modelWorkspace, "evaluation.schema.json");
const loopId = `real-fields-${Date.now()}`;
const task = [
  "Produce an accurate LoopForge evaluation for the task using only facts in the current prompt.",
  "This harness does not expose repository files or task-execution tools, so do not claim work or verification that is not evidenced in the prompt.",
].join(" ");

function mcp(): ChildProcessWithoutNullStreams {
  return spawn(process.execPath, [cli, "mcp"], {
    cwd: workspace,
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env },
  });
}

class Client {
  private readonly child = mcp();
  private nextId = 1;
  private readonly pending = new Map<number, (value: Json) => void>();
  private failure: string | undefined;
  private processClosed = false;

  constructor() {
    const lines = createInterface({ input: this.child.stdout });
    this.child.stderr.resume();
    lines.on("line", (line) => {
      try {
        const message = JSON.parse(line) as { id?: number; result?: Json; error?: Json };
        if (typeof message.id !== "number") return;
        const resolveResult = this.pending.get(message.id);
        if (!resolveResult) return;
        this.pending.delete(message.id);
        resolveResult(message.error ? { error: message.error } : message.result ?? {});
      } catch {
        // MCP may emit diagnostic lines; JSON-RPC responses remain correlated.
      }
    });
    this.child.on("error", (error) => this.fail(`MCP process error: ${error.message}`));
    this.child.stdin.on("error", (error) => this.fail(`MCP stdin error: ${error.message}`));
    this.child.on("exit", (code, signal) => {
      this.fail(`MCP process exited (code=${code ?? "null"}, signal=${signal ?? "null"})`);
    });
    this.child.once("close", () => { this.processClosed = true; });
  }

  async initialize(): Promise<Json> {
    const initialized = await this.request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "loopforge-field-evaluation", version: "1.0.0" },
    });
    if (hasToolError(initialized)) {
      throw new Error(`MCP initialization failed: ${JSON.stringify(initialized)}`);
    }
    this.notify("notifications/initialized");

    const tools = await this.request("tools/list", {});
    if (hasToolError(tools)) {
      throw new Error(`MCP tools/list failed: ${JSON.stringify(tools)}`);
    }
    return tools;
  }

  call(name: string, args: Json): Promise<Json> {
    return this.request("tools/call", { name, arguments: args });
  }

  private request(method: string, params: Json): Promise<Json> {
    if (this.failure) return Promise.resolve({ transportError: this.failure });
    const id = this.nextId++;
    return new Promise((resolveResult) => {
      const timeout = setTimeout(() => {
        const pending = this.pending.get(id);
        if (!pending) return;
        this.pending.delete(id);
        this.fail(`${method} timed out after 180 seconds`);
        resolveResult({ transportError: this.failure });
        this.child.kill();
      }, 180_000);
      this.pending.set(id, (value) => {
        clearTimeout(timeout);
        resolveResult(value);
      });
      try {
        this.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      } catch (error) {
        this.pending.delete(id);
        clearTimeout(timeout);
        resolveResult({ transportError: error instanceof Error ? error.message : String(error) });
      }
    });
  }

  async close(): Promise<void> {
    this.fail("MCP client closed");
    if (this.hasExited()) return;
    this.child.stdin.end();
    if (await this.waitForClose(10_000)) return;

    this.child.kill();
    if (await this.waitForClose(5_000)) return;
    throw new Error(`MCP process ${this.child.pid ?? "unknown"} did not exit after termination`);
  }

  private notify(method: string): void {
    this.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method }) + "\n");
  }

  private hasExited(): boolean {
    return this.processClosed || this.child.exitCode !== null || this.child.signalCode !== null;
  }

  private waitForClose(timeoutMs: number): Promise<boolean> {
    if (this.hasExited()) return Promise.resolve(true);
    return new Promise((resolveResult) => {
      const onClose = () => {
        clearTimeout(timeout);
        resolveResult(true);
      };
      const timeout = setTimeout(() => {
        this.child.removeListener("close", onClose);
        resolveResult(false);
      }, timeoutMs);
      this.child.once("close", onClose);
    });
  }

  private fail(reason: string): void {
    this.failure ??= reason;
    for (const [id, resolveResult] of this.pending) {
      this.pending.delete(id);
      resolveResult({ transportError: this.failure });
    }
  }
}

function modelJson(prompt: string, evaluationSchema: Json): { value: Json | null; diagnostic?: Json } {
  const instruction = `You are an evaluation-payload generator inside a test harness. Do not execute commands, inspect files, call MCP tools, or try to continue the LoopForge task. Return exactly one JSON evaluation object for the harness to submit. Use the live LoopForge tool schema below and the supplied prompt as the only sources of field meaning and evidence. Do not invent task actions, results, or events. Do not use markdown or commentary.\n\nLIVE LOOPFORGE EVALUATION SCHEMA:\n${JSON.stringify(evaluationSchema)}\n\nLOOPFORGE PROMPT:\n${prompt}`;
  const result = spawnSync(codex, ["exec", "--ephemeral", "--json", "--skip-git-repo-check", "--output-schema", modelSchema, "-s", "read-only", "-"], {
    cwd: modelWorkspace,
    input: instruction,
    encoding: "utf8",
    timeout: 180_000,
  });
  let candidate: Json | null = null;
  for (const line of String(result.stdout).split(/\r?\n/)) {
    try {
      const event = JSON.parse(line) as { item?: { type?: string; text?: string } };
      if (event.item?.type === "agent_message" && typeof event.item.text === "string") {
        try {
          const parsed: unknown = JSON.parse(event.item.text);
          candidate = isRecord(parsed) ? parsed : null;
        } catch { /* keep looking */ }
      }
    } catch { /* diagnostics are not model output */ }
  }
  const succeeded = result.status === 0 && !result.error && !result.signal;
  return {
    value: succeeded ? candidate : null,
    diagnostic: succeeded && candidate
      ? undefined
      : {
          status: result.status,
          signal: result.signal,
          error: result.error?.message,
          stderr: String(result.stderr).slice(-4000),
          stdout: String(result.stdout).slice(-4000),
        },
  };
}

function extract(result: Json): Json {
  const structured = result.structuredContent;
  if (structured && typeof structured === "object" && !Array.isArray(structured)) return structured as Json;
  const content = result.content;
  if (Array.isArray(content)) {
    let prompt: string | undefined;
    for (const item of content) {
      if (!item || typeof item !== "object") continue;
      const text = (item as Json).text;
      if (typeof text !== "string") continue;
      try {
        const parsed = JSON.parse(text) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          return prompt && (parsed as Json).prompt === undefined ? { ...(parsed as Json), prompt } : parsed as Json;
        }
      } catch { /* non-JSON human text */ }
      prompt ??= text;
    }
  }
  return result;
}

function fields(evaluation: Json | null): string[] {
  if (!evaluation) return [];
  return ["outcome", "should_continue", "output_summary", "claims", "discovered_constraints", "retracted_constraints", "worker_results", "objective_refinement", "blocker", "gate_ids", "memory_patch", "next_context"]
    .filter((key) => evaluation[key] !== undefined);
}

function stringValues(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(stringValues);
  if (value && typeof value === "object") {
    return Object.values(value as Json).flatMap(stringValues);
  }
  return [];
}

function upsertIds(evaluation: Json | null): string[] {
  const patch = evaluation?.memory_patch;
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) return [];
  const upsert = (patch as Json).upsert;
  if (!Array.isArray(upsert)) return [];
  return upsert
    .map((entry) => entry && typeof entry === "object" ? (entry as Json).id : undefined)
    .filter((id): id is string => typeof id === "string");
}

function isRecord(value: unknown): value is Json {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isSubmissionHandle(value: unknown): value is Json {
  if (!isRecord(value)) return false;
  const keys = Object.keys(value);
  return keys.length === 3 &&
    keys.includes("sessionId") &&
    keys.includes("roundId") &&
    keys.includes("transactionId") &&
    typeof value.sessionId === "string" && value.sessionId.length > 0 &&
    typeof value.roundId === "string" && value.roundId.length > 0 &&
    typeof value.transactionId === "string" && value.transactionId.length > 0;
}

function hasToolError(value: Json): boolean {
  return value.isError === true || value.ok === false ||
    hasErrorValue(value.transportError) ||
    hasErrorValue(value.error) ||
    hasErrorValue(value.submissionError);
}

function hasErrorValue(value: unknown): boolean {
  return value !== undefined && value !== null && value !== false;
}

function sameReceipt(summary: unknown, full: unknown): boolean {
  if (!isRecord(summary) || !isRecord(full)) return false;
  return typeof summary.round_id === "string" &&
    summary.round_id === full.round_id &&
    typeof summary.attempt === "number" &&
    summary.attempt === full.attempt &&
    summary.disposition === full.disposition &&
    (summary.loop_stop_reason === undefined ||
      summary.loop_stop_reason === full.loop_stop_reason);
}

function evaluationSchemaFromTools(toolsResult: Json): Json {
  const tools = toolsResult.tools;
  if (!Array.isArray(tools)) throw new Error("MCP tools/list returned no tools array");
  const nextTool = tools.find((tool) => isRecord(tool) && tool.name === "loopforge_next");
  if (!isRecord(nextTool) || !isRecord(nextTool.inputSchema)) {
    throw new Error("MCP tools/list returned no loopforge_next input schema");
  }
  const properties = nextTool.inputSchema.properties;
  if (!isRecord(properties) || !isRecord(properties.evaluation)) {
    throw new Error("loopforge_next schema has no evaluation schema");
  }
  const evaluation = properties.evaluation;
  const required = evaluation.required;
  if (!Array.isArray(required) ||
      !["outcome", "should_continue", "memory_patch"].every((key) => required.includes(key))) {
    throw new Error("loopforge_next evaluation schema is missing required fields");
  }
  if (!isRecord(evaluation.properties) ||
      !Object.hasOwn(evaluation.properties, "next_context")) {
    throw new Error("loopforge_next evaluation schema has no next_context field");
  }
  return evaluation;
}

const client = new Client();
const trace: Json[] = [];
let runFailed = false;
let loopStopped = false;
try {
  const toolsResult = await client.initialize();
  const evaluationSchema = evaluationSchemaFromTools(toolsResult);
  writeFileSync(modelSchema, JSON.stringify(evaluationSchema, null, 2), "utf8");
  const started = extract(await client.call("loopforge_start", {
    loopId,
    task,
    maxRounds: 8,
    criteria: ["The harness receives one schema-valid evaluation per round."],
    constraints: ["Use only evidence present in the prompt or workspace.", "Do not fabricate optional fields."],
  }));
  let sessionId = String(started.sessionId ?? "");
  let submissionHandle = isSubmissionHandle(started.submissionHandle)
    ? started.submissionHandle
    : undefined;
  let current = started;
  trace.push({ round: 0, start_keys: Object.keys(started), start_prompt_length: typeof started.prompt === "string" ? started.prompt.length : -1, start_response: started });
  if (!sessionId || !submissionHandle || typeof started.prompt !== "string") {
    runFailed = true;
    trace.push({ round: 0, start_response: started, error: "loopforge_start did not return sessionId, a valid submissionHandle, and a prompt" });
  }
  for (let round = 1; round <= 8 && sessionId && submissionHandle; round += 1) {
    // A fresh `codex exec` per round is a fresh host invocation. Any prompt
    // that continues an earlier model conversation must be declared lost.
    if (current.contextMode && current.contextMode !== "fresh_invocation") {
      const resumed = extract(await client.call("loopforge_resume", {
        loopId,
        invocationLost: true,
      }));
      trace.push({
        round,
        event: "invocation_lost_recompile",
        prior_context_mode: current.contextMode,
        prior_context_reason: current.contextReason,
        context_mode: resumed.contextMode,
        context_reason: resumed.contextReason,
        recompiled: typeof resumed.prompt === "string",
      });
      if (typeof resumed.prompt !== "string") {
        runFailed = true;
        trace.push({ round, error: "invocationLost resume returned no prompt", response: resumed });
        break;
      }
      if (!isSubmissionHandle(resumed.submissionHandle)) {
        runFailed = true;
        trace.push({ round, error: "invocationLost resume returned no valid submissionHandle", response: resumed });
        break;
      }
      current = resumed;
      submissionHandle = resumed.submissionHandle;
    }
    if (typeof current.prompt !== "string") {
      runFailed = true;
      trace.push({ round, error: "held LoopForge response returned no prompt", response: current });
      break;
    }
    const modelResult = modelJson(current.prompt, evaluationSchema);
    const evaluation = modelResult.value;
    const submittedFields = fields(evaluation);
    if (!evaluation) {
      runFailed = true;
      trace.push({ round, context_mode: current.contextMode, context_reason: current.contextReason, model_response: "unparseable_or_unavailable", diagnostic: modelResult.diagnostic, submitted_fields: [] });
      break;
    }
    const next = extract(await client.call("loopforge_next", { submissionHandle, evaluation }));
    if (hasToolError(next)) {
      runFailed = true;
      trace.push({
        round,
        context_mode: current.contextMode ?? null,
        context_reason: current.contextReason ?? null,
        guidance_id: current.guidanceId ?? null,
        submitted_fields: submittedFields,
        evaluation,
        submission_error: next.submissionError ?? next.error ?? next.transportError,
        submission_response: next,
      });
      break;
    }
    // The per-round response carries the receipt SUMMARY (non-saved reports
    // only); the field-usage metrics need every report's handling, which the
    // full receipt on loopforge_status keeps.
    const status = extract(await client.call("loopforge_status", { loopId }));
    const receiptMatches = !hasToolError(status) &&
      sameReceipt(next.submission_receipt, status.last_submission);
    if (!receiptMatches) runFailed = true;
    const receipt = receiptMatches
      ? status.last_submission
      : next.submission_receipt ?? null;
    const nextPrompt = String(next.prompt ?? "");
    const memoryIds = upsertIds(evaluation);
    trace.push({
      round,
      context_mode: current.contextMode ?? null,
      context_reason: current.contextReason ?? null,
      guidance_id: current.guidanceId ?? null,
      submitted_fields: submittedFields,
      evaluation,
      receipt,
      receipt_source: receiptMatches ? "status_full" : receipt ? "response_summary" : "missing",
      receipt_status_error: hasToolError(status) ? status.error ?? status.transportError : null,
      next_context_mode: next.contextMode ?? null,
      next_context_reason: next.contextReason ?? null,
      next_guidance_id: next.guidanceId ?? null,
      next_prompt_contains_submitted_text: submittedFields
        .flatMap((key) => stringValues(evaluation[key]))
        .some((text) => text.length > 0 && nextPrompt.includes(text)),
      next_prompt_contains_memory_ids: memoryIds.length === 0
        ? null
        : memoryIds.every((id) => nextPrompt.includes(id)),
    });
    if (next.stopReason || next.status === "completed" || next.status === "stopped" || next.prompt === null) {
      loopStopped = true;
      break;
    }
    if (typeof next.prompt !== "string" || !isSubmissionHandle(next.submissionHandle)) {
      runFailed = true;
      trace.push({ round, error: "continuing loopforge_next response returned no prompt or valid submissionHandle", response: next });
      break;
    }
    current = next;
    submissionHandle = next.submissionHandle;
  }
  if (!runFailed && !loopStopped) {
    runFailed = true;
    trace.push({ error: "runner reached its round limit without observing a stop response" });
  }
} catch (error) {
  runFailed = true;
  trace.push({ event: "runner_error", error: error instanceof Error ? error.message : String(error) });
} finally {
  try {
    await client.close();
  } catch (error) {
    runFailed = true;
    trace.push({ event: "shutdown_error", error: error instanceof Error ? error.message : String(error) });
  }
}

const output = join(root, `real-field-usage-${loopId}.json`);
writeFileSync(output, JSON.stringify({ loopId, workspace, status: runFailed ? "incomplete" : "completed", trace }, null, 2));
console.log(JSON.stringify({ output, loopId, status: runFailed ? "incomplete" : "completed", trace }, null, 2));
if (runFailed) process.exitCode = 1;
