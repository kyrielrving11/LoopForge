/** Measure the real MCP dispatcher's two content blocks without a host or model. */
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { FileLoopStore } from "../loop-store.js";
import { McpServer, SERVER_INSTRUCTIONS } from "../mcp/server.js";
import { TOOL_SCHEMAS } from "../mcp/tools.js";
import { getPolicy } from "../policy.js";
import type { SessionManager } from "../mcp/session.js";
import { MemoryLoopStore } from "./_helpers.js";

const bytes = (x: unknown) => Buffer.byteLength(typeof x === "string" ? x : JSON.stringify(x));
const sizes = (x: object) => Object.fromEntries(Object.entries(x).map(([k, v]) => [k, bytes(v)]));
const emit = (data: object) => console.log(JSON.stringify(data));
emit({ instructions: bytes(SERVER_INSTRUCTIONS), tools: bytes({tools: TOOL_SCHEMAS}),
  skill: bytes(readFileSync("skills/forge/SKILL.md", "utf8")),
  schemas: TOOL_SCHEMAS.map(tool => ({ tool: tool.name, total: bytes(tool), ...sizes(tool) })) });

const prev = process.cwd();
const root = mkdtempSync(join(tmpdir(), "lf-context-"));
process.chdir(root);
const policy = getPolicy();
policy.evidence = { ...policy.evidence, providers: [], commands: [] };
const task = "Keep CSV imports reversible";
const goal = "Verify quoting and encoding";
const answer = "USE-UTF8-" + "a".repeat(1500);
const evaluation = { outcome: "partial", should_continue: true, output_summary: "Checked fixtures",
  next_context: "same_invocation", memory_patch: {} };
type Probe = { mgr: SessionManager; executeTool(name: string, args: object): Promise<{
  isError?: boolean; content: { text: string }[];
}> };

async function scenario(label: string, total: number, count: number, unit = "x", state = true, wide = false) {
  policy.state_file.enabled = state;
  const loopId = "probe-" + label.padEnd(12, "0");
  const git = label === "rollback";
  if (git) {
    policy.evidence.providers = ["git"];
    writeFileSync(".gitignore", ".loopforge/\n");
    writeFileSync("example", "original");
    for (const args of [["init","-q"], ["add","example",".gitignore"],
      ["-c","user.email=test@example.invalid","-c","user.name=Test","-c","commit.gpgSign=false","commit","-qm","base"]])
      execFileSync("git",args,{stdio:"pipe"});
  }
  const store = git ? new FileLoopStore(join(root,".loopforge")) : new MemoryLoopStore();
  let server = new McpServer(store) as unknown as Probe;
  const path = join(policy.state_file.directory, loopId + "-state.md");
  let handle: unknown;
  let last = "";
  const entries = Array.from({ length: count }, (_, i) => ({
    id: "m" + i, text: ("KEEP-" + i + "-").padEnd(total / count, unit),
  }));
  async function call(step: string, name: string, input: object, fail = false) {
    const args = { ...(name === "start" || name === "resume" || name === "status" ? {} : { submissionHandle: handle }), ...input };
    const reply = await server.executeTool("loopforge_" + name, args);
    const prompt = reply.content.length === 2 ? reply.content[0].text : "";
    const raw = reply.content.at(-1)!.text;
    const meta = JSON.parse(raw);
    assert.equal(!!reply.isError, fail, step + raw.slice(0, 400));
    if (!fail && meta.submissionHandle) handle = meta.submissionHandle;
    const reference = existsSync(path) ? readFileSync(path, "utf8") : "";
    const previous = new Set(last.split("\n"));
    const repeats = prompt.split("\n").filter(line => line && previous.has(line));
    const sections = Object.fromEntries(prompt.split(/(?=^#{2,3} )/m).map(chunk =>
      [chunk.startsWith("#") ? chunk.split("\n")[0] : "header", bytes(chunk)]));
    const shared = prompt.split("\n").filter(line => line.length >= 40 && SERVER_INSTRUCTIONS.includes(line));
    emit({ label, step, level: meta.level, round: meta.round, args: bytes(args), prompt: bytes(prompt),
      handleChanged: meta.submissionHandle && "submissionHandle" in args
        ? JSON.stringify(meta.submissionHandle) !== JSON.stringify(args.submissionHandle) : undefined,
      chars: prompt.length, meta: bytes(raw), reference: bytes(reference), repeatedLineBytes: repeats.reduce((n, s) => n + bytes(s), 0),
      serverLineBytes: shared.reduce((n, s) => n + bytes(s), 0),
      fields: sizes(meta), sections, error: meta.error?.code, original: prompt.includes(task),
      goal: prompt.includes(goal), answer: prompt.includes(answer), answerInState: reference.includes(answer) });
    if (prompt) last = prompt;
    return { prompt, meta, reference };
  }
  try {
    const criteria = Array.from({length: wide ? 12 : 1}, (_, i) => "Round trip " + i + (wide ? "c".repeat(240) : ""));
    const constraints = label === "redlines"
      ? Array.from({length: 16}, (_, i) => "Constraint " + i + " " + "k".repeat(450)) : ["Keep public APIs"];
    await call("start", "start", { loopId, task, criteria, constraints });
    if (label === "growth") {
      for (let i = 0; i < entries.length; i++) {
        const row = await call("grow" + (i + 1),"next",{evaluation:{
          ...evaluation, memory_patch: {upsert:[entries[i]]},
          ...(i === 0 ? {objective_refinement:goal} : {}),
        }});
        for (const e of entries.slice(0,i + 1)) assert.ok(row.prompt.includes(e.text));
      }
      const held = await call("rewrite","dream",{memory_patch:{
        remove: entries.slice(1).map(e => e.id), upsert:[{id:"m0",text:"HANDOFF-Z"}],
      }});
      server.mgr.close();
      server = new McpServer(store) as unknown as Probe;
      const cold = await call("cold","resume",{loopId,invocationLost:true});
      assert.equal(held.meta.round,cold.meta.round);
      assert.equal(cold.meta.level,"l2");
      for (const s of [task, goal, "HANDOFF-Z", criteria[0], "Keep public APIs"])
        assert.ok(cold.prompt.includes(s),s);
      assert.ok(!cold.prompt.includes("KEEP-"));
      return;
    }
    if (count > 16) await call("seed", "dream", {memory_patch: {upsert: entries}});
    const same = await call("same", "next", {evaluation: { ...evaluation, objective_refinement: goal,
      memory_patch: count && count <= 16 ? { upsert: entries } : {} }});
    assert.equal(same.meta.level, "l1");
    if (git) {
      const point = await call("checkpoint","checkpoint",{});
      await call("temporary","dream",{memory_patch:{upsert:[{id:"temp",text:"DISCARD-ME"}]}});
      writeFileSync("example", "modified");
      const redo = await call("redo","next",{recovery:{target_checkpoint_id:point.meta.checkpointId,
        reason:"restore",memory_patch:{upsert:[{id:"lesson",text:"RECOVERY-LESSON"}]}}});
      assert.equal(redo.meta.recovery.restore.status,"verified");
      assert.equal(readFileSync("example","utf8"),"original");
      assert.ok(redo.prompt.includes("RECOVERY-LESSON") && !redo.prompt.includes("DISCARD-ME"));
      assert.ok(redo.prompt.includes(task) && redo.prompt.includes(goal) && redo.prompt.includes(entries[0].text));
      return;
    }
    const fresh = await call("fresh", "next", {evaluation: {...evaluation, next_context: "fresh_invocation"}});
    assert.equal(fresh.meta.level, "l2");
    assert.ok(fresh.prompt.includes(task) && fresh.prompt.includes(goal));
    const again = await call("continue", "next", {evaluation});
    if (label === "small") {
      const held = await call("resume", "resume", {loopId});
      assert.equal(held.prompt,again.prompt);
      await call("status","status",{loopId});
      const anchor = await call("handle","status",{loopId, view:"handle"});
      assert.deepEqual(anchor.meta.submissionHandle, again.meta.submissionHandle);
      assert.ok(!("metrics" in anchor.meta));
    }
    const retry = await call("retry", "next", {evaluation: { outcome: "partial", should_continue: false, memory_patch: {} }});
    assert.equal(retry.meta.level, "l0");
    if (label === "redlines") {
      for (const s of [...constraints,...entries.map(e => e.text)]) assert.ok(retry.prompt.includes(s));
      assert.ok(retry.prompt.length > policy.prompt.l0_max_chars);
      const clean = await call("escalate","next",{evaluation:{outcome:"partial",should_continue:false,memory_patch:{}}});
      assert.equal(clean.meta.level,"l2");
      assert.equal(clean.meta.round,retry.meta.round);
      return;
    }
    const lost = await call("lost", "resume", {loopId, invocationLost: true});
    assert.equal(lost.meta.level, "l2");
    assert.ok(lost.prompt.includes(task) && lost.prompt.includes(goal));
    if (state) assert.ok(same.reference.includes(task));
    for (const row of [same, fresh, again, retry, lost]) {
      for (const e of entries) assert.ok(row.prompt.includes(e.text));
      assert.ok(!row.reference.includes("KEEP-0-"));
    }
    const noop = await call("noop", "dream", {memory_patch: {}});
    assert.equal(noop.prompt, "");
    if (total === 12000) {
      const before = handle;
      await call("capacity", "dream", {memory_patch: {upsert: [{id:"more",text:"y"}]}}, true);
      assert.deepEqual(server.mgr.getSubmissionHandle(lost.meta.sessionId), before);
      if (label === "batch") {
        await call("batched","dream",{memory_patch:{upsert:[{id:"m0",text:"change3"}]}});
        return;
      }
      for (let i = 0; i < 4; i++) {
        const effect = label === "effect";
        const previous = handle;
        const result = await call("edit" + i, "dream", {
          ...(effect ? { delivery: "effect" } : {}),
          memory_patch: {upsert: [{id:"m0",text:"change" + i}]},
        });
        assert.notDeepEqual(handle, previous);
        if (effect) {
          assert.equal(result.prompt, "");
          assert.equal(result.meta.dream.delivery, "effect");
        } else assert.ok(result.prompt.includes("change" + i));
      }
      await call("fifth", "dream", {memory_patch: {remove:["m0"]}}, true);
      const compact = await call("compact", "next", {evaluation: {...evaluation,
        memory_patch: {remove: entries.map(e => e.id)}, next_context: "fresh_invocation"}});
      assert.ok(!compact.prompt.includes("KEEP-1-"));
    }
    if (wide) {
      const ask = await call("ask","operator_assist",{operation:"request", question:"Which encoding?",
        context:"File conversion", attempted:["Read spec"], blocker:"Ambiguous"});
      const respond = await call("respond","operator_assist",{operation:"respond",requestId:ask.meta.requestId,response:answer});
      assert.ok((state ? respond.reference : respond.prompt).includes(answer));
      const next = await call("afterAnswer","next",{evaluation});
      assert.ok(!next.prompt.includes(answer) && !next.reference.includes(answer));
    }
  } finally { server.mgr.close(); }
}

try {
  await scenario("empty",0,0);
  await scenario("small",3000,3);
  await scenario("many",3008,32);
  await scenario("max",12000,12);
  await scenario("batch",12000,12);
  await scenario("effect",12000,12);
  await scenario("zh",12000,12,"中");
  await scenario("pointer",3000,3,"x",true,true);
  await scenario("inline",3000,3,"x",false,true);
  await scenario("growth",12000,12);
  await scenario("redlines",12000,12);
  await scenario("rollback",3000,3);
} finally {
  process.chdir(prev);
  rmSync(root,{recursive:true,force:true,maxRetries:5});
}
