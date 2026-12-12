/** 4.1.6 branch resolver reference — TEST DATA ONLY.
 *
 *  `resolveBranchViews` is a verbatim copy of the 4.1.6 runtime
 *  (`src/committed-round.ts`). Type imports only; no runtime imports, so the
 *  reference cannot drift with the implementation it checks.
 */

import type {
  BranchView,
  CommittedRoundView,
} from "../../committed-round.js";

function rootBranchId(loopId: string): string {
  return `loop:${loopId}:branch:root`;
}

export function resolveBranchViews(
  records: ReadonlyArray<CommittedRoundView>,
): BranchView {
  const kindOf = (view: CommittedRoundView): "evaluation" | "rollback" =>
    view.kind ?? "evaluation";
  const first = records.find((view) => kindOf(view) === "evaluation") ?? records[0];
  if (!first) {
    return { loopId: "", branchId: "", rounds: [], directives: [], pendingDirective: null };
  }
  const loopId = first.loopId;
  const branchOf = (view: CommittedRoundView): string =>
    view.branchId ?? rootBranchId(loopId);
  let branchId = rootBranchId(loopId);
  let rounds = records
    .filter((view) => kindOf(view) === "evaluation" && branchOf(view) === branchId)
    .sort((a, b) => a.round - b.round);
  const directives: CommittedRoundView[] = [];
  const seen = new Set<string>();

  for (;;) {
    const candidates = records
      .filter((view) =>
        kindOf(view) === "rollback" &&
        branchOf(view) === branchId &&
        view.recovery !== null && view.recovery !== undefined,
      )
      .sort((a, b) => a.round - b.round ||
        (a.transactionId ?? "").localeCompare(b.transactionId ?? ""));
    if (candidates.length === 0) break;
    // A branch closes exactly once. If corrupt data has more, the latest one
    // is the effective directive; the others remain visible in the raw log.
    const directive = candidates[candidates.length - 1]!;
    const directiveId = directive.transactionId ?? directive.roundId;
    if (seen.has(directiveId)) break;
    seen.add(directiveId);
    const recovery = directive.recovery!;
    // v3.9.7: the fence is the explicit redo round, not a nominal target
    // round. A before/mid checkpoint's redo round is its owning round.
    rounds = rounds.filter((view) => view.round < recovery.target.redo_round);
    const child = recovery.transaction_id;
    const childRounds = records
      .filter((view) => kindOf(view) === "evaluation" && branchOf(view) === child)
      .sort((a, b) => a.round - b.round);
    rounds = [...rounds, ...childRounds];
    directives.push(directive);
    branchId = child;
  }

  const byRound = new Map<number, CommittedRoundView>();
  for (const view of rounds) byRound.set(view.round, view);
  rounds = [...byRound.values()].sort((a, b) => a.round - b.round);

  let pendingDirective: CommittedRoundView | null = null;
  const latest = directives[directives.length - 1];
  if (latest && latest.recovery) {
    const child = latest.recovery.transaction_id;
    const hasChildRound = records.some(
      (view) => kindOf(view) === "evaluation" && branchOf(view) === child,
    );
    if (!hasChildRound) pendingDirective = latest;
  }

  return { loopId, branchId, rounds, directives, pendingDirective };
}
