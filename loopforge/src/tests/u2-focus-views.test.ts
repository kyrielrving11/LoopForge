import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { MemoryLoopStore } from "./_helpers.js";
import { TOOL_HANDLERS } from "../mcp/tools.js";
import { SessionManager } from "../mcp/session.js";
import { DEFAULT_POLICY, resetPolicy, setPolicyForTest } from "../policy.js";
import { readSourceView, type SourceQuery } from "../source-views.js";
import { pageBytes } from "../read-page.js";
import type { InputPart, OperatorFocus, TrustedInput } from "../protocol.js";

const loopId = "u2-views";
const task = "  INITIAL\r\n🧭 reported later  ";
let store: MemoryLoopStore, manager: SessionManager, sid: string;
const handle = () => manager.getSubmissionHandle(sid)!;
const held = () => manager.get(sid)!.roundSnapshot!;
const location = (q: SourceQuery = {}) => manager.getSourceView(loopId, "current", { select: "focus", ...q });
const initial = (q: SourceQuery = {}) => manager.getSourceView(loopId, "inputs", { select: "initial", ...q });
const one = <T>(page: Record<string, unknown>) => {
  assert.equal(page.error, undefined);
  assert.equal(page.coverage, "complete");
  return (page.items as T[])[0]!;
};
type Row = { work: { active: InputPart[]; focus: OperatorFocus;
  editsThisRound: { changedBy: string; kind: string }[]; unresolved: string[];
  read: { details: object }; hardConstraints: string[] } };

async function receive(id: string, options: Partial<TrustedInput> = {}) {
  const r = await manager.receiveInput(handle(), { sourceKey: { source: "local", messageId: id, revision: "1" },
    requestId: id, original: "Body " + id, relation: { kind: "new" }, ...options });
  assert.equal(r.incoming?.status, "stored");
  return r.incoming!.localRef!;
}
async function next() {
  const r = await manager.advance(handle(), {
    decision: "continue", next_context: "fresh_invocation", memory_patch: {},
  });
  assert.ok(r.submissionHandle);
}

beforeEach(async () => {
  resetPolicy();
  setPolicyForTest({ ...DEFAULT_POLICY, state_file: { ...DEFAULT_POLICY.state_file, enabled: false },
    evidence: { ...DEFAULT_POLICY.evidence, providers: [], commands: [] } });
  store = new MemoryLoopStore();
  manager = new SessionManager(store);
  sid = (await manager.create({ loopId, task, constraints: ["No release."] })).sessionId;
});
afterEach(() => { manager.close(); resetPolicy(); });

describe("U2 / orientation, full details and initial acceptance", () => {
  it("locates the immutable task, validates UTF-16 boundaries and reopens only the chosen excerpt", async () => {
    const ref = String(initial().initialRef), start = task.indexOf("🧭");
    const excerpt = { ref, start, end: start + 2 };
    assert.equal(initial().taskLength, task.length);
    assert.deepEqual(one(initial({ excerpt })), { ...excerpt, text: "🧭" });
    for (const part of [{ ...excerpt, end: start + 1 }, { ...excerpt, start: start + 1 },
      { ...excerpt, end: task.length + 1 }, { ...excerpt, start: -1 }, { ...excerpt, end: start }]) {
      assert.equal(initial({ excerpt: part }).error, "invalid_argument");
    }
    const wrong = { ...excerpt, ref: "initial-" + "0".repeat(64) };
    assert.equal(initial({ excerpt: wrong }).error, "source_unavailable");
    const before = handle();
    const selection = (ex: typeof excerpt) => ({ scope: "held" as const, items: [{ kind: "initial" as const, excerpt: ex }] });
    const invalid = await manager.dream(before, { opening: selection(wrong) });
    assert.equal(invalid.dream?.applied, false);
    assert.deepEqual(handle(), before);
    const result = await manager.dream(before, { opening: selection(excerpt),
      upsert: [{ id: "goal", text: "Read goal", sources: [ref] }] });
    assert.equal(result.dream?.applied, true);
    const reopened = await manager.resume(loopId, { invocationLost: true });
    assert.match(reopened!.prompt!, /Initial task .*"🧭"/);
    const item = held().promptArtifact!.delivery!.items.find(i => i.role === "initial");
    assert.deepEqual(item?.sourceSpan, { start, end: start + 2 });
    assert.equal(item?.ref, ref);
    const goal = one<{ basis: unknown[] }>(manager.getSourceView(loopId, "memory", { memoryIds: ["goal"], section: "revisions" }));
    assert.deepEqual(goal.basis, [{ kind: "initial", ref, read: { view: "inputs", select: "initial" } }]);
    assert.equal(manager.getSourceView(loopId, "inputs", { select: "read", refs: [ref] }).error,
      "source_unavailable", "the initial identity cannot masquerade as a received request");
    assert.equal(initial().initialRef, ref);
    assert.equal(held().operatorAcceptance!.task, task);
  });

  it("stores the first issuer request and immutable acceptance together, never through public tool arguments", async () => {
    const id = "start-with-input", original = "Exclude personal names";
    const first: TrustedInput = { sourceKey: { source: "editor", messageId: "a", revision: "1" },
      requestId: "article", original, parts: [{ id: "rule", start: 0, end: original.length, scope: "persistent" }],
      relation: { kind: "new" } };
    const args = { loopId: id, task: "Prepare the book" };
    assert.equal((await TOOL_HANDLERS.loopforge_start(manager, { ...args, first })).error, "invalid_argument");
    await assert.rejects(manager.create(args, { ...first, inactiveRequestIds: ["unknown"] }));
    await assert.rejects(manager.create(args, { ...first, relation: { kind: "supplement", target: first.sourceKey } }));
    assert.deepEqual(store.listEntries(id), []);
    const start = manager.create(args, first);
    first.original = "Altered after admission";
    const r = await start;
    assert.match(r.prompt!, /Prepare the book/);
    assert.match(r.prompt!, /Exclude personal names/);
    const round = manager.get(r.sessionId)!.roundSnapshot!;
    assert.equal(round.operatorAcceptance!.task, args.task);
    assert.equal(round.sources.inputs.length, 1);
    assert.equal(round.sources.inputs[0]!.origin, "operator");
    assert.equal(round.sources.inputs[0]!.localRef, r.incoming!.localRef);
    const directory = manager.getSourceView(id, "inputs", { select: "directory" });
    assert.doesNotMatch(JSON.stringify(directory), /Prepare the book|Exclude personal names|Altered/);
    assert.match(JSON.stringify(directory), /persistent/);
    assert.equal(directory.compiledDeliveryRef, r.deliveryRef);
    assert.equal(one<{ text: string }>(manager.getSourceView(id, "inputs", { select: "read",
      refs: [r.incoming!.localRef!], partId: "rule" })).text, original);
  });

  it("uses one placement for prompt, focus and details without repeating old text, consuming openings or writing", async () => {
    const acceptance = structuredClone(held().operatorAcceptance);
    const earlier = await receive("early");
    await receive("other", { original: "LONG_OLD".repeat(3500) });
    await next();
    const arrival = await receive("change", { focusRequestIds: ["early"] });
    const d = await manager.dream(handle(), { upsert: [{ id: "secret", text: "PRIVATE_NOTE" }],
      opening: { scope: "held", items: [{ kind: "memory", memoryId: "secret" }] } });
    assert.equal(d.dream?.applied, true);
    const token = handle(), before = structuredClone(store.listEntries(loopId));
    const current = manager.getSourceView(loopId, "current", { select: "details" });
    const short = location();
    const { work } = one<Row>(short);
    assert.equal(short.snapshotRef, current.snapshotRef);
    assert.deepEqual(work.focus, one<Row>(current).work.focus);
    assert.deepEqual(work.focus, { selected: [earlier], updated: [arrival], continuingParts: 1, revalidationParts: 0 });
    assert.deepEqual(work.active.map(p => p.localRef), [earlier, arrival]);
    assert.deepEqual(work.hardConstraints, ["No release."]);
    assert.deepEqual(work.read.details, { loopId, view: "current", select: "details" });
    const index = manager.getSourceView(loopId, "current");
    assert.equal(index.snapshotRef, current.snapshotRef);
    assert.equal(index.purpose, "read");
    assert.doesNotMatch(JSON.stringify(index), /LONG_OLD|INITIAL|PRIVATE_NOTE|No release|acceptance|observations/);
    assert.match(JSON.stringify(index), /"heldDreams":1/);
    assert.ok(pageBytes(index) < pageBytes(short));
    assert.doesNotMatch(JSON.stringify(short), /LONG_OLD|INITIAL|PRIVATE_NOTE/);
    assert.match(JSON.stringify(current), /LONG_OLD/);
    assert.ok(pageBytes(short) < pageBytes(current));
    const bodies = held().promptArtifact!.delivery!.items.filter(i => i.role === "input" && i.form === "body");
    assert.deepEqual(bodies.slice(0, 2).map(i => i.ref), [earlier, arrival]);
    assert.deepEqual(one(initial()), acceptance);
    assert.equal(initial().snapshotRef, current.snapshotRef);
    assert.deepEqual(handle(), token);
    assert.deepEqual(store.listEntries(loopId), before);
  });

  it("keeps one body when a trusted initial request is exactly the task", async () => {
    const id = "shared-initial", text = "Exact initial request";
    const result = await manager.create({ loopId: id, task: text }, {
      sourceKey: { source: "local", messageId: "a", revision: "1" },
      requestId: "first", original: text, relation: { kind: "new" },
    });
    assert.equal(result.prompt!.split(text).length, 2);
    assert.ok(result.prompt!.includes(result.incoming!.localRef!));
    assert.equal(one<{ task: string }>(manager.getSourceView(id, "inputs", { select: "initial" })).task, text);
  });

  it("pins follow-up reads to the inspected work and refuses cross-version details", async () => {
    const snapshotRef = String(manager.getSourceView(loopId, "current").snapshotRef);
    const selectors = ["task", "focus", "handoff", "details", "draft"] as const;
    for (const select of selectors)
      assert.equal(manager.getSourceView(loopId, "current", { snapshotRef, select }).snapshotRef, snapshotRef);
    await receive("B");
    for (const select of selectors) {
      const stale = manager.getSourceView(loopId, "current", { snapshotRef, select });
      assert.equal(stale.error, "cursor_expired");
      assert.equal(stale.items, undefined);
    }
    assert.equal(location({ snapshotRef: "bad" }).error, "invalid_argument");
  });

  it("pins a body-free compact index to the current held delivery through Dream and withdrawal", async () => {
    const inspect = async () => {
      const h = await TOOL_HANDLERS.loopforge_status(manager, { loopId, view: "handle" });
      const page = manager.getSourceView(loopId, "current");
      const { heldId, work } = one<{ heldId: string; work: Record<string, unknown> }>(page);
      assert.ok(h.workDeliveryRef);
      assert.equal(heldId, h.heldId);
      assert.equal(page.branchId, h.branchId);
      assert.equal(work.deliveryRef, h.workDeliveryRef);
      assert.equal(work.hardConstraints, 1);
      assert.doesNotMatch(JSON.stringify(page), /INITIAL|No release|DO_NOT_INJECT|SECRET_NOTE|submissionHandle/);
      return work;
    };
    await receive("A", { original: "DO_NOT_INJECT".repeat(1400) });
    const initial = await inspect();
    assert.equal(initial.updated, 1);
    const saved = await manager.dream(handle(), { upsert: [{ id: "note", text: "SECRET_NOTE" }] }, "effect");
    assert.equal(saved.dream?.applied, true);
    const revised = await inspect();
    assert.notEqual(revised.deliveryRef, initial.deliveryRef);
    assert.equal(revised.memoryEntries, 1);
    assert.equal(revised.heldDreams, 1);
    await receive("revoke", { requestId: "A", relation: { kind: "withdraw",
      target: { source: "local", messageId: "A", revision: "1" }, range: { whole: true } } });
    const before = structuredClone(store.listEntries(loopId));
    const withdrawn = await inspect();
    assert.equal(withdrawn.withdrawals, 1);
    assert.notEqual(withdrawn.deliveryRef, revised.deliveryRef);
    assert.deepEqual(await inspect(), withdrawn);
    assert.deepEqual(store.listEntries(loopId), before);
  });

  it("shows the change location, never a withdrawn body or an unresolved instruction as active", async () => {
    await receive("A");
    await next();
    const removed = await receive("delete", { requestId: "A", relation: { kind: "withdraw",
      target: { source: "local", messageId: "A", revision: "1" }, range: { whole: true } } });
    const unknown = await receive("unknown", { relation: { kind: "unspecified" } });
    const { work } = one<Row>(location());
    assert.deepEqual(work.active, []);
    assert.deepEqual(work.unresolved, [unknown]);
    assert.equal(work.editsThisRound[0].changedBy, removed);
    assert.equal(work.editsThisRound[0].kind, "withdraw");
    assert.doesNotMatch(JSON.stringify(work), /Body A|Body unknown/);
    await next();
    assert.deepEqual(one<Row>(location()).work.editsThisRound, []);
  });

  it("keeps the initial original after termination and never advertises a live focus", async () => {
    const acceptance = structuredClone(held().operatorAcceptance);
    await manager.recompileHeld(handle(), "replacement?");
    await manager.advance(handle(), { decision: "complete", memory_patch: {} });
    assert.deepEqual(one(initial()), acceptance);
    assert.equal(one<Row>(location()).work, null);
  });

  it("routes bad reads to actionable selectors without advancing held work", () => {
    const before = handle();
    for (const [view, query, hint] of [
      ["inputs", { refs: ["one"] }, /select=read/],
      ["inputs", { select: "focus" }, /initial, directory/],
      ["current", { select: "initial" }, /focus, handoff/],
      ["inputs", { select: "read", refs: ["a", "b"], partId: "one" }, /exactly one/],
      ["inputs", { select: "initial", excerpt: { ref: "x", start: 5, end: 4 } }, /UTF-16/],
      ["history", { select: "compare" }, /topic=compare/],
      ["history", { refs: ["one"], round: 1 }, /Omit refs/],
    ] as const) {
      const result = manager.getSourceView(loopId, view, { ...query, cursor: "stale" } as SourceQuery);
      assert.equal(result.error, "invalid_argument");
      assert.match(String(result.errorMessage), hint);
      assert.match(String(result.errorMessage), /Drop cursor/);
    }
    assert.deepEqual(handle(), before);
  });

  it("bounds and binds the orientation cursor and refuses cross-view selectors", async () => {
    const text = '🧭"\n'.repeat(2200);
    await receive("huge", { original: text });
    const read = (q: SourceQuery) => readSourceView(store, loopId, "current", { select: "focus", ...q }, 1700);
    let page = read({});
    assert.ok(page.nextCursor);
    const cursor = String(page.nextCursor);
    assert.equal(readSourceView(store, loopId, "current", { cursor }, 1700).error, "cursor_expired");
    let json = "";
    for (;;) {
      assert.ok(pageBytes(page) <= 1700);
      const [{ fragment }] = page.items as { fragment: { json: string } }[];
      json += fragment.json;
      if (!page.nextCursor) break;
      page = read({ cursor: String(page.nextCursor) });
    }
    const standalone = JSON.parse(json);
    assert.equal(standalone.work.active[0].text, text);
    assert.equal(standalone.work.read.initial.loopId, loopId);
    assert.ok(standalone.heldId);
    const hosted = (q: SourceQuery) => readSourceView(store, loopId, "current",
      { select: "focus", ...q }, 1700, undefined, "hosted");
    assert.equal(hosted({ cursor }).error, "cursor_expired");
    page = hosted({});
    assert.ok(page.nextCursor);
    assert.equal(read({ cursor: String(page.nextCursor) }).error, "cursor_expired");
    let bound = "";
    for (;;) {
      assert.ok(pageBytes(page) <= 1700);
      const [{ fragment }] = page.items as { fragment: { json: string } }[];
      bound += fragment.json;
      if (!page.nextCursor) break;
      page = hosted({ cursor: String(page.nextCursor) });
    }
    delete standalone.heldId;
    assert.ok(standalone.work.changes.heldId);
    delete standalone.work.changes.heldId;
    for (const route of Object.values(standalone.work.read) as {loopId?: string}[]) delete route.loopId;
    assert.deepEqual(JSON.parse(bound), standalone);
    await receive("new");
    assert.equal(read({ cursor }).error, "cursor_expired");
    for (const bad of [location({ select: "initial" }), initial({ select: "focus" }),
      initial({ refs: ["other"] }), location({ refs: ["other"] })]) {
      assert.equal(bad.error, "invalid_argument");
    }
  });
});
