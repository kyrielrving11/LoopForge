import { excerptShape } from "./initial-input.js";
import type { LoopMemoryPatch, MemoryWatchOp } from "./protocol.js";

/** Independent budgets. The patch budget is for serialized UTF-8 JSON,
 * including escaping and metadata. There is no entry or Dream quota. */
export const LOOP_MEMORY_LIMITS = {
  idPattern: /^[a-z0-9][a-z0-9._-]{0,63}$/,
  patchBytes: 256 * 1024,
  displayBytes: 8 * 1024,
  pageBytes: 64 * 1024,
} as const;

export interface LoopMemoryIssue {
  path: string;
  code: string;
  detail: string;
}
export interface LoopMemoryValidation {
  patch?: LoopMemoryPatch;
  issues: LoopMemoryIssue[];
}

function object(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}
function nonempty(v: unknown): v is string {
  return typeof v === "string" && v.trim().length > 0;
}
function id(v: unknown): v is string {
  return typeof v === "string" && LOOP_MEMORY_LIMITS.idPattern.test(v);
}
function watchOp(v: unknown): v is MemoryWatchOp {
  if (!object(v) || !id(v.id)) return false;
  const fields = Object.keys(v).length;
  switch (v.op) {
    case "bind": return fields === 5 && id(v.memoryId) && nonempty(v.ref) &&
      (v.on === "object" || v.on === "revision" || v.on === "addition");
    case "transfer": return fields === 3 && id(v.to);
    case "seen": return fields === 3 && nonempty(v.through);
    case "resume": case "mute": case "unbind": return fields === 2;
    default: return false;
  }
}

export function parseMemoryPatch(raw: unknown): LoopMemoryValidation {
  const issues: LoopMemoryIssue[] = [];
  function issue(path: string, code: string, detail: string) {
    issues.push({ path: "memory_patch" + path, code, detail });
  }
  if (!object(raw)) {
    issue("", "invalid_value", "expected an object");
    return { issues };
  }
  let bytes: number;
  try {
    bytes = Buffer.byteLength(JSON.stringify(raw));
  } catch {
    issue("", "invalid_value", "expected serializable JSON");
    return { issues };
  }
  if (bytes > LOOP_MEMORY_LIMITS.patchBytes) {
    issue("", "patch_too_large", `memory_patch JSON uses ${bytes} UTF-8 bytes, limit ${LOOP_MEMORY_LIMITS.patchBytes}. Reduce this patch and retry.`);
    return { issues };
  }
  const patch: LoopMemoryPatch = {};
  const ids = new Set<string>();
  for (const field of Object.keys(raw)) {
    const items = raw[field];
    if (field === "opening") {
      if (items === null) { patch.opening = null; continue; }
      if (!object(items) || Object.keys(items).length !== 2 ||
          typeof items.scope !== "string" || !["held", "successor", "request"].includes(items.scope) ||
          !Array.isArray(items.items) || !items.items.length) {
        issue(".opening", "invalid_value", "expected a scope and a nonempty ordered list");
        continue;
      }
      const seen = new Set<string>();
      for (const [i, item] of items.items.entries()) {
        if (!object(item) || Object.keys(item).length !== (item.kind === "input" ? 3 : 2) ||
            !(item.kind === "memory" ? id(item.memoryId)
              : item.kind === "initial" ? excerptShape(item.excerpt)
              : item.kind === "input" ? nonempty(item.ref) && nonempty(item.partId)
              : (item.kind === "observation" || item.kind === "change") && nonempty(item.ref))) {
          issue(".opening.items[" + i + "]", "invalid_value", "expected one exact reference. Input requires ref and partId. Initial requires excerpt {ref,start,end}");
          continue;
        }
        const key = item.kind === "initial" && excerptShape(item.excerpt)
          ? JSON.stringify([item.kind, item.excerpt.ref, item.excerpt.start, item.excerpt.end])
          : JSON.stringify([item.kind, item.memoryId ?? item.ref, item.partId]);
        if (seen.has(key)) issue(".opening.items[" + i + "]", "duplicate_id", "duplicate opening item");
        seen.add(key);
      }
      if (!issues.length) patch.opening = structuredClone(items) as unknown as LoopMemoryPatch["opening"];
      continue;
    }
    if (!["upsert", "remove", "expand", "shelve", "watch", "revisit", "show_next"].includes(field)) {
      issue("", "unknown_field", `unknown patch field "${field}"`);
      continue;
    }
    if (!Array.isArray(items)) {
      issue("." + field, "not_array", "expected an array");
      continue;
    }
    const seen = new Set<string>();
    for (const [i, item] of items.entries()) {
      const path = `.${field}[${i}]`;
      if (field === "revisit") {
        if (!object(item) || Object.keys(item).length !== 2 || !id(item.memoryId) ||
            (item.op !== "mark" && item.op !== "clear"))
          issue(path, "invalid_relation", "expected { memoryId, op: mark or clear }");
        else if (seen.has(item.memoryId)) issue(path, "duplicate_id", "duplicate revisit " + item.memoryId);
        else { seen.add(item.memoryId); ids.add(item.memoryId); }
        continue;
      }
      if (field === "watch") {
        if (!watchOp(item)) issue(path, "invalid_relation", "expected an exact watch operation");
        else if (seen.has(item.id)) issue(path, "duplicate_id", "duplicate watch " + item.id);
        else seen.add(item.id);
        continue;
      }
      const value = field === "upsert" && object(item) ? item.id : item;
      if (!id(value)) {
        issue(path + (field === "upsert" ? ".id" : ""), "invalid_id", LOOP_MEMORY_LIMITS.idPattern.source);
      } else {
        if (seen.has(value)) issue(path, "duplicate_id", "duplicate ID " + value);
        seen.add(value);
        if (field === "upsert") ids.add(value);
      }
      if (field !== "upsert") continue;
      if (!object(item)) {
        issue(path, "invalid_value", "expected an entry");
        continue;
      }
      for (const key of Object.keys(item)) {
        if (!["id", "text", "title", "sources"].includes(key)) issue(path, "unknown_field", key);
      }
      if (!nonempty(item.text)) issue(path + ".text", typeof item.text === "string"
        ? "empty_text" : "invalid_value", "expected nonempty text");
      if ("title" in item && item.title !== null && !nonempty(item.title))
        issue(path + ".title", "invalid_value", "expected a nonempty title or null");
      if (!("sources" in item)) continue;
      if (!Array.isArray(item.sources)) {
        issue(path + ".sources", "invalid_relation", "expected an array of unique source references");
        continue;
      }
      const refs = new Set<string>();
      for (const [index, ref] of item.sources.entries()) {
        const at = `${path}.sources[${index}]`;
        if (!nonempty(ref)) issue(at, "invalid_relation", "expected a nonempty source reference");
        else if (refs.has(ref)) issue(at, "invalid_relation", "duplicate source reference");
        else refs.add(ref);
      }
    }
    if (issues.length === 0) Object.assign(patch, { [field]: structuredClone(items) });
  }
  const expand = new Set(patch.expand);
  for (const key of patch.shelve ?? []) {
    if (expand.has(key)) issue("", "conflicting_operation", "both expanded and shelved " + key);
    ids.add(key);
  }
  for (const key of patch.show_next ?? []) ids.add(key);
  for (const key of patch.remove ?? []) {
    if (ids.has(key) || expand.has(key)) issue("", "conflicting_operation", "conflicting removal " + key);
  }
  return issues.length ? { issues } : { issues, patch };
}

export function isLoopMemoryPatchStructure(raw: unknown): raw is LoopMemoryPatch {
  return !!parseMemoryPatch(raw).patch;
}
export function isDreamPatch(raw: unknown): raw is LoopMemoryPatch {
  return isLoopMemoryPatchStructure(raw) && !("show_next" in raw) && raw.opening?.scope !== "successor";
}
export function loopMemoryStructureIssues(raw: unknown): LoopMemoryIssue[] {
  return parseMemoryPatch(raw).issues;
}
export function normalizeLoopMemoryPatch(raw: unknown): LoopMemoryPatch | null {
  return parseMemoryPatch(raw).patch ?? null;
}
