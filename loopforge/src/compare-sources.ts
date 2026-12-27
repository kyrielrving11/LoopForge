import type { ComparisonBasis, OperatorAcceptance } from "./protocol.js";
import type { RoundTransactionSnapshot } from "./round-transaction.js";
import type { CommittedHistory } from "./history.js";
import { excerptShape, excerptText, initialInput } from "./initial-input.js";
import { inputDirectory, inputPartView } from "./input-directory.js";
import { priorBranchRefs, visibleInputs } from "./round-sources.js";
import { queryMemory } from "./memory-query.js";
import { observation, observationLookup } from "./context-delivery.js";
import { dimensions, toolLookup, toolView } from "./tool-observations.js";
import { isRecord } from "./token-utils.js";

export interface ComparisonQuery {
  basis?: ComparisonBasis;
  previous?: string;
  current?: string;
}

const ref = (v: unknown) => typeof v === "string" && !!v.trim();
export function validComparison(q: ComparisonQuery): boolean {
  if (("previous" in q && !ref(q.previous)) || ("current" in q && !ref(q.current))) return false;
  if (!("basis" in q)) return !!(q.previous || q.current);
  const b = q.basis;
  if (!isRecord(b)) return false;
  const only = (...keys: string[]) => Object.keys(b).every(k => k === "kind" || keys.includes(k));
  switch (b.kind) {
    case "initial": return only("excerpt") && (!("excerpt" in b) || excerptShape(b.excerpt));
    case "input": return only("ref", "partId") && ref(b.ref) && (!("partId" in b) || ref(b.partId));
    case "memory": return only("memoryId", "versionRef") && ref(b.memoryId) && ref(b.versionRef);
    case "report": case "observation": return only("ref") && ref(b.ref);
    default: return false;
  }
}

interface Measurement {
  facts: object;
  fields: Record<string, string | number | null | undefined>;
}

/** These are field comparisons, never an aggregate verdict. Two absent
 * values are unknown. Provider-specific labels are not portable. */
function differences(a: Measurement, b: Measurement) {
  const keys = new Set([...dimensions, ...Object.keys(a.fields), ...Object.keys(b.fields)]);
  const sameOrigin = a.fields.providerId === b.fields.providerId && a.fields.kind === b.fields.kind;
  return Object.fromEntries([...keys].map(k => {
    const x = a.fields[k], y = b.fields[k];
    return [k, x == null || y == null || (!sameOrigin && k !== "kind" && k !== "providerId") ?
      "unknown" : x === y ? "same" : "different"];
  }));
}

export function compareSources(history: CommittedHistory, held: RoundTransactionSnapshot | null,
    acceptance: OperatorAcceptance | null | undefined, q: ComparisonQuery) {
  const machine = observationLookup(history.rounds, held);
  const tool = toolLookup(history.rounds, held);
  const scopes = new Map([...history.rounds, ...(held ? [held] : [])].map(r =>
    [r.sources?.heldId, { round: r.round, branchId: r.branchId }]));
  const location = (ref: string) => scopes.get(ref.split("/")[0]!);
  function measure(ref: string): Measurement | undefined {
    const row = tool(ref);
    if (row) return { facts: { ...location(ref), ...toolView(ref, row, true) },
      fields: { providerId: row.record.providerId, kind: "tool", ...row.record.dimensions } };
    const o = machine(ref);
    if (!o) return;
    const fields: Measurement["fields"] = { providerId: o.providerId, kind: o.kind };
    if (o.kind === "command") Object.assign(fields, {
      commandId: o.data.commandId, configuration: o.data.configHash, exitCode: o.data.exitCode,
      stdoutSha256: o.data.stdoutSha256, stderrSha256: o.data.stderrSha256,
    });
    if (o.kind === "git") Object.assign(fields, { head: o.data.head,
      boundaryHash: o.data.boundaryHash, coverage: o.data.coverage });
    return { facts: { ...location(ref), ...observation(ref, o, true) }, fields };
  }

  function basis(b: ComparisonBasis) {
    if (b.kind === "initial") {
      const initial = initialInput(history.loopId, acceptance);
      if (!initial) return;
      if (!b.excerpt) return { kind: b.kind, ref: initial.ref, acceptance };
      const text = excerptText(initial, b.excerpt);
      return text === undefined ? undefined : { kind: b.kind, ...b.excerpt, text };
    }
    if (b.kind === "input") {
      const inputs = visibleInputs(history, held?.sources), prior = priorBranchRefs(history);
      const i = inputs.find(r => r.localRef === b.ref);
      if (!i) return;
      const data = b.partId ? inputPartView(i, b.partId, inputs, prior, false) :
        { ...i, positions: inputDirectory(inputs, prior).find(r => r.localRef === b.ref)!.positions,
          requiresRevalidation: prior.has(b.ref) };
      return data && { kind: b.kind, ...location(b.ref), ...data };
    }
    if (b.kind === "report") {
      const r = history.rounds.find(r => r.sources?.heldId + "/report" === b.ref);
      const text = r?.evaluation?.output_summary;
      return text ? { ...b, ...location(b.ref), provenance: "author", text } : undefined;
    }
    if (b.kind === "memory") {
      const [note] = queryMemory(history, held, { memoryId: b.memoryId, versionRef: b.versionRef },
        r => ({ ref: r }));
      return isRecord(note) && note.available === true ?
        { ...b, ...location(b.versionRef), provenance: "author", note } : undefined;
    }
    return undefined;
  }

  const rows: unknown[] = [], gaps: { reason: string }[] = [];
  const readings = new Map<string, Measurement>();
  for (const role of ["basis", "previous", "current"] as const) {
    const selector = q[role];
    if (!selector) continue;
    const ref = typeof selector === "string" ? selector : selector.kind === "observation" ? selector.ref : undefined;
    const reading = ref ? measure(ref) : undefined;
    const item = reading?.facts ?? (typeof selector !== "string" ? basis(selector) : undefined);
    if (reading) readings.set(role, reading);
    if (!item) gaps.push({ reason: role + "_unavailable" });
    if (isRecord(item) && item.kind === "tool" && item.availability !== "retained_excerpt")
      gaps.push({ reason: role + "_" + item.availability });
    rows.push(item ? { role, available: true, item } : { role, available: false });
  }
  const prior = new Map<string, Measurement>();
  for (const [to, b] of readings) {
    for (const [from, a] of prior) rows.push({ role: "fields", from, to, fields: differences(a, b) });
    prior.set(to, b);
  }
  return { rows, gaps };
}
