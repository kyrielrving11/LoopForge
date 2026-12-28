import assert from "node:assert/strict";
import { test } from "node:test";
import { SessionManager } from "../mcp/session.js";
import { DEFAULT_POLICY, resetPolicy, setPolicyForTest } from "../policy.js";
import type { TrustedInput } from "../protocol.js";
import { MemoryLoopStore, evaluationFor } from "./_helpers.js";

const loopId = "publication";
const task = "Prepare the next anonymous edition.";
const privacy = "Anonymize the interviewees in every edition.";
const request = (i: number) => "draft-" + i;
const body = (i: number) => "Copy for " + i + " · " + ("Paragraph " + i + " 🧭. ").repeat(70);
const limit = (i: number) => "Always retain attribution rule " + i + ".";

function input(i: number, scoped: boolean): TrustedInput {
  const requestId = request(i), persistent = i ? "" : privacy;
  const original = persistent + body(i) + limit(i);
  return {
    original, relation: { kind: "new" }, sourceKey: { source: "desk", messageId: requestId, revision: "1" },
    requestId, focusRequestIds: [requestId],
    ...(scoped && {
      inactiveRequestIds: Array.from({ length: i }, (_, n) => request(n)),
      parts: [...(persistent ? [{ id: "privacy", start: 0, end: privacy.length, scope: "persistent" as const }] : []),
        { id: "copy", start: persistent.length, end: persistent.length + body(i).length, scope: "request" as const }],
    }),
  };
}

async function simulate(scoped: boolean) {
  const store = new MemoryLoopStore();
  let manager = new SessionManager(store);
  try {
    const first = await manager.create({ loopId, task }, input(0, scoped));
    let session = first.sessionId;
    const held = () => manager.get(session)!.roundSnapshot!;
    const handle = () => manager.getSubmissionHandle(session)!;
    const refs: string[] = [];
    for (let i = 0; i < 8; i++) {
      if (i) {
        const result = await manager.advance(handle(), evaluationFor({ nextContext: "fresh_invocation" }));
        assert.equal(result.round, i + 1);
        manager.close();
        manager = new SessionManager(store);
        session = (await manager.resume(loopId))!.sessionId;
        assert.ok(!held().promptArtifact!.renderedPrompt.includes(body(i)));
        assert.equal((await manager.receiveInput(handle(), input(i, scoped))).incoming?.status, "stored");
      }
      refs.push(held().sources.inputs[0]!.localRef);
      const prompt = held().promptArtifact!.renderedPrompt;
      assert.equal(prompt.includes(task), i === 0);
      assert.equal(prompt.includes(privacy), scoped || i === 0);
      assert.ok(prompt.includes(body(i)));
      assert.ok(prompt.includes("select=task"));
      for (let k = 0; k <= i; k++) {
        assert.equal(prompt.includes(limit(k)), scoped || k === i, "gaps in a segmented request stay visible");
        assert.equal(prompt.includes(body(k)), k === i);
        const original = manager.getSourceView(loopId, "inputs", { select: "read", refs: [refs[k]!] });
        assert.equal((original.items as TrustedInput[])[0]!.original, input(k, scoped).original);
      }
    }
    const plan = held().promptArtifact!.delivery!;
    const pointers = plan.items.filter(i => i.role === "input" && i.form === "pointer").length;
    if (scoped) {
      // A full replacement of the issuer's exclusion list can reopen one
      // earlier commission while preserving another commission's limits.
      const update = await manager.receiveInput(handle(), {
        sourceKey: { source: "desk", messageId: "again", revision: "1" }, requestId: request(1),
        original: "Revise only the quotation.", focusRequestIds: [request(1)],
        inactiveRequestIds: [0, 2, 3, 4, 5, 6].map(request),
        relation: { kind: "supplement", target: input(1, true).sourceKey },
      });
      assert.equal(update.incoming?.status, "stored");
      for (const text of [body(1), body(7), privacy, limit(0)]) assert.ok(update.prompt!.includes(text));
      assert.ok(!update.prompt!.includes(body(0)));
    }
    return { pointers, bytes: plan.promptBytes };
  } finally { manager.close(); }
}

test("earlier whole requests remain retrievable, scoped drafts preserve gaps and permit reinstatement", async t => {
  resetPolicy();
  setPolicyForTest({ ...DEFAULT_POLICY, state_file: { ...DEFAULT_POLICY.state_file, enabled: false },
    evidence: { ...DEFAULT_POLICY.evidence, providers: [], commands: [] } });
  try {
    const raw = await simulate(false), scoped = await simulate(true);
    assert.equal(raw.pointers, 7);
    assert.equal(scoped.pointers, 7);
    assert.ok(raw.bytes < scoped.bytes, "explicit persistent limits and gaps stay in the scoped prompt");
    t.diagnostic(JSON.stringify({ fixture: "synthetic-publication", raw, scoped }));
  } finally { resetPolicy(); }
});
