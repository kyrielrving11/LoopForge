/** v4.1.7 WP4 — `loopforge_status` view="handle".
 *
 *  The minimal re-anchor for an Agent that still holds the prompt but lost the
 *  submissionHandle. It computes no metrics, receipts, history narrative or
 *  workspace observation, never writes, and shares ONE deliverability
 *  projection with the full session view.
 */

import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resetPolicy } from "../policy.js";
import { SessionManager } from "../mcp/session.js";
import { TOOL_HANDLERS } from "../mcp/tools.js";
import { FileLoopStore } from "../loop-store.js";
import { buildEnforcementRejectedEvent } from "../governance-events.js";
import { GOVERNANCE_EVENT_SCHEMA_VERSION } from "../protocol.js";
import { MemoryLoopStore, committedBacktrackRound, committedFeedbackRound } from "./_helpers.js";

afterEach(() => resetPolicy());
resetPolicy();

function toolStatus(
  mgr: SessionManager,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  return TOOL_HANDLERS.loopforge_status(mgr, args);
}

function treeSnapshot(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir).sort()) {
      const path = join(dir, name);
      const stat = statSync(path);
      if (stat.isDirectory()) {
        out.push(`d:${path}`);
        walk(path);
      } else {
        out.push(
          `f:${path}:${stat.size}:${stat.mtimeMs}:` +
          readFileSync(path, "utf8").length,
        );
      }
    }
  };
  walk(root);
  return out;
}

describe("conditional pause after failed host delivery", () => {
  it("only pauses the named, live transaction and leaves stale attempts untouched", async () => {
    const store = new MemoryLoopStore();
    const mgr = new SessionManager(store);
    const loopId = "withdraw-prompt";
    try {
      const { sessionId } = await mgr.create({ task: "Deliver once", loopId });
      const handle = mgr.getSubmissionHandle(sessionId)!;
      const before = JSON.stringify(store.listEntries(loopId));
      for (const submissionHandle of [null, { ...handle, extra: true }, { ...handle, sessionId: "other" },
        { ...handle, roundId: "other" }, { ...handle, transactionId: "other" }]) {
        const reply = await TOOL_HANDLERS.loopforge_pause(mgr, { sessionId, submissionHandle });
        assert.equal(reply.error, "submission_handle_mismatch");
        assert.equal(mgr.get(sessionId)!.status, "running");
        assert.equal(JSON.stringify(store.listEntries(loopId)), before);
      }
      const paused = await TOOL_HANDLERS.loopforge_pause(mgr, { sessionId, submissionHandle: handle });
      assert.equal(paused.status, "paused");
      assert.equal(paused.round, 1);
      assert.equal(store.rounds.size, 0);
      const resumed = await mgr.unpause(loopId);
      assert.equal(resumed?.round, 1);
      assert.equal(mgr.get(sessionId)!.status, "running");
    } finally { mgr.close(); }
  });

  it("does not interrupt a queued revision, or pause the prompt it replaces", async () => {
    const mgr = new SessionManager(new MemoryLoopStore());
    try {
      const { sessionId } = await mgr.create({ task: "Revision", loopId: "withdraw-busy" });
      const handle = mgr.getSubmissionHandle(sessionId)!;
      const revision = mgr.dream(handle, { upsert: [{ id: "note", text: "A revised observation" }] });
      assert.equal(mgr.pauseIfHeld(sessionId, handle), null);
      await revision;
      assert.notDeepEqual(mgr.getSubmissionHandle(sessionId), handle);
      assert.equal(mgr.pauseIfHeld(sessionId, handle), null);
      assert.equal(mgr.get(sessionId)!.status, "running");
    } finally { mgr.close(); }
  });
});

describe("v4.1.7 — status view=handle", () => {
  it("returns the same handle as the full session view, plus the held guidanceId", async () => {
    resetPolicy();
    const store = new MemoryLoopStore();
    const mgr = new SessionManager(store);
    try {
      const started = await mgr.create({ task: "Handle view", loopId: "handle-view" });
      const sessionView = await toolStatus(mgr, { sessionId: started.sessionId });
      const handleView = await toolStatus(mgr, {
        sessionId: started.sessionId,
        view: "handle",
      });
      assert.equal(handleView.view, "handle");
      assert.deepEqual(handleView.submissionHandle, sessionView.submissionHandle);
      assert.equal(handleView.workDeliveryRef, started.deliveryRef);
      assert.match(String(handleView.workDeliveryRef), /^[0-9a-f]{64}$/);
      assert.equal(handleView.round, 1);
      assert.equal(handleView.attempt, 1);
      assert.equal(handleView.status, "running");
      assert.equal(handleView.next, "loopforge_next");
      assert.equal(handleView.guidanceId, sessionView.guidanceId);
      assert.equal(
        handleView.guidanceId,
        mgr.get(started.sessionId)?.roundSnapshot?.promptArtifact?.guidanceId,
      );
      // The reduced view carries no metrics, receipt, workspace observation
      // or full status fields.
      for (const forbidden of [
        "metrics", "last_submission", "evidencePosture", "capability",
        "checkpoints", "prompt",
      ]) {
        assert.equal(forbidden in handleView, false,
          `view=handle must not compute ${forbidden}`);
      }
    } finally {
      mgr.close();
    }
  });

  it("performs zero Vault writes and never claims or renews a lease", async () => {
    resetPolicy();
    const root = mkdtempSync(join(tmpdir(), "loopforge-handle-write-"));
    try {
      const store = new FileLoopStore(join(root, "vault"));
      const mgr = new SessionManager(store);
      try {
        const started = await mgr.create({ task: "Zero write", loopId: "handle-zero" });
        const before = treeSnapshot(join(root, "vault"));
        const result = await toolStatus(mgr, {
          sessionId: started.sessionId,
          view: "handle",
        });
        assert.ok(result.submissionHandle);
        assert.deepEqual(treeSnapshot(join(root, "vault")), before,
          "view=handle is read-only");
      } finally {
        mgr.close();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("withholds the handle when the held round already committed", async () => {
    resetPolicy();
    const store = new MemoryLoopStore();
    const mgr = new SessionManager(store);
    try {
      const started = await mgr.create({ task: "Committed held", loopId: "handle-committed" });
      const session = mgr.get(started.sessionId)!;
      store.appendEntry(committedFeedbackRound(1, { loopId: "handle-committed" }), {
        fence: session.leaseToken,
      });
      const result = await toolStatus(mgr, {
        sessionId: started.sessionId,
        view: "handle",
      });
      assert.equal(result.submissionHandle, null);
      assert.equal(result.reason, "round_already_committed");
      assert.equal(result.next, "loopforge_resume");
      const before = JSON.stringify(store.listEntries("handle-committed"));
      assert.equal(mgr.pauseIfHeld(started.sessionId, started.submissionHandle), null);
      assert.equal(session.status, "running");
      assert.equal(JSON.stringify(store.listEntries("handle-committed")), before);
    } finally {
      mgr.close();
    }
  });

  it("withholds a parent handle between directive commit and redo installation", async () => {
    const store = new MemoryLoopStore();
    const mgr = new SessionManager(store);
    const loopId = "handle-directive";
    try {
      const started = await mgr.create({ task: "Directive", loopId });
      const session = mgr.get(started.sessionId)!;
      store.appendEntry(committedBacktrackRound(1, loopId, 0, { task: "Directive" }),
        { fence: session.leaseToken });
      const before = JSON.stringify(store.readSession(loopId));
      const result = await toolStatus(mgr, { loopId, view: "handle" });
      assert.equal(result.submissionHandle, null);
      assert.equal(result.reason, "round_already_committed");
      assert.equal(result.next, "loopforge_resume");
      assert.equal((await toolStatus(mgr, { loopId })).submissionHandle, null);
      assert.equal(JSON.stringify(store.readSession(loopId)), before);
    } finally {
      mgr.close();
    }
  });

  it("does not renew or deliver an expired lease even if its epoch matches", async () => {
    const store = new MemoryLoopStore();
    const mgr = new SessionManager(store);
    const loopId = "handle-expired";
    try {
      const started = await mgr.create({ task: "Expired lease", loopId });
      const session = store.readSession(loopId)!;
      session.entry.loop_lineage!.lease_expires_at = Date.now() - 1000;
      const before = JSON.stringify(session);
      const result = await toolStatus(mgr, { loopId, view: "handle" });
      assert.equal(result.submissionHandle, null);
      assert.equal(result.reason, "lease_lost");
      assert.equal(mgr.pauseIfHeld(started.sessionId, started.submissionHandle), null);
      assert.equal(mgr.get(started.sessionId)!.status, "running");
      assert.equal(JSON.stringify(store.readSession(loopId)), before);
    } finally {
      mgr.close();
    }
  });

  it("withholds the handle when a rejection decided the attempt", async () => {
    resetPolicy();
    const store = new MemoryLoopStore();
    const mgr = new SessionManager(store);
    try {
      const started = await mgr.create({ task: "Decided", loopId: "handle-decided" });
      const session = mgr.get(started.sessionId)!;
      store.appendGovernanceEvent({
        schemaVersion: GOVERNANCE_EVENT_SCHEMA_VERSION,
        loopId: "handle-decided",
        event: buildEnforcementRejectedEvent({
          loopId: "handle-decided",
          branchId: session.roundSnapshot!.branchId,
          round: 1,
          attempt: 1,
          transactionId: null,
          checkId: "required_command_failed",
          reason: "failed",
          notice: "rejected",
          findingIds: ["f1"],
          createdAt: "2026-01-01T00:00:00.000Z",
        }),
      }, { fence: session.leaseToken! });
      const result = await toolStatus(mgr, {
        sessionId: started.sessionId,
        view: "handle",
      });
      assert.equal(result.submissionHandle, null);
      assert.equal(result.reason, "attempt_decided");
      assert.equal(result.next, "loopforge_resume");
    } finally {
      mgr.close();
    }
  });

  it("withholds the handle when this process lost the lease", async () => {
    resetPolicy();
    const store = new MemoryLoopStore();
    const mgr = new SessionManager(store);
    try {
      const started = await mgr.create({ task: "Lease lost", loopId: "handle-lease" });
      const session = mgr.get(started.sessionId)!;
      session.leaseToken = undefined;
      const result = await toolStatus(mgr, {
        sessionId: started.sessionId,
        view: "handle",
      });
      assert.equal(result.submissionHandle, null);
      assert.equal(result.reason, "lease_lost");
      assert.equal(result.next, "loopforge_resume");
    } finally {
      mgr.close();
    }
  });

  it("returns the handle and the right next step for paused states", async () => {
    resetPolicy();
    const store = new MemoryLoopStore();
    const mgr = new SessionManager(store);
    try {
      const started = await mgr.create({ task: "Paused", loopId: "handle-paused" });
      mgr.pause(started.sessionId);
      const manual = await toolStatus(mgr, {
        sessionId: started.sessionId,
        view: "handle",
      });
      assert.ok(manual.submissionHandle);
      assert.equal(manual.status, "paused");
      assert.equal(manual.next, "loopforge_resume");
    } finally {
      mgr.close();
    }
  });

  it("routes a missing live session to resume instead of inventing a handle", async () => {
    resetPolicy();
    const store = new MemoryLoopStore();
    const mgr = new SessionManager(store);
    try {
      const result = await toolStatus(mgr, {
        loopId: "no-such-live-loop",
        view: "handle",
      });
      assert.equal(result.error, "session_not_found");
      assert.deepEqual(result.details, {
        next: "loopforge_resume",
        loopId: "no-such-live-loop",
      });
    } finally {
      mgr.close();
    }
  });

  it("never computes policy metrics for view=handle", async () => {
    resetPolicy();
    const store = new MemoryLoopStore();
    const mgr = new SessionManager(store);
    try {
      const started = await mgr.create({ task: "No metrics", loopId: "handle-metrics" });
      const original = mgr.getPolicyMetrics.bind(mgr);
      (mgr as unknown as { getPolicyMetrics: () => never }).getPolicyMetrics = () => {
        throw new Error("view=handle must not compute metrics");
      };
      try {
        const result = await toolStatus(mgr, {
          sessionId: started.sessionId,
          view: "handle",
        });
        assert.ok(result.submissionHandle);
      } finally {
        (mgr as unknown as { getPolicyMetrics: typeof original }).getPolicyMetrics = original;
      }
    } finally {
      mgr.close();
    }
  });
});
