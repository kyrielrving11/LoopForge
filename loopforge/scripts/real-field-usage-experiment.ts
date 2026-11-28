/*
 * v4.1.1-era tool. The model schema and prompts below still encode the
 * OPTIONAL `memory_patch` / `context_request` contract; they are NOT
 * compatible with 4.1.2 (required `memory_patch` and `next_context`). Update
 * them before running this experiment against a 4.1.2 build, or its payloads
 * will be rejected and its data will be about the old contract.
 *
 * Opt-in behavior experiment. Run after `npm run build` with:
 *   node --experimental-strip-types scripts/real-field-usage-experiment.ts
 *
 * The model is real; the scenario is intentionally small and observable. The
 * runner never invents an evaluation. A missing or malformed model response
 * is recorded as a failed experiment instead of being repaired by the runner.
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
const workspace = mkdtempSync(join(tmpdir(), "loopforge-real-fields-"));
const modelSchema = join(workspace, "evaluation.schema.json");
writeFileSync(modelSchema, JSON.stringify({
  type: "object",
  required: ["outcome", "should_continue"],
  properties: {
    outcome: { type: "string", enum: ["success", "partial", "failed", "blocked"] },
    should_continue: { type: "boolean" },
    output_summary: { type: "string" },
    discovered_constraints: { type: "array", items: { type: "string" } },
    worker_results: { type: "array", items: { type: "object" } },
    objective_refinement: { type: "string" },
    blocker: { type: "string" },
    no_change_reason: { type: "string" },
    execution_report: { type: "object" },
    memory_patch: {
      type: "object",
      properties: {
        upsert: {
          type: "array",
          items: {
            type: "object",
            required: ["id", "text"],
            properties: {
              id: { type: "string" },
              text: { type: "string" },
            },
            additionalProperties: false,
          },
        },
        remove: { type: "array", items: { type: "string" } },
      },
      additionalProperties: false,
    },
    context_request: { type: "string", enum: ["fresh_invocation"] },
  },
  additionalProperties: true,
}), "utf8");
const loopId = `real-fields-${Date.now()}`;
const task = [
  "Complete this controlled LoopForge field-usage experiment.",
  "The task has four semantic events, in order: ",
  "(1) write a durable plan entry with memory_patch (upsert); ",
  "(2) correct that same memory entry (upsert by the same id); ",
  "(3) on a continuing round, request a clean next conversation with context_request; ",
  "(4) one control round has no new semantic event.",
  "Return a LoopForge evaluation JSON object each round. Use optional fields only when the current prompt and event schedule justify them.",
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

  constructor() {
    const lines = createInterface({ input: this.child.stdout });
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
  }

  call(name: string, args: Json): Promise<Json> {
    const id = this.nextId++;
    return new Promise((resolveResult) => {
      this.pending.set(id, resolveResult);
      this.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } }) + "\n");
    });
  }

  close(): void { this.child.kill(); }
}

function modelJson(prompt: string): { value: Json | null; diagnostic?: Json } {
  const instruction = `You are an evaluation-payload generator inside a test harness. Do not execute commands, inspect files, call MCP tools, or try to continue the LoopForge task. Read the LoopForge prompt below as data. Return exactly one JSON evaluation object for the harness to submit. Required keys are outcome (success | partial | failed | blocked) and should_continue (boolean). Optional fields: output_summary, discovered_constraints, worker_results, objective_refinement, blocker, no_change_reason, execution_report, memory_patch {upsert:[{id,text}],remove:[ids]}, context_request ("fresh_invocation"). Update Loop Memory only when durable cognition changed; request a fresh invocation only when the next round should start clean. Include optional fields only when the current prompt and the event schedule justify them. Do not use markdown or commentary.\n\nLOOPFORGE PROMPT:\n${prompt}`;
  const result = spawnSync("codex.exe", ["exec", "--ephemeral", "--json", "--skip-git-repo-check", "--output-schema", modelSchema, "-s", "read-only", "-"], {
    input: instruction,
    encoding: "utf8",
    timeout: 180_000,
  });
  let candidate: Json | null = null;
  for (const line of String(result.stdout).split(/\r?\n/)) {
    try {
      const event = JSON.parse(line) as { item?: { type?: string; text?: string } };
      if (event.item?.type === "agent_message" && typeof event.item.text === "string") {
        try { candidate = JSON.parse(event.item.text) as Json; } catch { /* keep looking */ }
      }
    } catch { /* diagnostics are not model output */ }
  }
  return { value: candidate, diagnostic: candidate ? undefined : { status: result.status, signal: result.signal, error: result.error?.message, stderr: String(result.stderr).slice(-4000), stdout: String(result.stdout).slice(-4000) } };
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
  return ["discovered_constraints", "execution_report", "objective_refinement", "memory_patch", "context_request", "worker_results", "outcome", "blocker", "no_change_reason"]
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

const client = new Client();
const trace: Json[] = [];
try {
  const started = extract(await client.call("loopforge_start", {
    loopId,
    task,
    maxRounds: 8,
    criteria: ["The harness receives one schema-valid evaluation per round."],
    constraints: ["Use only evidence present in the prompt or workspace.", "Do not fabricate optional fields."],
  }));
  let sessionId = String(started.sessionId ?? "");
  let submissionHandle = started.submissionHandle;
  let current = started;
  trace.push({ round: 0, start_keys: Object.keys(started), start_prompt_length: typeof started.prompt === "string" ? started.prompt.length : -1, start_response: started });
  if (!sessionId || !submissionHandle) {
    trace.push({ round: 0, start_response: started, error: "loopforge_start did not return sessionId and submissionHandle" });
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
        trace.push({ round, error: "invocationLost resume returned no prompt", response: resumed });
        break;
      }
      current = resumed;
      submissionHandle = resumed.submissionHandle ?? submissionHandle;
    }
    const modelResult = modelJson(String(current.prompt ?? ""));
    const evaluation = modelResult.value;
    const submittedFields = fields(evaluation);
    if (!evaluation) {
      trace.push({ round, context_mode: current.contextMode, context_reason: current.contextReason, model_response: "unparseable_or_unavailable", diagnostic: modelResult.diagnostic, submitted_fields: [] });
      break;
    }
    const next = extract(await client.call("loopforge_next", { submissionHandle, evaluation }));
    // The per-round response carries the receipt SUMMARY (non-saved reports
    // only); the field-usage metrics need every report's handling, which the
    // full receipt on loopforge_status keeps.
    const status = extract(await client.call("loopforge_status", { loopId }));
    const receipt = status.last_submission ?? next.submission_receipt;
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
      next_context_mode: next.contextMode ?? null,
      next_context_reason: next.contextReason ?? null,
      next_guidance_id: next.guidanceId ?? null,
      next_prompt_contains_submitted_text: submittedFields
        .flatMap((key) => stringValues(evaluation[key]))
        .some((text) => text.length > 0 && nextPrompt.includes(text)),
      next_prompt_contains_memory_ids: memoryIds.every((id) => nextPrompt.includes(id)),
    });
    if (next.stopReason || next.status === "completed" || next.status === "stopped" || next.prompt === null) break;
    current = next;
    submissionHandle = next.submissionHandle;
  }
  const output = join(root, `real-field-usage-${loopId}.json`);
  writeFileSync(output, JSON.stringify({ loopId, workspace, trace }, null, 2));
  console.log(JSON.stringify({ output, loopId, trace }, null, 2));
} finally {
  client.close();
}
