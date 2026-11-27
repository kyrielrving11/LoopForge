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
import { criterionRefMatches, deriveCriterionId, normalizeText, } from "./token-utils.js";
function claimsFor(view, text) {
    return (view.executionReport?.claims ?? [])
        .filter((claim) => claim.id.startsWith("cr-") && criterionRefMatches(claim.id, text))
        .map((claim) => claim.outcome);
}
export function deriveCriterionStatuses(input) {
    const objectiveCriteria = input.objective?.success_criteria ?? [];
    if (objectiveCriteria.length === 0)
        return [];
    const rounds = input.rounds
        .filter((round) => round.round >= 1 && round.round < input.currentRound)
        .sort((a, b) => a.round - b.round);
    const bindingByKey = new Map((input.bindings ?? []).map((binding) => [normalizeText(binding.criterion), binding]));
    const seenIds = new Set();
    const statuses = [];
    for (const text of objectiveCriteria) {
        const id = deriveCriterionId(text);
        if (seenIds.has(id))
            continue;
        seenIds.add(id);
        let latestOutcome = null;
        let latestClaimRound = null;
        for (const round of rounds) {
            const claims = claimsFor(round, text);
            if (claims.length === 0)
                continue;
            const outcome = claims[claims.length - 1];
            if (outcome !== latestOutcome) {
                latestOutcome = outcome;
                latestClaimRound = round.round;
            }
            else {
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
//# sourceMappingURL=criterion-status.js.map