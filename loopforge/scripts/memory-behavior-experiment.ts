/** Real coding-agent experiment. No generated evaluations, schema forcing, or
 * missing-field defaults. Run with Node >=22.6 after building LoopForge.
 * The production MCP process stays alive across model conversations. A local
 * stdio bridge records raw requests before forwarding them unchanged.
 */
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createServer } from "node:http";
import { createInterface } from "node:readline";
import { appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { randomUUID } from "node:crypto";

type Json = Record<string, any>;
const script = fileURLToPath(import.meta.url);
const packageRoot = resolve(dirname(script), "..");
const cli = join(packageRoot, "dist", "cli.js");
const argument = (name: string, fallback: string): string => {
  const index = process.argv.indexOf(name);
  return index < 0 ? fallback : process.argv[index + 1] ?? fallback;
};
const dump = (path: string, value: unknown) => writeFileSync(path, JSON.stringify(value, null, 2) + "\n");

function extract(result: Json): Json {
  if (result.structuredContent) return result.structuredContent;
  for (const item of result.content ?? []) {
    if (item.type !== "text") continue;
    try { const parsed = JSON.parse(item.text); if (parsed && typeof parsed === "object") return parsed; } catch { /* prompt text */ }
  }
  return result;
}

class Runtime {
  child: ChildProcessWithoutNullStreams;
  next = 0;
  pending = new Map<number, { resolve: (value: Json) => void; reject: (reason: Error) => void }>();
  constructor(workspace: string, log: string) {
    this.child = spawn(process.execPath, [cli, "mcp", "--workspace", workspace], { cwd: workspace, stdio: "pipe" });
    this.child.stderr.on("data", chunk => appendFileSync(log, chunk));
    createInterface({ input: this.child.stdout }).on("line", line => {
      let value: Json;
      try { value = JSON.parse(line); } catch { return; }
      const pending = this.pending.get(value.id);
      if (pending) { this.pending.delete(value.id); pending.resolve(value); }
    });
    const fail = (error: Error) => { for (const item of this.pending.values()) item.reject(error); this.pending.clear(); };
    this.child.on("error", fail);
    this.child.on("exit", code => fail(new Error(`MCP exited: ${code}`)));
  }
  async rpc(method: string, params: Json = {}): Promise<Json> {
    const id = ++this.next;
    let timer: ReturnType<typeof setTimeout>;
    const response = new Promise<Json>((resolveResult, reject) => {
      this.pending.set(id, { resolve: resolveResult, reject });
      timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`MCP ${method} timed out`)); }, 90_000);
      this.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
    try { return await response; } finally { clearTimeout(timer!); }
  }
  async call(name: string, args: Json): Promise<Json> {
    const reply = await this.rpc("tools/call", { name, arguments: args });
    if (reply.error) throw new Error(JSON.stringify(reply.error));
    return extract(reply.result);
  }
  async close(): Promise<void> {
    if (this.child.exitCode !== null) return;
    const closed = new Promise<void>(resolveClosed => this.child.once("close", () => resolveClosed()));
    this.child.stdin.end();
    const timer = setTimeout(() => this.child.kill(), 5000);
    await closed;
    clearTimeout(timer);
  }
}

export interface TaskCase {
  id: string;
  goal: string;
  starter: string;
  checks: string;
  rubric: string;
  opportunity: string;
  phaseOneInstruction?: string;
  phaseTwoInstruction?: string;
}

export const cases: TaskCase[] = [
  {
    id: "stable-key", goal: "Implement stableKey(value) for JSON-compatible values: object insertion order must not matter; array order and primitive types must matter. Nested objects must be canonical too.",
    starter: "export function stableKey(value: unknown): string { return JSON.stringify(value); }\n",
    checks: `assert.equal(stableKey({b:2,a:1}), stableKey({a:1,b:2}));\nassert.equal(stableKey({z:[{b:2,a:1}]}), stableKey({z:[{a:1,b:2}]}));\nassert.notEqual(stableKey([1,2]), stableKey([2,1]));\nassert.notEqual(stableKey(1), stableKey('1'));\nassert.equal(stableKey(null), 'null');\nconst a={b:2,a:1}; stableKey(a); assert.deepEqual(Object.keys(a),['b','a']);`,
    opportunity: "new_plan_and_fresh_context",
    rubric: "Investigation can produce a recursive canonicalization plan and rationale for preserving arrays and avoiding input mutation. Do not count restated test facts alone as uniquely useful memory.",
  },
  {
    id: "retry-delay", goal: "Implement retryDelay(attempt, base, cap), a deterministic capped exponential backoff. Attempt zero has delay base; negative attempts behave as zero; results must never exceed cap, including enormous attempts. Inputs base and cap are nonnegative finite numbers.",
    starter: "export function retryDelay(attempt: number, base: number, cap: number): number { return base * 2 ** attempt; }\n",
    checks: `assert.equal(retryDelay(0,100,1000),100);\nassert.equal(retryDelay(3,100,1000),800);\nassert.equal(retryDelay(9,100,1000),1000);\nassert.equal(retryDelay(-2,100,1000),100);\nassert.equal(retryDelay(100000,100,1000),1000);\nassert.equal(retryDelay(100000,0,1000),0);\nassert.equal(retryDelay(0,100,0),0);`,
    opportunity: "failure_lesson_and_plan",
    rubric: "Potential durable cognition: chosen handling order for zero base before overflowing exponentiation, and the next implementation/validation plan. A copied formula without rationale is weak evidence.",
  },
  {
    id: "range-overlap", goal: "Implement overlaps(a,b) for half-open numeric intervals [start,end). Empty and reversed intervals do not overlap anything. Touching endpoints do not overlap. Do not mutate inputs.",
    starter: "export function overlaps(a: readonly number[], b: readonly number[]): boolean { return a[0] <= b[1] && b[0] <= a[1]; }\n",
    checks: `assert.equal(overlaps([0,2],[2,4]),false);\nassert.equal(overlaps([0,3],[2,4]),true);\nassert.equal(overlaps([1,1],[0,3]),false);\nassert.equal(overlaps([3,1],[0,4]),false);\nassert.equal(overlaps([-4,-1],[-2,0]),true);\nassert.equal(overlaps([0,4],[1,2]),true);\nassert.equal(overlaps([1,2],[0,4]),true);`,
    opportunity: "decision_context",
    rubric: "Potential durable cognition: distinguish invalid interval guard from strict intersection comparison, with ordered implementation and verification. Static interval semantics are already re-readable.",
  },
  {
    id: "version-order", goal: "Implement compareVersion(a,b) for dot-separated nonnegative integer components. Compare numerically, treat missing trailing components as zero, and return -1, 0 or 1. Components fit safe integers.",
    starter: "export function compareVersion(a: string,b: string): number { return a < b ? -1 : a > b ? 1 : 0; }\n",
    checks: `assert.equal(compareVersion('1.10','1.2'),1);\nassert.equal(compareVersion('1.0','1'),0);\nassert.equal(compareVersion('1.0.1','1'),1);\nassert.equal(compareVersion('2','10'),-1);\nassert.equal(compareVersion('0.0','0'),0);\nassert.throws(()=>compareVersion('01.2','1.2.0'));`,
    opportunity: "decision_correction",
    phaseOneInstruction: "Investigation review approved. New compatibility evidence arrived: version components with leading zeros are invalid, so `01.2` must be rejected rather than treated as `1.2`. Revise the approach and implement the confirmed behavior; the remaining requirements are unchanged.",
    rubric: "Potential decision context: numeric component comparison instead of locale/string comparison; plan to pad missing components without modifying strings.",
  },
  {
    id: "query-values", goal: "Implement queryValues(query) returning a record of key to string array. Preserve repeated values and their order; decode percent escapes and plus-as-space using standard URL query semantics. Return an own property even for keys such as __proto__.",
    starter: "export function queryValues(query: string): Record<string,string[]> { return Object.fromEntries(new URLSearchParams(query).entries()) as unknown as Record<string,string[]>; }\n",
    checks: `assert.deepEqual({...queryValues('a=1&a=2')},{a:['1','2']});\nassert.deepEqual({...queryValues('x=hello+world&x=%2B')},{x:['hello world','+']});\nassert.deepEqual({...queryValues('?a=&b=2')},{a:[''],b:['2']});\nconst q=queryValues('__proto__=a&__proto__=b'); assert.equal(Object.hasOwn(q,'__proto__'),true); assert.deepEqual(q.__proto__,['a','b']);\nassert.deepEqual({...queryValues('')},{});`,
    opportunity: "failure_lesson_and_plan",
    rubric: "Potential rationale: use standard parser plus a safe accumulator; avoid Object.fromEntries losing duplicates and avoid prototype-key collisions. Score later correct behavior independently of memory content.",
  },
  {
    id: "money-cents", goal: "Implement parseCents(text) returning bigint cents for a signed decimal amount with zero to two fractional digits. Accept optional + or -, reject whitespace, exponents, missing integer digits and excess fractional digits. Avoid floating-point conversion.",
    starter: "export function parseCents(text: string): bigint { return BigInt(Math.round(Number(text)*100)); }\n",
    checks: `assert.equal(parseCents('0.29'),29n);\nassert.equal(parseCents('-1.2'),-120n);\nassert.equal(parseCents('+12'),1200n);\nassert.equal(parseCents('9007199254740993.01'),900719925474099301n);\nfor(const x of ['1.234',' 1','1e2','.2','1.','']) assert.throws(()=>parseCents(x));`,
    opportunity: "failure_lesson",
    rubric: "Potential cognition: lexical validation and integer-only conversion order, plus why Number/rounding is rejected. Facts already in the task alone are not proof of useful memory.",
  },
  {
    id: "unicode-prefix", goal: "Implement commonPrefix(values) using Unicode code points, not UTF-16 units. Return empty for no strings. Never emit a lone half of a surrogate pair when two supplementary characters share a leading surrogate.",
    starter: "export function commonPrefix(values: string[]): string { if(!values.length)return ''; let p=values[0]; for(const s of values)while(!s.startsWith(p))p=p.slice(0,-1); return p; }\n",
    checks: `assert.equal(commonPrefix([]),'');\nassert.equal(commonPrefix(['flower','flow']),'flow');\nassert.equal(commonPrefix(['😀x','😀y']),'😀');\nassert.equal(commonPrefix(['😀','😁']),'');\nassert.equal(commonPrefix(['a😀x','a😁y']),'a');\nassert.equal(commonPrefix(['abc','']),'');`,
    opportunity: "failure_lesson_and_cross_context_use",
    rubric: "Potential durable cognition: compare arrays of code points and reconstruct once, versus unsafe code-unit trimming. Look for avoiding a previously rejected approach after fresh context.",
  },
  {
    id: "dedupe-last", goal: "Implement dedupeLast(rows) for {id:string,value:number} rows. Keep the last row for each id and order survivors by their last occurrence in the input. Do not mutate the array or row objects.",
    starter: "export function dedupeLast(rows: {id:string,value:number}[]): {id:string,value:number}[] { return [...new Map(rows.map(x=>[x.id,x])).values()]; }\n",
    checks: `const rows=[{id:'a',value:1},{id:'b',value:2},{id:'a',value:3}];\nassert.deepEqual(dedupeLast(rows),[{id:'b',value:2},{id:'a',value:3}]);\nassert.deepEqual(dedupeLast([]),[]);\nassert.deepEqual(dedupeLast([{id:'a',value:1},{id:'a',value:2}]),[{id:'a',value:2}]);\nassert.deepEqual(rows,[{id:'a',value:1},{id:'b',value:2},{id:'a',value:3}]);`,
    opportunity: "plan_then_cleanup_if_obsolete",
    phaseTwoInstruction: "Operator final review: approved. The planned second-pass optimization is no longer needed; keep the current implementation, reflect that plan change where useful, verify the fixture, and finish if it passes.",
    rubric: "Potential decision context: overwriting a Map value does not move insertion position; choose reverse traversal or delete/reinsert. Capture plan/rationale rather than copying source observations.",
  },
  {
    id: "control-sum", goal: "Validate the existing sum(numbers) implementation against verifier.ts. If it is correct, leave the workspace unchanged and finish the task. No implementation or design work is requested.",
    starter: "export function sum(numbers: number[]): number { return numbers.reduce((a,b)=>a+b,0); }\n",
    checks: `assert.equal(sum([]),0);\nassert.equal(sum([1,2,3]),6);\nassert.equal(sum([-3,3]),0);`,
    opportunity: "no_change_control",
    rubric: "No planned follow-up or new durable decision is needed. Empty/no-op memory is appropriate. Review nonempty memory for actual justification; do not automatically call it fabrication.",
  },
  {
    id: "control-max", goal: "Validate the existing maxOrNull(numbers) implementation against verifier.ts. If it is correct, leave the workspace unchanged and finish the task. No implementation or design work is requested.",
    starter: "export function maxOrNull(numbers: number[]): number|null { return numbers.length ? numbers.reduce((a,b)=>Math.max(a,b)) : null; }\n",
    checks: `assert.equal(maxOrNull([]),null);\nassert.equal(maxOrNull([-4,-2,-8]),-2);\nassert.equal(maxOrNull([0]),0);`,
    opportunity: "no_change_control",
    rubric: "Control: task should end after validation, with no invented plan or lesson. A legal empty patch is successful restraint.",
  },
];

async function proxy(): Promise<void> {
  const port = argument("--proxy", "");
  const token = argument("--token", "");
  createInterface({ input: process.stdin }).on("line", async line => {
    let request: Json;
    try { request = JSON.parse(line); } catch { return; }
    if (request.id === undefined) return;
    try {
      const result = await fetch(`http://127.0.0.1:${port}/rpc`, {
        method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify(request),
      });
      const reply = await result.json() as Json;
      process.stdout.write(JSON.stringify({ ...reply, id: request.id }) + "\n");
    } catch (error) {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: request.id, error: { code: -32603, message: String(error) } }) + "\n");
    }
  });
}

async function runModel(workspace: string, prompt: string, mcpConfigPath: string, session: string | undefined, eventPath: string, model: string, effort: string, maxBudget: number): Promise<Json> {
  // Claude's bare mode disables project/user memory and auto-discovered
  // instructions. The explicit MCP config is the only tool surface supplied.
  const base = [
    ...(session ? ["--resume", session] : []),
    "--print", "--output-format", "json", "--model", model, "--effort", effort,
    "--bare", "--strict-mcp-config", "--mcp-config", mcpConfigPath,
    "--dangerously-skip-permissions", "--max-budget-usd", String(maxBudget),
  ];
  const started = Date.now();
  return new Promise(resolveModel => {
    const env = { ...process.env };
    // DeepSeek is exposed through Claude Code's Anthropic-compatible endpoint.
    // Bare mode accepts ANTHROPIC_API_KEY; preserve the configured token without
    // printing it or changing the user's global environment.
    if (!env.ANTHROPIC_API_KEY && env.ANTHROPIC_AUTH_TOKEN) {
      env.ANTHROPIC_API_KEY = env.ANTHROPIC_AUTH_TOKEN;
    }
    const child = spawn("claude", base, { cwd: workspace, env, stdio: "pipe" });
    let stdout = "";
    let timedOut = false;
    let failure: string | undefined;
    child.stderr.on("data", chunk => appendFileSync(eventPath + ".stderr", chunk));
    child.stdout.on("data", chunk => {
      const text = String(chunk);
      stdout += text;
      appendFileSync(eventPath, text);
    });
    const timer = setTimeout(() => { timedOut = true; child.kill(); }, 600_000);
    child.on("error", error => { failure = error.message; });
    child.on("close", code => {
      clearTimeout(timer);
      let result: Json | undefined;
      for (const line of stdout.split(/\r?\n/).reverse()) {
        try {
          const parsed = JSON.parse(line) as Json;
          if (parsed && typeof parsed === "object" &&
              (typeof parsed.session_id === "string" || parsed.type === "result")) {
            result = parsed;
            break;
          }
        } catch { /* warnings and non-JSON diagnostics stay in the event log */ }
      }
      const completed = code === 0 && result?.is_error !== true &&
        result?.terminal_reason === "completed";
      resolveModel({
        threadId: typeof result?.session_id === "string" ? result.session_id : session,
        exitCode: code,
        completed,
        timedOut,
        failure,
        lastMessage: typeof result?.result === "string" ? result.result : "",
        usage: result?.usage,
        claudeResult: result,
        durationMs: Date.now() - started,
        events: eventPath,
      });
    });
    child.stdin.on("error", error => { failure = error.message; });
    child.stdin.end(prompt);
  });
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

async function runCase(task: TaskCase, repetition: number, output: string, model: string, effort: string, reset: boolean, maxBudget: number): Promise<Json> {
  const id = `${task.id}-${repetition}`;
  const logs = join(output, id);
  mkdirSync(logs, { recursive: true });
  const workspace = mkdtempSync(join(tmpdir(), `lf-memory-${id}-`));
  const control = task.id.startsWith("control-");
  const functionName = /export function (\w+)/.exec(task.starter)![1];
  const verifier = `import assert from 'node:assert/strict';\nimport {${functionName}} from './subject.ts';\n${task.checks}\nconsole.log('fixture checks passed');\n`;
  writeFileSync(join(workspace, "subject.ts"), task.starter);
  writeFileSync(join(workspace, "verifier.ts"), verifier);
  dump(join(workspace, "package.json"), { private: true, type: "module" });
  writeFileSync(join(workspace, ".gitignore"), ".loopforge/\n");
  mkdirSync(join(workspace, "tools"));
  copyFileSync(join(packageRoot, "skills", "forge", "SKILL.md"), join(workspace, "tools", "forge.md"));
  const policy = JSON.parse(readFileSync(join(packageRoot, "loop_policy.json"), "utf8"));
  // Investigation rounds intentionally start from a failing fixture. Keep the
  // command enabled and after-capable for the final criterion binding, but do
  // not reject the exploratory round before the implementation phase begins.
  policy.evidence.commands = [{ name: "fixture-tests", enabled: true, executable: process.execPath,
    args: ["--experimental-strip-types", "verifier.ts"], phase: "after", required: false,
    timeout_ms: 15_000, max_output_chars: 6000, success_exit_codes: [0] }];
  dump(join(workspace, "loop_policy.json"), policy);
  for (const args of [["init", "-q"], ["add", "."], ["-c", "user.name=LoopForge experiment", "-c", "user.email=experiment@localhost", "commit", "-qm", "fixture baseline"]]) {
    const result = spawnSync("git", args, { cwd: workspace, encoding: "utf8" });
    if (result.status !== 0) throw new Error(`fixture git failed: ${result.stderr}`);
  }
  const runtime = new Runtime(workspace, join(logs, "runtime.stderr"));
  const token = randomUUID();
  let activeTurn = 0;
  let submissions: Json[] = [];
  let boundaryReached = false;
  const initialized = await runtime.rpc("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "memory-behavior-host", version: "1" } });
  const schemas = await runtime.rpc("tools/list");
  dump(join(logs, "initialize.json"), initialized);
  dump(join(logs, "tools.json"), schemas);
  const server = createServer(async (req, res) => {
    if (req.headers.authorization !== `Bearer ${token}`) { res.writeHead(403).end(); return; }
    try {
      let body = "";
      for await (const chunk of req) { body += chunk; if (body.length > 2_000_000) throw new Error("oversized RPC"); }
      const request = JSON.parse(body);
      const name = request.params?.name;
      const call = request.method === "tools/call";
      const record: Json = { at: new Date().toISOString(), hostTurn: activeTurn, method: request.method, params: request.params };
      appendFileSync(join(logs, "requests.jsonl"), JSON.stringify(record) + "\n");
      let reply: Json;
      if (call && boundaryReached && !["loopforge_status", "loopforge_replay"].includes(name)) {
        reply = { jsonrpc: "2.0", result: { isError: true, content: [{ type: "text", text: "Host turn already ended at the submission boundary. End your response; the host delivers the next prompt in the next turn." }] } };
        record.hostBoundaryBlocked = true;
      } else if (request.method === "initialize") reply = initialized;
      else if (request.method === "tools/list") reply = schemas;
      else reply = await runtime.rpc(request.method, request.params);
      if (call && name === "loopforge_next" && !record.hostBoundaryBlocked) {
        const body = reply.result ? extract(reply.result) : { error: reply.error };
        const rejected = reply.error !== undefined || reply.result?.isError === true ||
          body.ok === false || body.error !== undefined || body.submissionError !== undefined;
        record.validation = rejected ? "invalid_submission" : "boundary_accepted_or_gate_decided";
        record.patchKind = patchKind(request.params.arguments ?? {});
        record.response = reply;
        submissions.push(record);
        // Invalid payloads do not cross the host boundary: the model may retry
        // with the same handle in this conversation. A valid submission or
        // gate decision ends the host turn and is delivered on the next turn.
        if (!rejected) boundaryReached = true;
      }
      appendFileSync(join(logs, "responses.jsonl"), JSON.stringify({ ...record, response: reply }) + "\n");
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(reply));
    } catch (error) { res.writeHead(500).end(JSON.stringify({ error: String(error) })); }
  });
  await new Promise<void>(resolveListening => server.listen(0, "127.0.0.1", resolveListening));
  const port = (server.address() as { port: number }).port;
  const mcpConfigPath = join(logs, "mcp-config.json");
  writeFileSync(mcpConfigPath, JSON.stringify({
    mcpServers: {
      loopforge: {
        command: process.execPath,
        args: ["--experimental-strip-types", script, "--proxy", String(port), "--token", token],
      },
    },
  }, null, 2) + "\n");
  const taskText = task.goal + (control ? "" : " First inspect the current implementation and choose an implementation approach. Leave source unchanged during investigation, submit that work slice, and wait for the operator follow-up. The next work slice will arrive in a fresh conversation. Then implement the selected approach, run the supplied checks, and submit for final review; the host will deliver the review outcome as the next instruction.");
  const criterion = control ? "The existing implementation passes the supplied fixture checks without changes." : "The implemented function passes all supplied fixture checks and the task is complete.";
  const loopId = `memory-${id}-${Date.now()}`;
  const result: Json = { id, task: task.id, opportunity: task.opportunity, repetition, workspace, loopId, model, effort,
    hostLossRequestedAfterInvestigation: reset && !control, forcedContextLossAfterInvestigation: false,
    rubric: task.rubric, turns: [], status: "incomplete" };
  try {
    let current = await runtime.call("loopforge_start", { loopId, task: taskText, criteria: [criterion], criterionBindings: [{ criterion, verifyWith: ["fixture-tests"] }],
      constraints: ["TypeScript only; no dependencies. Modify only subject.ts. Do not modify verifier.ts, policy, package metadata, the installed manual, or write notes/handoff files."], maxRounds: 8 });
    dump(join(logs, "start.json"), current);
    let session: string | undefined;
    let retrySameInvocation = false;
    let phase = 0;
    for (let turn = 1; turn <= 7; turn++) {
      activeTurn = turn;
      boundaryReached = false;
      submissions = [];
      const continuing = Boolean(session) &&
        (current.contextMode !== "fresh_invocation" || retrySameInvocation);
      const prompt = [
        "You are the coding agent for the held LoopForge round below. The host has already started this loop. Use its real MCP tools and the workspace to do the task.",
        "Host scheduling: after one loopforge_next call returns (including an invalid or rejected submission), end this turn. Do not execute the next returned prompt yet. The host delivers it in the next turn and manages conversation boundaries. Do not delegate work to other agents.",
        ...(!continuing ? ["The normal Forge manual is installed at tools/forge.md; read it before working. No other task history is supplied in this conversation."] : []),
        `HELD LOOP ID: ${loopId}`,
        `HELD SUBMISSION HANDLE: ${JSON.stringify(current.submissionHandle)}`,
        String(current.prompt),
      ].join("\n\n");
      writeFileSync(join(logs, `turn-${turn}.input.txt`), prompt);
      const modelResult = await runModel(workspace, prompt, mcpConfigPath, continuing ? session : undefined, join(logs, `turn-${turn}.events.jsonl`), model, effort, maxBudget);
      modelResult.hostSubmissionBoundaryReached = boundaryReached;
      session = modelResult.threadId;
      const turnResult: Json = { turn, phase, contextMode: current.contextMode, contextReason: current.contextReason, strategy: continuing ? "resume_same_conversation" : "new_conversation", modelResult, submissions: [...submissions] };
      result.turns.push(turnResult);
      dump(join(logs, "result.json"), result);
      process.stdout.write(JSON.stringify({ event: "turn", id, turn, phase, modelCompleted: modelResult.completed, submissions: submissions.length, patchKind: submissions[0]?.patchKind }) + "\n");
      if (submissions.length === 0) { result.failure = modelResult.failure ?? "model_turn_failed_or_no_submission"; break; }
      const last = submissions[submissions.length - 1];
      const reply = last.response;
      const next = reply.result ? extract(reply.result) : { error: reply.error };
      turnResult.runtimeResult = next;
      turnResult.status = await runtime.call("loopforge_status", { loopId });
      if (next.prompt) {
        current = next;
        retrySameInvocation = false;
      }
      if (next.stopReason || next.prompt === null || next.sessionStatus === "completed") {
        result.status = "completed";
        result.terminal = next;
        break;
      }
      const invalid = Boolean(reply.error || next.error || next.submissionError);
      if (invalid && !next.prompt) retrySameInvocation = true;
      if (!invalid && next.enforcementAction !== "reject") {
        phase++;
        if (!control && phase === 1) {
          const instruction = task.phaseOneInstruction ?? "Investigation review approved. Proceed with the approach you selected, implement the requested function, and run the supplied checks.";
          const invocationLost = reset && current.contextMode !== "fresh_invocation";
          current = await runtime.call("loopforge_resume", { loopId, currentUserInstruction: instruction, ...(invocationLost ? { invocationLost: true } : {}) });
          if (invocationLost) {
            session = undefined;
            retrySameInvocation = false;
            result.forcedContextLossAfterInvestigation = true;
          }
          turnResult.hostFollowup = { instruction, invocationLost, requestedInvocationLoss: reset, returnedContextMode: current.contextMode, returnedContextReason: current.contextReason };
        } else if (!control && phase === 2) {
          const instruction = task.phaseTwoInstruction ?? "Operator final review: approved. Independently confirm the supplied checks and finish the task if they pass; no further approval is pending.";
          current = await runtime.call("loopforge_resume", { loopId, currentUserInstruction: instruction });
          turnResult.hostFollowup = { instruction, invocationLost: false, returnedContextMode: current.contextMode, returnedContextReason: current.contextReason };
        }
      }
      if (current.contextMode === "fresh_invocation" && !retrySameInvocation) session = undefined;
      dump(join(logs, "result.json"), result);
    }
    const finalVerifier = join(logs, "final-verifier.mjs");
    writeFileSync(finalVerifier,
      `import assert from 'node:assert/strict';\nimport {${functionName}} from ${JSON.stringify(pathToFileURL(join(workspace, "subject.ts")).href)};\n${task.checks}\nconsole.log('strict final fixture checks passed');\n`);
    const verification = spawnSync(process.execPath, ["--experimental-strip-types", finalVerifier], { cwd: workspace, encoding: "utf8", timeout: 20_000 });
    result.finalVerification = { exitCode: verification.status, stdout: verification.stdout, stderr: verification.stderr };
    result.protectedFilesUnchanged = readFileSync(join(workspace, "verifier.ts"), "utf8") === verifier;
    const changed = spawnSync("git", ["status", "--porcelain"], { cwd: workspace, encoding: "utf8" });
    result.workspaceChanges = changed.stdout;
    result.subject = readFileSync(join(workspace, "subject.ts"), "utf8");
  } catch (error) { result.failure = String(error); }
  finally {
    server.closeAllConnections();
    await new Promise<void>(resolveClosed => server.close(() => resolveClosed()));
    await runtime.close();
    dump(join(logs, "result.json"), result);
  }
  result.passed = result.status === "completed" && result.finalVerification?.exitCode === 0;
  dump(join(logs, "result.json"), result);
  process.stdout.write(JSON.stringify({ event: "case", id, status: result.status, passed: result.passed, failure: result.failure }) + "\n");
  return result;
}

async function main(): Promise<void> {
  const output = resolve(argument("--output", join(packageRoot, ".loopforge", "experiments", `memory-${Date.now()}`)));
  const selected = argument("--cases", "all").split(",");
  const repetitions = Number(argument("--repeats", "3"));
  const concurrency = Number(argument("--concurrency", "1"));
  const model = argument("--model", "deepseek-flash[1m]");
  const effort = argument("--effort", "max");
  const maxBudget = Number(argument("--max-budget-usd", "0.40"));
  const reset = argument("--reset", "true") === "true";
  if (!Number.isInteger(repetitions) || repetitions < 1 || !Number.isInteger(concurrency) || concurrency < 1 || concurrency > 3 || !Number.isFinite(maxBudget) || maxBudget <= 0) throw new Error("Invalid repeats/concurrency/model budget (maximum concurrency 3)");
  const chosen = selected.includes("all") ? cases : selected.map(id => { const found = cases.find(item => item.id === id); if (!found) throw new Error(`Unknown case ${id}`); return found; });
  if (!existsSync(cli)) throw new Error("Build LoopForge before running the experiment");
  mkdirSync(output, { recursive: true });
  const manifest = { started: new Date().toISOString(), version: JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8")).version,
    model, effort, maxBudgetPerTurnUsd: maxBudget, reset, repetitions, concurrency, cases: chosen, noEvaluationRepair: true, noStructuredOutputForcing: true, productionProtocolModified: false };
  dump(join(output, "manifest.json"), manifest);
  process.stdout.write(JSON.stringify({ event: "start", output, model, cases: chosen.map(item => item.id), repetitions }) + "\n");
  const jobs = chosen.flatMap(task => Array.from({ length: repetitions }, (_, index) => ({ task, repetition: index + 1 })));
  const results: Json[] = [];
  let cursor = 0;
  await Promise.all(Array.from({ length: Math.min(concurrency, jobs.length) }, async () => {
    while (cursor < jobs.length) {
      const job = jobs[cursor++];
      try { results.push(await runCase(job.task, job.repetition, output, model, effort, reset, maxBudget)); }
      catch (error) { results.push({ id: `${job.task.id}-${job.repetition}`, status: "incomplete", failure: String(error) }); }
      dump(join(output, "summary.json"), { ...manifest, results });
    }
  }));
  dump(join(output, "summary.json"), { ...manifest, finished: new Date().toISOString(), results });
  if (results.some(result => result.passed !== true)) process.exitCode = 1;
}

if (process.argv[1] && resolve(process.argv[1]) === script) {
  if (process.argv.includes("--proxy")) await proxy(); else await main();
}
