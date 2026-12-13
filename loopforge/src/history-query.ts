import type { CommittedRoundView } from "./committed-round.js";
import type { CommittedHistory } from "./history.js";
import type { HistoryFilter } from "./protocol.js";
import { gitRoundFacts } from "./git-facts.js";
import { isRecord } from "./token-utils.js";

/** Shared by the MCP schema, CLI and runtime validator. */
export const HISTORY_FIELDS = {
  transactionId: "Committed evaluation or rollback transaction ID",
  checkpointId: "Checkpoint reference or rollback target ID",
  memoryId: "Loop Memory ID explicitly upserted or removed, including dreams",
  criterionId: "Criterion ID in an Agent claim",
  commandId: "Exact command ID in committed after-phase observations, including failures",
  filePath: "Exact workspace-relative path in the observed Git delta",
} satisfies Record<keyof HistoryFilter, string>;

export class HistoryFilterError extends Error {}

export function parseHistoryFilter(value: unknown): HistoryFilter | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value) || !Object.keys(value).length) {
    throw new HistoryFilterError("filter must contain at least one exact field");
  }
  for (const [key, item] of Object.entries(value)) {
    if (!Object.hasOwn(HISTORY_FIELDS, key) || typeof item !== "string" || !item.trim()) {
      throw new HistoryFilterError(`invalid filter field ${key}, expected a known field and nonempty string`);
    }
  }
  return { ...value };
}

function matchesIds(view: CommittedRoundView, filter: HistoryFilter): boolean {
  const { transactionId, checkpointId, memoryId, commandId, criterionId } = filter;
  if (transactionId && view.transactionId !== transactionId) return false;
  if (checkpointId && view.beforeCheckpoint?.checkpointId !== checkpointId &&
      view.recovery?.target.checkpoint_id !== checkpointId &&
      !view.checkpoints.some(ref => ref.checkpointId === checkpointId)) return false;
  // The posture caps its display list. Match the full committed observations
  // without recomputing or changing that posture.
  if (commandId && !view.afterEvidence.some(observation =>
    observation.kind === "command" && observation.data.commandId === commandId)) return false;
  if (criterionId && !view.claims?.some(claim => claim.id === criterionId)) return false;
  if (memoryId && ![...view.dreams, view.evaluation?.memory_patch, view.recovery?.memory_patch]
      .some(patch => patch?.upsert?.some(item => item.id === memoryId) ||
        patch?.remove?.includes(memoryId))) return false;
  return true;
}

/** Filter before paging or display clipping. Never inspect abandoned branches,
 *  expand a memory view, re-run a command or consult the current workspace. */
export function selectHistory(history: CommittedHistory, filter?: HistoryFilter, round?: number) {
  const exact = parseHistoryFilter(filter);
  let unknown = 0;
  let notApplicable = 0;
  const matches = (view: CommittedRoundView) => {
    if (round !== undefined && view.round !== round) return false;
    if (!exact) return true;
    if (!matchesIds(view, exact)) return false;
    if (!exact.filePath) return true;
    if (view.kind !== "evaluation") return false;
    const git = gitRoundFacts(view.observationDelta);
    if (git.state === "unknown") unknown++;
    if (git.state === "not_applicable") notApplicable++;
    return git.changedFiles?.includes(exact.filePath) === true;
  };
  const rounds = history.rounds.filter(matches);
  const directives = history.directives.filter(matches);
  const query = exact ? {
    filter: exact,
    matchedEvaluations: rounds.length,
    matchedDirectives: directives.length,
    ...(exact.filePath ? { gitCoverage: { unknown, notApplicable } } : {}),
  } : undefined;
  return { rounds, directives, query };
}

export type HistoryQuerySummary = NonNullable<ReturnType<typeof selectHistory>["query"]>;

/** Redos reuse round numbers. Only the selected artifacts identify which
 *  assistance requests actually reached these transactions. */
export function selectedRequestIds(views: readonly CommittedRoundView[]): Set<string> {
  return new Set(views.flatMap(view => view.promptArtifact?.operatorAssistanceRequestIds ?? []));
}
