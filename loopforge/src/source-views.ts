/** 4.2.0 source reads. No lease, session reconstruction, commands or writes.
 * The caller supplies an already selected local Vault and loop. */
import { createHash } from "node:crypto";
import { boundaryResolverFor, type LoopStore } from "./loop-store.js";
import { loadCommittedHistory, resolveTerminalCause } from "./history.js";
import { replayLoopMemory } from "./loop-memory.js";
import { parseRoundTransactionSnapshot, rootBranchId } from "./round-transaction.js";
import { beforeRef, resolveInputs, visibleInputs } from "./round-sources.js";
import type { MachineObservation, LoopMemoryPatch, RoundSources } from "./protocol.js";

export type SourceView = "current" | "inputs" | "memory" | "history";
export interface SourceQuery {
  select?: "active" | "read";
  refs?: string[];
  memoryId?: string;
  round?: number;
}

function observation(ref: string, o: MachineObservation) {
  return { ref, providerId: o.providerId, kind: o.kind, phase: o.phase,
    startedAt: o.startedAt, finishedAt: o.finishedAt, status: o.status,
    ...(o.kind === "command" ? { commandId: o.data.commandId, exitCode: o.data.exitCode,
      configHash: o.data.configHash, truncated: o.data.truncated } : {}) };
}

function versions(sources: RoundSources, dreams: LoopMemoryPatch[], before: MachineObservation[],
    held: boolean, memoryId?: string) {
  return sources.dreamBasis.flatMap(({dreamIndex, refs}) => {
    const upserts = dreams[dreamIndex]?.upsert ?? [];
    return upserts.filter(entry => memoryId === undefined || memoryId === entry.id).map(entry => ({
      heldId: sources.heldId, dreamIndex, held, entry,
      basis: refs.map(ref => {
        const input = sources.inputs.find(i => i.localRef === ref);
        if (input) return { ref, kind: "input" };
        const index = before.findIndex((_, i) => beforeRef(sources, i) === ref);
        return observation(ref, before[index]!);
      }),
    }));
  });
}

const invalid = { error: "invalid_argument", errorMessage: "Invalid source query for this view." };
const unavailable = { error: "source_unavailable", errorMessage: "Requested material is unavailable." };

export function readSourceView(store: LoopStore, loopId: string, view: SourceView,
    query: SourceQuery = {}): Record<string, unknown> {
  const { select, refs, memoryId, round } = query;
  if (!loopId || !["current", "inputs", "memory", "history"].includes(view) ||
      (select !== undefined && (view !== "inputs" || !["active", "read"].includes(select))) ||
      (refs !== undefined && (select !== "read" || !Array.isArray(refs) ||
        !refs.length || !refs.every(r => typeof r === "string" && r.length))) ||
      (select === "read" && !refs) ||
      (memoryId !== undefined && (view !== "memory" || typeof memoryId !== "string" || !memoryId)) ||
      (round !== undefined && (view !== "history" || !Number.isSafeInteger(round) || round < 1))) {
    return invalid;
  }
  const history = loadCommittedHistory(store, loopId);
  if (history.legacyRounds.length) return { error: "legacy_history" };
  if (!history.governance.valid || history.loopId !== loopId ||
      history.rounds.some(r => r.loopId !== loopId)) return unavailable;
  const session = history.entries.find(e => e.task_type === "session_state" && e.loop_id === loopId);
  const lineage = session?.loop_lineage as Record<string, unknown> | undefined;
  const raw = lineage?.round_snapshot;
  const snapshot = raw == null ? null :
    parseRoundTransactionSnapshot(raw, boundaryResolverFor(store, loopId));
  if (raw != null && (!snapshot || snapshot.loopId !== loopId)) return unavailable;
  const terminal = resolveTerminalCause(history);
  const branchId = history.branch.branchId || rootBranchId(loopId);
  // A session may lag its commit. Never fold a committed Dream a second time
  // or follow a held snapshot back onto an abandoned branch.
  const last = history.rounds.at(-1);
  const pending = snapshot && snapshot.branchId === branchId &&
    snapshot.kind === "evaluation" && snapshot.round > (last?.round ?? 0) &&
    snapshot.round === lineage?.current_round ? snapshot : null;
  const cancelled = terminal?.source === "governance" && terminal.event.kind === "cancelled"
    ? terminal.event : null;
  const sealed = cancelled && pending && cancelled.transactionId === pending.transactionId &&
    cancelled.branchId === pending.branchId && cancelled.round === pending.round &&
    cancelled.attempt === pending.attempt && cancelled.sessionId === lineage?.session_id;
  if (cancelled?.transactionId && !sealed &&
      !history.views.some(v => v.transactionId === cancelled.transactionId)) return unavailable;
  const held = terminal ? null : pending;
  const inputs = visibleInputs(history, (sealed ? pending : held)?.sources);
  const viewRef = createHash("sha256").update(JSON.stringify([loopId, branchId,
    last?.transactionId, pending?.transactionId, lineage?.status, history.governanceEvents.at(-1)?.eventId,
  ])).digest("hex");
  const common = { view, loopId, branchId, viewRef, version: 1, scope: "visible_branch" };
  if (view === "inputs") {
    if (refs) {
      const byRef = new Map(inputs.map(i => [i.localRef, i]));
      if (!refs.every(ref => byRef.has(ref))) return unavailable;
      return { ...common, inputs: refs.map(ref => byRef.get(ref)!) };
    }
    return { ...common, ...resolveInputs(inputs), sealed: !!sealed,
      ...(select === "active" ? {} : { inputs }) };
  }
  if (view === "history") {
    const selected = history.rounds.filter(r => round === undefined || round === r.round);
    return { ...common, rounds: selected.map(r => ({
      round: r.round, heldId: r.sources?.heldId, attempt: r.attempt,
      transactionId: r.transactionId, inputs: r.sources?.inputs.map(i => i.localRef) ?? [],
      report: r.evaluation?.output_summary ?? null, outcome: r.agentOutcome,
      observations: [...r.beforeEvidence, ...r.afterEvidence].map((o, i) =>
        observation(i < r.beforeEvidence.length ? beforeRef(r.sources!, i) :
          r.sources!.heldId + "/after/" + (i - r.beforeEvidence.length), o)),
    })) };
  }
  if (view === "memory") {
    const memory = replayLoopMemory(history, held
      ? { until: held.round, heldDreams: held.dreams } : {});
    const entries = memory.entries.filter(e => memoryId === undefined || memoryId === e.id);
    const linkedVersions = history.rounds.flatMap(r =>
      versions(r.sources!, r.dreams, r.beforeEvidence, false, memoryId));
    if (held) linkedVersions.push(...versions(held.sources, held.dreams, held.beforeEvidence, true, memoryId));
    return { ...common, entries, linkedVersions };
  }
  return { ...common, status: terminal ? "stopped" : lineage?.status ?? "unknown",
    heldId: held?.sources.heldId ?? null, round: held?.round ?? last?.round ?? lineage?.current_round ?? 1,
    attempt: held?.attempt ?? null, committedThrough: last?.round ?? 0,
    inputCount: inputs.length, ...resolveInputs(inputs),
    observations: held?.beforeEvidence.map((o, i) => observation(beforeRef(held.sources, i), o)) ?? [] };
}
