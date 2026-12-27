import type { DeliveryPlan, InputPart, ReceivedInput } from "./protocol.js";
import { resolveInputs } from "./round-sources.js";

/** Positions describe authority. Render facts describe the selected delivery
 * only. Neither is an acknowledgement of delivery or a new instruction. */
export function inputDirectory(inputs: ReceivedInput[], prior: ReadonlySet<string>, plan?: DeliveryPlan) {
  const state = resolveInputs(inputs, prior);
  const unresolved = new Set(state.unresolved);
  const rows = new Map(inputs.map(({ original, ...identity }) => [identity.localRef, {
    ...identity, length: original.length, unresolved: unresolved.has(identity.localRef),
    requiresRevalidation: prior.has(identity.localRef),
    positions: [] as (Omit<InputPart, "text" | "localRef"> & { status: string })[],
    display: [] as Pick<DeliveryPlan["items"][number],
      "partId" | "sourceSpan" | "form" | "sharedWith" | "reasons" | "gap">[],
  }]));
  for (const { localRef, text, ...p } of [...state.active, ...state.retired, ...(state.priorBranch ?? [])]) {
    const status = p.changedBy ? "retired" : p.requiresRevalidation ? "requires_revalidation"
      : p.inactiveBy ? "inactive_request" : p.scope === "reference" ? "reference" : "active";
    rows.get(localRef)!.positions.push({ ...p, status });
  }
  for (const { role, ref, partId, sourceSpan, form, sharedWith, reasons, gap } of plan?.items ?? []) {
    if (role === "input") rows.get(ref)?.display.push({ partId, sourceSpan, form, sharedWith, reasons, gap });
  }
  return [...rows.values()];
}

/** Share the same resolution between an exact read and a comparison. */
export function inputPartView(i: ReceivedInput, partId: string, inputs: ReceivedInput[],
    prior: ReadonlySet<string>, sealed: boolean) {
  const spec = i.parts?.find(p => p.id === partId);
  if (!spec) return;
  const resolved = resolveInputs(inputs, prior);
  const matches = (p: { localRef: string; partId?: string }) =>
    p.localRef === i.localRef && p.partId === spec.id;
  const edit = resolved.retired.find(matches);
  const active = resolved.active.find(matches);
  const status = edit ? "retired" : resolved.priorBranch?.some(matches) ? "requires_revalidation"
    : !active ? (i.relation.kind === "withdraw" && !resolved.unresolved.includes(i.localRef)
      ? "withdrawal" : "unresolved") : active.inactiveBy ? "inactive_request"
    : active.scope === "reference" ? "reference" : "active";
  return { localRef: i.localRef, origin: i.origin, sourceKey: i.sourceKey, requestId: i.requestId,
    relation: i.relation, part: spec, text: i.original.slice(spec.start, spec.end),
    ...(active?.inactiveBy ? { inactiveBy: active.inactiveBy } : {}),
    ...(prior.has(i.localRef) ? { requiresRevalidation: true } : {}),
    status, ...(edit ? { changedBy: edit.changedBy } : {}), sealed };
}
