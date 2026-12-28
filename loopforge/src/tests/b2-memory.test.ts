import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { SessionManager } from "../mcp/session.js";
import { DEFAULT_POLICY, resetPolicy, setPolicyForTest } from "../policy.js";
import { MemoryLoopStore, evaluationFor } from "./_helpers.js";
import type { LoopMemoryPatch, MemoryMatchExcerpt, MemoryVersion, MemoryWatch, TrustedInput } from "../protocol.js";
import type { MemoryQuery } from "../memory-query.js";
import { LOOP_MEMORY_LIMITS, replayLoopMemory, validateLoopMemoryPatch, emptyLoopMemoryView } from "../loop-memory.js";
import { derivePolicyMetrics } from "../policy-metrics.js";
import { pageBytes } from "../read-page.js";
import { readSourceView } from "../source-views.js";
import { loadCommittedHistory } from "../history.js";

const loopId = "memory-b2";
const task = "Check the importer";
const memo = { id: "import", title: "Unresolved timing", text: "  Maybe a late reply.\r\n" };
type Item = {
  version: MemoryVersion; position: string; current: boolean; held: boolean;
  entry: { text: string; id: string }; shown: boolean; removed: boolean;
};
let store: MemoryLoopStore;
let manager: SessionManager;
let session: string;
const handle = () => manager.getSubmissionHandle(session);
const durable = () => structuredClone(store.listEntries(loopId));
const read = (q: MemoryQuery & { cursor?: string; pageSize?: number } = {}) =>
  manager.getSourceView(loopId, "memory", q);
const rows = <T = Item>(q: MemoryQuery) => {
  const page = read(q);
  assert.equal(page.error, undefined);
  return page.items as T[];
};
const current = (memoryId = "import") => rows({ memoryId })[0]!;
const links = (memoryId = "import") => rows<MemoryWatch & { kind: string }>({
  memoryId, section: "links",
}).filter(w => w.kind === "watch");
const changes = (watchId: string) => rows<{ through: string; ref: string; change: string }>({
  section: "changes", watchId,
});

async function write(patch: LoopMemoryPatch) {
  const before = handle();
  const result = await manager.dream(before, patch, "full");
  assert.ok(result.dream?.applied, JSON.stringify(result.submissionError));
  assert.notDeepEqual(result.submissionHandle, before);
  return result;
}
async function refuse(patch: LoopMemoryPatch) {
  const prior = durable(), before = handle();
  assert.equal((await manager.dream(before, patch)).submissionError?.code, "dream_invalid");
  assert.deepEqual(handle(), before);
  assert.deepEqual(durable(), prior);
}
const input = (messageId: string, revision: string, requestId = "a"): TrustedInput => ({
  sourceKey: { source: "operator", messageId, revision }, original: messageId + revision,
  requestId, relation: { kind: "new" },
});
async function receive(value: TrustedInput) {
  const response = await manager.receiveInput(handle(), value);
  assert.equal(response.incoming?.status, "stored");
  return response.incoming!.localRef!;
}
beforeEach(async () => {
  resetPolicy();
  setPolicyForTest({ ...DEFAULT_POLICY, state_file: { ...DEFAULT_POLICY.state_file, enabled: false },
    evidence: { ...DEFAULT_POLICY.evidence, providers: [], commands: [] } });
  store = new MemoryLoopStore();
  manager = new SessionManager(store);
  session = (await manager.create({ loopId, task })).sessionId;
});
afterEach(() => { manager.close(); resetPolicy(); });

describe("B2 / versioned memory and visible sources", () => {
  it("locates invalid source elements without echoing them or discarding valid citations on retry", async () => {
    const ref = await receive(input("message", "1"));
    const before = durable(), token = handle();
    const file = "private/path.txt";
    for (const [sources, path, reason] of [
      [[ref, file], "[1]", /view=inputs.*view=history.*view=memory.*file paths/],
      [[ref, ref], "[1]", /duplicate/],
      [[" ", ref], "[0]", /nonempty/],
      [file, "", /array/],
    ] as const) {
      const result = await manager.dream(token, { upsert: [memo, { id: "note", text: "see file", sources }] });
      const error = result.submissionError;
      assert.equal(error?.code, "dream_invalid");
      const issues = error.details?.memory_errors as { path: string; code: string; detail: string }[];
      assert.deepEqual(issues.map(i => i.path), ["memory_patch.upsert[1].sources" + path]);
      assert.equal(issues[0]!.code, "invalid_relation");
      assert.match(issues[0]!.detail, reason);
      assert.doesNotMatch(JSON.stringify(error), /private/);
    }
    const rejected = await manager.advance(token, { decision: "complete",
      memory_patch: { upsert: [{ ...memo, sources: [file, ref, "second.txt"] }] } });
    const errors = rejected.submissionError?.details?.memory_errors as { path: string; detail: string }[];
    assert.deepEqual(errors.map(e => e.path), ["memory_patch.upsert[0].sources[0]", "memory_patch.upsert[0].sources[2]"]);
    assert.equal(errors.filter(e => e.detail.includes("view=inputs")).length, 1);
    assert.deepEqual(handle(), token);
    assert.deepEqual(durable(), before);
    await write({ upsert: [memo, { id: "note", text: file, sources: [ref] }] });
    assert.deepEqual(current("note").version.sources.map(s => s.ref), [ref]);
  });

  it("preserves a voluntary review mark across handoff, restarts and edits without exposing bodies", async () => {
    const mark = { memoryId: memo.id, op: "mark" } as const;
    const clear = { ...mark, op: "clear" } as const;
    const list = () => rows<{ id: string; earlierText: boolean; mark: { textRef: string } }>({ section: "revisit" });
    await refuse({ revisit: [mark] });
    await refuse({ upsert: [memo], revisit: [mark, clear] });
    const saved = await write({ upsert: [memo], revisit: [mark] });
    assert.match(saved.prompt!, /1 marked for review/);
    const first = current().version;
    assert.equal(first.revisit?.textRef, first.textRef);
    const before = durable(), anchor = handle();
    const preview = manager.getSourceView(loopId, "current", { select: "draft" });
    assert.equal(preview.purpose, "read");
    assert.match(JSON.stringify(preview.items), /"editedHere":true/);
    assert.doesNotMatch(JSON.stringify([preview, list(), saved.prompt]), /Maybe a late reply/);
    assert.equal((await manager.dream(anchor, { revisit: [mark] })).dream?.reason, "no_effect");
    assert.deepEqual(handle(), anchor);
    assert.deepEqual(durable(), before);
    await refuse({ remove: [memo.id], revisit: [clear] });
    assert.equal(read({ section: "revisit", memoryId: memo.id }).error, "invalid_argument");
    const next = await manager.advance(handle(), evaluationFor({ nextContext: "fresh_invocation" }));
    assert.match(next.prompt!, /1 marked for review/);
    manager.close();
    manager = new SessionManager(store);
    session = (await manager.resume(loopId))!.sessionId;
    assert.equal(list()[0]!.earlierText, false);
    await write({ upsert: [{ ...memo, title: "Question" }] });
    assert.equal(list()[0]!.earlierText, false);
    await write({ upsert: [{ ...memo, text: "Partly answered" }] });
    assert.equal(list()[0]!.earlierText, true);
    assert.equal(list()[0]!.mark.textRef, first.textRef);
    const changed = await write({ revisit: [mark] });
    assert.equal(changed.dream!.memory?.changed?.[0]?.revisit, "marked");
    assert.equal(list()[0]!.earlierText, false);
    await write({ revisit: [clear] });
    assert.deepEqual(list(), []);
    assert.equal(current().entry.text, "Partly answered");
    await write({ revisit: [mark] });
    await write({ remove: [memo.id] });
    await write({ upsert: [memo] });
    assert.deepEqual(list(), []);
  });

  it("a bare text edit on submission reports a review of earlier text in live and reconstructed receipts", async () => {
    const ref = await receive(input("sample", "1"));
    await write({ upsert: [{ ...memo, sources: [ref] }], revisit: [{ memoryId: memo.id, op: "mark" }] });
    const old = current().version.textRef;
    const next = await manager.advance(handle(), evaluationFor({ memoryPatch: {
      upsert: [{ id: memo.id, text: "Revised interpretation" }],
    } }));
    const effect = next.submission_receipt?.effects.memory;
    assert.equal(effect?.changed?.[0]?.revisit, "earlier_text");
    manager.close();
    manager = new SessionManager(store);
    session = (await manager.resume(loopId))!.sessionId;
    assert.deepEqual(manager.getLastSubmissionReceiptByLoopId(loopId)?.effects.memory, effect);
    const [review] = rows<{ earlierText: boolean; mark: { textRef: string }; inheritedSources: string[] }>({ section: "revisit" });
    assert.equal(review!.earlierText, true);
    assert.equal(review!.mark.textRef, old);
    assert.deepEqual(review!.inheritedSources, [ref]);
    const [note] = rows<{ basis: { selectedForEarlierText?: boolean }[] }>({ memoryId: memo.id });
    assert.equal(note!.basis[0]!.selectedForEarlierText, true);
    await write({ upsert: [{ id: memo.id, text: "Revised interpretation", sources: [ref] }] });
    const [reselected] = rows<{ earlierText: boolean; inheritedSources?: string[] }>({ section: "revisit" });
    assert.equal(reselected!.earlierText, true);
    assert.equal(reselected!.inheritedSources, undefined);
  });

  it("keeps text, author selection and inheritance distinct across restart and commit", async () => {
    const a = await receive(input("trace", "1"));
    const initial = await write({ upsert: [{ ...memo, sources: [a] }] });
    assert.doesNotMatch(initial.prompt!, /Unresolved timing|Maybe a late reply/);
    assert.doesNotMatch(JSON.stringify(read()), /Maybe a late reply/);
    const first = current();
    assert.equal(first.entry.text, memo.text);
    const text = "Not a late reply. Cause still unknown.";
    await write({ upsert: [{ id: memo.id, text }] });
    const revised = current();
    assert.notEqual(revised.version.textRef, first.version.textRef);
    assert.equal(revised.version.title, memo.title);
    assert.deepEqual(revised.version.sources, first.version.sources);
    await write({ upsert: [{ id: memo.id, text, sources: [a] }] });
    const selected = current();
    assert.equal(selected.version.textRef, revised.version.textRef);
    assert.equal(selected.version.sources[0]!.first, first.position);
    assert.equal(selected.version.sources[0]!.selected, selected.position);
    const same = durable();
    const noop = await manager.dream(handle(), { upsert: [{ id: memo.id, text, sources: [a] }] });
    assert.equal(noop.dream?.reason, "no_effect");
    assert.deepEqual(durable(), same);
    const b = await receive(input("trace", "2"));
    await write({ upsert: [{ id: memo.id, text, sources: [b] }] });
    await write({ upsert: [{ id: memo.id, text, title: null }] });
    await write({ upsert: [{ id: "question", text: "unknown", sources: [selected.position] }] });
    const latest = current();
    assert.equal(latest.version.title, null);
    assert.equal(latest.version.textRef, revised.position);
    assert.equal(rows({ memoryId: memo.id, section: "revisions", textRef: revised.position }).length, 4);
    assert.deepEqual(rows({ memoryId: memo.id, versionRef: first.position })[0]?.version, first.version);
    const old = manager.get(session)!.roundSnapshot!;
    const forged = structuredClone(old.dreams);
    forged[0]!.upsert![0]!.sources = [b];
    assert.throws(() => replayLoopMemory(loadCommittedHistory(store, loopId),
      { until: 1, held: old, heldDreams: forged }), /invalid_relation/);
    manager.close();
    manager = new SessionManager(store);
    const resumed = await manager.resume(loopId);
    assert.ok(resumed?.submissionHandle);
    session = resumed.sessionId;
    assert.deepEqual(current(), latest);
    await write({ remove: ["question"] });
    const next = await manager.advance(handle(), evaluationFor({
      memoryPatch: { upsert: [{ id: "x", text: "see earlier", sources: [selected.position] }] },
    }));
    assert.equal(next.round, 2);
    assert.deepEqual(current().version, latest.version);
    assert.equal(current().held, false);
    assert.equal(rows({ section: "revisions", memoryId: "question" }).at(-1)?.removed, true);
    assert.deepEqual(current("question"), { id: "question", available: false });
    await write({ remove: [memo.id] });
    await write({ upsert: [memo] });
    assert.notEqual(current().version.lifetime, first.version.lifetime);
    assert.deepEqual(current().version.sources, []);
    assert.equal(rows({ memoryId: memo.id, versionRef: first.position })[0]!.current, false);
  });

  it("previews effective changes only and distinguishes retained, transferred and dropped watches", async () => {
    const ref = await receive(input("trace", "1"));
    const other = { id: "other", text: "Second private body" };
    await write({ upsert: [memo, other], watch: ["move", "remove", "keep"].map(id => ({
      id, op: "bind", on: "revision", memoryId: memo.id, ref,
    })) });
    await manager.advance(handle(), evaluationFor());
    await write({ upsert: [memo], watch: [{ op: "transfer", id: "move", to: other.id },
      { op: "unbind", id: "remove" }] });
    const preview = () => (manager.getSourceView(loopId, "current", { select: "draft" }).items as {
      draft: { entries: unknown[]; registrations: { id: string; memoryId: string; changedHere?: boolean }[];
        unbound?: string[] }
    }[])[0]!.draft;
    const before = durable();
    const review = preview();
    assert.deepEqual(review.entries, [], "the submitted upsert made no change");
    assert.deepEqual(review.registrations.map(w => [w.id, w.memoryId, w.changedHere]),
      [["move", other.id, true], ["keep", memo.id, undefined]]);
    assert.deepEqual(review.unbound, ["remove"]);
    assert.doesNotMatch(JSON.stringify(review), /private body|late reply/);
    assert.deepEqual(durable(), before);
    await write({ remove: [other.id] });
    assert.deepEqual(preview().unbound?.sort(), ["move", "remove"]);
    await manager.advance(handle(), evaluationFor());
    assert.equal(preview().unbound, undefined);
  });

  it("binds only trusted identities, matches exact objects and transfers only the requested watch", async () => {
    const first = input("trace", "1");
    const ref = await receive(first);
    const bind = (on: MemoryWatch["on"]) => ({ op: "bind" as const, id: on, memoryId: memo.id, on, ref });
    const initial = await write({ upsert: [{ ...memo, sources: [ref] }],
      revisit: [{ memoryId: memo.id, op: "mark" }],
      watch: [bind("object"), bind("revision"), bind("addition")] });
    assert.equal(initial.dream!.memory!.registrations!.length, 3);
    assert.equal(links().length, 3);
    assert.deepEqual(rows({ section: "matches" }), []);
    await refuse({ watch: [{ ...bind("object"), ref: "unavailable", id: "bad" }] });
    await refuse({ watch: [{ ...bind("revision"), on: "addition" }] });
    const revised = await receive(input("trace", "2"));
    assert.equal(rows({ section: "matches" }).length, 1);
    const index = manager.getSourceView(loopId, "current");
    assert.match(JSON.stringify(index), /"markedForReview":1/);
    assert.match(JSON.stringify(index), /"objectMatches":1/);
    assert.doesNotMatch(JSON.stringify(index), /Unresolved timing|Maybe a late reply/);
    const [review] = rows<{ matches: string[]; watches: { id: string; changes: { ref: string }[] }[] }>({ section: "revisit" });
    assert.deepEqual(review!.matches, ["object"]);
    assert.deepEqual(review!.watches.find(w => w.id === "revision")!.changes.map(c => c.ref), [revised]);
    const extra = await receive(input("other", "3"));
    await receive(input("other2", "4", "different"));
    assert.deepEqual(changes("revision").map(v => v.ref), [revised]);
    assert.deepEqual(changes("addition").map(v => v.ref), [extra]);
    const pos = changes("revision")[0]!.through;
    await refuse({ watch: [{ op: "seen", id: "object", through: pos }] });
    await refuse({ watch: [{ op: "seen", id: "addition", through: pos }] });
    await refuse({ watch: [{ op: "seen", id: "revision", through: revised }] });
    await write({ watch: [{ op: "seen", id: "revision", through: pos },
      { op: "mute", id: "object" }] });
    await write({ watch: [{ op: "mute", id: "revision" }] });
    assert.equal(rows({ section: "revisit" }).length, 1, "seen and mute leave the mark intact");
    await receive(input("trace", "5"));
    await write({ watch: [{ op: "resume", id: "object" }] });
    assert.deepEqual(rows({ section: "matches" }), []);
    assert.equal(changes("revision").length, 1);
    await refuse({ upsert: [{ id: "split", text: "cache" }], remove: [memo.id],
      watch: [{ op: "transfer", id: "revision", to: "missing" }] });
    await write({ upsert: [{ id: "split", text: "cache" }], remove: [memo.id],
      watch: [{ op: "transfer", id: "revision", to: "split" }] });
    assert.deepEqual(links(), []);
    assert.equal(links("split")[0]!.muted, true);
    assert.equal(links("split")[0]!.seenRef, revised);
    const next = await manager.advance(handle(), evaluationFor());
    assert.equal(next.round, 2);
    await write({ watch: [{ op: "resume", id: "revision" }] });
    const pending = changes("revision");
    assert.equal(pending.length, 1);
    await write({ watch: [{ op: "seen", id: "revision", through: pending[0]!.through }] });
    await refuse({ watch: [{ op: "seen", id: "revision", through: pos }] });
    await write({ watch: [{ op: "unbind", id: "revision" }] });
    assert.deepEqual(links("split"), []);
  });

  it("separates display order, explicit hiding and a one-successor handoff", async () => {
    const other = { id: "other", text: "other-marker" };
    await write({ upsert: [memo, other], expand: ["other", memo.id] });
    await write({ shelve: ["other"] });
    const shown = await write({ expand: ["other"] });
    assert.ok(shown.prompt!.indexOf(memo.text) < shown.prompt!.indexOf(other.text));
    await refuse({ show_next: [memo.id] });
    const bad = await manager.advance(handle(), {
      decision: "complete", memory_patch: { show_next: [memo.id], shelve: [memo.id] },
    });
    assert.equal(bad.submissionError?.code, "evaluation_invalid");
    const next = await manager.advance(handle(), evaluationFor({ nextContext: "fresh_invocation",
      memoryPatch: { shelve: [memo.id, other.id], show_next: [memo.id, other.id] } }));
    assert.equal(next.round, 2);
    assert.ok(next.prompt!.includes(memo.text));
    assert.ok(next.prompt!.includes(other.text));
    const hidden = await write({ shelve: [memo.id] });
    assert.ok(!hidden.prompt!.includes(memo.text));
    assert.ok(hidden.prompt!.includes(other.text));
    const third = await manager.advance(handle(), evaluationFor());
    assert.equal(third.round, 3);
    assert.ok(!third.prompt!.includes(other.text));
    assert.equal(current("other").shown, false);
  });

  it("keeps exact current reads separate from listings and historical versions after an invalid selection", async () => {
    assert.equal(read().readCurrentExample, undefined);
    await write({ upsert: [memo, { id: "other", text: "unrelated body" }] });
    const prior = current();
    await write({ upsert: [{ id: memo.id, text: "latest body" }] });
    const before = durable(), token = handle();
    const query = { section: "directory" as const, literal: memo.title };
    const { readCurrentExample, ...bare } = read(query);
    assert.deepEqual(readCurrentExample, { loopId, view: "memory", memoryId: memo.id });
    assert.doesNotMatch(JSON.stringify(bare), /latest body|Maybe a late reply|unrelated body/);
    assert.deepEqual(readSourceView(store, loopId, "memory", query, pageBytes(bare)), bare);
    assert.equal(read({ memoryId: "missing" }).readCurrentExample, undefined);
    for (const section of ["all", "directory"] as const) {
      const bad = read({ section, memoryId: memo.id });
      assert.equal(bad.error, "invalid_argument");
      assert.match(String(bad.errorMessage), /omit section.*current text.*section=revisions/);
      assert.equal(bad.items, undefined);
    }
    const exact = read({ memoryId: memo.id });
    assert.equal(exact.readCurrentExample, undefined);
    assert.deepEqual((exact.items as Item[]).map(r => r.entry.text), ["latest body"]);
    assert.deepEqual(rows({ memoryId: memo.id, section: "revisions" }).map(r => r.entry.text),
      [memo.text, "latest body"]);
    assert.deepEqual(rows({ memoryId: memo.id, versionRef: prior.position })[0]?.entry.text, memo.text);
    assert.deepEqual(rows({ section: "all" }).map(r => r.entry.text).sort(), ["latest body", "unrelated body"]);
    assert.deepEqual(handle(), token);
    assert.deepEqual(durable(), before);
  });

  it("returns a bounded UTF-16 excerpt only on request, pinned to the matching version", async () => {
    const text = "hidden🙂" + "a".repeat(47) + "查找" + "b".repeat(47) + "🙂hidden" + "z".repeat(500);
    await write({ upsert: [{ ...memo, text }, { id: "other", text: "unrelated" }] });
    const before = durable(), token = handle();
    const query = { literal: "查找", includeMatches: true };
    const ordinary = rows({ literal: query.literal });
    assert.deepEqual(rows({ ...query, includeMatches: false }), ordinary);
    assert.doesNotMatch(JSON.stringify(ordinary), /excerpt|matchedField|查找|hidden/);
    type Hit = MemoryMatchExcerpt & { id: string; versionRef: string };
    const hits = rows<Hit>(query);
    assert.equal(hits.length, 1);
    const { id, matchedField, excerpt, range, versionRef } = hits[0]!;
    assert.equal(matchedField, "text");
    assert.equal(excerpt, text.slice(...range));
    assert.equal(excerpt, "🙂" + "a".repeat(47) + "查找" + "b".repeat(47));
    assert.doesNotMatch(JSON.stringify(hits), /hidden|unrelated/);
    assert.equal(rows<Hit>({ ...query, literal: memo.id })[0]!.matchedField, "id");
    assert.equal(rows<Hit>({ ...query, literal: memo.title, section: "directory" })[0]!.matchedField, "title");
    assert.ok(rows<Hit>({ ...query, literal: "z".repeat(400) })[0]!.excerpt.length <= 160);
    assert.deepEqual(handle(), token);
    assert.deepEqual(durable(), before);
    await write({ upsert: [{ id, text: "replaced" }] });
    assert.deepEqual(rows(query), []);
    assert.equal(rows({ memoryId: id, versionRef })[0]!.entry.text.slice(...range), excerpt);
  });

  it("gives bounded corrections for incompatible memory selectors without echoing the query", () => {
    const cases: [MemoryQuery, RegExp][] = [
      [{ memoryIds: [] }, /array/],
      [{ includeMatches: true }, /includeMatches.*literal/],
      [{ literal: "x", includeMatches: "yes" as unknown as boolean }, /boolean/],
      [{ section: "all", literal: "x", includeMatches: true }, /directory/],
      [{ section: "matches", includeMatches: true }, /directory/],
      [{ section: "directory", memoryIds: ["x"] }, /Omit section/],
      [{ section: "all", literal: "x", idPrefix: "x" }, /literal or idPrefix/],
      [{ section: "revisions" }, /one memoryId/],
      [{ section: "links", memoryId: "x", objectRef: "x" }, /exactly one/],
      [{ section: "matches", watchId: "x" }, /without filters/],
      [{ section: "changes", sourceRef: "x" }, /sourceRef and on/],
      [{ versionRef: "x" }, /one memoryId/],
      [{ memoryId: "x", textRef: "x" }, /section=revisions/],
      [{ memoryId: "x", memoryIds: ["x"] }, /Choose one/],
    ];
    for (const [query, fix] of cases) {
      const result = read(query);
      assert.equal(result.error, "invalid_argument");
      assert.match(String(result.errorMessage), fix);
    }
    const invalid = read({ memoryId: "private".repeat(10000), section: "all", cursor: "private" });
    assert.doesNotMatch(JSON.stringify(invalid), /private/);
    assert.match(String(invalid.errorMessage), /Drop cursor/);
  });

  it("paginates exact search, ordered multi-reads and huge escaped rows without side effects", async () => {
    const text = '🙂"\\\n字'.repeat(12000);
    const result = await write({ upsert: [memo, { ...memo, id: "b", text }, { id: "c", text: "tail" }],
      expand: ["b", "c"] });
    assert.deepEqual(result.dream?.memory?.display?.omitted, ["b", "c"]);
    assert.doesNotMatch(result.prompt!, /🙂/);
    const before = durable();
    const page = read({ literal: memo.title, pageSize: 1 });
    assert.ok(page.nextCursor);
    assert.equal(page.coverage, "partial");
    const cursor = String(page.nextCursor);
    assert.equal(read({ literal: "z", pageSize: 1, cursor }).error, "cursor_expired");
    assert.equal(read({ literal: memo.title, includeMatches: true, pageSize: 1, cursor }).error, "cursor_expired");
    assert.ok(page.readCurrentExample);
    const tail = read({ literal: memo.title, pageSize: 1, cursor });
    assert.equal(tail.coverage, "complete");
    assert.equal(tail.readCurrentExample, undefined);
    assert.equal(rows({ idPrefix: "c" }).length, 1);
    assert.equal(read({ memoryId: "c", literal: "tail" }).error, "invalid_argument");
    assert.equal(read({ memoryId: "b", memoryIds: ["c"] }).error, "invalid_argument");
    const mult = rows<{ available: boolean }>({ memoryIds: ["c", "missing", "import"] });
    assert.deepEqual(mult.map(r => r.available), [true, false, true]);
    for (const query of [{ memoryId: "b" }, { memoryIds: ["b", "c"] },
      { section: "all" as const }, { literal: "🙂", section: "all" as const }]) {
      let cursor: string | undefined;
      const collected: Item[] = [];
      let raw = "";
      do {
        const p = read({ ...query, ...(cursor ? { cursor } : {}) });
        assert.equal(p.error, undefined);
        assert.ok(pageBytes(p) <= LOOP_MEMORY_LIMITS.pageBytes);
        for (const row of p.items as (Item | { fragment: { json: string; final: boolean } })[]) {
          if ("fragment" in row) {
            raw += row.fragment.json;
            if (row.fragment.final) { collected.push(JSON.parse(raw)); raw = ""; }
          } else collected.push(row);
        }
        cursor = p.nextCursor as string | undefined;
      } while (cursor);
      assert.equal(raw, "");
      assert.equal(collected.find(r => r.entry.id === "b")?.entry.text, text);
    }
    assert.deepEqual(durable(), before);
    await write({ upsert: [{ id: "c", text: "updated" }] });
    assert.equal(read({ literal: memo.title, pageSize: 1, cursor }).error, "cursor_expired");
  });

  it("distinguishes a refused save from a lost acknowledgement and an unreadable save", async () => {
    const save = store.writeSession.bind(store);
    const original = handle();
    let mode = "fail";
    store.writeSession = (id, doc) => {
      if (!JSON.stringify(doc).includes(mode === "unknown" ? "injected twice" : "injected")) return save(id, doc);
      if (mode !== "fail") save(id, doc);
      if (mode === "unknown") store.readSession = () => { throw new Error("offline"); };
      throw new Error("storage failure");
    };
    const patch = { upsert: [{ id: "one", text: "injected" }] };
    const failed = await manager.dream(original, patch);
    assert.equal(failed.submissionError?.details?.reason_code, "save_failed");
    assert.deepEqual(handle(), original);
    mode = "ack";
    await write(patch);
    assert.equal(current("one").entry.text, "injected");
    const lookup = store.readSession.bind(store);
    mode = "unknown";
    const lost = await manager.dream(handle(), { upsert: [{ id: "one", text: "injected twice" }] });
    store.readSession = lookup;
    store.writeSession = save;
    assert.equal(lost.submissionError?.details?.reason_code, "storage_unconfirmed");
    assert.equal(lost.submissionHandle, undefined);
    assert.equal(handle(), null);
    assert.equal(current("one").entry.text, "injected twice");
    assert.ok((await manager.resume(loopId))?.submissionHandle);
  });

  it("counts presentation and title changes without manufacturing text edits", async () => {
    await write({ upsert: [memo] });
    await write({ expand: [memo.id] });
    await write({ upsert: [{ ...memo, title: "Updated" }] });
    const next = await manager.advance(handle(), evaluationFor({ memoryPatch: { shelve: [memo.id] } }));
    assert.equal(next.round, 2);
    const history = loadCommittedHistory(store, loopId);
    const metrics = derivePolicyMetrics(loopId, history).loopMemory!;
    assert.equal(metrics.effectiveDreamPatches, 3);
    assert.equal(metrics.effectivePatches, 1);
    assert.equal(metrics.rewrittenEntries, 0);
    assert.equal(current().version.textRef, current().version.lifetime);
  });

  it("accepts the exact byte boundary, rejects one byte more and can still correct it", async () => {
    const limit = LOOP_MEMORY_LIMITS.patchBytes;
    const make = (text: string) => ({ upsert: [{ id: "limit", text }] });
    const text = "x".repeat(limit - Buffer.byteLength(JSON.stringify(make(""))));
    await write(make(text));
    await refuse(make(text + "y"));
    const small = await write(make("correction"));
    assert.equal(small.dream?.memory?.chars_after, 10);
    const next = await manager.advance(handle(), evaluationFor());
    assert.equal(next.round, 2);
    assert.equal(current("limit").entry.text, "correction");
    assert.equal(current("limit").held, false);
  });

  it("refuses skipped watch positions and leaves pending changes intact on pagination", async () => {
    const ref = await receive(input("base", "1"));
    await write({ upsert: [memo], watch: [
      { id: "new", memoryId: memo.id, op: "bind", on: "addition", ref },
    ] });
    const one = await receive(input("other", "1"));
    await receive(input("other", "2"));
    const two = await receive(input("more", "1"));
    const before = durable();
    const q = { section: "changes" as const, watchId: "new", pageSize: 1 };
    const a = read(q), b = read({ ...q, cursor: String(a.nextCursor) });
    assert.deepEqual(durable(), before);
    const [first] = a.items as { ref: string; through: string }[];
    assert.equal(first!.ref, one);
    assert.equal((b.items as { ref: string }[])[0]!.ref, two);
    await refuse({ watch: [{ op: "seen", id: "new", through: String(a.nextCursor) }] });
    await write({ watch: [{ op: "seen", id: "new", through: first!.through }] });
    assert.deepEqual(changes("new").map(r => r.ref), [two]);
    assert.equal(read({ ...q, cursor: String(a.nextCursor) }).error, "cursor_expired");
  });

  it("rejects an invalid member atomically and enforces upsert-only recovery", async () => {
    await refuse({ upsert: [memo], expand: [memo.id], shelve: [memo.id] });
    await refuse({ upsert: [memo], watch: [{ op: "unbind", id: "absent" }] });
    await refuse({ watch: [{ op: "mute", id: "x" }, { op: "resume", id: "x" }] });
    await refuse({ upsert: [memo], expand: ["bad"] });
    await refuse({ upsert: [memo], remove: [memo.id] });
    await refuse({ upsert: [memo, { id: "large", text: "字".repeat(100000) }] });
    assert.deepEqual(rows({}), []);
    for (const field of ["watch", "expand", "shelve", "show_next", "remove"]) {
      const r = validateLoopMemoryPatch({ [field]: [] }, emptyLoopMemoryView(), { allowRemove: false });
      assert.equal(r.patch, undefined);
    }
  });
});
