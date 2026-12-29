/** Offline standalone MCP profile. Count prompt, metadata and optional reads
 * separately. A state file or a tool definition is not an injected prompt. */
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
import { installFailingRequiredCommand, MemoryLoopStore } from "./_helpers.js";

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
const answer = "USE-UTF8-" + "a".repeat(1500);
const evaluation = { decision: "continue", output_summary: "Checked fixtures",
  next_context: "same_invocation" };
type Probe = { mgr: SessionManager; executeTool(name: string, args: object): Promise<{
  isError?: boolean; content: { text: string }[];
}> };

async function scenario(label: string, total: number, count: number, unit = "x", state = true, wide = false) {
  policy.state_file.enabled = state;
  policy.evidence.commands = [];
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
      answer: prompt.includes(answer), answerInState: reference.includes(answer) });
    if (prompt) last = prompt;
    return { prompt, meta, reference };
  }
  try {
    const criteria = Array.from({length: wide ? 12 : 1}, (_, i) => "Round trip " + i + (wide ? "c".repeat(240) : ""));
    const constraints = label === "redlines"
      ? Array.from({length: 16}, (_, i) => "Constraint " + i + " " + "k".repeat(450)) : ["Keep public APIs"];
    const start = await call("start", "start", { loopId, task, criteria, constraints });
    assert.ok(start.prompt.includes(task));
    const memory = async (step: string, query: object = {}) =>
      (await call(step, "status", { loopId, view: "memory", ...query })).meta.items;
    if (label === "growth") {
      for (const entry of entries) {
        const row = await call("grow-" + entry.id, "next", {
          evaluation: { ...evaluation, memory_patch: { upsert: [entry] } },
        });
        assert.ok(!row.prompt.includes("KEEP-"));
      }
      const saved = await call("rewrite", "dream", { memory_patch: {
        remove: entries.slice(1).map(e => e.id), upsert: [{ id: "m0", text: "HANDOFF-Z" }],
      } });
      server.mgr.close();
      server = new McpServer(store) as unknown as Probe;
      const cold = await call("cold", "resume", { loopId, invocationLost: true });
      assert.equal(saved.meta.round, cold.meta.round);
      assert.equal(cold.meta.level, "l2");
      assert.ok(cold.prompt.includes("Keep public APIs"));
      assert.doesNotMatch(cold.prompt, /HANDOFF-Z|KEEP-/);
      const notes = await memory("cold-read", { section: "all" });
      assert.equal(notes.length, 1);
      assert.equal(notes[0].text, "HANDOFF-Z");
      return;
    }
    const same = await call("same", "next", { evaluation: count
      ? { ...evaluation, memory_patch: { upsert: entries } } : evaluation });
    assert.equal(same.meta.level, "l1");
    assert.ok(!same.prompt.includes("KEEP-"));
    const directory = await memory("directory");
    assert.equal(directory.length, count);
    assert.ok(!JSON.stringify(directory).includes("KEEP-"));
    if (count) {
      const first = await memory("targeted", { memoryIds: [entries[0].id] });
      assert.equal(first[0].text, entries[0].text);
    }
    if (git) {
      const point = await call("checkpoint", "checkpoint", {});
      await call("temporary", "dream", { memory_patch: { upsert: [{ text: "DISCARD-ME" }] } });
      writeFileSync("example", "modified");
      const redo = await call("redo", "next", { recovery: {
        target_checkpoint_id: point.meta.checkpointId, reason: "restore",
        memory_patch: { upsert: [{ text: "RECOVERY-LESSON" }] },
      } });
      assert.equal(redo.meta.recovery.restore.status, "verified");
      assert.equal(readFileSync("example", "utf8"), "original");
      const restored = JSON.stringify(await memory("after-restore", { section: "all" }));
      assert.match(restored, /RECOVERY-LESSON/);
      assert.doesNotMatch(restored + redo.prompt, /DISCARD-ME/);
      return;
    }
    const fresh = await call("fresh", "next", { evaluation: { ...evaluation, next_context: "fresh_invocation" } });
    assert.equal(fresh.meta.level, "l2");
    assert.match(fresh.prompt, /select=task/);
    const declaration = await call("task", "status", { loopId, view: "current", select: "task" });
    assert.equal(declaration.meta.items[0].task.initial.task, task);
    const again = await call("continue", "next", { evaluation });
    if (label === "small") {
      const anchor = await call("handle", "status", { loopId, view: "handle" });
      assert.deepEqual(anchor.meta.submissionHandle, again.meta.submissionHandle);
      assert.ok(!("metrics" in anchor.meta));
      const invalid = await call("invalid", "next", { evaluation: { decision: "continue" } }, true);
      assert.equal(invalid.meta.error.code, "evaluation_invalid");
      assert.deepEqual(server.mgr.getSubmissionHandle(again.meta.sessionId), handle);
    }
    if (label === "redlines") {
      installFailingRequiredCommand();
      const retry = await call("retry", "next", { evaluation: { decision: "complete" } });
      assert.equal(retry.meta.level, "l0");
      assert.equal(retry.meta.round, again.meta.round);
      for (const constraint of constraints) assert.ok(retry.prompt.includes(constraint));
      assert.ok(!retry.prompt.includes("KEEP-"));
      return;
    }
    const lost = await call("lost", "resume", { loopId, invocationLost: true });
    assert.equal(lost.meta.level, "l2");
    assert.equal(lost.meta.round, again.meta.round);
    for (const row of [same, fresh, again, lost]) {
      assert.ok(!row.prompt.includes("KEEP-"));
      assert.ok(!row.reference.includes("KEEP-"));
    }
    const noop = await call("noop", "dream", { memory_patch: {} });
    assert.equal(noop.prompt, "");
    if (label === "batch" || label === "effect" || label === "full") {
      const delivery = label === "full" ? "full" : "effect";
      const edits = entries.slice(0, 5).map(({ id }) => ({ id, text: "change-" + id }));
      const batches = label === "batch" ? [edits] : edits.map(edit => [edit]);
      for (const upsert of batches) {
        const previous = handle;
        const result = await call("edit-" + upsert[0].id, "dream", { delivery, memory_patch: { upsert } });
        assert.notDeepEqual(handle, previous);
        assert.equal(result.meta.dream.delivery, delivery);
        assert.equal(!!result.prompt, delivery === "full");
        assert.doesNotMatch(result.prompt, /change-m/);
      }
      const edited = await memory("edited", { memoryIds: edits.map(e => e.id) });
      assert.deepEqual(edited.map((e: { text: string }) => e.text), edits.map(e => e.text));
      const once = await call("selected", "next", { evaluation: {
        ...evaluation, memory_patch: { show_next: ["m0"] },
      } });
      assert.match(once.prompt, /change-m0/);
      assert.doesNotMatch(once.prompt, /change-m1/);
      assert.doesNotMatch((await call("shelved", "next", { evaluation })).prompt, /change-m0/);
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
  await scenario("full",12000,12);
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
