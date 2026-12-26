import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { verifiedDelivery } from "../context-delivery.js";
import { TOOL_HANDLERS } from "../mcp/tools.js";
import type { DeliveryItem, OpeningSelection, TrustedInput } from "../protocol.js";
import { inputFixture, tail, template } from "./_input-fixture.js";

const f = inputFixture("context-u4-opening");
const part = (ref: string, partId = "common") => ({ kind: "input" as const, ref, partId });
const pick = (ref: string, scope: OpeningSelection["scope"] = "successor"): OpeningSelection =>
  ({ scope, items: [part(ref)] });
function background(id: string, text = tail) {
  const i = template(id, text);
  i.parts![0]!.scope = "reference";
  return i;
}
const inspect = async (ref: string, deliveryRef?: string) => {
  const result = await TOOL_HANDLERS.loopforge_status(f.manager,
    { loopId: f.loopId, view: "explain", section: "delivery", sourceRef: ref, ...(deliveryRef ? { deliveryRef } : {}) });
  return (result.items as { stage: string; item: DeliveryItem }[]).find(row => row.item.partId === "common")!;
};

describe("U3 + U4 / author-selected originals and shared display", () => {
  for (const fresh of [true, false]) it("expands in place only at an independent opening and confirms one receipt, fresh=" + fresh, async () => {
    const a = await f.receive(template("A"));
    await f.next();
    const b = await f.receive({ ...template("B"), focusRequestIds: ["B"] });
    assert.equal(f.named(a).sharedWith?.localRef, b);
    await f.next({ upsert: [{ id: "point", text: "CHECK_ME" }], show_next: ["point"],
      opening: { scope: "successor", items: [part(a), { kind: "memory", memoryId: "point" }] } }, fresh);
    if (!fresh) {
      assert.equal(f.named(a).form, "pointer");
      assert.equal(f.artifact().delivery!.openingSource, undefined);
      await f.manager.resume(f.loopId, { invocationLost: true });
    }
    const artifact = f.artifact(), plan = verifiedDelivery(artifact)!;
    assert.ok(plan.openingSource);
    assert.equal(f.named(a).form, "body");
    assert.equal(f.named(a).sharedWith, undefined);
    assert.equal(f.named(b).form, "body");
    assert.deepEqual(f.named(a).range, (await inspect(a)).item.range);
    assert.equal(artifact.renderedPrompt.split(JSON.stringify(tail)).length, 3);
    assert.equal(artifact.renderedPrompt.split("CHECK_ME").length, 2);
    assert.equal(plan.items.filter(i => i.reasons.includes("opening")).length, 2);
    assert.ok(f.named(a).reasons.includes("opening"));
    const before = structuredClone(f.store.listEntries(f.loopId));
    const exact = await TOOL_HANDLERS.loopforge_status(f.manager, { loopId: f.loopId, view: "inputs",
      select: "read", refs: [a], partId: "common", deliveryRef: plan.deliveryRef });
    assert.equal((exact.items as { text: string }[])[0]!.text, tail);
    assert.deepEqual(f.store.listEntries(f.loopId), before);
    const confirmed = await f.manager.confirmOpening(f.handle(), plan.deliveryRef, "new-host");
    assert.ok(confirmed.submissionHandle, JSON.stringify(confirmed.submissionError));
    assert.equal(f.named(a).form, "pointer");
    assert.equal(f.named(a).sharedWith?.localRef, b);
    assert.equal((await inspect(a, plan.deliveryRef)).stage, "confirmed");
    await f.restart();
    assert.equal(f.held().sources.openingAcks?.length, 1);
    assert.equal(f.named(a).form, "pointer");
    await f.next();
    assert.equal(f.artifact().delivery!.openingSource, undefined);
  });

  it("can reopen an inactive original for review without reactivating it or merging two parts", async () => {
    const old = background("old");
    old.parts![0]!.scope = "request";
    old.parts!.push({ id: "end", start: old.parts![0]!.end, end: old.original.length, scope: "persistent" });
    const a = await f.receive(old);
    await f.next();
    await f.receive({ ...template("B", "New task"), inactiveRequestIds: ["old"] });
    assert.equal(f.named(a).form, "pointer");
    const dream = await f.manager.dream(f.handle(), { opening: { scope: "held", items: [part(a), part(a, "end")] } });
    assert.equal(dream.dream?.applied, true);
    assert.equal(f.named(a).form, "pointer");
    await f.manager.resume(f.loopId, { invocationLost: true });
    const selected = f.items().filter(i => i.ref === a && i.reasons.includes("opening"));
    assert.deepEqual(selected.map(i => i.partId), ["common", "end"]);
    assert.match(f.artifact().renderedPrompt.slice(...f.named(a).range!), /Outside request scope.*review only/);
    assert.ok(f.named(a).reasons.includes("inactive_request"));
    assert.equal(JSON.parse(f.artifact().renderedPrompt.slice(...f.named(a).bodyRange!)), tail);
    assert.equal(f.artifact().renderedPrompt.split("End old").length, 2);
  });

  it("refuses unknown, future, duplicate and retired parts, keeping other valid selections after a partial edit", async () => {
    const old = background("A");
    const a = await f.receive(old);
    const { heldId, inputs } = f.held().sources;
    const ghost = heldId + "/u" + (inputs.length + 1);
    assert.notEqual(ghost, a);
    for (const items of [[part(a, "missing")], [part(ghost)], [part(a), part(a)],
        [{ kind: "input", ref: a }], [{ ...part(a), scope: "persistent" }]]) {
      const before = structuredClone(f.store.listEntries(f.loopId));
      const r = await f.manager.dream(f.handle(), { opening: { scope: "held", items } });
      assert.equal(r.submissionError?.code, "dream_invalid");
      assert.deepEqual(f.store.listEntries(f.loopId), before);
    }
    const result = await f.manager.dream(f.handle(), {
      upsert: [{ id: "watch", text: "STILL_VALID" }],
      opening: { scope: "held", items: [part(a), { kind: "memory", memoryId: "watch" }] },
    });
    assert.equal(result.dream?.applied, true);
    const edit: TrustedInput = { ...template("edit", "Different"), requestId: "A",
      relation: { kind: "replace", target: old.sourceKey, range: { partIds: ["common"] } } };
    await f.receive(edit);
    await f.restart();
    const refused = await f.manager.dream(f.handle(), { opening: pick(a, "held") });
    assert.equal(refused.submissionError?.code, "dream_invalid");
    await f.manager.resume(f.loopId, { invocationLost: true });
    assert.ok(f.artifact().renderedPrompt.includes("STILL_VALID"));
    assert.ok(!f.artifact().renderedPrompt.includes(JSON.stringify(tail)));
    assert.equal(f.items().some(i => i.reasons.includes("opening")), false);
  });

  it("keeps an ordered, readable gap when an author choice exceeds room, preserving unrelated constraints", async () => {
    const big = tail.repeat(230);
    const a = await f.receive(background("big", big));
    const b = await f.receive(background("small"));
    await f.next({ opening: { scope: "successor", items: [part(a), part(b)] } });
    const plan = f.artifact().delivery!;
    assert.match(f.artifact().renderedPrompt, /2 deferred by budget/);
    assert.equal(plan.coverage, "partial");
    assert.deepEqual(plan.requiredGaps, []);
    for (const ref of [a, b]) {
      const item = f.named(ref);
      assert.equal(item.form, "pointer");
      assert.ok(item.reasons.includes("opening"));
      assert.equal(item.gap, "display_budget");
      assert.equal(item.bodyRange, undefined);
    }
    assert.ok(f.artifact().renderedPrompt.includes("No release."));
    const page = f.manager.getSourceView(f.loopId, "inputs", { select: "read", refs: [a],
      partId: "common", deliveryRef: plan.deliveryRef });
    assert.equal(page.coverage, "partial");
    assert.ok(page.nextCursor);
  });

  it("drops a cancelled choice and does not revive it after a request change", async () => {
    const a = await f.receive(background("A"));
    await f.next();
    for (const patch of [{ opening: pick(a, "request") }, { opening: null }])
      assert.equal((await f.manager.dream(f.handle(), patch)).dream?.applied, true);
    await f.manager.resume(f.loopId, { invocationLost: true });
    assert.equal(f.named(a).form, "pointer");
    assert.equal((await f.manager.dream(f.handle(), { opening: pick(a, "request") })).dream?.applied, true);
    await f.receive(template("B"));
    await f.next();
    assert.equal(f.named(a).form, "pointer");
    assert.equal(f.artifact().delivery!.openingSource, undefined);
  });
});
