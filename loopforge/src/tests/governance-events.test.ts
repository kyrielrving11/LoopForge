import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  buildCancelledEvent,
  buildEnforcementRejectedEvent,
  buildEnforcementTerminatedEvent,
  decodeGovernanceEntry,
  deriveGovernanceEventId,
  deriveGovernanceProjection,
  governancePayloadHash,
} from "../governance-events.js";
import { buildCommittedHistory } from "../history.js";
import { committedFeedbackRound, MemoryLoopStore } from "./_helpers.js";
import { rootBranchId } from "../round-transaction.js";
import {
  GOVERNANCE_EVENT_SCHEMA_VERSION,
  type GovernanceEvent,
} from "../protocol.js";

const LOOP = "governance-test";
const ROOT = rootBranchId(LOOP);

function rejected(
  round: number,
  attempt: number,
  checkId: string,
  branchId = ROOT,
  createdAt = "2026-01-01T00:00:00.000Z",
) {
  return buildEnforcementRejectedEvent({
    loopId: LOOP,
    branchId,
    round,
    attempt,
    transactionId: `tx-${round}-${attempt}`,
    checkId,
    reason: `reason ${checkId}`,
    notice: `notice ${checkId}`,
    findingIds: [],
    createdAt,
  });
}

function append(store: MemoryLoopStore, event: GovernanceEvent) {
  return store.appendGovernanceEvent({
    schemaVersion: GOVERNANCE_EVENT_SCHEMA_VERSION,
    loopId: LOOP,
    event,
  }, { fence: { ownerId: "unit-test", leaseEpoch: 0 } });
}

function projection(history: ReturnType<typeof buildCommittedHistory>) {
  return history.governance;
}

describe("governance events", () => {
  it("uses one stable decision identity per attempt, independent of the check", () => {
    assert.equal(
      deriveGovernanceEventId({
        kind: "enforcement_rejected",
        loopId: LOOP,
        branchId: ROOT,
        round: 2,
        attempt: 3,
      }),
      deriveGovernanceEventId({
        kind: "enforcement_rejected",
        loopId: LOOP,
        branchId: ROOT,
        round: 2,
        attempt: 3,
      }),
    );
    assert.notEqual(
      deriveGovernanceEventId({
        kind: "enforcement_rejected",
        loopId: LOOP,
        branchId: ROOT,
        round: 2,
        attempt: 3,
      }),
      deriveGovernanceEventId({
        kind: "enforcement_rejected",
        loopId: LOOP,
        branchId: ROOT,
        round: 2,
        attempt: 4,
      }),
    );
    const a = rejected(2, 3, "check-a");
    const b = rejected(2, 3, "check-b");
    assert.equal(a.eventId, b.eventId, "the attempt, not the check, is the decision unit");
    assert.notEqual(a.payloadHash, b.payloadHash);
  });

  it("allocates one sequence per event and treats a duplicate as a no-op", () => {
    const store = new MemoryLoopStore();
    const first = rejected(1, 1, "check-a");
    const appended = append(store, first);
    assert.equal(appended.status, "appended");
    assert.equal(appended.event.eventSequence, 1);
    const duplicate = append(store, first);
    assert.equal(duplicate.status, "existing");
    assert.equal(duplicate.event.eventSequence, 1);
    assert.equal(store.governanceEvents.get(LOOP)?.length, 1);
    const second = append(store, rejected(1, 2, "check-a"));
    assert.equal(second.status, "appended");
    assert.equal(second.event.eventSequence, 2);
  });

  it("a second terminal decision returns the first", () => {
    const store = new MemoryLoopStore();
    const cancellation = buildCancelledEvent({
      loopId: LOOP,
      branchId: ROOT,
      round: 1,
      attempt: 1,
      transactionId: null,
      sessionId: "session-a",
    });
    assert.equal(append(store, cancellation).status, "appended");
    const termination = buildEnforcementTerminatedEvent({
      loopId: LOOP,
      branchId: ROOT,
      round: 2,
      attempt: 1,
      transactionId: "tx-2-1",
      checkId: "progress_stall",
      stopReason: "enforcement_terminated",
      reason: "stalled",
      findingIds: [],
    });
    const second = append(store, termination);
    assert.equal(second.status, "existing");
    assert.equal(second.event.kind, "cancelled");
    assert.equal(store.governanceEvents.get(LOOP)?.length, 1);
    const rejectedAfter = append(store, rejected(2, 1, "progress_stall"));
    assert.equal(rejectedAfter.status, "conflict");
  });

  it("derives the same-check streak after the last committed round", () => {
    const store = new MemoryLoopStore();
    append(store, rejected(1, 1, "check-a"));
    append(store, rejected(2, 1, "check-a"));
    append(store, rejected(2, 2, "check-a"));
    append(store, rejected(2, 3, "check-b"));
    const history = buildCommittedHistory(store.listEntries(LOOP));
    assert.equal(history.rounds.length, 0);
    assert.equal(history.governanceEvents.length, 4);
    assert.equal(projection(history).rejection.consecutive, 1);
    assert.equal(projection(history).rejection.checkId, "check-b");
    assert.equal(history.governance.valid, true);
  });

  it("a committed round resets the streak and events never become rounds", () => {
    const store = new MemoryLoopStore();
    append(store, rejected(1, 1, "check-a"));
    append(store, rejected(1, 2, "check-a"));
    const before = buildCommittedHistory(store.listEntries(LOOP));
    assert.equal(projection(before).rejection.consecutive, 2);
    assert.equal(before.rounds.length, 0, "events never enter the round window");
    // The accepted attempt 3 commits; the earlier attempts are history.
    store.appendEntry(committedFeedbackRound(1, {
      loopId: LOOP,
      branchId: ROOT,
      attempt: 3,
    }));
    const after = buildCommittedHistory(store.listEntries(LOOP));
    assert.equal(after.rounds.length, 1);
    assert.equal(after.governanceEvents.length, 2);
    assert.equal(projection(after).rejection.consecutive, 0);
    assert.equal(projection(after).rejection.checkId, null);
  });

  it("reports an unsupported governance document as unavailable", () => {
    const store = new MemoryLoopStore();
    store.entries.push({
      task_id: `loop:${LOOP}:governance:evt-000000000000000000000000`,
      task_type: "governance_event",
      loop_id: LOOP,
      governance_unavailable: {
        eventId: "evt-000000000000000000000000",
        schemaVersion: 99,
      },
    });
    const history = buildCommittedHistory(store.listEntries(LOOP));
    assert.equal(history.governanceUnavailable.length, 1);
    assert.equal(history.governance.valid, false);
    assert.match(history.governance.invalidReason ?? "", /unsupported/);
  });

  it("payload hashes ignore context but change with the decision", () => {
    const base = rejected(3, 2, "check-a");
    const later = rejected(3, 2, "check-a", ROOT, "2027-01-01T00:00:00.000Z");
    assert.equal(governancePayloadHash(base), governancePayloadHash(later));
    assert.notEqual(
      governancePayloadHash(base),
      governancePayloadHash(rejected(3, 2, "check-b")),
    );
  });

  it("rejects malformed event identities, finding lists and stop reasons", () => {
    const base = rejected(3, 2, "check-a");
    const entry = (event: unknown) => ({
      task_id: `loop:${LOOP}:governance:${base.eventId}`,
      task_type: "governance_event",
      loop_id: LOOP,
      governance_event: event,
    }) as never;

    assert.equal(decodeGovernanceEntry(entry({
      ...base,
      eventId: "evt-000000000000000000000000",
    }))?.status, "invalid");
    assert.equal(decodeGovernanceEntry(entry({
      ...base,
      findingIds: ["f-12345678", 7],
    }))?.status, "invalid");

    const terminated = buildEnforcementTerminatedEvent({
      loopId: LOOP,
      branchId: ROOT,
      round: 3,
      attempt: 2,
      transactionId: "tx-3-2",
      checkId: "check-a",
      stopReason: "enforcement_terminated",
      reason: "terminated",
      findingIds: [],
    });
    const invalidReason = {
      ...terminated,
      stopReason: "invented_reason",
      payloadHash: "",
    } as unknown as GovernanceEvent;
    invalidReason.payloadHash = governancePayloadHash(invalidReason);
    assert.equal(decodeGovernanceEntry(entry(invalidReason))?.status, "invalid");
  });
});
