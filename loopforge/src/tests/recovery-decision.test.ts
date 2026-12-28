import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { decideResume, invocationRecoveryIssue, needsRestore } from "../mcp/recovery-decision.js";

describe("pure resume decisions", () => {
  const base = Object.freeze({
    decidedAttempt: false, restoreRequired: false, committed: false,
    operatorRequest: false, invocationLost: false, hasInstruction: false,
  });

  it("only a committed directive missing its matching redo needs a restore", () => {
    const target = { transaction_id: "tx", target: { redo_round: 4 } };
    const verified = {
      round: 4, restore: { directiveTransactionId: "tx", redoRound: 4, verifiedAt: 1 },
    };
    assert.equal(needsRestore(undefined, undefined), false);
    assert.equal(needsRestore(undefined, verified), false);
    assert.equal(needsRestore(target, undefined), true);
    assert.equal(needsRestore(target, { round: 4 }), true);
    assert.equal(needsRestore(target, verified), false);
    assert.equal(needsRestore({ ...target, target: { redo_round: 3 } }, verified), true);
    assert.equal(needsRestore({ ...target, transaction_id: "old" }, verified), true);
  });

  it("prioritizes decided attempts, pending restores and commits over prompt work", () => {
    const lost = { ...base, heldContext: "same_invocation" as const, invocationLost: true };
    const question = { ...lost, operatorRequest: true };
    const commit = { ...question, committed: true };
    const restore = { ...commit, restoreRequired: true };
    assert.equal(decideResume({ ...restore, decidedAttempt: true }).kind, "stalled");
    assert.equal(decideResume(restore).kind, "restore");
    assert.equal(decideResume(commit).kind, "reconcile");
    assert.equal(decideResume(question).kind, "operator");
    assert.equal(decideResume(lost).kind, "recover_invocation");
    assert.equal(decideResume({ ...lost, heldContext: "fresh_invocation" }).kind, "redeliver");
    assert.equal(decideResume(base).kind, "prepare");
  });

  it("only redelivers a complete, unchanged opening after loss", () => {
    const fresh = { ...base, heldContext: "fresh_invocation" as const };
    for (const heldEvent of ["input", "dream", "assistance", "tool_observation"] as const) {
      assert.equal(decideResume({ ...fresh, heldEvent }).kind, "redeliver");
      assert.equal(decideResume({ ...fresh, heldEvent, invocationLost: true }).kind, "recover_invocation");
    }
    const lost = { ...fresh, heldEvent: "lost" as const, invocationLost: true };
    assert.equal(decideResume(lost).kind, "redeliver");
    assert.equal(decideResume({ ...lost, hasInstruction: true }).kind, "recover_invocation");
  });

  it("requires an explicit loss signal for any cold retry", () => {
    for (const [rejectedAttempt, hasInstruction, invocationLost, invocationRecovery] of [
      [1, false, false, false], [1, true, false, false],
      [1, true, true, true], [2, false, true, true],
    ] as const) {
      assert.deepEqual(decideResume({ ...base, rejectedAttempt, hasInstruction, invocationLost }),
        { kind: "retry", invocationRecovery });
    }
  });

  it("rejects missing or mismatched retry identity without touching a session", () => {
    const retry = { attempt: 2, rejectedAttempt: 1 };
    assert.equal(invocationRecoveryIssue("same_invocation", 1), null);
    assert.equal(invocationRecoveryIssue("same_round_retry", 2, retry), null);
    assert.match(invocationRecoveryIssue("same_round_retry", 2)!, /no retry context/);
    assert.match(invocationRecoveryIssue("same_round_retry", 2,
      { ...retry, rejectedAttempt: 2 })!, /does not match/);
    assert.equal(invocationRecoveryIssue("same_round_retry", 3,
      { attempt: 3, rejectedAttempt: 2 }), null);
  });
});
