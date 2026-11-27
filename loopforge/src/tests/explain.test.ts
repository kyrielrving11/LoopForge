/** v3.8 — `explain`: the read-only per-round "why" view. */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { buildExplain, renderExplain } from "../explain.js";
import {
  committedBacktrackRound,
  committedFeedbackRound,
  historyOf,
  installTestCommandProvider,
  promptArtifact,
} from "./_helpers.js";
import { criterionClaims } from "./_helpers.js";
import { makeExecutionReport } from "../protocol.js";

describe("v3.8 — explain view", () => {
  const gitObservation = (files: string[]) => ({
    schemaVersion: 3 as const,
    providerId: "git",
    kind: "git" as const,
    phase: "after" as const,
    startedAt: 0,
    finishedAt: 0,
    status: "observed" as const,
    files,
    data: {
      dirty: files,
      fingerprints: Object.fromEntries(files.map((file) => [file, "m:1"])),
      coverage: "tracked_and_non_ignored_untracked" as const,
    },
  });

  const entry = (round: number, opts: Parameters<typeof committedFeedbackRound>[1] = {}) =>
    committedFeedbackRound(round, { loopId: "explain-loop", ...opts });

  /** "verify" is the command installTestCommandProvider configures. */

  const commandObservation = () => ({
    schemaVersion: 1,
    providerId: "command:verify",
    kind: "command" as const,
    phase: "after" as const,
    startedAt: 0,
    finishedAt: 0,
    status: "passed" as const,
    files: [],
    data: {
      commandId: "verify",
      argv: ["node", "-e", "verify"],
      cwd: ".",
      configHash: "0".repeat(64),
      required: false,
      exitCode: 0,
      signal: null,
      durationMs: 1,
      stdoutSha256: "0".repeat(64),
      stderrSha256: "0".repeat(64),
      stdoutExcerpt: "",
      stderrExcerpt: "",
      truncated: false,
      entrypointFiles: [],
    },
  });

  it("reports each committed round with its report, observations, and flags", () => {
    const result = buildExplain("explain-loop", historyOf([
      entry(1, {
        beforeEvidence: [gitObservation([])],
        roundEvidence: [gitObservation(["src/a.ts"])],
        verificationFlags: [{
          check: "evidence_integrity", field: "files_changed", severity: "warn", detail: "mismatch",
        }],
      }),
    ]));
    assert.equal(result.rounds.length, 1);
    const round = result.rounds[0];
    assert.equal(round.round, 1);
    assert.equal(round.action, "continue");
    assert.equal(round.observations.after.length, 1);
    assert.equal(round.observations.after[0].providerId, "git");
    assert.deepEqual(round.observationDelta[0].changedFiles, ["src/a.ts"]);
    assert.equal(round.flags[0].check, "evidence_integrity");
    // v3.9.1: explain reads the same receipt projection as status.
    assert.equal(round.submission.record, "committed");
    assert.equal(round.submission.entered_history, true);
    assert.equal(round.git_status, "observed");
    assert.deepEqual(round.files_changed, ["src/a.ts"]);
  });

  it("v4.0.6: exposes the committed objective refinement as an Agent report", () => {
    const result = buildExplain("explain-loop", historyOf([
      entry(1, {
        objectiveRefinement: "Deliver the portal with migration tooling",
      }),
    ]));
    assert.equal(result.rounds[0]?.report?.objective_refinement,
      "Deliver the portal with migration tooling");
    assert.ok(renderExplain(result).includes(
      "objective refinement (Agent report): Deliver the portal with migration tooling",
    ));
  });

  it("marks a round without after-phase observations as evidence-incomplete", () => {
    const result = buildExplain("explain-loop", historyOf([entry(1)]));
    assert.equal(result.rounds[0].evidenceIncomplete, true);
  });

  it("filters to a single round when asked", () => {
    const result = buildExplain("explain-loop", historyOf([entry(1), entry(2)]), 2);
    assert.deepEqual(result.rounds.map((round) => round.round), [2]);
  });




  it("v4.0.2: reports a committed evaluation even without an execution_report", () => {
    const result = buildExplain("explain-loop", historyOf([
      entry(1, {
        noExecutionReport: true,
        outputSummary: "no execution report but a real summary",
      }),
    ]));
    const round = result.rounds[0];
    assert.ok(round.report);
    assert.equal(round.report?.output_summary, "no execution report but a real summary");
    assert.deepEqual(round.report?.claims, []);
  });

  it("v4.0.2: exposes context, assumptions, questions and blocker", () => {
    const result = buildExplain("explain-loop", historyOf([
      entry(1, {
        promptArtifact: promptArtifact({
          roundId: "loop:explain-loop:round:1",
          round: 1,
          renderedPrompt: "held",
          contextMode: "fresh_invocation",
          contextReason: "first_round",
        }),
        wrongAssumptions: ["old belief"],
        retractedConstraints: ["old rule"],
        openQuestions: ["still open?"],
        blocker: "needs credentials",
      }),
    ]));
    const round = result.rounds[0];
    assert.deepEqual(round.context, {
      mode: "fresh_invocation",
      reason: "first_round",
      // v4.0.5: the artifact carried no host instruction.
      userInstruction: null,
    });
    assert.deepEqual(round.wrongAssumptions, ["old belief"]);
    assert.deepEqual(round.retractedConstraints, ["old rule"]);
    assert.deepEqual(round.openQuestions, ["still open?"]);
    assert.equal(round.blocker, "needs credentials");
  });

  it("v4.0.2: rollbacks carry abandoned-path facts", () => {
    const directive = committedBacktrackRound(2, "explain-loop", 1);
    const transaction = (directive.loop_lineage as Record<string, unknown>)
      .round_transaction as Record<string, unknown>;
    const recovery = (transaction.snapshot as Record<string, unknown>)
      .recovery as Record<string, unknown>;
    recovery.approaches = ["tried the parser rewrite"];
    recovery.wrong_assumptions = ["the old parser was reusable"];
    const result = buildExplain("explain-loop", historyOf([directive]));
    assert.deepEqual(result.rollbacks[0]?.failedRounds, [2]);
    assert.deepEqual(result.rollbacks[0]?.approaches, ["tried the parser rewrite"]);
    assert.deepEqual(result.rollbacks[0]?.wrongAssumptions, ["the old parser was reusable"]);
  });

  it("renders a human-readable timeline without inventing facts", () => {
    const text = renderExplain(buildExplain("explain-loop", historyOf([entry(1)])));
    assert.match(text, /Loop explain-loop/);
    assert.match(text, /Round 1/);
    assert.match(text, /INCOMPLETE/);
  });

  it("is pure — explaining twice yields the same view", () => {
    const entries = [entry(1)];
    assert.deepEqual(buildExplain("explain-loop", historyOf(entries)), buildExplain("explain-loop", historyOf(entries)));
  });

  it("does not expose prompt text", () => {
    const result = buildExplain("explain-loop", historyOf([entry(1)]));
    assert.ok(!JSON.stringify(result).includes("renderedPrompt"));
  });

  it("keeps the machine report out of the agent's claim fields", () => {
    const report = makeExecutionReport({ claims: criterionClaims(["cr-11111111"]) });
    assert.equal(report.claims?.length, 1);
    assert.equal(report.claims?.[0]?.id, "cr-11111111");
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// v4.0.4 — result facts, labels and legacy reporting
// ═══════════════════════════════════════════════════════════════════════════

describe("v4.0.4 — explain separates the three fact kinds", () => {
  const loopId = "explain-facts";
  const entryFor = (
    round: number,
    opts: Parameters<typeof committedFeedbackRound>[1] = {},
  ) => committedFeedbackRound(round, { loopId, ...opts });

  it("renders Agent report, LoopForge decision and Machine evidence once", () => {
    const result = buildExplain(loopId, historyOf([
      entryFor(1, {
        outcome: "failed",
        shouldContinue: false,
        stopReason: "failed",
        outputSummary: "tried and failed",
        blocker: "missing credentials",
      }),
    ]));
    const round = result.rounds[0]!;
    assert.equal(round.loopStopReason, "failed");
    assert.equal(round.agentOutcome, "failed");
    assert.equal(round.agentShouldContinue, false);
    assert.equal(round.agentOutcome, "failed");
    assert.ok(!("machineBackedSuccess" in round),
      "the posture owns machineBackedSuccess; explain must not repeat it");

    const text = renderExplain(result);
    assert.ok(text.includes("Agent report"));
    assert.ok(text.includes("LoopForge decision"));
    assert.ok(text.includes("Machine evidence"));
    assert.ok(text.includes("loop_stop_reason: failed"));
    assert.ok(text.includes("outcome: failed"));
    assert.ok(text.includes("output_summary (Agent report): tried and failed"));
    assert.ok(text.includes("blocker: missing credentials"));
    assert.equal(text.match(/blocker: missing credentials/g)?.length, 1,
      "the blocker appears once in the three fact blocks");
    assert.ok(!/\n  stop_reason:/.test(text), "the old ambiguous label is gone");
    assert.ok(!/\n  evidence: /.test(text), "explain must not hand-render a second posture");
    assert.ok(!/\bconflict\b/i.test(text));
    assert.ok(!/\bverdict\b/i.test(text));
  });

  it("v4.1.1: renders the commit-time acceptance facts", () => {
    const withPosture = buildExplain(loopId, historyOf([
      entryFor(1, {
        evidencePosture: {
          round: 1,
          kind: "evaluation",
          status: "verified",
          machineBackedSuccess: true,
          verificationConfigured: true,
          workspace: { status: "observed", changedPathCount: 1, headMoved: null },
          files: null,
          providers: [],
          commands: [{ commandId: "verify", status: "passed", required: true }],
          acceptance: {
            criteria: [{
              id: "cr-00000001",
              status: "verified",
              commands: ["verify"],
              reasons: ["verified by verify"],
            }],
            verifiedCount: 1,
            insufficientCount: 0,
            contradictedCount: 0,
          },
          findings: [],
          interRoundDrift: { status: "not_applicable", reason: "first_round" },
          omitted: { providers: 0, commands: 0, findings: 0 },
        },
      }),
    ]));
    assert.equal(withPosture.rounds[0].acceptance?.verifiedCount, 1);
    const text = renderExplain(withPosture);
    assert.ok(text.includes("Acceptance at commit: verified 1"));
    assert.ok(text.includes("cr-00000001"));
  });

  it("reports legacy rounds instead of silently showing an empty timeline", () => {
    const legacy = [1, 2].map((round) => {
      const record = entryFor(round);
      const lineage = record.loop_lineage as Record<string, unknown>;
      const transaction = lineage.round_transaction as Record<string, unknown>;
      (transaction.snapshot as Record<string, unknown>).schemaVersion = 5;
      return record;
    });
    const result = buildExplain(loopId, historyOf(legacy));
    assert.equal(result.legacyRounds, 2);
    assert.match(renderExplain(result), /2 4\.0\.3 legacy round\(s\) not decoded/);
  });

  it("Explain and its embedded receipt agree about the same committed facts", () => {
    const result = buildExplain(loopId, historyOf([
      entryFor(1, {
        outcome: "blocked",
        shouldContinue: false,
        stopReason: "blocked",
        blocker: "needs a decision",
      }),
    ]));
    const round = result.rounds[0]!;
    assert.equal(round.submission.loop_stop_reason, round.loopStopReason);
    assert.equal(round.submission.agent_outcome, round.agentOutcome);
  });
});
