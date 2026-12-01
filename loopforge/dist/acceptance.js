/** v4.1.1 / v4.1.4 — Operator-declared criterion bindings.
 *
 *  The Operator declares, once at loop start, which success criteria are
 *  verified with which configured after-capable commands. LoopForge validates
 *  the declaration and stores it as immutable METADATA on the acceptance
 *  surface; it renders `verify_with` beside the criterion.
 *
 *  v4.1.4: LoopForge does not evaluate the bindings per round, does not label
 *  criteria, does not reject or terminate on them and does not derive the stop
 *  reason from them. Strictness comes only from the existing `required: true`
 *  command rule in the round gate. A criterion without a binding stays an
 *  Agent claim.
 */
import { getPolicy, normalizeCommandConfig } from "./policy.js";
import { normalizeText } from "./token-utils.js";
/** The Operator may bind at most this many criteria. Code constant — a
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
    if (raw === undefined)
        return { issues };
    if (!Array.isArray(raw)) {
        issues.push({
            field: "criterionBindings",
            reason: "invalid_value",
            detail: "expected an array of { criterion, verifyWith } objects",
        });
        return { issues };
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
        }
        if (verifyWith.length === 0)
            return;
        bindings.push({ criterion: declared, verify_with: verifyWith });
    });
    if (issues.length > 0)
        return { issues };
    return { bindings, issues };
}
//# sourceMappingURL=acceptance.js.map