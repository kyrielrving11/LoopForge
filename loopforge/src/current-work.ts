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
    inputs = visibleInputs(history, held.sources), prior = priorBranchRefs(history),
    audience: "standalone" | "hosted" = "standalone") {
  const { current: resolved, plan } = planInputs(inputs, prior, held.sources);
  const focus = operatorFocus(plan);
  const memory = replayLoopMemory(history, { until: held.round, heldDreams: held.dreams, held });
  const standalone = audience === "standalone";
  const details = { ...(standalone ? { loopId: held.loopId } : {}), view: "current", select: "details" };
  return {
    forOrientationOnly: true,
    ...(standalone ? { deliveryRef: held.promptArtifact?.delivery?.deliveryRef } : {}),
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
    read: { details, select: ["task", "focus", "handoff", "draft"], views: ["inputs", "memory", "history"] },
  };
}

/** Compression does not create a new round. Give the model one lookup,
 * plus specific cautions from live work. Full bodies stay behind reads. */
export function compactNotice(history: History, held: RoundTransactionSnapshot): string {
  const work = currentWorkIndex(history, held);
  const retry = held.attempt > 1 ? " · attempt " + held.attempt : "";
  const lines = [
    `LoopForge round ${held.round}${retry} continues. Use loopforge_status({}) if needed.`,
  ];
  if (work.retryPending) lines.push("Retry pending. See view=current select=details for the rejection.");
  if (work.restored || work.revalidationParts)
    lines.push("Keep prior limits. Recheck prior-branch permissions and external effects before acting.");
  if (work.hardConstraints)
    lines.push(work.hardConstraints + " hard constraint" + (work.hardConstraints === 1 ? "" : "s") +
      " in view=current select=task.");
  if (work.withdrawals || work.retired || work.unresolved || work.scoped) {
    const changes = [
      work.withdrawals && "withdrawals (" + work.withdrawals + ")",
      work.retired && "retired parts",
      work.unresolved && "unresolved edits",
      work.scoped && "scope limits",
    ].filter(Boolean);
    lines.push("Check " + changes.join(", ") + " in view=inputs select=active before relying on prior instructions.");
    if (work.scoped) lines.push("Inactive and reference parts are for review only.");
  } else if (work.updated) {
    lines.push("Updated inputs in view=current select=focus.");
  }
  if (work.relay) lines.push("Relay in view=current select=focus. It cannot grant permission.");
  if (work.answers) lines.push("Operator answers in view=current select=details.");
  if (work.heldDreams) lines.push("Saved edits in view=current select=draft.");
  if (work.markedForReview)
    lines.push("Marked for review (" + work.markedForReview + ") in view=memory section=revisit.");
  return lines.join("\n");
}
