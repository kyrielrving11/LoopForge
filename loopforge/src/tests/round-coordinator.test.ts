/** v4.1.4 — RoundCoordinator: gate → posture → stop declaration mapping. */

import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { RoundCoordinator } from "../round-coordinator.js";
import type { RoundProcessInput } from "../round-coordinator.js";
import { emptyCommittedHistory, loadCommittedHistory } from "../history.js";
import type {
  CommandObservation,
  MachineObservation,
  SelfEvaluation,
} from "../protocol.js";
import {
  committedFeedbackRound,
  deltasFrom,
  evaluationFor,
  fixtureEvidencePosture,
  MemoryLoopStore,
} from "./_helpers.js";

// ═══════════════════════════════════════════════════════════════════════════
// Helpers
// ═══════════════════════════════════════════════════════════════════════════

function se(overrides: Partial<SelfEvaluation> = {}): SelfEvaluation {
  const { should_continue, outcome, output_summary, ...rest } = overrides;
  return evaluationFor({
    outcome: outcome ?? "failed",
    outputSummary: output_summary ?? "Fixed 3 bugs in auth module.",
    shouldContinue: should_continue ?? true,
    remaining: ["add unit tests"],
    ...rest,
  });
}

/** An after-phase command observation. The default passes. */
function cmdSnap(
  status: CommandObservation["status"] = "passed",
  overrides: { required?: boolean } = {},
): CommandObservation {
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
      argv: ["npm", "run", "verify"],
      cwd: ".",
      configHash: "0".repeat(64),
      required: overrides.required ?? false,
      exitCode: status === "passed" ? 0 : 1,
      signal: null,
      durationMs: 10,
      stdoutSha256: "0".repeat(64),
      stderrSha256: "0".repeat(64),
      stdoutExcerpt: "",
      stderrExcerpt: "",
      truncated: false,
      entrypointFiles: [],
    },
  };
}

function failingRequired(): CommandObservation {
  return cmdSnap("failed", { required: true });
}

/** An observed after-phase Git change set (empty: nothing changed). */
function gitAfter(files: string[]): MachineObservation {
  return {
    schemaVersion: 3,
    providerId: "git",
    kind: "git",
    phase: "after",
    startedAt: 0,
    finishedAt: 0,
    status: "observed",
    files,
    data: {
      dirty: files,
      fingerprints: Object.fromEntries(files.map((file) => [file, "33188:abc"])),
      coverage: "tracked_and_non_ignored_untracked",
    },
  } as unknown as MachineObservation;
}

function minimalInput(overrides: Partial<RoundProcessInput> = {}): RoundProcessInput {
  return {
    loopId: "test-loop",
    currentRound: 2,
    maxRounds: 20,
    selfEval: se(),
    consecutiveRejections: 0,
    evidenceDeltas: deltasFrom([cmdSnap()]),
    ...overrides,
  };
}

// ═══════════════════════════════════════════════════════════════════════════
// History
// ═══════════════════════════════════════════════════════════════════════════

describe("v4.0.1 — one pre-commit history read", () => {
  it("uses the history supplied by the advance path instead of re-reading", () => {
    const store = new MemoryLoopStore();
    store.listEntries = () => {
      throw new Error("the coordinator must not re-read history");
    };
    const coordinator = new RoundCoordinator(store);
    const result = coordinator.processRound(minimalInput({
      currentRound: 1,
      history: emptyCommittedHistory("test-loop"),
    }));
    assert.notEqual(result.action, "reject");
    assert.notEqual(result.action, "terminate");
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// Happy path and the stop declaration mapping
// ═══════════════════════════════════════════════════════════════════════════

describe("v4.1.4 — stop declaration mapping", () => {
  const coordinator = new RoundCoordinator();

  it("accepts a normal round and returns continue", () => {
    const result = coordinator.processRound(minimalInput());
    assert.equal(result.action, "continue");
    assert.equal("verificationFlags" in result, false,
      "an accepted round commits no findings field at all (D14)");
    assert.equal(result.agentOutcome, "failed");
  });

  it("maps outcome=success + stop to completed", () => {
    const result = coordinator.processRound(minimalInput({
      selfEval: se({ outcome: "success", should_continue: false }),
    }));
    assert.equal(result.action, "stop");
    assert.equal(result.stopReason, "completed");
  });

  it("maps outcome=partial + stop to incomplete", () => {
    const result = coordinator.processRound(minimalInput({
      selfEval: se({ outcome: "partial", should_continue: false }),
    }));
    assert.equal(result.action, "stop");
    assert.equal(result.stopReason, "incomplete");
  });

  it("maps outcome=failed + stop to failed", () => {
    const result = coordinator.processRound(minimalInput({
      selfEval: se({ outcome: "failed", should_continue: false }),
    }));
    assert.equal(result.action, "stop");
    assert.equal(result.stopReason, "failed");
  });

  it("maps outcome=blocked + stop to blocked", () => {
    const result = coordinator.processRound(minimalInput({
      selfEval: se({
        outcome: "blocked",
        should_continue: false,
        blocker: "missing production credentials",
      }),
    }));
    assert.equal(result.action, "stop");
    assert.equal(result.stopReason, "blocked");
  });

  it("stops at maxRounds", () => {
    const result = coordinator.processRound(minimalInput({
      currentRound: 20,
      maxRounds: 20,
    }));
    assert.equal(result.action, "stop");
    assert.equal(result.stopReason, "max_rounds");
  });

  it("an entrypoint change is recorded, never rejected", () => {
    const git = {
      schemaVersion: 3,
      providerId: "git",
      kind: "git" as const,
      phase: "after" as const,
      startedAt: 0,
      finishedAt: 0,
      status: "observed" as const,
      files: ["package.json"],
      data: {
        dirty: ["package.json"],
        fingerprints: { "package.json": "33188:abc" },
        coverage: "tracked_and_non_ignored_untracked" as const,
      },
    };
    const command = {
      ...cmdSnap("passed"),
      data: { ...cmdSnap("passed").data, entrypointFiles: ["package.json"] },
    };
    const result = coordinator.processRound(minimalInput({
      selfEval: se({ outcome: "success", should_continue: false }),
      evidenceDeltas: deltasFrom([git as unknown as MachineObservation, command]),
    }));
    assert.equal(result.action, "stop");
    assert.equal(result.stopReason, "completed");
    assert.equal(result.evidencePosture.commands[0]?.entrypointChanged, true);
  });

  it("completed does not depend on any command result", () => {
    const result = coordinator.processRound(minimalInput({
      selfEval: se({ outcome: "success", should_continue: false }),
      evidenceDeltas: [],
      afterEvidence: [],
    }));
    assert.equal(result.stopReason, "completed",
      "the stop mapping is a pure declaration mapping");
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// Rejection
// ═══════════════════════════════════════════════════════════════════════════

describe("v4.1.4 — rejection", () => {
  const coordinator = new RoundCoordinator();

  it("rejects a success declaration contradicted by a failed required command", () => {
    const result = coordinator.processRound(minimalInput({
      selfEval: se({ outcome: "success", should_continue: false }),
      evidenceDeltas: deltasFrom([failingRequired()]),
    }));
    assert.equal(result.action, "reject");
    assert.ok(result.rejectionPrompt);
    assert.match(result.rejectionPrompt, /The enforcement gate rejected round 2/);
    assert.equal(result.rejectionCheck, "required_command_failed");
    assert.equal(result.verificationFlags?.length, 1);
    assert.equal(result.verificationFlags?.[0]!.severity, "error");
  });

  it("terminates on the third consecutive same-check rejection", () => {
    const result = coordinator.processRound(minimalInput({
      selfEval: se({ outcome: "success", should_continue: false }),
      evidenceDeltas: deltasFrom([failingRequired()]),
      consecutiveRejections: 2,
      lastRejectionCheck: "required_command_failed",
    }));
    assert.equal(result.action, "terminate");
    assert.equal(result.stopReason, "enforcement_terminated");
  });

  it("never rejects a partial declaration, even with a failed required command whose entrypoint changed", () => {
    const git = gitAfter(["scripts/verify.mjs"]);
    const required = failingRequired();
    const command = {
      ...required,
      data: { ...required.data, entrypointFiles: ["scripts/verify.mjs"] },
    };
    for (const shouldContinue of [true, false]) {
      const result = coordinator.processRound(minimalInput({
        selfEval: se({ outcome: "partial", should_continue: shouldContinue }),
        evidenceDeltas: deltasFrom([git, command]),
      }));
      assert.equal(result.action, shouldContinue ? "continue" : "stop");
      if (!shouldContinue) assert.equal(result.stopReason, "incomplete");
      assert.equal(result.verificationFlags, undefined,
        "an accepted round commits no findings");
      const observed = result.evidencePosture.commands[0]!;
      assert.equal(observed.status, "failed");
      assert.equal(observed.required, true);
      assert.equal(observed.entrypointChanged, true,
        "the change is recorded as a fact, not judged");
    }
    const contrast = coordinator.processRound(minimalInput({
      selfEval: se({ outcome: "success", should_continue: false }),
      evidenceDeltas: deltasFrom([git, command]),
    }));
    assert.equal(contrast.action, "reject",
      "the same evidence rejects only a success declaration");
  });

  it("never rejects rounds that leave the workspace unchanged", () => {
    const store = new MemoryLoopStore();
    const summary = "Investigated the failure; no change yet.";
    for (let round = 1; round <= 8; round++) {
      const result = coordinator.processRound(minimalInput({
        currentRound: round,
        selfEval: se({ outcome: "failed", output_summary: summary }),
        evidenceDeltas: deltasFrom([gitAfter([]), cmdSnap()]),
        history: loadCommittedHistory(store, "test-loop"),
      }));
      assert.equal(result.action, "continue",
        `round ${round} is accepted after ${round - 1} unchanged rounds`);
      assert.equal(result.evidencePosture.workspace.status, "observed");
      assert.equal(result.evidencePosture.workspace.changedPathCount, 0);
      store.appendEntry(committedFeedbackRound(round, {
        loopId: "test-loop",
        outputSummary: summary,
        evidencePosture: fixtureEvidencePosture(round, {
          workspace: { status: "observed", changedPathCount: 0, headMoved: false },
        }),
      }));
    }
  });

  it("accepts a clean retry regardless of the persisted streak", () => {
    const result = coordinator.processRound(minimalInput({
      selfEval: se({ outcome: "partial" }),
      consecutiveRejections: 5,
      lastRejectionCheck: "required_command_failed",
    }));
    assert.equal(result.action, "continue",
      "there is no rejection-counter catch-all");
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// Posture
// ═══════════════════════════════════════════════════════════════════════════

describe("v4.1.4 — posture is derived once per attempt", () => {
  const coordinator = new RoundCoordinator();

  it("carries command observations with exit codes", () => {
    const result = coordinator.processRound(minimalInput({
      evidenceDeltas: deltasFrom([failingRequired()]),
    }));
    assert.equal(result.evidencePosture.commands.length, 1);
    assert.deepEqual(result.evidencePosture.commands[0], {
      commandId: "verify",
      status: "failed",
      required: true,
      exitCode: 1,
      entrypointChanged: null,
    });
  });

  it("a rejected attempt still carries its transient posture", () => {
    const result = coordinator.processRound(minimalInput({
      selfEval: se({ outcome: "success", should_continue: false }),
      evidenceDeltas: deltasFrom([failingRequired()]),
    }));
    assert.equal(result.evidencePosture.kind, "evaluation");
    assert.equal(result.action, "reject");
  });
});
