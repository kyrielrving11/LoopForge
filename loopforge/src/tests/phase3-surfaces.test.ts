/** v4.0.3 — read-surface consistency.
 *
 *  Replay, explain, audit and metrics all read the SAME persisted posture and
 *  the SAME Git union selector. Agent claims are named as claims; truncated
 *  fields carry explicit metadata; legacy envelope positions stay in the
 *  replay window.
 */

import { createHash } from "node:crypto";
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { ReplayBackend } from "../replay.js";
import { buildExplain, renderExplain } from "../explain.js";
import { buildAudit } from "../audit.js";
import { derivePolicyMetrics } from "../policy-metrics.js";
import type { VaultEntry } from "../loop-store.js";
import type {
  CheckpointRef,
  CommandObservation,
  EvidencePosture,
  GitObservation,
} from "../protocol.js";
import { deriveCriterionId } from "../token-utils.js";
import {
  MemoryLoopStore,
  committedFeedbackRound,
  fixtureEvidencePosture,
  historyOf,
} from "./_helpers.js";

function checkpoint(
  loopId: string,
  round: number,
  role: "before" | "mid",
  transactionId: string,
): CheckpointRef {
  return {
    checkpointId: `ck-${createHash("sha256")
      .update(`${loopId}:${round}:${role}`).digest("hex").slice(0, 24)}`,
    contentHash: createHash("sha256")
      .update(`${loopId}:${round}:${role}:content`).digest("hex"),
    role,
    round,
    roundId: `loop:${loopId}:round:${round}`,
    transactionId,
    branchId: `loop:${loopId}:branch:root`,
    redoRound: round,
    createdAt: 1,
  };
}

function commandObservation(
  commandId: string,
  status: CommandObservation["status"],
): CommandObservation {
  return {
    schemaVersion: 1,
    providerId: `command:${commandId}`,
    kind: "command",
    phase: "after",
    startedAt: 0,
    finishedAt: 0,
    status,
    files: [],
    data: {
      commandId,
      argv: ["node", "verify.js"],
      cwd: ".",
      configHash: "declared-hash",
      required: true,
      exitCode: status === "passed" ? 0 : 1,
      signal: null,
      durationMs: 1,
      stdoutSha256: "0".repeat(64),
      stderrSha256: "0".repeat(64),
      stdoutExcerpt: "Tests: 3 passed, 3 total",
      stderrExcerpt: "",
      truncated: false,
      entrypointFiles: ["scripts/verify.js"],
    },
  };
}

function gitObservation(
  providerId: string,
  head: string,
  files: string[],
  fingerprints: Record<string, string>,
  phase: "before" | "after",
): GitObservation {
  return {
    schemaVersion: 3,
    providerId,
    kind: "git",
    phase,
    startedAt: 0,
    finishedAt: 0,
    status: "observed",
    files,
    data: {
      dirty: files,
      fingerprints,
      head,
      coverage: "tracked_and_non_ignored_untracked",
    },
  };
}

describe("v4.0.3 — replay surfaces", () => {
  it("reads the persisted posture, command statuses and checkpoints", () => {
    const loopId = "replay-surface";
    const transactionId = `tx-${loopId}-1-1`;
    const before = checkpoint(loopId, 1, "before", transactionId);
    const mid = checkpoint(loopId, 1, "mid", transactionId);
    const entry = committedFeedbackRound(1, {
      loopId,
      outcome: "success",
      outputSummary: "x".repeat(4200),
      discoveredConstraints: ["new limit discovered"],
      stopReason: "completed",
      blocker: "needs input",
      noChangeReason: "no code change needed",
      workerResults: [{
        agentId: "w1",
        subTask: "scan",
        resultSummary: "found the seam",
        outcome: "success",
      }],
      gateIds: ["gate-1"],
      roundEvidence: [commandObservation("verify", "passed")],
      beforeCheckpoint: before,
      checkpoints: [mid],
      restore: {
        directiveTransactionId: `loop:${loopId}:branch:root`,
        redoRound: 1,
        verifiedAt: 2,
      },
      evidencePosture: fixtureEvidencePosture(1, {
        commands: [{
          commandId: "verify",
          status: "passed",
          required: true,
          exitCode: 0,
          entrypointChanged: false,
        }],
      }),
    });
    const store = new MemoryLoopStore();
    store.appendEntry(entry);
    const [row] = new ReplayBackend(store).page(loopId).timeline;
    assert.ok(row);
    assert.equal(row.agent_outcome, "success");
    assert.equal("agent_success_claim" in row, false,
      "the duplicate success boolean is gone");
    assert.deepEqual((row.evidence_posture as EvidencePosture).commands, [{
      commandId: "verify",
      status: "passed",
      required: true,
      exitCode: 0,
      entrypointChanged: false,
    }]);
    assert.equal("command_statuses" in row, false,
      "the posture is the ONE command observation list");
    assert.deepEqual(row.checkpoints, [
      { checkpoint_id: before.checkpointId, role: "before", round: 1, content_hash: before.contentHash },
      { checkpoint_id: mid.checkpointId, role: "mid", round: 1, content_hash: mid.contentHash },
    ]);
    assert.equal(row.restore_verified, true);
    assert.equal(row.loop_stop_reason, "completed");
    assert.equal((row.truncation as Record<string, boolean>).output_summary, true);
    const report = row.report as Record<string, unknown>;
    assert.equal("no_change_reason" in report, false);
    assert.deepEqual(report.gate_ids, ["gate-1"]);
    assert.equal((report.worker_results as unknown[]).length, 1);
    assert.deepEqual(report.discovered_constraints, ["new limit discovered"]);
  });

  it("unions every Git provider and reports a head only when all agree", () => {
    const loopId = "git-union";
    const entry = committedFeedbackRound(1, {
      loopId,
      beforeEvidence: [
        gitObservation("git", "aaa", [], {}, "before"),
        gitObservation("git-aux", "bbb", [], {}, "before"),
      ],
      roundEvidence: [
        gitObservation("git", "ccc", ["a.ts"], { "a.ts": "m:1" }, "after"),
        gitObservation("git-aux", "ddd", ["b.ts"], { "b.ts": "m:1" }, "after"),
      ],
    });
    const store = new MemoryLoopStore();
    store.appendEntry(entry);
    const [row] = new ReplayBackend(store).page(loopId).timeline;
    assert.equal(row.git_change_state, "observed");
    assert.deepEqual(
      [...(row.files_changed as string[])].sort(),
      ["a.ts", "b.ts"],
      "the change set is the union of every Git provider",
    );
    assert.equal(row.head_before, null,
      "disagreeing provider heads are unknown, not the first provider");
    assert.equal(row.head_after, null);
  });

  it("keeps legacy round positions in the replay window", () => {
    const loopId = "legacy-window";
    const store = new MemoryLoopStore();
    const legacy = committedFeedbackRound(1, { loopId });
    const transaction = (legacy.loop_lineage as Record<string, unknown>)
      .round_transaction as Record<string, unknown>;
    transaction.schema_version = 6;
    (transaction.snapshot as Record<string, unknown>).schemaVersion = 6;
    store.appendEntry(legacy);
    store.appendEntry(committedFeedbackRound(2, { loopId }));
    const page = new ReplayBackend(store).page(loopId);
    assert.equal(page.window.totalRounds, 2, "legacy positions are counted");
    assert.equal(page.window.start, 1);
    assert.equal(page.window.end, 2);
    assert.ok(page.timeline.some((row) => row.legacy === true));
  });
});

describe("v4.0.3 — explain surfaces", () => {
  it("exposes full before/after observations and the persisted posture", () => {
    const loopId = "explain-surface";
    const entry = committedFeedbackRound(1, {
      loopId,
      outcome: "success",
      outputSummary: "done",
      noChangeReason: "docs only",
      discoveredConstraints: ["docs must stay offline"],
      stopReason: "completed",
      workerResults: [{
        agentId: "w1", subTask: "scan", resultSummary: "ok", outcome: "success",
      }],
      gateIds: ["gate-1"],
      beforeEvidence: [commandObservation("verify", "passed")],
      roundEvidence: [commandObservation("verify", "passed")],
      evidencePosture: fixtureEvidencePosture(1),
    });
    const result = buildExplain(loopId, historyOf([entry]));
    const round = result.rounds[0]!;
    assert.equal(round.agentOutcome, "success");
    assert.equal("agentSuccessClaim" in round, false);
    assert.equal("status" in (round.evidencePosture ?? {}), false);
    assert.equal(round.observations.before.length, 1);
    assert.equal(round.observations.after.length, 1);
    const data = round.observations.after[0]!.data;
    assert.equal(data.commandId, "verify");
    assert.deepEqual(data.argv, ["node", "verify.js"]);
    assert.equal(data.stdoutExcerpt, "Tests: 3 passed, 3 total");
    assert.equal(round.report?.worker_results.length, 1);
    assert.deepEqual(round.report?.gate_ids, ["gate-1"]);
    assert.deepEqual(round.report?.discovered_constraints, ["docs must stay offline"]);
    assert.equal(round.loopStopReason, "completed");
    const text = renderExplain(result);
    assert.match(text, /loop_stop_reason: completed/);
  });
});

describe("v4.1.4 — audit surfaces", () => {
  const CRITERION = "tests pass";

  it("lists Agent claims verbatim and reports command facts without a verdict", () => {
    const loopId = "audit-surface";
    const entries = [
      committedFeedbackRound(1, {
        loopId,
        criteria: [CRITERION],
        outcome: "success",
        met: [CRITERION],
        stopReason: "completed",
        roundEvidence: [commandObservation("verify", "failed")],
        evidencePosture: fixtureEvidencePosture(1, {
          commands: [{
            commandId: "verify",
            status: "failed",
            required: true,
            exitCode: 1,
            entrypointChanged: null,
          }],
        }),
      }),
    ];
    const audit = buildAudit(loopId, historyOf(entries));
    assert.equal(audit.integrity, "intact",
      "a failed command is a fact, never a record defect");
    assert.deepEqual(audit.rounds[0].claims, [{
      id: deriveCriterionId(CRITERION),
      outcome: "met",
    }]);
    assert.deepEqual(audit.commandFailures, [{
      round: 1, commandId: "verify", status: "failed", exitCode: 1,
    }]);
    assert.deepEqual(audit.entrypointChanges, []);
  });

  it("filters another loop's rounds and gates out of the audit", () => {
    const loopId = "audit-filter";
    const entries = [
      committedFeedbackRound(1, { loopId }),
      committedFeedbackRound(1, { loopId: "other-loop" }),
      {
        task_id: `loop:other-loop:gate:g1`,
        task_type: "gate_opened",
        loop_id: "other-loop",
        gate_id: "g1",
        gate_action: "Deploy to production",
        loop_lineage: { round: 1 },
      } as VaultEntry,
    ];
    const audit = buildAudit(loopId, historyOf(entries));
    assert.equal(audit.rounds.length, 1);
    assert.equal(audit.gates.length, 0);
    assert.deepEqual(audit.unresolvedUserGates, []);
  });
});

describe("v4.1.4 — metrics count observations, not verdicts", () => {
  it("counts observation statuses and workspace facts", () => {
    const loopId = "metrics-surface";
    const entries = [
      committedFeedbackRound(1, {
        loopId,
        outcome: "success",
        roundEvidence: [commandObservation("verify", "passed")],
        evidencePosture: fixtureEvidencePosture(1, {
          workspace: { status: "observed", changedPathCount: 2, headMoved: true },
          commands: [{
            commandId: "verify",
            status: "passed",
            required: false,
            exitCode: 0,
            entrypointChanged: false,
          }],
        }),
      }),
      committedFeedbackRound(2, {
        loopId,
        outcome: "partial",
        evidencePosture: fixtureEvidencePosture(2, {
          workspace: { status: "unknown", changedPathCount: 0, headMoved: null },
        }),
      }),
    ];
    const metrics = derivePolicyMetrics(loopId, historyOf(entries));
    assert.equal(metrics.committedRounds, 2);
    assert.equal(metrics.observationStatusCounts.passed, 1);
    assert.equal(metrics.filesChangedRounds, 1,
      "the observed workspace count is the files fact");
    assert.equal(metrics.filesChangedTotal, 2);
    assert.equal(metrics.headMoveRounds, 1);
    assert.equal(metrics.workspaceUnknownRounds, 1);
    assert.equal("machineBackedSuccessRounds" in metrics, false);
    assert.equal("evidenceStatusCounts" in metrics, false);
  });
});

describe("v4.0.9 — one committed-history window", () => {
  it("audit/explain/metrics read the same CommittedHistory window as compile", () => {
    const loopId = "shared-window";
    const history = historyOf([
      committedFeedbackRound(1, {
        loopId,
        outcome: "success",
        shouldContinue: false,
        stopReason: "completed",
      }),
    ]);
    const audit = buildAudit(loopId, history);
    const explain = buildExplain(loopId, history);
    const metrics = derivePolicyMetrics(loopId, history);
    assert.deepEqual(audit.rounds.map((round) => round.round), [1]);
    assert.deepEqual(explain.rounds.map((round) => round.round), [1]);
    assert.equal(metrics.committedRounds, 1);
    assert.equal(audit.governance.valid, true);
    assert.deepEqual(audit.governance, {
      valid: explain.governance.valid,
      invalidReason: explain.governance.invalidReason,
      terminal: explain.governance.terminal,
      rejection: explain.governance.rejection,
      events: explain.governance.events,
      unavailable: explain.governance.unavailable,
    });
  });
});
