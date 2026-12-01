/** v4.1.4 — read-only end-of-loop audit: record integrity and facts. */
import {
  committedBacktrackRound,
  criterionClaims,
  fixtureEvidencePosture,
  historyOf,
} from "./_helpers.js";
import { ROUND_TRANSACTION_SCHEMA_VERSION } from "../round-transaction.js";

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { buildAudit } from "../audit.js";
import { buildCancelledEvent } from "../governance-events.js";
import { FileLoopStore } from "../loop-store.js";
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
  if (out.outcome === "success" || out.outcome === "blocked") {
    out.should_continue = false;
    delete out.next_context;
  } else if (out.should_continue === true) {
    out.next_context = out.next_context ?? "same_invocation";
  } else {
    delete out.next_context;
  }
  if (out.outcome === "blocked" && typeof out.blocker !== "string") {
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
  const normalized = contractEvaluation(evaluation);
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
          operatorAcceptance: {
            task: "Audit task",
            success_criteria: criteria,
            hard_constraints: [],
          },
          compiled: {
            task: "Audit task",
            goalId: "audit-loop:audit-task",
            constraintsActive: [],
            constraintsRetired: [],
          },
          evaluation: normalized,
          submittedFields: [
            "outcome", "output_summary", "should_continue",
          ],
          result: {
            action,
            verificationFlags: [],
            agentOutcome: normalized.outcome ?? "failed",
            evidencePosture: posture,
          },
          createdAt: Date.now(),
          updatedAt: Date.now(),
        },
        result: {
          action,
          verificationFlags: [],
          agentOutcome: normalized.outcome ?? "failed",
          evidencePosture: posture,
        },
      },
    },
  };
}

function gateOpened(
  gateId: string,
  description: string,
  kind: "user" | "agent" | null = "user",
): VaultEntry {
  return {
    id: `loop:audit-loop:gate:${gateId}`,
    task_id: `loop:audit-loop:gate:${gateId}`,
    task_type: "gate_opened",
    loop_id: "audit-loop",
    timestamp: new Date().toISOString(),
    gate_id: gateId,
    gate_action: kind === null
      ? description
      : JSON.stringify({
          description,
          scope: ["prod"],
          effects: ["production"],
          reversibility: "unknown",
          authorization: "user_required",
        }),
    ...(kind === null ? {} : { gate_kind: kind, gate_structured: true }),
    loop_lineage: { round: 2, gate_id: gateId },
  };
}

function gateDecision(gateId: string, approved: boolean, at: string): VaultEntry {
  return {
    id: `loop:audit-loop:gate:${gateId}:decision`,
    task_id: `loop:audit-loop:gate:${gateId}:decision`,
    task_type: "gate_decision",
    loop_id: "audit-loop",
    timestamp: at,
    gate_id: gateId,
    approved,
    gate_decision: {
      gateId,
      kind: "user",
      approved,
      scope: ["prod"],
      note: "",
      decidedAt: at,
      actionHash: "abc123",
    },
    loop_lineage: { round: 2, gate_id: gateId, action_hash: "abc123" },
  };
}

describe("buildAudit — record integrity", () => {
  it("an empty loop's record is intact", () => {
    const audit = buildAudit("audit-loop", historyOf([]));
    assert.equal(audit.integrity, "intact");
    assert.equal(audit.provenanceAvailable, false);
    assert.equal(audit.sequenceComplete, true);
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

  it("a sequence gap breaks the record", () => {
    const dir = mkdtempSync(join(tmpdir(), "loopforge-audit-"));
    try {
      const store = new FileLoopStore(dir);
      for (const round of [1, 2, 3]) {
        store.appendEntry(committedFeedback(round, {
          outcome: "success", output_summary: `r${round}`, should_continue: true,
        }));
      }
      const hash = createHash("sha256").update("audit-loop").digest("hex");
      rmSync(join(dir, "loops", hash, "rounds", "2.json"));
      const audit = buildAudit("audit-loop", historyOf(store.listEntries()), store);
      assert.equal(audit.sequenceComplete, false);
      assert.equal(audit.integrity, "broken");
      assert.equal(audit.provenanceAvailable, true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("command failures and entrypoint changes are facts, not integrity", () => {
    const failed = commandObservation("failed");
    const audit = buildAudit("audit-loop", historyOf([
      committedFeedback(1, {
        outcome: "success", output_summary: "r1", should_continue: true,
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
  it("exposes outcomes, the Agent's claims and the submission accounting", () => {
    const entries = [
      committedFeedback(1, {
        outcome: "success",
        output_summary: "r1",
        should_continue: false,
        claims: criterionClaims(["tests pass"]),
      }, "stop"),
      committedFeedback(2, {
        outcome: "failed",
        output_summary: "r2",
        should_continue: true,
      }),
    ];
    const audit = buildAudit("audit-loop", historyOf(entries));
    assert.equal(audit.rounds.length, 2);
    assert.equal(audit.rounds[0].agentOutcome, "success");
    assert.equal(audit.rounds[1].agentOutcome, "failed");
    assert.deepEqual(audit.rounds[0].claims, [{
      id: audit.rounds[0].claims[0]!.id,
      outcome: "met",
    }]);
    assert.ok(Array.isArray(audit.rounds[0].submission.diagnostics));
    assert.ok(Array.isArray(audit.rounds[0].submission.saved_not_expanded));
  });

  it("exposes the Agent's blocker and objective refinement", () => {
    const audit = buildAudit("audit-loop", historyOf([
      committedFeedback(1, {
        outcome: "blocked",
        output_summary: "blocked",
        should_continue: false,
        blocker: "needs the operator to choose the target database",
        objective_refinement: "Deliver the portal with migration tooling",
      }, "stop"),
    ]));
    assert.equal(audit.rounds[0].blocker,
      "needs the operator to choose the target database");
    assert.equal(audit.rounds[0].objectiveRefinement,
      "Deliver the portal with migration tooling");
  });

  it("excludes rolled-back rounds from the round list", () => {
    const entries = [
      committedFeedback(1, {
        outcome: "success", output_summary: "clean round", should_continue: true,
      }),
      committedFeedback(2, {
        outcome: "success", output_summary: "stalled work", should_continue: true,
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
        outcome: "failed", output_summary: "clean", should_continue: true,
      }),
      committedFeedback(1, {
        outcome: "failed", output_summary: "clean", should_continue: true,
      }),
    ];
    const audit = buildAudit("audit-loop", historyOf(entries));
    assert.equal(audit.rounds.length, 1);
    assert.equal(audit.rounds.filter((round) => round.round === 1).length, 1);
  });

  it("is read-only", () => {
    const entries = [
      committedFeedback(1, {
        outcome: "success", output_summary: "r1", should_continue: true,
      }),
      gateOpened("gate-abc", "Deploy to production"),
    ];
    const before = JSON.stringify(entries);
    buildAudit("audit-loop", historyOf(entries));
    assert.equal(JSON.stringify(entries), before);
  });
});

describe("buildAudit — gates", () => {
  it("keeps the latest gate decision and lists unresolved user gates", () => {
    const entries = [
      gateOpened("gate-abc", "Deploy to production"),
      gateDecision("gate-abc", true, "2026-08-01T00:00:00.000Z"),
      gateDecision("gate-abc", false, "2026-08-02T00:00:00.000Z"),
      gateOpened("gate-def", "Production database migration"),
    ];
    const audit = buildAudit("audit-loop", historyOf(entries));
    assert.equal(audit.gates.length, 1);
    assert.equal(audit.gates[0].approved, false); // latest wins
    assert.equal(audit.unresolvedUserGates.length, 1);
    assert.ok(audit.unresolvedUserGates[0].includes("gate-def"));
    assert.equal(audit.integrity, "intact");
  });

  it("a gate record without a structured kind is not a user gate", () => {
    const entries = [gateOpened("gate-123", "依赖版本冲突，需要升级内部库", null)];
    const audit = buildAudit("audit-loop", historyOf(entries));
    assert.equal(audit.unresolvedUserGates.length, 0,
      "no text classifier can promote a flat record to a user gate");
    assert.equal(audit.integrity, "intact");
  });

  it("displays the structured action description", () => {
    const entries = [gateOpened("gate-abc", "Deploy to production")];
    const audit = buildAudit("audit-loop", historyOf(entries));
    assert.equal(audit.unresolvedUserGates.length, 1);
    assert.ok(audit.unresolvedUserGates[0].endsWith(": Deploy to production"));
  });
});
