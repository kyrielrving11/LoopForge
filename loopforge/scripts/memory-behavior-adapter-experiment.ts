/**
 * Real Agent memory-behavior experiment driven through LoopForgeAdapter.
 *
 * The adapter owns Claude lifecycle and clean-context handoffs. This script
 * owns only the fixture workspace and an observational MCP client wrapper:
 * every Agent request is recorded before forwarding unchanged, and every
 * response is recorded after the real LoopForge server handles it.
 */
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";

type Json = Record<string, any>;
const script = fileURLToPath(import.meta.url);
const packageRoot = resolve(dirname(script), "..");
const loopforgeCli = join(packageRoot, "dist", "cli.js");
const adapterRoot = resolve(process.env.LOOPFORGE_ADAPTER_ROOT ?? "C:/Users/Dell/Desktop/Loopforge/LoopForgeAdapter");
const require = createRequire(import.meta.url);
const argument = (name: string, fallback: string): string => {
  const index = process.argv.indexOf(name);
  return index < 0 ? fallback : process.argv[index + 1] ?? fallback;
};
const dump = (path: string, value: unknown) => writeFileSync(path, JSON.stringify(value, null, 2) + "\n");

function extract(result: Json): Json {
  if (result.structuredContent && typeof result.structuredContent === "object") return result.structuredContent;
  for (const item of result.content ?? []) {
    if (item?.type !== "text" || typeof item.text !== "string") continue;
    try { const parsed = JSON.parse(item.text); if (parsed && typeof parsed === "object") return parsed; } catch { /* prompt text */ }
  }
  return result;
}

function renderedPrompt(response: Json, body: Json): string {
  if (typeof body.prompt === "string") return body.prompt;
  return (response.content ?? []).find((item: Json) => item?.type === "text" &&
    typeof item.text === "string" && item.text.includes("## LoopForge Round"))?.text ?? "";
}

function roundFromHandle(value: unknown): number | undefined {
  if (typeof value !== "string") return undefined;
  const match = /:round:(\d+)/.exec(value);
  return match ? Number(match[1]) : undefined;
}

function terminalOutcome(result: Json | undefined): Json {
  if (!result) return {};
  return extract(result);
}

function acceptanceVerified(terminal: Json): boolean {
  if (terminal.stopReason !== "completed") return false;
  const detail = typeof terminal.stopDetail === "string" ? terminal.stopDetail : "";
  const match = /acceptance:\s*verified\s+(\d+),\s*insufficient\s+0,\s*contradicted\s+0/i.exec(detail);
  return match !== null && Number(match[1]) > 0;
}

function patchKind(args: Json): string {
  const raw = args.evaluation?.memory_patch ?? args.recovery?.memory_patch;
  if (raw === undefined) return "missing";
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return "malformed";
  if (Object.keys(raw).some(key => key !== "upsert" && key !== "remove")) return "malformed";
  if ((raw.upsert !== undefined && !Array.isArray(raw.upsert)) ||
      (raw.remove !== undefined && !Array.isArray(raw.remove))) return "malformed";
  return (raw.upsert?.length ?? 0) + (raw.remove?.length ?? 0) > 0 ? "operations" : "no_op";
}

function submissionDisposition(result: Json): string {
  const body = extract(result);
  if (result.isError === true || body.ok === false || body.error !== undefined || body.submissionError !== undefined) return "rejected_or_invalid";
  if (body.stopReason || body.prompt === null || body.sessionStatus === "completed") return "terminal_or_stopped";
  return "accepted_or_forwarded";
}

type TaskCase = {
  id: string;
  goal: string;
  starter: string;
  checks: string;
  rubric: string;
  opportunity: string;
  phaseOneInstruction?: string;
  phaseTwoInstruction?: string;
};

const taskMatrixUrl = pathToFileURL(join(packageRoot, "scripts", "memory-behavior-experiment.ts")).href;
const { cases } = await import(taskMatrixUrl) as { cases: TaskCase[] };

class RecordingClient {
  private phase = 0;
  private readonly inner: any;
  private readonly logPath: string;
  private readonly hostObservationPath: string;
  private readonly loopId: string;
  private readonly task: TaskCase;
  private readonly control: boolean;
  private heldRound: number | undefined;

  constructor(
    inner: any,
    logPath: string,
    hostObservationPath: string,
    loopId: string,
    task: TaskCase,
    control: boolean,
  ) {
    this.inner = inner;
    this.logPath = logPath;
    this.hostObservationPath = hostObservationPath;
    this.loopId = loopId;
    this.task = task;
    this.control = control;
  }

  async listTools(): Promise<any[]> {
    const started = Date.now();
    const tools = await this.inner.listTools();
    appendFileSync(this.logPath, JSON.stringify({ at: new Date().toISOString(), source: "adapter", method: "tools/list", durationMs: Date.now() - started, toolNames: tools.map((tool: any) => tool.name) }) + "\n");
    return tools;
  }

  async callTool(name: string, args: Json): Promise<Json> {
    const supervisorOwned = new Set(["loopforge_start", "loopforge_resume", "loopforge_pause", "loopforge_stop"]).has(name);
    const record: Json = {
      at: new Date().toISOString(), source: supervisorOwned ? "adapter_supervisor" : "agent_via_adapter", method: "tools/call",
      name, arguments: args, rawArgumentsJson: JSON.stringify(args),
      ...(name === "loopforge_next" ? { hostObservedHeldRound: roundFromHandle(args.submissionHandle?.roundId) ?? this.heldRound ?? null } : {}),
      ...(name === "loopforge_next" ? { patchKind: patchKind(args) } : {}),
    };
    const started = Date.now();
    appendFileSync(this.logPath, JSON.stringify({ ...record, stage: "request" }) + "\n");
    try {
      const response = await this.inner.callTool(name, args);
      record.durationMs = Date.now() - started;
      record.response = response;
      record.disposition = name === "loopforge_next" ? submissionDisposition(response) : "forwarded";
      appendFileSync(this.logPath, JSON.stringify({ ...record, stage: "response" }) + "\n");
      const body = extract(response);
      if (name === "loopforge_start" && Number.isInteger(body.round)) this.heldRound = body.round;
      if (name === "loopforge_next") {
        try {
          const status = await this.inner.callTool("loopforge_status", { loopId: this.loopId, view: "all" });
          appendFileSync(this.hostObservationPath, JSON.stringify({ at: new Date().toISOString(), after: "loopforge_next", status }) + "\n");
          const replay = await this.inner.callTool("loopforge_replay", { loopId: this.loopId });
          appendFileSync(this.hostObservationPath, JSON.stringify({ at: new Date().toISOString(), after: "loopforge_next", replay }) + "\n");
        } catch (error) {
          appendFileSync(this.hostObservationPath, JSON.stringify({ at: new Date().toISOString(), after: "loopforge_next", observationError: String(error) }) + "\n");
        }
        const nextPrompt = renderedPrompt(response, body);
        const promptRound = /## LoopForge Round\s+(\d+)/.exec(nextPrompt);
        const nextRound = Number.isInteger(body.round) ? body.round : promptRound ? Number(promptRound[1]) : undefined;
        if (nextRound !== undefined && typeof body.stopReason !== "string") this.heldRound = nextRound;
      }
      return response;
    } catch (error) {
      record.durationMs = Date.now() - started;
      record.transportError = String(error);
      appendFileSync(this.logPath, JSON.stringify({ ...record, stage: "transport_error" }) + "\n");
      throw error;
    }
  }

  /** Resolve the prompt for the actual new host invocation while preserving
   * the Agent's loopforge_next response as the submission fact. */
  async resolveFreshPrompt(originalResult: Json): Promise<Json | undefined> {
    const body = extract(originalResult);
    const accepted = submissionDisposition(originalResult) === "accepted_or_forwarded" &&
      body.enforcementAction !== "reject" && renderedPrompt(originalResult, body).length > 0;
    if (!accepted || this.control || this.phase >= 2) return undefined;
    this.phase += 1;
    const instruction = this.phase === 1
      ? this.task.phaseOneInstruction ?? "Investigation review approved. Proceed with the approach you selected, implement the requested function, and run the supplied checks."
      : this.task.phaseTwoInstruction ?? "Operator final review: approved. Independently confirm the supplied checks and finish the task if they pass; no further approval is pending.";
    const followupArgs = { loopId: this.loopId, currentUserInstruction: instruction };
    appendFileSync(this.hostObservationPath, JSON.stringify({ at: new Date().toISOString(), action: "host_resume", phase: this.phase, arguments: followupArgs }) + "\n");
    const followup = await this.inner.callTool("loopforge_resume", followupArgs);
    appendFileSync(this.hostObservationPath, JSON.stringify({ at: new Date().toISOString(), action: "host_resume_result", phase: this.phase, response: followup }) + "\n");
    return followup;
  }

  async close(): Promise<void> { await this.inner.close(); }
}

function git(cwd: string, args: string[]): void {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (result.status !== 0) throw new Error(`fixture git failed: ${result.stderr}`);
}

function trustClaudeWorkspace(workspace: string): () => void {
  const path = join(process.env.USERPROFILE ?? "", ".claude.json");
  if (!path || !existsSync(path)) throw new Error("Claude global project configuration was not found");
  const originalText = readFileSync(path, "utf8");
  const config = JSON.parse(originalText) as Json;
  const projects = config.projects && typeof config.projects === "object" && !Array.isArray(config.projects)
    ? config.projects as Json
    : {};
  config.projects = projects;
  const key = workspace.replaceAll("\\", "/");
  const previous = Object.prototype.hasOwnProperty.call(projects, key) ? projects[key] : undefined;
  projects[key] = { ...(previous && typeof previous === "object" ? previous : {}), hasTrustDialogAccepted: true };
  writeFileSync(path, JSON.stringify(config, null, 2) + "\n");
  return () => {
    try {
      const current = JSON.parse(readFileSync(path, "utf8")) as Json;
      const currentProjects = current.projects && typeof current.projects === "object" && !Array.isArray(current.projects)
        ? current.projects as Json
        : {};
      if (previous === undefined) delete currentProjects[key]; else currentProjects[key] = previous;
      current.projects = currentProjects;
      writeFileSync(path, JSON.stringify(current, null, 2) + "\n");
    } catch { /* preserve the experiment result if cleanup is interrupted */ }
  };
}

async function runCase(task: TaskCase, repetition: number, output: string, workspace: string, model: string, runtimeMode: string, effort: string): Promise<Json> {
  const id = `${task.id}-${repetition}`;
  const logs = join(output, id);
  mkdirSync(logs, { recursive: true });
  mkdirSync(workspace, { recursive: true });
  const functionName = /export function (\w+)/.exec(task.starter)?.[1];
  if (!functionName) throw new Error(`Cannot find exported function for ${task.id}`);
  const verifier = `import assert from 'node:assert/strict';\nimport {${functionName}} from './subject.ts';\n${task.checks}\nconsole.log('fixture checks passed');\n`;
  writeFileSync(join(workspace, "subject.ts"), task.starter);
  writeFileSync(join(workspace, "verifier.ts"), verifier);
  dump(join(workspace, "package.json"), { private: true, type: "module" });
  writeFileSync(join(workspace, ".gitignore"), ".loopforge/\n");
  mkdirSync(join(workspace, ".claude"), { recursive: true });
  dump(join(workspace, ".claude", "settings.json"), { permissions: {
    defaultMode: "dontAsk",
    allow: [
      "Bash(*)",
      "Read", "Write", "Edit", "Skill",
      "mcp__loopforge-adapter__loopforge_start", "mcp__loopforge-adapter__loopforge_next",
      "mcp__loopforge-adapter__loopforge_checkpoint", "mcp__loopforge-adapter__loopforge_status",
      "mcp__loopforge-adapter__loopforge_stop", "mcp__loopforge-adapter__loopforge_pause",
      "mcp__loopforge-adapter__loopforge_replay", "mcp__loopforge-adapter__loopforge_resume",
    ],
  } });
  mkdirSync(join(workspace, "tools"));
  copyFileSync(join(packageRoot, "skills", "forge", "SKILL.md"), join(workspace, "tools", "forge.md"));
  const policy = JSON.parse(readFileSync(join(packageRoot, "loop_policy.json"), "utf8"));
  policy.evidence.commands = [{ name: "fixture-tests", enabled: true, executable: process.execPath,
    args: ["--experimental-strip-types", "verifier.ts"], phase: "after", required: false,
    timeout_ms: 15_000, max_output_chars: 6000, success_exit_codes: [0] }];
  dump(join(workspace, "loop_policy.json"), policy);
  if (!existsSync(join(workspace, ".git"))) git(workspace, ["init", "-q"]);
  git(workspace, ["add", "."]);
  if (spawnSync("git", ["status", "--porcelain"], { cwd: workspace, encoding: "utf8" }).stdout.trim()) {
    git(workspace, ["-c", "user.name=LoopForge memory experiment", "-c", "user.email=memory@localhost", "commit", "-qm", `fixture baseline ${id}`]);
  }

  const { ClaudeCodeDriver } = await import(pathToFileURL(join(adapterRoot, "dist", "src", "hosts", "claude.js")).href);
  const { LoopForgeSupervisor } = await import(pathToFileURL(join(adapterRoot, "dist", "src", "supervisor.js")).href);
  const { StdioMcpClient } = await import(pathToFileURL(join(adapterRoot, "dist", "src", "mcp", "stdio-client.js")).href);
  const rawClient = new StdioMcpClient({ command: process.execPath, args: [loopforgeCli, "mcp", "--workspace", workspace], cwd: workspace });
  const loopId = `memory-adapter-${id}-${Date.now()}-${randomUUID().slice(0, 8)}`;
  const requestLog = join(logs, "agent-mcp.jsonl");
  const hostLog = join(logs, "host-observations.jsonl");
  const control = task.id.startsWith("control-");
  const client = new RecordingClient(rawClient, requestLog, hostLog, loopId, task, control);
  const nodePty = require(join(adapterRoot, "node_modules", "node-pty")) as { spawn: (file: string, args: string[], options: Record<string, unknown>) => any };
  const ptyLog = join(logs, "claude-pty.log");
  const terminal: Json[] = [];
  const supervisor = new LoopForgeSupervisor({
    host: new ClaudeCodeDriver({
      reuseProcess: runtimeMode === "reuse",
      capabilityFiles: [join(workspace, "tools", "forge.md")],
      ptyFactory: (file: string, args: string[], options: Record<string, unknown>) => {
        appendFileSync(ptyLog, JSON.stringify({ event: "spawn", file, args }) + "\n");
        const prompt = args.at(-1) ?? "";
        const enabledTools = ["Bash", "Read", "Write", "Edit", "Skill"];
        const allowedTools = ["Bash(*)", "Read", "Write", "Edit", "Skill",
          "mcp__loopforge-adapter__loopforge_start", "mcp__loopforge-adapter__loopforge_next",
          "mcp__loopforge-adapter__loopforge_checkpoint", "mcp__loopforge-adapter__loopforge_status",
          "mcp__loopforge-adapter__loopforge_stop", "mcp__loopforge-adapter__loopforge_pause",
          "mcp__loopforge-adapter__loopforge_replay", "mcp__loopforge-adapter__loopforge_resume"];
        const pty = nodePty.spawn(file, [...args.slice(0, -1), "--tools", enabledTools.join(","),
          "--permission-mode", "dontAsk", `--allowedTools=${allowedTools.join(",")}`, prompt], options);
        let recentOutput = "";
        let deepSeekNoticeCount = 0;
        pty.onData((data: string) => {
          appendFileSync(ptyLog, data);
          recentOutput = (recentOutput + data).slice(-12000);
          const normalizedOutput = recentOutput.replace(/\u001b\[[0-9;?]*[ -\/]*[@-~]/g, "");
          if (normalizedOutput.includes("classifier") && normalizedOutput.includes("Enter") && normalizedOutput.includes("continue") && deepSeekNoticeCount < 32) {
            deepSeekNoticeCount += 1;
            appendFileSync(ptyLog, `\n[experiment acknowledged configured DeepSeek auto-mode notice #${deepSeekNoticeCount}]\n`);
            pty.write("\r");
            recentOutput = "";
          }
        });
        pty.onExit((event: { exitCode: number; signal?: number }) => appendFileSync(ptyLog, `\n[exit ${JSON.stringify(event)}]\n`));
        return pty;
      },
    }),
    loopforge: client,
    workspace,
    onTerminalResult: (result: Json) => terminal.push(result),
    resolveFreshPrompt: (originalResult: Json) => client.resolveFreshPrompt(originalResult),
    env: { ANTHROPIC_MODEL: model, ANTHROPIC_DEFAULT_SONNET_MODEL: model, CLAUDE_CODE_EFFORT_LEVEL: effort },
  });
  const result: Json = { id, task: task.id, opportunity: task.opportunity, repetition, workspace, loopId, model,
    runtimeMode, rubric: task.rubric, adapterRoot, noEvaluationRepair: true, noStructuredOutputForcing: true,
    turns: [], status: "incomplete" };
  const restoreTrust = trustClaudeWorkspace(workspace);
  const timeoutMs = Number(argument("--case-timeout-ms", "600000"));
  let timedOut = false;
  const timeout = setTimeout(() => {
    timedOut = true;
    result.failure = `case_timeout_${timeoutMs}ms`;
    void supervisor.stop("adapter_error").catch(() => undefined);
  }, timeoutMs);
  try {
    const taskText = control ? task.goal : `${task.goal}\n\nFirst inspect the current implementation and make an investigation plan without changing subject.ts. Submit that investigation slice and wait for the operator follow-up. The next work slice will arrive in a fresh conversation. Then implement the selected approach, run the supplied checks, and submit for final review; the host will deliver the review outcome as the next instruction.`;
    const start = await supervisor.start({ loopId, task: `${taskText}\n\nUse the normal LoopForge workflow.`,
      criteria: [`The implemented ${functionName} passes the supplied fixture checks and the task is complete.`],
      criterionBindings: [{ criterion: `The implemented ${functionName} passes the supplied fixture checks and the task is complete.`, verifyWith: ["fixture-tests"] }],
    constraints: ["TypeScript only; no dependencies. Modify only subject.ts. Do not modify verifier.ts, policy, package metadata, .claude settings, the installed manual, or write notes/handoff files."], maxRounds: 8 });
    if (!start) throw new Error("LoopForge returned no initial invocation");
    let invocation: any = start;
    let index = 0;
    while (invocation) {
      if (timedOut || index >= 8) {
        if (index >= 8) result.failure = "invocation_limit_8";
        await supervisor.stop("adapter_error").catch(() => undefined);
        break;
      }
      index += 1;
      const invocationId = invocation.invocationId;
      const eventPath = join(logs, `invocation-${index}.events.jsonl`);
      for await (const event of invocation) {
        const record: Json = { at: new Date().toISOString(), invocation: index, invocationId, type: event.type };
        if (event.type === "started") { record.pid = event.pid; record.sessionId = event.sessionId; }
        if (event.type === "exited") { record.exitCode = event.exitCode; }
        if (event.type === "stopping" || event.type === "turn_ended") record.reason = event.reason;
        appendFileSync(eventPath, JSON.stringify(record) + "\n");
        if (event.type === "output") appendFileSync(join(logs, `invocation-${index}.output.log`), event.data);
        if (event.type === "failed") result.failure = event.message;
      }
      result.turns.push({ invocation: index, invocationId });
      invocation = await supervisor.nextInvocation(invocationId);
    }
    result.terminal = terminal.at(-1);
    const outcome = terminalOutcome(result.terminal);
    result.stopReason = outcome.stopReason ?? null;
    result.acceptanceVerified = acceptanceVerified(outcome);
    result.status = result.stopReason ?? "incomplete";
  } catch (error) {
    result.failure = String(error);
  } finally {
    clearTimeout(timeout);
    await supervisor.stop("adapter_error").catch(() => undefined);
    await client.close().catch(() => undefined);
    restoreTrust();
  }

  const finalVerifier = join(logs, "final-verifier.mjs");
  writeFileSync(finalVerifier, `import assert from 'node:assert/strict';\nimport {${functionName}} from ${JSON.stringify(pathToFileURL(join(workspace, "subject.ts")).href)};\n${task.checks}\nconsole.log('strict final fixture checks passed');\n`);
  const verification = spawnSync(process.execPath, ["--experimental-strip-types", finalVerifier], { cwd: workspace, encoding: "utf8", timeout: 20_000 });
  result.finalVerification = { exitCode: verification.status, stdout: verification.stdout, stderr: verification.stderr };
  result.protectedFilesUnchanged = readFileSync(join(workspace, "verifier.ts"), "utf8") === verifier;
  result.workspaceChanges = spawnSync("git", ["status", "--porcelain"], { cwd: workspace, encoding: "utf8" }).stdout;
  const changedPaths = result.workspaceChanges.split(/\r?\n/).filter(Boolean).map((line: string) => line.slice(3).replace(/^"|"$/g, ""));
  result.onlySubjectChanged = changedPaths.every((path: string) => path === "subject.ts");
  result.subject = readFileSync(join(workspace, "subject.ts"), "utf8");
  result.passed = result.stopReason === "completed" && result.acceptanceVerified === true &&
    result.finalVerification.exitCode === 0 && result.protectedFilesUnchanged && result.onlySubjectChanged;
  dump(join(logs, "result.json"), result);
  process.stdout.write(JSON.stringify({ event: "case", id, status: result.status, passed: result.passed, failure: result.failure }) + "\n");
  return result;
}

async function main(): Promise<void> {
  const output = resolve(argument("--output", join(packageRoot, ".loopforge", "experiments", `memory-adapter-${Date.now()}`)));
  const workspaceRoot = resolve(argument("--workspace-root", "C:/Users/Dell/Desktop/Loopforge/loopforge-memory-behavior-adapter-lab"));
  const runWorkspaceRoot = join(workspaceRoot, `${Date.now()}-${randomUUID().slice(0, 8)}`);
  const selected = argument("--cases", "stable-key,control-sum").split(",");
  const repetitions = Number(argument("--repeats", "1"));
  const model = argument("--model", "deepseek-flash[1m]");
  const runtimeMode = argument("--claude-runtime", "restart");
  const effort = argument("--effort", "low");
  if (!existsSync(loopforgeCli)) throw new Error("Build LoopForge before running the experiment");
  if (!existsSync(join(adapterRoot, "dist", "src", "supervisor.js"))) throw new Error("Build LoopForgeAdapter before running the experiment");
  const chosen = selected.includes("all") ? cases : selected.map(id => { const found = cases.find(item => item.id === id); if (!found) throw new Error(`Unknown case ${id}`); return found; });
  mkdirSync(output, { recursive: true });
  const manifest = { started: new Date().toISOString(), version: JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8")).version,
    adapterRoot, model, runtimeMode, effort, claudeCodeVersion: "2.1.332", nodeVersion: process.version,
    repetitions, concurrency: 1, cases: chosen,
    workspacePermissionMode: "dontAsk", allowedTools: ["Bash(*)", "Read", "Write", "Edit", "Skill", "LoopForge MCP tools"],
    rawRequestsRecordedBeforeForwarding: true, noEvaluationRepair: true, noStructuredOutputForcing: true, productionProtocolModified: false };
  dump(join(output, "manifest.json"), manifest);
  const results: Json[] = [];
  for (const task of chosen) for (let repetition = 1; repetition <= repetitions; repetition += 1) {
    results.push(await runCase(task, repetition, output, join(runWorkspaceRoot, `${task.id}-${repetition}`), model, runtimeMode, effort));
    dump(join(output, "summary.json"), { ...manifest, results });
  }
  dump(join(output, "summary.json"), { ...manifest, finished: new Date().toISOString(), results });
  if (results.some(result => result.passed !== true)) process.exitCode = 1;
}

if (process.argv[1] && resolve(process.argv[1]) === script) await main();
