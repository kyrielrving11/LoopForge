import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  buildCancelledEvent,
  buildEnforcementRejectedEvent,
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

/** v4.1.5: the runtime no longer produces this event kind, but the decoder
 *  must still read an old terminated document. Build the raw shape here. */
function terminated(round: number, attempt: number, checkId: string | null): GovernanceEvent {
  const event = {
    schemaVersion: GOVERNANCE_EVENT_SCHEMA_VERSION,
    eventId: "",
    eventSequence: 0,
    loopId: LOOP,
    kind: "enforcement_terminated" as const,
    branchId: ROOT,
    round,
    attempt,
    transactionId: `tx-${round}-${attempt}`,
    createdAt: "2026-01-01T00:00:00.000Z",
    payloadHash: "",
    checkId,
    stopReason: "enforcement_terminated" as const,
    reason: "terminated",
    findingIds: [],
  };
  event.eventId = deriveGovernanceEventId(event);
  event.payloadHash = governancePayloadHash(event as GovernanceEvent);
  return event as GovernanceEvent;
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
    const termination = terminated(2, 1, "progress_stall");
    const second = append(store, termination);
    assert.equal(second.status, "existing");
    assert.equal(second.event.kind, "cancelled");
    assert.equal(store.governanceEvents.get(LOOP)?.length, 1);
    const rejectedAfter = append(store, rejected(2, 1, "progress_stall"));
    assert.equal(rejectedAfter.status, "conflict");
  });

  it("keeps rejection events as audit history without a streak projection", () => {
    const store = new MemoryLoopStore();
    append(store, rejected(1, 1, "check-a"));
    append(store, rejected(2, 1, "check-a"));
    append(store, rejected(2, 2, "check-a"));
    append(store, rejected(2, 3, "check-b"));
    const history = buildCommittedHistory(store.listEntries(LOOP));
    assert.equal(history.rounds.length, 0);
    assert.equal(history.governanceEvents.length, 4);
    assert.equal(history.governance.valid, true);
    assert.equal(history.governance.terminal, null);
    assert.ok(!("rejection" in projection(history)),
      "v4.1.5 removed the machine rejection counter");
  });

  it("events never become rounds and a committed round does not erase them", () => {
    const store = new MemoryLoopStore();
    append(store, rejected(1, 1, "check-a"));
    append(store, rejected(1, 2, "check-a"));
    const before = buildCommittedHistory(store.listEntries(LOOP));
    assert.equal(before.rounds.length, 0, "events never enter the round window");
    assert.equal(before.governanceEvents.length, 2);
    // The accepted attempt 3 commits; the earlier attempts are history.
    store.appendEntry(committedFeedbackRound(1, {
      loopId: LOOP,
      branchId: ROOT,
      attempt: 3,
    }));
    const after = buildCommittedHistory(store.listEntries(LOOP));
    assert.equal(after.rounds.length, 1);
    assert.equal(after.governanceEvents.length, 2);
    assert.equal(after.governance.terminal, null);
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

    const terminatedEvent = terminated(3, 2, "check-a");
    const invalidReason = {
      ...terminatedEvent,
      stopReason: "invented_reason",
      payloadHash: "",
    } as unknown as GovernanceEvent;
    invalidReason.payloadHash = governancePayloadHash(invalidReason);
    assert.equal(decodeGovernanceEntry(entry(invalidReason))?.status, "invalid");
  });
});
