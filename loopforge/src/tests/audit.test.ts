import { newSources } from "../round-sources.js";
/** v4.1.4 — read-only end-of-loop audit: record integrity and facts. */
import {
  committedBacktrackRound,
  fixtureEvidencePosture,
  historyOf,
} from "./_helpers.js";
import { ROUND_TRANSACTION_SCHEMA_VERSION } from "../round-transaction.js";

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { buildAudit } from "../audit.js";
import { buildCancelledEvent } from "../governance-events.js";
import { FileLoopStore, StorageCorruptionError } from "../loop-store.js";
import type { VaultEntry } from "../loop-store.js";
import type { CommandObservation } from "../protocol.js";

function commandObservation(status: CommandObservation["status"]): CommandObservation {
  return {
    schemaVersion: 1,
    providerId: "command:verify",
    kind: "command",
    phase: "after",
    startedAt: 0,
    finishedAt: 0,
    status,
    files: [],
    data: {
      commandId: "verify",
      argv: ["node", "-e", "verify"],
      cwd: ".",
      configHash: "0".repeat(64),
      required: false,
      exitCode: status === "passed" ? 0 : 1,
      signal: null,
      durationMs: 1,
      stdoutSha256: "0".repeat(64),
      stderrSha256: "0".repeat(64),
      stdoutExcerpt: "",
      stderrExcerpt: "",
      truncated: false,
      entrypointFiles: [],
    },
  };
}

/** v4.1.2: audit fixtures predate the required contract fields; make each
 *  declaration decodable without changing what the audit asserts. */
function contractEvaluation(
  evaluation: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {
    ...evaluation,
    memory_patch: evaluation.memory_patch ?? { upsert: [], remove: [] },
  };
  if (out.decision === "continue") out.next_context ??= "same_invocation";
  if (out.decision === "blocked" && typeof out.blocker !== "string") {
    out.blocker = "blocked (fixture)";
  }
  return out;
}

function committedFeedback(
  round: number,
  evaluation: Record<string, unknown>,
  action = "continue",
  afterEvidence: unknown[] = [],
  criteria: string[] = [],
  postureOverrides: Partial<import("../protocol.js").EvidencePosture> = {},
): VaultEntry {
  const normalized = contractEvaluation({ ...evaluation, decision: action === "continue"
    ? "continue" : evaluation.decision === "blocked" ? "blocked" : "complete" });
  const posture = fixtureEvidencePosture(round, postureOverrides);
  return {
    id: `loop:audit-loop:r${round}:feedback`,
    task_id: `loop:audit-loop:r${round}:feedback`,
    task_type: "feedback",
    loop_id: "audit-loop",
    timestamp: new Date().toISOString(),
    loop_lineage: {
      round,
      round_transaction: {
        schema_version: ROUND_TRANSACTION_SCHEMA_VERSION,
        round_id: `loop:audit-loop:round:${round}`,
        snapshot: {
          schemaVersion: ROUND_TRANSACTION_SCHEMA_VERSION,
          sources: newSources("audit-loop", "loop:audit-loop:branch:root", round),
          kind: "evaluation" as const,
          branchId: "loop:audit-loop:branch:root",
          transactionId: `tx-audit-loop-${round}-1`,
          roundId: `loop:audit-loop:round:${round}`,
          loopId: "audit-loop",
          round,
          attempt: 1,
          phase: "committed",
          beforeEvidence: [],
          afterEvidence,
          dreams: [],
          operatorAssistanceRequestIds: [],
          operatorAcceptance: {
            task: "Audit task",
            success_criteria: criteria,
            hard_constraints: [],
          },
          compiled: {
            task: "Audit task",
            goalId: "audit-loop:audit-task",
            planConstraints: [],
          },
          evaluation: normalized,
          submittedFields: [
            "decision", "output_summary",
          ],
          result: {
            action,
            agentDecision: normalized.decision,
            ...(action === "stop" ? { stopReason: normalized.decision === "blocked" ? "blocked" : "completed" } : {}),
            evidencePosture: posture,
          },
          createdAt: Date.now(),
          updatedAt: Date.now(),
        },
        result: {
          action,
          agentDecision: normalized.decision,
          ...(action === "stop" ? { stopReason: normalized.decision === "blocked" ? "blocked" : "completed" } : {}),
          evidencePosture: posture,
        },
      },
    },
  };
}

describe("buildAudit — record integrity", () => {
  it("an empty loop's record is intact", () => {
    const audit = buildAudit("audit-loop", historyOf([]));
    assert.equal(audit.integrity, "intact");
  });

  it("a valid cancelled governance event is a fact, not a broken record", () => {
    const cancelled = buildCancelledEvent({
      loopId: "audit-loop",
      branchId: "loop:audit-loop:branch:root",
      round: 1,
      attempt: 1,
      transactionId: null,
      sessionId: "audit-session",
    });
    const terminal: VaultEntry = {
      task_id: `loop:audit-loop:governance:${cancelled.eventId}`,
      task_type: "governance_event",
      loop_id: "audit-loop",
      governance_event: { ...cancelled, eventSequence: 1 },
      event_sequence: 1,
    };
    const audit = buildAudit("audit-loop", historyOf([terminal]));
    assert.equal(audit.integrity, "intact");
    assert.equal(audit.governance.terminal?.stopReason, "cancelled");
  });

  it("an unreadable governance document breaks the record", () => {
    const unavailable: VaultEntry = {
      task_id: "loop:audit-loop:governance:unavailable:evt-x.json",
      task_type: "governance_event",
      loop_id: "audit-loop",
      governance_unavailable: { eventId: "evt-x", schemaVersion: 99 },
    };
    assert.equal(buildAudit("audit-loop", historyOf([unavailable])).integrity, "broken");
  });

  it("a missing referenced segment is storage corruption, never an incomplete audit", () => {
    const dir = mkdtempSync(join(tmpdir(), "loopforge-audit-"));
    try {
      const store = new FileLoopStore(dir);
      for (const round of [1, 2, 3]) {
        store.appendEntry(committedFeedback(round, {
          decision: "complete", output_summary: `r${round}`,
        }));
      }
      const hash = createHash("sha256").update("audit-loop").digest("hex");
      const metadata = JSON.parse(
        readFileSync(join(dir, "loops", hash, "metadata.json"), "utf8"),
      ) as { rounds: string[] };
      rmSync(join(dir, "loops", hash, "history", "rounds", `${metadata.rounds[0]}.json`));
      assert.throws(
        () => store.listEntries("audit-loop"),
        (error: unknown) =>
          error instanceof StorageCorruptionError && error.kind === "segment_missing",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("command failures and entrypoint changes are facts, not integrity", () => {
    const failed = commandObservation("failed");
    const audit = buildAudit("audit-loop", historyOf([
      committedFeedback(1, {
        decision: "complete", output_summary: "r1",
      }, "continue", [failed], [], {
        commands: [{
          commandId: "verify",
          status: "failed",
          required: true,
          exitCode: 1,
          entrypointChanged: true,
        }],
      }),
    ]));
    assert.equal(audit.integrity, "intact");
    assert.deepEqual(audit.commandFailures, [{
      round: 1, commandId: "verify", status: "failed", exitCode: 1,
    }]);
    assert.deepEqual(audit.entrypointChanges, [{ round: 1, commandId: "verify" }]);
  });
});

describe("buildAudit — rounds", () => {
  it("exposes decisions and submission accounting", () => {
    const entries = [
      committedFeedback(1, {
        decision: "complete",
        output_summary: "r1",
      }, "stop"),
      committedFeedback(2, {
        decision: "continue",
        output_summary: "r2",
      }),
    ];
    const audit = buildAudit("audit-loop", historyOf(entries));
    assert.equal(audit.rounds.length, 2);
    assert.equal(audit.rounds[0].agentDecision, "complete");
    assert.equal(audit.rounds[1].agentDecision, "continue");
    assert.ok(!("claims" in audit.rounds[0]));
    assert.ok(Array.isArray(audit.rounds[0].submission.diagnostics));
    assert.ok(Array.isArray(audit.rounds[0].submission.saved_not_expanded));
  });

  it("exposes the Agent's blocker", () => {
    const audit = buildAudit("audit-loop", historyOf([
      committedFeedback(1, {
        decision: "blocked",
        output_summary: "blocked",
        blocker: "needs the operator to choose the target database",
      }, "stop"),
    ]));
    assert.equal(audit.rounds[0].blocker,
      "needs the operator to choose the target database");
    assert.ok(!("objectiveRefinement" in audit.rounds[0]));
  });

  it("excludes rolled-back rounds from the round list", () => {
    const entries = [
      committedFeedback(1, {
        decision: "complete", output_summary: "clean round",
      }),
      committedFeedback(2, {
        decision: "complete", output_summary: "stalled work",
      }),
      committedBacktrackRound(2, "audit-loop", 1, { task: "Audit task" }),
    ];
    const audit = buildAudit("audit-loop", historyOf(entries));
    assert.equal(audit.rounds.length, 1);
    assert.equal(audit.rounds[0].round, 1);
    assert.equal(audit.integrity, "intact");
  });

  it("lists a round replaced by a later record once", () => {
    const entries = [
      committedFeedback(1, {
        decision: "continue", output_summary: "clean",
      }),
      committedFeedback(1, {
        decision: "continue", output_summary: "clean",
      }),
    ];
    const audit = buildAudit("audit-loop", historyOf(entries));
    assert.equal(audit.rounds.length, 1);
    assert.equal(audit.rounds.filter((round) => round.round === 1).length, 1);
  });

  it("is read-only", () => {
    const entries = [
      committedFeedback(1, {
        decision: "complete", output_summary: "r1",
      }),
      committedFeedback(2, {
        decision: "continue", output_summary: "r2",
      }),
    ];
    const before = JSON.stringify(entries);
    buildAudit("audit-loop", historyOf(entries));
    assert.equal(JSON.stringify(entries), before);
  });
});
