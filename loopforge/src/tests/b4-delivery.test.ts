import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { MemoryLoopStore, testCommandProvider, failingRequiredCommand } from "./_helpers.js";
import { SessionManager } from "../mcp/session.js";
import { McpServer } from "../mcp/server.js";
import { TOOL_HANDLERS } from "../mcp/tools.js";
import { DEFAULT_POLICY, getPolicy, resetPolicy, setPolicyForTest } from "../policy.js";
import type { DeliveryItem, LoopMemoryPatch, OpeningSelection, TrustedInput } from "../protocol.js";
import { rollbackEvidencePosture } from "../evidence-posture.js";
import { boundaryChanges, verifiedDelivery } from "../context-delivery.js";
import { parseRoundTransactionSnapshot } from "../round-transaction.js";

const loopId = "delivery";
const task = "Repair the importer.";
const secret = "SHELVED_🧪_BODY";
const entry = { id: "uncertain", title: "SECRET_TITLE", text: secret };
const choice = (scope: OpeningSelection["scope"]): OpeningSelection =>
  ({ scope, items: [{ kind: "memory", memoryId: entry.id }] });
let store: MemoryLoopStore;
let manager: SessionManager;
let sid: string;
const handle = () => manager.getSubmissionHandle(sid)!;
const held = () => manager.get(sid)!.roundSnapshot!;
const artifact = () => held().promptArtifact!;
const status = (view: string, q = {}) => TOOL_HANDLERS.loopforge_status(manager, { loopId, view, ...q });
const inspect = async (q = {}) => (await status("explain", { section: "delivery", ...q })).items as
  { item: DeliveryItem; stage: string; deliveryRef: string }[];
const next = async (memory_patch: LoopMemoryPatch = {}, fresh = false) => {
  const result = await manager.advance(handle(), { decision: "continue", memory_patch,
    next_context: fresh ? "fresh_invocation" : "same_invocation" });
  assert.ok(result.submissionHandle, JSON.stringify(result.submissionError));
  return result;
};
const input = (revision: string, requestId = "A"): TrustedInput => ({
  sourceKey: { source: "operator", messageId: "order", revision },
  requestId, original: "INPUT_" + revision, relation: { kind: "new" },
});
const receive = async (value: TrustedInput) => {
  const result = await manager.receiveInput(handle(), value);
  assert.equal(result.incoming?.status, "stored");
  return result.incoming!.localRef!;
};
const dream = async (patch: LoopMemoryPatch) => {
  const result = await manager.dream(handle(), patch, "full");
  assert.equal(result.dream?.applied, true, JSON.stringify(result.submissionError));
  return result;
};
const lost = () => manager.resume(loopId, { invocationLost: true });

beforeEach(async () => {
  resetPolicy();
  setPolicyForTest({ ...DEFAULT_POLICY, state_file: { ...DEFAULT_POLICY.state_file, enabled: false },
    evidence: { ...DEFAULT_POLICY.evidence, providers: [], commands: [] } });
  store = new MemoryLoopStore();
  manager = new SessionManager(store);
  sid = (await manager.create({ task, loopId, constraints: ["Never publish."] })).sessionId;
});
afterEach(() => { manager.close(); resetPolicy(); });

describe("B4 / one visible snapshot, multiple delivery events", () => {
  it("keeps the title and body out of generic views while point reads remain available", async () => {
    await dream({ upsert: [entry] });
    await next();
    for (const view of ["current", "explain", "history", "session", "audit", "loop"]) {
      const result = await status(view);
      assert.equal(result.error, undefined, view);
      assert.doesNotMatch(JSON.stringify(result), /SHELVED|SECRET_TITLE/, view);
    }
    assert.doesNotMatch(JSON.stringify(await TOOL_HANDLERS.loopforge_replay(manager, { loopId })), /SHELVED|SECRET_TITLE/);
    assert.match(JSON.stringify(await status("memory", { memoryIds: [entry.id] })), /SHELVED/);
    assert.equal((await status("unrecognized")).error, "invalid_argument");
  });

  it("keeps arrivals independent from the previous workspace observation, including unknown", async () => {
    const prior = rollbackEvidencePosture(1);
    prior.kind = "evaluation";
    const sources = held().sources;
    await receive(input("changed"));
    for (const [inputs, count] of [[sources, 0], [held().sources, 1]] as const) {
      for (const changedPathCount of [0, 1]) {
        const facts = boundaryChanges(inputs, { ...prior,
          workspace: { status: "observed", changedPathCount, headMoved: false } });
        assert.equal(facts.operator, count);
        assert.equal(facts.workspace.files, changedPathCount ? "changed" : "unchanged");
      }
      assert.equal(boundaryChanges(inputs, prior).workspace.files, "unknown");
    }
    const continued = await next();
    assert.doesNotMatch(continued.prompt!, /workspace in R1|INPUT_changed/);
    assert.match(continued.prompt!, /earlier active request/);
    assert.match(JSON.stringify(await status("inputs", { select: "active" })), /INPUT_changed/);
  });

  it("tracks replacements by source and range without redelivering superseded bodies", async () => {
    const old = input("old");
    const prior = await receive(old);
    const revised = await receive({ ...input("revision"), relation: {
      kind: "replace", target: old.sourceKey, range: { whole: true } } });
    assert.doesNotMatch(artifact().renderedPrompt, /INPUT_old/);
    assert.doesNotMatch(JSON.stringify(await status("current")), /INPUT_old/);
    assert.equal(artifact().renderedPrompt.split("INPUT_revision").length, 2);
    const row = (await inspect({ sourceRef: revised })).find(r => r.item.form === "body")!;
    assert.match(artifact().renderedPrompt.slice(...row.item.range!), /INPUT_revision/);
    assert.ok((await inspect({ sourceRef: prior }))[0].item.reasons.includes("retired"));
    assert.match(JSON.stringify(await status("inputs", { select: "read", refs: [prior] })), /INPUT_old/);
  });

  it("holds an ordered selection across reads, restart and redelivery, consuming only a trusted acknowledgement", async () => {
    const staged = await dream({ upsert: [entry], opening: choice("held") });
    assert.doesNotMatch(staged.prompt!, /SHELVED|SECRET_TITLE/);
    const anchor = handle(), before = structuredClone(store.listEntries(loopId));
    const current = await status("current", { select: "restore" });
    assert.match(JSON.stringify(current), /Never publish/);
    assert.doesNotMatch(JSON.stringify(current), /SHELVED|SECRET_TITLE|submissionHandle/);
    const [reason] = await inspect({ memoryIds: [entry.id] });
    assert.ok(reason.item.reasons.includes("opening_pending"));
    assert.deepEqual(store.listEntries(loopId), before);
    assert.deepEqual(handle(), anchor);
    const opening = await lost();
    assert.ok(opening?.prompt?.includes(secret));
    const ref = opening!.deliveryRef!;
    assert.equal(verifiedDelivery(artifact())?.deliveryRef, ref);
    assert.deepEqual((await manager.resume(loopId))?.submissionHandle, handle());
    const beforeWrong = structuredClone(store.listEntries(loopId));
    const bad = await manager.confirmOpening(handle(), "wrong", "host-b");
    assert.equal(bad.submissionError?.code, "invalid_argument");
    assert.deepEqual(store.listEntries(loopId), beforeWrong);
    const old = handle();
    const accepted = await manager.confirmOpening(old, ref, "host-b");
    assert.ok(accepted.submissionHandle);
    assert.notDeepEqual(handle(), old);
    assert.ok(!accepted.prompt?.includes(secret));
    const confirmation = (await inspect({ deliveryRef: ref, memoryIds: [entry.id] }))[0];
    assert.equal(confirmation.stage, "confirmed");
    assert.ok(confirmation.item.reasons.includes("opening"));
    assert.doesNotMatch(JSON.stringify(await status("current")), /SHELVED|SECRET_TITLE/);
    const broken = structuredClone(held());
    broken.sources.openingAcks![0].plan.items[0].reasons = ["tampered"];
    assert.equal(parseRoundTransactionSnapshot(broken), null);
    assert.ok((await manager.confirmOpening(old, ref, "host-b")).submissionError);
    assert.equal(held().sources.openingAcks?.length, 1);
    manager.close();
    manager = new SessionManager(store);
    const again = await lost();
    assert.ok(again?.prompt && !again.prompt.includes(secret));
    assert.equal(again.round, 1);
    assert.match(JSON.stringify(await status("memory", { memoryIds: [entry.id] })), /SHELVED/);
    assert.deepEqual((await status("history")).items, []);
  });

  for (const fresh of [true, false]) it("merges show_next with a successor opening, fresh=" + fresh, async () => {
    const first = await next({ upsert: [entry], show_next: [entry.id], opening: choice("successor") }, fresh);
    assert.equal(first.prompt!.split(secret).length, 2);
    assert.deepEqual((await inspect({ memoryIds: [entry.id] }))[0].item.reasons,
      fresh ? ["show_next", "opening"] : ["show_next"]);
    if (!fresh) await lost();
    const [why] = await inspect({ memoryIds: [entry.id] });
    assert.deepEqual(why.item.reasons, ["show_next", "opening"]);
    assert.ok(artifact().renderedPrompt.slice(...why.item.range!).includes(secret));
    const ref = artifact().delivery!.deliveryRef;
    const after = await next({}, true);
    assert.ok(!after.prompt!.includes(secret));
    const [historical] = await inspect({ deliveryRef: ref, memoryIds: [entry.id] });
    assert.deepEqual(historical.item, why.item);
    assert.ok((await inspect({ memoryIds: [entry.id] }))[0].item.reasons.includes("show_next_expired"));
    assert.doesNotMatch(JSON.stringify(await inspect()), /SHELVED|SECRET_TITLE/);
  });

  it("does not invent a trusted request, observation, scope, or partial selection", async () => {
    const before = structuredClone(store.listEntries(loopId));
    const anchor = handle();
    for (const opening of [choice("request"), choice("successor"), { scope: "held", items: [] },
      { scope: "held", items: [...choice("held").items, ...choice("held").items] },
      { scope: "held", items: [{ kind: "observation", ref: held().sources.heldId + "/after/0" }] },
      { scope: "held", items: [{ kind: "change", ref: "foreign" }] }]) {
      const refused = await manager.dream(anchor, { upsert: [entry], opening });
      assert.equal(refused.submissionError?.code, "dream_invalid");
    }
    for (const evaluation of [
      { decision: "continue", next_context: "same_invocation", memory_patch: { opening: choice("held") } },
      { decision: "complete", memory_patch: { opening: null } },
    ]) assert.equal((await manager.advance(anchor, evaluation)).submissionError?.code, "evaluation_invalid");
    assert.deepEqual(handle(), anchor);
    assert.deepEqual(store.listEntries(loopId), before);
  });

  it("keeps request scope through three same-context rounds, ending it on confirmation", async () => {
    await receive(input("1"));
    await dream({ upsert: [entry], opening: choice("request") });
    for (let i = 0; i < 3; i++) assert.ok(!(await next()).prompt!.includes(secret));
    const open = await next({}, true);
    assert.ok(open.prompt!.includes(secret));
    await manager.confirmOpening(handle(), open.deliveryRef!, "invocation-b");
    assert.ok(!(await next({}, true)).prompt!.includes(secret));
    assert.equal((await inspect({ deliveryRef: open.deliveryRef }))[0].stage, "confirmed");
  });

  for (const target of ["withdraw", "unresolved"]) {
    it("ends request scope on " + target + " even when a later input reuses its ID", async () => {
      const original = input("initial");
      await receive(original);
      await dream({ upsert: [entry], opening: choice("request") });
      await receive({ ...input("new"), relation: { kind: "withdraw", range: { whole: true },
        target: target === "withdraw" ? original.sourceKey : input("missing").sourceKey } });
      const refused = await manager.dream(handle(), { opening: choice("request") });
      assert.equal(refused.submissionError?.code, "dream_invalid");
      await receive(input("again"));
      assert.ok(!(await next({}, true)).prompt!.includes(secret));
    });
  }

  for (const scenario of ["switch", "shelve", "relink", "rewrite", "recreate", "cancel"]) {
    it("invalidates an old opening after " + scenario, async () => {
      const ref = await receive(input("1"));
      await dream({ upsert: [entry], opening: choice("request") });
      if (scenario === "switch") { await receive(input("2", "B")); await receive(input("3")); }
      if (scenario === "shelve") await dream({ shelve: [entry.id] });
      if (scenario === "relink") await dream({ upsert: [{ ...entry, sources: [ref] }] });
      if (scenario === "rewrite") await dream({ upsert: [{ ...entry, text: "revised" }] });
      if (scenario === "recreate") { await dream({ remove: [entry.id] }); await dream({ upsert: [entry] }); }
      if (scenario === "cancel") await dream({ opening: null });
      const result = await next({}, true);
      assert.doesNotMatch(result.prompt!, /SHELVED|revised|SECRET_TITLE/);
      assert.equal(artifact().delivery!.openingSource, undefined);
    });
  }

  it("keeps a matched watch visible when its selected body exceeds the budget", async () => {
    const ref = await receive(input("1"));
    await dream({ upsert: [{ ...entry, text: secret.repeat(800) }], expand: [entry.id],
      watch: [{ op: "bind", id: "pending", memoryId: entry.id, on: "object", ref }] });
    await receive(input("2"));
    const [why] = await inspect({ memoryIds: [entry.id] });
    assert.deepEqual(why.item.reasons, ["expanded", "object_match"]);
    assert.equal(why.item.form, "notice");
    assert.equal(why.item.gap, "display_budget");
    assert.ok(why.item.range);
    const [start, end] = why.item.range;
    const prompt = artifact().renderedPrompt;
    assert.equal(prompt.slice(start, end), "Watch [" + entry.id + "]");
    assert.match(prompt, /1 omitted/);
    assert.ok(!prompt.includes(secret));
    const [saved] = (await status("memory", { memoryIds: [entry.id], section: "revisions" })).items as {
      shown: boolean; entry: { text: string }
    }[];
    assert.equal(saved!.shown, false);
    assert.equal(saved!.entry.text, secret.repeat(800));
  });

  it("keeps object encounters and pending changes distinct and respects an explicit seen", async () => {
    const ref = await receive(input("1"));
    await dream({ upsert: [entry], watch: [
      { op: "bind", id: "object", memoryId: entry.id, on: "object", ref },
      { op: "bind", id: "revision", memoryId: entry.id, on: "revision", ref },
    ] });
    await receive(input("2"));
    const [why] = await inspect({ memoryIds: [entry.id] });
    assert.deepEqual(why.item.reasons, ["object_match", "source_change"]);
    assert.equal(why.item.form, "notice");
    const change = ((await status("memory", { section: "changes" })).items as { through: string }[])[0];
    await dream({ opening: { scope: "held", items: [{ kind: "change", ref: change.through }] } });
    const opened = await lost();
    assert.ok(opened?.prompt?.includes(change.through));
    assert.ok(!opened?.prompt?.includes(secret));
    await dream({ watch: [{ op: "seen", id: "revision", through: change.through }] });
    assert.ok(!(await lost())?.prompt?.includes(change.through));
    assert.deepEqual((await status("memory", { section: "changes" })).items, []);
  });

  it("allows historical command observations, never pre-references the next after-command", async () => {
    getPolicy().evidence.commands = [testCommandProvider()];
    await next();
    const [row] = (await status("history")).items as {
      transactionId: string; reportRef: string; observations: { ref: string }[]
    }[];
    const ref = row!.observations[0]!.ref;
    const hidden = held().sources.heldId + "/after/0";
    const refs = [ref, row!.reportRef, row!.transactionId, ref, ref + "0", hidden, ref.replace(/0$/, "00")];
    const exact = (await status("history", { refs })).items as Record<string, unknown>[];
    assert.deepEqual(exact[0], exact[3]);
    assert.equal(exact[0]!.ref, ref);
    assert.ok("stdoutExcerpt" in exact[0]!);
    assert.equal(exact[1]!.ref, row!.reportRef);
    assert.equal(exact[2]!.transactionId, row!.transactionId);
    assert.deepEqual(exact.slice(4), Array(3).fill({ available: false }));
    const result = await next({ upsert: [entry], opening: { scope: "successor",
      items: [{ kind: "observation", ref }, { kind: "memory", memoryId: entry.id }] } }, true);
    assert.ok(result.prompt!.indexOf(ref) > 0 && result.prompt!.indexOf(ref) < result.prompt!.indexOf(secret));
    assert.match(result.prompt!, /Recorded observation/);
    assert.equal((await inspect({ sourceRef: ref }))[0].item.role, "observation");
  });

  it("keeps a retry in the same round and never spends the pending opening on rejection", async () => {
    getPolicy().evidence.commands = [failingRequiredCommand()];
    await dream({ upsert: [entry], opening: choice("held") });
    const retry = await manager.advance(handle(), { decision: "complete", memory_patch: {} });
    assert.equal(retry.submission_receipt?.disposition, "rejected");
    assert.ok(!retry.prompt!.includes(secret));
    const open = await lost();
    assert.ok(open?.prompt?.includes(secret));
    assert.equal(open!.round, 1);
    assert.equal(held().attempt, 2);
  });

  it("applies visibility before diagnostics, and reports oversized choices separately from required coverage", async () => {
    const result = await dream({ upsert: [{ ...entry, text: secret.repeat(800) }], expand: [entry.id] });
    assert.deepEqual(result.dream?.memory?.display?.omitted, [entry.id]);
    assert.ok(!result.prompt!.includes(secret));
    assert.equal(artifact().coverage.complete, true);
    assert.equal(artifact().delivery?.coverage, "partial");
    assert.equal((await inspect({ memoryIds: [entry.id] }))[0].item.gap, "display_budget");
    assert.deepEqual(await inspect({ memoryIds: ["unknown"] }), [{ available: false }]);
    const original = structuredClone(artifact());
    original.renderedPrompt += "tampered";
    assert.equal(verifiedDelivery(original), undefined);
    assert.equal(parseRoundTransactionSnapshot({ ...held(), promptArtifact: original }), null);
    assert.ok(parseRoundTransactionSnapshot({ ...held() }));
    assert.deepEqual((await status("explain", { section: "delivery", deliveryRef: "absent" })).gaps,
      [{ reason: "not_reconstructable" }]);
  });

  it("keeps an ordered gap readable and settles concurrent confirmations only once", async () => {
    const text = secret.repeat(800);
    await dream({ upsert: [{ ...entry, text }, { id: "tiny", text: "later-body" }],
      opening: { scope: "held", items: [...choice("held").items, { kind: "memory", memoryId: "tiny" }] } });
    const open = await lost();
    const deliveryRef = open!.deliveryRef!;
    assert.doesNotMatch(open!.prompt!, /SHELVED|later-body/);
    const anchor = handle();
    const replies = await Promise.all(["one", "two"].map(host =>
      manager.confirmOpening(anchor, deliveryRef, host)));
    assert.equal(replies.filter(r => r.submissionError).length, 1);
    assert.equal(held().sources.openingAcks?.length, 1);
    for (const memoryId of [entry.id, "tiny"]) {
      const [why] = await inspect({ deliveryRef, memoryIds: [memoryId] });
      assert.equal(why.stage, "confirmed");
      assert.equal(why.item.gap, "display_budget");
    }
    const [read] = (await status("memory", { memoryIds: [entry.id] })).items as { text: string }[];
    assert.equal(read.text, text);
    assert.equal((await lost())!.deliveryRef, artifact().delivery!.deliveryRef);
    assert.equal(artifact().delivery!.openingSource, undefined);
  });

  it("withholds action and handle on a real tool envelope overflow, keeping paged recovery available", async () => {
    const server = new McpServer(new MemoryLoopStore(), 1700);
    const execute = (name: string, args: unknown) =>
      (server as unknown as { executeTool(n: string, a: unknown):
        Promise<{ isError?: boolean; content: { text: string }[] }> }).executeTool(name, args);
    try {
      const constraint = "禁止发送😀".repeat(500);
      const start = await execute("loopforge_start", { loopId: "wire", task, constraints: [constraint] });
      assert.equal(start.isError, true);
      assert.match(start.content[0].text, /delivery_unavailable/);
      assert.doesNotMatch(start.content[0].text, /submissionHandle|禁止发送/);
      let cursor, text = "";
      do {
        const page = await execute("loopforge_status", { loopId: "wire", view: "current", select: "restore", ...(cursor ? { cursor } : {}) });
        assert.ok(Buffer.byteLength(JSON.stringify(page)) <= 1700);
        const response = JSON.parse(page.content[0].text);
        assert.equal(response.view, "current");
        text += response.items[0].fragment.json;
        cursor = response.nextCursor;
      } while (cursor);
      assert.equal(JSON.parse(text).work.acceptance.hard_constraints[0], constraint);
    } finally { (server as unknown as { mgr: SessionManager }).mgr.close(); }
  });
});
