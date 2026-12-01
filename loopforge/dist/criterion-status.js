/** v4.1.4 — the ONE criterion-status derivation over committed history.
 *
 *  Each row carries the Operator's declared `verify_with` metadata and the
 *  latest Agent `cr-` claim. There is no machine axis: criterion bindings are
 *  declarations, not per-round labels. Zero persistence — re-derived from
 *  committed facts every time.
 */
import { criterionRefMatches, deriveCriterionId, normalizeText, } from "./token-utils.js";
function claimsFor(view, text) {
    return (view.claims ?? [])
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
            latestOutcome = claims[claims.length - 1];
            latestClaimRound = round.round;
        }
        const binding = bindingByKey.get(normalizeText(text));
        statuses.push({
            id,
            text,
            verify_with: binding ? [...binding.verify_with] : [],
            agent_claim: latestOutcome !== null && latestClaimRound !== null
                ? { outcome: latestOutcome, round: latestClaimRound }
                : null,
        });
    }
    return statuses;
}
//# sourceMappingURL=criterion-status.js.map