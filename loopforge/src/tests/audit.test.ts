/** v2.12: Read-only end-of-loop audit — claims, gates, verdict, sequence. */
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
function commandObservation(status: "passed" | "failed"): Record<string, unknown> {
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
  flags: Array<Record<string, unknown>> = [],
  action = "continue",
  afterEvidence: unknown[] = [],
  criteria: string[] = [],
  postureOverrides: Partial<import("../protocol.js").EvidencePosture> = {},
): VaultEntry {
  const normalized = contractEvaluation(evaluation);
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
            verificationFlags: flags,
            agentSuccessClaim: normalized.outcome === "success",
            agentOutcome: normalized.outcome ?? "failed",
            evidencePosture: fixtureEvidencePosture(round, postureOverrides),
          },
          createdAt: Date.now(),
          updatedAt: Date.now(),
        },
        result: {
          action,
          verificationFlags: flags,
          agentSuccessClaim: normalized.outcome === "success",
          agentOutcome: normalized.outcome ?? "failed",
          evidencePosture: fixtureEvidencePosture(round, postureOverrides),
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

describe("buildAudit", () => {
  it("returns passed for an empty loop with no store", () => {
    const audit = buildAudit("audit-loop", historyOf([]));
    assert.equal(audit.verdict, "passed");
    assert.equal(audit.provenanceAvailable, false);
    assert.equal(audit.sequenceComplete, true);
  });

  it("v4.0.9: governance-only history is never a passing audit", () => {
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
      governance_event: cancelled,
    };
    assert.equal(
      buildAudit("audit-loop", historyOf([terminal])).verdict,
      "incomplete",
      "a cancelled loop with no committed round is not a pass",
    );

    const unavailable: VaultEntry = {
      task_id: "loop:audit-loop:governance:unavailable:evt-x.json",
      task_type: "governance_event",
      loop_id: "audit-loop",
      governance_unavailable: { eventId: "evt-x", schemaVersion: 99 },
    };
    assert.equal(
      buildAudit("audit-loop", historyOf([unavailable])).verdict,
      "incomplete",
      "an unreadable governance document is not a pass",
    );
  });

  it("aggregates rounds with outcomes and checks from committed snapshots", () => {
    const entries = [
      committedFeedback(1, { outcome: "success", output_summary: "r1", should_continue: true }),
      committedFeedback(2, { outcome: "failed", output_summary: "r2", should_continue: true }, [
        { severity: "error", field: "success", check: "required_command_failed", detail: "npm test failed" },
      ]),
    ];
    const audit = buildAudit("audit-loop", historyOf(entries));
    assert.equal(audit.rounds.length, 2);
    assert.equal(audit.rounds[0].agentOutcome, "success");
    assert.equal(audit.rounds[1].agentOutcome, "failed");
    assert.equal(audit.rounds[1].checks[0].verdict, "failed");
    assert.equal(audit.verdict, "contradicted");
    // v3.9.1: audit exposes the same submission accounting as explain/status.
    assert.ok(Array.isArray(audit.rounds[0].submission.diagnostics));
    assert.ok(Array.isArray(audit.rounds[0].submission.saved_not_expanded));
  });

  it("v4.0.6: exposes the Agent's blocker and objective refinement", () => {
    const entries = [
      committedFeedback(1, {
        outcome: "blocked",
        output_summary: "blocked",
        should_continue: false,
        blocker: "needs the operator to choose the target database",
        objective_refinement: "Deliver the portal with migration tooling",
      }, [], "stop"),
    ];
    const audit = buildAudit("audit-loop", historyOf(entries));
    assert.equal(audit.rounds[0].blocker,
      "needs the operator to choose the target database");
    assert.equal(audit.rounds[0].objectiveRefinement,
      "Deliver the portal with migration tooling");
  });

  it("reports criteria as evidenced only when claims are machine-verified", () => {
    const entries = [
      committedFeedback(1, {
        outcome: "success",
        output_summary: "r1",
        should_continue: false,
        execution_report: {
          files_changed: ["src/a.ts"],

          claims: criterionClaims(["tests pass"], []),
        },
      }, [], "continue", [], ["tests pass"]),
    ];
    const audit = buildAudit("audit-loop", historyOf(entries));
    assert.equal(audit.criteria.declared, 1);
    // An unbound criterion is claim-only: it can never be machine-evidenced.
    assert.equal(audit.criteria.bound, 0);
    assert.equal(audit.criteria.verified, 0);
    assert.equal(audit.criteria.claim_only, 1);
  });

  it("v4.1.1: reports the Operator acceptance facts per round and over the loop", () => {
    const verifiedAcceptance = {
      criteria: [{
        id: "cr-00000001",
        status: "verified" as const,
        commands: ["verify"],
        reasons: [],
      }],
      verifiedCount: 1,
      insufficientCount: 0,
      contradictedCount: 0,
    };
    const audit = buildAudit("audit-loop", historyOf([
      committedFeedback(1, {
        outcome: "failed", output_summary: "r1", should_continue: true,
      }, [], "continue", [], ["Ship it"], {
        acceptance: verifiedAcceptance,
        status: "verified",
        machineBackedSuccess: true,
      }),
    ]));
    assert.deepEqual(audit.rounds[0].acceptance, verifiedAcceptance);
    assert.equal(audit.acceptance.bound, 1);
    assert.equal(audit.acceptance.verified, 1);
    assert.equal(audit.acceptance.contradicted, 0);
    assert.equal(audit.criteria.bound, 0,
      "criteria are bound only when the Operator acceptance carries bindings");
  });

  it("v4.1.1: an unverified bound criterion keeps the audit incomplete", () => {
    const insufficientAcceptance = {
      criteria: [{
        id: "cr-00000001",
        status: "insufficient" as const,
        commands: ["verify"],
        reasons: ["no after-phase observation"],
      }],
      verifiedCount: 0,
      insufficientCount: 1,
      contradictedCount: 0,
    };
    const audit = buildAudit("audit-loop", historyOf([
      committedFeedback(1, {
        outcome: "success", output_summary: "r1", should_continue: false,
      }, [], "stop", [], ["Ship it"], {
        acceptance: insufficientAcceptance,
        status: "insufficient",
      }),
    ]));
    assert.equal(audit.acceptance.insufficient, 1);
    assert.equal(audit.verdict, "incomplete",
      "an unverified binding is unfinished verification, whatever the claim says");
  });

  it("v4.1.1: a contradicted binding flips the verdict even without an error flag", () => {
    const contradictedAcceptance = {
      criteria: [{
        id: "cr-00000001",
        status: "contradicted" as const,
        commands: ["verify"],
        reasons: ["command verify failed"],
      }],
      verifiedCount: 0,
      insufficientCount: 0,
      contradictedCount: 1,
    };
    const audit = buildAudit("audit-loop", historyOf([
      committedFeedback(1, {
        outcome: "success", output_summary: "r1", should_continue: false,
      }, [], "stop", [], ["Ship it"], {
        acceptance: contradictedAcceptance,
        status: "contradicted",
      }),
    ]));
    assert.equal(audit.acceptance.contradicted, 1);
    assert.equal(audit.verdict, "contradicted",
      "the machine denied the binding — that is a contradiction, not a gap");
  });

  it("v4.1.1: declared/claim-only counts are distinct-id facts", () => {
    const claim = (text: string) => ({
      outcome: "failed",
      output_summary: `round ${text}`,
      should_continue: true,
      execution_report: {
        files_changed: ["src/a.ts"],
        claims: criterionClaims([text]),
      },
    });
    const audit = buildAudit("audit-loop", historyOf([
      committedFeedback(1, claim("tests pass"), [], "continue", [], ["tests pass"]),
      committedFeedback(2, claim("tests pass"), [], "continue", [], ["tests pass"]),
    ]));
    assert.equal(audit.criteria.declared, 1,
      "the same criterion claimed twice is ONE declared criterion");
    assert.equal(audit.criteria.bound, 0);
    assert.equal(audit.criteria.claim_only, 1);
  });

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
  });

  it("a gate record without a structured kind is not a user gate", () => {
    const entries = [gateOpened("gate-123", "依赖版本冲突，需要升级内部库", null)];
    const audit = buildAudit("audit-loop", historyOf(entries));
    assert.equal(audit.unresolvedUserGates.length, 0,
      "no text classifier can promote a flat record to a user gate");
    assert.equal(audit.verdict, "passed");
  });

  it("displays the structured action description, not its canonical JSON", () => {
    const entries = [gateOpened("gate-abc", "Deploy to production")];
    const audit = buildAudit("audit-loop", historyOf(entries));
    assert.equal(audit.unresolvedUserGates.length, 1);
    assert.ok(audit.unresolvedUserGates[0].endsWith(": Deploy to production"));
  });

  it("reports sequence gaps via the store (recoverable)", () => {
    const dir = mkdtempSync(join(tmpdir(), "loopforge-audit-"));
    try {
      const store = new FileLoopStore(dir);
      for (const round of [1, 2, 3]) {
        store.appendEntry(committedFeedback(round, { outcome: "success", output_summary: `r${round}`, should_continue: true }));
      }
      // Simulate a manual file deletion: round 2's document disappears.
      const hash = createHash("sha256").update("audit-loop").digest("hex");
      rmSync(join(dir, "loops", hash, "rounds", "2.json"));
      const entries = store.listEntries();
      const audit = buildAudit("audit-loop", historyOf(entries), store);
      assert.equal(audit.sequenceComplete, false);
      assert.equal(audit.provenanceAvailable, true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("is read-only: never mutates the entries array", () => {
    const entries = [
      committedFeedback(1, { outcome: "success", output_summary: "r1", should_continue: true }),
      gateOpened("gate-abc", "Deploy to production"),
    ];
    const before = JSON.stringify(entries);
    buildAudit("audit-loop", historyOf(entries));
    assert.equal(JSON.stringify(entries), before);
  });

  it("excludes rolled-back rounds from the round list and verdict", () => {
    // Round 1 committed with action="backtrack" (rolled back) and carries
    // error-level flags; round 2 is a normal committed round.
    const entries = [
      committedFeedback(
        1,
        { outcome: "success", output_summary: "clean round", should_continue: true },
      ),
      committedFeedback(
        2,
        { outcome: "success", output_summary: "stalled work", should_continue: true },
        [{ severity: "error", check: "success_with_remaining_criteria", field: "success", detail: "stalled" }],
      ),
      committedBacktrackRound(2, "audit-loop", 1, { task: "Audit task" }),
    ];
    const audit = buildAudit("audit-loop", historyOf(entries));
    // v2.14: rolled-back rounds are not part of the final history — their
    // error flags must not flip the verdict either.
    assert.equal(audit.rounds.length, 1);
    assert.equal(audit.rounds[0].round, 1);
    assert.equal(audit.verdict, "passed");
  });

  it("v3.8.1: a round replaced by a later record of the same round is listed once", () => {
    // The shared committed-history window replaces an earlier record with a
    // later one for the SAME logical round. Scanning the raw entries here
    // applied a second, weaker rule: the round was listed twice, and an error
    // flag on the superseded record could still flip the verdict — an audit
    // verdict of `contradicted` for a record that is not committed history,
    // while explain (which reads only the window) reported the opposite.
    const clean = { outcome: "failed", output_summary: "clean", should_continue: true };
    const entries = [
      committedFeedback(1, clean, [
        { severity: "error", check: "required_command_failed", field: "execution_report", detail: "superseded" },
      ]),
      committedFeedback(1, clean),
    ];
    const audit = buildAudit("audit-loop", historyOf(entries));
    assert.equal(audit.rounds.length, 1, "the window keeps one record per logical round");
    assert.equal(audit.rounds.filter((round) => round.round === 1).length, 1);
    assert.equal(audit.rounds[0].checks.length, 0,
      "the superseded record's flags are not history");
    assert.equal(audit.verdict, "passed");
  });
});
