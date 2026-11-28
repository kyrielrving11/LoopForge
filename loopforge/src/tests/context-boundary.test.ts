/** v4.0.2 — the derived prompt context boundary.
 *
 * The boundary is a compiler fact, written into the PromptArtifact. It is
 * never submitted by the Agent and never re-derived by a response builder.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  derivePromptContextBoundary,
  promptContextPairIssue,
} from "../context-boundary.js";
import { compileLoop } from "../loop-compiler.js";
import { makeLoopCompileRequest } from "../protocol.js";
import { committedBacktrackRound, committedFeedbackRound } from "./_helpers.js";

function compile(
  context: Record<string, unknown> | null,
  overrides: Partial<ReturnType<typeof makeLoopCompileRequest>> = {},
) {
  return compileLoop(makeLoopCompileRequest({
    loop_id: "context-loop",
    task: "Do the work",
    ...overrides,
  }), context);
}

describe("derivePromptContextBoundary — explicit context policy", () => {
  it("a retry below the rejection escalation threshold stays in context", () => {
    assert.deepEqual(
      derivePromptContextBoundary({
        round: 3,
        attempt: 2,
        consecutiveRejections: 1,
        recoveryBoundary: true,
        hasPreviousCommittedRound: true,
        previousCommittedNextContext: "same_invocation",
        invocationRecovery: false,
      }),
      { mode: "same_round_retry", reason: "enforcement_retry" },
    );
  });

  it("repeated same-check rejection starts clean context regardless of prompt level", () => {
    assert.deepEqual(
      derivePromptContextBoundary({
        round: 3,
        attempt: 3,
        consecutiveRejections: 2,
        recoveryBoundary: false,
        hasPreviousCommittedRound: true,
        previousCommittedNextContext: "same_invocation",
        invocationRecovery: false,
      }),
      { mode: "fresh_invocation", reason: "rejection_escalation" },
    );
  });

  it("a recovery boundary with attempt 1 is a fresh redo", () => {
    assert.deepEqual(
      derivePromptContextBoundary({
        round: 3,
        attempt: 1,
        consecutiveRejections: 0,
        recoveryBoundary: true,
        hasPreviousCommittedRound: true,
        previousCommittedNextContext: "same_invocation",
        invocationRecovery: false,
      }),
      { mode: "fresh_invocation", reason: "recovery_redo" },
    );
  });

  it("round 1 without prior committed history is first_round", () => {
    assert.deepEqual(
      derivePromptContextBoundary({
        round: 1,
        attempt: 1,
        consecutiveRejections: 0,
        recoveryBoundary: false,
        hasPreviousCommittedRound: false,
        previousCommittedNextContext: "same_invocation",
        invocationRecovery: false,
      }),
      { mode: "fresh_invocation", reason: "first_round" },
    );
  });

  it("a normal later round continues the invocation", () => {
    assert.deepEqual(
      derivePromptContextBoundary({
        round: 4,
        attempt: 1,
        consecutiveRejections: 0,
        recoveryBoundary: false,
        hasPreviousCommittedRound: true,
        previousCommittedNextContext: "same_invocation",
        invocationRecovery: false,
      }),
      { mode: "same_invocation", reason: "agent_continuation" },
    );
  });

  it("a committed next_context makes the next round fresh/agent_requested", () => {
    assert.deepEqual(
      derivePromptContextBoundary({
        round: 4,
        attempt: 1,
        consecutiveRejections: 0,
        recoveryBoundary: false,
        hasPreviousCommittedRound: true,
        previousCommittedNextContext: "fresh_invocation",
        invocationRecovery: false,
      }),
      { mode: "fresh_invocation", reason: "agent_requested" },
    );
  });

  it("round > 1 without a committed predecessor fails closed", () => {
    assert.throws(
      () => derivePromptContextBoundary({
        round: 2,
        attempt: 1,
        consecutiveRejections: 0,
        recoveryBoundary: false,
        hasPreviousCommittedRound: false,
        previousCommittedNextContext: "same_invocation",
        invocationRecovery: false,
      }),
      (error: unknown) =>
        (error as { code?: string }).code === "context_boundary_unresolved",
    );
  });

  it("a committed predecessor without a legal next_context fails closed", () => {
    assert.throws(
      () => derivePromptContextBoundary({
        round: 2,
        attempt: 1,
        consecutiveRejections: 0,
        recoveryBoundary: false,
        hasPreviousCommittedRound: true,
        previousCommittedNextContext: null,
        invocationRecovery: false,
      }),
      (error: unknown) =>
        (error as { code?: string }).code === "context_boundary_unresolved",
    );
  });

  it("invocation recovery overlays a non-fresh base but never rewrites a fresh one", () => {
    assert.deepEqual(
      derivePromptContextBoundary({
        round: 4,
        attempt: 1,
        consecutiveRejections: 0,
        recoveryBoundary: false,
        hasPreviousCommittedRound: true,
        previousCommittedNextContext: "same_invocation",
        invocationRecovery: true,
      }),
      { mode: "fresh_invocation", reason: "invocation_recovery" },
    );
    assert.deepEqual(
      derivePromptContextBoundary({
        round: 4,
        attempt: 1,
        consecutiveRejections: 0,
        recoveryBoundary: false,
        hasPreviousCommittedRound: true,
        previousCommittedNextContext: "fresh_invocation",
        invocationRecovery: true,
      }),
      { mode: "fresh_invocation", reason: "agent_requested" },
      "a fresh base reason is never rewritten",
    );
  });
});

describe("compileLoop — context boundary is an artifact fact", () => {
  it("round 1 is fresh/first_round", () => {
    const response = compile(null);
    assert.equal(response.prompt_artifact?.contextMode, "fresh_invocation");
    assert.equal(response.prompt_artifact?.contextReason, "first_round");
    assert.match(response.prompt, /Context: clean context — first round \(fresh_invocation\)/);
  });

  it("a committed prior round makes the next round same_invocation", () => {
    const loopId = "context-loop";
    const response = compile({
      results: [committedFeedbackRound(1, { loopId })],
    }, { round: 2 });
    assert.equal(response.prompt_artifact?.contextMode, "same_invocation");
    assert.equal(response.prompt_artifact?.contextReason, "agent_continuation");
    assert.equal(response.prompt_artifact?.level, "l1");
    assert.equal(response.prompt_artifact?.invocationStartRound, 1);
  });

  it("a committed next_context opens the next round in fresh context", () => {
    const loopId = "context-loop";
    const response = compile({
      results: [committedFeedbackRound(1, {
        loopId,
        nextContext: "fresh_invocation",
      })],
    }, { round: 2 });
    assert.equal(response.prompt_artifact?.contextMode, "fresh_invocation");
    assert.equal(response.prompt_artifact?.contextReason, "agent_requested");
    assert.equal(response.prompt_artifact?.level, "l2");
    assert.equal(response.prompt_artifact?.invocationStartRound, 2);
  });

  it("attempt 2 is same_round_retry and still renders Loop Memory", () => {
    const loopId = "context-loop";
    const response = compile({
      results: [committedFeedbackRound(1, {
        loopId,
        outputSummary: "COMMITTED_REPORT_TEXT",
      })],
    }, { round: 2, attempt: 2, invocation_start_round: 2, rejection_notice: "fix the finding" });
    assert.equal(response.prompt_artifact?.contextMode, "same_round_retry");
    assert.equal(response.prompt_artifact?.contextReason, "enforcement_retry");
    assert.match(response.prompt, /Context: in-context repair \(same_round_retry; enforcement_retry; continue original invocation if alive; lessons injected\)/);
    assert.ok(response.prompt.includes("Loop Memory — yours"));
    assert.ok(response.prompt_artifact?.sections.includes("loop_memory"));
    // A committed report is not memory: only an explicit memory_patch is.
    assert.doesNotMatch(response.prompt, /COMMITTED_REPORT_TEXT/);
    // The first L0 retry is in-context repair: the failure lessons are IN the
    // original invocation's prompt.
    assert.ok(response.prompt.includes("fix the finding"));
    // The original invocation already holds the round-boundary rules; the
    // in-context retry ends with one submit line.
    assert.ok(!response.prompt.includes("## Round Boundary"));
    assert.ok(response.prompt.includes("### Submit"));
  });

  it("a pending rollback is a fresh recovery redo that keeps surviving memory", () => {
    const loopId = "context-loop";
    const response = compile({
      results: [
        committedFeedbackRound(1, {
          loopId,
          memoryPatch: { upsert: [{ id: "lesson", text: "the old branch was wrong" }] },
        }),
        committedBacktrackRound(2, loopId, 1),
      ],
    }, { round: 2 });
    assert.equal(response.prompt_artifact?.contextMode, "fresh_invocation");
    assert.equal(response.prompt_artifact?.contextReason, "recovery_redo");
    // The redo still renders the retained committed memory and the current
    // Recovery Brief; the pending directive is not duplicated as recovery
    // history.
    assert.ok(response.prompt.includes("- [lesson] the old branch was wrong"));
    assert.match(response.prompt, /Recovery Brief/);
    assert.ok(response.prompt_artifact?.sections.includes("loop_memory"));
  });

  it("a recovery redo retry below the escalation threshold keeps memory", () => {
    const loopId = "context-loop";
    const response = compile({
      results: [
        committedFeedbackRound(1, {
          loopId,
          memoryPatch: { upsert: [{ id: "lesson", text: "the old branch was wrong" }] },
        }),
        committedBacktrackRound(2, loopId, 1),
      ],
    }, { round: 2, attempt: 2, invocation_start_round: 2, rejection_notice: "fix the finding" });
    assert.equal(response.recompile_level, "l0");
    assert.equal(response.prompt_artifact?.contextMode, "same_round_retry");
    assert.equal(response.prompt_artifact?.contextReason, "enforcement_retry");
    assert.ok(response.prompt.includes("- [lesson] the old branch was wrong"));
    assert.match(response.prompt, /Context: in-context repair/);
    assert.match(response.prompt, /Recovery Brief/);
  });

  it("rejection escalation starts a fresh invocation and re-renders committed memory", () => {
    const loopId = "context-loop";
    const response = compile({
      results: [committedFeedbackRound(1, {
        loopId,
        outputSummary: "COMMITTED_REPORT_TEXT",
        memoryPatch: { upsert: [{ id: "plan", text: "durable plan entry" }] },
      })],
    }, {
      round: 2,
      attempt: 2,
      consecutive_rejections: 2,
      rejection_notice: "rebuild from committed facts",
    });
    assert.equal(response.recompile_level, "l2");
    assert.equal(response.prompt_artifact?.contextMode, "fresh_invocation");
    assert.equal(response.prompt_artifact?.contextReason, "rejection_escalation");
    assert.ok(response.prompt.includes("- [plan] durable plan entry"));
    assert.match(response.prompt, /rejected attempt's posture is transient/);
    assert.match(response.prompt, /Inspect the current workspace before acting/);
    assert.equal(response.prompt_artifact?.round, 2);
    assert.equal(response.prompt_artifact?.attempt, 2);
  });
});

describe("v4.0.5 — invocation recovery is a cold retry boundary", () => {
  it("below the escalation threshold a lost invocation becomes fresh context", () => {
    assert.deepEqual(
      derivePromptContextBoundary({
        round: 3,
        attempt: 2,
        consecutiveRejections: 1,
        recoveryBoundary: true,
        hasPreviousCommittedRound: true,
        previousCommittedNextContext: "same_invocation",
        invocationRecovery: true,
      }),
      { mode: "fresh_invocation", reason: "invocation_recovery" },
    );
  });

  it("the escalation threshold wins over invocation recovery", () => {
    assert.deepEqual(
      derivePromptContextBoundary({
        round: 3,
        attempt: 3,
        consecutiveRejections: 2,
        recoveryBoundary: false,
        hasPreviousCommittedRound: true,
        previousCommittedNextContext: "same_invocation",
        invocationRecovery: true,
      }),
      { mode: "fresh_invocation", reason: "rejection_escalation" },
    );
  });

  it("without the flag the first retry stays in context", () => {
    assert.deepEqual(
      derivePromptContextBoundary({
        round: 3,
        attempt: 2,
        consecutiveRejections: 0,
        recoveryBoundary: false,
        hasPreviousCommittedRound: true,
        previousCommittedNextContext: "same_invocation",
        invocationRecovery: false,
      }),
      { mode: "same_round_retry", reason: "enforcement_retry" },
    );
  });

  it("attempt 1 of a continuing invocation becomes fresh when lost", () => {
    assert.deepEqual(
      derivePromptContextBoundary({
        round: 3,
        attempt: 1,
        consecutiveRejections: 0,
        recoveryBoundary: false,
        hasPreviousCommittedRound: true,
        previousCommittedNextContext: "same_invocation",
        invocationRecovery: true,
      }),
      { mode: "fresh_invocation", reason: "invocation_recovery" },
    );
  });

  it("a cold handoff rehydrates L2 with memory, prior evidence and routing", () => {
    const loopId = "context-loop";
    const response = compile({
      results: [committedFeedbackRound(1, {
        loopId,
        outputSummary: "COMMITTED_REPORT_TEXT",
        memoryPatch: { upsert: [{ id: "plan", text: "SURVIVING_MEMORY_TEXT" }] },
      })],
    }, {
      round: 2,
      attempt: 2,
      invocation_recovery: true,
      rejection_notice: "fix the finding",
    });
    assert.equal(response.recompile_level, "l2");
    assert.equal(response.prompt_artifact?.contextMode, "fresh_invocation");
    assert.equal(response.prompt_artifact?.contextReason, "invocation_recovery");
    assert.match(response.prompt, /clean context repair \+ invocation recovery/);
    assert.match(response.prompt, /SURVIVING_MEMORY_TEXT/);
    assert.doesNotMatch(response.prompt, /COMMITTED_REPORT_TEXT/,
      "a committed report is not memory");
    assert.match(response.prompt, /Loop Memory — yours/);
    assert.match(response.prompt, /Machine Evidence — previous committed round R1/);
    assert.doesNotMatch(response.prompt, /self-contained prompt/);
    assert.match(response.prompt, /cold-context replacement/);
  });

  it("the pair guard enforces the whole legal tuple table", () => {
    const legal: Array<Parameters<typeof promptContextPairIssue>[0]> = [
      { level: "l2", mode: "fresh_invocation", reason: "first_round", attempt: 1, round: 1 },
      { level: "l2", mode: "fresh_invocation", reason: "agent_requested", attempt: 1, round: 3 },
      { level: "l2", mode: "fresh_invocation", reason: "recovery_redo", attempt: 1, round: 3 },
      { level: "l2", mode: "fresh_invocation", reason: "rejection_escalation", attempt: 3, round: 3 },
      { level: "l2", mode: "fresh_invocation", reason: "invocation_recovery", attempt: 2, round: 3 },
      { level: "l2", mode: "fresh_invocation", reason: "invocation_recovery", attempt: 1, round: 3 },
      { level: "l1", mode: "same_invocation", reason: "agent_continuation", attempt: 1, round: 3 },
      { level: "l0", mode: "same_round_retry", reason: "enforcement_retry", attempt: 2, round: 3 },
    ];
    for (const tuple of legal) {
      assert.equal(promptContextPairIssue(tuple), null,
        `${tuple.mode}/${tuple.reason}/${tuple.level} must be legal`);
    }
    const illegal: Array<Parameters<typeof promptContextPairIssue>[0]> = [
      { level: "l2", mode: "same_round_retry", reason: "enforcement_retry", attempt: 2, round: 3 },
      { level: "l1", mode: "fresh_invocation", reason: "agent_requested", attempt: 1, round: 3 },
      { level: "l0", mode: "fresh_invocation", reason: "first_round", attempt: 1, round: 1 },
      { level: "l1", mode: "same_invocation", reason: "agent_continuation", attempt: 2, round: 3 },
      { level: "l2", mode: "fresh_invocation", reason: "first_round", attempt: 1, round: 2 },
      { level: "l2", mode: "fresh_invocation", reason: "invocation_recovery", attempt: 1, round: 1 },
      { level: "l2", mode: "fresh_invocation", reason: "enforcement_retry", attempt: 2, round: 3 },
    ];
    for (const tuple of illegal) {
      assert.ok(promptContextPairIssue(tuple),
        `${tuple.mode}/${tuple.reason}/${tuple.level} must be illegal`);
    }
  });
});

describe("the boundary chooses density; density never chooses the boundary", () => {
  it("the three modes own L2, L1 and L0", () => {
    const loopId = "density-boundary";
    const fresh = compile(null);
    assert.equal(fresh.prompt_artifact?.contextMode, "fresh_invocation");
    assert.equal(fresh.prompt_artifact?.level, "l2");
    const continuation = compile({
      results: [committedFeedbackRound(1, { loopId })],
    }, { round: 2 });
    assert.equal(continuation.prompt_artifact?.contextMode, "same_invocation");
    assert.equal(continuation.prompt_artifact?.level, "l1");
    const requested = compile({
      results: [committedFeedbackRound(1, {
        loopId,
        nextContext: "fresh_invocation",
      })],
    }, { round: 2 });
    assert.equal(requested.prompt_artifact?.contextMode, "fresh_invocation");
    assert.equal(requested.prompt_artifact?.level, "l2");
    const retry = compile({
      results: [committedFeedbackRound(1, { loopId })],
    }, { round: 2, attempt: 2, invocation_start_round: 2, rejection_notice: "fix it" });
    assert.equal(retry.prompt_artifact?.contextMode, "same_round_retry");
    assert.equal(retry.prompt_artifact?.level, "l0");
  });
});

describe("v4.1.1 — a machine contradiction is a normal next-round fact", () => {
  it("does not open clean context or fabricate a retry notice", () => {
    const loopId = "contradiction-clean";
    const response = compile({
      results: [committedFeedbackRound(1, {
        loopId,
        verificationFlags: [{
          field: "success",
          check: "success_contradiction",
          severity: "error",
          detail: "MACHINE_DENIES_CLAIM",
        }],
      })],
    }, { round: 2 });
    assert.equal(response.recompile_level, "l1");
    assert.equal(response.prompt_artifact?.contextMode, "same_invocation");
    assert.equal(response.prompt_artifact?.contextReason, "agent_continuation",
      "no machine fact silently opens a new invocation");
    assert.ok(response.prompt.includes("MACHINE_DENIES_CLAIM"),
      "the machine finding is carried into the continuation");
    assert.ok(!response.prompt.includes("Retry Requirements"),
      "a non-retry continuation must not fabricate a rejection notice");
  });
});

describe("the decoder enforces the same context pairs", () => {
  it("rejects an artifact whose level does not belong to its boundary", async () => {
    const { parseRoundTransactionSnapshot } = await import("../round-transaction.js");
    const entry = committedFeedbackRound(1, {
      loopId: "illegal-pair",
      attempt: 2,
      promptArtifact: {
        schemaVersion: 13,
        roundId: "loop:illegal-pair:round:1",
        round: 1,
        attempt: 2,
        invocationStartRound: 1,
        level: "l2",
        contextMode: "same_round_retry",
        contextReason: "enforcement_retry",
        renderedPrompt: "retry",
        promptHash: "h",
        stateHash: "s",
        guidanceId: "g-fixture",
        sections: [],
        droppedSections: [],
        protectedOverflow: false,
        budget: 0,
        renderedChars: 0,
        coverage: { active: [], rendered: [], omitted: [], complete: true },
      },
    });
    const snapshot = (entry.loop_lineage as Record<string, unknown>)
      .round_transaction as Record<string, unknown>;
    assert.equal(parseRoundTransactionSnapshot(snapshot.snapshot), null,
      "the illegal level/mode pair is not committed history");
  });

  it("rejects an invocationStartRound outside 1..round or inconsistent with fresh", async () => {
    const { parseRoundTransactionSnapshot } = await import("../round-transaction.js");
    const { promptArtifact } = await import("./_helpers.js");
    const build = (round: number, start: number) => {
      const entry = committedFeedbackRound(round, {
        loopId: "bad-start",
        promptArtifact: {
          ...promptArtifact({
            roundId: `loop:bad-start:round:${round}`,
            round,
            renderedPrompt: "prompt",
          }),
          invocationStartRound: start,
        },
      });
      const snapshot = (entry.loop_lineage as Record<string, unknown>)
        .round_transaction as Record<string, unknown>;
      return parseRoundTransactionSnapshot(snapshot.snapshot);
    };
    assert.ok(build(2, 2), "same_invocation with start 2 is legal");
    assert.equal(build(2, 3), null, "start > round is not history");
    assert.equal(build(2, 0), null, "start < 1 is not history");
    const freshEntry = committedFeedbackRound(2, {
      loopId: "bad-start",
      promptArtifact: {
        ...promptArtifact({
          roundId: "loop:bad-start:round:2",
          round: 2,
          renderedPrompt: "prompt",
          contextMode: "fresh_invocation",
          contextReason: "agent_requested",
        }),
        invocationStartRound: 1,
      },
    });
    const freshSnapshot = (freshEntry.loop_lineage as Record<string, unknown>)
      .round_transaction as Record<string, unknown>;
    assert.equal(parseRoundTransactionSnapshot(freshSnapshot.snapshot), null,
      "a fresh invocation must start at its own round");
  });
});
