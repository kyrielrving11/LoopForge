import type { DeliveryPlan, InputPart, ReceivedInput } from "./protocol.js";
import { resolveInputs } from "./round-sources.js";

/** Positions describe authority. Render facts describe the selected delivery
 * only. Neither is an acknowledgement of delivery or a new instruction. */
function indexInputs(inputs: ReceivedInput[], prior: ReadonlySet<string>) {
  const state = resolveInputs(inputs, prior);
  const unresolved = new Set(state.unresolved);
  const rows = new Map(inputs.map(input => [input.localRef, {
    input, unresolved: unresolved.has(input.localRef), requiresRevalidation: prior.has(input.localRef),
    positions: [] as (Omit<InputPart, "text" | "localRef"> & { status: string })[],
  }]));
  for (const { localRef, text, ...p } of [...state.active, ...state.retired, ...(state.priorBranch ?? [])]) {
    const status = p.changedBy ? "retired" : p.requiresRevalidation ? "requires_revalidation"
      : p.inactiveBy ? "inactive_request" : p.scope === "reference" ? "reference" : "active";
    rows.get(localRef)!.positions.push({ ...p, status });
  }
  return rows;
}

export function inputDirectory(inputs: ReceivedInput[], prior: ReadonlySet<string>, plan?: DeliveryPlan) {
  type Display = Pick<DeliveryPlan["items"][number],
    "partId" | "sourceSpan" | "form" | "sharedWith" | "reasons" | "gap">;
  const displays = new Map<string, Display[]>();
  for (const { role, ref, partId, sourceSpan, form, sharedWith, reasons, gap } of plan?.items ?? []) {
    if (role !== "input") continue;
    const display = displays.get(ref) ?? [];
    display.push({ partId, sourceSpan, form, sharedWith, reasons, gap });
    displays.set(ref, display);
  }
  return [...indexInputs(inputs, prior).values()].map(({ input: { original, ...identity }, ...state }) =>
    ({ ...identity, length: original.length, ...state, display: displays.get(identity.localRef) ?? [] }));
}

/** Share the same resolution between an exact read and a comparison. */
export function inputReader(inputs: ReceivedInput[], prior: ReadonlySet<string>, sealed: boolean) {
  const index = indexInputs(inputs, prior);
  return (ref: string, partId?: string) => {
    const row = index.get(ref);
    if (!row) return;
    const { input: i, ...state } = row;
    if (partId === undefined) return { ...i, ...state, sealed };
    const spec = i.parts?.find(p => p.id === partId);
    if (!spec) return;
    const position = state.positions.find(p => p.partId === partId);
    const status = position?.status ??
      (i.relation.kind === "withdraw" && !state.unresolved ? "withdrawal" : "unresolved");
    return { localRef: i.localRef, origin: i.origin, sourceKey: i.sourceKey, requestId: i.requestId,
      relation: i.relation, part: spec, text: i.original.slice(spec.start, spec.end),
      ...(position?.inactiveBy && { inactiveBy: position.inactiveBy }),
      ...(state.requiresRevalidation && { requiresRevalidation: true }),
      status, ...(position?.changedBy && { changedBy: position.changedBy }), sealed };
  };
}
