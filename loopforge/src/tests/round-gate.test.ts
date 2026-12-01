/** v4.1.4 — the ONE round gate: two checks, one ladder. */

import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  buildRejectionPrompt,
  evaluateRoundGate,
  ESCALATION_NOTICE,
  ROUND_GATE_ACTIONS,
  ROUND_GATE_CHECKS,
  roundGateActionFor,
  type RejectionStreak,
} from "../round-gate.js";
import type {
  CommandObservation,
  SelfEvaluation,
} from "../protocol.js";
import type { VaultEntry } from "../loop-store.js";
import { resetPolicy, getPolicy } from "../policy.js";
import { evaluationFor } from "./_helpers.js";

afterEach(() => resetPolicy());

function commandObservation(
  status: CommandObservation["status"],
  overrides: {
    commandId?: string;
    required?: boolean;
    exitCode?: number | null;
  } = {},
): CommandObservation {
  return {
    schemaVersion: 1,
    providerId: `command:${overrides.commandId ?? "test"}`,
    kind: "command",
    phase: "after",
    startedAt: 0,
    finishedAt: 0,
    status,
    files: [],
    data: {
      commandId: overrides.commandId ?? "test",
      argv: ["npm", "test"],
      cwd: ".",
      configHash: "0".repeat(64),
      required: overrides.required ?? true,
      exitCode: overrides.exitCode ?? (status === "passed" ? 0 : 1),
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

function successStop(): SelfEvaluation {
  return evaluationFor({ outcome: "success", shouldContinue: false });
}

function streak(checkId: string | null, consecutive: number): RejectionStreak {
  return { checkId, consecutive };
}

const NO_STREAK = streak(null, 0);

describe("v4.1.4 — the round gate's rule set", () => {
  it("has exactly two checks", () => {
    assert.deepEqual(
      [...ROUND_GATE_CHECKS],
      ["required_command_failed", "user_gate_unresolved"],
      "the round gate has exactly the required-command check and the opt-in gate check",
    );
    assert.deepEqual(Object.keys(ROUND_GATE_ACTIONS).sort(), [...ROUND_GATE_CHECKS].sort(),
      "every check has exactly one action entry");
  });
});

describe("v4.1.4 — required_command_failed", () => {
  it("rejects a success declaration contradicted by a failed required command", () => {
    const result = evaluateRoundGate({
      selfEval: successStop(),
      afterEvidence: [commandObservation("failed")],
      gateEntries: [],
      rejectionStreak: NO_STREAK,
    });
    assert.equal(result.decision.action, "reject");
    assert.equal(result.decision.check, "required_command_failed");
    assert.match(result.decision.reason, /required command "test" failed/);
    assert.equal(result.findings.length, 1);
    assert.equal(result.findings[0]!.severity, "error");
  });

  it("ignores a failed optional command", () => {
    const result = evaluateRoundGate({
      selfEval: successStop(),
      afterEvidence: [commandObservation("failed", { required: false })],
      gateEntries: [],
      rejectionStreak: NO_STREAK,
    });
    assert.equal(result.decision.action, "accept");
    assert.deepEqual(result.findings, []);
  });

  it("ignores a failed required command when the outcome is not success", () => {
    const result = evaluateRoundGate({
      selfEval: evaluationFor({ outcome: "failed" }),
      afterEvidence: [commandObservation("failed")],
      gateEntries: [],
      rejectionStreak: NO_STREAK,
    });
    assert.equal(result.decision.action, "accept");
  });

  it("accepts a passed required command", () => {
    const result = evaluateRoundGate({
      selfEval: successStop(),
      afterEvidence: [commandObservation("passed")],
      gateEntries: [],
      rejectionStreak: NO_STREAK,
    });
    assert.equal(result.decision.action, "accept");
  });

  it("never filters timeout, unavailable, error or aborted observations", () => {
    for (const status of ["timeout", "unavailable", "error", "aborted"] as const) {
      const result = evaluateRoundGate({
        selfEval: successStop(),
        afterEvidence: [commandObservation(status)],
        gateEntries: [],
        rejectionStreak: NO_STREAK,
      });
      assert.equal(result.decision.action, "reject",
        `${status} must not silently pass the gate`);
      assert.match(result.decision.reason, new RegExp(status));
    }
  });
});

describe("v4.1.4 — user_gate_unresolved (opt-in)", () => {
  function citeMissingGate(): SelfEvaluation {
    return evaluationFor({
      outcome: "success",
      shouldContinue: false,
      gateIds: ["gate-missing"],
    });
  }

  it("is skipped entirely when policy.gate.enabled is false", () => {
    const result = evaluateRoundGate({
      selfEval: citeMissingGate(),
      afterEvidence: [],
      gateEntries: [],
      rejectionStreak: NO_STREAK,
    });
    assert.equal(result.decision.action, "accept");
  });

  it("rejects a cited gate that was never opened", () => {
    getPolicy().gate.enabled = true;
    const result = evaluateRoundGate({
      selfEval: citeMissingGate(),
      afterEvidence: [],
      gateEntries: [],
      rejectionStreak: NO_STREAK,
    });
    assert.equal(result.decision.action, "reject");
    assert.equal(result.decision.check, "user_gate_unresolved");
    assert.match(result.decision.reason, /gate-missing \(not_found\)/);
  });

  it("rejects an agent-classified gate", () => {
    getPolicy().gate.enabled = true;
    const gateEntries = [{
      task_type: "gate_opened",
      gate_id: "gate-agent",
      gate_structured: true,
      gate_kind: "agent",
    }] as unknown as VaultEntry[];
    const result = evaluateRoundGate({
      selfEval: evaluationFor({
        outcome: "success",
        shouldContinue: false,
        gateIds: ["gate-agent"],
      }),
      afterEvidence: [],
      gateEntries,
      rejectionStreak: NO_STREAK,
    });
    assert.equal(result.decision.action, "reject");
    assert.match(result.decision.reason, /not_user_gate/);
  });

  it("rejects a user gate without an approved decision", () => {
    getPolicy().gate.enabled = true;
    const gateEntries = [{
      task_type: "gate_opened",
      gate_id: "gate-user",
      gate_structured: true,
      gate_kind: "user",
    }] as unknown as VaultEntry[];
    const result = evaluateRoundGate({
      selfEval: evaluationFor({
        outcome: "success",
        shouldContinue: false,
        gateIds: ["gate-user"],
      }),
      afterEvidence: [],
      gateEntries,
      rejectionStreak: NO_STREAK,
    });
    assert.equal(result.decision.action, "reject");
    assert.match(result.decision.reason, /not_approved/);
  });

  it("stays silent when the cited user gate is approved", () => {
    getPolicy().gate.enabled = true;
    const gateEntries = [
      {
        task_type: "gate_opened",
        gate_id: "gate-user",
        gate_structured: true,
        gate_kind: "user",
      },
      {
        task_type: "gate_decision",
        gate_id: "gate-user",
        approved: true,
      },
    ] as unknown as VaultEntry[];
    const result = evaluateRoundGate({
      selfEval: evaluationFor({
        outcome: "success",
        shouldContinue: false,
        gateIds: ["gate-user"],
      }),
      afterEvidence: [],
      gateEntries,
      rejectionStreak: NO_STREAK,
    });
    assert.equal(result.decision.action, "accept");
  });
});

describe("v4.1.4 — the ONE rejection ladder", () => {
  const failing = [commandObservation("failed")];

  it("rejects the first occurrence", () => {
    const result = evaluateRoundGate({
      selfEval: successStop(),
      afterEvidence: failing,
      gateEntries: [],
      rejectionStreak: NO_STREAK,
    });
    assert.equal(result.decision.action, "reject");
    assert.equal(result.decision.fix_instructions, "");
  });

  it("rejects the second occurrence with the escalation notice", () => {
    const result = evaluateRoundGate({
      selfEval: successStop(),
      afterEvidence: failing,
      gateEntries: [],
      rejectionStreak: streak("required_command_failed", 1),
    });
    assert.equal(result.decision.action, "reject");
    assert.equal(result.decision.fix_instructions, ESCALATION_NOTICE);
  });

  it("terminates the third occurrence", () => {
    const result = evaluateRoundGate({
      selfEval: successStop(),
      afterEvidence: failing,
      gateEntries: [],
      rejectionStreak: streak("required_command_failed", 2),
    });
    assert.equal(result.decision.action, "terminate");
  });

  it("does not inherit a streak from a different check", () => {
    const result = evaluateRoundGate({
      selfEval: successStop(),
      afterEvidence: failing,
      gateEntries: [],
      rejectionStreak: streak("user_gate_unresolved", 2),
    });
    assert.equal(result.decision.action, "reject",
      "the required-command check starts its own streak");
    assert.equal(result.decision.fix_instructions, "");
  });

  it("always accepts a clean retry, whatever the persisted streak", () => {
    const result = evaluateRoundGate({
      selfEval: successStop(),
      afterEvidence: [commandObservation("passed")],
      gateEntries: [],
      rejectionStreak: streak("required_command_failed", 5),
    });
    assert.equal(result.decision.action, "accept",
      "there is no rejection-counter catch-all");
  });
});

describe("v4.1.4 — the rejection notice", () => {
  it("names the round and the check and never restates the finding", () => {
    const result = evaluateRoundGate({
      selfEval: successStop(),
      afterEvidence: [commandObservation("failed")],
      gateEntries: [],
      rejectionStreak: NO_STREAK,
    });
    const prompt = buildRejectionPrompt(4, result.decision, result.findings);
    assert.match(prompt, /rejected round 4 \(`required_command_failed`\)/);
    assert.ok(!prompt.includes("Reason:"),
      "a finding-backed rejection renders its detail once, as the finding");
  });

  it("states the reason when no finding carries it", () => {
    const prompt = buildRejectionPrompt(2, {
      action: "reject",
      reason: "a protocol reason",
      fix_instructions: "",
      check: "required_command_failed",
    }, []);
    assert.match(prompt, /Reason: a protocol reason/);
  });

  it("renders the required fix when one exists", () => {
    const result = evaluateRoundGate({
      selfEval: successStop(),
      afterEvidence: [commandObservation("failed")],
      gateEntries: [],
      rejectionStreak: streak("required_command_failed", 1),
    });
    const prompt = buildRejectionPrompt(2, result.decision, result.findings);
    assert.ok(prompt.includes(ESCALATION_NOTICE));
  });
});

describe("v4.1.4 — action texts", () => {
  it("has one actionable text per check", () => {
    assert.ok(roundGateActionFor("required_command_failed")!.includes("Re-run"));
    assert.ok(roundGateActionFor("user_gate_unresolved")!.includes("gate_check"));
    assert.equal(roundGateActionFor("evidence_integrity"), null,
      "a removed check has no action");
  });
});
