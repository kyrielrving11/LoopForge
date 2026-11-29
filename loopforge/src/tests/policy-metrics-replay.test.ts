/** v2.12: Policy metrics survive restarts — vault replay (3.x A4 port). */

import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import {
  derivePolicyMetrics,
  mergePolicyMetrics,
  policyMetrics,
  resetPolicyMetrics,
} from "../policy-metrics.js";
import type { VaultEntry } from "../loop-store.js";
import { PROMPT_ARTIFACT_SCHEMA_VERSION } from "../protocol.js";
import { ROUND_TRANSACTION_SCHEMA_VERSION } from "../round-transaction.js";
import {
  committedBacktrackRound,
  committedFeedbackRound,
  fixtureBeforeCheckpointError,
  fixtureEvidencePosture,
  historyOf,
} from "./_helpers.js";

function committedFeedback(
  round: number,
  result: Record<string, unknown>,
  level?: string,
  submittedFields?: string[],
  evaluation?: Record<string, unknown>,
  normalizationDiagnostics?: Array<Record<string, unknown>>,
  beforeEvidence?: unknown[],
  afterEvidence?: unknown[],
): VaultEntry {
  const fields = submittedFields ?? [
    "outcome", "output_summary", "should_continue",
  ];
  // v4.0.3: every committed result carries a posture; a metrics fixture that
  // is not about posture uses the neutral not_applicable one.
  const committedResult = {
    agentSuccessClaim: false,
    agentOutcome: "failed",
    gateContradicted: false,
    shouldPushSuccessTrajectory: false,
    ...result,
    evidencePosture: result.evidencePosture ?? fixtureEvidencePosture(round),
  };
  return {
    id: `loop:metrics-loop:r${round}:feedback`,
    task_id: `loop:metrics-loop:r${round}:feedback`,
    task_type: "feedback",
    loop_id: "metrics-loop",
    timestamp: new Date().toISOString(),
    loop_lineage: {
      round,
      round_transaction: {
        schema_version: ROUND_TRANSACTION_SCHEMA_VERSION,
        round_id: `loop:metrics-loop:round:${round}`,
        snapshot: {
          schemaVersion: ROUND_TRANSACTION_SCHEMA_VERSION,
          kind: "evaluation",
          branchId: "loop:metrics-loop:branch:root",
          transactionId: `tx-metrics-loop-${round}-1`,
          roundId: `loop:metrics-loop:round:${round}`,
          loopId: "metrics-loop",
          round,
          attempt: 1,
          phase: "committed",
          beforeEvidence: beforeEvidence ?? [],
          ...fixtureBeforeCheckpointError(beforeEvidence ?? []),
          afterEvidence: afterEvidence ?? [],
          operatorAcceptance: {
            task: "Metrics task",
            success_criteria: [],
            hard_constraints: [],
          },
          compiled: {
            task: "Metrics task",
            goalId: "metrics-loop:metrics-task",
            constraintsActive: [],
            constraintsRetired: [],
          },
          result: committedResult,
          ...(evaluation ? { evaluation } : {}),
          ...(normalizationDiagnostics ? { normalizationDiagnostics } : {}),
          submittedFields: fields,
          promptArtifact: level
            ? {
                schemaVersion: PROMPT_ARTIFACT_SCHEMA_VERSION,
                roundId: `loop:metrics-loop:round:${round}`, round,
                attempt: level === "l0" ? 2 : 1,
                invocationStartRound: round,
                level,
                contextMode: level === "l2"
                  ? "fresh_invocation"
                  : level === "l1" ? "same_invocation" : "same_round_retry",
                contextReason: level === "l2"
                  ? (round === 1 ? "first_round" : "agent_requested")
                  : level === "l1" ? "agent_continuation" : "enforcement_retry",
                renderedPrompt: "", promptHash: "h", stateHash: "s",
                sections: [], droppedSections: [], protectedOverflow: false,
                budget: 0, renderedChars: 0,
                coverage: { active: [], rendered: [], omitted: [], complete: true },
              }
            : undefined,
          createdAt: Date.now(),
          updatedAt: Date.now(),
        },
        result: committedResult,
      },
    },
  };
}

describe("derivePolicyMetrics", () => {
  it("replays committed rounds from vault entries", () => {
    const entries = [
      committedFeedback(1, { action: "continue", agentSuccessClaim: false, agentOutcome: "failed", gateContradicted: false, verificationFlags: [] }, "l2"),
      committedFeedback(2, { action: "continue", agentSuccessClaim: true, agentOutcome: "success", gateContradicted: false, verificationFlags: [{ severity: "warn", check: "evidence_integrity" }] }, "l1"),
      committedFeedback(3, { action: "stop", stopReason: "completed", agentSuccessClaim: true, agentOutcome: "success", gateContradicted: false, verificationFlags: [] }, "l1"),
    ];
    const metrics = derivePolicyMetrics("metrics-loop", historyOf(entries));
    assert.equal(metrics.committedRounds, 3);
    assert.equal(metrics.agentClaimedSuccessRounds, 2);
    assert.equal(metrics.stoppedRounds, 1);
    assert.equal(metrics.verificationFlags.evidence_integrity, 1);
    assert.equal(metrics.levels.l2, 1);
    assert.equal(metrics.levels.l1, 2);
  });

  it("counts attempted and retained optional field usage (excluding core)", () => {
    const entries = [
      committedFeedback(1, {
        action: "continue",
        agentSuccessClaim: true, agentOutcome: "success",
        gateContradicted: false,
        verificationFlags: [],
      }, "l2", [
        "outcome", "output_summary", "should_continue",
        "discovered_constraints", "execution_report.files_changed",
        "worker_results",
      ], {
        outcome: "failed",
        output_summary: "made progress",
        should_continue: true,
        next_context: "same_invocation",
        memory_patch: { upsert: [], remove: [] },
        discovered_constraints: ["commands must not touch prod"],
        execution_report: {
          files_changed: ["src/a.ts"],

        },
        worker_results: [{
          agentId: "w1",
          subAgentType: "general-purpose",
          subTask: "scan",
          resultSummary: "found the seam",
          outcome: "success",
          discoveredConstraints: [],
        }],
      }),
    ];
    const metrics = derivePolicyMetrics("metrics-loop", historyOf(entries));
    assert.equal(metrics.attemptedFieldUsage.discovered_constraints, 1);
    assert.equal(metrics.attemptedFieldUsage["execution_report.files_changed"], 1);
    assert.equal(metrics.attemptedFieldUsage.worker_results, 1);
    assert.equal(metrics.attemptedFieldUsage.outcome, undefined,
      "core fields are not field-usage counts");
    assert.equal(metrics.retainedFieldUsage.discovered_constraints, 1);
    assert.equal(metrics.retainedFieldUsage["execution_report.files_changed"], 1);
    assert.equal(metrics.retainedFieldUsage.worker_results, 1);
    assert.equal(metrics.fieldAccountingRounds, 1);
    assert.equal(metrics.fieldAccountingIncompleteRounds, 0);
  });

  it("does not count a whole-field drop as retained", () => {
    const entries = [
      committedFeedback(1, {
        action: "continue",
        agentSuccessClaim: true, agentOutcome: "success",
        gateContradicted: false,
        verificationFlags: [],
      }, "l2", [
        "outcome", "output_summary", "should_continue",
        "blocker",
      ], {
        outcome: "failed",
        output_summary: "made progress",
        should_continue: true,
        next_context: "same_invocation",
        memory_patch: { upsert: [], remove: [] },
      }, [{
        path: "blocker",
        code: "invalid_value",
        handling: "dropped",
        detail: "expected a string; the value was dropped",
      }]),
    ];
    const metrics = derivePolicyMetrics("metrics-loop", historyOf(entries));
    assert.equal(metrics.attemptedFieldUsage.blocker, 1);
    assert.equal(metrics.retainedFieldUsage.blocker, undefined);
    assert.equal(metrics.fieldAccountingRounds, 1);
    assert.equal(metrics.fieldAccountingIncompleteRounds, 0);
  });

  it("ignores non-feedback entries and rounds of other loops", () => {
    const entries = [
      { id: "loop:metrics-loop:session", task_id: "loop:metrics-loop:session", task_type: "session_state", loop_id: "metrics-loop", timestamp: "", loop_lineage: {} },
      committedFeedback(1, { action: "continue", verificationFlags: [] }),
      { ...committedFeedback(1, { action: "continue", verificationFlags: [] }), task_id: "loop:other-loop:r1:feedback", loop_id: "other-loop" },
    ];
    const metrics = derivePolicyMetrics("metrics-loop", historyOf(entries));
    assert.equal(metrics.committedRounds, 1);
  });
});

describe("mergePolicyMetrics", () => {
  afterEach(() => resetPolicyMetrics());

  it("keeps vault-derived round counts and overlays live-only fields", () => {
    const derived = derivePolicyMetrics("metrics-loop", historyOf([
      committedFeedback(1, { action: "continue", agentSuccessClaim: true, agentOutcome: "success", gateContradicted: false, verificationFlags: [] }),
    ]));
    policyMetrics.recordRound("metrics-loop", {
      action: "continue",
      verificationFlags: [],
      agentSuccessClaim: true, agentOutcome: "success",
      gateContradicted: false,
      shouldPushSuccessTrajectory: true,
    } as never);
    const live = policyMetrics.snapshot("metrics-loop");
    const merged = mergePolicyMetrics(derived, live);
    // committed rounds come from the vault exactly once — no double count.
    assert.equal(merged.committedRounds, 1);
    assert.equal(merged.agentClaimedSuccessRounds, 1);
    // live-only observations are preserved.
    assert.equal(merged.rejectedAttempts, live.rejectedAttempts);
  });

  it("excludes rolled-back rounds from committed statistics", () => {
    const entries = [
      committedFeedback(1, { action: "continue", agentSuccessClaim: true, agentOutcome: "success", gateContradicted: false, verificationFlags: [] }, "l2"),
      committedBacktrackRound(2, "metrics-loop", 1, { task: "Metrics task" }),
    ];
    const metrics = derivePolicyMetrics("metrics-loop", historyOf(entries));
    assert.equal(metrics.committedRounds, 1);
    assert.equal(metrics.agentClaimedSuccessRounds, 1);
    assert.equal(metrics.levels.l2, 1);
  });

  it("does not promote live-only decisions into committed metrics", () => {
    const derived = derivePolicyMetrics("metrics-loop", historyOf([
      committedFeedback(1, { action: "continue", agentSuccessClaim: true, agentOutcome: "success", gateContradicted: false, verificationFlags: [] }),
    ]));
    policyMetrics.recordRound("metrics-loop", {
      action: "reject",
      verificationFlags: [],
      agentSuccessClaim: false, agentOutcome: "failed",
      gateContradicted: false,
      shouldPushSuccessTrajectory: false,
    } as never);
    policyMetrics.recordRound("metrics-loop", {
      action: "reject",
      verificationFlags: [],
      agentSuccessClaim: false, agentOutcome: "failed",
      gateContradicted: false,
      shouldPushSuccessTrajectory: false,
    } as never);
    policyMetrics.recordRound("metrics-loop", {
      action: "terminate",
      verificationFlags: [],
      agentSuccessClaim: false, agentOutcome: "failed",
      gateContradicted: false,
      shouldPushSuccessTrajectory: false,
    } as never);
    const live = policyMetrics.snapshot("metrics-loop");
    const merged = mergePolicyMetrics(derived, live);
    // v4.0.9: only committed governance decisions count. A live collector
    // entry without a committed event is Observability, not a fact.
    assert.equal(merged.roundAttempts, 1);
    assert.equal(merged.rejectedAttempts, 0);
    assert.equal(merged.terminatedRounds, 0);
  });
});

describe("live collector — commit semantics (v3.3.1)", () => {
  it("does not count terminate or recovery decisions as committed rounds", () => {
    // Regression: recordRound's else branch counted EVERY non-reject action
    // (terminate, recovery) as a committed round, so the live snapshot that
    // backs getPolicyMetrics before the first vault-derived value inflated
    // acceptanceRate for loops that terminated pre-commit.
    resetPolicyMetrics();
    const decision = (action: string): never => ({
      action, verificationFlags: [], agentSuccessClaim: false, agentOutcome: "failed", gateContradicted: false,
      shouldPushSuccessTrajectory: false,
    } as never);
    policyMetrics.recordRound("metrics-live-bucket", decision("terminate"));
    policyMetrics.recordRound("metrics-live-bucket", decision("recovery"));
    policyMetrics.recordRound("metrics-live-bucket", decision("continue"));
    policyMetrics.recordRound("metrics-live-bucket", decision("stop"));
    const live = policyMetrics.snapshot("metrics-live-bucket");
    assert.equal(live.roundAttempts, 4);
    assert.equal(live.committedRounds, 2,
      "only continue/stop decisions commit — terminate/recovery must not inflate it");
    assert.equal(live.terminatedRounds, 1);
    assert.equal(live.rejectedAttempts, 0);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// v3.9.2 — file reconciliation metrics
// ═══════════════════════════════════════════════════════════════════════════

describe("v3.9.2 — files reconciliation metrics", () => {
  const git = (
    phase: "before" | "after",
    files: string[],
    fingerprints: Record<string, string>,
  ) => ({
    schemaVersion: 3 as const,
    providerId: "git",
    kind: "git" as const,
    phase,
    startedAt: 0,
    finishedAt: 0,
    status: "observed" as const,
    files,
    data: {
      dirty: files,
      fingerprints,
      coverage: "tracked_and_non_ignored_untracked" as const,
    },
  });
  const fields = [
    "outcome", "output_summary", "should_continue",
    "execution_report.files_changed",
  ];
  const evaluation = (filesChanged: string[]) => ({
    outcome: "failed",
    output_summary: "made progress",
    should_continue: true,
    next_context: "same_invocation",
    memory_patch: { upsert: [], remove: [] },
    execution_report: {
      files_changed: filesChanged,

    },
  });
  const result = {
    action: "continue",
    agentSuccessClaim: true, agentOutcome: "success",
    gateContradicted: false,
    verificationFlags: [],
  };

  it("counts reconciliation statuses from the shared delta", () => {
    // v4.1.0: file counts and the reconciliation verdict come from the
    // PERSISTED posture. The fixture carries the same facts the coordinator
    // would persist at commit time.
    const observedPosture = (
      round: number,
      changedPathCount: number,
      reconciliation: "match" | "mismatch",
    ) => fixtureEvidencePosture(round, {
      workspace: { status: "observed", changedPathCount, headMoved: null },
      files: { reconciliation, reported: 1, observed: changedPathCount },
    });
    const entries = [
      committedFeedback(
        1, { ...result, evidencePosture: observedPosture(1, 1, "match") },
        "l2", fields, evaluation(["a.ts"]), [],
        [git("before", [], {})],
        [git("after", ["a.ts"], { "a.ts": "m:1" })],
      ),
      committedFeedback(
        2, { ...result, evidencePosture: observedPosture(2, 0, "mismatch") },
        "l1", fields, evaluation(["a.ts", "ghost.ts"]), [],
        [git("before", ["a.ts"], { "a.ts": "m:1" })],
        [git("after", ["a.ts"], { "a.ts": "m:1" })],
      ),
    ];
    const metrics = derivePolicyMetrics("metrics-loop", historyOf(entries));
    assert.equal(metrics.filesChangedRounds, 1);
    assert.equal(metrics.filesChangedTotal, 1);
    assert.equal(metrics.filesReconciliation.match, 1);
    assert.equal(metrics.filesReconciliation.mismatch, 1);
    assert.equal(metrics.filesReconciliation.unknown, 0);
    assert.equal(metrics.filesReconciliation.not_applicable, 0);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// v4.1.3 — Loop Memory mechanical metrics
// ═══════════════════════════════════════════════════════════════════════════

describe("v4.1.3 — Loop Memory mechanical metrics", () => {
  function branchOf(entry: VaultEntry): string {
    const lineage = entry.loop_lineage as Record<string, unknown>;
    const transaction = lineage.round_transaction as Record<string, unknown>;
    const snapshot = transaction.snapshot as Record<string, unknown>;
    return (snapshot.recovery as Record<string, unknown>).transaction_id as string;
  }

  it("counts evaluation patch facts and partitions zero-operation from zero-effect", () => {
    const loopId = "lm-eval";
    const metrics = derivePolicyMetrics(loopId, historyOf([
      committedFeedbackRound(1, { loopId, memoryPatch: { upsert: [
        { id: "a", text: "A" }, { id: "b", text: "B" },
      ] } }),
      committedFeedbackRound(2, { loopId, memoryPatch: { upsert: [
        { id: "a", text: "A" },
        { id: "b", text: "B2" },
        { id: "c", text: "C" },
      ] } }),
      committedFeedbackRound(3, { loopId, memoryPatch: { remove: ["b"] } }),
      committedFeedbackRound(4, { loopId, memoryPatch: {} }),
    ]));
    assert.deepEqual(metrics.loopMemory, {
      projectionIncomplete: false,
      projectionError: null,
      evaluationPatches: 4,
      recoveryPatches: 0,
      emptyPatches: 1,
      noEffectPatches: 0,
      effectivePatches: 3,
      addedEntries: 3,
      rewrittenEntries: 1,
      noOpUpserts: 1,
      removedEntries: 1,
    });
    assert.equal(metrics.committedRounds, 4);
    assert.equal(
      metrics.loopMemory!.emptyPatches +
        metrics.loopMemory!.noEffectPatches +
        metrics.loopMemory!.effectivePatches,
      metrics.loopMemory!.evaluationPatches +
        metrics.loopMemory!.recoveryPatches,
    );
  });

  it("reports an all-no-op declared patch as noEffect, not empty", () => {
    const loopId = "lm-noeffect";
    const metrics = derivePolicyMetrics(loopId, historyOf([
      committedFeedbackRound(1, {
        loopId,
        memoryPatch: { upsert: [{ id: "a", text: "A" }] },
      }),
      committedFeedbackRound(2, {
        loopId,
        memoryPatch: { upsert: [{ id: "a", text: "A" }] },
      }),
    ]));
    assert.equal(metrics.loopMemory?.emptyPatches, 0);
    assert.equal(metrics.loopMemory?.noEffectPatches, 1);
    assert.equal(metrics.loopMemory?.effectivePatches, 1);
    assert.equal(metrics.loopMemory?.noOpUpserts, 1);
  });

  it("counts a pending directive once and the redo against its directive base", () => {
    const loopId = "lm-recovery";
    const directive = committedBacktrackRound(3, loopId, 2, {
      memoryPatch: { upsert: [{ id: "lesson", text: "L" }] },
    });
    const branch = branchOf(directive);
    const root = [
      committedFeedbackRound(1, {
        loopId,
        memoryPatch: { upsert: [{ id: "a", text: "A" }] },
      }),
      committedFeedbackRound(2, {
        loopId,
        memoryPatch: { upsert: [{ id: "b", text: "B" }] },
      }),
      directive,
    ];
    const pending = derivePolicyMetrics(loopId, historyOf(root));
    assert.equal(pending.committedRounds, 2,
      "a directive is not a committed round");
    assert.equal(pending.loopMemory?.recoveryPatches, 1);
    assert.equal(pending.loopMemory?.addedEntries, 3);

    const redone = derivePolicyMetrics(loopId, historyOf([
      ...root,
      committedFeedbackRound(3, {
        loopId,
        branchId: branch,
        memoryPatch: { upsert: [{ id: "lesson", text: "L" }] },
      }),
    ]));
    assert.equal(redone.committedRounds, 3);
    assert.equal(redone.loopMemory?.evaluationPatches, 3);
    assert.equal(redone.loopMemory?.recoveryPatches, 1);
    assert.equal(redone.loopMemory?.noEffectPatches, 1,
      "the redo repeats the directive exact text");
    assert.equal(redone.loopMemory?.noOpUpserts, 1);
    assert.equal(redone.loopMemory?.addedEntries, 3);
    assert.equal(redone.loopMemory?.removedEntries, 0);
  });

  it("excludes a directive fenced by a later rollback", () => {
    const loopId = "lm-fence";
    const first = committedBacktrackRound(3, loopId, 1, {
      memoryPatch: { upsert: [{ id: "early", text: "E" }] },
    });
    const firstChild = branchOf(first);
    const second = committedBacktrackRound(4, loopId, 2, {
      branchId: firstChild,
      memoryPatch: { upsert: [{ id: "fenced", text: "F" }] },
    });
    const secondChild = branchOf(second);
    const third = committedBacktrackRound(5, loopId, 1, {
      branchId: secondChild,
      memoryPatch: { upsert: [{ id: "latest", text: "L" }] },
    });
    const finalBranch = branchOf(third);
    const metrics = derivePolicyMetrics(loopId, historyOf([
      committedFeedbackRound(1, {
        loopId,
        memoryPatch: { upsert: [{ id: "root", text: "R" }] },
      }),
      committedFeedbackRound(2, {
        loopId,
        branchId: firstChild,
        memoryPatch: { upsert: [{ id: "b1", text: "X" }] },
      }),
      first,
      committedFeedbackRound(3, {
        loopId,
        branchId: secondChild,
        memoryPatch: { upsert: [{ id: "b2", text: "Y" }] },
      }),
      second,
      committedFeedbackRound(2, {
        loopId,
        branchId: finalBranch,
        memoryPatch: { upsert: [{ id: "redo", text: "Z" }] },
      }),
      third,
    ]));
    assert.equal(metrics.loopMemory?.recoveryPatches, 2,
      "only the first and third directives survive the final fence");
    assert.equal(metrics.loopMemory?.evaluationPatches, 2);
    assert.equal(metrics.loopMemory?.addedEntries, 4);
  });

  it("keeps live-only snapshots null and never overlays live counts", () => {
    const loopId = "lm-live";
    const derived = derivePolicyMetrics(loopId, historyOf([
      committedFeedbackRound(1, {
        loopId,
        memoryPatch: { upsert: [{ id: "a", text: "A" }] },
      }),
    ]));
    assert.equal(policyMetrics.snapshot(loopId).loopMemory, null);
    policyMetrics.recordRound(loopId, {
      action: "reject",
      verificationFlags: [],
      agentSuccessClaim: false,
      agentOutcome: "failed",
      gateContradicted: false,
      shouldPushSuccessTrajectory: false,
    } as never);
    policyMetrics.recordRound(loopId, {
      action: "terminate",
      verificationFlags: [],
      agentSuccessClaim: false,
      agentOutcome: "failed",
      gateContradicted: false,
      shouldPushSuccessTrajectory: false,
    } as never);
    const merged = mergePolicyMetrics(derived, policyMetrics.snapshot(loopId));
    assert.deepEqual(merged.loopMemory, derived.loopMemory);
  });

  it("marks memory-only gaps in the block without touching the global flag", () => {
    const loopId = "lm-incomplete";
    const legacy = committedFeedbackRound(2, { loopId });
    const legacySnapshot = (
      (legacy.loop_lineage as Record<string, unknown>)
        .round_transaction as Record<string, unknown>
    ).snapshot as Record<string, unknown>;
    legacySnapshot.schemaVersion = 4;
    const legacyMetrics = derivePolicyMetrics(loopId, historyOf([
      committedFeedbackRound(1, {
        loopId,
        memoryPatch: { upsert: [{ id: "a", text: "A" }] },
      }),
      legacy,
    ]));
    assert.equal(legacyMetrics.loopMemory?.projectionIncomplete, true);
    assert.match(String(legacyMetrics.loopMemory?.projectionError), /legacy/);
    assert.equal(legacyMetrics.projectionIncomplete, false);
    assert.notEqual(legacyMetrics.acceptanceRate, null);

    const missing = committedFeedbackRound(3, { loopId });
    const missingSnapshot = (
      (missing.loop_lineage as Record<string, unknown>)
        .round_transaction as Record<string, unknown>
    ).snapshot as Record<string, unknown>;
    delete missingSnapshot.evaluation;
    const missingMetrics = derivePolicyMetrics(loopId, historyOf([
      committedFeedbackRound(1, {
        loopId,
        memoryPatch: { upsert: [{ id: "a", text: "A" }] },
      }),
      missing,
    ]));
    assert.equal(missingMetrics.loopMemory?.projectionIncomplete, true);
    assert.match(String(missingMetrics.loopMemory?.projectionError), /round 3/);
    assert.equal(missingMetrics.projectionIncomplete, false);

    const corrupt = committedFeedbackRound(1, {
      loopId,
      memoryPatch: { remove: ["ghost"] },
    });
    const corruptMetrics = derivePolicyMetrics(loopId, historyOf([corrupt]));
    assert.equal(corruptMetrics.loopMemory?.projectionIncomplete, true);
    assert.match(
      String(corruptMetrics.loopMemory?.projectionError),
      /loop_memory_invalid/,
    );
    assert.equal(corruptMetrics.projectionIncomplete, false);
  });

  it("excludes the required memory_patch from optional field usage", () => {
    const loopId = "lm-field";
    const metrics = derivePolicyMetrics(loopId, historyOf([
      committedFeedbackRound(1, {
        loopId,
        memoryPatch: { upsert: [{ id: "a", text: "A" }] },
      }),
    ]));
    assert.equal(metrics.attemptedFieldUsage.memory_patch, undefined);
    assert.equal(metrics.retainedFieldUsage.memory_patch, undefined);
    assert.equal(metrics.fieldAccountingRounds, 1);
  });

  it("is deterministic from Vault and returns an isolated block", () => {
    const loopId = "lm-copy";
    const entries = [
      committedFeedbackRound(1, {
        loopId,
        memoryPatch: { upsert: [{ id: "a", text: "A" }] },
      }),
    ];
    const first = derivePolicyMetrics(loopId, historyOf(entries));
    const second = derivePolicyMetrics(loopId, historyOf(entries));
    assert.deepEqual(first.loopMemory, second.loopMemory);
    first.loopMemory!.addedEntries = 99;
    assert.notEqual(
      derivePolicyMetrics(loopId, historyOf(entries)).loopMemory?.addedEntries,
      99,
    );
  });
});
