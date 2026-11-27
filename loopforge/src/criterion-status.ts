/** The ONE criterion-status derivation over committed history — a DUAL-AXIS
 *  view (v4.1.1).
 *
 *  - the machine axis is the latest committed `EvidencePosture.acceptance`
 *    fact for a BOUND criterion;
 *  - the claim axis is the latest Agent `cr-` claim.
 *
 *  Neither overwrites the other: an unbound criterion has no machine axis, and
 *  a bound criterion with no Agent claim still has a machine fact. Zero
 *  persistence — re-derived from committed facts every time.
 */

import type {
  AcceptanceStatus,
  CriterionStatus,
  CriterionVerificationBinding,
} from "./protocol.js";
import type { CommittedRoundView } from "./committed-round.js";
import {
  criterionRefMatches,
  deriveCriterionId,
  normalizeText,
} from "./token-utils.js";

function claimsFor(
  view: CommittedRoundView,
  text: string,
): Array<"met" | "remaining"> {
  return (view.executionReport?.claims ?? [])
    .filter((claim) =>
      claim.id.startsWith("cr-") && criterionRefMatches(claim.id, text))
    .map((claim) => claim.outcome);
}

export interface CriterionStatusInput {
  /** Committed rounds below `currentRound`. */
  rounds: ReadonlyArray<CommittedRoundView>;
  currentRound: number;
  /** Only `success_criteria` is read; the rest of the objective is not a
   *  criterion fact. */
  objective: { success_criteria: ReadonlyArray<string> } | null;
  /** The immutable Operator bindings (empty when none were declared). */
  bindings?: ReadonlyArray<CriterionVerificationBinding>;
  /** The latest committed machine acceptance fact per criterion. */
  machineFacts?: ReadonlyMap<string, { status: AcceptanceStatus; round: number }>;
}

export function deriveCriterionStatuses(
  input: CriterionStatusInput,
): CriterionStatus[] {
  const objectiveCriteria = input.objective?.success_criteria ?? [];
  if (objectiveCriteria.length === 0) return [];
  const rounds = input.rounds
    .filter((round) => round.round >= 1 && round.round < input.currentRound)
    .sort((a, b) => a.round - b.round);
  const bindingByKey = new Map(
    (input.bindings ?? []).map((binding) =>
      [normalizeText(binding.criterion), binding] as const),
  );

  const seenIds = new Set<string>();
  const statuses: CriterionStatus[] = [];
  for (const text of objectiveCriteria) {
    const id = deriveCriterionId(text);
    if (seenIds.has(id)) continue;
    seenIds.add(id);

    let latestOutcome: "met" | "remaining" | null = null;
    let latestClaimRound: number | null = null;
    for (const round of rounds) {
      const claims = claimsFor(round, text);
      if (claims.length === 0) continue;
      const outcome = claims[claims.length - 1]!;
      if (outcome !== latestOutcome) {
        latestOutcome = outcome;
        latestClaimRound = round.round;
      } else {
        latestClaimRound = round.round;
      }
    }
    const binding = bindingByKey.get(normalizeText(text));
    const machine = input.machineFacts?.get(id) ?? null;
    statuses.push({
      id,
      text,
      verify_with: binding ? [...binding.verify_with] : [],
      machine: machine ? { status: machine.status, round: machine.round } : null,
      agent_claim: latestOutcome !== null && latestClaimRound !== null
        ? { outcome: latestOutcome, round: latestClaimRound }
        : null,
    });
  }
  return statuses;
}
