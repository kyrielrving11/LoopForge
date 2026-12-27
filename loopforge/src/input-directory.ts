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
