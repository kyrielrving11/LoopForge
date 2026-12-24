import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type {
  InputRelation, ReceivedInput, RoundSources, SourceKey, TrustedInput,
} from "./protocol.js";
import type { RoundTransactionSnapshot } from "./round-transaction.js";
import type { CommittedHistory } from "./history.js";

function digest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

/** The branch distinguishes a redo from the abandoned numeric round. */
export function newSources(loopId: string, branch: string, round: number): RoundSources {
  return { heldId: "h-" + digest([loopId, branch, round]), inputs: [], dreamBasis: [] };
}

function record(v: unknown, keys: string[]): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v) &&
    Object.keys(v).every(k => keys.includes(k));
}
function name(v: unknown): v is string {
  return typeof v === "string" && v.length > 0 && v === v.trim() && !/[\x00-\x1f]/.test(v);
}
function sourceKey(v: unknown): v is SourceKey {
  return record(v, ["source", "messageId", "revision"]) &&
    name(v.source) && name(v.messageId) && name(v.revision);
}
function relation(v: unknown): v is InputRelation {
  if (!record(v, ["kind", "target", "range"])) return false;
  if (v.kind === "new" || v.kind === "unspecified") return Object.keys(v).length === 1;
  if (!sourceKey(v.target)) return false;
  if (v.kind === "supplement") return !("range" in v);
  if (v.kind !== "replace" && v.kind !== "withdraw") return false;
  const range = v.range;
  if (record(range, ["whole"]) && range.whole === true) return true;
  return record(range, ["partIds"]) && Array.isArray(range.partIds) &&
    range.partIds.length > 0 && range.partIds.every(name) &&
    new Set(range.partIds).size === range.partIds.length;
}

const trustedFields = ["sourceKey", "requestId", "original", "parts", "relation"];
export function validTrustedInput(v: unknown): v is TrustedInput {
  if (!record(v, trustedFields) || !sourceKey(v.sourceKey) || !name(v.requestId) ||
      typeof v.original !== "string" || !v.original.trim() || !relation(v.relation)) return false;
  if (!("parts" in v)) return true;
  if (!Array.isArray(v.parts) || !v.parts.length) return false;
  const ids = new Set<string>();
  let end = 0;
  const text = v.original;
  const splitsPair = (i: number) => /[\uD800-\uDBFF]/.test(text.charAt(i - 1)) &&
    /[\uDC00-\uDFFF]/.test(text.charAt(i));
  for (const p of v.parts) {
    if (!record(p, ["id", "start", "end"]) || !name(p.id) || ids.has(p.id) ||
        typeof p.start !== "number" || typeof p.end !== "number" ||
        !Number.isSafeInteger(p.start) || !Number.isSafeInteger(p.end) ||
        p.start < end || p.end <= p.start || p.end > text.length ||
        splitsPair(p.start) || splitsPair(p.end) || !text.slice(p.start, p.end).trim()) return false;
    ids.add(p.id);
    end = p.end;
  }
  return true;
}

export function appendInput(sources: RoundSources, input: TrustedInput | string): RoundSources {
  const receivedOrder = sources.inputs.length + 1;
  const localRef = sources.heldId + "/u" + receivedOrder;
  const next: ReceivedInput = typeof input === "string"
    ? { origin: "unverified_relay", original: input, relation: { kind: "unspecified" },
        localRef, receivedOrder }
    : { ...structuredClone(input), origin: "operator", localRef, receivedOrder };
  return { ...sources, inputs: [...sources.inputs, next] };
}

export function visibleInputs(history: CommittedHistory, held?: RoundSources): ReceivedInput[] {
  return history.rounds.flatMap(r => r.sources?.inputs ?? []).concat(held?.inputs ?? []);
}

function key(k: SourceKey): string { return JSON.stringify([k.source, k.messageId, k.revision]); }
export function priorInput(inputs: ReceivedInput[], next: TrustedInput): ReceivedInput | "conflict" | undefined {
  const prior = inputs.find(i => i.sourceKey && key(i.sourceKey) === key(next.sourceKey));
  if (!prior) return;
  const { localRef, receivedOrder, origin, ...body } = prior;
  return isDeepStrictEqual(body, next) ? prior : "conflict";
}

export function beforeRef(s: RoundSources, index: number): string {
  return s.heldId + "/before/" + index;
}

/** A pinned source must have actually existed before this Dream. B1 permits
 * only originals and before observations of the same logical round. */
export function basisAvailable(s: RoundSources, count: number, refs: unknown): refs is string[] {
  if (!Array.isArray(refs) || !refs.length || new Set(refs).size !== refs.length) return false;
  const allowed = new Set(s.inputs.map(i => i.localRef));
  for (let i = 0; i < count; i++) allowed.add(beforeRef(s, i));
  return refs.every(ref => allowed.has(ref));
}

export function validSources(t: RoundTransactionSnapshot): boolean {
  const s = t.sources;
  if (!Array.isArray(t.beforeEvidence) || !Array.isArray(t.dreams) ||
      !record(s, ["heldId", "inputs", "dreamBasis"]) ||
      s.heldId !== newSources(t.loopId, t.branchId, t.round).heldId ||
      !Array.isArray(s.inputs) || !Array.isArray(s.dreamBasis)) return false;
  const seen = new Set<string>();
  for (const [index, input] of s.inputs.entries()) {
    if (!record(input, [...trustedFields, "origin", "localRef", "receivedOrder"])) return false;
    const { localRef, receivedOrder, origin, ...body } = input;
    if (receivedOrder !== index + 1 || localRef !== s.heldId + "/u" + (index + 1)) return false;
    if (origin === "operator") {
      if (!validTrustedInput(body) || seen.has(key(body.sourceKey))) return false;
      seen.add(key(body.sourceKey));
    } else if (origin !== "unverified_relay" || typeof body.original !== "string" ||
        !body.original.trim() || !isDeepStrictEqual(body,
          { original: body.original, relation: { kind: "unspecified" } })) return false;
  }
  if (t.promptArtifact && t.promptArtifact.inputDigest !==
      (s.inputs.length ? inputDigest(s.inputs) : undefined)) return false;
  let last = -1;
  for (const link of s.dreamBasis) {
    if (!record(link, ["dreamIndex", "refs"]) || !Number.isSafeInteger(link.dreamIndex) ||
        link.dreamIndex <= last || link.dreamIndex >= t.dreams.length ||
        !basisAvailable(s, t.beforeEvidence.length, link.refs)) return false;
    last = link.dreamIndex;
  }
  return true;
}

type Part = { localRef: string; partId?: string; text: string; changedBy?: string };
/** Apply only a precise earlier target in the same source and request. A
 * missing or conflicting target cannot silently withdraw an active part. */
export function resolveInputs(inputs: ReceivedInput[]) {
  const known = new Map<string, ReceivedInput>();
  const active: Part[] = [], retired: Part[] = [];
  const unresolved: string[] = [];
  for (const item of inputs) {
    if (item.origin !== "operator" || !item.sourceKey) continue;
    const { localRef, original, relation: r } = item;
    if (known.has(key(item.sourceKey))) throw new Error("Duplicate visible source identity");
    const target = "target" in r ? known.get(key(r.target)) : undefined;
    known.set(key(item.sourceKey), item);
    if (r.kind === "unspecified" || ("target" in r && (!target ||
        target.requestId !== item.requestId || target.sourceKey?.source !== item.sourceKey.source))) {
      unresolved.push(localRef);
      continue;
    }
    if (r.kind === "replace" || r.kind === "withdraw") {
      const ids = "partIds" in r.range ? r.range.partIds : null;
      const selected = active.filter(p => p.localRef === target!.localRef &&
        (!ids || (p.partId && ids.includes(p.partId))));
      if (!selected.length || (ids && selected.length !== ids.length) ||
          (!ids && retired.some(p => p.localRef === target!.localRef))) {
        unresolved.push(localRef);
        continue;
      }
      for (const p of selected) {
        active.splice(active.indexOf(p), 1);
        retired.push({ ...p, changedBy: localRef });
      }
      if (r.kind === "withdraw") continue;
    }
    if (item.parts) {
      for (const p of item.parts) active.push({
        localRef, partId: p.id, text: original.slice(p.start, p.end),
      });
    } else active.push({ localRef, text: original });
  }
  return { active, retired, unresolved };
}

export function inputDigest(inputs: ReceivedInput[]): string {
  return digest(inputs);
}

export function inputProjection(inputs: ReceivedInput[]) {
  if (!inputs.length) return {};
  const { active, retired, unresolved } = resolveInputs(inputs);
  const byRef = new Map(inputs.map(i => [i.localRef, i]));
  const lines = active.map(p => "Active " + p.localRef +
    (p.partId ? "#" + p.partId : "") + " " + JSON.stringify(p.text));
  const changes = [...new Set(retired.map(p => p.changedBy!))];
  const notes = [
    ...lines,
    ...changes.map(ref => "Revision " + ref + " " + JSON.stringify(byRef.get(ref)!.original)),
    ...unresolved.map(ref => "Unresolved " + ref + " " + JSON.stringify(byRef.get(ref)!.original)),
  ].join("\n");
  return notes ? { inputNotes: notes } : {};
}
