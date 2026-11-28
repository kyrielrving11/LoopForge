import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";
import { FileLoopStore } from "../loop-store.js";
import {
  SessionLeaseConflictError,
  VaultRoundCommitStore,
  VaultSessionStateStore,
} from "../storage.js";
import { RoundTransactionCoordinator, prepareRoundTransaction } from "../round-transaction.js";
import { buildCancelledEvent } from "../governance-events.js";
import { GOVERNANCE_EVENT_SCHEMA_VERSION, type SelfEvaluation } from "../protocol.js";
import { resetPolicy } from "../policy.js";
import { committedBacktrackRound, committedFeedbackRound } from "./_helpers.js";

const cleanup: string[] = [];

afterEach(() => {
  resetPolicy();
  while (cleanup.length > 0) {
    rmSync(cleanup.pop()!, { recursive: true, force: true });
  }
});

function continuingEvaluation(): SelfEvaluation {
  return {
    outcome: "failed",
    output_summary: "partial progress",
    should_continue: true,
    memory_patch: { upsert: [], remove: [] },
    next_context: "same_invocation",
    execution_report: { files_changed: [], claims: [] },
  };
}

describe("cross-process commit fencing", () => {
  it("a stale owner cannot commit a round after another process acquires the lease", () => {
    const dir = mkdtempSync(join(tmpdir(), "loopforge-fence-"));
    cleanup.push(dir);
    const loopId = "fence-loop";
    const parentOwner = `${process.pid}:parent`;
    const store = new FileLoopStore(join(dir, "store"));
    const sessions = new VaultSessionStateStore(store);
    sessions.save({
      task_id: `loop:${loopId}:session`,
      task_type: "session_state",
      loop_id: loopId,
      loop_lineage: {
        status: "running",
        current_round: 1,
        // Expired: the child below takes over; the fence token is the epoch.
        lease_expires_at: Date.now() - 1,
      },
    }, {
      expectedLease: { ownerId: parentOwner, leaseEpoch: 0 },
      expectAbsent: true,
    });

    const loopStoreUrl = pathToFileURL(resolve("dist/loop-store.js")).href;
    const storageUrl = pathToFileURL(resolve("dist/storage.js")).href;
    const code = [
      `import { FileLoopStore } from ${JSON.stringify(loopStoreUrl)}`,
      `import { VaultSessionStateStore } from ${JSON.stringify(storageUrl)}`,
      `const store = new VaultSessionStateStore(new FileLoopStore(process.env.TEST_STORE))`,
      `const result = store.acquireLease(${JSON.stringify(loopId)}, ${JSON.stringify(`${process.pid}:child`)}, 30000)`,
      "process.stdout.write(result ? 'claimed' : 'blocked')",
    ].join(";\n");
    const child = spawnSync(process.execPath, ["--input-type=module", "-e", code], {
      encoding: "utf8",
      env: { ...process.env, TEST_STORE: join(dir, "store") },
    });
    assert.equal(child.status, 0, child.stderr);
    assert.equal(child.stdout, "claimed");

    const snapshot = prepareRoundTransaction(loopId, 1, [], undefined, {
      operatorAcceptance: {
        task: "Fence test",
        success_criteria: [],
        hard_constraints: [],
      },
      compiled: {
        task: "Fence test",
        goalId: "",
        constraintsActive: [],
        constraintsRetired: [],
      },
    });
    const coordinator = new RoundTransactionCoordinator(store);
    assert.throws(
      () => coordinator.process({
        snapshot,
        task: "Fence test",
        maxRounds: 3,
        selfEval: continuingEvaluation(),
        consecutiveRejections: 0,
        actualEvidence: [],
        lease: { ownerId: parentOwner, leaseEpoch: 0 },
      }),
      (error: unknown) => (error as { code?: string }).code === "lease_conflict",
    );
    assert.equal(
      store.readRound(loopId, 1),
      null,
      "a stale commit must leave no round document",
    );

    const cancelled = buildCancelledEvent({
      loopId,
      branchId: `loop:${loopId}:branch:root`,
      round: 1,
      attempt: 1,
      transactionId: null,
      sessionId: "stale-owner",
    });
    assert.throws(
      () => store.appendGovernanceEvent({
        schemaVersion: GOVERNANCE_EVENT_SCHEMA_VERSION,
        loopId,
        event: cancelled,
      }, { fence: { ownerId: parentOwner, leaseEpoch: 0 } }),
      (error: unknown) => (error as { code?: string }).code === "lease_conflict",
    );
    assert.equal(store.listEntries(loopId).some((entry) =>
      entry.task_type === "governance_event"), false,
    "a stale terminal decision must leave no governance document");

    const rollback = committedBacktrackRound(2, loopId, 1);
    const rollbackEnvelope = rollback.loop_lineage!.round_transaction as never;
    assert.throws(
      () => new VaultRoundCommitStore(store).appendRollbackDirective(
        loopId,
        2,
        `tx-rollback-${loopId}-2`,
        rollbackEnvelope,
        { ownerId: parentOwner, leaseEpoch: 0 },
      ),
      (error: unknown) => (error as { code?: string }).code === "lease_conflict",
    );
    assert.equal(store.readRound(loopId, 2), null,
      "a stale rollback must leave no round document");
  });

  it("missing fences refuse feedback, rollback and governance writes with zero side effects", () => {
    const dir = mkdtempSync(join(tmpdir(), "loopforge-missing-fence-"));
    cleanup.push(dir);
    const loopId = "missing-fence";
    const owner = `${process.pid}:owner`;
    const store = new FileLoopStore(join(dir, "store"));
    const sessions = new VaultSessionStateStore(store);
    sessions.save({
      task_id: `loop:${loopId}:session`,
      task_type: "session_state",
      loop_id: loopId,
      loop_lineage: { status: "running", current_round: 1, lease_expires_at: Date.now() + 30_000 },
    }, {
      expectedLease: { ownerId: owner, leaseEpoch: 0 },
      expectAbsent: true,
    });

    const feedback = committedFeedbackRound(1, { loopId });
    const feedbackEnvelope = feedback.loop_lineage!.round_transaction as never;
    assert.throws(
      () => store.appendEntry(feedback),
      (error: unknown) => (error as { code?: string }).code === "lease_conflict",
    );
    assert.throws(
      () => new VaultRoundCommitStore(store).appendFeedback(
        loopId, 1, feedbackEnvelope, undefined as never,
      ),
      (error: unknown) => error instanceof SessionLeaseConflictError,
    );

    const rollback = committedBacktrackRound(2, loopId, 1);
    const rollbackEnvelope = rollback.loop_lineage!.round_transaction as never;
    assert.throws(
      () => store.appendEntries([rollback]),
      (error: unknown) => (error as { code?: string }).code === "lease_conflict",
    );
    assert.throws(
      () => new VaultRoundCommitStore(store).appendRollbackDirective(
        loopId,
        2,
        `tx-rollback-${loopId}-2`,
        rollbackEnvelope,
        undefined as never,
      ),
      (error: unknown) => error instanceof SessionLeaseConflictError,
    );

    const cancelled = buildCancelledEvent({
      loopId,
      branchId: `loop:${loopId}:branch:root`,
      round: 1,
      attempt: 1,
      transactionId: null,
      sessionId: "missing-fence-session",
    });
    assert.throws(
      () => store.appendGovernanceEvent({
        schemaVersion: GOVERNANCE_EVENT_SCHEMA_VERSION,
        loopId,
        event: cancelled,
      }, { fence: undefined as never }),
      (error: unknown) => (error as { code?: string }).code === "lease_conflict",
    );
    assert.equal(store.readRound(loopId, 1), null);
    assert.equal(store.readRound(loopId, 2), null);
    assert.equal(store.listEntries(loopId).some((entry) =>
      entry.task_type === "governance_event"), false);
  });
});
