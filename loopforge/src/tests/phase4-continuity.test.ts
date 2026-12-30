/** v4.0.3 — retry and recovery continuity.
 *
 *  A rejected attempt's notice/findings/posture/attempt survive a restart and
 *  a failed retry compile; recovery digests keep machine and Agent facts
 *  separate; the Recovery Brief states the REAL restore marker; a resumed
 *  round never launders a missing entrypoint baseline.
 */

import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  getPolicy,
  resetPolicy,
} from "../policy.js";
import {
  makeVerificationFlag,
  type CheckpointRef,
  type SelfEvaluation,
} from "../protocol.js";
import {
  deriveTransactionId,
  prepareRoundTransaction,
} from "../round-transaction.js";
import { buildLoopRequest } from "../mcp/round-lifecycle.js";
import type { McpSession } from "../mcp/round-lifecycle.js";
import { SessionManager } from "../mcp/session.js";
import {
  MemoryLoopStore,
  boundaryFixture,
  committedBacktrackRound,
  committedFeedbackRound,
  evaluationFor,
  fixtureEvidencePosture,
  historyOf,
  installFailingRequiredCommand,
  installTestCommandProvider,
  advanceWithHeld,
} from "./_helpers.js";
import { derivationRounds } from "../committed-round.js";
import { deriveRecoveryDirective } from "../recovery.js";
import { compileLoop } from "../loop-compiler.js";
import { loadCommittedHistory } from "../history.js";
import { makeLoopCompileRequest } from "../protocol.js";
import { derivePolicyMetrics } from "../policy-metrics.js";
import { deriveRoundObservationDelta } from "../round-transaction.js";
import { deriveRoundProgress } from "../progress.js";
import { registerEvidenceProvider } from "../evidence-provider.js";
import { CompileFailureError } from "../errors.js";

afterEach(() => resetPolicy());

function rejectedEvaluation(): SelfEvaluation {
  // v4.1.4: a success declaration contradicted by a failed required command
  // reaches the enforcement gate, which rejects the round before the stop
  // decision.
  return evaluationFor({
    decision: "complete",
    outputSummary: "claimed completion",
  });
}

function continuingEvaluation(): SelfEvaluation {
  return evaluationFor({
    decision: "continue",
    outputSummary: "partial progress",
  });
}

describe("v4.0.3 — RetryContext survives resume", () => {
  it("a failed retry compile resumes the same attempt and before-image across restarts", async () => {
    let captures = 0;
    registerEvidenceProvider("retry-baseline", () => ({
      name: "retry-baseline",
      kind: "custom",
      capture: (context) => {
        assert.ok(context);
        return {
        schemaVersion: 1, providerId: "retry-baseline", kind: "custom",
        phase: context.phase, status: "observed",
        startedAt: 0, finishedAt: 0, files: [],
        data: { capture: ++captures },
        };
      },
    }));
    getPolicy().evidence.providers = ["retry-baseline"];
    getPolicy().state_file.enabled = false;
    installFailingRequiredCommand();
    const loopId = "failed-retry-compile";
    const store = new MemoryLoopStore();
    const mgr = new SessionManager(store);
    const restarted = new SessionManager(store);
    try {
      const started = await mgr.create({ task: "Retry compile recovery", loopId });
      const session = mgr.get(started.sessionId)!;
      const initial = session.roundSnapshot!;
      const baseline = structuredClone(initial.beforeEvidence);
      const checkpoint: CheckpointRef = {
        checkpointId: `ck-${"a".repeat(24)}`, contentHash: "b".repeat(64),
        role: "before", round: initial.round, roundId: initial.roundId,
        transactionId: initial.transactionId, branchId: initial.branchId,
        redoRound: initial.round, createdAt: 1,
      };
      initial.beforeCheckpoint = checkpoint;
      mgr.save(session);
      const originalCompile = session.engine.invokeLoopCompile;
      session.engine.invokeLoopCompile = () => {
        throw new CompileFailureError("injected retry compile failure");
      };
      const failed = await advanceWithHeld(
        mgr, started.sessionId, rejectedEvaluation(), started.submissionHandle,
      );
      session.engine.invokeLoopCompile = originalCompile;
      assert.equal(failed.stopReason, "stalled");
      assert.equal(session.roundSnapshot?.phase, "rejected");
      assert.equal(session.roundSnapshot?.retryContext?.attempt, 2);
      const capturesAfterRejection = captures;
      mgr.close();

      const resumed = await restarted.resume(loopId);
      assert.ok(resumed?.prompt);
      assert.ok(resumed.submissionHandle, "the recovered prompt must be submittable");
      const held = restarted.getByLoopId(loopId)!.roundSnapshot!;
      assert.equal(held.attempt, 2);
      assert.equal(held.promptArtifact?.attempt, 2);
      assert.equal(held.retryContext?.attempt, 2);
      assert.deepEqual(held.beforeEvidence, baseline);
      assert.equal(captures, capturesAfterRejection, "resume must not recapture evidence");
      assert.deepEqual(held.beforeCheckpoint, {
        ...checkpoint, transactionId: held.transactionId,
      });
      assert.match(resumed.prompt, /### Rejected attempt/);
      assert.equal(store.listEntries(loopId).filter(
        (entry) => entry.task_type === "feedback",
      ).length, 0, "recovery must not commit the rejected attempt");

      const repeated = await restarted.resume(loopId);
      assert.deepEqual(repeated?.submissionHandle, resumed.submissionHandle);
      assert.equal(repeated?.prompt, resumed.prompt);
      assert.equal(captures, capturesAfterRejection);
      const accepted = await advanceWithHeld(
        restarted, resumed.sessionId, continuingEvaluation(), resumed.submissionHandle,
      );
      assert.equal(accepted.round, 2);
      const committed = store.listEntries(loopId).find(
        (entry) => entry.task_type === "feedback",
      )!;
      const transaction = (committed.loop_lineage as Record<string, unknown>)
        .round_transaction as Record<string, unknown>;
      const snapshot = transaction.snapshot as Record<string, unknown>;
      assert.equal(snapshot.attempt, 2);
      assert.deepEqual(snapshot.beforeEvidence, baseline);
      assert.equal(snapshot.retryContext, undefined);
    } finally {
      mgr.close();
      restarted.close();
    }
  });

  it("keeps attempt, notice, findings and posture across a restart", async () => {
    resetPolicy();
    installFailingRequiredCommand();
    const store = new MemoryLoopStore();
    const mgr = new SessionManager(store);
    const started = await mgr.create({
      task: "Retry continuity",
      loopId: "retry-continuity",
    });
    const sessionId = started.sessionId;

    const rejected = await advanceWithHeld(
      mgr, sessionId, rejectedEvaluation(),
    );
    assert.equal(rejected.enforcementAction, "reject");
    const rejectedSession = mgr.get(sessionId)!;
    const retry = rejectedSession.roundSnapshot?.retryContext;
    assert.ok(retry);
    assert.equal(retry!.attempt, 2);
    assert.equal(retry!.rejectedAttempt, 1);
    assert.match(retry!.rejectionNotice, /The enforcement gate rejected round/);
    assert.ok(retry!.verificationFlags.length > 0);
    assert.equal(retry!.evidencePosture.kind, "evaluation");
    assert.equal(
      store.listEntries("retry-continuity")
        .filter((entry) => entry.task_type === "feedback").length,
      0,
      "a rejected attempt never enters the Vault",
    );

    mgr.close();
    const restarted = new SessionManager(store);
    const resumed = await restarted.resume("retry-continuity");
    assert.ok(resumed?.prompt);
    assert.equal(resumed!.contextMode, "same_round_retry");
    const resumedSession = restarted.getByLoopId("retry-continuity")!;
    assert.equal(resumedSession.roundSnapshot?.retryContext?.attempt, 2);
    assert.ok(
      resumedSession.roundSnapshot?.retryContext?.verificationFlags.some(
        (finding) => finding.check === "required_command_failed"),
      "the retry's own findings survive the restart",
    );

    const accepted = await advanceWithHeld(
      restarted,
      resumedSession.sessionId,
      continuingEvaluation(),
      resumed!.submissionHandle,
    );
    assert.equal(accepted.round, 2);
    const committed = store.listEntries("retry-continuity")
      .find((entry) => entry.task_type === "feedback")!;
    const transaction = (committed.loop_lineage as Record<string, unknown>)
      .round_transaction as Record<string, unknown>;
    const snapshot = transaction.snapshot as Record<string, unknown>;
    assert.equal(snapshot.retryContext, undefined,
      "the retry commit clears transient evidence");
    assert.equal(
      restarted.getByLoopId("retry-continuity")?.roundSnapshot?.retryContext,
      undefined,
    );
  });

  it("attempt three stays in place until the host declares loss", async () => {
    resetPolicy();
    installFailingRequiredCommand();
    const store = new MemoryLoopStore();
    const mgr = new SessionManager(store);
    const started = await mgr.create({
      task: "L2 retry",
      loopId: "retry-l2",
    });
    const first = await advanceWithHeld(
      mgr, started.sessionId, rejectedEvaluation(),
    );
    assert.equal(first.enforcementAction, "reject");
    assert.equal(first.contextMode, "same_round_retry");
    const second = await advanceWithHeld(
      mgr,
      started.sessionId,
      rejectedEvaluation(),
      first.submissionHandle,
    );
    assert.equal(second.enforcementAction, "reject");
    assert.equal(second.level, "l0");
    assert.equal(second.contextMode, "same_round_retry");
    assert.equal(second.contextReason, "enforcement_retry");
    const replacement = await mgr.resume("retry-l2", { invocationLost: true });
    assert.equal(replacement?.level, "l2");
    assert.doesNotMatch(replacement?.prompt ?? "", /Machine Evidence/);
    assert.match(replacement?.prompt ?? "", /### Rejected attempt/);
    assert.match(replacement?.prompt ?? "", /Inspect the workspace before acting/);
    const index = mgr.getSourceView("retry-l2", "current");
    assert.match(JSON.stringify(index), /"retryPending":true/);
    assert.doesNotMatch(JSON.stringify(index), /evidencePosture/);
    const full = mgr.getSourceView("retry-l2", "current", { select: "details" });
    const record = (full.items as { work: { retry: { evidencePosture: unknown } } }[])[0];
    const retry = mgr.get(started.sessionId)?.roundSnapshot?.retryContext;
    assert.ok(retry?.evidencePosture);
    assert.deepEqual(record?.work.retry.evidencePosture, retry.evidencePosture);
    assert.equal(
      store.listEntries("retry-l2")
        .filter((entry) => entry.task_type === "feedback").length,
      0,
    );
    mgr.close();
  });

  it("passes retry findings to compilation while keeping observations on the held attempt", () => {
    const loopId = "retry-request";
    const retryContext = {
      attempt: 2,
      rejectedAttempt: 1,
      rejectionNotice: "redo it",
      verificationFlags: [makeVerificationFlag({
        severity: "error",
        field: "success",
        check: "success_with_remaining_criteria",
        detail: "remaining",
      })],
      evidencePosture: fixtureEvidencePosture(1),
      rejectedAt: 1,
    };
    const snapshot = {
      ...prepareRoundTransaction(loopId, 1, []),
      phase: "prompted" as const,
      attempt: 2,
      retryContext,
    };
    const session = {
      sessionId: "s",
      loopId,
      task: "task",
      engine: {} as never,
      currentRound: 1,
      status: "running" as const,
      createdAt: 1,
      roundSnapshot: snapshot,
    } satisfies McpSession;
    const request = buildLoopRequest(session);
    assert.equal(request.attempt, 2);
    assert.equal(request.rejection_notice, "redo it");
    assert.equal(request.verification_flags?.length, 1);
    assert.equal("retry_evidence_posture" in request, false);
  });
});

describe("v4.0.3 — recovery digest provenance", () => {
  const loopId = "digest";
  const checkpointId = `ck-${"a".repeat(24)}`;
  const targetRef: CheckpointRef = {
    checkpointId,
    contentHash: "b".repeat(64),
    role: "before",
    round: 1,
    roundId: `loop:${loopId}:round:1`,
    transactionId: "tx-1",
    branchId: `loop:${loopId}:branch:root`,
    redoRound: 1,
    createdAt: 1,
  };
  const targetBoundary = boundaryFixture({});
  const abandoned = () => derivationRounds([
    committedFeedbackRound(1, {
      loopId,
      outputSummary: "approach one",
    }),
    committedFeedbackRound(2, {
      loopId,
      outputSummary: "approach two",
    }),
  ], 3);
  const directive = () => deriveRecoveryDirective({
    backup: {checkpointId: "ck-" + "b".repeat(24), contentHash: "b".repeat(64)},
    reason: "stall",
    transactionId: "tx-rollback",
    targetRef,
    targetBoundary,
    abandonedRounds: abandoned(),
    backupBoundary: targetBoundary,
    memoryPatch: { upsert: [], remove: [] },
  });

  it("derives machine skipped files and abandoned rounds only", () => {
    const built = directive();
    assert.deepEqual(built.abandoned_rounds, [1, 2]);
    assert.deepEqual(built.skipped_files, [],
      "no machine boundary evidence in the fixture means no skipped files");
    assert.equal("approaches" in built, false);
    assert.equal("wrong_assumptions" in built, false);
    assert.equal("failed_rounds" in built, false);
    assert.equal("skipped_discoveries" in built, false,
      "discoveries are never preserved automatically into a rollback");
  });

  it("derives a different transaction id when the memory patch differs", () => {
    const target = directive().target;
    const first = deriveTransactionId({
      kind: "rollback",
      branchId: "loop:digest:branch:root",
      roundId: "loop:digest:round:2",
      attempt: 1,
      recovery: {
        target,
        reason: "stall",
        abandonedRounds: [1, 2],
      },
    });
    const second = deriveTransactionId({
      kind: "rollback",
      branchId: "loop:digest:branch:root",
      roundId: "loop:digest:round:2",
      attempt: 1,
      recovery: {
        target,
        reason: "stall",
        abandonedRounds: [1, 2],
        memoryPatch: { upsert: [{ id: "lesson", text: "try a smaller slice" }] },
      },
    });
    assert.notEqual(first, second);
  });
});

describe("v4.0.3 — Recovery Brief uses the real restore marker", () => {
  it("states NOT verified when the compile has no verified restore", () => {
    const loopId = "brief-marker";
    const directive = committedBacktrackRound(2, loopId, 1);
    const base = compileLoop(makeLoopCompileRequest({
      loop_id: loopId,
      round: 2,
      task: "redo",
    }), { results: [directive] });
    assert.match(base.prompt, /Recovery Brief/);
    assert.match(base.prompt, /restore NOT verified/);

    const verified = compileLoop(makeLoopCompileRequest({
      loop_id: loopId,
      round: 2,
      task: "redo",
      restore_verified: true,
    }), { results: [directive] });
    assert.match(verified.prompt, /machine-verified by LoopForge/);
    assert.doesNotMatch(verified.prompt, /restore NOT verified/);
  });
});

describe("v4.0.3 — entrypoint trust window", () => {
  it("seeds the round-1 baseline before the first prompt", async () => {
    resetPolicy();
    installTestCommandProvider();
    const store = new MemoryLoopStore();
    const mgr = new SessionManager(store);
    const started = await mgr.create({ task: "Trust", loopId: "trust-round1" });
    assert.notEqual(
      mgr.get(started.sessionId)?.entrypointTrust,
      undefined,
      "round 1 carries a trusted baseline",
    );
    mgr.close();
  });

  it("reconciles a committed next round with the baseline captured during prepare", async () => {
    resetPolicy();
    installTestCommandProvider();
    const store = new MemoryLoopStore();
    const mgr = new SessionManager(store);
    const loopId = "trust-reconcile";
    try {
      const started = await mgr.create({ task: "Trust reconcile", loopId });
      const session = mgr.get(started.sessionId)!;
      const initialTrust = { ...(session.entrypointTrust ?? {}) };
      const compile = session.engine.invokeLoopCompile;
      session.engine.invokeLoopCompile = () => {
        throw new CompileFailureError("simulate a crash after commit");
      };
      const stalled = await advanceWithHeld(
        mgr,
        started.sessionId,
        continuingEvaluation(),
        started.submissionHandle,
      );
      session.engine.invokeLoopCompile = compile;
      assert.equal(stalled.stopReason, "stalled");

      const lifecycle = (mgr as unknown as {
        lifecycle: { seedEntrypointTrust(session: McpSession): void };
      }).lifecycle;
      lifecycle.seedEntrypointTrust = () => {
        throw new Error("reconciliation must use the prepared baseline");
      };
      const resumed = await mgr.resume(loopId);
      assert.ok(resumed?.prompt);
      assert.deepEqual(
        mgr.getByLoopId(loopId)?.entrypointTrust,
        initialTrust,
        "the prepared baseline is preserved during reconciliation",
      );
    } finally {
      mgr.close();
    }
  });

  it("does not re-seed a missing baseline on resume and warns instead", async () => {
    resetPolicy();
    installTestCommandProvider();
    const store = new MemoryLoopStore();
    const mgr = new SessionManager(store);
    await mgr.create({
      task: "Trust resume",
      loopId: "trust-resume",
    });
    const doc = store.readSession("trust-resume")!;
    const lineage = doc.entry.loop_lineage as Record<string, unknown>;
    store.writeSession("trust-resume", {
      ...doc,
      entry: {
        ...doc.entry,
        loop_lineage: {
          ...lineage,
          // Simulate a restart that lost the held prompt AND the baseline.
          round_snapshot: null,
          entrypoint_trust: null,
        },
      },
    });
    mgr.close();

    const restarted = new SessionManager(store);
    const resumed = await restarted.resume("trust-resume");
    assert.ok(resumed?.prompt);
    assert.ok(resumed!.warnings?.some((warning) =>
      warning.startsWith("entrypoint_trust_missing")));
    assert.equal(
      restarted.getByLoopId("trust-resume")?.entrypointTrust,
      undefined,
      "the workspace is never re-captured as a trusted baseline",
    );
    restarted.close();
  });
});

describe("v4.0.3 — a restore is not progress", () => {
  it("does not create a file delta or a head move", () => {
    const loopId = "restore-progress";
    const git = (phase: "before" | "after", head: string) => ({
      schemaVersion: 3,
      providerId: "git",
      kind: "git",
      phase,
      startedAt: 0,
      finishedAt: 0,
      status: "observed",
      files: [],
      data: {
        dirty: [],
        fingerprints: { "src/a.ts": "m:same" },
        head,
        coverage: "tracked_and_non_ignored_untracked",
      },
    });
    const before = [git("before", "aaa")];
    const after = [git("after", "aaa")];
    const entry = committedFeedbackRound(1, {
      loopId,
      beforeEvidence: before,
      roundEvidence: after,
      restore: {
        directiveTransactionId: `loop:${loopId}:branch:root`,
        redoRound: 1,
        verifiedAt: 1,
      },
      evidencePosture: fixtureEvidencePosture(1, {
        workspace: { status: "observed", changedPathCount: 0, headMoved: null },
      }),
    });
    const views = derivationRounds([entry]);
    assert.equal(
      deriveRoundProgress(views[0]!.observationDelta).state,
      "unchanged",
      "a restore with an identical boundary adds no motion",
    );
    // The same committed observation collection through the delta helper.
    assert.deepEqual(
      deriveRoundObservationDelta(before as never, after as never)[0]!.changedFiles,
      [],
    );
    const metrics = derivePolicyMetrics(loopId, historyOf([entry]));
    assert.equal(metrics.filesChangedRounds, 0);
    assert.equal(metrics.headMoveRounds, 0);
  });
});

describe("v4.1.4 — the state file's finding history", () => {
  it("the retry compile lists the committed governance rejection, not a copy of the retry", async () => {
    installFailingRequiredCommand();
    const loopId = "finding-history";
    const store = new MemoryLoopStore();
    const mgr = new SessionManager(store);
    try {
      const started = await mgr.create({ task: "Finding history", loopId });
      const rejected = await advanceWithHeld(
        mgr, started.sessionId, rejectedEvaluation(), started.submissionHandle,
      );
      assert.equal(rejected.enforcementAction, "reject");
      const session = mgr.get(started.sessionId)!;
      const history = loadCommittedHistory(store, loopId);
      const event = history.governanceEvents.find(
        (item) => item.kind === "enforcement_rejected");
      assert.ok(event && event.kind === "enforcement_rejected");
      // The retry compile the session ran, rebuilt: a retry continues the
      // invocation its held artifact started.
      const request = buildLoopRequest(session);
      request.invocation_start_round =
        session.roundSnapshot!.promptArtifact!.invocationStartRound;
      const response = compileLoop(
        request,
        null,
        { operatorAcceptance: session.operatorAcceptance! },
        history,
      );
      const content = String(response.state_file_content ?? "");
      const findings = content.slice(content.indexOf("## Findings"));
      assert.ok(findings.includes(
        `- R1.1 rejected \`required_command_failed\`: ${event.reason}`), findings);
      for (const id of event.findingIds) {
        assert.ok(findings.includes(`\`${id}\``), `finding ${id} is cited`);
      }
    } finally {
      mgr.close();
    }
  });
});
