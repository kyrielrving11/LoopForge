import assert from "node:assert/strict";
import { afterEach, beforeEach } from "node:test";
import { SessionManager } from "../mcp/session.js";
import { DEFAULT_POLICY, resetPolicy, setPolicyForTest } from "../policy.js";
import type { LoopMemoryPatch, TrustedInput } from "../protocol.js";
import { MemoryLoopStore } from "./_helpers.js";

export const tail = '🧭 Keep "each" contract.\r\n'.repeat(20);
export function template(id: string, text = tail, issuer = "host"): TrustedInput {
  const prefix = "Work " + id + " 🪶\n";
  return { sourceKey: { source: issuer, messageId: id, revision: "1" },
    requestId: id, relation: { kind: "new" }, original: prefix + text + "\nEnd " + id,
    parts: [{ id: "common", start: prefix.length, end: prefix.length + text.length, shareKey: "contract" }] };
}

export function inputFixture(loopId: string) {
  let manager: SessionManager, store: MemoryLoopStore, sid: string;
  const handle = () => manager.getSubmissionHandle(sid)!;
  const held = () => manager.get(sid)!.roundSnapshot!;
  const artifact = () => held().promptArtifact!;
  const items = () => artifact().delivery!.items.filter(i => i.role === "input");
  const named = (ref: string) => items().find(i => i.ref === ref && i.partId === "common")!;
  async function receive(input: TrustedInput) {
    const r = await manager.receiveInput(handle(), input);
    assert.equal(r.incoming?.status, "stored", JSON.stringify(r.submissionError));
    return r.incoming!.localRef!;
  }
  async function next(memory_patch: LoopMemoryPatch = {}, fresh = true) {
    const r = await manager.advance(handle(), "", { decision: "continue", memory_patch,
      next_context: fresh ? "fresh_invocation" : "same_invocation" });
    assert.ok(r.submissionHandle, JSON.stringify(r.submissionError));
  }
  async function restart() {
    manager.close();
    manager = new SessionManager(store);
    sid = (await manager.resume(loopId))!.sessionId;
  }
  beforeEach(async () => {
    resetPolicy();
    setPolicyForTest({ ...DEFAULT_POLICY, state_file: { ...DEFAULT_POLICY.state_file, enabled: false },
      evidence: { ...DEFAULT_POLICY.evidence, providers: [], commands: [] } });
    store = new MemoryLoopStore();
    manager = new SessionManager(store);
    sid = (await manager.create({ loopId, task: "Root task", constraints: ["No release."] })).sessionId;
  });
  afterEach(() => { manager.close(); resetPolicy(); });
  return { loopId, handle, held, artifact, items, named, receive, next, restart,
    get manager() { return manager; }, get store() { return store; } };
}
