/** v4.1.0 Phase 4 — review follow-ups.
 *
 *  - `create()` fails closed on an unreadable governance projection instead of
 *    registering a session every later mutation guard refuses.
 *  - A persisted-stopped / in-memory-running crash window reports the committed
 *    stop reason and detail from the same stopped-loop summary a cold read uses.
 *  - Derived policy rates are `null` (unknown) when the durable projection is
 *    incomplete, never `0`.
 */

import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";

import { LoopExistsError } from "../errors.js";
import { SessionManager } from "../mcp/session.js";
import { TOOL_HANDLERS } from "../mcp/tools.js";
import { resetPolicy } from "../policy.js";
import { MemoryLoopStore } from "./_helpers.js";
import {
  buildCommittedHistory,
} from "../history.js";
import {
  buildCancelledEvent,
  deriveGovernanceEventId,
} from "../governance-events.js";
import {
  GOVERNANCE_EVENT_SCHEMA_VERSION,
} from "../protocol.js";
import { leaseTokenOf } from "../lease.js";
import { rootBranchId } from "../round-transaction.js";
import {
  derivePolicyMetrics,
  mergePolicyMetrics,
  policyMetrics,
} from "../policy-metrics.js";
import type { VaultEntry } from "../loop-store.js";

function unavailableGovernance(loopId: string): VaultEntry {
  return {
    task_id: `loop:${loopId}:governance:unavailable:evt-x.json`,
    task_type: "governance_event",
    loop_id: loopId,
    governance_unavailable: { eventId: "evt-x", schemaVersion: 99 },
  };
}

describe("v4.1.0 — create fails closed on unreadable governance", () => {
  afterEach(() => {
    resetPolicy();
  });

  it("refuses the loop before registering a session or writing a round", async () => {
    const store = new MemoryLoopStore();
    const loopId = "governance-create";
    store.appendEntry(unavailableGovernance(loopId));
    const manager = new SessionManager(store);
    await assert.rejects(
      () => manager.create({ task: "do work", loopId }),
      (error: unknown) =>
        error instanceof LoopExistsError && error.reason === "governance",
    );
    assert.equal(manager.getByLoopId(loopId), undefined);
    assert.equal(store.readRound(loopId, 1), null, "no compile or evidence ran");
  });

  it("maps the MCP start refusal to loop_exists + reason=governance", async () => {
    const store = new MemoryLoopStore();
    const loopId = "governance-start";
    store.appendEntry(unavailableGovernance(loopId));
    const manager = new SessionManager(store);
    const result = await TOOL_HANDLERS.loopforge_start(manager, {
      task: "do work",
      loopId,
    });
    assert.equal(result.error, "loop_exists");
    assert.equal(
      (result.details as Record<string, unknown>).reason,
      "governance",
    );
  });
});

describe("v4.1.0 — status crash window", () => {
  afterEach(() => {
    resetPolicy();
  });

  it("reports the committed stop reason and detail for a projected stop", async () => {
    const store = new MemoryLoopStore();
    const manager = new SessionManager(store);
    const loopId = "status-crash-window";
    try {
      const started = await manager.create({ task: "keep working", loopId });
      const lineage = store.readSession(loopId)!.entry.loop_lineage!;
      const token = leaseTokenOf(lineage);
      assert.ok(token);
      const event = buildCancelledEvent({
        loopId,
        branchId: rootBranchId(loopId),
        round: 1,
        attempt: 1,
        transactionId: null,
        sessionId: "other-process-session",
      });
      assert.equal(deriveGovernanceEventId(event), event.eventId);
      store.appendGovernanceEvent({
        schemaVersion: GOVERNANCE_EVENT_SCHEMA_VERSION,
        loopId,
        event,
      }, { fence: token! });

      const status = await TOOL_HANDLERS.loopforge_status(manager, {
        sessionId: started.sessionId,
      });
      assert.equal(status.status, "stopped");
      assert.equal(status.loopStopReason, "cancelled");
      assert.equal(typeof status.stopDetail, "string");
      assert.match(String(status.stopDetail), /cancelled/);
    } finally {
      manager.close();
    }
  });
});

describe("v4.1.0 — derived rates never read unknown as zero", () => {
  it("returns null rates for an incomplete projection", () => {
    const loopId = "rate-incomplete";
    const history = buildCommittedHistory([unavailableGovernance(loopId)]);
    assert.equal(history.governance.valid, false);
    const derived = derivePolicyMetrics(loopId, history);
    assert.equal(derived.projectionIncomplete, true);
    assert.equal(derived.acceptanceRate, null);
    assert.equal(derived.evidenceAvailabilityRate, null);

    const merged = mergePolicyMetrics(derived, policyMetrics.snapshot(loopId));
    assert.equal(merged.projectionIncomplete, true);
    assert.equal(merged.acceptanceRate, null);
    assert.equal(merged.evidenceAvailabilityRate, null);
  });

  it("keeps a complete, empty projection at zero", () => {
    const history = buildCommittedHistory([]);
    const derived = derivePolicyMetrics("rate-complete", history);
    assert.equal(derived.projectionIncomplete, false);
    assert.equal(derived.acceptanceRate, 0);
    assert.equal(derived.evidenceAvailabilityRate, 0);
  });
});
