import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { MemoryLoopStore, installFailingRequiredCommand } from "./_helpers.js";
import { SessionManager } from "../mcp/session.js";
import { DEFAULT_POLICY, resetPolicy, setPolicyForTest } from "../policy.js";
import type { HostControl } from "../protocol.js";
import { parseHostControl, parseTransition } from "../mcp/host-control.js";

const loopId = "host-handoff";
let store: MemoryLoopStore;
let manager: SessionManager;
let sid: string;
const handle = () => manager.getSubmissionHandle(sid)!;
const held = () => manager.get(sid)!.roundSnapshot!;
const prepare = async (operationId: string, cause: HostControl["cause"] = "agent_restart_held") => {
  const result = await manager.transitionHost(loopId, handle(), { action: "prepare", operationId,
    generation: manager.hostState(loopId)?.generation ?? 0, cause });
  assert.equal(result.control.phase, "prepared");
  return result.control;
};
const activation = (state: HostControl, name: string) => ({
  action: "activate" as const, operationId: state.operationId, generation: state.generation,
  deliveryRef: state.deliveryRef, promptHash: state.promptHash,
  instance: { instanceId: name, nativeId: "native-" + name, pid: 1234 },
});
const activate = (state: HostControl, name: string) =>
  manager.transitionHost(loopId, handle(), activation(state, name));

beforeEach(async () => {
  resetPolicy();
  setPolicyForTest({ ...DEFAULT_POLICY, state_file: { ...DEFAULT_POLICY.state_file, enabled: false },
    evidence: { ...DEFAULT_POLICY.evidence, providers: [], commands: [] } });
  store = new MemoryLoopStore();
  manager = new SessionManager(store);
  sid = (await manager.create({ loopId, task: "Finish the edit.", constraints: ["Preserve the draft."] })).sessionId;
  await activate(await prepare("boot", "start"), "one");
});
afterEach(() => { manager.close(); resetPolicy(); });

describe("B5 host ownership is separate from a held prompt", () => {
  it("derives reservation identity only from a live handle and a resolved request", async () => {
    const scope = (version: unknown) => manager.hostRequestScope(loopId, version);
    const before = handle();
    assert.equal(scope(before), null);
    const sourceKey = { source: "desk", messageId: "Q", revision: "1" };
    const requestId = "job";
    await manager.receiveInput(before, { sourceKey, original: "review", requestId, relation: { kind: "new" } });
    assert.equal(scope(before), null);
    const prior = structuredClone(store.listEntries(loopId));
    assert.deepEqual(scope(handle()), { source: "desk", requestId });
    assert.deepEqual(store.listEntries(loopId), prior);
    await manager.receiveInput(handle(), { sourceKey: { ...sourceKey, revision: "2" }, original: "withdraw",
      requestId, relation: { kind: "withdraw", target: sourceKey, range: { whole: true } } });
    assert.equal(scope(handle()), null);
  });

  it("retains attempt, before evidence, constraints and rejection during explicit L0 to L2 takeover", async () => {
    installFailingRequiredCommand();
    for (let attempt = 2; attempt <= 4; ++attempt) {
      const result = await manager.advance(handle(), "", { decision: "complete", memory_patch: {} });
      assert.equal(result.level, "l0");
      assert.equal(held().attempt, attempt);
      assert.equal(manager.hostState(loopId)?.generation, 1);
    }
    const old = structuredClone(held());
    const state = await prepare("retry");
    assert.equal(state.originalReason, "enforcement_retry");
    assert.equal(state.heldId, old.sources.heldId);
    const current = held();
    assert.equal(current.attempt, 4);
    assert.deepEqual(current.beforeEvidence, old.beforeEvidence);
    assert.deepEqual(current.retryContext, old.retryContext);
    assert.equal(current.promptArtifact!.contextReason, "agent_restart_held");
    assert.equal(current.promptArtifact!.level, "l2");
    assert.match(current.promptArtifact!.renderedPrompt, /Preserve the draft/);
    await activate(state, "two");
    assert.equal(manager.hostState(loopId)?.instance?.nativeId, "native-two");
  });

  it("rejects wrong delivery, duplicate native session, stale generation and a parallel operation", async () => {
    const state = await prepare("rotate");
    const good = activation(state, "two");
    for (const change of [{ promptHash: "a".repeat(64) }, { deliveryRef: "x" },
      { generation: 1 }, { instance: { ...good.instance, nativeId: "native-one" } }])
      await assert.rejects(manager.transitionHost(loopId, handle(), { ...good, ...change }));
    await assert.rejects(prepare("different"));
    assert.deepEqual(await prepare("rotate"), state);
    await activate(state, "two");
    await assert.rejects(prepare("rotate"));
    assert.throws(() => parseHostControl({ ...state, phase: "active" }));
    assert.throws(() => parseTransition({ ...good, instance: { ...good.instance, pid: 0 } }));
  });

  it("reconciles the same operation through core restart and confirms the chosen opening once", async () => {
    const result = await manager.dream(handle(), { upsert: [{ id: "memo", text: "One opening only." }],
      opening: { scope: "held", items: [{ kind: "memory", memoryId: "memo" }] } });
    assert.ok(result.dream?.applied, JSON.stringify(result.submissionError));
    const pending = await prepare("pending");
    assert.match(held().promptArtifact!.renderedPrompt, /One opening only/);
    assert.equal(held().sources.openingAcks?.length ?? 0, 0);
    const restart = async () => {
      manager.close();
      manager = new SessionManager(store);
      assert.equal(manager.autoResumeAll(), 0);
      sid = (await manager.resume(loopId))!.sessionId;
    };
    await restart();
    const prepared = await prepare("pending");
    assert.equal(prepared.generation, pending.generation);
    assert.equal(prepared.deliveryRef, pending.deliveryRef);
    const old = handle();
    await activate(prepared, "two");
    assert.equal(held().sources.openingAcks?.length, 1);
    await restart();
    const replay = await manager.transitionHost(loopId, old, activation(prepared, "two"));
    assert.ok(replay.replay);
    assert.deepEqual(replay.submissionHandle, handle());
    assert.equal(held().sources.openingAcks?.length, 1);
    await assert.rejects(activate(prepared, "three"));
  });

  it("B6 preserves a successor opening across revisions without reapplying the accepted evaluation", async () => {
    const sourceKey = { source: "desk", messageId: "U17", revision: "1" };
    const received = await manager.receiveInput(handle(), { sourceKey, original: "ORIGINAL",
      requestId: "Q17", relation: { kind: "new" } });
    assert.equal(received.incoming?.status, "stored");
    const accepted = await manager.advance(handle(), "", { decision: "continue", next_context: "fresh_invocation",
      memory_patch: { upsert: [{ id: "probe", text: "ONLY_AT_OPEN" }],
        opening: { scope: "successor", items: [{ kind: "memory", memoryId: "probe" }] } } });
    assert.equal(accepted.round, 2);
    const first = await prepare("successor", "successor");
    const revised = await manager.receiveInput(handle(), { sourceKey: { ...sourceKey, revision: "2" },
      original: "REPLACEMENT", requestId: "Q17", relation: { kind: "replace", target: sourceKey, range: { whole: true } } });
    assert.equal(revised.incoming?.status, "stored");
    await assert.rejects(activate(first, "two"));
    const second = await prepare("successor", "successor");
    assert.equal(second.generation, first.generation);
    assert.notEqual(first.deliveryRef, second.deliveryRef);
    const prompt = held().promptArtifact!.renderedPrompt;
    assert.match(prompt, /REPLACEMENT/);
    assert.doesNotMatch(prompt, /ORIGINAL/);
    assert.equal(prompt.split("ONLY_AT_OPEN").length, 2);
    assert.equal(held().sources.openingAcks?.length ?? 0, 0);
    await activate(second, "three");
    assert.equal(held().sources.openingAcks?.length, 1);
    assert.doesNotMatch(held().promptArtifact!.renderedPrompt, /ONLY_AT_OPEN/);
    const history = manager.getSourceView(loopId, "history").items;
    assert.ok(Array.isArray(history) && history.length === 1);
  });

  it("revokes an in-flight candidate on revision, even if the caller supplies the latest handle", async () => {
    const state = await prepare("edit");
    const work = await manager.receiveInput(handle(), {
      sourceKey: { source: "desk", messageId: "edit", revision: "2" },
      requestId: "Q18", original: "Keep only the corrected version.", relation: { kind: "new" },
    });
    assert.equal(work.incoming?.status, "stored");
    await assert.rejects(activate(state, "two"));
    const updated = await prepare("edit");
    assert.notEqual(updated.deliveryRef, state.deliveryRef);
    assert.equal(updated.generation, state.generation);
    assert.match(held().promptArtifact!.renderedPrompt, /Keep only the corrected version/);
    await activate(updated, "three");
  });
});
