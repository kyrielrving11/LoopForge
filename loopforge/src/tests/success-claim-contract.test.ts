/** v4.1.4 (D8) — success+remaining is a payload contract, not a gate. */

import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";

import { SessionManager } from "../mcp/session.js";
import { MemoryLoopStore, evaluationFor } from "./_helpers.js";
import { getPolicy, resetPolicy } from "../policy.js";
import { getPolicyMetrics, resetPolicyMetrics } from "../policy-metrics.js";
import { EvaluationContractError } from "../errors.js";
import {
  RoundTransactionCoordinator,
  prepareRoundTransaction,
} from "../round-transaction.js";
import { successClaimConflict } from "../self-eval.js";
import { deriveCriterionId } from "../token-utils.js";

afterEach(() => resetPolicy());

const CRITERION = "Task goal achieved with verifiable evidence";

describe("v4.1.4 — successClaimConflict runs on normalized claims", () => {
  it("is silent unless the outcome is a success claim", () => {
    assert.deepEqual(
      successClaimConflict(evaluationFor({
        outcome: "partial",
        remaining: [CRITERION],
      })),
      [],
    );
  });

  it("reports the remaining cr- ids of a success declaration", () => {
    assert.deepEqual(
      successClaimConflict(evaluationFor({
        outcome: "success",
        shouldContinue: false,
        remaining: [CRITERION],
      })),
      [deriveCriterionId(CRITERION)],
    );
  });
});

describe("v4.1.4 — the submission boundary refuses success+remaining", () => {
  it("returns evaluation_invalid with zero side effects and the same handle", async () => {
    resetPolicy();
    resetPolicyMetrics();
    const store = new MemoryLoopStore();
    const mgr = new SessionManager(store);
    try {
      const started = await mgr.create({
        task: "Success conflict",
        loopId: "success-conflict",
        criteria: [CRITERION],
      });
      const handle = mgr.getSubmissionHandle(started.sessionId)!;
      const entriesBefore = store.listEntries().length;
      const result = await mgr.advance(
        handle,
        "",
        evaluationFor({
          outcome: "success",
          shouldContinue: false,
          remaining: [CRITERION],
        }),
      );

      assert.equal(result.submissionError?.code, "evaluation_invalid");
      assert.ok(
        (result.submissionError?.details?.diagnostics as Array<{ code: string }>)
          .some((diagnostic) => diagnostic.code === "success_with_remaining_claim"),
        "the dedicated diagnostic names the contract defect",
      );
      assert.equal(store.listEntries().length, entriesBefore,
        "no Vault entry");
      assert.equal(mgr.get(started.sessionId)?.currentRound, 1,
        "no round advance");
      assert.deepEqual(mgr.getSubmissionHandle(started.sessionId), handle,
        "the same handle can retry");
      assert.equal(getPolicyMetrics("success-conflict").committedRounds ?? 0, 0);

      // The same handle is still usable for a contract-valid submission.
      const accepted = await mgr.advance(handle, "", evaluationFor({
        outcome: "success",
        shouldContinue: false,
      }));
      assert.equal(accepted.stopReason, "completed");
    } finally {
      mgr.close();
    }
  });

  it("drops an unknown remaining claim instead of rejecting the round", async () => {
    resetPolicy();
    const store = new MemoryLoopStore();
    const mgr = new SessionManager(store);
    try {
      const started = await mgr.create({
        task: "Unknown claim",
        loopId: "unknown-claim",
        criteria: [CRITERION],
      });
      const result = await mgr.advance(
        mgr.getSubmissionHandle(started.sessionId)!,
        "",
        evaluationFor({
          outcome: "success",
          shouldContinue: false,
          claims: [{ id: "cr-deadbeef", outcome: "remaining" }],
        }),
      );
      assert.equal(result.submissionError, undefined,
        "a claim for a criterion the prompt never rendered is advisory and dropped");
      assert.equal(result.stopReason, "completed");
    } finally {
      mgr.close();
    }
  });
});

describe("v4.1.4 — the library commit path refuses it too", () => {
  it("throws EvaluationContractError before any commit", () => {
    resetPolicy();
    const store = new MemoryLoopStore();
    const coordinator = new RoundTransactionCoordinator(store);
    const snapshot = prepareRoundTransaction("library-conflict", 1, []);
    assert.throws(
      () => coordinator.process({
        snapshot: {
          ...snapshot,
          compiled: {
            task: "t",
            goalId: "",
            constraintsActive: [],
            constraintsRetired: [],
          },
          operatorAcceptance: {
            task: "t",
            success_criteria: [CRITERION],
            hard_constraints: [],
          },
        },
        task: "t",
        maxRounds: 3,
        selfEval: evaluationFor({
          outcome: "success",
          shouldContinue: false,
          remaining: [CRITERION],
        }),
        consecutiveRejections: 0,
        actualEvidence: [],
        lease: { ownerId: "contract-test", leaseEpoch: 0 },
      }),
      (error: unknown) =>
        error instanceof EvaluationContractError &&
        error.issues.some((issue) => issue.code === "success_with_remaining_claim"),
    );
    assert.equal(store.listEntries().length, 0, "nothing was committed");
  });
});
