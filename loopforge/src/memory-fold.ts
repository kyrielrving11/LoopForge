import { createHash } from "node:crypto";
import type {
  LoopMemoryEffect, LoopMemoryPatch, LoopMemoryView, LoopMemoryViewEntry, MemoryVersion, MemoryWatch,
} from "./protocol.js";
import { MemorySources } from "./memory-sources.js";
import { parseMemoryPatch, type LoopMemoryIssue } from "./memory-patch.js";

export interface LoopMemoryValidationOptions {
  allowRemove: boolean;
  continuing?: boolean;
}

export interface LoopMemoryPatchClassification {
  upsertedIds: string[];
  addedIds: string[];
  rewrittenIds: string[];
  noOpUpsertIds: string[];
  removedIds: string[];
}

export interface MemoryRevision {
  position: string;
  round: number;
  held: boolean;
  entry: LoopMemoryViewEntry;
  version: MemoryVersion;
  removed: boolean;
}

export interface FoldPosition {
  prefix: string;
  round: number;
  held: boolean;
}

export interface MemoryFoldResult {
  patch?: LoopMemoryPatch;
  issues: LoopMemoryIssue[];
  classification?: LoopMemoryPatchClassification;
  effect?: LoopMemoryEffect | null;
}

/** Used on an isolated replay or a disposable candidate. No state escapes a
 * failed operation. Historical revisions are collected only on demand. */
export class MemoryState {
  private entries = new Map<string, LoopMemoryViewEntry>();
  private versions = new Map<string, MemoryVersion>();
  private watches = new Map<string, MemoryWatch>();
  private expanded = new Set<string>();
  private next = new Set<string>();
  chars = 0;
  get size() { return this.entries.size; }

  constructor(readonly catalog = new MemorySources(), base?: LoopMemoryView) {
    if (!base) return;
    for (const e of base.entries) this.entries.set(e.id, e);
    for (const v of base.versions) this.versions.set(v.id, v);
    for (const w of base.watches) this.watches.set(w.id, w);
    this.expanded = new Set(base.expanded);
    this.next = new Set(base.showNext);
    this.chars = base.chars;
  }

  apply(raw: unknown, options: LoopMemoryValidationOptions, at: FoldPosition,
      revisions?: MemoryRevision[]): MemoryFoldResult {
    const { patch, issues } = parseMemoryPatch(raw);
    if (!patch) return { issues };
    const issue = (path: string, code: string, detail: string) =>
      issues.push({ path: "memory_patch." + path, code, detail });
    if (!options.allowRemove) {
      for (const field of Object.keys(patch)) {
        if (field !== "upsert") issue(field, field === "remove" ? "remove_not_allowed"
          : "invalid_relation", "a recovery patch may only upsert");
      }
    }
    if (patch.show_next && !options.continuing)
      issue("show_next", "invalid_relation", "requires a continuing evaluation");
    const classification: LoopMemoryPatchClassification = {
      addedIds: [], rewrittenIds: [], noOpUpsertIds: [], upsertedIds: [],
      removedIds: patch.remove ?? [],
    };
    const { round, prefix } = at;
    const removed = new Set(patch.remove);
    const changed = new Set<string>();
    const registrations = new Set<string>();
    const position = (id: string) => prefix + "/" + id;
    const save = (version: MemoryVersion) => {
      this.versions.set(version.id, version);
      changed.add(version.id);
    };
    for (const [i, e] of (patch.upsert ?? []).entries()) {
      const { id, text } = e;
      const old = this.entries.get(id);
      const prior = this.versions.get(id);
      const ref = position(id);
      const title = e.title === undefined ? prior?.title ?? null : e.title;
      const edited = old?.text !== text;
      if (!old) classification.addedIds.push(id);
      else if (edited) classification.rewrittenIds.push(id);
      else classification.noOpUpsertIds.push(id);
      if (edited) classification.upsertedIds.push(id);
      const previous = prior?.sources ?? [];
      const priorByRef = new Map(previous.map(s => [s.ref, s]));
      const sources = e.sources?.map(source => {
        if (!this.catalog.refs.has(source))
          issue(`upsert[${i}].sources`, "invalid_relation", "source is unavailable at this position");
        const link = priorByRef.get(source);
        if (!edited && link && link.selectedFor === prior?.textRef) return link;
        return { ref: source, first: link?.first ?? ref, selected: ref, selectedFor: edited ? ref : prior!.textRef };
      }) ?? previous;
      const relinked = JSON.stringify(sources) !== JSON.stringify(previous);
      if (!edited && prior && title === prior.title && !relinked) continue;
      const textRef = edited ? ref : prior!.textRef;
      this.chars += text.length - (old?.text.length ?? 0);
      this.entries.set(id, { id, text, round: edited ? round : old!.round });
      this.next.delete(id);
      save({ id, lifetime: prior?.lifetime ?? ref, versionRef: ref, textRef, title,
        titleRef: prior && title === prior.title ? prior.titleRef : ref,
        sources, sourcesRef: prior && !relinked ? prior.sourcesRef : ref,
        expanded: prior?.expanded ?? false, visibilityRef: prior?.visibilityRef ?? ref });
    }
    for (const op of ["expand", "shelve"] as const) {
      const expanded = op === "expand";
      for (const id of patch[op] ?? []) {
        const prior = this.versions.get(id);
        if (!prior) {
          issue(op, "unknown_id", "missing entry " + id);
          continue;
        }
        if (prior.expanded === expanded && prior.showRound !== round) continue;
        const { showRound, ...rest } = prior;
        this.next.delete(id);
        if (expanded) this.expanded.add(id);
        else this.expanded.delete(id);
        save({ ...rest, expanded, versionRef: position(id), visibilityRef: position(id) });
      }
    }
    const exists = (id: string) => this.entries.has(id) && !removed.has(id);
    for (const [i, op] of (patch.watch ?? []).entries()) {
      const { id } = op;
      const prior = this.watches.get(id);
      const path = `watch[${i}]`;
      const reject = (detail: string) => issue(path, "invalid_relation", detail);
      const changedAt = prefix + "/watch/" + i;
      let watch: MemoryWatch | undefined;
      if (op.op === "bind") {
        if (prior) {
          if (prior.memoryId !== op.memoryId || prior.on !== op.on || prior.ref !== op.ref)
            reject("watch ID is already bound");
          continue;
        }
        if (!exists(op.memoryId) || !this.catalog.trusted.has(op.ref)) {
          reject("requires a current entry and a trusted input reference");
          continue;
        }
        watch = { id, memoryId: op.memoryId, on: op.on, ref: op.ref, muted: false,
          boundAt: changedAt, changedAt, ...(op.on === "object" ? { encounterAfter: this.catalog.latest } : {}) };
      } else if (!prior) {
        reject("unknown watch");
        continue;
      } else if (op.op === "transfer") {
        if (!exists(op.to)) { reject("missing destination"); continue; }
        if (prior.memoryId === op.to) continue;
        watch = { ...prior, memoryId: op.to, changedAt };
      } else if (op.op === "seen") {
        const rows = this.catalog.changes(prior);
        const index = rows.findIndex(r => r.through === op.through);
        const row = rows[index];
        if (row && row.ref === prior.seenRef) continue;
        if (!row || index < rows.findIndex(r => r.ref === prior.seenRef)) {
          reject("use a covered forward position from this watch's changes");
          continue;
        }
        watch = { ...prior, seenRef: row.ref, changedAt };
      } else if (op.op !== "unbind") {
        const muted = op.op === "mute";
        if (prior.muted === muted) continue;
        watch = { ...prior, muted, changedAt, ...(!muted && prior.on === "object"
          ? { encounterAfter: this.catalog.latest } : {}) };
      }
      if (watch) this.watches.set(id, watch);
      else this.watches.delete(id);
      registrations.add(id);
    }
    for (const [id, w] of this.watches) {
      if (removed.has(w.memoryId)) {
        this.watches.delete(id);
        registrations.add(id);
      }
    }
    for (const id of removed) {
      const entry = this.entries.get(id);
      if (!entry) { issue("remove", "unknown_id", "missing entry " + id); continue; }
      revisions?.push({ position: position(id), round, held: at.held,
        entry, version: this.versions.get(id)!, removed: true });
      this.chars -= entry.text.length;
      this.entries.delete(id);
      this.versions.delete(id);
      this.expanded.delete(id);
      this.next.delete(id);
    }
    for (const id of patch.show_next ?? []) {
      const v = this.versions.get(id);
      if (!v || v.expanded) {
        issue("show_next", "invalid_relation", "requires a shelved entry");
        continue;
      }
      this.next.delete(id);
      this.next.add(id);
      save({ ...v, versionRef: position(id), showRound: round + 1, visibilityRef: position(id) });
    }
    if (issues.length) return { issues };
    for (const id of changed) {
      const version = this.versions.get(id)!;
      this.catalog.refs.set(version.versionRef, "memory");
      revisions?.push({ position: version.versionRef, round, held: at.held,
        entry: this.entries.get(id)!, version, removed: false });
    }
    const effect = !changed.size && !removed.size && !registrations.size ? null : {
      upserted: classification.upsertedIds, removed: classification.removedIds,
      entries_after: this.size, chars_after: this.chars,
      ...(changed.size && (at.held || patch.expand || patch.shelve || patch.show_next ||
          patch.upsert?.some(e => e.sources || e.title !== undefined)) ? {
        changed: [...changed].map(id => {
          const { versionRef, expanded, showRound } = this.versions.get(id)!;
          return { id, versionRef, expanded, ...(showRound ? { showRound } : {}) };
        }),
      } : {}),
      ...(registrations.size ? { registrations: [...registrations].map(id =>
        this.watches.get(id) ?? { id, unbound: true as const }) } : {}),
    };
    return { patch, issues, classification, effect };
  }

  view(round: number, heldId?: string): LoopMemoryView {
    const showNext = [...this.next].filter(id => this.versions.get(id)?.showRound === round);
    const matches = new Map<string, string[]>();
    let pendingChanges = 0;
    for (const w of this.watches.values()) {
      if (w.muted) continue;
      if (this.catalog.encounters(w, heldId).length) {
        const group = matches.get(w.memoryId) ?? [];
        group.push(w.id);
        matches.set(w.memoryId, group);
      }
      pendingChanges += this.catalog.pending(w).length;
    }
    const data = { entries: [...this.entries.values()], versions: [...this.versions.values()],
      watches: [...this.watches.values()], expanded: [...this.expanded], showNext,
      matches: [...matches].map(([memoryId, watchIds]) => ({ memoryId, watchIds })),
      pendingChanges, chars: this.chars };
    return { ...data, hash: createHash("sha256").update(JSON.stringify(data)).digest("hex") };
  }
}
