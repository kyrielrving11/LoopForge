/** v4.1.4 WP5 — Dreaming core.
 *
 *  A dream is an Agent rewrite of its own Loop Memory inside the HELD round.
 *  These library-level tests pin the source-specific operation ceiling, the
 *  deterministic fold positions (directive → dreams → evaluation), the
 *  transaction/view persistence rules, and the ONE evaluation baseline every
 *  receipt/metrics/compile consumer must share. The `loopforge_dream` tool
 *  itself arrives in WP6b.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  LOOP_MEMORY_LIMITS,
  deriveLoopMemory,
  evaluationMemoryBase,
  formatLoopMemoryPrompt,
  isLoopMemoryPatchStructure,
  loopMemoryView,
  validateLoopMemoryPatch,
} from "../loop-memory.js";
import {
  ROUND_TRANSACTION_SCHEMA_VERSION,
  RoundTransactionCoordinator,
  parseRoundTransactionSnapshot,
  prepareRejectedAttempt,
  prepareRoundTransaction,
  rebindHeldPrompt,
} from "../round-transaction.js";
import type { RoundTransactionSnapshot } from "../round-transaction.js";
import {
  decodeCommittedRound,
  legacyTransactionRounds,
} from "../committed-round.js";
import { buildCommittedHistory } from "../history.js";
import { deriveCommittedSubmissionView } from "../submission-receipt.js";
import { buildAudit } from "../audit.js";
import { buildExplain } from "../explain.js";
import { derivePolicyMetrics } from "../policy-metrics.js";
import { validateSubmission } from "../mcp/submission-boundary.js";
import { compileLoop } from "../loop-compiler.js";
import { makeLoopCompileRequest } from "../protocol.js";
import type { LoopMemoryPatch, SelfEvaluation } from "../protocol.js";
import {
  committedBacktrackRound,
  committedFeedbackRound,
  evaluationFor,
  MemoryLoopStore,
  promptArtifact,
} from "./_helpers.js";

const LOOP = "dream-loop";
const LEASE = { ownerId: "dream-test", leaseEpoch: 0 };

// The operator surface is immutable across a loop's history; fixtures built
// by `committedFeedbackRound` carry this exact acceptance.
const ACCEPTANCE = {
  task: "Test task",
  success_criteria: [],
  hard_constraints: [],
};

const COMPILED = {
  task: "Test task",
  goalId: "",
  constraintsActive: [],
  constraintsRetired: [],
};

/** A prompted held-round snapshot for the coordinator/commit tests. */
function heldRound(
  round: number,
  dreams: LoopMemoryPatch[] = [],
): RoundTransactionSnapshot {
  const roundId = `loop:${LOOP}:round:${round}`;
  const prepared = prepareRoundTransaction(
    LOOP,
    round,
    [],
    promptArtifact({ roundId, round, attempt: 1, renderedPrompt: "held prompt" }),
    { operatorAcceptance: ACCEPTANCE, compiled: COMPILED },
  );
  return { ...prepared, dreams };
}

function fortyOperations(): LoopMemoryPatch {
  return {
    remove: Array.from({ length: 20 }, (_, index) => `base-${index}`),
    upsert: Array.from(
      { length: 20 },
      (_, index) => ({ id: `dream-${index}`, text: "d" }),
    ),
  };
}

function commit(
  store: MemoryLoopStore,
  snapshot: RoundTransactionSnapshot,
  selfEval: SelfEvaluation,
) {
  return new RoundTransactionCoordinator(store).process({
    snapshot,
    maxRounds: 4,
    selfEval,
    actualEvidence: [],
    lease: LEASE,
  });
}

describe("Dreaming — source-specific operation ceilings", () => {
  it("a dream patch is judged by the dream ceiling, not the evaluation ceiling", () => {
    const patch = { upsert: Array.from({ length: 40 }, (_, index) => ({
      id: `d-${index}`,
      text: "x",
    })) };
    assert.equal(
      isLoopMemoryPatchStructure(
        patch, LOOP_MEMORY_LIMITS.dreamPatchMaxOperations),
      true,
      "40 operations fit the dream ceiling",
    );
    assert.equal(
      isLoopMemoryPatchStructure(patch),
      false,
      "the same patch is over the evaluation/directive ceiling",
    );
    assert.equal(LOOP_MEMORY_LIMITS.dreamPatchMaxOperations, 64);
  });

  it("a 40-operation dream commits with a 20+20 swap and folds in a later round", () => {
    const store = new MemoryLoopStore();
    // Each evaluation patch is capped at 16 operations, so the 20-entry base
    // is built over two rounds. The dream itself then performs 40 operations.
    for (const round of [1, 2]) {
      store.appendEntry(committedFeedbackRound(round, {
        loopId: LOOP,
        memoryPatch: {
          upsert: Array.from({ length: 10 }, (_, index) => ({
            id: `base-${(round - 1) * 10 + index}`,
            text: "b",
          })),
        },
      }));
    }
    const committed = commit(
      store,
      heldRound(3, [fortyOperations()]),
      evaluationFor({ memoryPatch: {} }),
    );
    assert.equal(committed.result.action, "continue");
    assert.equal(committed.snapshot.dreams.length, 1);

    const history = buildCommittedHistory([...store.listEntries(LOOP)]);
    const view = deriveLoopMemory(history, 4);
    assert.equal(view.entries.length, 20);
    assert.ok(view.entries.every((entry) => entry.id.startsWith("dream-")));
    assert.ok(view.entries.every((entry) => entry.round === 3),
      "dream entries carry the round that changed them");
  });
});

describe("Dreaming — deterministic fold positions", () => {
  it("fold order is directive, then dreams, then evaluation", () => {
    const directive = committedBacktrackRound(3, LOOP, 1, {
      memoryPatch: { upsert: [{ id: "m", text: "directive" }] },
    });
    const transaction = (directive.loop_lineage as Record<string, unknown>)
      .round_transaction as Record<string, unknown>;
    const branchId = ((transaction.snapshot as Record<string, unknown>)
      .recovery as Record<string, unknown>).transaction_id as string;
    const history = buildCommittedHistory([
      committedFeedbackRound(1, { loopId: LOOP }),
      directive,
      committedFeedbackRound(2, {
        loopId: LOOP,
        branchId,
        dreams: [{ upsert: [{ id: "m", text: "dream" }] }],
        memoryPatch: { upsert: [{ id: "m", text: "evaluation" }] },
      }),
    ]);
    assert.deepEqual(deriveLoopMemory(history, 3).entries, [
      { id: "m", text: "evaluation", round: 2 },
    ]);
  });

  it("a committed dream enters the NEXT round's memory with its source round", () => {
    const history = buildCommittedHistory([
      committedFeedbackRound(1, {
        loopId: LOOP,
        dreams: [{ upsert: [{ id: "plan", text: "from the dream" }] }],
      }),
    ]);
    assert.deepEqual(deriveLoopMemory(history, 1).entries, [],
      "a held round's dreams are not part of its own committed baseline");
    assert.deepEqual(deriveLoopMemory(history, 2).entries, [
      { id: "plan", text: "from the dream", round: 1 },
    ]);
    const view = decodeCommittedRound(
      committedFeedbackRound(1, {
        loopId: LOOP,
        dreams: [{ upsert: [{ id: "plan", text: "from the dream" }] }],
      }),
    );
    assert.equal(view?.dreams.length, 1,
      "viewFromSnapshot carries the committed dreams");
  });

  it("evaluationMemoryBase applies the held dreams in order on top of the fold", () => {
    const history = buildCommittedHistory([
      committedFeedbackRound(1, {
        loopId: LOOP,
        memoryPatch: { upsert: [{ id: "a", text: "A1" }] },
      }),
    ]);
    const base = evaluationMemoryBase(history, 2, [
      { upsert: [{ id: "b", text: "B" }] },
      { upsert: [{ id: "a", text: "A2" }] },
      { remove: ["b"] },
    ]);
    assert.deepEqual(base.entries, [
      { id: "a", text: "A2", round: 2 },
    ]);
  });

  it("a dream that does not compose fails closed", () => {
    const history = buildCommittedHistory([
      committedFeedbackRound(1, { loopId: LOOP }),
    ]);
    assert.throws(
      () => evaluationMemoryBase(history, 2, [{ remove: ["ghost"] }]),
      /loop_memory_invalid/,
    );
  });

  it("renders the source round as (rN) in the prompt body", () => {
    const history = buildCommittedHistory([
      committedFeedbackRound(1, {
        loopId: LOOP,
        dreams: [{ upsert: [{ id: "plan", text: "keep the parser small" }] }],
      }),
    ]);
    const body = formatLoopMemoryPrompt(deriveLoopMemory(history, 2));
    assert.match(body, /- \[plan\] \(r1\) keep the parser small/);
  });
});

describe("Dreaming — transaction persistence", () => {
  it("prepare starts with no dreams; retry and recompile preserve them", () => {
    const dreams: LoopMemoryPatch[] = [
      { upsert: [{ id: "one", text: "first" }] },
      { remove: ["one"] },
    ];
    const prepared = heldRound(2, dreams);
    assert.deepEqual(
      prepareRoundTransaction(LOOP, 3, [], undefined, {
        operatorAcceptance: ACCEPTANCE,
        compiled: COMPILED,
      }).dreams,
      [],
      "a new round starts with an empty dream list",
    );

    const rejected: RoundTransactionSnapshot = { ...prepared, phase: "rejected" };
    const retryArtifact = promptArtifact({
      roundId: rejected.roundId,
      round: rejected.round,
      attempt: rejected.attempt + 1,
      renderedPrompt: "retry prompt",
    });
    assert.deepEqual(
      prepareRejectedAttempt(rejected, retryArtifact).dreams,
      dreams,
      "a retry keeps the round's dreams",
    );

    const rebound = rebindHeldPrompt(
      prepared,
      promptArtifact({
        roundId: prepared.roundId,
        round: prepared.round,
        attempt: prepared.attempt,
        renderedPrompt: "recompiled prompt",
      }),
    );
    assert.deepEqual(rebound.dreams, dreams,
      "a held-prompt recompile keeps the round's dreams");
  });

  it("held revisions are deterministic and exact reproduction keeps the current identity", () => {
    const first = heldRound(2);
    const a = first.promptArtifact!;
    const b = { ...a, renderedPrompt: "changed", promptHash: "changed-hash" };
    const revise = () => rebindHeldPrompt(rebindHeldPrompt(first, b), a);
    const back = revise();
    assert.notEqual(back.transactionId, first.transactionId);
    assert.equal(back.transactionId, revise().transactionId);
    assert.equal(rebindHeldPrompt(back, a).transactionId, back.transactionId);
    const again = rebindHeldPrompt(rebindHeldPrompt(back, b), a);
    assert.notEqual(again.transactionId, back.transactionId);
    assert.notEqual(again.transactionId, first.transactionId);
  });

  it("the committed snapshot carries the dreams and the committed view exposes them", () => {
    const store = new MemoryLoopStore();
    const dreams: LoopMemoryPatch[] = [
      { upsert: [{ id: "x", text: "remember x" }] },
    ];
    const committed = commit(
      store,
      heldRound(1, dreams),
      evaluationFor({ memoryPatch: {} }),
    );
    assert.deepEqual(committed.snapshot.dreams, dreams);
    const history = buildCommittedHistory([...store.listEntries(LOOP)]);
    const view = history.rounds[0]!;
    assert.deepEqual(view.dreams, dreams);
    assert.deepEqual(deriveLoopMemory(history, 2).entries, [
      { id: "x", text: "remember x", round: 1 },
    ]);
  });

  it("commitRecovery discards the held round's dreams", () => {
    const store = new MemoryLoopStore();
    const recovery = committedBacktrackRound(2, LOOP, 1).loop_lineage!
      .round_transaction as Record<string, unknown>;
    const directive = (recovery.snapshot as Record<string, unknown>)
      .recovery as import("../protocol.js").RecoveryDirective;
    const held = heldRound(2, [{ upsert: [{ id: "x", text: "gone" }] }]);
    const outcome = new RoundTransactionCoordinator(store).commitRecovery({
      snapshot: held,
      loopId: LOOP,
      recovery: { ...directive, transaction_id: "tx-dream-rollback" },
      actualEvidence: [],
      lease: LEASE,
    });
    assert.equal(outcome.result.action, "recovery");
    assert.deepEqual(outcome.snapshot.dreams, []);
    const entry = store.listEntries(LOOP)
      .find((item) => item.task_type === "rollback_directive");
    assert.ok(entry);
    const snapshot = (entry!.loop_lineage as Record<string, unknown>)
      .round_transaction as Record<string, unknown>;
    assert.deepEqual((snapshot.snapshot as Record<string, unknown>).dreams, []);
    assert.ok(parseRoundTransactionSnapshot(snapshot.snapshot));
  });
});

describe("Dreaming — decoder and legacy mirror (P12)", () => {
  function committedEntry() {
    return committedFeedbackRound(1, {
      loopId: LOOP,
      dreams: [{ upsert: [{ id: "x", text: "d" }] }],
    });
  }

  function snapshotOf(entry: Record<string, unknown>): Record<string, unknown> {
    return ((entry.loop_lineage as Record<string, unknown>)
      .round_transaction as Record<string, unknown>)
      .snapshot as Record<string, unknown>;
  }

  it("requires the dreams array, caps the count, and admits dream-sized patches", () => {
    const snapshot = snapshotOf(committedEntry());
    assert.ok(parseRoundTransactionSnapshot(snapshot));
    const withoutDreams = { ...snapshot };
    delete withoutDreams.dreams;
    assert.equal(parseRoundTransactionSnapshot(withoutDreams), null,
      "a schema-14 snapshot without dreams is not history");
    assert.equal(parseRoundTransactionSnapshot({
      ...snapshot,
      dreams: Array.from(
        { length: LOOP_MEMORY_LIMITS.maxDreamsPerRound + 1 },
        () => ({ upsert: [] }),
      ),
    }), null, "more dreams than a round may hold");
    assert.ok(parseRoundTransactionSnapshot({
      ...snapshot,
      dreams: [{ upsert: Array.from({ length: 40 }, (_, index) => ({
        id: `d-${index}`,
        text: "x",
      })) }],
    }), "a 40-operation dream still parses");
    assert.equal(parseRoundTransactionSnapshot({
      ...snapshot,
      dreams: [{ upsert: Array.from(
        { length: LOOP_MEMORY_LIMITS.dreamPatchMaxOperations + 1 },
        (_, index) => ({ id: `d-${index}`, text: "x" }),
      ) }],
    }), null, "a dream over 64 operations is not history");
  });

  it("rejects a rollback directive that carries dreams, and reports the loss", () => {
    const entry = committedBacktrackRound(2, LOOP, 1);
    const snapshot = snapshotOf(entry as unknown as Record<string, unknown>);
    const withDreams = {
      ...snapshot,
      dreams: [{ upsert: [{ id: "x", text: "leak" }] }],
    };
    assert.equal(parseRoundTransactionSnapshot(withDreams), null);
    const mutated = { ...entry } as Record<string, unknown>;
    const lineage = { ...(mutated.loop_lineage as Record<string, unknown>) };
    const transaction = { ...(lineage.round_transaction as Record<string, unknown>) };
    transaction.snapshot = withDreams;
    lineage.round_transaction = transaction;
    mutated.loop_lineage = lineage;
    assert.deepEqual(
      legacyTransactionRounds([mutated]).map((item) => [item.round, item.envelope]),
      [[2, "dreams"]],
    );
  });

  it("reports a missing dreams array instead of letting the round vanish", () => {
    const entry = committedEntry();
    const snapshot = snapshotOf(entry);
    delete snapshot.dreams;
    assert.deepEqual(
      legacyTransactionRounds([entry]).map((item) => [item.round, item.envelope]),
      [[1, "dreams"]],
    );
  });
});

describe("Dreaming — the one evaluation baseline (P2, six call sites)", () => {
  function committedWithCancellingDream() {
    return committedFeedbackRound(1, {
      loopId: LOOP,
      dreams: [{ upsert: [{ id: "x", text: "added by the dream" }] }],
      memoryPatch: { remove: ["x"] },
    });
  }

  it("a dream adds x and the same round's evaluation removes x: every read surface agrees", () => {
    const history = buildCommittedHistory([committedWithCancellingDream()]);
    const view = history.rounds[0]!;
    assert.deepEqual(view.dreams.length, 1);

    const receipt = deriveCommittedSubmissionView(
      view, history.rounds, history.directives);
    assert.deepEqual(receipt.effects.memory, {
      upserted: [],
      removed: ["x"],
      entries_after: 0,
      chars_after: 0,
    });

    assert.doesNotThrow(() => buildExplain(LOOP, history));
    assert.doesNotThrow(() => buildAudit(LOOP, history));
    const metrics = derivePolicyMetrics(LOOP, history);
    assert.equal(metrics.loopMemory?.projectionIncomplete, false);
    assert.equal(metrics.loopMemory?.removedEntries, 1);
    // The composite fold is empty: the dream added x, the evaluation removed
    // it, and the next round sees neither.
    assert.deepEqual(deriveLoopMemory(history, 2).entries, []);
  });

  it("the submission boundary validates against the held dreams", () => {
    const store = new MemoryLoopStore();
    const session = {
      loopId: LOOP,
      currentRound: 2,
      roundSnapshot: {
        dreams: [{ upsert: [{ id: "x", text: "added by the dream" }] }],
      },
    };
    const withoutDreams = validateSubmission(store, {
      ...session,
      roundSnapshot: {},
    }, evaluationFor({ memoryPatch: { remove: ["x"] } }));
    assert.equal(withoutDreams.ok, false,
      "without the dream the removal names no entry");
    const memoryErrors = withoutDreams.ok
      ? []
      : withoutDreams.submissionError.details.memory_errors as
        Array<{ code: string }> | undefined;
    assert.ok(memoryErrors?.some((issue) => issue.code === "unknown_id"));

    const withDreams = validateSubmission(
      store, session, evaluationFor({ memoryPatch: { remove: ["x"] } }));
    assert.equal(withDreams.ok, true,
      "the held dreams are part of the base the boundary judges");
  });

  it("the live commit path validates against the dream baseline and stores it", () => {
    const store = new MemoryLoopStore();
    const committed = commit(
      store,
      heldRound(1, [{
        upsert: [{ id: "x", text: "added by the dream" }],
      }]),
      evaluationFor({ memoryPatch: { remove: ["x"] } }),
    );
    assert.equal(committed.result.action, "continue",
      "removing an id the dream added composes");
    const history = buildCommittedHistory([...store.listEntries(LOOP)]);
    const view = history.rounds[0]!;
    const receipt = deriveCommittedSubmissionView(
      view, history.rounds, history.directives);
    assert.deepEqual(receipt.effects.memory, {
      upserted: [],
      removed: ["x"],
      entries_after: 0,
      chars_after: 0,
    });
    assert.equal(derivePolicyMetrics(LOOP, history).loopMemory?.projectionIncomplete,
      false);
  });

  it("the compiler renders held dreams and validates them with the dream ceiling", () => {
    const context = {
      results: [committedFeedbackRound(1, { loopId: "compile-dream" })],
    };
    const response = compileLoop(makeLoopCompileRequest({
      loop_id: "compile-dream",
      round: 2,
      task: "Do work",
      held_dreams: [{ upsert: [{ id: "note", text: "dream body" }] }],
    }), context);
    assert.ok(response.prompt.includes("- [note] (r2) dream body"));

    assert.throws(
      () => compileLoop(makeLoopCompileRequest({
        loop_id: "compile-dream",
        round: 2,
        task: "Do work",
        held_dreams: [{ upsert: [{ id: "Upper", text: "bad id" }] }],
      }), context),
      /held_dreams\[0\]/,
      "a malformed dream fails the compile closed",
    );
    assert.throws(
      () => compileLoop(makeLoopCompileRequest({
        loop_id: "compile-dream",
        round: 2,
        task: "Do work",
        held_dreams: Array.from(
          { length: LOOP_MEMORY_LIMITS.maxDreamsPerRound + 1 },
          () => ({}),
        ),
      }), context),
      /held_dreams may contain at most/,
    );
  });

  it("the compiler fails closed on a dream that does not compose", () => {
    const context = {
      results: [committedFeedbackRound(1, { loopId: "compile-dream" })],
    };
    assert.throws(
      () => compileLoop(makeLoopCompileRequest({
        loop_id: "compile-dream",
        round: 2,
        task: "Do work",
        held_dreams: [{ remove: ["ghost"] }],
      }), context),
      /loop_memory_invalid/,
    );
  });

  it("an over-ceiling evaluation patch is still rejected after a dream", () => {
    const history = buildCommittedHistory([
      committedFeedbackRound(1, {
        loopId: LOOP,
        dreams: [{ upsert: [{ id: "x", text: "d" }] }],
      }),
    ]);
    const base = evaluationMemoryBase(history, 2, []);
    const issues = validateLoopMemoryPatch({
      upsert: Array.from(
        { length: LOOP_MEMORY_LIMITS.patchMaxOperations + 1 },
        (_, index) => ({ id: `e-${index}`, text: "x" }),
      ),
    }, base, { allowRemove: true }).issues;
    assert.ok(issues.some((issue) => issue.code === "patch_too_large"));
  });
});

describe("Dreaming — schema and round identity", () => {
  it("keeps round/attempt untouched and carries dreams on the same schema", () => {
    const store = new MemoryLoopStore();
    store.appendEntry(committedFeedbackRound(1, { loopId: LOOP }));
    const snapshot = heldRound(2, [{ upsert: [{ id: "x", text: "d" }] }]);
    const committed = commit(store, snapshot, evaluationFor({ memoryPatch: {} }));
    assert.equal(committed.snapshot.schemaVersion,
      ROUND_TRANSACTION_SCHEMA_VERSION);
    assert.equal(committed.snapshot.round, 2);
    assert.equal(committed.snapshot.attempt, 1);
    assert.equal(committed.snapshot.transactionId, snapshot.transactionId,
      "dreams do not change the transaction identity");
    assert.deepEqual(committed.snapshot.dreams, snapshot.dreams);
  });

  it("a hand-built view keeps dreams and the hash covers their source round", () => {
    const base = loopMemoryView([{ id: "a", text: "A", round: 1 }]);
    const other = loopMemoryView([{ id: "a", text: "A", round: 2 }]);
    assert.notEqual(base.hash, other.hash);
  });
});
