/** v4.0.1 — legacy rounds are reported, never recompiled over. */

import { beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { LegacyHistoryError } from "../errors.js";
import { resetPolicyMetrics } from "../policy-metrics.js";
import { TOOL_HANDLERS } from "../mcp/tools.js";
import { SessionManager } from "../mcp/session.js";
import { legacyTransactionRounds } from "../committed-round.js";
import {
  ROUND_TRANSACTION_SCHEMA_VERSION,
  parseRoundTransactionSnapshot,
} from "../round-transaction.js";
import { committedFeedbackRound, MemoryLoopStore } from "./_helpers.js";

const LOOP_ID = "legacy-loop";

function storeWithLegacyRound(): MemoryLoopStore {
  const store = new MemoryLoopStore();
  const feedback = committedFeedbackRound(1, { loopId: LOOP_ID, outcome: "success" });
  const transaction = (feedback.loop_lineage as Record<string, unknown>)
    .round_transaction as Record<string, unknown>;
  (transaction.snapshot as Record<string, unknown>).schemaVersion = 5;
  store.appendEntry(feedback);
  store.appendEntry({
    task_id: `loop:${LOOP_ID}:session`,
    task_type: "session_state",
    loop_id: LOOP_ID,
    task: "Legacy task",
    loop_lineage: {
      loop_id: LOOP_ID,
      status: "running",
      current_round: 2,
      max_rounds: 10,
    },
  });
  return store;
}

describe("legacy history guard", () => {
  beforeEach(() => {
    resetPolicyMetrics();
  });

  it("resume refuses to recompile over an undecodable round", async () => {
    const store = storeWithLegacyRound();
    const manager = new SessionManager(store);
    await assert.rejects(
      () => manager.resume(LOOP_ID),
      (error: unknown) => error instanceof LegacyHistoryError &&
        error.rounds.includes(1),
    );
  });

  it("the resume tool maps the guard to legacy_history", async () => {
    const store = storeWithLegacyRound();
    const manager = new SessionManager(store);
    const result = await TOOL_HANDLERS.loopforge_resume(manager, { loopId: LOOP_ID });
    assert.equal(result.error, "legacy_history");
    assert.deepEqual(
      (result.details as Record<string, unknown>).rounds,
      [1],
    );
  });

  it("autoResumeAll skips a legacy loop instead of aborting startup", () => {
    const store = storeWithLegacyRound();
    const manager = new SessionManager(store);
    assert.equal(manager.autoResumeAll(), 0);
  });

  it("health exposes the legacy round count", () => {
    const store = storeWithLegacyRound();
    const manager = new SessionManager(store);
    assert.equal(manager.getHealth(LOOP_ID)?.legacy_rounds, 1);
  });

  it("audit reports a legacy-only loop instead of pretending it is empty", () => {
    const store = storeWithLegacyRound();
    const manager = new SessionManager(store);
    const audit = manager.getAudit(LOOP_ID);
    assert.ok(audit);
    assert.deepEqual(audit?.rounds, []);
    assert.deepEqual(audit?.legacyRounds, [1]);
  });

  it("v4.1.2: a current-schema round without memory_patch is reported, not dropped", () => {
    const entry = committedFeedbackRound(1, { loopId: "legacy-shape" });
    const snapshot = ((entry.loop_lineage as Record<string, unknown>)
      .round_transaction as Record<string, unknown>)
      .snapshot as Record<string, unknown>;
    const evaluation = snapshot.evaluation as Record<string, unknown>;
    delete evaluation.memory_patch;
    assert.equal(parseRoundTransactionSnapshot(snapshot), null,
      "the decoder refuses the shape");
    assert.deepEqual(
      legacyTransactionRounds([entry]).map((round) => [round.round, round.envelope]),
      [[1, "evaluation"]],
      "the same loss is reported instead of vanishing",
    );
  });
});

describe("v4.1.4 — a 4.1.3 store fails closed", () => {
  // 4.1.3 wrote schema-13 transactions without the held round's dreams.
  const PREVIOUS = ROUND_TRANSACTION_SCHEMA_VERSION - 1;

  beforeEach(() => {
    resetPolicyMetrics();
  });

  it("a schema-13 committed round is legacy and blocks resume", async () => {
    const loopId = "legacy-413-round";
    const store = new MemoryLoopStore();
    const feedback = committedFeedbackRound(1, { loopId, outcome: "partial" });
    const snapshot = ((feedback.loop_lineage as Record<string, unknown>)
      .round_transaction as Record<string, unknown>)
      .snapshot as Record<string, unknown>;
    snapshot.schemaVersion = PREVIOUS;
    delete snapshot.dreams;
    store.appendEntry(feedback);
    store.appendEntry({
      task_id: `loop:${loopId}:session`,
      task_type: "session_state",
      loop_id: loopId,
      task: "Upgraded loop",
      loop_lineage: {
        loop_id: loopId,
        status: "running",
        current_round: 2,
        max_rounds: 10,
      },
    });
    assert.deepEqual(
      legacyTransactionRounds(store.listEntries(loopId)).map((round) =>
        [round.round, round.schemaVersion, round.envelope]),
      [[1, PREVIOUS, "transaction"]],
    );
    const manager = new SessionManager(store);
    assert.equal(manager.autoResumeAll(), 0, "startup skips the loop");
    const result = await TOOL_HANDLERS.loopforge_resume(manager, { loopId });
    assert.equal(result.error, "legacy_history");
    assert.deepEqual((result.details as Record<string, unknown>).rounds, [1]);
  });

  it("a 4.1.3 held snapshot is never silently recompiled", async () => {
    const loopId = "legacy-413-held";
    const store = new MemoryLoopStore();
    const mgr = new SessionManager(store);
    let held: Record<string, unknown>;
    try {
      await mgr.create({ task: "Held across the upgrade", loopId });
      held = structuredClone(
        mgr.getByLoopId(loopId)!.roundSnapshot!) as unknown as Record<string, unknown>;
    } finally {
      mgr.close();
    }
    held.schemaVersion = PREVIOUS;
    delete held.dreams;
    const document = store.readSession(loopId)!;
    store.writeSession(loopId, {
      ...document,
      entry: {
        ...document.entry,
        loop_lineage: {
          ...(document.entry.loop_lineage as Record<string, unknown>),
          status: "running",
          round_snapshot: held,
        },
      },
    });

    const restarted = new SessionManager(store);
    try {
      assert.equal(restarted.autoResumeAll(), 0,
        "startup skips it instead of rebuilding a fresh round");
      const result = await TOOL_HANDLERS.loopforge_resume(restarted, { loopId });
      assert.equal(result.error, "legacy_history");
      assert.deepEqual((result.details as Record<string, unknown>).rounds, [1]);
      const after = (store.readSession(loopId)!.entry.loop_lineage as
        Record<string, unknown>).round_snapshot as Record<string, unknown>;
      assert.equal(after.schemaVersion, PREVIOUS, "the held attempt is not rewritten");
      assert.equal("dreams" in after, false);
    } finally {
      restarted.close();
    }
  });
});
