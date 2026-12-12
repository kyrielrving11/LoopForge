/** The read-only history loader.
 *
 * One store read and one decode pass produce the committed-round views, the
 * current branch, its directives, the pending directive and the explicit
 * legacy report. This module owns no state and performs no derivation of its
 * own: it composes the existing read models (`decodeCommittedRecord`,
 * `resolveBranchViews`, `legacyTransactionRounds`) so every consumer sees the
 * same window instead of re-scanning the Vault with its own query pair.
 */
import { decodeCommittedRecord, legacyTransactionRound, resolveBranchViews, } from "./committed-round.js";
import { OperatorAcceptanceConflictError } from "./errors.js";
import { boundaryResolverFor, isVerifiedHistoryEntry, StorageCorruptionError, } from "./loop-store.js";
import { rootBranchId } from "./round-transaction.js";
import { decodeGovernanceEntry, deriveGovernanceProjection, } from "./governance-events.js";
/** Stable canonical text for the immutable operator surface. The field order
 *  is fixed by the protocol shape, so every copy serializes identically. */
export function operatorAcceptanceKey(value) {
    // v4.1.4: the declared bindings are part of the immutable acceptance
    // identity. They are metadata; no frozen command hashes exist.
    return JSON.stringify([
        value.task,
        value.success_criteria,
        value.hard_constraints,
        value.criterion_bindings ?? [],
    ]);
}
const decodeMemos = new WeakMap();
function decodeMemoFor(store, loopId, resolver) {
    let byLoop = decodeMemos.get(store);
    if (!byLoop) {
        byLoop = new Map();
        decodeMemos.set(store, byLoop);
    }
    let memo = byLoop.get(loopId);
    if (!memo) {
        memo = { resolver, facts: new WeakMap() };
        byLoop.set(loopId, memo);
    }
    return memo;
}
function decodeEntry(entry, resolver) {
    const view = decodeCommittedRecord(entry, resolver);
    return {
        view,
        // The decoder has already checked the versioned envelopes on success.
        legacy: view ? null : legacyTransactionRound(entry),
        governance: decodeGovernanceEntry(entry),
        acceptanceKey: view?.operatorAcceptance
            ? operatorAcceptanceKey(view.operatorAcceptance)
            : null,
    };
}
// A decoded view contains fresh arrays and objects in addition to the
// immutable segment. Do not invoke lazy Git or delta getters while freezing.
function freezeFact(value) {
    if (value === null || typeof value !== "object" || Object.isFrozen(value))
        return;
    Object.freeze(value);
    for (const key of Object.keys(value)) {
        freezeFact(Object.getOwnPropertyDescriptor(value, key)?.value);
    }
}
function entryFact(entry, resolver, memo) {
    if (!memo || !isVerifiedHistoryEntry(entry)) {
        return decodeEntry(entry, resolver);
    }
    let fact = memo.facts.get(entry);
    if (!fact) {
        // The lazy getters cache external bytes on first access. Retire the
        // memo before resolving a boundary so the next request must observe
        // replacement, removal or corruption through its own resolver.
        fact = decodeEntry(entry, {
            read(hash) {
                memo.facts.delete(entry);
                return memo.resolver.read(hash);
            },
        });
        freezeFact(fact);
        memo.facts.set(entry, fact);
    }
    return fact;
}
export function emptyCommittedHistory(loopId = "") {
    return {
        loopId,
        entries: [],
        views: [],
        branch: { loopId, branchId: "", rounds: [], directives: [], pendingDirective: null },
        rounds: [],
        directives: [],
        pendingDirective: null,
        legacyRounds: [],
        governanceEvents: [],
        governanceUnavailable: [],
        governance: {
            valid: true,
            invalidReason: null,
            terminal: null,
        },
    };
}
/** Build the read model from an already-loaded flat entry view.
 *
 *  The resolver is attached to every decoded view but NEVER used eagerly: a
 *  consumer that does not ask for a boundary map causes zero object reads.
 *  A direct caller never memoizes; only `loadCommittedHistory` supplies the
 *  per-(store, loopId) decode memory. */
export function buildCommittedHistory(entries, resolver) {
    return buildCommittedHistoryInternal(entries, resolver, undefined);
}
function buildCommittedHistoryInternal(entries, resolver, memo) {
    const copy = [...entries];
    const facts = copy.map((entry) => entryFact(entry, resolver, memo));
    const views = facts
        .map((fact) => fact.view)
        .filter((view) => view !== null);
    const branch = resolveBranchViews(views);
    const loopId = branch.loopId ||
        copy.find((entry) => typeof entry.loop_id === "string" && entry.loop_id.length > 0)?.loop_id ||
        "";
    let acceptance = null;
    let acceptanceKey = null;
    for (const fact of facts) {
        const value = fact.view?.operatorAcceptance;
        if (!value)
            continue;
        const key = fact.acceptanceKey ?? operatorAcceptanceKey(value);
        if (acceptance === null) {
            acceptance = value;
            acceptanceKey = key;
            continue;
        }
        if (acceptanceKey !== key) {
            throw new OperatorAcceptanceConflictError(loopId);
        }
    }
    const governanceEvents = [];
    const governanceUnavailable = [];
    for (const fact of facts) {
        const decoded = fact.governance;
        if (!decoded)
            continue;
        if (decoded.status === "invalid") {
            throw new StorageCorruptionError("invalid_format", `Loop ${loopId}: ${decoded.detail}`);
        }
        if (decoded.status === "unavailable") {
            governanceUnavailable.push({
                eventId: decoded.eventId,
                schemaVersion: decoded.schemaVersion,
            });
            continue;
        }
        governanceEvents.push(decoded.event);
    }
    governanceEvents.sort((left, right) => left.eventSequence - right.eventSequence);
    const root = loopId ? rootBranchId(loopId) : "";
    const activeBranchId = branch.branchId || root;
    const knownBranchIds = new Set();
    if (root)
        knownBranchIds.add(root);
    if (activeBranchId)
        knownBranchIds.add(activeBranchId);
    for (const view of views) {
        knownBranchIds.add(view.branchId ?? root);
        if (view.recovery)
            knownBranchIds.add(view.recovery.transaction_id);
    }
    const lastCommitted = branch.rounds.at(-1) ?? null;
    const committedStopReason = lastCommitted?.result?.stopReason ?? null;
    const governance = deriveGovernanceProjection(governanceEvents, {
        knownBranchIds,
        committedStopReason,
        hasUnavailable: governanceUnavailable.length > 0,
    });
    return {
        loopId,
        entries: copy,
        views,
        branch,
        rounds: branch.rounds,
        directives: branch.directives,
        pendingDirective: branch.pendingDirective,
        legacyRounds: facts
            .map((fact) => fact.legacy)
            .filter((round) => round !== null)
            .sort((left, right) => left.round - right.round),
        governanceEvents,
        governanceUnavailable,
        governance,
    };
}
/** The rejection decision for a held attempt, including any later attempt on
 *  the same round (a stale session document must not resubmit it). */
export function governanceRejectionAtOrAfterAttempt(history, branchId, round, attempt) {
    const matches = history.governanceEvents.filter((event) => event.kind === "enforcement_rejected" &&
        event.branchId === branchId &&
        event.round === round &&
        event.attempt >= attempt);
    return matches.length > 0 ? matches[matches.length - 1] : null;
}
export function resolveTerminalCause(history) {
    if (history.governance.terminal) {
        return {
            source: "governance",
            event: history.governanceEvents.find((event) => event.eventId === history.governance.terminal.eventId),
            reason: history.governance.terminal.stopReason,
        };
    }
    const stop = [...history.rounds].reverse().find((view) => view.result?.stopReason !== undefined && view.result?.stopReason !== null);
    return stop
        ? {
            source: "committed_round",
            view: stop,
            reason: stop.result.stopReason,
        }
        : null;
}
/** The one Vault read used by the runtime's read paths.
 *
 *  `verify: true` bypasses the process segment cache and fully validates every
 *  referenced segment: the callers are crash recovery, lease takeover, a full
 *  audit and the destructive-recovery preflight. An ordinary next/dream/status
 *  read trusts the fingerprinted cache. */
export function loadCommittedHistory(store, loopId, opts = {}) {
    const resolver = boundaryResolverFor(store, loopId);
    return buildCommittedHistoryInternal(store.listEntries(loopId, opts), resolver, decodeMemoFor(store, loopId, resolver));
}
/** The compile window: current-branch evaluation rounds below `currentRound`.
 *  This is the same rule as `derivationRounds(entries, currentRound)`, but it
 *  reads the branch already resolved by the loader instead of decoding the
 *  entries again. */
export function historyWindow(history, currentRound = Number.POSITIVE_INFINITY) {
    return history.rounds.filter((view) => view.round < currentRound);
}
//# sourceMappingURL=history.js.map