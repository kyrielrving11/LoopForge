import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, it } from "node:test";
import { McpServer } from "../mcp/server.js";
import type { SessionManager } from "../mcp/session.js";
import { DEFAULT_POLICY, resetPolicy, setPolicyForTest } from "../policy.js";
import type { DeliveryItem, DeliveryPlan, HostControl, TrustedInput } from "../protocol.js";
import { MemoryLoopStore, installFailingRequiredCommand } from "./_helpers.js";
import { tail, template } from "./_input-fixture.js";

type Response = { agentText?: string; content: { text: string }[]; isError?: boolean };
type Peer = { mgr: SessionManager; dispatch(req: unknown): Promise<Response> };
const channel = "local-u5", loopId = "controlled";
const note = '🧭 READ_ONLY\\\"\r\n Keep this reference. '.repeat(80);
const limit = "Do not deploy.";
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const receipt = (r: Response) => hash(JSON.stringify([body(r), r.agentText ?? r.content[1]!.text]));
const body = (r: Response) => r.content[0]!.text;
const meta = (r: Response) => JSON.parse(r.content[1]!.text);
const evaluation = { decision: "continue", next_context: "same_invocation", memory_patch: {} };
let peer: Peer, manager: SessionManager, store: MemoryLoopStore, sid: string, owner: HostControl;
const session = () => manager.get(sid)!;
const handle = () => manager.getSubmissionHandle(sid)!;
const held = () => session().roundSnapshot!;
const full = () => held().promptArtifact!;
const capture = () => structuredClone(store.listEntries(loopId));
const live = () => manager.continuity.projection(session());
function call(name: string, args: object, retainedPrompt?: string) {
  return peer.dispatch({ method: "tools/call", params: { channel, generation: owner.generation,
    instanceId: owner.instance!.instanceId, name, arguments: args, retainedPrompt } });
}
const next = (retainedPrompt?: string, action: object = evaluation) =>
  call("loopforge_next", { submissionHandle: handle(), evaluation: action }, retainedPrompt);

async function add(input: TrustedInput) {
  const r = await manager.receiveInput(handle(), input);
  assert.equal(r.incoming?.status, "stored");
  return r.incoming!.localRef!;
}
function named(id = "A", text = note, focus = true) {
  const i = template(id, text);
  i.parts![0]!.scope = "reference";
  if (focus) i.focusRequestIds = [id];
  return i;
}
async function activate(cause: HostControl["cause"] = "start") {
  const generation = manager.hostState(loopId)?.generation ?? 0;
  const operationId = "op" + generation;
  const prepared = await manager.transitionHost(loopId, handle(), { action: "prepare", generation, operationId, cause });
  const p = prepared.control;
  owner = (await manager.transitionHost(loopId, handle(), { action: "activate", operationId,
    generation: p.generation, deliveryRef: p.deliveryRef, promptHash: p.promptHash,
    instance: { instanceId: "host" + generation, nativeId: "native" + generation, pid: 234 } })).control;
  return owner.promptHash;
}
function assertStale(r: Response) {
  assert.equal(r.isError, true);
  assert.equal(r.content.length, 1);
  const data = JSON.parse(body(r));
  assert.equal(data.error.code, "submission_handle_mismatch");
  assert.deepEqual(data.error.submissionHandle, handle());
  assert.equal(data.submission_receipt, undefined);
  assert.equal(data.prompt, undefined);
  assert.equal(data.deliveryRef, undefined);
}
function assertFull(r: Response) {
  assert.equal(r.isError, undefined);
  assert.equal(body(r), full().renderedPrompt);
  assert.equal(meta(r).deliveryRef, full().delivery!.deliveryRef);
  assert.equal(live(), undefined);
}
function assertDelta(r: Response, previousRef: string) {
  assert.equal(r.isError, undefined);
  const projected = live();
  assert.ok(projected?.continuation);
  assert.equal(projected.continuation.baseDeliveryRef, previousRef);
  assert.equal(projected.continuation.fullDeliveryRef, full().delivery!.deliveryRef);
  assert.equal(projected.deliveryRef, meta(r).deliveryRef);
  assert.equal(projected.promptBytes, Buffer.byteLength(body(r)));
  assert.equal(projected.continuation.savedBytes, full().delivery!.promptBytes - projected.promptBytes);
  assert.ok(projected.continuation.savedBytes > 0);
  assert.match(body(r), /unchanged .*view=inputs select=read/);
  assert.ok(body(r).includes(limit));
  assert.equal(full().delivery!.continuation, undefined);
  return projected;
}

async function start(backend?: MemoryLoopStore) {
  const saved = process.env.LOOPFORGE_HOST_CHANNEL;
  process.env.LOOPFORGE_HOST_CHANNEL = channel;
  try { peer = new McpServer(backend) as unknown as Peer; }
  finally { if (saved === undefined) delete process.env.LOOPFORGE_HOST_CHANNEL; else process.env.LOOPFORGE_HOST_CHANNEL = saved; }
  manager = peer.mgr;
  sid = (await manager.create({ loopId, task: "Initial 🔎", constraints: [limit] })).sessionId;
}

beforeEach(async () => {
  resetPolicy();
  setPolicyForTest({ ...DEFAULT_POLICY, state_file: { ...DEFAULT_POLICY.state_file, enabled: false },
    evidence: { ...DEFAULT_POLICY.evidence, providers: [], commands: [] } });
  store = new MemoryLoopStore();
  await start(store);
});
afterEach(() => { manager.close(); resetPolicy(); });

describe("U5 / only exact host receipts enable a live continuation", () => {
  it("keeps credentials, digests, tool arguments and responses out of optional transport traces", () => {
    const cwd = mkdtempSync(join(tmpdir(), "lf-u5-trace-"));
    const trace = join(cwd, "events.jsonl");
    const calls = [
      { method: "loopforge/host", params: { action: "inspect", loopId, channel: "private-channel" } },
      { method: "tools/call", params: { name: "loopforge_status", retainedPrompt: "native-proof",
        arguments: { loopId: "private-loop", view: "handle" } } },
      { method: "private-method", params: { name: "private-tool" } },
    ].map(c => JSON.stringify({ jsonrpc: "2.0", id: "private-id", ...c }));
    try {
      execFileSync(process.execPath, [fileURLToPath(new URL("../cli.js", import.meta.url)), "mcp", "--workspace", cwd], {
        cwd, input: calls.join("\n") + "\n", timeout: 10000,
        env: { ...process.env, LOOPFORGE_HOST_CHANNEL: "private-channel", LOOPFORGE_MCP_TRACE: trace },
      });
      const log = readFileSync(trace, "utf8");
      assert.doesNotMatch(log, /private-|native-proof|payload|channel|arguments/);
      const rows = log.trim().split("\n").map(s => JSON.parse(s));
      assert.deepEqual(rows.filter(r => r.direction === "request"), calls.map((call, i) => ({
        direction: "request", bytes: Buffer.byteLength(call), ...(i === 0 ? { method: "loopforge/host" }
          : i === 1 ? { method: "tools/call", tool: "loopforge_status" } : {}),
      })));
      assert.ok(rows.some(r => r.direction === "response" && r.bytes > 0));
    } finally { rmSync(cwd, { recursive: true, force: true, maxRetries: 5 }); }
  });

  it("reuses a verified L2 body through consecutive L1 receipts and keeps every other range and recovery source exact", async () => {
    const a = await add(named());
    const b = await add(template("B", "KEEP_UNSCOPED".repeat(30)));
    const c = template("C", "KEEP_ALWAYS");
    c.parts![0]!.scope = "persistent";
    await add(c);
    const digest = await activate();
    const ref = full().delivery!.deliveryRef;
    const first = await next(digest, { ...evaluation, memory_patch: {
      upsert: [{ id: "review", text: "SHOW_ME" }, { id: "always", text: "KEEP_EXPANDED" }],
      display: [{ id: "always", expanded: true }], show_next: ["review"] } });
    const plan = assertDelta(first, ref);
    assert.ok(!body(first).includes("READ_ONLY") && full().renderedPrompt.includes("READ_ONLY"));
    assert.doesNotMatch(body(first), /Initial 🔎/);
    for (const value of ["select=task", "KEEP_UNSCOPED", "KEEP_ALWAYS", "SHOW_ME", "KEEP_EXPANDED", "Work A", "End A", b])
      assert.ok(body(first).includes(value));
    for (const [i, item] of plan.items.entries()) {
      const original = full().delivery!.items[i]!;
      if (!item.range || item.role === "section") continue;
      const delivered = body(first).slice(...item.range);
      if (item.reasons.includes("unchanged_background")) {
        assert.equal(item.ref, a);
        assert.equal(item.form, "pointer");
        assert.equal(item.bodyRange, undefined);
        assert.ok(delivered.includes(a));
      } else assert.equal(delivered, full().renderedPrompt.slice(...original.range!));
    }
    const before = capture();
    const anchor = await call("loopforge_status", { loopId, view: "handle" });
    const work = JSON.parse(body(anchor));
    assert.deepEqual(work.submissionHandle, handle());
    assert.equal(work.workDeliveryRef, plan.continuation!.fullDeliveryRef);
    assert.notEqual(work.workDeliveryRef, plan.deliveryRef);
    const exact = { select: "read" as const, refs: [a], partId: "common", deliveryRef: plan.deliveryRef };
    const read = manager.getSourceView(loopId, "inputs", exact);
    assert.equal((read.items as { text: string }[])[0]!.text, note);
    const why = manager.getSourceView(loopId, "delivery", { deliveryRef: plan.deliveryRef, sourceRef: a });
    const items = why.items as (DeliveryPlan & { item: DeliveryItem })[];
    assert.ok(items.some(i => i.item.reasons.includes("unchanged_background")));
    assert.equal(items[0]!.continuation!.baseDeliveryRef, ref);
    for (let i = 0; i < 2; i++) assert.match(JSON.stringify(manager.getSourceView(loopId, "current", { select: "details" })), /READ_ONLY/);
    assert.deepEqual(capture(), before);
    const second = await next(receipt(first));
    assertDelta(second, plan.deliveryRef);
    assert.equal(manager.getSourceView(loopId, "inputs", exact).error, "cursor_expired");
    assertFull(await next(receipt(first)));
  });

  it("requires both delivered blocks, falls back on a compact or a missing receipt and resumes only from a new confirmation", async () => {
    await add(named());
    await activate();
    const first = await next();
    assertFull(first);
    assert.ok(first.agentText);
    assert.doesNotMatch(first.agentText, /submissionHandle|sessionId|transaction_id|deliveryRef|stateHash|guidanceId/);
    assert.equal(JSON.parse(first.agentText).submission_receipt.record, "committed");
    const privateOnly = await next(hash(JSON.stringify(first.content.map(c => c.text))));
    assertFull(privateOnly);
    const bad = await next(hash(body(privateOnly)));
    assertFull(bad);
    const wrong = await next(hash(JSON.stringify([body(bad), meta(bad).deliveryRef])));
    assertFull(wrong);
    const compact = await next();
    assertFull(compact);
    const resumed = await next(receipt(compact));
    assertDelta(resumed, meta(compact).deliveryRef);
    const fresh = await next(receipt(resumed), { ...evaluation, next_context: "fresh_invocation" });
    assertFull(fresh);
    assert.equal(meta(fresh).level, "l2");
    await activate("successor");
    assertFull(await next(receipt(resumed)));
  });

  it("keeps the rejection, attempt, constraints and original Dream on L0 and excludes a rejected patch", async () => {
    await add(named());
    await manager.dream(handle(), { upsert: [{ id: "x", text: "HELD_NOTE" }], display: [{ id: "x", expanded: true }] });
    const digest = await activate();
    installFailingRequiredCommand();
    const ref = full().delivery!.deliveryRef;
    const reject = { decision: "complete", memory_patch: { upsert: [{ id: "bad", text: "REJECTED_TEXT" }] } };
    const retry = await next(digest, reject);
    assertDelta(retry, ref);
    assert.equal(held().round, 1);
    assert.equal(held().attempt, 2);
    assert.equal(meta(retry).level, "l0");
    assert.match(body(retry), /Rejected attempt/);
    assert.match(body(retry), /HELD_NOTE/);
    assert.doesNotMatch(body(retry), /READ_ONLY|REJECTED_TEXT/);
    assertFull(await next(undefined, reject));
    assert.equal(held().attempt, 3);
  });

  it("suggests the correct nesting for misplaced round fields without submitting or changing held work", async () => {
    await activate();
    const before = capture(), anchor = handle();
    for (const [args, correction] of [
      [{ decision: "complete" }, /decision inside evaluation/],
      [{ evaluation: { decision: "complete" }, currentUserInstruction: "PRIVATE" }, /currentUserInstruction alone/],
      [{ evaluation: { decision: "blocked", blocker: "PRIVATE" }, currentUserInstruction: "PRIVATE" }, /currentUserInstruction alone/],
      [{ evaluation: { decision: "continue" }, next_context: "fresh_invocation" }, /next_context inside evaluation/],
      [{ evaluation, memory_patch: { upsert: [{ text: "PRIVATE" }] } }, /memory_patch inside evaluation/],
      [{ evaluation, output_summary: "PRIVATE", blocker: "PRIVATE" }, /output_summary, blocker inside evaluation/],
      [{ recovery: {}, memory_patch: {} }, /memory_patch inside recovery/],
      [{ evaluation, show_next: ["private"] }, /evaluation\.memory_patch\.show_next/],
    ] as const) {
      await assert.rejects(call("loopforge_next", { submissionHandle: anchor, ...args }), (err: Error) => {
        assert.match(err.message, correction);
        assert.doesNotMatch(err.message, /PRIVATE/);
        return true;
      });
      assert.deepEqual(capture(), before);
      assert.deepEqual(handle(), anchor);
    }
  });

  it("never commits nested write paths as discarded reports", async () => {
    await activate();
    const anchor = handle(), before = capture();
    for (const [key, correction] of [
      ["recovery", /top-level recovery/], ["target_checkpoint_id", /top-level recovery/],
      ["currentUserInstruction", /currentUserInstruction alone/], ["evaluation", /one evaluation/],
    ] as const) {
      const reply = await next(undefined, { decision: "complete", [key]: "PRIVATE_INPUT" });
      assert.equal(reply.isError, true, key);
      const { error } = JSON.parse(reply.agentText!);
      assert.equal(error.code, "evaluation_invalid");
      assert.equal(error.retryable, true);
      assert.match(error.details.diagnostics[0].detail, correction);
      assert.doesNotMatch(reply.agentText!, /PRIVATE_INPUT/);
      assert.deepEqual(capture(), before);
      assert.deepEqual(handle(), anchor);
    }
    await next(undefined, evaluation);
    assert.equal(held().round, 2);
  });

  it("rejects misplaced memory operations as a whole and accepts a correction on the same held round", async () => {
    await activate();
    const anchor = handle(), before = capture();
    const note = { id: "method", text: "PRIVATE_METHOD" };
    const patch = { upsert: [note] };
    await assert.rejects(call("loopforge_dream", { submissionHandle: anchor, ...patch }), /memory_patch\.upsert/);
    await assert.rejects(call("loopforge_dream", { submissionHandle: anchor, show_next: [note.id] }), /only loopforge_next/i);
    for (const key of ["upsert", "remove", "display", "revisit", "opening", "show_next"]) {
      const reply = await next(undefined, { ...evaluation, next_context: "fresh_invocation",
        memory_patch: patch, [key]: ["PRIVATE_INPUT"] });
      assert.equal(reply.isError, true, key);
      const { error } = JSON.parse(reply.agentText!);
      assert.equal(error.code, "evaluation_invalid");
      assert.equal(error.retryable, true);
      assert.ok(error.details.diagnostics[0].detail.includes("evaluation.memory_patch." + key));
      assert.doesNotMatch(reply.agentText!, /PRIVATE|submissionHandle/);
      assert.deepEqual(capture(), before);
      assert.deepEqual(handle(), anchor);
    }
    const corrected = await next(undefined, { ...evaluation, memory_patch: { ...patch, show_next: [note.id] } });
    assert.match(body(corrected), /PRIVATE_METHOD/);
    assert.equal(held().round, 2);
  });

  it("shows a shelved note on a fresh round using the Forge skill example alone", async () => {
    await activate();
    await call("loopforge_dream", { submissionHandle: handle(), memory_patch: {
      upsert: [{ id: "plan", text: "CHECK_SEED" }],
    } });
    const skill = readFileSync("skills/forge/SKILL.md", "utf8");
    const sample = skill.match(/`(\{"evaluation":[^`]*"show_next"[^`]*\})`/);
    assert.ok(sample);
    const opened = await call("loopforge_next", { submissionHandle: handle(), ...JSON.parse(sample[1]!) });
    assertFull(opened);
    assert.equal(full().contextMode, "fresh_invocation");
    assert.match(body(opened), /CHECK_SEED/);
    assert.deepEqual(full().delivery!.items.find(row => row.ref === "plan")?.reasons, ["show_next"]);
  });

  it("reads opening help without side effects and accepts its complete hosted example", async () => {
    await activate();
    await call("loopforge_dream", { submissionHandle: handle(), memory_patch: {
      upsert: [{ id: "plan", text: "CHECK_SEED" }],
    } });
    const before = capture(), anchor = handle();
    const { guide } = JSON.parse(body(await call("loopforge_status", { loopId, topic: "opening" })));
    assert.equal(guide.tool, "loopforge_next");
    assert.match(guide.usage, /show_next.*fresh_invocation/);
    assert.doesNotMatch(JSON.stringify(guide), /loopId|submissionHandle|CHECK_SEED/);
    assert.deepEqual(capture(), before);
    assert.deepEqual(handle(), anchor);
    const opened = await call(guide.tool, { submissionHandle: anchor, ...guide.example });
    assertFull(opened);
    assert.match(body(opened), /CHECK_SEED/);
    assert.equal(held().round, 2);
  });

  it("executes the inline status examples in both introductions, the package guide and Forge", async () => {
    await activate();
    await call("loopforge_dream", { submissionHandle: handle(), memory_patch: {
      upsert: [{ id: "plan", text: "Plan" }, { id: "import", text: "Import" }],
    } });
    const before = capture(), anchor = handle();
    for (const file of ["../README.md", "../README.zh-CN.md", "README.md", "skills/forge/SKILL.md"]) {
      const examples = readFileSync(file, "utf8").matchAll(/\x60(\{"(?:view|select|topic|section|memoryIds|search)"[^\x60\n]*\})\x60/g);
      let checked = 0;
      for (const [, example] of examples) {
        const args = JSON.parse(example!);
        assert.ok(!("loopId" in args), file);
        const response = await call("loopforge_status", { ...args, loopId });
        const result = JSON.parse(body(response));
        assert.equal(result.ok, true, file + " " + example);
        if (args.select) assert.equal(result.select, args.select);
        if (args.topic) assert.equal(result.topic, args.topic);
        checked++;
      }
      assert.ok(checked, file + " needs a working status example");
    }
    assert.deepEqual(capture(), before);
    assert.deepEqual(handle(), anchor);
  });

  it("keeps hosted reads actionable without private page metadata or duplicate text", async () => {
    await activate();
    const read = async (args = {}) => {
      const result = await call("loopforge_status", { loopId, ...args });
      assert.equal(result.agentText, undefined);
      return JSON.parse(body(result));
    };
    const sessionRead = await call("loopforge_status", { loopId, view: "session" });
    assert.ok(JSON.parse(body(sessionRead)).metrics);
    const visible = JSON.parse(sessionRead.agentText!);
    assert.ok("last_submission" in visible && "checkpoints" in visible);
    assert.ok(!("metrics" in visible) && !("submissionHandle" in visible));
    const counts = await read({ view: "loop" });
    assert.equal(counts.committed_rounds, 0);
    assert.equal(counts.policy_metrics.committedRounds, 0);
    assert.ok(!("loopId" in counts) && !("loopId" in counts.policy_metrics));
    const memory = { view: "memory" };
    assert.deepEqual(await read(memory), { ok: true, ...memory, items: [], coverage: "complete" });
    const before = capture();
    assert.match((await read({ view: "current", search: "x" })).error.message, /view=memory/);
    assert.deepEqual(await read({ section: "revisit" }), await read({ ...memory, section: "revisit" }));
    assert.deepEqual(await read({ topic: "memory" }), await read({ view: "help", topic: "memory" }));
    assert.match((await read({ section: "changes" })).error.message, /sourceRef/);
    assert.match((await read({ sourceRef: "x" })).error.message, /section=links.*section=changes/);
    assert.equal((await read({ topic: "memory", search: "x" })).ok, false);
    assert.equal((await read({ view: "current", section: "revisit" })).ok, false);
    await assert.rejects(read({ section: "delivery" }), /standalone/);
    await assert.rejects(read({ select: "restore" }), /details/);
    assert.deepEqual(await read({ select: "active" }), await read({ view: "inputs", select: "active" }));
    const wrong = await read({ view: "current", select: "active", cursor: "stale" });
    assert.match(wrong.error.message, /view=inputs.*select=active.*Drop cursor/);
    assert.equal((await read({ select: "task", search: "x" })).ok, false);
    assert.deepEqual(capture(), before);
    const current = await read();
    assert.doesNotMatch(JSON.stringify(current), /heldId|deliveryRef|loopId|branchId|snapshotRef/);
    assert.deepEqual(await read(current.items[0].work.read.details), await read({ select: "details" }));
    assert.deepEqual(capture(), before);
    const focus = await read({ view: "current", select: "focus" });
    const { snapshotRef } = focus;
    assert.ok(snapshotRef);
    assert.equal(focus.items[0].work.read.initial.loopId, undefined);
    const initial = await read({ ...focus.items[0].work.read.initial, snapshotRef });
    assert.equal(initial.snapshotRef, snapshotRef);
    assert.match(JSON.stringify(initial), /Initial 🔎/);
    const text = '{"loopId":"verbatim","heldId":"inner","rules":"source"}';
    await call("loopforge_dream", { submissionHandle: handle(), memory_patch: {
      upsert: [{ id: "a", text }, { id: "b", text: "Another" }],
    } });
    const first = await read({ ...memory, pageSize: 1 });
    assert.equal(first.coverage, "partial");
    assert.ok(first.nextCursor);
    assert.equal(first.items.length, 1);
    assert.deepEqual(await read({ memoryIds: ["b", "a"] }), await read({ ...memory, memoryIds: ["b", "a"] }));
    assert.deepEqual(await read({ search: "verbatim" }), await read({ ...memory, search: "verbatim" }));
    assert.equal((await read({ ...memory, pageSize: 1, cursor: first.nextCursor })).coverage, "complete");
    assert.ok(JSON.stringify(await read({ ...memory, memoryIds: ["a"] })).includes(JSON.stringify(text)));
    assert.equal((await read({ ...memory, cursor: first.nextCursor })).error.code, "cursor_expired");
    assert.equal((await read({ view: "current", snapshotRef })).ok, false);
  });

  it("never crosses a held version after a Dream, a new message or a stale call", async () => {
    const a = await add(named());
    const digest = await activate();
    const stale = handle();
    const invalid = await call("loopforge_next", { submissionHandle: stale, evaluation: {} });
    assert.equal(invalid.isError, true);
    assert.doesNotMatch(invalid.agentText!, /submissionHandle|stateHash|sessionId|guidanceId/);
    assert.match(invalid.agentText!, /decision/);
    assert.deepEqual(stale, handle());
    const dream = await call("loopforge_dream", { submissionHandle: stale, delivery: "effect",
      memory_patch: { upsert: [{ id: "x", text: "ISSUE" }] } });
    assert.equal(dream.isError, undefined);
    assert.equal(JSON.parse(dream.agentText!).dream.applied, true);
    assert.doesNotMatch(dream.agentText!, /submissionHandle|stateHash|sessionId|guidanceId/);
    assert.ok(dream.agentText!.length < body(dream).length);
    const before = capture();
    const refused = await call("loopforge_next", { submissionHandle: stale, evaluation }, digest);
    assertStale(refused);
    assert.match(refused.agentText!, /view=current/);
    assert.doesNotMatch(refused.agentText!, /view=handle|submissionHandle/);
    assert.deepEqual(capture(), before);
    const changed = await next(digest);
    assertFull(changed);
    await add({ ...template("edit", "REPLACED"), requestId: "A", relation: {
      kind: "replace", target: named().sourceKey, range: { partIds: ["common"] } } });
    const revised = await next(receipt(changed));
    assertFull(revised);
    assert.ok(body(revised).includes("REPLACED") && !body(revised).includes("READ_ONLY"));
    assert.ok(JSON.stringify(manager.getSourceView(loopId, "inputs", {
      select: "read", refs: [a], partId: "common" })).includes("retired"));
  });

  it("does not silently turn an invalid or late initialization into an append", async () => {
    await activate();
    const original = capture(), before = handle();
    for (const mode of ["initialize", "other", undefined]) {
      await assert.rejects(peer.dispatch({ method: "loopforge/host", params: {
        action: "input", mode, channel, loopId, generation: owner.generation,
        submissionHandle: before, input: template("new", "NOT_RECEIVED"),
      } }), /Inactive host input channel|Invalid input admission mode/);
    }
    assert.deepEqual(handle(), before);
    assert.deepEqual(capture(), original);
  });

  it("serializes a queued input ahead of a concurrent submission without replaying the updated prompt", async () => {
    await add(named());
    const digest = await activate();
    const oldHandle = handle();
    const [stored, stale] = await Promise.all([
      peer.dispatch({ method: "loopforge/host", params: { action: "input", mode: "append", channel, loopId,
        generation: owner.generation, submissionHandle: oldHandle, input: template("new", "NEW_LIMIT") } }),
      call("loopforge_next", { submissionHandle: oldHandle, evaluation }, digest),
    ]);
    assert.match(JSON.stringify(stored), /NEW_LIMIT/);
    assertStale(stale);
    assert.doesNotMatch(body(stale), /NEW_LIMIT|READ_ONLY/);
    assert.match(full().renderedPrompt, /NEW_LIMIT/);
    assert.equal(held().round, 1);
    assert.equal(held().sources.inputs.filter(i => i.requestId === "new").length, 1);
    assertFull(await next(digest));
  });

  it("discards a projected delivery and its receipt on a real workspace checkpoint redo", async () => {
    manager.close();
    const cwd = process.cwd();
    const workspace = mkdtempSync(join(tmpdir(), "lf-u5-redo-"));
    try {
      process.chdir(workspace);
      const git = (...args: string[]) => execFileSync("git", args, { stdio: "pipe" });
      git("init", "-q");
      writeFileSync(".gitignore", ".loopforge/\n");
      git("add", ".gitignore");
      git("-c", "user.name=lf", "-c", "user.email=lf@example.invalid", "commit", "-qm", "baseline");
      resetPolicy();
      await start();
      const ref = await add(named());
      const reduced = await next(await activate());
      const plan = assertDelta(reduced, owner.deliveryRef);
      const branch = held().branchId;
      const checkpoint = held().beforeCheckpoint!;
      assert.ok(checkpoint, JSON.stringify(held().beforeCheckpointError));
      const redo = await call("loopforge_next", { submissionHandle: handle(), recovery: {
        target_checkpoint_id: checkpoint.checkpointId, reason: "recheck this attempt", memory_patch: {},
      } }, receipt(reduced));
      assert.ok(!redo.isError, body(redo));
      assertFull(redo);
      assert.notEqual(held().branchId, branch);
      assert.ok(body(redo).includes("READ_ONLY"));
      assert.equal(manager.getSourceView(loopId, "inputs", {
        select: "read", refs: [ref], partId: "common", deliveryRef: plan.deliveryRef,
      }).error, "cursor_expired");
      assertFull(await next(receipt(reduced)));
    } finally {
      manager.close();
      process.chdir(cwd);
      rmSync(workspace, { recursive: true, force: true, maxRetries: 10 });
    }
  });

  it("compiles a private compact notice from the exact live work without consuming or revealing it", async () => {
    await add(named());
    await activate();
    const compact = async (args = {}) => peer.dispatch({ method: "loopforge/host", params: {
      channel, loopId, action: "compact", generation: owner.generation, instance: owner.instance,
      submissionHandle: handle(), ...args,
    } }) as unknown as Promise<{ notice: string }>;
    const initial = handle();
    const before = await compact();
    assert.deepEqual(Object.keys(before), ["notice"]);
    assert.match(before.notice, /round 1 continues/);
    assert.doesNotMatch(before.notice, /attempt 1|view=handle|submissionHandle|loopId/);
    assert.match(before.notice, /1 hard constraint/);
    assert.doesNotMatch(before.notice, /READ_ONLY|Do not deploy|Initial 🔎/);
    await manager.dream(initial, { upsert: [{ id: "secret", text: "Private finding" }],
      revisit: [{ op: "mark", id: "secret" }] });
    const saved = capture();
    for (const bad of [{ submissionHandle: initial }, { generation: 0 }, { instance: {} }, { channel: "wrong" }])
      await assert.rejects(compact(bad), /compact recovery|Host control unavailable/);
    const revised = await compact();
    assert.match(revised.notice, /select=draft[\s\S]*section=revisit/);
    assert.doesNotMatch(revised.notice, /secret|Private finding|READ_ONLY|transactionId/);
    assert.deepEqual(await compact(), revised);
    assert.deepEqual(capture(), saved);
    const persisted = store.sessions.get(loopId)!.entry.loop_lineage as Record<string, unknown>;
    const snapshot = persisted.round_snapshot;
    try {
      persisted.round_snapshot = null;
      await assert.rejects(compact(), /compact recovery/);
    } finally { persisted.round_snapshot = snapshot; }
  });

  it("an unknown handle has a recovery route and cannot write to a hosted round", async () => {
    await activate();
    const before = capture();
    const submissionHandle = { ...handle(), sessionId: "not-a-session" };
    await assert.rejects(call("loopforge_dream", { submissionHandle, memory_patch: {} }),
      /Work version unavailable.*loopforge_status.*view=current/);
    assert.deepEqual(capture(), before);
  });

  it("cannot apply a submission's old receipt across a concurrently accepted Dream", async () => {
    await add(named());
    const digest = await activate();
    const submissionHandle = handle();
    const [dream, stale] = await Promise.all([
      call("loopforge_dream", { submissionHandle, delivery: "effect",
        memory_patch: { upsert: [{ id: "x", text: "PENDING_CHECK" }], display: [{ id: "x", expanded: true }] } }),
      call("loopforge_next", { submissionHandle, evaluation }, digest),
    ]);
    assert.equal(dream.isError, undefined);
    assertStale(stale);
    assert.equal(held().round, 1);
    assert.doesNotMatch(body(stale), /PENDING_CHECK|READ_ONLY/);
    assert.match(full().renderedPrompt, /PENDING_CHECK/);
    assertFull(await next(digest));
  });

  it("ignores transport claims in tool arguments and rejects the previous generation on takeover", async () => {
    await add(named());
    const first = await activate();
    const former = owner;
    await manager.dream(handle(), { upsert: [{ id: "late", text: "Revised before loss" }] });
    await activate("lost");
    assert.notEqual(owner.promptHash, first);
    const before = capture();
    await assert.rejects(peer.dispatch({ method: "tools/call", params: { channel, generation: former.generation,
      instanceId: former.instance!.instanceId, name: "loopforge_next", retainedPrompt: first,
      arguments: { submissionHandle: handle(), evaluation } } }), /Inactive host generation/);
    assert.deepEqual(capture(), before);
    assertFull(await next(first));
    const stable = capture();
    await assert.rejects(call("loopforge_next", { submissionHandle: handle(), evaluation, retainedPrompt: first }),
      /retainedPrompt is not allowed/);
    assert.equal(live(), undefined);
    assert.deepEqual(capture(), stable);
  });

  it("recovers the complete source and expires the live presentation after a cold start", async () => {
    const a = await add(named());
    const delta = await next(await activate());
    const ref = assertDelta(delta, owner.deliveryRef).deliveryRef;
    manager.close();
    const cold = new McpServer(store) as unknown as Peer;
    manager = cold.mgr;
    const resumed = await manager.resume(loopId, { invocationLost: true });
    assert.ok(resumed?.prompt?.includes("READ_ONLY"));
    assert.equal(resumed?.level, "l2");
    assert.equal(manager.getSourceView(loopId, "inputs", {
      select: "read", refs: [a], partId: "common", deliveryRef: ref,
    }).error, "cursor_expired");
    assert.match(JSON.stringify(manager.getSourceView(loopId, "delivery", { deliveryRef: ref })), /not_reconstructable/);
  });

  it("keeps shared anchors, independent occurrences and author-selected memory intact after a preceding edit", async () => {
    await add(named());
    const old = await add(template("old"));
    await activate();
    await next();
    const primary = await add({ ...template("primary"), focusRequestIds: ["A", "primary"] });
    const first = await next();
    assertFull(first);
    const delta = await next(receipt(first), { ...evaluation, memory_patch: {
      upsert: [{ id: "pending", text: "MARKER" }], show_next: ["pending"] } });
    const plan = assertDelta(delta, meta(first).deliveryRef);
    const link = plan.items.find(i => i.ref === old && i.sharedWith)!;
    assert.equal(link.sharedWith?.localRef, primary);
    assert.deepEqual(link.bodyRange, plan.items.find(i => i.ref === primary && i.partId)?.bodyRange);
    assert.equal(JSON.parse(body(delta).slice(...link.bodyRange!)), tail);
    assert.ok(body(delta).slice(...plan.items.find(i => i.ref === "pending")!.range!).includes("MARKER"));
  });

  it("retains full mandatory bodies and an explicit independent opening", async () => {
    const old = named("history", note, false);
    const a = await add(old);
    const digest = await activate();
    const continued = await next(digest);
    const plan = assertDelta(continued, owner.deliveryRef);
    assert.ok(plan.items.some(i => i.ref === a && i.reasons.includes("unchanged_route")));
    const opening = await next(receipt(continued), { ...evaluation, next_context: "fresh_invocation",
      memory_patch: { opening: { scope: "successor", items: [{ kind: "input", ref: a, partId: "common" }] } } });
    assertFull(opening);
    assert.ok(body(opening).includes("READ_ONLY"));
  });
});
