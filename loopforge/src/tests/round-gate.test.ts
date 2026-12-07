/** v4.1.6 — the ONE round gate: two narrow checks, no automatic termination. */

import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  buildRejectionPrompt,
  evaluateRoundGate,
  ESCALATION_NOTICE,
  ROUND_GATE_ACTIONS,
  ROUND_GATE_CHECKS,
  roundGateActionFor,
} from "../round-gate.js";
import type {
  CommandObservation,
  SelfEvaluation,
} from "../protocol.js";
import { evaluationFor } from "./_helpers.js";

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

describe("v4.1.5 — the round gate's rule set", () => {
  it("has exactly the two narrow checks", () => {
    assert.deepEqual(
      [...ROUND_GATE_CHECKS],
      ["required_command_failed", "nonterminal_outcome_stop"],
      "the round gate only enforces the command contradiction and legal stop combination",
    );
    assert.deepEqual(
      Object.keys(ROUND_GATE_ACTIONS).sort(),
      [...ROUND_GATE_CHECKS].sort(),
      "every check has exactly one action entry",
    );
  });
});

describe("v4.1.5 — required_command_failed", () => {
  it("rejects a success declaration contradicted by a failed required command", () => {
    const result = evaluateRoundGate({
      selfEval: successStop(),
      afterEvidence: [commandObservation("failed")],
      attempt: 1,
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
      attempt: 1,
    });
    assert.equal(result.decision.action, "accept");
    assert.deepEqual(result.findings, []);
  });

  it("ignores a failed required command when the outcome is not success", () => {
    const result = evaluateRoundGate({
      selfEval: evaluationFor({ outcome: "failed" }),
      afterEvidence: [commandObservation("failed")],
      attempt: 1,
    });
    assert.equal(result.decision.action, "accept");
  });

  it("accepts a passed required command", () => {
    const result = evaluateRoundGate({
      selfEval: successStop(),
      afterEvidence: [commandObservation("passed")],
      attempt: 1,
    });
    assert.equal(result.decision.action, "accept");
  });

  it("never filters timeout, unavailable, error or aborted observations", () => {
    for (const status of ["timeout", "unavailable", "error", "aborted"] as const) {
      const result = evaluateRoundGate({
        selfEval: successStop(),
        afterEvidence: [commandObservation(status)],
        attempt: 1,
      });
      assert.equal(result.decision.action, "reject",
        `${status} must not silently pass the gate`);
      assert.match(result.decision.reason, new RegExp(status));
    }
  });
});

describe("v4.1.6 — nonterminal_outcome_stop", () => {
  it("rejects partial and failed stop declarations", () => {
    for (const outcome of ["partial", "failed"] as const) {
      const result = evaluateRoundGate({
        selfEval: evaluationFor({ outcome, shouldContinue: false }),
        afterEvidence: [],
        attempt: 1,
      });
      assert.equal(result.decision.action, "reject");
      assert.equal(result.decision.check, "nonterminal_outcome_stop");
      assert.match(result.decision.reason, new RegExp(`outcome=${outcome}`));
      assert.equal(result.findings.length, 1);
      assert.equal(result.findings[0]!.field, "should_continue");
    }
  });

  it("accepts a continuing nonterminal outcome and a concrete blocked stop", () => {
    const continuing = evaluateRoundGate({
      selfEval: evaluationFor({ outcome: "partial", shouldContinue: true }),
      afterEvidence: [],
      attempt: 1,
    });
    assert.equal(continuing.decision.action, "accept");
    const blocked = evaluateRoundGate({
      selfEval: evaluationFor({
        outcome: "blocked",
        shouldContinue: false,
        blocker: "waiting for credentials",
      }),
      afterEvidence: [],
      attempt: 1,
    });
    assert.equal(blocked.decision.action, "accept");
  });
});

describe("v4.1.5 — the retry ladder never terminates", () => {
  const failing = [commandObservation("failed")];

  it("rejects the first occurrence without the escalation notice", () => {
    const result = evaluateRoundGate({
      selfEval: successStop(),
      afterEvidence: failing,
      attempt: 1,
    });
    assert.equal(result.decision.action, "reject");
    assert.equal(result.decision.fix_instructions, "");
  });

  it("rejects the second occurrence with the escalation/assistance notice", () => {
    const result = evaluateRoundGate({
      selfEval: successStop(),
      afterEvidence: failing,
      attempt: 2,
    });
    assert.equal(result.decision.action, "reject");
    assert.equal(result.decision.fix_instructions, ESCALATION_NOTICE);
    assert.match(ESCALATION_NOTICE, /loopforge_operator_assist/);
    assert.doesNotMatch(ESCALATION_NOTICE, /terminated/i);
  });

  it("still rejects (never terminates) the third and later occurrences", () => {
    for (const attempt of [3, 4, 10]) {
      const result = evaluateRoundGate({
        selfEval: successStop(),
        afterEvidence: failing,
        attempt,
      });
      assert.equal(result.decision.action, "reject",
        `attempt ${attempt} must stay a retry`);
      assert.equal(result.decision.fix_instructions, ESCALATION_NOTICE);
    }
  });

  it("always accepts a clean retry, whatever the attempt", () => {
    const result = evaluateRoundGate({
      selfEval: successStop(),
      afterEvidence: [commandObservation("passed")],
      attempt: 5,
    });
    assert.equal(result.decision.action, "accept",
      "there is no rejection-counter catch-all");
  });
});

describe("v4.1.5 — the rejection notice", () => {
  it("names the round and the check and never restates the finding", () => {
    const result = evaluateRoundGate({
      selfEval: successStop(),
      afterEvidence: [commandObservation("failed")],
      attempt: 1,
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
      attempt: 2,
    });
    const prompt = buildRejectionPrompt(2, result.decision, result.findings);
    assert.ok(prompt.includes(ESCALATION_NOTICE));
  });
});

describe("v4.1.5 — action texts", () => {
  it("has one actionable text per check", () => {
    assert.ok(roundGateActionFor("required_command_failed")!.includes("Re-run"));
    assert.ok(roundGateActionFor("nonterminal_outcome_stop")!.includes("should_continue=true"));
    assert.equal(roundGateActionFor("user_gate_unresolved"), null,
      "a removed check has no action");
  });
});
