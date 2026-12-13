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

  it("keeps a rejected before-image and leaves the third attempt to escalation", () => {
    for (const [rejectedAttempt, hasInstruction, invocationLost, invocationRecovery] of [
      [1, false, false, true], [1, true, false, false],
      [1, true, true, true], [2, false, true, false],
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
    assert.match(invocationRecoveryIssue("same_round_retry", 3,
      { attempt: 3, rejectedAttempt: 2 })!, /clean-context/);
  });
});
