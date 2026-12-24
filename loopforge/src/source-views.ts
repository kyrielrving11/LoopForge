/** 4.2.0 source reads. No lease, session reconstruction, commands or writes.
 * The caller supplies an already selected local Vault and loop. */
import { createHash } from "node:crypto";
import { boundaryResolverFor, type LoopStore } from "./loop-store.js";
import { loadCommittedHistory, resolveTerminalCause } from "./history.js";
import { parseRoundTransactionSnapshot, rootBranchId } from "./round-transaction.js";
import { beforeRef, resolveInputs, visibleInputs } from "./round-sources.js";
import { parseHistoryFilter, selectHistory } from "./history-query.js";
import { memorySelectors, queryMemory, validMemoryQuery, type MemoryQuery } from "./memory-query.js";
import { readPage } from "./read-page.js";
import type { MachineObservation, HistoryFilter, RoundSources } from "./protocol.js";

export type SourceView = "current" | "inputs" | "memory" | "history";
export interface SourceQuery extends MemoryQuery {
  select?: "active" | "read";
  refs?: string[];
  round?: number;
  filter?: HistoryFilter;
  pageSize?: number;
  cursor?: string;
}

function observation(ref: string, o: MachineObservation) {
  return { ref, providerId: o.providerId, kind: o.kind, phase: o.phase,
    startedAt: o.startedAt, finishedAt: o.finishedAt, status: o.status,
    ...(o.kind === "command" ? { commandId: o.data.commandId, exitCode: o.data.exitCode,
      configHash: o.data.configHash, truncated: o.data.truncated } : {}) };
}

function observations(s: RoundSources, before: MachineObservation[], after: MachineObservation[] = []) {
  return [...before, ...after].map((o, i) => observation(i < before.length
    ? beforeRef(s, i) : s.heldId + "/after/" + (i - before.length), o));
}

const invalid = { error: "invalid_argument", errorMessage: "Invalid source query for this view." };
const unavailable = { error: "source_unavailable", errorMessage: "Requested material is unavailable." };

export function readSourceView(store: LoopStore, loopId: string, view: SourceView,
    query: SourceQuery = {}): Record<string, unknown> {
  if (!loopId || !["current", "inputs", "memory", "history"].includes(view) ||
      !query || typeof query !== "object" || Array.isArray(query)) return invalid;
  const { select, refs, round, filter, pageSize } = query;
  const keys = view === "memory" ? memorySelectors : view === "inputs" ? ["select", "refs"]
    : view === "history" ? ["round", "filter", "refs"] : [];
  if (Object.keys(query).some(k => !["cursor", "pageSize", ...keys].includes(k)) ||
      (pageSize !== undefined && (!Number.isSafeInteger(pageSize) || pageSize < 1)) ||
      (view === "memory" && !validMemoryQuery(query)) ||
      (select !== undefined && !["active", "read"].includes(select)) ||
      (refs !== undefined && (!Array.isArray(refs) || !refs.length ||
        !refs.every(r => typeof r === "string" && r.length))) ||
      (view === "inputs" && (select === "read") !== !!refs) ||
      (view === "history" && refs && (filter || round !== undefined)) ||
      (round !== undefined && (!Number.isSafeInteger(round) || round < 1))) return invalid;
  try { parseHistoryFilter(filter); } catch { return invalid; }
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
  const snapshotRef = createHash("sha256").update(JSON.stringify([loopId, branchId,
    last?.transactionId, pending?.transactionId, lineage?.status, history.governanceEvents.at(-1)?.eventId,
    pending?.promptArtifact?.stateHash, pending?.attempt, pending?.phase,
  ])).digest("hex");
  const common = { view, loopId, branchId, snapshotRef, version: 2, scope: "visible_branch" };
  const page = (rows: unknown[], gaps?: { reason: string }[]) => readPage(common, query, rows, gaps);
  if (view === "inputs") {
    if (refs) {
      const byRef = new Map(inputs.map(i => [i.localRef, i]));
      if (!refs.every(ref => byRef.has(ref))) return unavailable;
      return page(refs.map(ref => byRef.get(ref)!));
    }
    return page([{ ...resolveInputs(inputs), sealed: !!sealed, ...(select === "active" ? {} : { inputs }) }]);
  }
  if (view === "history") {
    const selected = selectHistory(history, filter, round);
    const rows = selected.rounds.map(r => ({
      round: r.round, heldId: r.sources?.heldId, attempt: r.attempt,
      transactionId: r.transactionId, inputs: r.sources?.inputs.map(i => i.localRef) ?? [],
      reportRef: r.sources!.heldId + "/report", report: r.evaluation?.output_summary ?? null,
      decision: r.agentDecision, observations: observations(r.sources!, r.beforeEvidence, r.afterEvidence),
    }));
    if (refs) {
      const byRef = new Map<string, unknown>();
      for (const r of rows) {
        if (r.transactionId) byRef.set(r.transactionId, r);
        byRef.set(r.reportRef, { ref: r.reportRef, report: r.report });
        for (const o of r.observations) byRef.set(o.ref, o);
      }
      return page(refs.map(ref => byRef.get(ref) ?? { available: false }));
    }
    return page(rows, selected.query?.gitCoverage?.unknown ? [{ reason: "unknown_git_coverage" }] : []);
  }
  const before = held ? observations(held.sources, held.beforeEvidence) : [];
  if (view === "memory") {
    const byRef = new Map([...history.rounds.flatMap(r =>
      observations(r.sources!, r.beforeEvidence, r.afterEvidence)), ...before].map(o => [o.ref, o]));
    return page(queryMemory(history, held, query, ref => byRef.get(ref)));
  }
  return page([{ status: terminal ? "stopped" : lineage?.status ?? "unknown",
    heldId: held?.sources.heldId ?? null, round: held?.round ?? last?.round ?? lineage?.current_round ?? 1,
    attempt: held?.attempt ?? null, committedThrough: last?.round ?? 0,
    inputCount: inputs.length, ...resolveInputs(inputs),
    observations: before }]);
}
