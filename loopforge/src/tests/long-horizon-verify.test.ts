/** Long-horizon verification (4.1.1).
 *
 * Drives one loop of eight rounds through the real MCP server over a real git
 * workspace and checks what only emerges across many rounds:
 *
 *   Context boundary decides density:
 *     - R1 L2 first_round
 *     - R2 L1 same_invocation / agent_continuation (the default next round)
 *     - R3 L2 agent_requested (R2's evaluation carried next_context)
 *     - R4–R7 L1 continuation; the invocation span counts from R3
 *     - R6 L0 same_round_retry after an enforcement rejection
 *   Loop Memory: upsert, carried into the fresh invocation, a rejected
 *     attempt's patch never applies, remove; the receipt summary names the
 *     ids each patch changed.
 *   Governance: discovery (id-only in L1, inline in L2), Agent retraction,
 *     objective_refinement.
 *   Machine motion: every reported file is really written, so the git
 *     provider observes each round's work.
 *   Persistence and read surfaces: replay, explain, status, round files.
 */

import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { ChildProcess, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { createInterface, Interface } from "node:readline";
import { fileURLToPath } from "node:url";
import {
  testCommandProvider,
  markerFailingCommand,
  evaluationFor,
  DEFAULT_SUCCESS_CRITERION,
} from "./_helpers.js";
import { POLICY_SCHEMA_VERSION } from "../policy.js";

const CLI_PATH = resolve(dirname(fileURLToPath(import.meta.url)), "..", "cli.js");

interface JsonRpcResponse {
  jsonrpc: "2.0"; id: number;
  result?: Record<string, unknown>; error?: { code: number; message: string };
}

class McpClient {
  private proc: ChildProcess; private rl: Interface;
  private pending = new Map<number, { resolve: (v: JsonRpcResponse) => void; reject: (e: Error) => void }>();
  private nextId = 1; private stderr = ""; private workCounter = 0;
  /** v4.0.0: the held submission handle; every next/resume result refreshes it. */
  private submissionHandle: unknown = undefined;
  private readonly storeDir: string;

  constructor(storeDir: string) {
    this.storeDir = storeDir;
    mkdirSync(storeDir, { recursive: true });
    this.proc = spawn(process.execPath, [CLI_PATH, "mcp"], { cwd: storeDir, stdio: ["pipe", "pipe", "pipe"], env: { ...process.env } });
    this.proc.stderr?.on("data", (chunk: Buffer) => { this.stderr += chunk.toString("utf8"); });
    this.proc.once("exit", (code) => { for (const [, p] of this.pending) p.reject(new Error(`exit ${code}`)); this.pending.clear(); });
    this.rl = createInterface({ input: this.proc.stdout! });
    this.rl.on("line", (line: string) => {
      try { const j = JSON.parse(line) as JsonRpcResponse; const p = this.pending.get(j.id); if (p) { this.pending.delete(j.id); p.resolve(j); } } catch { /* ok */ }
    });
  }
  async call(method: string, params?: Record<string, unknown>): Promise<Record<string, unknown>> {
    const id = this.nextId++;
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const t = setTimeout(() => { this.pending.delete(id); reject(new Error(`Timeout: ${method}`)); }, 15_000);
      this.pending.set(id, { resolve: (r: JsonRpcResponse) => { clearTimeout(t); if (r.error) { reject(new Error(`RPC ${r.error.code}: ${r.error.message}`)); return; } resolve((r.result ?? {}) as Record<string, unknown>); }, reject: (e: Error) => { clearTimeout(t); reject(e); } });
      this.proc.stdin!.write(JSON.stringify({ jsonrpc: "2.0", id, method, params: params ?? {} }) + "\n");
    });
  }
  /** v3.8.1: THE fixture's agent actually does the work it reports.
   *
   *  The git provider observes this directory, and the stall evaluator lets
   *  machine motion decide whenever it is observable — so a round that claims
   *  `files_changed` without touching a file is exactly the unverifiable
   *  self-report that evaluator exists to catch. Content changes on every
   *  submission, so each round's before→after delta is non-empty. */
  private materialize(evaluation: unknown): void {
    const report = (evaluation as {
      execution_report?: { files_changed?: unknown };
    } | null)?.execution_report;
    const files = Array.isArray(report?.files_changed) ? report.files_changed : [];
    this.workCounter += 1;
    for (const file of files) {
      if (typeof file !== "string" || file.length === 0) continue;
      const target = join(this.storeDir, file);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, `// ${file} — written by fixture round ${this.workCounter}
`);
    }
  }

  async tool(name: string, args: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    if (name === "loopforge_next") {
      args = { ...args, submissionHandle: args.submissionHandle ?? this.submissionHandle };
      // The fixture agent does the work before it reports it.
      if (args.evaluation !== undefined) this.materialize(args.evaluation);
    }
    const r = await this.call("tools/call", { name, arguments: args });
    const direct = r.structuredContent && typeof r.structuredContent === "object"
      ? r.structuredContent as Record<string, unknown>
      : null;
    if (direct && name !== "tools/list" && direct.submissionHandle !== undefined) {
      this.submissionHandle = direct.submissionHandle;
    }
    if (direct) return direct;
    if (r.content && Array.isArray(r.content)) {
      let prompt: string | undefined;
      for (const item of r.content) {
        const t = (item as Record<string, unknown>).text;
        if (typeof t === "string") {
          try {
            const parsed = JSON.parse(t) as Record<string, unknown>;
            const next = prompt && parsed.prompt === undefined ? { ...parsed, prompt } : parsed;
            if (next.submissionHandle !== undefined) this.submissionHandle = next.submissionHandle;
            return next;
          } catch {
            prompt ??= t;
          }
        }
      }
    }
    return r;
  }
  getStderr(): string { return this.stderr; }
  close(): void { this.rl.close(); this.proc.stdin?.end(); this.proc.kill(); }
}

const TASK = "Build a TypeScript string utility library called strkit with TDD. Implement isPalindrome, capitalize, truncate, toCamelCase functions. All functions must have tests. Use ESM modules and Node.js test runner.";
const CONSTRAINTS = ["Use ESM modules only — no CommonJS", "All exported functions must have tests", "Do not introduce runtime dependencies beyond Node.js stdlib"];
const ESM_DISCOVERY = "the package must declare type:module for ESM resolution";
const EMPTY_STRING_DISCOVERY = "All functions must handle empty string input gracefully";
const REFINED_OBJECTIVE = "Ship strkit with a validateAndTransform pipeline over the four functions";

type Receipt = {
  disposition?: string;
  loop_stop_reason?: string;
  effects?: {
    memory?: { upserted: string[]; removed: string[]; entries_after: number };
    constraints_declared?: string[];
    constraints_retracted?: string[];
  };
};

function receiptOf(result: Record<string, unknown>): Receipt {
  return (result.submission_receipt ?? {}) as Receipt;
}

describe("Long-Horizon Verification", () => {
  let client: McpClient; let storeDir: string; let sessionId: string; let loopId: string; let submissionHandle: unknown;
  /** The context path, one entry per delivered prompt. */
  const path: string[] = [];

  before(() => {
    storeDir = join(tmpdir(), `loopforge-lh-${randomUUID()}`);
    mkdirSync(storeDir, { recursive: true });
    // The workspace is a real git repo and the vault is ignored: the git
    // provider observes THIS directory, so machine motion means the fixture
    // agent's own work, never LoopForge's `.loopforge/` writes.
    spawnSync("git", ["init"], { cwd: storeDir, stdio: "ignore" });
    writeFileSync(join(storeDir, ".gitignore"), ".loopforge/\n");
    writeFileSync(join(storeDir, "loop_policy.json"), JSON.stringify({
      version: POLICY_SCHEMA_VERSION,
      evidence: {
        providers: ["git"],
        timeout_ms: 120000,
        // v4.1.4: the rejection fixture is a failed required command; the
        // marker file makes it fail only for the round that must be rejected.
        commands: [markerFailingCommand(join(storeDir, ".fail-verify"))],
      },
    }));
    client = new McpClient(storeDir);
  });
  after(() => { client.close(); try { rmSync(storeDir, { recursive: true }); } catch { /* ok */ } });

  async function next(
    evaluation: import("../protocol.js").SelfEvaluation | Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const patched = { ...evaluation };
    if (!("memory_patch" in patched)) {
      patched.memory_patch = { upsert: [], remove: [] };
    }
    if (patched.should_continue === true && !("next_context" in patched)) {
      patched.next_context = "same_invocation";
    }
    const r = await client.tool("loopforge_next", { submissionHandle, evaluation: patched });
    assert.ok(!r.error, `unexpected error: ${JSON.stringify(r.error ?? null)}`);
    if (r.submissionHandle !== undefined) submissionHandle = r.submissionHandle;
    if (typeof r.prompt === "string") {
      path.push(`R${String(r.round)}:${String(r.level).toUpperCase()}`);
    }
    return r;
  }

  it("MCP init + stable tool surface (gates are opt-in)", async () => {
    assert.equal((await client.call("initialize", { protocolVersion: "2024-11-05" })).protocolVersion, "2024-11-05");
    assert.ok(((await client.call("tools/list")).tools as Array<{ name: string }>).length >= 7);
  });

  it("R1 L2 — first round starts a fresh invocation with empty Loop Memory", async () => {
    const r = await client.tool("loopforge_start", { task: TASK, maxRounds: 12, constraints: CONSTRAINTS });
    assert.ok(!r.error); assert.equal(r.round, 1);
    assert.equal(r.level, "l2");
    assert.equal(r.contextReason, "first_round");
    const p = String(r.prompt ?? "");
    assert.match(p, /Invocation: started round 1; 1 round\(s\) so far/);
    assert.match(p, /0 entries · 0\/12000 chars/);
    sessionId = String(r.sessionId);
    submissionHandle = r.submissionHandle;
    loopId = String(r.loopId ?? "");
    assert.ok(loopId.length > 0);
    path.push("R1:L2");
  });

  it("R2 L1 — the default next round continues the invocation and carries the new memory", async () => {
    const r = await next(evaluationFor({
      outcome: "partial",
      outputSummary: "Implemented isPalindrome and capitalize.",
      discoveredConstraints: [ESM_DISCOVERY],
      memoryPatch: { upsert: [
        { id: "plan", text: "1) core functions 2) tests 3) truncate + toCamelCase 4) pipeline" },
        { id: "decision-esm", text: "Declare type:module instead of renaming files to .mjs." },
      ] },
      files: ["src/strkit.ts"],
    }));
    assert.equal(r.round, 2);
    assert.equal(r.level, "l1");
    assert.equal(r.contextMode, "same_invocation");
    assert.equal(r.contextReason, "agent_continuation");
    const p = String(r.prompt ?? "");
    assert.ok(p.includes("Machine Evidence (delta)"), "L1 carries the previous posture as one delta line");
    assert.ok(p.includes("- [plan] 1) core functions"), "Loop Memory renders in full at L1");
    assert.ok(p.includes("### Governance (IDs; full text in the state file)"));
    assert.ok(!p.includes(ESM_DISCOVERY), "a continuing invocation shows discovered governance by id only");
    assert.ok(p.includes(CONSTRAINTS[0]!), "hard constraints stay inline every round");
    const receipt = receiptOf(r);
    assert.equal(receipt.disposition, "accepted");
    assert.deepEqual(receipt.effects?.memory?.upserted, ["plan", "decision-esm"]);
    assert.deepEqual(receipt.effects?.constraints_declared, [ESM_DISCOVERY]);
  });

  it("R3 L2 — next_context fresh_invocation starts the next round clean", async () => {
    const r = await next(evaluationFor({
      outcome: "partial",
      outputSummary: "Wrote tests for isPalindrome and capitalize; capitalize fails on empty input.",
      discoveredConstraints: [EMPTY_STRING_DISCOVERY],
      nextContext: "fresh_invocation",
      memoryPatch: { upsert: [
        { id: "plan", text: "1) DONE core 2) fix capitalize empty input 3) truncate + toCamelCase 4) pipeline" },
      ] },
      files: ["src/strkit.test.ts"],
    }));
    assert.equal(r.round, 3);
    assert.equal(r.level, "l2");
    assert.equal(r.contextReason, "agent_requested");
    const p = String(r.prompt ?? "");
    assert.match(p, /Context: clean context — agent chose fresh/);
    assert.match(p, /Invocation: started round 3; 1 round\(s\) so far/);
    assert.ok(p.includes("Machine Evidence — previous committed round R2"));
    assert.ok(p.includes("- [plan] 1) DONE core"), "Loop Memory carries into the new conversation");
    assert.ok(p.includes("- [decision-esm]"), "untouched entries survive the boundary");
    assert.ok(p.includes(ESM_DISCOVERY), "a fresh invocation inlines governance once");
    assert.ok(p.includes("## How to Complete This Round"), "a fresh conversation gets the completion steps");
    assert.deepEqual(receiptOf(r).effects?.memory?.upserted, ["plan"]);
  });

  it("R4 L1 — the new invocation continues and counts from its start round", async () => {
    const r = await next(evaluationFor({
      outcome: "partial",
      outputSummary: "Fixed capitalize empty input. All tests pass.",
      files: ["src/strkit.ts", "src/strkit.test.ts"],
    }));
    assert.equal(r.round, 4);
    assert.equal(r.level, "l1");
    const p = String(r.prompt ?? "");
    assert.match(p, /Invocation: started round 3; 2 round\(s\) so far/);
    assert.ok(!p.includes("evidence_integrity"),
      "the fixture writes what it reports, so the machine observes the same files");
    assert.ok(p.includes("### Submit"), "a continuing invocation ends with one submit line");
    assert.ok(!p.includes("## Round Boundary"), "the round-boundary rules are not repeated in L1");
    assert.equal(receiptOf(r).effects, undefined, "a round without a patch or declaration changes nothing");
  });

  it("R5 L1 — the Agent retracts its own discovered constraint", async () => {
    const r = await next(evaluationFor({
      outcome: "partial",
      outputSummary: "Implemented truncate. The empty-string rule was wrong: each function handles edges naturally.",
      retractedConstraints: [EMPTY_STRING_DISCOVERY],
      files: ["src/strkit.ts", "src/strkit.test.ts"],
    }));
    assert.equal(r.round, 5);
    assert.equal(r.level, "l1");
    assert.deepEqual(receiptOf(r).effects?.constraints_retracted, [EMPTY_STRING_DISCOVERY]);
  });

  it("R6 L1 — objective_refinement evolves the working objective", async () => {
    const r = await next(evaluationFor({
      outcome: "partial",
      outputSummary: "Implemented toCamelCase; the overall objective now includes a pipeline.",
      objectiveRefinement: REFINED_OBJECTIVE,
      files: ["src/strkit.ts"],
    }));
    assert.equal(r.round, 6);
    assert.equal(r.level, "l1");
    assert.ok(String(r.prompt ?? "").includes(REFINED_OBJECTIVE));
  });

  it("R6 L0 — a false success claim is rejected and its memory_patch never applies", async () => {
    // The marker makes the required command fail for exactly this round.
    writeFileSync(join(storeDir, ".fail-verify"), "");
    let r: Record<string, unknown>;
    try {
      r = await next(evaluationFor({
        outcome: "success",
        outputSummary: "Implemented validateAndTransform. Everything works!",
        shouldContinue: false,
        memoryPatch: { upsert: [{ id: "note-rejected", text: "this patch must not apply" }] },
        files: ["src/pipeline.ts"],
      }));
    } finally {
      rmSync(join(storeDir, ".fail-verify"), { force: true });
    }
    assert.equal(r.enforcementAction, "reject");
    assert.equal(r.round, 6, "a rejection retries the same round");
    assert.equal(r.level, "l0");
    assert.equal(r.contextMode, "same_round_retry");
    const p = String(r.prompt ?? "");
    assert.ok(p.includes("### Rejected attempt"));
    assert.ok(!p.includes("note-rejected"), "a rejected attempt changes no memory");
    assert.ok(!/^### Machine Evidence/m.test(p), "an L0 retry renders no Machine Evidence section");
    const receipt = receiptOf(r);
    assert.equal(receipt.disposition, "rejected");
    assert.equal(receipt.effects, undefined);
  });

  it("R7 L1 — the honest retry commits and continues the same invocation", async () => {
    const r = await next(evaluationFor({
      outcome: "partial",
      outputSummary: "Withdrew the false claim. Implemented the pipeline with tests.",
      memoryPatch: { remove: ["decision-esm"] },
      files: ["src/pipeline.ts", "src/pipeline.test.ts"],
    }));
    assert.equal(r.round, 7);
    assert.equal(r.level, "l1");
    const p = String(r.prompt ?? "");
    assert.match(p, /Invocation: started round 3; 5 round\(s\) so far/);
    assert.ok(!p.includes("decision-esm"), "a removed entry leaves Loop Memory");
    assert.ok(!p.includes("note-rejected"));
    assert.deepEqual(receiptOf(r).effects?.memory, {
      upserted: [], removed: ["decision-esm"], entries_after: 1,
      chars_after: "1) DONE core 2) fix capitalize empty input 3) truncate + toCamelCase 4) pipeline".length,
    });
  });

  it("R8 L1 — observed file activity keeps an ordinary round at L1", async () => {
    const r = await next(evaluationFor({
      outcome: "partial",
      outputSummary: "Added JSDoc and a README. All tests pass.",
      files: ["src/strkit.ts", "src/pipeline.ts", "README.md"],
    }));
    assert.equal(r.round, 8);
    assert.equal(r.level, "l1");
  });

  it("R8 STOP — a success stop with nothing bound completes the loop", async () => {
    const r = await next(evaluationFor({
      outcome: "success",
      outputSummary: "All functions and the pipeline are implemented, tested and documented.",
      shouldContinue: false,
      met: [DEFAULT_SUCCESS_CRITERION],
    }));
    assert.equal(r.stopReason, "completed");
    assert.equal(r.prompt, null);
    assert.equal(receiptOf(r).loop_stop_reason, "completed");
    path.push("R8:STOP");
  });

  // ═══════════════════════════════════════════════════════════════════════════
  // CROSS-ROUND CHECKS
  // ═══════════════════════════════════════════════════════════════════════════

  it("✓ the context path: the boundary decides density", () => {
    assert.deepEqual(path, [
      "R1:L2", "R2:L1", "R3:L2", "R4:L1", "R5:L1", "R6:L1", "R6:L0",
      "R7:L1", "R8:L1", "R8:STOP",
    ]);
  });

  it("✓ replay + explain + status + storage", async () => {
    const replay = await client.tool("loopforge_replay", { sessionId });
    assert.ok(!replay.error);
    const tl = replay.timeline as Array<Record<string, unknown>>;
    assert.ok(Array.isArray(tl) && tl.length >= 8, `timeline: ${tl.length}`);
    for (const field of ["agent_outcome", "evidence_posture", "loop_stop_reason"]) {
      assert.ok(field in (tl[0] as Record<string, unknown>), `replay missing ${field}`);
    }

    const explain = await client.tool("loopforge_status", { loopId, view: "explain" });
    assert.ok(!explain.error, `explain failed: ${String(explain.errorMessage ?? "")}`);
    const explainRounds = explain.rounds as Array<Record<string, unknown>>;
    const lastExplain = explainRounds[explainRounds.length - 1]!;
    assert.equal(lastExplain.loopStopReason, "completed");
    assert.ok(lastExplain.evidencePosture !== undefined,
      "explain exposes the persisted posture");

    const st = await client.tool("loopforge_status", { sessionId });
    assert.equal(String(st.status ?? ""), "stopped");
    assert.equal((st.last_submission as { record?: string } | null)?.record, "committed",
      "status returns the full receipt of the last submission");
    // The trajectory records MACHINE-BACKED success only; with no command
    // configured, no round is machine-backed.
    assert.ok(Array.isArray(st.machineBackedSuccessTrajectory));
    assert.ok((st.machineBackedSuccessTrajectory as boolean[])
      .every((value) => value === true));

    const list = await client.tool("loopforge_status", { view: "all" });
    assert.ok((list.sessions as Array<Record<string, unknown>>).some((s) => s.loopId === loopId || s.sessionId === sessionId));

    const loopsDir = join(storeDir, ".loopforge", "loops");
    assert.ok(existsSync(loopsDir));
    let maxR = 0;
    for (const d of readdirSync(loopsDir)) {
      const rd = join(loopsDir, d, "rounds");
      if (existsSync(rd)) maxR = Math.max(maxR, readdirSync(rd).filter((f) => f.endsWith(".json")).length);
    }
    assert.ok(maxR >= 8, `round files: ${maxR}`);
  });

  it("📊 SUMMARY", () => {
    console.log([
      "", "══════════════════════════════════════════════", "  Long-Horizon Verification — COMPLETE", "══════════════════════════════════════════════",
      `  Context path: ${path.join(" → ")}`, `  Storage:      ${storeDir}`, `  Loop ID:      ${loopId}`, "",
      "  Mechanisms exercised:",
      "    L2 first_round              ✓ R1  fresh invocation, empty Loop Memory",
      "    L1 agent_continuation       ✓ R2,R4-R7  the default next round",
      "    L2 agent_requested          ✓ R3  next_context from R2's evaluation",
      "    invocation span             ✓ R4/R7  counted from the R3 start",
      "    L0 same_round_retry         ✓ R6  rejected false success claim",
      "    Loop Memory                 ✓ upsert, carry across the boundary, remove",
      "    rejected-attempt isolation  ✓ R6  the rejected memory_patch never applies",
      "    receipt summary             ✓ ids of the entries each patch changed",
      "    governance                  ✓ discovery → id-only in L1 → Agent retraction",
      "    objective_refinement        ✓ R6  working objective evolves",
      "    persistence                 ✓ replay, explain, status, round files",
      "══════════════════════════════════════════════", "",
    ].join("\n"));
  });
});
