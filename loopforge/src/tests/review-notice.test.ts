import assert from "node:assert/strict";
import { test } from "node:test";
import { memoryDisplay, inputKey, type DeliveryContext } from "../context-delivery.js";
import { loopMemoryView, LOOP_MEMORY_LIMITS } from "../loop-memory.js";

const note = "Keep the figures by region";
const entry = { id: "sample", text: note, round: 1 };
function marked(text = note) {
  const view = loopMemoryView([{ ...entry, text }]);
  const v = view.versions[0]!;
  v.revisit = { markedAt: v.versionRef, textRef: v.textRef };
  return view;
}

test("a review hint never displaces explicitly selected work at a character boundary", () => {
  const plain = loopMemoryView([entry]), view = marked();
  plain.showNext = [entry.id];
  view.showNext = [entry.id];
  const before = structuredClone(view);
  const normal = memoryDisplay(plain);
  const wide = memoryDisplay(view);
  const tight = memoryDisplay(view, undefined, normal.text.length);
  assert.deepEqual(tight, normal);
  assert.match(wide.text, /1 marked for review/);
  for (const display of [wide, tight]) {
    assert.deepEqual(display.shown, [entry.id]);
    assert.match(display.text.slice(...display.items[0]!.range!), /Keep the figures/);
  }
  assert.deepEqual(view, before);
});

test("multibyte selections have priority over the review hint at the UTF-8 boundary", () => {
  const small = marked("x");
  small.expanded = [entry.id];
  const bytes = LOOP_MEMORY_LIMITS.displayBytes - Buffer.byteLength(memoryDisplay(small).text) + 2;
  const view = marked("文".repeat(Math.ceil(bytes / 3)));
  view.expanded = [entry.id];
  const display = memoryDisplay(view);
  assert.ok(Buffer.byteLength(display.text) <= LOOP_MEMORY_LIMITS.displayBytes);
  assert.deepEqual(display.shown, [entry.id]);
  assert.doesNotMatch(display.text, /marked for review/);
});

test("independent input expansion keeps its reservation, and a shelved note stays readable with no arrival", () => {
  const view = marked();
  const ctx: DeliveryContext = { scope: "held", event: "lost", independent: true, head: "head" };
  const key = inputKey("ref", "body");
  const costs = new Map([[key, 200]]);
  view.opening = { source: "selection", scope: "held", round: 1,
    items: [{ kind: "input", ref: "ref", partId: "body", version: "ref" }] };
  const plain = structuredClone(view);
  delete plain.versions[0]!.revisit;
  const min = memoryDisplay(plain, ctx, Infinity, costs).text.length + 200;
  const tight = memoryDisplay(view, ctx, min, costs);
  assert.equal(tight.inputChoices.get(key), "expand");
  assert.doesNotMatch(tight.text, /marked for review/);
  const quiet = memoryDisplay(view, undefined, 0);
  assert.match(quiet.text, /1 marked for review/);
  assert.ok(!quiet.text.includes(note));
  assert.doesNotMatch(memoryDisplay(plain).text, /marked for review/);
});

test("an independent opening names only omitted selections and preserves body offsets and input space", () => {
  const ctx: DeliveryContext = { scope: "held", event: "lost", independent: true, head: "head" };
  const ids = ["first", "second", "third", "fourth"];
  const view = loopMemoryView([entry, { ...entry, id: "private" },
    ...ids.map(id => ({ ...entry, id, text: "文".repeat(3000) }))]);
  view.showNext = [entry.id, ...ids];
  view.opening = { source: "input", scope: "held", round: 1,
    items: [{ kind: "input", ref: "ref", partId: "body", version: "ref" }] };
  const key = inputKey("ref", "body");
  const costs = new Map([[key, 200]]);
  const wide = memoryDisplay(view, ctx, Infinity, costs);
  assert.match(wide.text, /"memoryIds":\["first","second","third"\].*more IDs via view=current select=draft/);
  assert.doesNotMatch(wide.text, /private|fourth|文/);
  const budget = wide.text.length + 200 - 1;
  const tight = memoryDisplay(view, ctx, budget, costs);
  assert.ok(tight.text.length + 200 <= budget);
  for (const result of [wide, tight]) {
    assert.ok(Buffer.byteLength(result.text) <= LOOP_MEMORY_LIMITS.displayBytes);
    assert.equal(result.inputChoices.get(key), "expand");
    assert.deepEqual(result.shown, [entry.id]);
    assert.deepEqual(result.omitted, ids);
    assert.equal(result.text.slice(...result.items[0]!.range!), "- [sample] (r1) " + note);
    assert.ok(result.items.slice(1).every(item => item.gap === "display_budget" && !item.range));
  }
});

test("even at zero room a missed selection has a lookup path without growing the mandatory notice", () => {
  const view = marked();
  view.showNext = [entry.id];
  const ctx: DeliveryContext = { scope: "held", event: "takeover", independent: true, head: "head" };
  const mandatory = memoryDisplay(view, undefined, 0);
  const tight = memoryDisplay(view, ctx, 0);
  assert.ok(tight.text.length <= mandatory.text.length);
  assert.match(tight.text, /1 omitted\nloopforge_status\(view=memory\).*view=current select=draft/);
  assert.match(tight.text, /1 marked for review/);
  assert.ok(!tight.text.includes(note));
  assert.deepEqual(tight.items, mandatory.items);
});
