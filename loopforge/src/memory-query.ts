import type { CommittedHistory } from "./history.js";
import type { RoundTransactionSnapshot } from "./round-transaction.js";
import type { MemoryRevision } from "./memory-fold.js";
import { memoryFrame } from "./loop-memory.js";
import type { MemoryWatch } from "./protocol.js";

export interface MemoryQuery {
  memoryId?: string;
  memoryIds?: string[];
  literal?: string;
  idPrefix?: string;
  versionRef?: string;
  textRef?: string;
  section?: "directory" | "all" | "revisions" | "links" | "changes" | "matches";
  watchId?: string;
  sourceRef?: string;
  objectRef?: string;
  on?: "revision" | "addition";
}

export const memorySelectors = ["memoryId", "memoryIds", "literal", "idPrefix", "versionRef",
  "textRef", "section", "watchId", "sourceRef", "objectRef", "on"];

export function validMemoryQuery(q: MemoryQuery) {
  const keys = Object.keys(q).filter(k => k !== "pageSize" && k !== "cursor" && k !== "section");
  const only = (...allowed: string[]) => keys.every(k => allowed.includes(k));
  const one = (...keys: string[]) => keys.filter(k => k in q).length === 1;
  const name = (s: unknown) => typeof s === "string" && s.length > 0;
  if (Object.entries(q).some(([k, v]) => !["cursor", "pageSize", "memoryIds"].includes(k) && !name(v))) return false;
  if ("memoryIds" in q && (!Array.isArray(q.memoryIds) || !q.memoryIds.length || !q.memoryIds.every(name))) return false;
  switch (q.section) {
    case "revisions": return !!q.memoryId && only("memoryId", "textRef");
    case "links": return keys.length === 1 && only("memoryId", "objectRef", "sourceRef");
    case "matches": return !keys.length;
    case "changes": return !keys.length || only("watchId") ||
      (only("sourceRef", "on") && !!q.sourceRef && (q.on === "revision" || q.on === "addition"));
    case "directory": case "all": return keys.length <= 1 && only("literal", "idPrefix");
    case undefined: return !keys.length || (one("memoryId", "memoryIds", "literal", "idPrefix") &&
      only("memoryId", "memoryIds", "literal", "idPrefix", "versionRef") && (!q.versionRef || !!q.memoryId));
    default: return false;
  }
}

/** Build every result from one fold. Citations are one-hop references,
 * including citations of other author statements. No recursive expansion. */
export function queryMemory(history: CommittedHistory, held: RoundTransactionSnapshot | null,
    q: MemoryQuery, observation: (ref: string) => unknown): unknown[] {
  const revisions: MemoryRevision[] = [];
  const frame = memoryFrame(history, { revisions, ...(held
    ? { until: held.round, heldDreams: held.dreams, held } : {}) });
  const { catalog } = frame.state;
  const view = frame.state.view(frame.round, held?.sources.heldId);
  const planned = held?.promptArtifact?.delivery;
  const shown = new Set(planned ? planned.items.filter(i => i.role === "memory" && i.form === "body")
    .map(i => i.ref) : []);
  const current = new Map(view.versions.map(v => [v.id, v]));
  const positions = new Map(revisions.map(r => [r.position, r]));
  const watches = new Map(view.watches.map(w => [w.id, w]));
  const unavailable = { available: false };
  function item(r: MemoryRevision) {
    const { version: v } = r;
    const isCurrent = current.get(v.id)?.versionRef === r.position;
    return { ...r, available: true, current: isCurrent,
      ...(isCurrent ? { shown: shown.has(v.id), showNext: view.showNext.includes(v.id) } : {}),
      basis: v.sources.map(link => {
        const kind = catalog.refs.get(link.ref);
        return kind === "memory" || kind === "input" ? { ref: link.ref, kind } : observation(link.ref);
      }) };
  }
  if (q.section === "revisions") {
    return revisions.filter(r => r.entry.id === q.memoryId && (!q.textRef || r.version.textRef === q.textRef)).map(item);
  }
  if (q.section === "links") {
    const citations = view.versions.flatMap(v => v.sources.filter(s =>
      !q.objectRef && (!q.memoryId || v.id === q.memoryId) && (!q.sourceRef || s.ref === q.sourceRef))
      .map(s => ({ kind: "citation", memoryId: v.id, ...s })));
    const registrations = view.watches.filter(w => (!q.memoryId || w.memoryId === q.memoryId) &&
      (!q.sourceRef || w.ref === q.sourceRef) && (!q.objectRef || (w.on === "object" && w.ref === q.objectRef)));
    return [...citations, ...registrations.map(w => ({ kind: "watch", ...w }))];
  }
  if (q.section === "matches") {
    return view.matches.map(m => ({ ...m, encounters: m.watchIds.map(id =>
      ({ watchId: id, refs: catalog.encounters(watches.get(id)!, held?.sources.heldId) })) }));
  }
  if (q.section === "changes") {
    if (q.sourceRef && !catalog.trusted.has(q.sourceRef)) return [unavailable];
    if (q.watchId && !watches.has(q.watchId)) return [unavailable];
    const selected: MemoryWatch[] = q.sourceRef
      ? [{ id: "", memoryId: "", ref: q.sourceRef, on: q.on!, boundAt: "", changedAt: "", muted: false }]
      : view.watches.filter(w => !q.watchId || w.id === q.watchId);
    return selected.flatMap(w => catalog.pending(w).map(({ through, ...row }) => ({
      ...row, on: w.on, from: w.ref, ...(q.sourceRef ? {} :
        { watchId: w.id, memoryId: w.memoryId, muted: w.muted, through }),
    })));
  }
  if (q.versionRef) {
    const r = positions.get(q.versionRef);
    return [r?.entry.id === q.memoryId ? item(r!) : unavailable];
  }
  if (q.memoryId || q.memoryIds) {
    return (q.memoryIds ?? [q.memoryId!]).map(id => {
      const v = current.get(id);
      return v ? item(positions.get(v.versionRef)!) : { id, ...unavailable };
    });
  }
  return view.entries.filter(e => (!q.idPrefix || e.id.startsWith(q.idPrefix)) &&
    (!q.literal || e.text.includes(q.literal) || e.id.includes(q.literal) ||
      current.get(e.id)!.title?.includes(q.literal))).map(e => {
    const v = current.get(e.id)!;
    const r = positions.get(v.versionRef)!;
    return q.section === "all" ? item(r) :
      { id: v.id, title: v.title, round: e.round, expanded: v.expanded, versionRef: v.versionRef, held: r.held };
  });
}
