/** Round Contract item status — the v3.8 verification skeleton.
 *
 *  A contract declares ITEMS; each item binds evidence commands. The agent
 *  may only CLAIM `met` / `remaining`; whether an item is `verified`,
 *  `contradicted`, or `insufficient` is derived here from committed
 *  observations and the in-flight round. Nothing in this module writes state:
 *  it is a pure function of the committed round views, the current report,
 *  the current observations, and policy.
 */
import { gitDeltaState } from "./evidence-provider.js";
import { declaresBlocked } from "./round-outcome.js";
const EMPTY_VIEW = {
    contractId: "",
    closure: "open",
    closed_at_round: null,
    items: [],
    verifiedCount: 0,
    contradictedCount: 0,
    insufficientCount: 0,
};
function itemClaims(item, slices) {
    const claims = [];
    for (const slice of slices) {
        for (const claim of slice.report?.claims ?? []) {
            if (claim.id === item.id)
                claims.push({ round: slice.round, outcome: claim.outcome });
        }
    }
    return claims;
}
/** The round in which the item was last claimed `met` (null when the latest
 *  claim is `remaining` or there is none). */
function metClaimRound(claims) {
    const last = claims[claims.length - 1];
    return last && last.outcome === "met" ? last.round : null;
}
function evaluateCommand(commandId, declaredHash, slices, fromRound, configured) {
    // v4.0.3: observations come FIRST. A command that was disabled after the
    // round that observed it passing does not rewrite that historical result;
    // the missing configuration only matters when there is no observation to
    // judge. A reconfigured command (configHash mismatch) is still insufficient.
    //
    // v3.8.1: the LATEST observation at or after the claim decides, so the
    // closing round's evidence is the one consulted. Scanning forward let an
    // early pass outlive a later failure: the item stayed `verified`, its
    // contract closed, and a success stop could reach `completed` in a round
    // whose bound command the machine had just observed FAILING.
    for (const slice of [...slices].reverse()) {
        if (slice.round < fromRound)
            continue;
        // v4.1.0: command observations come straight from the committed view;
        // building the observation delta (and resolving its Git boundaries) is
        // deferred until a check actually needs the changed-file set.
        const observation = (slice.afterEvidence ?? slice.deltas
            .map((delta) => delta.after)
            .filter((item) => item !== null))
            .find((item) => item.kind === "command" &&
            item.phase === "after" &&
            item.data.commandId === commandId);
        if (!observation || observation.kind !== "command")
            continue;
        const data = observation.data;
        if (declaredHash && data.configHash !== declaredHash) {
            return {
                verdict: "insufficient",
                reason: `command "${commandId}" was reconfigured after declaration (round ${slice.round})`,
            };
        }
        // A malformed observation must not crash the derivation the compile
        // path, the projection, the coordinator, explain and audit all share:
        // no entrypoint list means the tamper check simply has nothing to
        // compare, the same posture as a command with no entrypoint files.
        const entrypoints = Array.isArray(data.entrypointFiles) ? data.entrypointFiles : [];
        if (observation.status === "passed") {
            // The persisted workspace status answers the observability arm without
            // a boundary read. Only an observed surface with changed paths and
            // entrypoints needs the actual Git change set.
            const workspaceStatus = slice.workspaceStatus;
            if (workspaceStatus === "unknown") {
                return {
                    verdict: "insufficient",
                    reason: `command "${commandId}" passed, but the Git boundary is unobservable in round ${slice.round}`,
                };
            }
            if (workspaceStatus === "observed" &&
                (slice.workspaceChangedPathCount ?? 0) === 0) {
                return { verdict: "verified", reason: "" };
            }
            if (workspaceStatus === "observed" && entrypoints.length === 0) {
                return { verdict: "verified", reason: "" };
            }
            const git = gitDeltaState(slice.deltas);
            if (git.state === "unknown") {
                return {
                    verdict: "insufficient",
                    reason: `command "${commandId}" passed, but the Git boundary is unobservable in round ${slice.round}`,
                };
            }
            if (git.state === "observed" && entrypoints.some((file) => git.changedFiles.has(file))) {
                return {
                    verdict: "contradicted",
                    reason: `command "${commandId}" passed but its entrypoint changed in round ${slice.round}`,
                };
            }
            return { verdict: "verified", reason: "" };
        }
        if (observation.status === "failed") {
            return {
                verdict: "contradicted",
                reason: `command "${commandId}" failed in round ${slice.round}` +
                    (typeof data.exitCode === "number" ? ` (exit ${data.exitCode})` : ""),
            };
        }
        return {
            verdict: "insufficient",
            reason: `command "${commandId}" observed ${observation.status} in round ${slice.round}`,
        };
    }
    return {
        verdict: "insufficient",
        reason: configured
            ? `command "${commandId}" produced no after-phase observation since round ${fromRound}`
            : `command "${commandId}" is no longer configured/enabled and produced no after-phase observation since round ${fromRound} — cannot observe it`,
    };
}
/** v3.8: Derive every item's status plus the contract's closure. */
export function deriveContractItemStatuses(input) {
    const contract = input.contract;
    if (!contract)
        return EMPTY_VIEW;
    const slices = [
        ...input.rounds.map((round) => {
            let delta;
            return {
                round: round.round,
                report: round.executionReport,
                get deltas() {
                    return (delta ??= round.observationDelta);
                },
                afterEvidence: round.afterEvidence,
                ...(round.evidencePosture
                    ? {
                        workspaceStatus: round.evidencePosture.workspace.status,
                        workspaceChangedPathCount: round.evidencePosture.workspace.changedPathCount,
                    }
                    : {}),
                blocked: round.evaluation
                    ? declaresBlocked(round.evaluation)
                    : round.agentOutcome === "blocked",
                redirect: round.contractRedirect,
            };
        }),
        {
            round: input.currentRound,
            report: input.currentReport,
            deltas: input.currentDeltas,
            blocked: input.currentBlocked === true,
            redirect: input.currentRedirect ?? null,
        },
    ].filter((slice) => slice.round < input.currentRound || slice.round === input.currentRound);
    const enabledCommands = new Set(input.commands.filter((command) => command.enabled).map((command) => command.name));
    const items = contract.items.map((item) => {
        const claims = itemClaims(item, slices);
        const metRound = metClaimRound(claims);
        if (metRound === null) {
            return {
                itemId: item.id,
                description: item.description,
                status: "pending",
                status_at_round: null,
                history: [],
                reasons: [],
            };
        }
        const verdicts = item.verify_with.map((commandId) => evaluateCommand(commandId, contract.config_hash_by_command[commandId], slices, metRound, enabledCommands.has(commandId)));
        const reasons = verdicts.map((verdict) => verdict.reason).filter(Boolean);
        let status;
        if (verdicts.some((verdict) => verdict.verdict === "contradicted")) {
            status = "contradicted";
        }
        else if (verdicts.length > 0 && verdicts.every((verdict) => verdict.verdict === "verified")) {
            status = "verified";
        }
        else {
            status = "insufficient";
        }
        return {
            itemId: item.id,
            description: item.description,
            status,
            status_at_round: metRound,
            history: [{ round: metRound, status, refs: item.verify_with }],
            reasons,
        };
    });
    const verifiedCount = items.filter((item) => item.status === "verified").length;
    const contradictedCount = items.filter((item) => item.status === "contradicted").length;
    const insufficientCount = items.filter((item) => item.status === "insufficient").length;
    const committingRound = slices[slices.length - 1];
    const blocked = committingRound?.blocked === true;
    const allVerified = items.length > 0 && verifiedCount === items.length;
    // v3.9.9/v4.0.6 closure priority: blocked > superseded > verified > open.
    // A blocked declaration is the Agent's protocol action and closes the
    // contract first. A redirect supersedes only when its target is THIS
    // contract; an inert/abnormal target is ignored rather than closing a
    // contract the Agent never named.
    const superseded = !blocked &&
        committingRound?.redirect !== null &&
        committingRound?.redirect !== undefined &&
        committingRound.redirect.contract_id === contract.id;
    const closure = blocked ? "blocked"
        : superseded ? "superseded"
            : allVerified ? "verified"
                : "open";
    return {
        contractId: contract.id,
        closure,
        closed_at_round: closure === "open" ? null : committingRound?.round ?? null,
        items,
        verifiedCount,
        contradictedCount,
        insufficientCount,
    };
}
//# sourceMappingURL=contract-items.js.map