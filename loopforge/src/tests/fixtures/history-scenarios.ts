/** v4.1.7 — deterministic committed-history fixtures for differential tests.
 *
 *  Every scenario is fixed: same ids, same timestamps, same text. The
 *  differential suite builds the same `VaultEntry[]` for the 4.1.6 reference
 *  modules and for the live runtime, and compares every projection.
 *
 *  The shapes are what the real store can actually produce: at most one
 *  committed evaluation per logical round (a redo replaces the round
 *  document's feedback), abandoned-branch evaluations may remain at rounds a
 *  redo has not reached yet, directives are events on their round document,
 *  and governance events are flat entries with a contiguous event sequence.
 */

import type { VaultEntry } from "../../loop-store.js";
import type {
  GovernanceEvent,
  LoopMemoryPatch,
  PromptArtifact,
} from "../../protocol.js";
import {
  buildCancelledEvent,
  buildEnforcementRejectedEvent,
} from "../../governance-events.js";
import {
  OPERATOR_ASSISTANCE_SCHEMA_VERSION,
  deriveOperatorAssistanceRequestId,
  operatorAssistanceTaskId,
} from "../../operator-assistance.js";
import { rootBranchId } from "../../round-transaction.js";
import {
  committedBacktrackRound,
  committedFeedbackRound,
  promptArtifact,
} from "../_helpers.js";

/** ONE fixed timestamp for every fixture fact. */
const T0 = "2026-01-01T00:00:00.000Z";

export interface HistoryScenario {
  name: string;
  loopId: string;
  entries: VaultEntry[];
  /** Highest logical round the scenario reaches; fold sweeps include +1. */
  maxRound: number;
  /** How the differential test compares Loop Memory metrics:
   *  - "exact": counters and projectionError text must match;
   *  - "flags": counters and projectionIncomplete must match, the error text
   *    may differ (the two documented directive-failure boundary forms). */
  metricsComparison?: "exact" | "flags";
}

function feedback(
  loopId: string,
  round: number,
  opts: Parameters<typeof committedFeedbackRound>[1] = {},
): VaultEntry {
  return committedFeedbackRound(round, { loopId, ...opts });
}

function directive(
  loopId: string,
  round: number,
  target: number,
  opts: {
    branchId?: string;
    transactionId: string;
    memoryPatch?: LoopMemoryPatch;
  },
): VaultEntry {
  return committedBacktrackRound(round, loopId, target, {
    branchId: opts.branchId,
    transactionId: opts.transactionId,
    memoryPatch: opts.memoryPatch,
  });
}

function governanceEntry(
  loopId: string,
  event: GovernanceEvent,
  sequence: number,
): VaultEntry {
  return {
    task_id: `loop:${loopId}:governance:${event.eventId}`,
    task_type: "governance_event",
    loop_id: loopId,
    timestamp: event.createdAt,
    governance_event: { ...event, eventSequence: sequence },
    event_sequence: sequence,
  };
}

function rejection(
  loopId: string,
  round: number,
  attempt: number,
  sequence: number,
): VaultEntry {
  return governanceEntry(loopId, buildEnforcementRejectedEvent({
    loopId,
    branchId: rootBranchId(loopId),
    round,
    attempt,
    transactionId: null,
    checkId: "required_command_failed",
    reason: "the required command failed after the round",
    notice: `Attempt ${attempt} was rejected.`,
    findingIds: [`finding-${round}-${attempt}`],
    createdAt: T0,
  }), sequence);
}

function cancellation(
  loopId: string,
  round: number,
  attempt: number,
  sequence: number,
): VaultEntry {
  return governanceEntry(loopId, buildCancelledEvent({
    loopId,
    branchId: rootBranchId(loopId),
    round,
    attempt,
    transactionId: null,
    sessionId: "session-cancelled",
    createdAt: T0,
  }), sequence);
}

/** Operator Assistance entries for one held round. Both records carry the
 *  held transaction's identity; the request id is derived deterministically. */
function assistanceEntries(
  loopId: string,
  round: number,
  attempt: number,
  transactionId: string,
  branchId: string,
): { entries: VaultEntry[]; requestId: string } {
  const requestId = deriveOperatorAssistanceRequestId({
    loopId, branchId, round, attempt, transactionId,
  });
  const requestRecord = {
    schemaVersion: OPERATOR_ASSISTANCE_SCHEMA_VERSION,
    requestId,
    loopId,
    round,
    attempt,
    branchId,
    transactionId,
    sessionId: "session-assistance",
    question: "Which storage backend should the export use?",
    blocker: "The task does not name the target backend.",
    context: null,
    attempted: ["looked for a configured default"],
    requestedAt: T0,
  };
  const responseRecord = {
    schemaVersion: OPERATOR_ASSISTANCE_SCHEMA_VERSION,
    requestId,
    loopId,
    round,
    attempt,
    branchId,
    transactionId,
    sessionId: "session-assistance",
    response: "Use the local file backend for now.",
    respondedAt: T0,
  };
  const lineage = {
    round,
    attempt,
    request_id: requestId,
    transaction_id: transactionId,
    branch_id: branchId,
  };
  return {
    entries: [{
      id: "oa-request-1",
      task_id: operatorAssistanceTaskId({ loopId, round, requestId, kind: "request" }),
      task_type: "operator_assistance_request",
      loop_id: loopId,
      timestamp: T0,
      operator_assistance_request: requestRecord,
      loop_lineage: { ...lineage },
    }, {
      id: "oa-response-1",
      task_id: operatorAssistanceTaskId({ loopId, round, requestId, kind: "response" }),
      task_type: "operator_assistance_response",
      loop_id: loopId,
      timestamp: T0,
      operator_assistance_response: responseRecord,
      loop_lineage: { ...lineage },
    }],
    requestId,
  };
}

function artifactWithAssistance(
  loopId: string,
  round: number,
  requestId: string,
): PromptArtifact {
  return {
    ...promptArtifact({
      roundId: `loop:${loopId}:round:${round}`,
      round,
      renderedPrompt: `Committed round ${round} prompt.`,
    }),
    operatorAssistanceRequestIds: [requestId],
  };
}

/** 1,000-char text for the full-capacity memory scenario. */
function fullText(id: string): string {
  const prefix = `[${id}] `;
  return (prefix + "0123456789".repeat(100)).slice(0, 1_000);
}

const EVAL_LIMIT_PATCH: LoopMemoryPatch = { upsert: [], remove: [] };

// ═══════════════════════════════════════════════════════════════════════════
// Scenarios
// ═══════════════════════════════════════════════════════════════════════════

function ordinary(): HistoryScenario {
  const loopId = "diff-ordinary";
  const entries: VaultEntry[] = [];
  for (let round = 1; round <= 10; round++) {
    entries.push(feedback(loopId, round, {
      ...(round === 10
        ? { outcome: "success" as const }
        : {
            outcome: "partial" as const,
            nextContext: round % 4 === 0
              ? "fresh_invocation" as const
              : "same_invocation" as const,
          }),
      memoryPatch: {
        upsert: [{ id: "plan", text: `working plan v${round}` }],
      },
    }));
  }
  return { name: "ordinary-continuation", loopId, entries, maxRound: 10 };
}

function retries(): HistoryScenario {
  const loopId = "diff-retries";
  const entries: VaultEntry[] = [
    feedback(loopId, 1, { memoryPatch: { upsert: [{ id: "approach", text: "parse first" }] } }),
    feedback(loopId, 2, {
      memoryPatch: { upsert: [{ id: "approach", text: "parse then verify" }] },
    }),
    // Round 3: two rejected attempts, then the committed third attempt.
    feedback(loopId, 3, {
      attempt: 3,
      memoryPatch: { upsert: [{ id: "approach", text: "parse, verify, report" }] },
    }),
    rejection(loopId, 3, 1, 1),
    rejection(loopId, 3, 2, 2),
    feedback(loopId, 4, {}),
  ];
  return { name: "retries-and-third-attempt", loopId, entries, maxRound: 4 };
}

function objectiveRefinements(): HistoryScenario {
  const loopId = "diff-objective";
  const entries: VaultEntry[] = [];
  for (let round = 1; round <= 6; round++) {
    entries.push(feedback(loopId, round, {
      ...(round === 2 ? { objectiveRefinement: "Ship the parser core" } : {}),
      ...(round === 4 ? { objectiveRefinement: "Ship the parser with tests" } : {}),
      ...(round === 6 ? { objectiveRefinement: "Ship the parser, tests and docs" } : {}),
    }));
  }
  return { name: "objective-refinements", loopId, entries, maxRound: 6 };
}

function memoryEmpty(): HistoryScenario {
  const loopId = "diff-memory-empty";
  const entries: VaultEntry[] = [];
  for (let round = 1; round <= 5; round++) {
    entries.push(feedback(loopId, round, { memoryPatch: EVAL_LIMIT_PATCH }));
  }
  return { name: "memory-empty", loopId, entries, maxRound: 5 };
}

function memoryFull(): HistoryScenario {
  const loopId = "diff-memory-full";
  const firstSix = Array.from({ length: 6 }, (_, index) => {
    const id = `m${String(index + 1).padStart(2, "0")}`;
    return { id, text: fullText(id) };
  });
  const nextSix = Array.from({ length: 6 }, (_, index) => {
    const id = `m${String(index + 7).padStart(2, "0")}`;
    return { id, text: fullText(id) };
  });
  const entries: VaultEntry[] = [
    feedback(loopId, 1, { memoryPatch: { upsert: firstSix } }),
    feedback(loopId, 2, { memoryPatch: { upsert: nextSix } }),
    // Same-text upsert (no-op) plus one rewrite; capacity stays 12,000.
    feedback(loopId, 3, {
      memoryPatch: {
        upsert: [
          { id: "m01", text: fullText("m01") },
          { id: "m02", text: `${fullText("m02").slice(0, 990)}REWRITTEN!` },
        ],
      },
    }),
    // Freeing room by removing first, then adding in the same patch.
    feedback(loopId, 4, {
      memoryPatch: {
        upsert: [{ id: "m13", text: fullText("m13") }],
        remove: ["m03"],
      },
    }),
  ];
  return { name: "memory-full", loopId, entries, maxRound: 4 };
}

function memoryDeleteReadd(): HistoryScenario {
  const loopId = "diff-memory-delete-readd";
  const entries: VaultEntry[] = [
    feedback(loopId, 1, {
      memoryPatch: {
        upsert: [
          { id: "alpha", text: "first" },
          { id: "beta", text: "second" },
          { id: "gamma", text: "third" },
        ],
      },
    }),
    feedback(loopId, 2, { memoryPatch: { remove: ["beta"] } }),
    // Re-adding appends at the end; the same-text upsert of alpha is a no-op.
    feedback(loopId, 3, {
      memoryPatch: {
        upsert: [
          { id: "alpha", text: "first" },
          { id: "beta", text: "second, restored" },
        ],
        remove: ["gamma"],
      },
    }),
    feedback(loopId, 4, { memoryPatch: {} }),
  ];
  return { name: "memory-delete-readd", loopId, entries, maxRound: 4 };
}

function dreams(): HistoryScenario {
  const loopId = "diff-dreams";
  const entries: VaultEntry[] = [
    feedback(loopId, 1, {
      memoryPatch: { upsert: [{ id: "base", text: "base fact" }] },
    }),
    // Four dreams in one round, then the evaluation patch on top of them.
    feedback(loopId, 2, {
      dreams: [
        { upsert: [{ id: "d1", text: "dream one" }] },
        { upsert: [{ id: "d2", text: "dream two" }] },
        { upsert: [{ id: "d1", text: "dream one, revised" }] },
        { upsert: [{ id: "d3", text: "dream three" }], remove: ["d2"] },
      ],
      memoryPatch: {
        upsert: [
          { id: "d4", text: "from the evaluation" },
          { id: "d3", text: "dream three" },
        ],
        remove: ["base"],
      },
    }),
    // One empty dream and an empty evaluation patch.
    feedback(loopId, 3, {
      dreams: [{}],
      memoryPatch: { upsert: [], remove: [] },
    }),
  ];
  return { name: "dreams-per-round", loopId, entries, maxRound: 3 };
}

function rollbackMulti(): HistoryScenario {
  const loopId = "diff-rollback-multi";
  const branchA = "tx-rb-A";
  const entries: VaultEntry[] = [
    feedback(loopId, 1, { memoryPatch: { upsert: [{ id: "plan", text: "v1" }] } }),
    feedback(loopId, 2, { memoryPatch: { upsert: [{ id: "plan", text: "v2" }] } }),
    // Root round 3 was replaced by the branch-A redo of the same round.
    feedback(loopId, 3, {
      branchId: branchA,
      memoryPatch: { upsert: [{ id: "a-plan", text: "redo plan" }] },
    }),
    // Rounds 4 and 5 remain only as abandoned root facts until a redo
    // reaches them; round 6 is the held round the directive abandons.
    feedback(loopId, 4, { memoryPatch: { upsert: [{ id: "plan", text: "v4 abandoned" }] } }),
    feedback(loopId, 5, { memoryPatch: { upsert: [{ id: "plan", text: "v5 abandoned" }] } }),
    directive(loopId, 6, 2, {
      transactionId: branchA,
      memoryPatch: { upsert: [{ id: "rb-note", text: "restored before round 3" }] },
    }),
    // A second directive, held at branch A's round 4, also redoes round 3;
    // its child branch has committed nothing yet, so it stays pending.
    directive(loopId, 4, 2, {
      branchId: branchA,
      transactionId: "tx-rb-B",
      memoryPatch: { upsert: [{ id: "rb-note-2", text: "second same-round restore" }] },
    }),
  ];
  return { name: "rollback-multi-same-redo", loopId, entries, maxRound: 6 };
}

function rollbackFenced(): HistoryScenario {
  const loopId = "diff-rollback-fenced";
  const branchA = "tx-rb-fenced-A";
  const branchB = "tx-rb-fenced-B";
  const entries: VaultEntry[] = [
    feedback(loopId, 1, { memoryPatch: { upsert: [{ id: "plan", text: "v1" }] } }),
    // Round 2 on branch B replaced the root attempt after the shallower redo.
    feedback(loopId, 2, {
      branchId: branchB,
      memoryPatch: { upsert: [{ id: "b-plan", text: "branch B round 2" }] },
    }),
    feedback(loopId, 3, {
      branchId: branchA,
      memoryPatch: { upsert: [{ id: "a-plan", text: "branch A round 3" }] },
    }),
    // D1 redo=3 is fenced by D2 redo=2; round 4 is the held round each
    // directive abandons.
    directive(loopId, 4, 2, {
      transactionId: branchA,
      memoryPatch: { upsert: [{ id: "rb-a", text: "deep restore" }] },
    }),
    directive(loopId, 4, 1, {
      branchId: branchA,
      transactionId: branchB,
      memoryPatch: { upsert: [{ id: "rb-b", text: "shallower restore" }] },
    }),
  ];
  return { name: "rollback-fenced", loopId, entries, maxRound: 4 };
}

function rollbackSameRoundRedo(): HistoryScenario {
  const loopId = "diff-rollback-same-round";
  const branchA = "tx-rb-same-round-A";
  const entries: VaultEntry[] = [
    feedback(loopId, 1, { memoryPatch: { upsert: [{ id: "plan", text: "v1" }] } }),
    feedback(loopId, 2, { memoryPatch: { upsert: [{ id: "plan", text: "v2" }] } }),
    feedback(loopId, 3, { memoryPatch: { upsert: [{ id: "plan", text: "v3" }] } }),
    // The redo commits at the directive's own round, attempt 2.
    feedback(loopId, 4, {
      branchId: branchA,
      attempt: 2,
      memoryPatch: { upsert: [{ id: "redo-plan", text: "round 4 redone" }] },
    }),
    directive(loopId, 4, 3, {
      transactionId: branchA,
      memoryPatch: {
        upsert: [
          { id: "plan", text: "keep the plan" },
          { id: "restore-note", text: "same-round redo" },
        ],
      },
    }),
  ];
  return { name: "rollback-same-round-redo", loopId, entries, maxRound: 4 };
}

function operatorAssistance(): HistoryScenario {
  const loopId = "diff-operator-assistance";
  const transactionId = `tx-${loopId}-2-1`;
  const assistance = assistanceEntries(
    loopId, 2, 1, transactionId, rootBranchId(loopId));
  const entries: VaultEntry[] = [
    feedback(loopId, 1, {}),
    feedback(loopId, 2, {
      promptArtifact: artifactWithAssistance(loopId, 2, assistance.requestId),
      memoryPatch: { upsert: [{ id: "backend", text: "local file backend" }] },
    }),
    ...assistance.entries,
    feedback(loopId, 3, {
      memoryPatch: { upsert: [{ id: "backend", text: "local file backend, documented" }] },
    }),
  ];
  return { name: "operator-assistance", loopId, entries, maxRound: 3 };
}

function governanceRejected(): HistoryScenario {
  const loopId = "diff-governance-rejected";
  const entries: VaultEntry[] = [
    feedback(loopId, 1, {}),
    feedback(loopId, 2, { attempt: 2, memoryPatch: { upsert: [{ id: "x", text: "y" }] } }),
    rejection(loopId, 2, 1, 1),
    feedback(loopId, 3, {}),
  ];
  return { name: "governance-rejected", loopId, entries, maxRound: 3 };
}

function governanceCancelled(): HistoryScenario {
  const loopId = "diff-governance-cancelled";
  const entries: VaultEntry[] = [
    feedback(loopId, 1, {}),
    feedback(loopId, 2, { memoryPatch: { upsert: [{ id: "plan", text: "before cancel" }] } }),
    cancellation(loopId, 2, 1, 1),
  ];
  return { name: "governance-cancelled", loopId, entries, maxRound: 2 };
}

function corruptRound(): HistoryScenario {
  const loopId = "diff-corrupt-round";
  const entries: VaultEntry[] = [
    feedback(loopId, 1, { memoryPatch: { upsert: [{ id: "a", text: "a" }] } }),
    // The fold fails here: the id does not exist on the branch.
    feedback(loopId, 2, { memoryPatch: { remove: ["ghost"] } }),
  ];
  return { name: "corrupt-round", loopId, entries, maxRound: 2 };
}

function stripEvaluation(entry: VaultEntry): VaultEntry {
  const lineage = entry.loop_lineage as Record<string, unknown>;
  const transaction = lineage.round_transaction as Record<string, unknown>;
  const snapshot = transaction.snapshot as Record<string, unknown>;
  delete snapshot.evaluation;
  delete snapshot.submittedFields;
  return entry;
}

/** Sixteen distinct 1-operation upserts; two rounds fill the 32-entry
 *  ceiling before the directive's patch adds a 33rd. */
function sixteenEntries(prefix: string): Array<{ id: string; text: string }> {
  return Array.from({ length: 16 }, (_, index) => ({
    id: `${prefix}${String(index + 1).padStart(2, "0")}`,
    text: `${prefix}${index + 1}`,
  }));
}

function corruptDirective(): HistoryScenario {
  const loopId = "diff-corrupt-directive";
  const branchA = "tx-rb-corrupt-A";
  const entries: VaultEntry[] = [
    feedback(loopId, 1, { memoryPatch: { upsert: sixteenEntries("e") } }),
    feedback(loopId, 2, { memoryPatch: { upsert: sixteenEntries("f") } }),
    feedback(loopId, 4, { branchId: branchA, memoryPatch: {} }),
    directive(loopId, 4, 3, {
      transactionId: branchA,
      // Structurally legal and upsert-only, but the fold already holds 32
      // entries at the redo point: the patch fails with `too_many_entries`.
      memoryPatch: { upsert: [{ id: "overflow-entry", text: "one too many" }] },
    }),
  ];
  return {
    name: "corrupt-directive",
    loopId,
    entries,
    maxRound: 4,
    metricsComparison: "flags",
  };
}

function corruptDirectiveAfterGap(): HistoryScenario {
  const loopId = "diff-corrupt-directive-gap";
  const branchA = "tx-rb-gap-A";
  const entries: VaultEntry[] = [
    feedback(loopId, 1, { memoryPatch: { upsert: sixteenEntries("e") } }),
    feedback(loopId, 2, { memoryPatch: { upsert: sixteenEntries("f") } }),
    // A committed round without a decodable evaluation: metrics marks the
    // gap before the fold reaches the broken directive.
    stripEvaluation(feedback(loopId, 4, { branchId: branchA, memoryPatch: {} })),
    feedback(loopId, 5, { branchId: branchA, memoryPatch: {} }),
    directive(loopId, 4, 3, {
      transactionId: branchA,
      memoryPatch: { upsert: [{ id: "overflow-entry", text: "one too many" }] },
    }),
  ];
  return {
    name: "corrupt-directive-after-gap",
    loopId,
    entries,
    maxRound: 5,
    metricsComparison: "flags",
  };
}

function legacyRound(): HistoryScenario {
  const loopId = "diff-legacy-round";
  const legacy = feedback(loopId, 2, {});
  const lineage = legacy.loop_lineage as Record<string, unknown>;
  const transaction = lineage.round_transaction as Record<string, unknown>;
  transaction.schema_version = 15;
  (transaction.snapshot as Record<string, unknown>).schemaVersion = 15;
  const entries: VaultEntry[] = [
    feedback(loopId, 1, { memoryPatch: { upsert: [{ id: "a", text: "a" }] } }),
    legacy,
    feedback(loopId, 3, { memoryPatch: { upsert: [{ id: "b", text: "b" }] } }),
  ];
  return { name: "legacy-round", loopId, entries, maxRound: 3 };
}

function boundaryLoop(length: number): HistoryScenario {
  const loopId = `diff-boundary-${length}`;
  const entries: VaultEntry[] = [];
  for (let round = 1; round <= length; round++) {
    entries.push(feedback(loopId, round, {}));
  }
  return { name: `boundary-${length}`, loopId, entries, maxRound: length };
}

export function historyScenarios(): HistoryScenario[] {
  return [
    ordinary(),
    retries(),
    objectiveRefinements(),
    memoryEmpty(),
    memoryFull(),
    memoryDeleteReadd(),
    dreams(),
    rollbackMulti(),
    rollbackFenced(),
    rollbackSameRoundRedo(),
    operatorAssistance(),
    governanceRejected(),
    governanceCancelled(),
    corruptRound(),
    corruptDirective(),
    corruptDirectiveAfterGap(),
    legacyRound(),
    boundaryLoop(63),
    boundaryLoop(64),
    boundaryLoop(65),
    boundaryLoop(127),
    boundaryLoop(128),
    boundaryLoop(129),
  ];
}

/** Held dreams used by the `evaluationMemoryBase` variant sweep. They are
 *  source-additive and compose against every scenario's fold at any round. */
export const HELD_DREAM_PATCHES: LoopMemoryPatch[] = [
  { upsert: [{ id: "held-dream-a", text: "held dream one" }] },
  {
    upsert: [
      { id: "held-dream-a", text: "held dream one, revised" },
      { id: "held-dream-b", text: "held dream two" },
    ],
  },
];
