/** B1 differential cases. The unchanged 4.1.8 oracle lives at 183b218. */
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { SessionManager } from "../mcp/session.js";
import { TOOL_HANDLERS, validateToolDispatchInput } from "../mcp/tools.js";
import { DEFAULT_POLICY, resetPolicy, setPolicyForTest } from "../policy.js";
import { MemoryLoopStore, evaluationFor, installFailingRequiredCommand } from "./_helpers.js";

beforeEach(() => {
  resetPolicy();
  setPolicyForTest({
    ...DEFAULT_POLICY,
    state_file: { ...DEFAULT_POLICY.state_file, enabled: false },
    evidence: { ...DEFAULT_POLICY.evidence, providers: [], commands: [] },
  });
});
afterEach(() => resetPolicy());

const first = "original-b0-U17";
const next = "replacement-b0-U18";
const note = "tentative-b0-M3";
const success = () => evaluationFor({ decision: "complete" });

describe("B1 / intake, submission and delivery", () => {
  for (const route of ["continue", "complete", "reject"] as const) {
    it(`submits the old work with another input: ${route}`, async () => {
      if (route === "reject") installFailingRequiredCommand();
      const store = new MemoryLoopStore();
      const manager = new SessionManager(store);
      const loopId = "baseline-" + route;
      try {
        const start = await manager.create({
          task: "Repair the importer", loopId,
        });
        const held = await manager.recompileHeld(start.submissionHandle, first);
        const saved = await manager.dream(held.submissionHandle, {
          upsert: [{ id: "m3", text: note }], display: [{ id: "m3", expanded: true }],
        }, "full");
        assert.match(saved.prompt!, new RegExp(note));
        const result = await manager.advance(saved.submissionHandle, route === "continue" ? evaluationFor() : success(),
          { currentUserInstruction: next });
        assert.equal(result.submissionError, undefined);
        const received = route === "continue" || route === "reject";
        assert.equal(result.incoming?.status, received ? "stored" : "not_received");
        assert.equal(result.inputDelivery, received ? "prepared" : "none");
        if (received) {
          assert.ok(result.incoming?.localRef);
          const found = manager.getSourceView(loopId, "inputs",
            { select: "read", refs: [result.incoming.localRef] });
          assert.ok(JSON.stringify(found).includes(next));
        }
        const committed = store.readRound(loopId, 1);
        if (route === "reject") {
          assert.equal(committed, null);
          assert.equal(result.round, 1);
          assert.equal(result.contextReason, "enforcement_retry");
          assert.ok(result.prompt?.includes(next));
          assert.ok(result.prompt?.includes(note));
          assert.ok(!result.prompt?.includes(first));
          const again = await manager.advance(result.submissionHandle, success());
          assert.equal(again.contextReason, "enforcement_retry");
          assert.equal(again.contextMode, "same_round_retry");
          assert.equal(manager.get(start.sessionId)?.roundSnapshot?.attempt, 3);
          return;
        }
        assert.ok(committed);
        assert.ok(JSON.stringify(committed).includes(first));
        assert.ok(!JSON.stringify(committed).includes(next));
        if (route === "continue") {
          assert.equal(result.round, 2);
          assert.equal(result.contextMode, "same_invocation");
          assert.ok(result.prompt?.includes(next));
          assert.ok(result.prompt?.includes(note));
        } else {
          assert.equal(result.stopReason, "completed");
          assert.equal(result.prompt, null);
          assert.ok(!JSON.stringify(store.listEntries(loopId)).includes(next));
        }
      } finally { manager.close(); }
    });
  }

  it("reopens with held memory and reads retained reports only on demand", async () => {
    installFailingRequiredCommand();
    const store = new MemoryLoopStore();
    const manager = new SessionManager(store);
    const loopId = "baseline-history";
    const pending = "uncommitted-b0-M4";
    const report = "report-start".padEnd(4556, "x") + "TAIL-MARKER";
    try {
      const start = await manager.create({ task: "Repair the importer", loopId });
      const saved = await manager.dream(start.submissionHandle, {
        upsert: [{ id: "m3", text: note }], display: [{ id: "m3", expanded: true }],
      }, "full");
      const nextRound = await manager.advance(saved.submissionHandle, evaluationFor({ outputSummary: report }));
      const held = await manager.dream(nextRound.submissionHandle, {
        upsert: [{ id: "m4", text: pending }], display: [{ id: "m4", expanded: true }],
      });
      const retry = await manager.advance(held.submissionHandle, success());
      assert.equal(retry.contextReason, "enforcement_retry");
      const resumed = await manager.resume(loopId, { invocationLost: true });
      assert.ok(resumed);
      assert.equal(resumed.contextReason, "invocation_recovery");
      assert.equal(resumed.round, 2);
      for (const [result, level] of [
        [saved, "L2"], [nextRound, "L1"], [retry, "L0"], [resumed, "L2"],
      ] as const) {
        assert.equal(result.level, level.toLowerCase());
        assert.doesNotMatch(result.prompt!, /Level:/);
        assert.ok(result.prompt?.includes(note));
      }
      assert.ok(resumed.prompt?.includes(pending));
      assert.ok(JSON.stringify(store.readRound(loopId, 1)).includes(report));
      assert.equal(store.readRound(loopId, 2), null);
      const explain = JSON.stringify(await TOOL_HANDLERS.loopforge_status(manager, {
        loopId, view: "explain", round: 1,
      }));
      const index = JSON.stringify(await TOOL_HANDLERS.loopforge_status(manager, { view: "history", select: "timeline", loopId }));
      assert.ok(!index.includes("report-start"));
      const replay = JSON.stringify(await TOOL_HANDLERS.loopforge_status(manager, { view: "history", select: "timeline", loopId, detail: true }));
      for (const history of [explain, replay]) {
        assert.ok(history.includes(report));
        assert.ok(!history.includes(pending));
      }
      assert.ok(!explain.includes(note));
      const memory = await TOOL_HANDLERS.loopforge_status(manager, { loopId, view: "memory", memoryIds: ["m3"] });
      assert.ok(JSON.stringify(memory).includes(note));
      assert.ok(!replay.includes(note));
      assert.deepEqual(manager.getSubmissionHandle(start.sessionId), resumed.submissionHandle);
    } finally { manager.close(); }
  });

  it("retains unkeyed originals, rekeys A-B-A and ignores ordinary updates during pause", async () => {
    const store = new MemoryLoopStore();
    const manager = new SessionManager(store);
    const loopId = "baseline-pause";
    try {
      const start = await manager.create({ task: "Pause input", loopId });
      const a = await manager.recompileHeld(start.submissionHandle, first);
      const same = await manager.recompileHeld(a.submissionHandle, "  " + first + "\n");
      assert.notDeepEqual(same.submissionHandle, a.submissionHandle);
      assert.equal((manager.getSourceView(loopId, "inputs").items as { inputs: { original: string }[] }[])[0]!.inputs.at(-1)?.original,
        "  " + first + "\n");
      const b = await manager.recompileHeld(same.submissionHandle, next);
      const again = await manager.recompileHeld(b.submissionHandle, first);
      assert.notDeepEqual(again.submissionHandle, a.submissionHandle);
      assert.equal(manager.pause(start.sessionId).status, "paused");
      const paused = await manager.recompileHeld(again.submissionHandle, "pause-marker");
      assert.equal(paused.sessionStatus, "paused");
      assert.ok(!JSON.stringify(store.listEntries(loopId)).includes("pause-marker"));
    } finally { manager.close(); }
  });

  it("accepts the four source views and a fifth revision without exposing shelved text", async () => {
    const manager = new SessionManager(new MemoryLoopStore());
    const loopId = "baseline-dream";
    try {
      for (const view of ["current", "inputs", "memory", "history"]) {
        validateToolDispatchInput("loopforge_status", { loopId, view });
      }
      assert.throws(() => validateToolDispatchInput("loopforge_status", { loopId, view: "unknown" }));
      validateToolDispatchInput("loopforge_status", { loopId, view: "handle" });
      const start = await manager.create({ task: "Write notes", loopId });
      for (let n = 1; n <= 5; n++) {
        const submissionHandle = manager.getSubmissionHandle(start.sessionId);
        const res = await TOOL_HANDLERS.loopforge_dream(manager, {
          submissionHandle, memory_patch: { upsert: [{ id: "m3", text: note + n }] },
        });
        assert.equal(res.error, undefined);
        assert.ok(!String(res.prompt).includes(note + n));
        assert.notDeepEqual(manager.getSubmissionHandle(start.sessionId), submissionHandle);
        const read = manager.getSourceView(loopId, "memory", { memoryIds: ["m3"] });
        assert.ok(JSON.stringify(read.items).includes(note + n));
      }
    } finally { manager.close(); }
  });
});
