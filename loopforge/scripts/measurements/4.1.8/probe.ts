// Offline measurement. Run from loopforge/ after building. --baseline
// additionally requires the historical 000f25e tool and instruction sizes.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { McpServer, SERVER_INSTRUCTIONS } from "../../../dist/mcp/server.js";
import { TOOL_SCHEMAS } from "../../../dist/mcp/tools.js";
import { MemoryLoopStore } from "../../../dist/tests/_helpers.js";
import { getPolicy } from "../../../dist/policy.js";
import {
  LOOP_MEMORY_CROSS_ROUND_GUIDANCE, NEXT_CONTEXT_DECISION_GUIDANCE,
} from "../../../dist/submission-guidance.js";

const bytes = (x: unknown) => Buffer.byteLength(typeof x === "string" ? x : JSON.stringify(x));
const subset = TOOL_SCHEMAS.map(({ outputSchema, ...rest }) => rest);
const profiles = ["", "4.1.7/"].map(path => {
  const file = "scripts/measurements/" + path + "context.jsonl";
  const { instructions, tools, schemas } = JSON.parse(readFileSync(file, "utf8").split("\n")[0]);
  const omitted = schemas.map((s: { outputSchema: number }) =>
    s.outputSchema + bytes(',"outputSchema":'));
  return { file, instructions, tools, withoutOutputs: tools - omitted.reduce((a: number, b: number) => a + b) };
});
const current = {
  instructions: bytes(SERVER_INSTRUCTIONS),
  tools: bytes({ tools: TOOL_SCHEMAS }),
  withoutOutputs: bytes({ tools: subset }),
};
assert.ok(process.argv.length === 2 ||
  (process.argv.length === 3 && process.argv[2] === "--baseline"), "usage: probe.ts [--baseline]");
if (process.argv[2] === "--baseline") {
  const { file: _, ...baseline } = profiles[1];
  assert.deepEqual(current, baseline);
}
const repeated = [LOOP_MEMORY_CROSS_ROUND_GUIDANCE, ...Object.values(NEXT_CONTEXT_DECISION_GUIDANCE)]
  .map(text => ({
    prefix: text.slice(0, 20), bytes: bytes(text),
    copies: (SERVER_INSTRUCTIONS + JSON.stringify(subset)).split(text).length - 1,
  }));

const policy = getPolicy();
policy.state_file.enabled = false;
policy.evidence = { ...policy.evidence, providers: [], commands: [] };
type Dispatcher = {
  mgr: { close(): void };
  executeTool(name: string, args: object): Promise<{ isError?: boolean; content: { text: string }[] }>;
};
const modes = ["append", "replace", "boundary", "batch", "single", "full"] as const;
const entry = (n: number) => {
  const suffix = String(n).padStart(2, "0");
  return { id: "m" + suffix, text: ("REVISION-" + suffix + "-").padEnd(600, "a") };
};

async function measure(mode: typeof modes[number]) {
  const store = new MemoryLoopStore();
  const connect = () => new McpServer(store) as unknown as Dispatcher;
  const loopId = "probe-cognition";
  let server = connect();
  let handle: unknown;
  let prompt = "";
  const cost = { calls: 0, args: 0, meta: 0, prompts: 0 };
  async function call(name: string, input: object) {
    const args = ["next", "dream"].includes(name) ? { ...input, submissionHandle: handle } : input;
    const reply = await server.executeTool("loopforge_" + name, args);
    const raw = reply.content.at(-1)!.text;
    assert.ok(!reply.isError, raw.slice(0, 300));
    const meta = JSON.parse(raw);
    handle = meta.submissionHandle;
    prompt = reply.content.length === 2 ? reply.content[0].text : "";
    cost.calls++;
    cost.args += bytes(args);
    cost.meta += bytes(raw);
    cost.prompts += bytes(prompt);
    return meta;
  }
  const next = (memory_patch: object, fresh = false) => call("next", { evaluation: {
    outcome: "partial", output_summary: "Checked fixtures", should_continue: true,
    next_context: fresh ? "fresh_invocation" : "same_invocation", memory_patch,
  } });
  const revisions = mode === "append" || mode === "replace";
  const expected = revisions ? (mode === "append" ? 12 : 1) : 4;
  function checkMemory() {
    assert.equal(prompt.match(/REVISION-/g)?.length, expected);
    for (let i = 1; i <= (revisions ? 12 : 4); i++) {
      assert.equal(prompt.includes(entry(i).text), mode !== "replace" || i === 12);
    }
  }
  try {
    await call("start", { loopId, task: "Keep CSV imports reversible", criteria: ["Round trip"] });
    if (revisions) {
      for (let i = 1; i <= 12; i++) {
        const item = entry(i);
        if (mode === "replace") item.id = "m01";
        await next({ upsert: [item] }, i === 12);
      }
    } else {
      const upsert = [1, 2, 3, 4].map(entry);
      if (mode !== "boundary") {
        const groups = mode === "batch" ? [upsert] : upsert.map(item => [item]);
        for (const group of groups) {
          await call("dream", {
            memory_patch: { upsert: group }, delivery: mode === "full" ? "full" : "effect",
          });
        }
      }
      await next(mode === "boundary" ? { upsert } : {}, true);
    }
    checkMemory();
    // Freeze costs before probing recovery and historical read access.
    const result = { mode, ...cost, total: cost.args + cost.meta + cost.prompts,
      last: bytes(prompt), entries: expected };
    server.mgr.close();
    server = connect();
    const resumed = await call("resume", { loopId, invocationLost: true });
    assert.equal(resumed.level, "l2");
    checkMemory();
    const resumedBytes = bytes(prompt);
    if (revisions) {
      const replay = await call("replay", { loopId, start: 1, end: 1 });
      assert.deepEqual(replay.timeline[0].memory_upserted_ids, ["m01"]);
      assert.ok(!JSON.stringify(replay).includes("REVISION-01-"));
      const explain = await call("status", { loopId, view: "explain", round: 1 });
      assert.ok(JSON.stringify(explain).includes(entry(1).text));
      assert.ok(!JSON.stringify(explain).includes("REVISION-12-"));
      return { ...result, resumedBytes, replay: bytes(replay), explain: bytes(explain) };
    }
    return { ...result, resumedBytes };
  } finally {
    server.mgr.close();
  }
}

const results = [];
for (const mode of modes) results.push(await measure(mode));
console.log(JSON.stringify({ profiles, current, repeated, results }, null, 2));
