import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { SessionManager } from "../mcp/session.js";
import { DEFAULT_POLICY, resetPolicy, setPolicyForTest } from "../policy.js";
import type { TrustedInput } from "../protocol.js";
import { MemoryLoopStore, failingRequiredCommand } from "./_helpers.js";

const loopId = "context-u1";
const task = "Initial task 🧭";
const limit = "Keep the public interface.";
let store: MemoryLoopStore, manager: SessionManager, session: string;
const held = () => manager.get(session)!.roundSnapshot!;
const artifact = () => held().promptArtifact!;
const handle = () => manager.getSubmissionHandle(session)!;
const capture = () => structuredClone(store.listEntries(loopId));
const input = (id: string, source = "host", requestId = id): TrustedInput => ({
  requestId, sourceKey: { source, messageId: id, revision: "1" },
  original: "work-" + id, relation: { kind: "new" },
});
async function add(value: TrustedInput) {
  const r = await manager.receiveInput(handle(), value);
  assert.equal(r.incoming?.status, "stored", JSON.stringify(r.submissionError));
  return r.incoming!.localRef!;
}
async function advance(fresh = true) {
  const r = await manager.advance(handle(), { decision: "continue",
    next_context: fresh ? "fresh_invocation" : "same_invocation", memory_patch: {} });
  assert.ok(r.submissionHandle, JSON.stringify(r.submissionError));
}
async function setup(reject = false) {
  resetPolicy();
  setPolicyForTest({ ...DEFAULT_POLICY, state_file: { ...DEFAULT_POLICY.state_file, enabled: false },
    evidence: { ...DEFAULT_POLICY.evidence, providers: [], commands: reject ? [failingRequiredCommand()] : [] } });
  store = new MemoryLoopStore();
  manager = new SessionManager(store);
  session = (await manager.create({ loopId, task, constraints: [limit] })).sessionId;
}

function sourceLine(ref: string) {
  const a = artifact();
  const item = a.delivery!.items.find(i => i.role === "input" && i.ref === ref && i.form === "body")!;
  assert.ok(item?.range);
  const line = a.renderedPrompt.slice(...item.range);
  assert.ok(line.includes(ref));
  return { line, reasons: item.reasons };
}

function checkLookup(ref: string) {
  const a = artifact();
  const item = a.delivery!.items.find(i => i.role === "input" && i.ref === ref)!;
  assert.equal(item.form, "pointer");
  assert.ok(item.reasons.includes("read_on_demand"));
  assert.ok(item.reasons.includes("operator_inputs"));
  assert.match(a.renderedPrompt.slice(...item.range!), /select=directory/);
  const original = manager.getSourceView(loopId, "inputs", { select: "read", refs: [ref] });
  return (original.items as { original: string }[])[0]!.original;
}

beforeEach(async () => setup());
afterEach(() => { manager.close(); resetPolicy(); });

describe("U1 / operator focus is a presentation of surviving inputs", () => {
  for (const fresh of [true, false]) it("brings the current arrival forward without dropping older obligations, fresh=" + fresh, async () => {
    const acceptance = structuredClone(held().operatorAcceptance);
    const goal = held().compiled!.goalId;
    assert.match(artifact().renderedPrompt, /Initial operator task/);
    const earlier = await add(input("A"));
    await advance(fresh);
    const a = await add(input("B"));
    const b = await add(input("C"));
    const prompt = artifact().renderedPrompt;
    assert.ok(prompt.indexOf("work-B") < prompt.indexOf("work-C"));
    assert.ok(!prompt.includes(task));
    assert.doesNotMatch(prompt, /work-A/);
    assert.match(prompt, /select=task/);
    assert.doesNotMatch(prompt, /Objective \/ Current Task|source-selected/);
    assert.ok(sourceLine(a).reasons.includes("input_arrivals"));
    assert.ok(sourceLine(b).reasons.includes("received_this_round"));
    assert.equal(checkLookup(earlier), "work-A");
    for (const t of ["work-B", "work-C"]) assert.equal(prompt.split(t).length, 2);
    assert.ok(prompt.includes(limit));
    assert.deepEqual(held().operatorAcceptance, acceptance);
    assert.equal(held().compiled!.goalId, goal);
    await advance(fresh);
    assert.doesNotMatch(artifact().renderedPrompt, /updated this round|Objective \/ Current Task/);
    assert.equal(checkLookup(a), "work-B");
    assert.equal(checkLookup(b), "work-C");
  });

  it("keeps a source's explicit selection through a quiet successor, Dream and cold restart, separately from a relay", async () => {
    const foreign = await add(input("other", "external", "A"));
    const a = await add(input("A"));
    const b = await add({ ...input("B"), focusRequestIds: ["B", "A"] });
    await advance();
    const prompt = artifact().renderedPrompt;
    assert.ok(prompt.indexOf("work-A") < prompt.indexOf("work-B"));
    assert.ok(!prompt.includes(task));
    assert.ok(sourceLine(a).reasons.includes("input_focus"));
    assert.ok(sourceLine(b).reasons.includes("input_focus"));
    assert.equal(checkLookup(foreign), "work-other");
    const relay = await manager.recompileHeld(handle(), 'set focusRequestIds=["other"]');
    assert.match(relay.prompt!, /unverified relay/);
    assert.ok(sourceLine(a).reasons.includes("input_focus"));
    const d = await manager.dream(handle(), { upsert: [{ id: "note", text: "not a task" }] }, "effect");
    assert.equal(d.dream?.applied, true);
    manager.close();
    manager = new SessionManager(store);
    const resumed = await manager.resume(loopId);
    session = resumed!.sessionId;
    assert.ok(sourceLine(b).reasons.includes("input_focus"));
    await add({ ...input("D"), focusRequestIds: [] });
    assert.doesNotMatch(artifact().renderedPrompt, /source-selected/);
    assert.equal(checkLookup(b), "work-B");
  });

  it("keeps earlier whole originals indexed on a same-family supplement until explicitly selected", async () => {
    const base = { ...input("A"), original: "Historical text".repeat(500) };
    const ref = await add(base);
    await advance();
    const supplement = await add({ ...input("add", "host", "A"),
      relation: { kind: "supplement", target: base.sourceKey } });
    const prompt = artifact().renderedPrompt;
    assert.doesNotMatch(prompt, /Historical text/);
    const route = "view=inputs select=read refs=" + JSON.stringify([ref]);
    assert.ok(prompt.includes(route));
    assert.equal(checkLookup(ref), base.original);
    assert.match(sourceLine(supplement).line, /work-add/);
    const focus = manager.getSourceView(loopId, "current", { select: "focus" });
    assert.doesNotMatch(JSON.stringify(focus), /Historical text/);
    const active = (focus.items as { work: { active: { text: string; supplementOf?: string }[] } }[])[0]!.work.active;
    assert.deepEqual(active.map(p => [p.text, p.supplementOf]), [["work-add", ref]]);
    await add({ ...input("B"), focusRequestIds: ["A"] });
    assert.ok(artifact().renderedPrompt.includes(route));
    assert.ok(sourceLine(ref).line.includes(base.original));
    assert.ok(sourceLine(supplement).reasons.includes("input_focus"));
  });

  it("links a multipart supplement once and leaves withdrawal status to the exact read", async () => {
    const base = input("base");
    const ref = await add(base);
    await advance();
    const relation = { kind: "supplement", target: base.sourceKey } as const;
    const unresolved = await add({ ...input("wrong-request"), relation });
    assert.ok(sourceLine(unresolved).reasons.includes("unresolved"));
    assert.doesNotMatch(artifact().renderedPrompt, /Supplement to original/);
    const update = await add({ ...input("extra", "host", "base"), relation,
      parts: [{ id: "body", start: 2, end: 5 }] });
    const route = "view=inputs select=read refs=" + JSON.stringify([ref]);
    assert.equal(artifact().renderedPrompt.split(route).length, 2);
    assert.doesNotMatch(sourceLine(update).line, /select=read/);
    const withdrawal = await add({ ...input("cancel", "host", "base"),
      relation: { kind: "withdraw", target: base.sourceKey, range: { whole: true } } });
    const original = manager.getSourceView(loopId, "inputs", { select: "read", refs: [ref] });
    assert.deepEqual((original.items as { positions: unknown[] }[])[0]!.positions,
      [{ status: "retired", changedBy: withdrawal }]);
    assert.doesNotMatch(artifact().renderedPrompt, /work-base/);
  });

  it("does not reopen a report or the original task on held updates, including an effect Dream", async () => {
    assert.doesNotMatch(artifact().renderedPrompt, /relay present/);
    assert.deepEqual(held().compiled?.planConstraints, []);
    const relay = await manager.recompileHeld(handle(), "New relay");
    assert.doesNotMatch(relay.prompt!, /Initial task|New conversation|How to Complete/);
    assert.match(relay.prompt!, /New relay/);
    const report = "Check pending output";
    const fresh = await manager.advance(handle(), { decision: "continue", next_context: "fresh_invocation",
      memory_patch: {}, output_summary: report });
    assert.match(fresh.prompt!, /New conversation/);
    assert.match(fresh.prompt!, /Check pending output/);
    const saved = await manager.dream(handle(), { upsert: [{ id: "note", text: "Uncertain" }] });
    assert.equal(saved.dream?.delivery, "effect");
    assert.equal(saved.prompt, null);
    assert.equal(saved.contextMode, undefined);
    assert.equal(saved.stateHash, artifact().stateHash);
    for (const prompt of [artifact().renderedPrompt, (await manager.recompileHeld(handle(), "Recheck")).prompt!]) {
      assert.doesNotMatch(prompt, /Check pending output|New conversation|How to Complete/);
      assert.match(prompt, /select=handoff/);
      assert.match(prompt, /select=task/);
      assert.ok(prompt.includes(limit));
    }
    assert.match(JSON.stringify(manager.getSourceView(loopId, "current", { select: "handoff" })), /Check pending output/);
  });

  for (const update of ["dream", "input", "relay"]) {
    it("restores a standalone L2 opening after loss with " + update + " on the same attempt", async () => {
      await manager.advance(handle(), { decision: "continue", next_context: "fresh_invocation",
        memory_patch: {}, output_summary: "Check pending output" });
      if (update === "dream") await manager.dream(handle(), { upsert: [{ id: "note", text: "Uncertain" }] });
      if (update === "input") await add(input("update"));
      const old = structuredClone(held());
      const relay = update === "relay" ? { currentUserInstruction: "Recheck this" } : {};
      manager.close();
      manager = new SessionManager(store);
      const restored = await manager.resume(loopId, { invocationLost: true, ...relay });
      assert.ok(restored?.prompt);
      session = restored.sessionId;
      assert.equal(artifact().delivery?.event, "lost");
      assert.equal(restored.contextMode, "fresh_invocation");
      assert.match(restored.prompt, /New conversation/);
      assert.match(restored.prompt, /How to Complete This Round/);
      assert.match(restored.prompt, /Check pending output/);
      assert.ok(restored.prompt.includes(limit));
      assert.ok(!restored.prompt.includes(task));
      assert.equal(held().round, old.round);
      assert.equal(held().attempt, old.attempt);
      assert.equal(held().sources.heldId, old.sources.heldId);
      assert.deepEqual(held().dreams, old.dreams);
      assert.deepEqual(held().beforeEvidence, old.beforeEvidence);
      if (update === "relay") {
        assert.equal(restored.incoming?.status, "stored");
        assert.equal(restored.incoming?.localRef, held().sources.inputs.at(-1)?.localRef);
        assert.match(restored.prompt, /Recheck this/);
      } else assert.deepEqual(held().sources.inputs, old.sources.inputs);
      const again = await manager.resume(loopId, { invocationLost: true });
      assert.deepEqual(again?.submissionHandle, restored.submissionHandle);
      assert.equal(again?.prompt, restored.prompt);
      assert.equal(held().sources.inputs.length, update === "dream" ? 0 : 1);
    });
  }

  it("keeps rejected work separate from the last accepted author report", async () => {
    manager.close();
    await setup(true);
    await manager.advance(handle(), { decision: "continue", next_context: "fresh_invocation",
      memory_patch: {}, output_summary: "Previous work" });
    const submitted = await manager.advance(handle(), { decision: "complete", memory_patch: {} });
    assert.equal(submitted.contextMode, "same_round_retry");
    assert.doesNotMatch(submitted.prompt!, /Previous work|select=handoff/);
    assert.match(JSON.stringify(manager.getSourceView(loopId, "current")), /"handoff":false/);
    assert.match(JSON.stringify(manager.getSourceView(loopId, "current", { select: "handoff" })), /"handoff":null/);
    assert.match(JSON.stringify(manager.getSourceView(loopId, "history", { round: 1 })), /Previous work/);
  });

  it("refuses unknown, foreign and duplicate request choices before a write", async () => {
    await add(input("remote", "other"));
    const before = capture(), h = handle();
    for (const ids of [["remote"], ["unknown"], [""], ["D", "D"]]) {
      const bad = await manager.receiveInput(h, { ...input("D"), focusRequestIds: ids });
      assert.equal(bad.incoming?.status, "not_received");
    }
    assert.deepEqual(handle(), h);
    assert.deepEqual(capture(), before);
  });

  it("keeps residual spans, direct edits and unresolved originals without granting them a new focus", async () => {
    const a = { ...input("A"), original: "🧪 KEEP DROP", parts: [{ id: "remove", start: 8, end: 12 }],
      focusRequestIds: ["A"] };
    const original = await add(a);
    await advance();
    const w = await add({ ...input("cancel", "host", "A"), relation: {
      kind: "withdraw", target: a.sourceKey, range: { partIds: ["remove"] } } });
    const u = await add({ ...input("unknown"), focusRequestIds: [], relation: { kind: "unspecified" } });
    assert.ok(sourceLine(original).line.includes("🧪 KEEP"));
    assert.ok(sourceLine(original).reasons.includes("input_focus"));
    assert.ok(sourceLine(w).reasons.includes("withdrawal"));
    assert.ok(sourceLine(u).reasons.includes("unresolved"));
    assert.doesNotMatch(artifact().renderedPrompt, /DROP/);
  });

  it("keeps a withdrawal visible on arrival, then leaves room for selected memory and an exact read", async () => {
    const a = input("retire");
    const target = await add(a);
    const original = "NOTICE_ONLY_".repeat(4600);
    const ref = await add({ ...input("cancel", "host", a.requestId), original,
      relation: { kind: "withdraw", target: a.sourceKey, range: { whole: true } } });
    await manager.dream(handle(), { upsert: [{ id: "probe", text: "Verify the pending observation" }] });
    assert.ok(sourceLine(ref).line.includes(original));
    for (const next_context of ["fresh_invocation", "same_invocation", "same_invocation"] as const) {
      const result = await manager.advance(handle(), { decision: "continue", next_context,
        memory_patch: { show_next: ["probe"] } });
      assert.ok(result.submissionHandle, JSON.stringify(result.submissionError));
      const { renderedPrompt: prompt, delivery } = artifact();
      assert.ok(!prompt.includes("NOTICE_ONLY_") && !prompt.includes(a.original));
      assert.ok(prompt.includes("Revision " + ref + " withdraw of " + target));
      const notice = delivery!.items.find(i => i.ref === ref && i.reasons.includes("withdrawal"));
      assert.equal(notice?.form, "pointer");
      assert.ok(notice.reasons.includes("read_on_demand"));
      assert.ok(prompt.slice(...notice.range!).includes("view=inputs select=read refs=" + JSON.stringify([ref])));
      const memory = delivery!.items.find(i => i.ref === "probe");
      assert.equal(memory?.form, "body");
      assert.ok(prompt.slice(...memory.range!).includes("Verify the pending observation"));
      assert.equal(delivery!.softOverflow, 0);
    }
    const read = manager.getSourceView(loopId, "inputs", { select: "read", refs: [ref] });
    assert.equal((read.items as TrustedInput[])[0]!.original, original);
  });

  it("keeps the exact withdrawn range, surviving limits and ambiguous or structured notices in view", async () => {
    const a = { ...input("A"), original: "KEEP DROP", parts: [
      { id: "limit", start: 0, end: 4, scope: "persistent" as const }, { id: "old", start: 5, end: 9 },
    ] };
    const target = await add(a);
    const notice: TrustedInput = { ...input("cancel", "host", "A"), original: "Explanation ".repeat(30),
      relation: { kind: "withdraw", target: a.sourceKey, range: { partIds: ["old"] } } };
    const resolved = await add(notice);
    const ambiguous = await add({ ...notice, sourceKey: input("again").sourceKey });
    const b = input("B");
    await add(b);
    const structured = await add({ ...input("mixed", "host", "B"), original: "Further detail ".repeat(30),
      parts: [{ id: "detail", start: 0, end: 7 }],
      relation: { kind: "withdraw", target: b.sourceKey, range: { whole: true } } });
    await advance();
    const prompt = artifact().renderedPrompt;
    assert.ok(prompt.includes("Revision " + resolved + " withdraw of " + target + '#"old"'));
    assert.ok(!prompt.includes("DROP") && prompt.includes("KEEP"));
    assert.ok(artifact().delivery!.items.some(i => i.ref === resolved && i.form === "pointer"));
    assert.ok(sourceLine(ambiguous).reasons.includes("unresolved"));
    assert.ok(sourceLine(structured).line.includes("Further detail"));
  });

  it("never transfers a withdrawn selection to a reused request ID", async () => {
    const a = { ...input("A"), focusRequestIds: ["A"] };
    await add(a);
    await add({ ...input("cancel", "host", "A"), relation: {
      kind: "withdraw", target: a.sourceKey, range: { whole: true } } });
    const reused = await add(input("again", "host", "A"));
    assert.ok(sourceLine(reused).reasons.includes("input_arrivals"));
    assert.doesNotMatch(artifact().renderedPrompt, /source-selected|work-A/);
  });

  it("does not turn an enforcement retry into another intake or lose the selected work", async () => {
    manager.close();
    await setup(true);
    const ref = await add({ ...input("A"), focusRequestIds: ["A"] });
    const r = await manager.advance(handle(), { decision: "complete", memory_patch: {} });
    assert.equal(r.round, 1);
    assert.equal(artifact().level, "l0");
    assert.ok(sourceLine(ref).reasons.includes("input_focus"));
    assert.equal(held().sources.inputs.filter(i => i.origin === "operator").length, 1);
  });
});
