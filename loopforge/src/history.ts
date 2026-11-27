/** The read-only history loader.
 *
 * One store read and one decode pass produce the committed-round views, the
 * current branch, its directives, the pending directive and the explicit
 * legacy report. This module owns no state and performs no derivation of its
 * own: it composes the existing read models (`decodeCommittedRecord`,
 * `resolveBranchViews`, `legacyTransactionRounds`) so every consumer sees the
 * same window instead of re-scanning the Vault with its own query pair.
 */

import {
  decodeCommittedRecord,
  legacyTransactionRounds,
  resolveBranchViews,
  type BranchView,
  type CommittedRoundView,
  type LegacyRound,
} from "./committed-round.js";
import { OperatorAcceptanceConflictError } from "./errors.js";
import {
  boundaryResolverFor,
  StorageCorruptionError,
  type LoopStore,
  type VaultEntry,
} from "./loop-store.js";
import type { BoundaryResolver } from "./workspace-boundary.js";
import type {
  EnforcementRejectedEvent,
  GovernanceEvent,
  OperatorAcceptance,
  StopReason,
} from "./protocol.js";
import { rootBranchId } from "./round-transaction.js";
import {
  decodeGovernanceEntry,
  deriveGovernanceProjection,
  type GovernanceProjection,
} from "./governance-events.js";

/** Stable canonical text for the immutable operator surface. The field order
 *  is fixed by the protocol shape, so every copy serializes identically. */
export function operatorAcceptanceKey(value: OperatorAcceptance): string {
  // v4.1.1: the bindings and frozen hashes are part of the immutable
  // acceptance identity. The hash map is sorted so its key order cannot
  // produce a false conflict.
  return JSON.stringify([
    value.task,
    value.success_criteria,
    value.hard_constraints,
    value.criterion_bindings ?? [],
    Object.entries(value.bound_command_hashes ?? {})
      .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0),
  ]);
}

export interface CommittedHistory {
  loopId: string;
  /** The flat entry view this history was built from (session, feedback,
   *  rollback directives, gate records). Read-only. */
  entries: VaultEntry[];
  /** Decoded evaluation + rollback records. */
  views: CommittedRoundView[];
  branch: BranchView;
  /** Current-branch evaluation rounds, ascending. */
  rounds: CommittedRoundView[];
  /** Committed rollback directives on the current branch chain. */
  directives: CommittedRoundView[];
  /** The last directive whose child branch has no evaluation commit yet. */
  pendingDirective: CommittedRoundView | null;
  /** Rounds whose persisted envelope is an unsupported schema. They are NOT
   *  history; the explicit list makes the loss visible. */
  legacyRounds: LegacyRound[];
  /** Committed loop-level decisions, ordered by eventSequence. Not rounds. */
  governanceEvents: GovernanceEvent[];
  /** Governance documents this runtime cannot read. Reported, never ignored. */
  governanceUnavailable: Array<{ eventId: string; schemaVersion: number }>;
  /** The ONE derived terminal cause and rejection streak. */
  governance: GovernanceProjection;
}

export function emptyCommittedHistory(loopId = ""): CommittedHistory {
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
      rejection: { checkId: null, consecutive: 0, lastEventId: null },
    },
  };
}

/** Build the read model from an already-loaded flat entry view.
 *
 *  The resolver is attached to every decoded view but NEVER used eagerly: a
 *  consumer that does not ask for a boundary map causes zero object reads. */
export function buildCommittedHistory(
  entries: ReadonlyArray<VaultEntry>,
  resolver?: BoundaryResolver,
): CommittedHistory {
  const copy = [...entries];
  const views = copy
    .map((entry) => decodeCommittedRecord(entry, resolver))
    .filter((view): view is CommittedRoundView => view !== null);
  const branch = resolveBranchViews(views);
  const loopId = branch.loopId ||
    copy.find((entry) =>
      typeof entry.loop_id === "string" && entry.loop_id.length > 0,
    )?.loop_id ||
    "";
  let acceptance: OperatorAcceptance | null = null;
  for (const view of views) {
    if (!view.operatorAcceptance) continue;
    if (acceptance === null) {
      acceptance = view.operatorAcceptance;
      continue;
    }
    if (operatorAcceptanceKey(acceptance) !== operatorAcceptanceKey(view.operatorAcceptance)) {
      throw new OperatorAcceptanceConflictError(loopId);
    }
  }
  const governanceEvents: GovernanceEvent[] = [];
  const governanceUnavailable: Array<{ eventId: string; schemaVersion: number }> = [];
  for (const entry of copy) {
    const decoded = decodeGovernanceEntry(entry);
    if (!decoded) continue;
    if (decoded.status === "invalid") {
      throw new StorageCorruptionError(
        "invalid_format",
        `Loop ${loopId}: ${decoded.detail}`,
      );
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
  const knownBranchIds = new Set<string>();
  if (root) knownBranchIds.add(root);
  if (activeBranchId) knownBranchIds.add(activeBranchId);
  for (const view of views) {
    knownBranchIds.add(view.branchId ?? root);
    if (view.recovery) knownBranchIds.add(view.recovery.transaction_id);
  }
  const lastCommitted = branch.rounds.at(-1) ?? null;
  const committedStopReason: StopReason | null =
    lastCommitted?.result?.stopReason ?? null;
  const governance = deriveGovernanceProjection(governanceEvents, {
    activeBranchId,
    knownBranchIds,
    lastCommitted: lastCommitted
      ? { round: lastCommitted.round, attempt: lastCommitted.attempt }
      : null,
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
    legacyRounds: legacyTransactionRounds(copy),
    governanceEvents,
    governanceUnavailable,
    governance,
  };
}

/** The rejection decision for a held attempt, including any later attempt on
 *  the same round (a stale session document must not resubmit it). */
export function governanceRejectionAtOrAfterAttempt(
  history: CommittedHistory,
  branchId: string,
  round: number,
  attempt: number,
): EnforcementRejectedEvent | null {
  const matches = history.governanceEvents.filter(
    (event): event is EnforcementRejectedEvent =>
      event.kind === "enforcement_rejected" &&
      event.branchId === branchId &&
      event.round === round &&
      event.attempt >= attempt);
  return matches.length > 0 ? matches[matches.length - 1]! : null;
}

/** The ONE terminal cause: a committed governance terminal event, otherwise
 *  the last committed stop round on the active branch. */
export type TerminalCause =
  | { source: "governance"; event: GovernanceEvent; reason: StopReason }
  | { source: "committed_round"; view: CommittedRoundView; reason: StopReason }
  | null;

export function resolveTerminalCause(history: CommittedHistory): TerminalCause {
  if (history.governance.terminal) {
    return {
      source: "governance",
      event: history.governanceEvents.find((event) =>
        event.eventId === history.governance.terminal!.eventId)!,
      reason: history.governance.terminal.stopReason,
    };
  }
  const stop = [...history.rounds].reverse().find((view) =>
    view.result?.stopReason !== undefined && view.result?.stopReason !== null);
  return stop
    ? {
        source: "committed_round",
        view: stop,
        reason: stop.result!.stopReason as StopReason,
      }
    : null;
}

/** The one Vault read used by the runtime's read paths. */
export function loadCommittedHistory(
  store: LoopStore,
  loopId: string,
): CommittedHistory {
  return buildCommittedHistory(
    store.listEntries(loopId),
    boundaryResolverFor(store, loopId),
  );
}

/** The compile window: current-branch evaluation rounds below `currentRound`.
 *  This is the same rule as `derivationRounds(entries, currentRound)`, but it
 *  reads the branch already resolved by the loader instead of decoding the
 *  entries again. */
export function historyWindow(
  history: CommittedHistory,
  currentRound: number = Number.POSITIVE_INFINITY,
): CommittedRoundView[] {
  return history.rounds.filter((view) => view.round < currentRound);
}
