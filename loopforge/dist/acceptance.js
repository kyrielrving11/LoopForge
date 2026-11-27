/** v4.1.1 — Operator-owned criterion bindings.
 *
 *  The Operator declares, once at loop start, which success criteria a
 *  configured after-capable command should machine-check. LoopForge validates
 *  the declaration, freezes each bound command's configuration hash at start,
 *  and evaluates the bindings on EVERY round from that round's after
 *  observations. It produces FACTS and deterministic labels only: it never
 *  rejects, terminates or blocks a round. Strictness comes only from the
 *  existing `required: true` command rule in the verification gate.
 *
 *  A criterion without a binding stays an Agent claim; no binding silently
 *  becomes machine evidence.
 */
import { gitDeltaState, isPassedAfterObservation } from "./evidence-provider.js";
import { commandConfigHash, getPolicy, normalizeCommandConfig, } from "./policy.js";
import { deriveCriterionId, normalizeText } from "./token-utils.js";
/** D6: the Operator may bind at most this many criteria. Code constant — a
 *  policy knob must not change the acceptance surface. */
export const MAX_CRITERION_BINDINGS = 24;
function isRecord(value) {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}
function configuredCommands(policy) {
    const commands = Array.isArray(policy.evidence?.commands)
        ? policy.evidence.commands
        : [];
    return new Map(commands.map((command) => {
        const normalized = normalizeCommandConfig(command);
        return [normalized.name, normalized];
    }));
}
/** Validate the Operator's `criterionBindings` start input.
 *
 *  - `criterion` must match exactly one success criterion by normalized exact
 *    text; the stored text is the Operator's original criterion string.
 *  - `verify_with` must be non-empty, deduplicated, and name enabled
 *    after-capable configured commands.
 *  - one binding per criterion; at most MAX_CRITERION_BINDINGS.
 *  Every failure is an `invalid_argument` at the tool boundary. */
export function validateCriterionBindings(raw, successCriteria, policy = getPolicy()) {
    const issues = [];
    const warnings = [];
    if (raw === undefined)
        return { issues, warnings };
    if (!Array.isArray(raw)) {
        issues.push({
            field: "criterionBindings",
            reason: "invalid_value",
            detail: "expected an array of { criterion, verifyWith } objects",
        });
        return { issues, warnings };
    }
    if (raw.length > MAX_CRITERION_BINDINGS) {
        issues.push({
            field: "criterionBindings",
            reason: "too_many",
            detail: `at most ${MAX_CRITERION_BINDINGS} bindings are allowed`,
        });
    }
    const commands = configuredCommands(policy);
    const criterionByKey = new Map();
    for (const text of successCriteria) {
        const key = normalizeText(text);
        if (!criterionByKey.has(key))
            criterionByKey.set(key, text);
    }
    const bindings = [];
    const seen = new Set();
    raw.forEach((item, index) => {
        const field = `criterionBindings[${index}]`;
        if (!isRecord(item)) {
            issues.push({
                field,
                reason: "invalid_value",
                detail: "expected an object with criterion and verifyWith",
            });
            return;
        }
        for (const key of Object.keys(item)) {
            if (key !== "criterion" && key !== "verifyWith") {
                issues.push({
                    field: `${field}.${key}`,
                    reason: "unknown_field",
                    detail: `"${key}" is not a criterion binding field`,
                });
            }
        }
        if (typeof item.criterion !== "string" || item.criterion.trim().length === 0) {
            issues.push({
                field: `${field}.criterion`,
                reason: "invalid_value",
                detail: "expected a non-empty success-criterion text",
            });
            return;
        }
        const key = normalizeText(item.criterion);
        const declared = criterionByKey.get(key);
        if (declared === undefined) {
            issues.push({
                field: `${field}.criterion`,
                reason: "unknown_criterion",
                detail: `"${item.criterion}" is not one of the success criteria`,
            });
            return;
        }
        if (seen.has(key)) {
            issues.push({
                field: `${field}.criterion`,
                reason: "duplicate_criterion",
                detail: `"${declared}" is bound more than once`,
            });
            return;
        }
        seen.add(key);
        if (!Array.isArray(item.verifyWith) || item.verifyWith.length === 0) {
            issues.push({
                field: `${field}.verifyWith`,
                reason: "invalid_value",
                detail: "expected a non-empty array of configured command ids",
            });
            return;
        }
        const verifyWith = [];
        for (const commandId of item.verifyWith) {
            if (typeof commandId !== "string" || commandId.trim().length === 0) {
                issues.push({
                    field: `${field}.verifyWith`,
                    reason: "invalid_value",
                    detail: "expected configured command ids",
                });
                continue;
            }
            const name = commandId.trim();
            if (verifyWith.includes(name))
                continue;
            const command = commands.get(name);
            if (!command || !command.enabled ||
                (command.phase !== "after" && command.phase !== "both")) {
                issues.push({
                    field: `${field}.verifyWith`,
                    reason: "unknown_command",
                    detail: `"${name}" is not an enabled after-capable configured command`,
                });
                continue;
            }
            verifyWith.push(name);
            if (command.required !== true) {
                warnings.push(`Bound command "${name}" is not required: a failed observation will ` +
                    "be recorded as contradicted but will not reject the round.");
            }
        }
        if (verifyWith.length === 0)
            return;
        bindings.push({ criterion: declared, verify_with: verifyWith });
    });
    if (issues.length > 0)
        return { issues, warnings };
    return { bindings, issues, warnings };
}
/** Freeze the configuration hash of every bound command at loop start. A later
 *  policy edit changes the live hash, which the evaluator reports as
 *  `insufficient` instead of silently evaluating a different command. */
export function freezeBoundCommandHashes(bindings, policy = getPolicy()) {
    const commands = configuredCommands(policy);
    const hashes = {};
    for (const binding of bindings) {
        for (const commandId of binding.verify_with) {
            const command = commands.get(commandId);
            if (command)
                hashes[commandId] = commandConfigHash(command);
        }
    }
    return hashes;
}
/** The ONE advisory derivation of binding drift: every bound command the
 *  current policy removed, disabled, or reconfigured since its hash was frozen
 *  at loop start. `enabled` is not part of the configuration hash, so
 *  disabling is its own kind rather than invisible. The state file, compile
 *  warnings and `doctor` render this; it is never a gate — the evaluator
 *  labels the affected criteria from each round's own observations. Ordered
 *  by first appearance in the bindings. */
export function boundCommandDrift(bindings, frozenHashes, capability) {
    const commands = new Map(capability.commands.map((command) => [command.commandId, command]));
    const drift = [];
    const seen = new Set();
    for (const binding of bindings ?? []) {
        for (const commandId of binding.verify_with) {
            if (seen.has(commandId))
                continue;
            seen.add(commandId);
            const command = commands.get(commandId);
            const frozen = frozenHashes?.[commandId];
            const kind = !command
                ? "removed"
                : !command.enabled
                    ? "disabled"
                    : frozen !== undefined && frozen !== command.configHash
                        ? "reconfigured"
                        : null;
            if (kind)
                drift.push({ commandId, kind });
        }
    }
    return drift;
}
/** The one sentence every advisory surface renders for a drifted command. */
export function formatBoundCommandDrift(drift) {
    const change = drift.kind === "removed"
        ? "was removed from the policy"
        : drift.kind === "disabled" ? "was disabled" : "was reconfigured";
    return `bound command \`${drift.commandId}\` ${change} after loop start; ` +
        "criteria bound to it read `insufficient` until the frozen configuration " +
        "is restored or the Operator starts a new loop";
}
function driftedSet(value) {
    if (!value)
        return new Set();
    if (value instanceof Set)
        return value;
    return new Set(value.map((item) => item.file));
}
/** Evaluate every Operator binding against ONE round's after observations.
 *
 *  Deterministic labels, no gate:
 *  - `contradicted`: a bound command failed, or its entrypoint changed during
 *    the round;
 *  - `insufficient`: no observation, a reconfigured command (or one with no
 *    frozen hash), an indeterminate status, or an unobservable Git boundary;
 *  - `verified`: every bound command passed under an observable boundary
 *    (`not_applicable` Git still verifies; only `unknown` withholds it).
 *
 *  Every bound criterion is evaluated UNCONDITIONALLY — no Agent claim is
 *  required. */
export function evaluateAcceptance(input) {
    const git = gitDeltaState(input.deltas);
    const drifted = driftedSet(input.drifted);
    const criteria = [];
    for (const binding of input.bindings) {
        const statuses = [];
        const reasons = [];
        for (const commandId of binding.verify_with) {
            const observation = [...input.afterEvidence].reverse().find((item) => item.kind === "command" &&
                item.phase === "after" &&
                item.data.commandId === commandId);
            if (!observation || observation.kind !== "command") {
                statuses.push("insufficient");
                reasons.push(`command "${commandId}" produced no after-phase observation`);
                continue;
            }
            // The start-time freeze is what makes an observation evidence for the
            // binding the Operator declared. A missing frozen hash cannot prove the
            // configuration is unchanged, so it withholds `verified` like a
            // reconfiguration does — never a skipped comparison.
            const declared = input.boundCommandHashes?.[commandId];
            if (!declared) {
                statuses.push("insufficient");
                reasons.push(`command "${commandId}" has no configuration hash frozen at loop ` +
                    "start to compare against");
                continue;
            }
            if (observation.data.configHash !== declared) {
                statuses.push("insufficient");
                reasons.push(`command "${commandId}" was reconfigured after loop start — the ` +
                    "binding no longer names the same configuration");
                continue;
            }
            if (observation.status === "passed") {
                if (git.state === "unknown") {
                    statuses.push("insufficient");
                    reasons.push(`command "${commandId}" passed, but the Git boundary is unobservable`);
                    continue;
                }
                if (!isPassedAfterObservation(observation, git, drifted)) {
                    statuses.push("contradicted");
                    reasons.push(`command "${commandId}" passed but its entrypoint changed during the round`);
                    continue;
                }
                statuses.push("verified");
                continue;
            }
            if (observation.status === "failed") {
                statuses.push("contradicted");
                reasons.push(`command "${commandId}" failed` +
                    (typeof observation.data.exitCode === "number"
                        ? ` (exit ${observation.data.exitCode})`
                        : ""));
                continue;
            }
            statuses.push("insufficient");
            reasons.push(`command "${commandId}" observed ${observation.status}`);
        }
        const status = statuses.includes("contradicted")
            ? "contradicted"
            : statuses.includes("insufficient") ? "insufficient" : "verified";
        criteria.push({
            id: deriveCriterionId(binding.criterion),
            criterion: binding.criterion,
            status,
            commands: [...binding.verify_with],
            reasons: structuredClone([...new Set(status === "verified" ? [] : reasons)]),
        });
    }
    return {
        criteria,
        verifiedCount: criteria.filter((item) => item.status === "verified").length,
        insufficientCount: criteria.filter((item) => item.status === "insufficient").length,
        contradictedCount: criteria.filter((item) => item.status === "contradicted").length,
    };
}
/** The latest committed machine acceptance fact per criterion. The bindings
 *  are immutable, so the most recent posture that carries `acceptance` is the
 *  current fact; a round with no bindings has none. */
export function criterionMachineFacts(rounds) {
    const facts = new Map();
    for (const round of [...rounds].reverse()) {
        const acceptance = round.evidencePosture?.acceptance;
        if (!acceptance)
            continue;
        for (const criterion of acceptance.criteria) {
            facts.set(criterion.id, {
                status: criterion.status,
                round: round.evidencePosture.round,
            });
        }
        break;
    }
    return facts;
}
//# sourceMappingURL=acceptance.js.map