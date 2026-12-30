import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { planInputs } from "../input-plan.js";
import { MemorySources } from "../memory-sources.js";
import type { InputPart, InputPartSpec, TrustedInput } from "../protocol.js";
import { appendInput, newSources, validTrustedInput } from "../round-sources.js";
import { inputFixture, tail, template } from "./_input-fixture.js";

const f = inputFixture("context-u4-scope");
function scoped(id: string, scope: InputPartSpec["scope"], text = tail, issuer = "host") {
  const input = template(id, text, issuer);
  if (scope) input.parts![0]!.scope = scope;
  return input;
}
function statement(id: string, inactiveRequestIds?: string[]): TrustedInput {
  return { sourceKey: { source: "host", messageId: id, revision: "1" },
    requestId: id, original: "Update " + id, relation: { kind: "new" },
    ...(inactiveRequestIds ? { inactiveRequestIds } : {}) };
}
function status(ref: string) {
  const result = f.manager.getSourceView(f.loopId, "inputs", { select: "read", refs: [ref], partId: "common" });
  return (result.items as { status: string }[])[0]!.status;
}

describe("U4 / only the issuer defines the scope of its explicit parts", () => {
  it("keeps supplements of unresolved, withdrawn and fully replaced targets out of scope, focus and openings", async () => {
    const limit = await f.receive(scoped("limit", "request"));
    const source = statement("base");
    await f.receive(source);
    const withdrawal = { ...statement("withdrawn"), requestId: "base", relation: {
      kind: "withdraw" as const, target: source.sourceKey, range: { whole: true as const } } };
    await f.receive(withdrawal);
    const invalid = { ...statement("unknown"), requestId: "base", relation: { kind: "unspecified" as const } };
    await f.receive(invalid);
    const older = { ...statement("earlier"), requestId: "base" };
    await f.receive(older);
    await f.receive({ ...statement("replacement"), requestId: "base", relation: {
      kind: "replace", target: older.sourceKey, range: { whole: true } } });
    const unresolved: string[] = [];
    const targets = [source, withdrawal, invalid, older];
    for (const target of targets) {
      const extra = { ...template("child-" + target.sourceKey.messageId), requestId: "base",
        focusRequestIds: ["base"], inactiveRequestIds: ["limit"],
        relation: { kind: "supplement" as const, target: target.sourceKey } };
      const ref = await f.receive(extra);
      unresolved.push(ref);
      assert.equal(status(ref), "unresolved");
      assert.equal(status(limit), "active");
      const catalog = new MemorySources();
      catalog.expose({ sources: f.held().sources }, f.held().sources.inputs.length);
      assert.equal(catalog.hasInputPart(ref, "common"), false);
      assert.equal(catalog.currentRequest(), null);
    }
    await f.next();
    await f.restart();
    for (const ref of unresolved) {
      assert.equal(status(ref), "unresolved");
      assert.ok(f.items().some(i => i.ref === ref && i.reasons.includes("unresolved")));
    }
    assert.ok(!f.items().some(i => i.reasons.includes("input_focus")));
    assert.equal(status(limit), "active");
  });

  it("keeps a supplement anchored to a partially surviving original, including its unnamed text", async () => {
    const source = template("parent");
    await f.receive(source);
    await f.receive({ ...statement("edited"), requestId: "parent", relation: {
      kind: "withdraw", target: source.sourceKey, range: { partIds: ["common"] } } });
    const ref = await f.receive({ ...template("child"), requestId: "parent", focusRequestIds: ["parent"],
      relation: { kind: "supplement", target: source.sourceKey } });
    assert.equal(status(ref), "active");
    assert.ok(f.named(ref).reasons.includes("input_focus"));
  });

  it("keeps limits, unclassified text and gaps. Only explicit historical background and ended scopes become read routes", async () => {
    const root = structuredClone(f.held().operatorAcceptance);
    const a = await f.receive(scoped("A", "request"));
    const foreign = await f.receive(scoped("A", "request", tail, "other"));
    const always = await f.receive(scoped("always", "persistent"));
    const raw = await f.receive(template("raw"));
    const note = await f.receive(scoped("note", "reference"));
    assert.equal(f.named(note).form, "body");
    await f.next();
    await f.receive({ ...statement("B"), focusRequestIds: ["B"] });
    assert.equal(f.named(a).form, "body");
    assert.equal(f.named(note).form, "pointer");
    assert.equal(status(note), "reference");
    const declaration = await f.receive(statement("C", ["A"]));
    await f.next({}, false);
    await f.restart();
    for (const ref of [a, note]) {
      const item = f.named(ref);
      assert.equal(item.form, "pointer");
      assert.equal(item.sharedWith, undefined);
      assert.equal(item.bodyRange, undefined);
      assert.equal(item.gap, undefined);
      assert.ok(item.reasons.includes("read_on_demand"));
      assert.match(f.artifact().renderedPrompt.slice(...item.range!), /view=inputs select=read/);
    }
    assert.equal(status(a), "inactive_request");
    for (const ref of [foreign, always, raw]) {
      assert.equal(f.named(ref).form, "body");
      assert.equal(status(ref), "active");
    }
    assert.deepEqual(f.held().operatorAcceptance, root);
    const prompt = f.artifact().renderedPrompt;
    for (const text of ["Work A", "End A", "Work note", "End note", "No release.", "select=task"])
      assert.ok(prompt.includes(text));
    const view = f.manager.getSourceView(f.loopId, "current", { select: "details" });
    const full = (view.items as { active: InputPart[] }[])[0]!.active;
    assert.equal(full.filter(p => p.text === tail).length, 5);
    assert.deepEqual(full.filter(p => p.inactiveBy).map(p => [p.localRef, p.inactiveBy]), [[a, declaration]]);
    assert.ok(f.named(a).reasons.includes("by:" + declaration));
    assert.deepEqual(full.find(p => p.localRef === a && p.partId)?.request, { source: "host", requestId: "A" });
    assert.equal(full.find(p => p.localRef === note && p.partId)?.scope, "reference");
    await f.receive({ ...statement("D"), focusRequestIds: ["A"] });
    assert.equal(f.named(a).form, "body");
    assert.equal(status(a), "inactive_request");
    assert.match(f.artifact().renderedPrompt.slice(...f.named(a).range!), /review only/);
    await f.receive({ ...statement("E", []), focusRequestIds: [] });
    assert.equal(status(a), "active");
    assert.equal(f.named(a).form, "body");
  });

  it("refuses unknown and foreign exclusions before writes, and never applies a historical exclusion to a reused ID", async () => {
    await f.receive(scoped("B", "request", tail, "other"));
    await f.receive(template("raw"));
    const a = await f.receive(scoped("A", "request"));
    for (const ids of [["A", "A"], ["B"], ["future"], ["raw"], [""]]) {
      const before = structuredClone(f.store.listEntries(f.loopId));
      const r = await f.manager.receiveInput(f.handle(), statement("S", ids));
      assert.equal(r.submissionError?.code, "invalid_argument");
      assert.deepEqual(f.store.listEntries(f.loopId), before);
    }
    const bad = template("bad");
    assert.equal(validTrustedInput({ ...bad, parts: [{ ...bad.parts![0], scope: "automatic" }] }), false);
    await f.next();
    const control = statement("C", ["A"]);
    await f.receive(control);
    const later = await f.receive({ ...scoped("next", "request"), requestId: "A" });
    assert.equal(status(a), "inactive_request");
    assert.equal(status(later), "active");
    await f.receive({ ...statement("W"), requestId: "C",
      relation: { kind: "withdraw", target: control.sourceKey, range: { whole: true } } });
    assert.equal(status(a), "active");
  });

  it("does not share incompatible roles or collapse new, unresolved, edited or restored material", async () => {
    const a = await f.receive(scoped("A", "persistent"));
    const b = await f.receive(scoped("B", "reference"));
    await f.next();
    await f.receive(scoped("C", "request"));
    assert.equal(f.named(a).form, "body");
    assert.equal(f.named(b).form, "pointer");
    await f.receive({ ...statement("unresolved"), relation: { kind: "unspecified" } });
    assert.equal(f.named(b).form, "body");
    const old = appendInput(newSources("old", "branch", 1), scoped("A", "reference"));
    const held = appendInput(newSources("new", "redo", 2), scoped("B", "reference"));
    const ref = old.inputs[0]!.localRef;
    const result = planInputs([...old.inputs, ...held.inputs], new Set([ref]), held);
    assert.equal(result.current.priorBranch?.[0]?.requiresRevalidation, true);
    assert.doesNotMatch(JSON.stringify(result.plan), /"indexed"|"sharedWith"/);
    const catalog = new MemorySources();
    catalog.expose({ sources: old }, 0);
    assert.equal(catalog.hasInputPart(ref, "common"), false);
    catalog.expose({ sources: old }, 1);
    assert.equal(catalog.hasInputPart(ref, "common"), true);
    catalog.resetRequest();
    assert.equal(catalog.hasInputPart(ref, "common"), false);
  });
});
