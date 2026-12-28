import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { verifiedDelivery } from "../context-delivery.js";
import { planInputs } from "../input-plan.js";
import { appendInput, newSources, validTrustedInput } from "../round-sources.js";
import type { DeliveryItem } from "../protocol.js";
import type { SourceQuery } from "../source-views.js";
import { inputFixture, tail, template } from "./_input-fixture.js";

const f = inputFixture("context-u3");
const read = (query: SourceQuery) => f.manager.getSourceView(f.loopId, "inputs", query);

describe("U3 / verbatim display in a single prompt", () => {
  for (const fresh of [true, false]) it("retains independent positions and verifies actual JSON bodies, fresh=" + fresh, async () => {
    const original = structuredClone(f.held().operatorAcceptance);
    const a = await f.receive(template("A"));
    await f.next({}, fresh);
    const b = await f.receive(template("B"));
    await f.next({}, fresh);
    const c = await f.receive(template("C"));
    const artifact = f.artifact(), prompt = artifact.renderedPrompt;
    assert.ok(verifiedDelivery(artifact));
    assert.equal(prompt.split(JSON.stringify(tail)).length, 2);
    assert.doesNotMatch(prompt, /Root task/);
    assert.ok(prompt.includes("select=task") && prompt.includes("No release."));
    assert.deepEqual(f.held().operatorAcceptance, original);
    const body = f.named(c);
    assert.equal(body.form, "body");
    assert.equal(JSON.parse(prompt.slice(...body.bodyRange!)), tail);
    for (const [ref, id] of [[a, "A"], [b, "B"]] as const) {
      const pointer = f.named(ref);
      assert.equal(pointer.form, "pointer");
      assert.deepEqual(pointer.sharedWith, { localRef: c, partId: "common" });
      assert.deepEqual(pointer.bodyRange, body.bodyRange);
      const line = prompt.slice(...pointer.range!);
      assert.ok(line.includes(ref) && line.includes(c) && line.includes("independently"));
      assert.ok(prompt.indexOf("Work " + id) < pointer.range![0]! && pointer.range![1]! < prompt.indexOf("End " + id));
    }
    const changed = structuredClone(artifact);
    changed.delivery!.items.find(i => i.sharedWith)!.bodyRange![0]!++;
    assert.equal(verifiedDelivery(changed), undefined);
    const restored = f.manager.getSourceView(f.loopId, "current", { select: "restore" });
    const row = (restored.items as { active: { text: string }[] }[])[0]!;
    assert.equal(row.active.filter(p => p.text === tail).length, 3);
    await f.next({}, fresh);
    assert.equal(f.artifact().renderedPrompt.split(JSON.stringify(tail)).length, 4);
  });

  it("reads a named original against both the read snapshot and held delivery, refusing obsolete or mixed reads", async () => {
    const a = await f.receive(template("A"));
    await f.next();
    const b = await f.receive(template("B"));
    const location = f.manager.getSourceView(f.loopId, "current", { select: "focus" });
    const base: SourceQuery = { select: "read", refs: [a], partId: "common" };
    const q: SourceQuery = { ...base, snapshotRef: String(location.snapshotRef),
      deliveryRef: f.artifact().delivery!.deliveryRef };
    const before = structuredClone(f.store.listEntries(f.loopId));
    const exact = read(q);
    const fragment = (exact.items as { text: string; part: object; status: string }[])[0]!;
    assert.equal(fragment.status, "active");
    assert.equal(fragment.text, tail);
    assert.deepEqual(fragment.part, template("A").parts![0]);
    assert.equal(read({ ...q, refs: [a, b] }).error, "invalid_argument");
    assert.equal(read({ ...q, partId: "unknown" }).error, "source_unavailable");
    assert.equal(read({ ...q, snapshotRef: " " }).error, "invalid_argument");
    assert.equal(read({ ...q, deliveryRef: "0".repeat(64) }).error, "cursor_expired");
    assert.deepEqual(f.store.listEntries(f.loopId), before);
    const change = await f.receive({ ...template("revised"), requestId: "A",
      relation: { kind: "withdraw", target: template("A").sourceKey, range: { partIds: ["common"] } } });
    assert.equal(read(q).error, "cursor_expired");
    assert.equal(read({ ...q, deliveryRef: f.artifact().delivery!.deliveryRef }).error, "cursor_expired");
    const [old] = read(base).items as { text: string; status: string; changedBy: string }[];
    assert.equal(old!.status, "retired");
    assert.equal(old!.changedBy, change);
    assert.equal(old!.text, tail);
    const notice = f.named(a);
    assert.equal(notice.form, "omit");
    assert.equal(notice.range, undefined);
    assert.deepEqual(notice.reasons, ["retired", "by:" + change]);
    assert.ok(f.artifact().renderedPrompt.includes("Work A"));
  });

  it("distinguishes retired parts and unnamed spans from the same original in Explain", async () => {
    const input = template("A");
    const part = input.parts![0]!;
    const ref = await f.receive(input);
    const change = await f.receive({ ...template("withdraw"), requestId: "A",
      relation: { kind: "withdraw", target: input.sourceKey, range: { whole: true } } });
    await f.next();
    await f.restart();
    const why = f.manager.getSourceView(f.loopId, "delivery", { sourceRef: ref });
    const rows = (why.items as { item: DeliveryItem }[]).map(row => row.item);
    assert.deepEqual(rows.map(r => r.partId ?? r.sourceSpan), [
      { start: 0, end: part.start }, part.id, { start: part.end, end: input.original.length },
    ]);
    for (const r of rows) {
      assert.equal(r.form, "omit");
      assert.equal(r.range, undefined);
      assert.deepEqual(r.reasons, ["retired", "by:" + change]);
    }
  });

  it("keeps ambiguous, unmarked, short, mutated, edited and cross-issuer candidates in full", async () => {
    for (const bad of ["", " ", "x\ny", 3, null])
      assert.equal(validTrustedInput({ ...template("T"), parts: [{ id: "p", start: 0, end: 1, shareKey: bad }] }), false);
    const a = template("A"), b = template("B");
    const named = template("named");
    delete named.parts![0]!.shareKey;
    const short = template("tiny", "tiny");
    const role = template("role");
    role.parts![0]!.shareKey = "distinct";
    const cases = [
      [a, [template("B", tail, "other")]], [a, [named]], [a, [role]], [a, [template("B", tail + " ")]],
      [short, [template("small", "tiny")]], [a, [b, template("C")]],
      [a, [b, { ...template("unresolved"), relation: { kind: "unspecified" as const }, requestId: "A" }]],
      [a, [b, { ...template("change"), requestId: "A", relation: { kind: "supplement" as const, target: a.sourceKey } }]],
    ] as const;
    for (const [first, rest] of cases) {
      const previous = appendInput(newSources("u3", "b", 1), first);
      let held = newSources("u3", "b", 2);
      for (const input of rest) held = appendInput(held, input);
      const plan = planInputs([...previous.inputs, ...held.inputs], new Set(), held).plan!;
      assert.doesNotMatch(JSON.stringify(plan), /"sharedWith"/);
    }
    const old = await f.receive(a);
    await f.next();
    await f.receive({ ...b, focusRequestIds: ["B"] });
    await f.next();
    await f.restart();
    assert.equal(f.named(old).form, "pointer");
    await f.receive(template("Clash", tail + "different"));
    assert.equal(f.named(old).form, "body");
  });
});
