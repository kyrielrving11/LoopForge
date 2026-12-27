import type { CommittedRoundView } from "./committed-round.js";
import type { CommittedHistory } from "./history.js";
import type { HistoryFilter } from "./protocol.js";
import { gitRoundFacts } from "./git-facts.js";
import { isRecord } from "./token-utils.js";

/** Shared by the MCP schema, CLI and runtime validator. */
export const HISTORY_FIELDS = {
  transactionId: "Evaluation or rollback",
  checkpointId: "Before/mid, rollback target or backup (lookup only)",
  memoryId: "Explicit entry, display or watch target, including Dream",
  commandId: "After-phase observation, including failures",
  filePath: "Workspace-relative Git delta path",
} satisfies Record<keyof HistoryFilter, string>;

// TypeScript optional properties alone cannot express a closed, nonempty
// filter. Publish the same wire constraints to MCP and the protocol generator.
const nonblank = /\S/;
export const HISTORY_FILTER_SCHEMA = {
  type: "object" as const,
  minProperties: 1,
  additionalProperties: false,
  properties: Object.fromEntries(Object.entries(HISTORY_FIELDS).map(([key, description]) =>
    [key, { type: "string", pattern: nonblank.source, description }])),
};

export class HistoryFilterError extends Error {}

export function parseHistoryFilter(value: unknown): HistoryFilter | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value) || Object.keys(value).length < HISTORY_FILTER_SCHEMA.minProperties) {
    throw new HistoryFilterError("filter must contain at least one exact field");
  }
  for (const [key, item] of Object.entries(value)) {
    if (!Object.hasOwn(HISTORY_FIELDS, key) || typeof item !== "string" || !nonblank.test(item)) {
      throw new HistoryFilterError(`invalid filter field ${key}, expected a known field and nonempty string`);
    }
  }
  return { ...value };
}

function matchesIds(view: CommittedRoundView, filter: HistoryFilter): boolean {
  const { transactionId, checkpointId, memoryId, commandId } = filter;
  if (transactionId && view.transactionId !== transactionId) return false;
  if (checkpointId && view.beforeCheckpoint?.checkpointId !== checkpointId &&
      view.recovery?.target.checkpoint_id !== checkpointId &&
      view.recovery?.backup.checkpointId !== checkpointId &&
      !view.checkpoints.some(ref => ref.checkpointId === checkpointId)) return false;
  // The posture caps its display list. Match the full committed observations
  // without recomputing or changing that posture.
  if (commandId && !view.afterEvidence.some(observation =>
    observation.kind === "command" && observation.data.commandId === commandId)) return false;
  if (memoryId && ![...view.dreams, view.evaluation?.memory_patch, view.recovery?.memory_patch]
      .some(patch => patch?.upsert?.some(item => item.id === memoryId) ||
        patch?.remove?.includes(memoryId) || patch?.expand?.includes(memoryId) ||
        patch?.revisit?.some(m => m.memoryId === memoryId) ||
        patch?.opening?.items.some(i => i.kind === "memory" && i.memoryId === memoryId) ||
        patch?.shelve?.includes(memoryId) || patch?.show_next?.includes(memoryId) ||
        patch?.watch?.some(w => (w.op === "bind" && w.memoryId === memoryId) ||
          (w.op === "transfer" && w.to === memoryId)))) return false;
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
