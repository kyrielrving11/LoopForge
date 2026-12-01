/** The ONE machine-progress derivation.
 *
 * Progress is a Git workspace fact: a round either moved (file boundary or
 * HEAD), did not move, or could not be observed. Custom and command
 * observations are reports. A missing/unobservable signal is `unknown`, never
 * "no progress". There is no window verdict and no stall rule: replay is the
 * only consumer of the per-round fact.
 */
import { coverageKey } from "./evidence-provider.js";
export { gitMotionSignal, observedGitHead } from "./git-motion.js";
export { GIT_WORKSPACE_COVERAGE } from "./git-motion.js";
function uniqueSorted(values) {
    return [...new Set(values)].sort();
}
/** The Git progress verdict for one round's observation deltas. */
export function deriveRoundProgress(deltas) {
    const facts = deltas
        .map((delta) => delta.progress)
        .filter((fact) => fact !== null);
    const providers = uniqueSorted(deltas
        .filter((delta) => delta.progress !== null)
        .map((delta) => delta.providerId));
    const coverages = uniqueSorted(facts.map((fact) => coverageKey(fact.coverage)));
    if (facts.length === 0) {
        return { state: "not_applicable", providers: [], coverages: [] };
    }
    if (facts.some((fact) => fact.state === "changed")) {
        return { state: "changed", providers, coverages };
    }
    const unknown = facts.find((fact) => fact.state === "unknown");
    if (unknown) {
        return {
            state: "unknown",
            providers,
            coverages,
            ...(unknown.detail ? { detail: unknown.detail } : {}),
        };
    }
    return { state: "unchanged", providers, coverages };
}
//# sourceMappingURL=progress.js.map