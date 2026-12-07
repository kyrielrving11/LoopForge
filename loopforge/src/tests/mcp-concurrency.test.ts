/** v4.1.0: process-level concurrency guarantees.
 *
 * These tests pin the behavior the transport refactor exists for:
 * - read-only requests never queue behind an in-flight mutation;
 * - one workspace means evidence capture is serialized across loops;
 * - a control decision fences every write the in-flight attempt would make.
 */

import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  MemoryLoopStore,
} from "./_helpers.js";
import { SessionManager } from "../mcp/session.js";
import { TOOL_HANDLERS } from "../mcp/tools.js";
import {
  registerEvidenceProvider,
  unregisterEvidenceProvider,
} from "../evidence-provider.js";
import type { EvidenceProvider } from "../evidence-provider.js";
import type { MachineObservation } from "../protocol.js";
import {
  DEFAULT_POLICY,
  resetPolicy,
  setPolicyForTest,
} from "../policy.js";

const TEST_PROVIDER = "concurrency-test";

function observation(phase: "before" | "after"): MachineObservation {
  const now = Date.now();
  return {
    schemaVersion: 1,
    providerId: TEST_PROVIDER,
    kind: "custom",
    phase,
    startedAt: now,
    finishedAt: now,
    status: "observed",
    files: [],
    data: {},
  };
}

function useProvider(provider: EvidenceProvider): void {
  registerEvidenceProvider(TEST_PROVIDER, () => provider);
  setPolicyForTest({
    ...DEFAULT_POLICY,
    evidence: {
      ...DEFAULT_POLICY.evidence,
      providers: [TEST_PROVIDER],
      commands: [],
    },
  });
}

const STOP_EVALUATION = {
  outcome: "success",
  output_summary: "no more work",
  should_continue: false,
  memory_patch: { upsert: [], remove: [] },
};

afterEach(() => {
  unregisterEvidenceProvider(TEST_PROVIDER);
  resetPolicy();
});

describe("MCP concurrency — workspace and read-only lanes", () => {
  it("serializes evidence capture across different loops sharing one workspace", async () => {
    let active = 0;
    let maxActive = 0;
    useProvider({
      name: TEST_PROVIDER,
      kind: "custom",
      async capture(context) {
        active++;
        maxActive = Math.max(maxActive, active);
        await new Promise((resolveWait) => setTimeout(resolveWait, 40));
        active--;
        return observation(context?.phase ?? "after");
      },
    });
    const store = new MemoryLoopStore();
    const mgr = new SessionManager(store);
    try {
      const [first, second] = await Promise.all([
        mgr.create({ task: "loop A", loopId: "workspace-a" }),
        mgr.create({ task: "loop B", loopId: "workspace-b" }),
      ]);
      assert.ok(first.prompt);
      assert.ok(second.prompt);
      assert.equal(maxActive, 1,
        "the one workspace mutates/observes one provider at a time");
    } finally {
      mgr.close();
    }
  });

  it("answers status without waiting for an in-flight next", async () => {
    let afterStarted: () => void = () => {};
    const afterBegan = new Promise<void>((resolveStarted) => {
      afterStarted = resolveStarted;
    });
    useProvider({
      name: TEST_PROVIDER,
      kind: "custom",
      async capture(context) {
        if (context?.phase === "after") {
          afterStarted();
          await new Promise((resolveWait) => setTimeout(resolveWait, 120));
        }
        return observation(context?.phase ?? "after");
      },
    });
    const store = new MemoryLoopStore();
    const mgr = new SessionManager(store);
    try {
      const started = await mgr.create({ task: "read-only lane", loopId: "read-lane" });
      const handle = mgr.getSubmissionHandle(started.sessionId);
      const next = TOOL_HANDLERS.loopforge_next(mgr, {
        submissionHandle: handle,
        evaluation: STOP_EVALUATION,
      });
      await afterBegan;
      const statusStartedAt = Date.now();
      const status = await TOOL_HANDLERS.loopforge_status(mgr, {
        sessionId: started.sessionId,
      });
      assert.ok(Date.now() - statusStartedAt < 100,
        "status is served while the after-evidence command is still running");
      assert.equal(status.status, "running");
      const nextResult = await next;
      assert.equal(nextResult.stopReason, "completed");
    } finally {
      mgr.close();
    }
  });

  it("pause fences the in-flight attempt before its after evidence settles", async () => {
    let afterStarted: () => void = () => {};
    const afterBegan = new Promise<void>((resolveStarted) => {
      afterStarted = resolveStarted;
    });
    useProvider({
      name: TEST_PROVIDER,
      kind: "custom",
      async capture(context) {
        if (context?.phase === "after") {
          afterStarted();
          await new Promise((resolveWait) => setTimeout(resolveWait, 120));
        }
        return observation(context?.phase ?? "after");
      },
    });
    const store = new MemoryLoopStore();
    const mgr = new SessionManager(store);
    try {
      const started = await mgr.create({ task: "pause fence", loopId: "pause-fence" });
      const handle = mgr.getSubmissionHandle(started.sessionId);
      const next = mgr.advance(handle, "", STOP_EVALUATION);
      await afterBegan;
      assert.equal(mgr.pause(started.sessionId).status, "paused");
      const result = await next;
      assert.equal(result.sessionStatus, "paused");
      assert.equal(result.prompt, null);
      assert.equal(result.stopReason, undefined);
      assert.equal(mgr.get(started.sessionId)?.currentRound, 1,
        "the cursor did not advance");
      assert.equal(store.readRound("pause-fence", 1), null,
        "no feedback document was committed after the pause");
      assert.equal(
        store.listEntries("pause-fence").filter((entry) =>
          entry.task_type === "feedback").length,
        0,
      );
    } finally {
      mgr.close();
    }
  });

  it("stop fences the in-flight attempt and removes the live session", async () => {
    let afterStarted: () => void = () => {};
    const afterBegan = new Promise<void>((resolveStarted) => {
      afterStarted = resolveStarted;
    });
    useProvider({
      name: TEST_PROVIDER,
      kind: "custom",
      async capture(context) {
        if (context?.phase === "after") {
          afterStarted();
          await new Promise((resolveWait) => setTimeout(resolveWait, 120));
        }
        return observation(context?.phase ?? "after");
      },
    });
    const store = new MemoryLoopStore();
    const mgr = new SessionManager(store);
    try {
      const started = await mgr.create({ task: "stop fence", loopId: "stop-fence" });
      const handle = mgr.getSubmissionHandle(started.sessionId);
      const next = mgr.advance(handle, "", STOP_EVALUATION);
      await afterBegan;
      assert.equal(mgr.delete(started.sessionId), true);
      const result = await next;
      assert.equal(result.sessionStatus, "stopped");
      assert.equal(result.prompt, null);
      assert.equal(mgr.get(started.sessionId), undefined);
      assert.equal(store.readRound("stop-fence", 1), null,
        "the cancelled attempt committed no feedback");
      const cancelled = store.governanceEvents.get("stop-fence") ?? [];
      assert.equal(cancelled.filter((event) => event.kind === "cancelled").length, 1,
        "the stop is one committed governance decision");
    } finally {
      mgr.close();
    }
  });

  it("serializes concurrent starts of the same loopId to one winner", async () => {
    useProvider({
      name: TEST_PROVIDER,
      kind: "custom",
      async capture(context) {
        await new Promise((resolveWait) => setTimeout(resolveWait, 10));
        return observation(context?.phase ?? "after");
      },
    });
    const store = new MemoryLoopStore();
    const mgr = new SessionManager(store);
    try {
      const results = await Promise.allSettled([
        mgr.create({ task: "same loop A", loopId: "duplicate-start" }),
        mgr.create({ task: "same loop B", loopId: "duplicate-start" }),
      ]);
      const fulfilled = results.filter((result) => result.status === "fulfilled");
      const rejected = results.filter((result) => result.status === "rejected");
      assert.equal(fulfilled.length, 1, "exactly one start wins");
      assert.equal(rejected.length, 1);
      assert.equal((rejected[0] as PromiseRejectedResult).reason.code, "loop_exists");
      assert.equal(
        store.listEntries("duplicate-start").filter((entry) =>
          entry.task_type === "session_state").length,
        1,
        "the losing start leaves no second session document",
      );
    } finally {
      mgr.close();
    }
  });

  it("maps a lost lease to a typed conflict with zero committed rows", async () => {
    useProvider({
      name: TEST_PROVIDER,
      kind: "custom",
      capture: (context) => observation(context?.phase ?? "after"),
    });
    const store = new MemoryLoopStore();
    const mgr = new SessionManager(store);
    try {
      const started = await mgr.create({ task: "lease loss", loopId: "lease-loss" });
      const handle = mgr.getSubmissionHandle(started.sessionId);
      // Drop write authority the way the renewal timer does.
      mgr.get(started.sessionId)!.leaseToken = undefined;
      const result = await mgr.advance(handle, "", STOP_EVALUATION);
      assert.equal(result.submissionError?.code, "lease_conflict");
      assert.equal(store.readRound("lease-loss", 1), null);
    } finally {
      mgr.close();
    }
  });
});
