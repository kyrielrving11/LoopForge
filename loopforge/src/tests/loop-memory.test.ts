/** v4.1.1 — Loop Memory: validation, deterministic fold, formatting.
 *
 *  The memory projection is the Agent's ONE cognitive source. These tests pin
 *  the limits, the atomic/zero-side-effect rules of the submission
 *  boundary, the branch-fenced fold semantics, and the render/receipt
 *  projections.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  LOOP_MEMORY_LIMITS,
  classifyLoopMemoryPatch,
  deriveLoopMemory,
  emptyLoopMemoryView,
  formatLoopMemoryPrompt,
  formatLoopMemorySummary,
  isLoopMemoryPatchStructure,
  loopMemoryEffect,
  loopMemoryView,
  recoveryLoopMemoryBase,
  replayLoopMemory,
  recoveryMemoryEffect,
  survivingMemoryDirectives,
  validateLoopMemoryPatch,
} from "../loop-memory.js";
import { buildCommittedHistory } from "../history.js";
import { deriveCommittedSubmissionView } from "../submission-receipt.js";
import { decodeCommittedRecord, type CommittedRoundView } from "../committed-round.js";
import {
  committedBacktrackRound,
  committedFeedbackRound,
} from "./_helpers.js";

const LOOP = "memory-loop";

function historyOf(entries: ReadonlyArray<unknown>) {
  return buildCommittedHistory(entries as never[]);
}

function roundViews(entries: ReadonlyArray<unknown>): CommittedRoundView[] {
  return entries
    .map((entry) => decodeCommittedRecord(entry))
    .filter((view): view is CommittedRoundView => view !== null);
}

/** A directive entry whose checkpoint belongs to `targetRound`, so the fence
 *  is `round >= targetRound` (a mid-round savepoint). */
function midCheckpointDirective(
  round: number,
  targetRound: number,
  memoryPatch?: { upsert?: Array<{ id: string; text: string }>; remove?: string[] },
) {
  const entry = committedBacktrackRound(round, LOOP, targetRound, {
    ...(memoryPatch ? { memoryPatch } : {}),
  });
  const snapshot = (entry.loop_lineage as Record<string, unknown>)
    .round_transaction as Record<string, unknown>;
  const value = snapshot.snapshot as Record<string, unknown>;
  const recovery = value.recovery as Record<string, unknown>;
  const target = recovery.target as Record<string, unknown>;
  target.redo_round = targetRound;
  target.round = targetRound;
  return entry;
}

describe("Loop Memory — patch validation", () => {
  const base = loopMemoryView([{ id: "plan", text: "the plan", round: 1 }]);

  it("accepts upsert and remove and trims entry text", () => {
    const result = validateLoopMemoryPatch({
      upsert: [{ id: "plan", text: "  the new plan  " }],
      remove: [],
    }, base, { allowRemove: true });
    assert.deepEqual(result.issues, []);
    assert.deepEqual(result.patch, {
      upsert: [{ id: "plan", text: "the new plan" }],
      remove: [],
    });
  });

  it("rejects malformed ids and empty or over-long text without truncating", () => {
    for (const id of ["Upper", "-lead", "with space", "x".repeat(65), ""]) {
      const result = validateLoopMemoryPatch(
        { upsert: [{ id, text: "value" }] }, base, { allowRemove: true });
      assert.ok(result.issues.some((issue) => issue.code === "invalid_id"),
        `id ${JSON.stringify(id)} must be rejected`);
      assert.equal(result.patch, undefined);
    }
    const empty = validateLoopMemoryPatch(
      { upsert: [{ id: "plan", text: "   " }] }, base, { allowRemove: true });
    assert.ok(empty.issues.some((issue) => issue.code === "empty_text"));
    const long = validateLoopMemoryPatch({
      upsert: [{ id: "plan", text: "x".repeat(LOOP_MEMORY_LIMITS.entryMaxChars + 1) }],
    }, base, { allowRemove: true });
    assert.ok(long.issues.some((issue) => issue.code === "too_long"));
    assert.equal(long.patch, undefined, "never truncated");
  });

  it("rejects duplicate and conflicting patches, and accepts a zero-operation no-op", () => {
    const duplicate = validateLoopMemoryPatch({
      upsert: [
        { id: "plan", text: "a" },
        { id: "plan", text: "b" },
      ],
    }, base, { allowRemove: true });
    assert.ok(duplicate.issues.some((issue) => issue.code === "duplicate_id"));

    const removeTwice = validateLoopMemoryPatch(
      { remove: ["plan", "plan"] }, base, { allowRemove: true });
    assert.ok(removeTwice.issues.some((issue) => issue.code === "duplicate_id"));

    const conflict = validateLoopMemoryPatch({
      upsert: [{ id: "plan", text: "a" }],
      remove: ["plan"],
    }, base, { allowRemove: true });
    assert.ok(conflict.issues.some((issue) => issue.code === "conflicting_operation"));

    for (const raw of [
      {}, { upsert: [] }, { remove: [] }, { upsert: [], remove: [] },
    ]) {
      const empty = validateLoopMemoryPatch(raw, base, { allowRemove: true });
      assert.deepEqual(empty.issues, [], "a zero-operation patch is a no-op");
      assert.deepEqual(empty.patch, { upsert: [], remove: [] });
    }
    const unknownField = validateLoopMemoryPatch(
      { upsert: [{ id: "plan", text: "a" }], kind: "plan" },
      base, { allowRemove: true });
    assert.ok(unknownField.issues.some((issue) => issue.code === "unknown_field"));
  });

  it("rejects removing an id that does not exist on this branch", () => {
    const result = validateLoopMemoryPatch(
      { remove: ["ghost"] }, base, { allowRemove: true });
    assert.ok(result.issues.some((issue) => issue.code === "unknown_id"));
  });

  it("recovery baselines are upsert-only", () => {
    const result = validateLoopMemoryPatch(
      { remove: ["plan"] }, base, { allowRemove: false });
    assert.ok(result.issues.some((issue) => issue.code === "remove_not_allowed"));
  });

  it("rejects over-limit patches; nothing is truncated", () => {
    const tooManyOps = validateLoopMemoryPatch({
      upsert: Array.from(
        { length: LOOP_MEMORY_LIMITS.patchMaxOperations + 1 },
        (_, index) => ({ id: `id-${index}`, text: "x" }),
      ),
    }, base, { allowRemove: true });
    assert.ok(tooManyOps.issues.some((issue) => issue.code === "patch_too_large"));

    const fullBase = loopMemoryView(Array.from(
      { length: LOOP_MEMORY_LIMITS.maxEntries - 15 },
      (_, index) => ({ id: `base-${index}`, text: "x", round: 1 }),
    ));
    const tooManyEntries = validateLoopMemoryPatch({
      upsert: Array.from(
        { length: 16 },
        (_, index) => ({ id: `id-${index}`, text: "x" }),
      ),
    }, fullBase, { allowRemove: true });
    assert.ok(tooManyEntries.issues.some((issue) => issue.code === "too_many_entries"));

    const tooLarge = validateLoopMemoryPatch({
      upsert: Array.from({ length: 13 }, (_, index) => ({
        id: `id-${index}`,
        text: "x".repeat(LOOP_MEMORY_LIMITS.entryMaxChars),
      })),
    }, emptyLoopMemoryView(), { allowRemove: true });
    assert.ok(tooLarge.issues.some((issue) => issue.code === "total_too_large"));
  });

  it("lets one patch free room and fill it at the entry and character ceilings", () => {
    const atEntryCeiling = loopMemoryView(Array.from(
      { length: LOOP_MEMORY_LIMITS.maxEntries },
      (_, index) => ({ id: `e-${index}`, text: "x", round: 1 }),
    ));
    assert.deepEqual(validateLoopMemoryPatch({
      remove: ["e-0"],
      upsert: [{ id: "fresh", text: "y" }],
    }, atEntryCeiling, { allowRemove: true }).issues, []);
    // Without the removal the same upsert still exceeds the ceiling.
    assert.ok(validateLoopMemoryPatch({
      upsert: [{ id: "fresh", text: "y" }],
    }, atEntryCeiling, { allowRemove: true }).issues
      .some((issue) => issue.code === "too_many_entries"));

    const atCharCeiling = loopMemoryView(Array.from(
      { length: LOOP_MEMORY_LIMITS.totalMaxChars / LOOP_MEMORY_LIMITS.entryMaxChars },
      (_, index) => ({
        id: `c-${index}`,
        text: "x".repeat(LOOP_MEMORY_LIMITS.entryMaxChars),
        round: 1,
      }),
    ));
    assert.deepEqual(validateLoopMemoryPatch({
      remove: ["c-0"],
      upsert: [{ id: "fresh", text: "y".repeat(LOOP_MEMORY_LIMITS.entryMaxChars) }],
    }, atCharCeiling, { allowRemove: true }).issues, []);
    assert.ok(validateLoopMemoryPatch({
      upsert: [{ id: "fresh", text: "y" }],
    }, atCharCeiling, { allowRemove: true }).issues
      .some((issue) => issue.code === "total_too_large"));
  });

  it("structural checks are base-independent, accept a no-op, and reject unknown shapes", () => {
    assert.equal(isLoopMemoryPatchStructure({ upsert: [{ id: "a", text: "b" }] }), true);
    assert.equal(isLoopMemoryPatchStructure({ upsert: [{ id: "A", text: "b" }] }), false);
    assert.equal(isLoopMemoryPatchStructure({}), true);
    assert.equal(isLoopMemoryPatchStructure({ upsert: [], remove: [] }), true);
    assert.equal(isLoopMemoryPatchStructure([]), false);
    assert.equal(isLoopMemoryPatchStructure({ remove: ["a"] }), true);
  });
});

describe("Loop Memory — deterministic committed fold", () => {
  it("folds entries in first-write order and overwrites in place", () => {
    const history = historyOf([
      committedFeedbackRound(1, {
        loopId: LOOP,
        memoryPatch: {
          upsert: [
            { id: "a", text: "A1" },
            { id: "b", text: "B1" },
          ],
        },
      }),
      committedFeedbackRound(2, {
        loopId: LOOP,
        memoryPatch: { upsert: [{ id: "a", text: "A2" }] },
      }),
    ]);
    assert.deepEqual(deriveLoopMemory(history, 3).entries, [
      { id: "a", text: "A2", round: 2 },
      { id: "b", text: "B1", round: 1 },
    ]);
    // The compile of round 2 sees only round 1; round 1 sees nothing.
    assert.deepEqual(deriveLoopMemory(history, 2).entries, [
      { id: "a", text: "A1", round: 1 },
      { id: "b", text: "B1", round: 1 },
    ]);
    assert.deepEqual(deriveLoopMemory(history, 1).entries, []);
  });

  it("folds a committed swap made at the entry ceiling without failing closed", () => {
    // Patch upsert elements are `{ id, text }` only; the view entry's `round`
    // is derived by the fold, never submitted.
    const full = Array.from(
      { length: LOOP_MEMORY_LIMITS.maxEntries },
      (_, index) => ({ id: `e-${index}`, text: "x" }),
    );
    const history = historyOf([
      committedFeedbackRound(1, {
        loopId: LOOP,
        memoryPatch: { upsert: full.slice(0, 16) },
      }),
      committedFeedbackRound(2, {
        loopId: LOOP,
        memoryPatch: { upsert: full.slice(16) },
      }),
      committedFeedbackRound(3, {
        loopId: LOOP,
        memoryPatch: { remove: ["e-0"], upsert: [{ id: "fresh", text: "y" }] },
      }),
    ]);
    const view = deriveLoopMemory(history, 4);
    assert.equal(view.entries.length, LOOP_MEMORY_LIMITS.maxEntries);
    assert.equal(view.entries.some((entry) => entry.id === "e-0"), false);
    assert.deepEqual(view.entries.at(-1), { id: "fresh", text: "y", round: 3 });
  });

  it("appends a re-added id at the end and removes ids", () => {
    const history = historyOf([
      committedFeedbackRound(1, {
        loopId: LOOP,
        memoryPatch: {
          upsert: [
            { id: "a", text: "A" },
            { id: "b", text: "B" },
          ],
        },
      }),
      committedFeedbackRound(2, {
        loopId: LOOP,
        memoryPatch: { remove: ["a"] },
      }),
      committedFeedbackRound(3, {
        loopId: LOOP,
        memoryPatch: { upsert: [{ id: "a", text: "A2" }] },
      }),
    ]);
    assert.deepEqual(deriveLoopMemory(history, 4).entries, [
      { id: "b", text: "B", round: 1 },
      { id: "a", text: "A2", round: 3 },
    ]);
  });

  it("fails closed when committed operations do not compose", () => {
    const history = historyOf([
      committedFeedbackRound(1, {
        loopId: LOOP,
        memoryPatch: { remove: ["ghost"] },
      }),
    ]);
    assert.throws(() => deriveLoopMemory(history, 2), /loop_memory_invalid/);
  });

  it("shows a directive patch at the redo round before that round commits", () => {
    const directive = committedBacktrackRound(2, LOOP, 1, {
      memoryPatch: { upsert: [{ id: "lesson", text: "the branch was wrong" }] },
    });
    const history = historyOf([
      committedFeedbackRound(1, { loopId: LOOP }),
      directive,
    ]);
    // Redo round 2: (redo_round, 0) is before (2, 1), so the patch is the
    // baseline the redo's own patch will apply to.
    assert.deepEqual(deriveLoopMemory(history, 2).entries, [
      { id: "lesson", text: "the branch was wrong", round: 2 },
    ]);
  });

  it("keeps the directive patch beside the redo's evaluation patch", () => {
    const directive = committedBacktrackRound(2, LOOP, 1, {
      memoryPatch: { upsert: [{ id: "lesson", text: "L" }] },
    });
    const tx = (directive.loop_lineage as Record<string, unknown>)
      .round_transaction as Record<string, unknown>;
    const branchId = ((tx.snapshot as Record<string, unknown>).recovery as
      Record<string, unknown>).transaction_id as string;
    const history = historyOf([
      committedFeedbackRound(1, { loopId: LOOP }),
      directive,
      committedFeedbackRound(2, {
        loopId: LOOP,
        branchId,
        memoryPatch: {
          upsert: [
            { id: "plan", text: "P2" },
            { id: "lesson", text: "L2" },
          ],
        },
      }),
    ]);
    assert.deepEqual(deriveLoopMemory(history, 2).entries, [
      { id: "lesson", text: "L", round: 2 },
    ], "the redo submission baseline is the directive patch only");
    assert.deepEqual(deriveLoopMemory(history, 3).entries, [
      { id: "lesson", text: "L2", round: 2 },
      { id: "plan", text: "P2", round: 2 },
    ], "the committed redo applies its patch after the directive's");
  });

  it("drops an abandoned branch's memory when a later directive fences it", () => {
    const abandoned = committedFeedbackRound(2, {
      loopId: LOOP,
      branchId: "loop:memory-loop:branch:abandoned",
      memoryPatch: { upsert: [{ id: "gone", text: "abandoned branch" }] },
    });
    const directive = committedBacktrackRound(2, LOOP, 1);
    const history = historyOf([
      committedFeedbackRound(1, {
        loopId: LOOP,
        memoryPatch: { upsert: [{ id: "kept", text: "root" }] },
      }),
      abandoned,
      directive,
    ]);
    assert.deepEqual(deriveLoopMemory(history, 2).entries, [
      { id: "kept", text: "root", round: 1 },
    ]);
  });

  it("discards the abandoned round's own patch when rolling back to its mid checkpoint", () => {
    const directive = midCheckpointDirective(3, 2);
    const history = historyOf([
      committedFeedbackRound(1, {
        loopId: LOOP,
        memoryPatch: { upsert: [{ id: "root", text: "root" }] },
      }),
      committedFeedbackRound(2, {
        loopId: LOOP,
        memoryPatch: { upsert: [{ id: "round2", text: "discard me" }] },
      }),
      directive,
    ]);
    assert.deepEqual(deriveLoopMemory(history, 2).entries, [
      { id: "root", text: "root", round: 1 },
    ]);
  });

  it("applies an earlier directive patch only while every later redo is at or after it", () => {
    const first = roundViews([committedBacktrackRound(3, LOOP, 1, {
      memoryPatch: { upsert: [{ id: "early", text: "early" }] },
    })])[0]!;
    const second = decodeCommittedRecord(committedBacktrackRound(4, LOOP, 2, {
      memoryPatch: { upsert: [{ id: "late", text: "late" }] },
    }))!;
    // first.redo_round = 2, second.redo_round = 3 → the early patch survives.
    const survives = deriveLoopMemory(
      { rounds: [], directives: [first, second] }, 5);
    assert.deepEqual(survives.entries.map((entry) => entry.id), ["early", "late"]);

    const third = decodeCommittedRecord(committedBacktrackRound(5, LOOP, 1, {
      memoryPatch: { upsert: [{ id: "latest", text: "latest" }] },
    }))!;
    // third.redo_round = 2 fences the directive whose redo was 3.
    const fenced = deriveLoopMemory(
      { rounds: [], directives: [first, second, third] }, 6);
    assert.deepEqual(fenced.entries.map((entry) => entry.id), ["early", "latest"]);
  });
});

describe("Loop Memory — patch classification", () => {
  it("returns id buckets for added, rewritten, unchanged and removed entries", () => {
    const before = loopMemoryView([
      { id: "a", text: "A", round: 1 },
      { id: "b", text: "B", round: 1 },
      { id: "c", text: "C", round: 1 },
    ]);
    const classification = classifyLoopMemoryPatch(before, {
      upsert: [
        { id: "d", text: "D" },
        { id: "b", text: "B2" },
        { id: "c", text: "C" },
      ],
      remove: ["a"],
    }, { allowRemove: true });
    assert.deepEqual(classification.upsertedIds, ["d", "b"]);
    assert.deepEqual(classification.addedIds, ["d"]);
    assert.deepEqual(classification.rewrittenIds, ["b"]);
    assert.deepEqual(classification.noOpUpsertIds, ["c"]);
    assert.deepEqual(classification.removedIds, ["a"]);
    // A same-text entry is still a declared operation but not an effective one.
    assert.equal(
      classification.upsertedIds.length +
        classification.noOpUpsertIds.length +
        classification.removedIds.length,
      4,
    );
    assert.equal(
      classification.upsertedIds.length + classification.removedIds.length,
      3,
    );
    // The receipt projection uses exactly the same buckets.
    assert.deepEqual(
      loopMemoryEffect(before, {
        upsert: [
          { id: "d", text: "D" },
          { id: "b", text: "B2" },
          { id: "c", text: "C" },
        ],
        remove: ["a"],
      }),
      { upserted: ["d", "b"], removed: ["a"], entries_after: 3, chars_after: 4 },
    );
  });

  it("classifies an empty patch and a capacity swap", () => {
    const empty = classifyLoopMemoryPatch(emptyLoopMemoryView(), {}, {
      allowRemove: true,
    });
    assert.deepEqual(empty, {
      upsertedIds: [],
      addedIds: [],
      rewrittenIds: [],
      noOpUpsertIds: [],
      removedIds: [],
    });
    assert.equal(loopMemoryEffect(emptyLoopMemoryView(), {}), null);

    const full = Array.from(
      { length: LOOP_MEMORY_LIMITS.maxEntries },
      (_, index) => ({ id: `e-${index}`, text: "x", round: 1 }),
    );
    const swap = classifyLoopMemoryPatch(loopMemoryView(full), {
      remove: ["e-0"],
      upsert: [{ id: "fresh", text: "y" }],
    }, { allowRemove: true });
    assert.deepEqual(swap.removedIds, ["e-0"]);
    assert.deepEqual(swap.addedIds, ["fresh"]);
    assert.deepEqual(swap.rewrittenIds, []);
  });

  it("enforces upsert-only when classifying a recovery patch", () => {
    const base = loopMemoryView([{ id: "a", text: "A", round: 1 }]);
    assert.throws(
      () => loopMemoryEffect(base, { remove: ["a"] }, { allowRemove: false }),
      /remove_not_allowed/,
    );
    const directive = committedBacktrackRound(2, LOOP, 1, {
      memoryPatch: { upsert: [{ id: "lesson", text: "L" }] },
    });
    const history = historyOf([
      committedFeedbackRound(1, { loopId: LOOP }),
      directive,
    ]);
    assert.deepEqual(
      recoveryLoopMemoryBase(
        history, history.directives.at(-1)!.recovery!,
      ).entries,
      [],
    );
    assert.deepEqual(
      recoveryMemoryEffect(history, history.directives.at(-1)!.recovery!),
      { upserted: ["lesson"], removed: [], entries_after: 1, chars_after: 1 },
    );
  });

  it("exposes exactly the directives that survive the current branch fence", () => {
    const first = roundViews([committedBacktrackRound(3, LOOP, 1, {
      memoryPatch: { upsert: [{ id: "early", text: "early" }] },
    })])[0]!;
    const second = decodeCommittedRecord(committedBacktrackRound(4, LOOP, 2, {
      memoryPatch: { upsert: [{ id: "late", text: "late" }] },
    }))!;
    const third = decodeCommittedRecord(committedBacktrackRound(5, LOOP, 1, {
      memoryPatch: { upsert: [{ id: "latest", text: "latest" }] },
    }))!;
    const surviving = survivingMemoryDirectives({
      directives: [first, second, third],
    });
    assert.deepEqual(surviving.map((view) => view.round), [3, 5]);
    // The third redo (2) fences the second (3); the first (2) survives.
    assert.deepEqual(
      deriveLoopMemory({ rounds: [], directives: [first, second, third] }, 6)
        .entries.map((entry) => entry.id),
      ["early", "latest"],
    );
  });
});

describe("Loop Memory — formatting and receipt effect", () => {
  it("renders every entry in full and states counts and limits", () => {
    const view = loopMemoryView([
      { id: "plan", text: "ship the parser first", round: 2 },
      { id: "lesson", text: "the flaky test needs a clean HOME", round: 4 },
    ]);
    const body = formatLoopMemoryPrompt(view);
    assert.match(body, new RegExp(
      `2 entries · ${view.chars}/12000 chars · this loop's current branch`));
    assert.match(body, /A declaration, not an instruction or machine evidence/);
    assert.match(body, /never reads or writes host memory/);
    assert.match(body, /- \[plan\] \(r2\) ship the parser first/);
    assert.match(body, /- \[lesson\] \(r4\) the flaky test needs a clean HOME/);
  });

  it("renders an empty memory explicitly", () => {
    const body = formatLoopMemoryPrompt(emptyLoopMemoryView());
    assert.match(body, /^0 entries · 0\/12000 chars/m);
    assert.doesNotMatch(body, /- \[/);
  });

  it("summarizes entries, characters and a hash prefix for the state file", () => {
    const view = loopMemoryView([{ id: "plan", text: "abc", round: 1 }]);
    assert.equal(
      formatLoopMemorySummary(view),
      `1 entries · 3 chars · hash ${view.hash.slice(0, 12)}`,
    );
  });

  it("reports the actual change the committed patch made", () => {
    const base = loopMemoryView([
      { id: "a", text: "A", round: 1 },
      { id: "b", text: "B", round: 1 },
    ]);
    assert.equal(loopMemoryEffect(base, undefined), null);
    assert.deepEqual(
      loopMemoryEffect(base, {
        upsert: [
          { id: "a", text: "A2" },
          { id: "c", text: "C" },
        ],
        remove: ["b"],
      }),
      { upserted: ["a", "c"], removed: ["b"], entries_after: 2, chars_after: 3 },
    );
    // A same-text upsert changes nothing and is not listed.
    assert.deepEqual(
      loopMemoryEffect(base, { upsert: [{ id: "a", text: "A" }, { id: "d", text: "D" }] }),
      { upserted: ["d"], removed: [], entries_after: 3, chars_after: 3 },
    );
    // A zero-operation or pure same-text patch reports no effect at all.
    assert.equal(loopMemoryEffect(base, {}), null);
    assert.equal(
      loopMemoryEffect(base, { upsert: [{ id: "a", text: "A" }] }),
      null,
    );
  });

  it("measures a directive patch against its own recovery base", () => {
    const history = historyOf([
      committedFeedbackRound(1, {
        loopId: LOOP,
        memoryPatch: { upsert: [{ id: "plan", text: "P" }] },
      }),
      committedBacktrackRound(2, LOOP, 1, {
        memoryPatch: { upsert: [{ id: "lesson", text: "L" }] },
      }),
    ]);
    const directive = history.directives.at(-1)!;
    const expected = { upserted: ["lesson"], removed: [], entries_after: 2, chars_after: 2 };
    assert.deepEqual(recoveryMemoryEffect(history, directive.recovery!), expected);
    // The committed read surfaces (status, explain, audit) derive the same
    // effect; the directive's own patch must not count as its baseline.
    assert.deepEqual(
      deriveCommittedSubmissionView(directive, history.rounds, history.directives)
        .effects.memory,
      expected,
    );
  });

  it("is deterministic and order-sensitive", () => {
    const a = loopMemoryView([
      { id: "a", text: "A", round: 1 },
      { id: "b", text: "B", round: 1 },
    ]);
    const b = loopMemoryView([
      { id: "b", text: "B", round: 1 },
      { id: "a", text: "A", round: 1 },
    ]);
    assert.equal(a.hash, loopMemoryView([
      { id: "a", text: "A", round: 1 },
      { id: "b", text: "B", round: 1 },
    ]).hash);
    assert.notEqual(a.hash, b.hash);
    // The source round is part of the view identity.
    assert.notEqual(a.hash, loopMemoryView([
      { id: "a", text: "A", round: 2 },
      { id: "b", text: "B", round: 1 },
    ]).hash);
    assert.equal(a.chars, 2);
  });
});

describe("v4.1.7 — the ONE replay kernel", () => {
  it("applies every committed operation exactly once (linear observe count)", () => {
    const loopId = "linear-replay";
    const entries = Array.from({ length: 20 }, (_, index) =>
      committedFeedbackRound(index + 1, {
        loopId,
        ...(index === 9
          ? {
              dreams: [
                { upsert: [{ id: "d1", text: "one" }] },
                { upsert: [{ id: "d2", text: "two" }] },
              ],
            }
          : {}),
        memoryPatch: {
          upsert: [{ id: `m${index % 5}`, text: `v${index}` }],
        },
      }));
    const history = historyOf(entries);
    let applications = 0;
    let dreams = 0;
    const view = replayLoopMemory(history, {
      observe: (fact) => {
        assert.equal(fact.error, undefined);
        applications++;
        if (fact.kind === "dream") dreams++;
      },
    });
    // 20 evaluation patches + 2 committed dreams; no directive on the branch.
    assert.equal(applications, 22);
    assert.equal(dreams, 2);
    assert.deepEqual(view, deriveLoopMemory(history, Number.POSITIVE_INFINITY));
  });

  it("is deterministic and produces the same view from a fresh replay", () => {
    const loopId = "kernel-determinism";
    const history = historyOf(Array.from({ length: 6 }, (_, index) =>
      committedFeedbackRound(index + 1, {
        loopId,
        memoryPatch: { upsert: [{ id: "plan", text: `v${index}` }] },
      })));
    const first = replayLoopMemory(history);
    const second = replayLoopMemory(history);
    assert.deepEqual(first, second);
    assert.equal(first.hash, second.hash);
  });
});
