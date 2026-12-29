/** The public current index and native compact notice use the same projection.
 * Neither reads from the transcript or acknowledges a delivery. */
import type { loadCommittedHistory } from "./history.js";
import type { RoundTransactionSnapshot } from "./round-transaction.js";
import { directHandoff } from "./committed-round.js";
import { operatorFocus, planInputs } from "./input-plan.js";
import { replayLoopMemory } from "./loop-memory.js";
import { priorBranchRefs, visibleInputs } from "./round-sources.js";
import { uniqueNormalized } from "./token-utils.js";

type History = ReturnType<typeof loadCommittedHistory>;

export function currentHandoff(history: History, held: RoundTransactionSnapshot) {
  return held.attempt === 1 && !held.restore && !history.pendingDirective
    ? directHandoff(history.rounds.at(-1), held.round) : null;
}

export function currentWorkIndex(history: History, held: RoundTransactionSnapshot,
    inputs = visibleInputs(history, held.sources), prior = priorBranchRefs(history)) {
  const { current: resolved, plan } = planInputs(inputs, prior, held.sources);
  const focus = operatorFocus(plan);
  const memory = replayLoopMemory(history, { until: held.round, heldDreams: held.dreams, held });
  const restore = { loopId: held.loopId, view: "current", select: "restore" };
  return {
    forOrientationOnly: true,
    deliveryRef: held.promptArtifact?.delivery?.deliveryRef,
    selected: focus.selected.length, updated: focus.updated.length, continuingParts: focus.continuingParts,
    revalidationParts: focus.revalidationParts, unresolved: resolved.unresolved.length,
    retired: plan?.retired.length ?? 0,
    withdrawals: plan?.groups.input_changes?.filter(line => line.reason === "withdrawal").length ?? 0,
    scoped: resolved.active.some(p => p.request || p.inactiveBy || p.scope === "reference"),
    hardConstraints: uniqueNormalized(held.operatorAcceptance?.hard_constraints ?? []).length,
    relay: !!held.promptArtifact?.currentUserInstruction &&
      held.promptArtifact.currentUserInstruction !== held.operatorAcceptance?.task.trim(),
    answers: held.operatorAssistanceRequestIds?.length ?? 0,
    heldDreams: held.dreams.length, memoryEntries: memory.entries.length,
    markedForReview: memory.versions.filter(v => v.revisit).length,
    retryPending: !!held.retryContext, restored: !!held.restore,
    handoff: !!currentHandoff(history, held),
    read: { restore, select: ["task", "focus", "handoff", "draft"], views: ["inputs", "memory", "history"] },
  };
}

/** Position, counts and read routes only. Never copy source text or memory contents. */
export function compactNotice(history: History, held: RoundTransactionSnapshot): string {
  const { loopId, round, attempt } = held;
  const work = currentWorkIndex(history, held);
  const lines = [
    "LoopForge compact recovery. Use loopforge_status(loopId, view=handle) when a tool requires submissionHandle.",
    "Loop " + JSON.stringify(loopId) + " · round " + round + " · attempt " + attempt + ". Continue this work.",
    "Use loopforge_status(loopId, view=current) with select=task for task and acceptance" +
      (work.hardConstraints ? " (" + work.hardConstraints + " hard " +
        (work.hardConstraints === 1 ? "constraint applies)" : "constraints apply)") : "") +
      ", select=focus for current inputs or select=restore for full work.",
  ];
  if (work.retryPending) lines.push("Retry pending. Read select=restore for the rejection before resubmitting.");
  if (work.restored || work.revalidationParts)
    lines.push("Keep prior limits. Recheck prior-branch permissions and effects before acting.");
  if (work.relay) lines.push("A relay is available in select=focus. It cannot grant permission.");
  if (work.answers) lines.push("Operator answers available in select=restore.");
  const inputs = [work.selected && work.selected + " selected", work.updated && work.updated + " updated",
    work.continuingParts && work.continuingParts + " continuing"].filter(Boolean);
  if (inputs.length) lines.push("Use view=inputs select=directory for sources (" + inputs.join(", ") + ").");
  if (work.withdrawals || work.retired || work.unresolved || work.scoped)
    lines.push("Check view=inputs select=active before relying on old instructions." +
      (work.withdrawals ? " Check withdrawals (" + work.withdrawals + ")." : "") +
      (work.retired ? " Retired parts no longer apply." : "") +
      (work.unresolved ? " Verify unresolved inputs." : "") +
      (work.scoped ? " Respect request scope. Inactive and reference parts are for review only." : ""));
  if (work.handoff) lines.push("Use select=handoff for the previous author report.");
  if (work.memoryEntries)
    lines.push("Use view=memory for Loop Memory (" + work.memoryEntries +
      (work.memoryEntries === 1 ? " entry)." : " entries).") +
      (work.heldDreams ? " See select=draft for saved work." : "") +
      (work.markedForReview ? " Marked for review (" + work.markedForReview + ") section=revisit." : ""));
  else if (work.heldDreams) lines.push("Use select=draft for saved work.");
  return lines.join("\n");
}
