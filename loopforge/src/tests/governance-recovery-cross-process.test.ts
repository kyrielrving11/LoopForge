import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";
import { FileLoopStore } from "../loop-store.js";
import { VaultSessionStateStore } from "../storage.js";
import { SessionManager } from "../mcp/session.js";
import { prepareRoundTransaction, rootBranchId } from "../round-transaction.js";
import { GOVERNANCE_EVENT_SCHEMA_VERSION } from "../protocol.js";
import { promptArtifact } from "./_helpers.js";

const cleanup: string[] = [];

afterEach(() => {
  while (cleanup.length > 0) {
    rmSync(cleanup.pop()!, { recursive: true, force: true });
  }
});

function workspace(label: string): { dir: string; loopId: string; root: string } {
  const dir = mkdtempSync(join(tmpdir(), `loopforge-gov-${label}-`));
  cleanup.push(dir);
  return { dir, loopId: `gov-${label}`, root: join(dir, "store") };
}

function seedRunningSession(
  root: string,
  loopId: string,
  ownerId: string,
  roundSnapshot?: unknown,
): void {
  const store = new VaultSessionStateStore(new FileLoopStore(root));
  store.save({
    task_id: `loop:${loopId}:session`,
    task_type: "session_state",
    loop_id: loopId,
    task: "Governance recovery",
    loop_lineage: {
      session_id: `sess-${loopId}`,
      current_round: 1,
      max_rounds: 10,
      status: "running",
      created_at: Date.now(),
      ...(roundSnapshot ? { round_snapshot: roundSnapshot } : {}),
      lease_expires_at: Date.now() - 1,
    },
  }, {
    expectedLease: { ownerId, leaseEpoch: 0 },
    expectAbsent: true,
  });
}

function writeEventFromChild(
  root: string,
  loopId: string,
  ownerId: string,
  code: string,
): void {
  const loopStoreUrl = pathToFileURL(resolve("dist/loop-store.js")).href;
  const governanceUrl = pathToFileURL(resolve("dist/governance-events.js")).href;
  const source = [
    `import { FileLoopStore } from ${JSON.stringify(loopStoreUrl)}`,
    `import { buildEnforcementRejectedEvent, buildCancelledEvent, deriveGovernanceEventId, governancePayloadHash } from ${JSON.stringify(governanceUrl)}`,
    `const store = new FileLoopStore(process.env.TEST_STORE)`,
    `const loopId = ${JSON.stringify(loopId)}`,
    `const branchId = ${JSON.stringify(rootBranchId(loopId))}`,
    `const ownerId = ${JSON.stringify(ownerId)}`,
    code,
    `const result = store.appendGovernanceEvent({ schemaVersion: ${GOVERNANCE_EVENT_SCHEMA_VERSION}, loopId, event: built }, { fence: { ownerId, leaseEpoch: 0 } })`,
    `process.stdout.write(result.status)`,
  ].join(";\n");
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", source], {
    encoding: "utf8",
    env: { ...process.env, TEST_STORE: root },
  });
  assert.equal(child.status, 0, child.stderr);
  assert.equal(child.stdout, "appended");
}

describe("cross-process governance recovery", () => {
  it("a termination written by another process is the resumed terminal cause", async () => {
    const { loopId, root } = workspace("terminate");
    const owner = `${process.pid}:parent`;
    seedRunningSession(root, loopId, owner);
    writeEventFromChild(root, loopId, owner,
      "const built = (() => { const e = { schemaVersion: 1, eventId: '', eventSequence: 0, loopId, kind: 'enforcement_terminated', branchId, round: 1, attempt: 1, transactionId: null, createdAt: new Date().toISOString(), payloadHash: '', checkId: 'progress_stall', stopReason: 'enforcement_terminated', reason: 'stalled', findingIds: [] }; e.eventId = deriveGovernanceEventId(e); e.payloadHash = governancePayloadHash(e); return e })()");

    const manager = new SessionManager(new FileLoopStore(root));
    const resumed = await manager.resume(loopId);
    assert.ok(resumed);
    assert.equal(resumed!.sessionStatus, "stopped");
    assert.equal(resumed!.stopReason, "enforcement_terminated");
  });

  it("a cancellation written by another process is visible to stopped status", async () => {
    const { loopId, root } = workspace("cancel");
    const owner = `${process.pid}:parent`;
    seedRunningSession(root, loopId, owner);
    writeEventFromChild(root, loopId, owner,
      "const built = buildCancelledEvent({ loopId, branchId, round: 1, attempt: 1, transactionId: null, sessionId: 'sess-other' })");

    const manager = new SessionManager(new FileLoopStore(root));
    const summary = manager.getStoppedLoopSummary(loopId);
    assert.ok(summary);
    assert.equal(summary!.sessionStatus, "stopped");
    assert.equal(summary!.stopReason, "cancelled");
  });

  it("a rejection without a retry snapshot resumes as governance_recovery_incomplete", async () => {
    const { loopId, root } = workspace("reject");
    const owner = `${process.pid}:parent`;
    const snapshot = prepareRoundTransaction(loopId, 1, [], promptArtifact({
      roundId: `loop:${loopId}:round:1`,
      round: 1,
      renderedPrompt: "held prompt",
      contextReason: "first_round",
    }), {
      operatorAcceptance: {
        task: "Governance recovery",
        success_criteria: [],
        hard_constraints: [],
      },
      compiled: {
        task: "Governance recovery",
        goalId: "",
        constraintsActive: [],
        constraintsRetired: [],
      },
    });
    seedRunningSession(root, loopId, owner, snapshot);
    writeEventFromChild(root, loopId, owner,
      `const built = buildEnforcementRejectedEvent({ loopId, branchId, round: 1, attempt: 1, transactionId: ${JSON.stringify(snapshot.transactionId)}, checkId: 'required_command_failed', reason: 'required command failed', notice: 'fix it', findingIds: [] })`);

    const manager = new SessionManager(new FileLoopStore(root));
    const resumed = await manager.resume(loopId);
    assert.ok(resumed);
    assert.equal(resumed!.stopReason, "stalled");
    assert.equal(
      (resumed!.projectionError?.details as Record<string, unknown>).reason_code,
      "governance_recovery_incomplete",
    );
    // v4.1.4: the stall names the exits that work and hands over the held
    // handle, because a recovery directive is one of them.
    assert.match(String(resumed!.stopDetail), /recovery directive/);
    assert.match(String(resumed!.stopDetail), /loopforge_stop/);
    assert.deepEqual(resumed!.submissionHandle, {
      sessionId: resumed!.sessionId,
      roundId: snapshot.roundId,
      transactionId: snapshot.transactionId,
    });
    // The recovery exit is open: the handle is accepted and the request is
    // judged on its own target (a fabricated id here). The full exit, with a
    // real checkpoint, is covered in recovery-failure.test.ts.
    const recovery = await manager.recover(resumed!.submissionHandle, {
      target_checkpoint_id: `ck-${"c".repeat(24)}`,
      reason: "roll back past the interrupted attempt",
      memory_patch: {},
    });
    assert.equal(recovery.submissionError?.code, "recovery_invalid");
    assert.equal(
      (recovery.submissionError?.details as Record<string, unknown>).reason_code,
      "target_not_visible",
    );
    manager.close();
  });
});
