import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { SessionManager } from "../mcp/session.js";
import { TOOL_HANDLERS } from "../mcp/tools.js";
import { DEFAULT_POLICY, resetPolicy, setPolicyForTest } from "../policy.js";
import type { ToolObservation, TrustedInput } from "../protocol.js";
import { readSourceView, type SourceQuery } from "../source-views.js";
import { validSources } from "../round-sources.js";
import { memoryFrame } from "../loop-memory.js";
import { loadCommittedHistory } from "../history.js";
import { MemoryLoopStore, evaluationFor } from "./_helpers.js";

const loopId = "refunds";
const rule: TrustedInput = { sourceKey: { source: "bank", messageId: "edit", revision: "1" },
  requestId: "east", relation: { kind: "new" }, original: "Count per posting day.",
  parts: [{ id: "date", start: 0, end: 22, scope: "persistent" }] };
const record: ToolObservation = { providerId: "ledger", resultId: "r1", observedAt: 100,
  dimensions: { sample: "same-day", version: "q1", unit: "cents", configuration: "report" },
  material: { kind: "excerpt", start: 12, text: "retained-first-result" } };
let store: MemoryLoopStore, manager: SessionManager, session: string;
const handle = () => manager.getSubmissionHandle(session)!;
const held = () => manager.get(session)!.roundSnapshot!;
const compare = (q: SourceQuery) => manager.getSourceView(loopId, "history", { select: "compare", ...q });
const durable = () => structuredClone(store.listEntries(loopId));
const save = (r: ToolObservation) => manager.recordToolObservation(handle(), r);

beforeEach(async () => {
  resetPolicy();
  setPolicyForTest({ ...DEFAULT_POLICY, state_file: { ...DEFAULT_POLICY.state_file, enabled: false },
    evidence: { ...DEFAULT_POLICY.evidence, providers: [], commands: [] } });
  store = new MemoryLoopStore();
  manager = new SessionManager(store);
  session = (await manager.create({ loopId, task: "Reconcile transactions." }, rule)).sessionId;
});
afterEach(() => { manager.close(); resetPolicy(); });

describe("exact comparisons and opt-in provider observations", () => {
  it("retains one original at the right position, survives restart and rejects conflicts and stale handles", async () => {
    const token = handle(), original = held().sources.inputs[0]!.localRef;
    const result = await save(record);
    assert.equal(result.toolReceipt?.status, "stored");
    assert.equal(result.incoming, undefined);
    assert.notDeepEqual(handle(), token);
    assert.equal(held().sources.inputs.length, 1);
    assert.equal(held().promptArtifact?.delivery?.event, "tool_observation");
    assert.doesNotMatch(result.prompt!, /retained-first-result/);
    const ref = result.toolReceipt!.ref, before = durable(), current = handle();
    assert.ok((await manager.recordToolObservation(token, record)).submissionError);
    assert.equal((await save({ ...record, observedAt: 101 })).submissionError?.code, "invalid_argument");
    assert.deepEqual((await save(record)).toolReceipt, { status: "duplicate", ref });
    for (const material of [{ kind: "metadata", text: "secret" }, { kind: "pointer", lifetime: "session" },
      { kind: "excerpt", start: 0, text: "🧭".repeat(2049) }]) {
      await assert.rejects(save({ ...record, material } as ToolObservation));
    }
    assert.deepEqual(handle(), current);
    assert.deepEqual(durable(), before);
    const patch = { upsert: [{ id: "difference", text: "test a late posting", sources: [ref, original] }],
      revisit: [{ memoryId: "difference", op: "mark" as const }] };
    assert.ok((await manager.dream(handle(), patch)).dream?.applied);
    const history = loadCommittedHistory(store, loopId);
    const invalid = structuredClone(held());
    invalid.sources.toolObservations![0]!.afterDreams = 1;
    assert.equal(validSources(invalid), false, "held artifact binds the admission position");
    assert.throws(() => memoryFrame(history, { until: 1, held: invalid, heldDreams: invalid.dreams }),
      /unavailable|invalid/);
    const next = await manager.advance(handle(), evaluationFor({ nextContext: "fresh_invocation" }));
    assert.equal(next.round, 2);
    assert.doesNotMatch(next.prompt!, /retained-first-result/);
    manager.close();
    manager = new SessionManager(store);
    session = (await manager.resume(loopId))!.sessionId;
    assert.deepEqual((await save(record)).toolReceipt, { status: "duplicate", ref });
    const linked = manager.getSourceView(loopId, "memory", { memoryIds: ["difference"], section: "revisions" });
    assert.match(JSON.stringify(linked), /retained_excerpt/);
    assert.doesNotMatch(JSON.stringify(linked), /retained-first-result/);
    const exact = manager.getSourceView(loopId, "history", { refs: [ref] });
    assert.match(JSON.stringify(exact.items), /retained-first-result/);
    const picked = await manager.dream(handle(), { opening: { scope: "held", items: [{ kind: "observation", ref }] } });
    assert.ok(picked.dream?.applied);
    const lost = await manager.resume(loopId, { invocationLost: true });
    assert.match(lost!.prompt!, /retained-first-result/);
  });

  it("allows domain labels without guessing missing labels or trusting them as provider identity", async () => {
    const previous = (await save({ ...record, dimensions: { "语言": "中文", audience: "students", kind: "script" } })).toolReceipt!.ref;
    const current = (await save({ ...record, resultId: "another", dimensions: {
      "语言": "中文", audience: "editors", providerId: "another", kind: "notes" } })).toolReceipt!.ref;
    const other = (await save({ ...record, providerId: "editor", dimensions: { "语言": "中文" } })).toolReceipt!.ref;
    const diff = (a: string, b: string) => (compare({ previous: a, current: b }).items as unknown[]).at(-1) as {
      fields: Record<string, string>; dimensions: Record<string, string> };
    assert.deepEqual(diff(previous, current).fields, { kind: "same", providerId: "same" });
    assert.deepEqual(diff(previous, current).dimensions,
      { "语言": "same", audience: "different", providerId: "unknown", kind: "different" });
    assert.equal(diff(previous, other).dimensions["语言"], "unknown");
    assert.equal(diff(previous, other).fields.providerId, "different");
    assert.ok(!("sample" in diff(previous, other).dimensions));
  });

  it("rejects invalid names, nested labels and oversized metadata before changing held work", async () => {
    const before = handle(), original = durable();
    for (const dimensions of [{ "": "value" }, { " x": "value" }, { title: "x".repeat(257) },
        { constructor: "map" }, JSON.parse('{"__proto__":"not data"}'), { title: { value: "t" } },
        Object.fromEntries(Array.from({ length: 9 }, (_, i) => [i, "证".repeat(200)]))]) {
      await assert.rejects(save({ ...record, dimensions }));
    }
    assert.deepEqual(handle(), before);
    assert.deepEqual(durable(), original);
  });

  it("compares only known fields, preserves a retired basis and never converts a report into an observation", async () => {
    const input = held().sources.inputs[0]!, report = held().sources.heldId + "/report";
    const previous = (await save(record)).toolReceipt!.ref;
    const basis = { kind: "input" as const, ref: input.localRef, partId: "date" };
    const old = compare({ basis });
    const first = await manager.advance(handle(), { ...evaluationFor(), output_summary: "author account" });
    assert.equal(first.round, 2);
    await manager.receiveInput(handle(), { sourceKey: { ...rule.sourceKey, revision: "2" }, requestId: rule.requestId,
      original: "Count per payment day.", relation: { kind: "replace", target: rule.sourceKey, range: { whole: true } } });
    const current = (await save({ ...record, resultId: "r2", observedAt: 200,
      dimensions: { ...record.dimensions, sample: "cross-day", environment: "local" },
      material: { kind: "pointer", lifetime: "workspace", scopeId: "original-volume" } })).toolReceipt!.ref;
    const before = durable(), token = handle();
    const preview = manager.getSourceView(loopId, "current", { select: "draft" });
    assert.match(JSON.stringify(preview.items), /"lifetime":"workspace"/);
    assert.doesNotMatch(JSON.stringify(preview.items), /original-volume|retained-first-result/);
    assert.equal(compare({ basis, snapshotRef: String(old.snapshotRef) }).error, "cursor_expired");
    const page = await TOOL_HANDLERS.loopforge_status(manager, { loopId, view: "history", select: "compare",
      basis, previous, current });
    assert.equal(page.coverage, "partial");
    assert.deepEqual(page.gaps, [{ reason: "current_recheck_provider" }]);
    const rows = page.items as { item: { status: string; text: string; availability: string };
      dimensions: Record<string, string> }[];
    assert.equal(rows[0]!.item.status, "retired");
    assert.equal(rows[0]!.item.text, rule.original);
    assert.equal(rows[2]!.item.availability, "recheck_provider");
    assert.equal(rows[3]!.dimensions.sample, "different");
    assert.equal(rows[3]!.dimensions.unit, "same");
    assert.equal(rows[3]!.dimensions.environment, "unknown");
    assert.doesNotMatch(JSON.stringify(rows), /regression|fixed|verdict/);
    const authors = compare({ basis: { kind: "report", ref: report }, previous: report,
      current: held().sources.heldId + "/after/0" });
    assert.equal(authors.coverage, "partial");
    assert.match(JSON.stringify(authors.items), /"provenance":"author"/);
    assert.deepEqual(authors.gaps, [{ reason: "previous_unavailable" }, { reason: "current_unavailable" }]);
    assert.equal(compare({}).error, "invalid_argument");
    assert.equal(compare({ previous, refs: [previous] }).error, "invalid_argument");
    assert.equal(compare({ current, round: 1 }).error, "invalid_argument");
    assert.equal(compare({ basis: { ...basis, unexpected: "ignored?" } as typeof basis }).error, "invalid_argument");
    assert.deepEqual(handle(), token);
    assert.deepEqual(durable(), before);
    assert.equal((await manager.advance(handle(), evaluationFor({ decision: "complete" }))).submissionError, undefined);
  });

  it("a sealed input remains comparable without publishing held tool material or draft memory", async () => {
    const ref = held().sources.inputs[0]!.localRef;
    const current = (await save(record)).toolReceipt!.ref;
    await manager.dream(handle(), { upsert: [{ id: "draft", text: "unpublished note", sources: [current] }] });
    const [note] = manager.getSourceView(loopId, "memory", { memoryIds: ["draft"] }).items as { versionRef: string }[];
    manager.delete(session);
    const before = durable();
    const source = compare({ basis: { kind: "input", ref }, current });
    assert.match(JSON.stringify(source.items), /"sealed":true/);
    assert.deepEqual(source.gaps, [{ reason: "current_unavailable" }]);
    const draft = compare({ basis: { kind: "memory", memoryId: "draft", versionRef: note!.versionRef } });
    assert.deepEqual(draft.gaps, [{ reason: "basis_unavailable" }]);
    assert.doesNotMatch(JSON.stringify([source, draft]), /unpublished note|retained-first-result/);
    assert.deepEqual(durable(), before);
  });

  it("keeps author versions distinct and paginates exact samples without accepting foreign cursors", async () => {
    await manager.dream(handle(), { upsert: [{ id: "reading", text: "unverified transcription" }] });
    const [note] = manager.getSourceView(loopId, "memory", { memoryIds: ["reading"] }).items as { versionRef: string }[];
    const basis = { kind: "memory" as const, memoryId: "reading", versionRef: note!.versionRef };
    const current = (await save({ ...record, material: { kind: "excerpt", start: 0, text: "🧭".repeat(1700) } })).toolReceipt!.ref;
    const result = compare({ basis, previous: note!.versionRef, current });
    assert.match(JSON.stringify(result.items), /"provenance":"author"/);
    assert.deepEqual(result.gaps, [{ reason: "previous_unavailable" }]);
    const page = readSourceView(store, loopId, "history", { select: "compare", current }, 1500);
    assert.ok(page.nextCursor);
    assert.equal(readSourceView(store, loopId, "history",
      { select: "compare", previous: current, cursor: String(page.nextCursor) }, 1500).error, "cursor_expired");
  });
});
