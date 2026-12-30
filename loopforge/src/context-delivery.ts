/** Selection is a pure projection. Compiling or reading never confirms delivery. */
import type { ToolObservationView } from "./tool-observations.js";
import { excerptText, type initialInput } from "./initial-input.js";
import { stableStringify } from "./stable-json.js";
import { createHash } from "node:crypto";
import type {
  DeliveryEvent, DeliveryItem, DeliveryPlan, EvidencePosture, LoopMemoryView, MachineObservation,
  PromptArtifact, RoundSources,
} from "./protocol.js";
import { LOOP_MEMORY_LIMITS } from "./memory-patch.js";

export const DELIVERY_RULES = "4.2/review-priority";

/** Transient verification material. Never persisted in receipts. */
export type RenderedInput = DeliveryItem & { expectedText?: string };
export type InputChoices = Map<string, "expand" | "display_budget">;
export const inputKey = (ref: string, partId: string) => JSON.stringify([ref, partId]);
export function digest(value: unknown): string {
  return createHash("sha256").update(stableStringify(value)).digest("hex");
}

export function observation(ref: string, o: MachineObservation, detail = false) {
  return { ref, providerId: o.providerId, kind: o.kind, phase: o.phase,
    startedAt: o.startedAt, finishedAt: o.finishedAt, status: o.status,
    ...(o.kind === "command" ? { commandId: o.data.commandId, exitCode: o.data.exitCode,
      configHash: o.data.configHash, truncated: o.data.truncated,
      ...(detail ? { stdoutExcerpt: o.data.stdoutExcerpt, stderrExcerpt: o.data.stderrExcerpt,
        stdoutSha256: o.data.stdoutSha256, stderrSha256: o.data.stderrSha256 } : {}) } : {}),
    ...(o.kind === "git" && detail ? { head: o.data.head, dirty: o.data.dirty, coverage: o.data.coverage } : {}) };
}

interface EvidenceRound {
  sources?: RoundSources;
  beforeEvidence?: readonly MachineObservation[];
  afterEvidence?: readonly MachineObservation[];
}

/** Index only rounds already selected by the caller, and only on first
 * use. A held attempt may expose before evidence, never after evidence. */
export function observationLookup(rounds: readonly EvidenceRound[], held?: EvidenceRound | null) {
  let committed: Map<string, EvidenceRound> | undefined;
  return (ref: string): MachineObservation | undefined => {
    const match = /^([^/]+)\/(before|after)\/(0|[1-9]\d*)$/.exec(ref);
    if (!match) return;
    const [, id, phase, raw] = match;
    const index = Number(raw);
    if (!Number.isSafeInteger(index)) return;
    if (held?.sources?.heldId === id) return phase === "before" ? held?.beforeEvidence?.[index] : undefined;
    if (!committed) {
      committed = new Map();
      for (const r of rounds) if (r.sources) committed.set(r.sources.heldId, r);
    }
    const round = committed.get(id!);
    return phase === "before" ? round?.beforeEvidence?.[index] : round?.afterEvidence?.[index];
  };
}

/** Two clocks. A received instruction cannot establish a filesystem delta,
 * and an empty or unknown Git observation says nothing about new inputs. */
export function boundaryChanges(held?: RoundSources, previous?: EvidencePosture | null) {
  const workspace = previous?.workspace;
  const files = workspace?.status !== "observed" ? "unknown"
    : workspace.changedPathCount > 0 || workspace.headMoved === true ? "changed"
    : workspace.headMoved === null ? "paths_unchanged_head_unknown" : "unchanged";
  const arrivals = held?.inputs ?? [];
  const operator = arrivals.filter(i => i.origin === "operator").length;
  return { heldId: held?.heldId, operator, relayed: arrivals.length - operator,
    workspace: { round: previous?.round ?? null, files } };
}

/** These events refresh the current attempt. The original context mode
 * describes how the attempt began, not how often to repeat its opening. */
export function isHeldUpdate(event: DeliveryEvent): boolean {
  return event === "input" || event === "dream" || event === "assistance" || event === "tool_observation";
}

export interface DeliveryContext {
  changes?: ReturnType<typeof boundaryChanges>;
  event: DeliveryEvent;
  scope: string;
  head: string;
  independent: boolean;
  initial?: ReturnType<typeof initialInput>;
  observationAt?: (ref: string) => MachineObservation | undefined;
  toolAt?: (ref: string) => ToolObservationView | undefined;
}

type Candidate = { item: DeliveryItem; line?: string; priority: number };

/** Rank complete bodies within each group, preserving author order. The
 * mandatory count and read route survive even when the soft target is zero. */
export function memoryDisplay(view: LoopMemoryView, context?: DeliveryContext, chars = Infinity,
    inputCosts?: ReadonlyMap<string, number>) {
  const entries = new Map(view.entries.map(e => [e.id, e]));
  const versions = new Map(view.versions.map(v => [v.id, v]));
  const groups = new Map<string, Candidate>();
  const opening = context?.independent ? view.opening : undefined;
  function memory(id: string, priority: number, reason: string) {
    const entry = entries.get(id), version = versions.get(id);
    if (!entry || !version) throw new Error("Memory selection is not in the visible snapshot");
    const key = "memory:" + id;
    const prior = groups.get(key);
    if (prior) { prior.item.reasons.push(reason); return; }
    groups.set(key, { priority, line: "- [" + id + "] (r" + entry.round + ") " + entry.text,
      item: { ref: id, role: "memory", version: version.versionRef, form: "body", reasons: [reason] } });
  }
  for (const id of view.showNext) memory(id, 1, "show_next");
  for (const choice of opening?.items ?? []) {
    const { kind, ref, version } = choice;
    if (kind === "memory") { memory(ref, 2, "opening"); continue; }
    if (choice.kind === "initial") {
      const { start, end } = choice;
      const text = excerptText(context?.initial, choice);
      groups.set(JSON.stringify([kind, ref, start, end]), { priority: 2,
        ...(text !== undefined && { line: "Initial task [" + start + "," + end + ") " + JSON.stringify(text) }),
        item: { ref, role: kind, sourceSpan: { start, end }, version, form: "body", reasons: ["opening"] } });
      continue;
    }
    if (choice.kind === "input") {
      groups.set(inputKey(ref, choice.partId), { priority: 2, item: {
        ref, role: kind, partId: choice.partId, version, form: "body", reasons: ["opening"],
      } });
      continue;
    }
    const o = context?.observationAt?.(ref);
    const sample = o ? observation(ref, o, true) : context?.toolAt?.(ref);
    const line = sample && "Recorded observation " + JSON.stringify(sample);
    groups.set(kind + ":" + ref, { priority: 2, line, item: {
      ref, role: kind, version, form: "body", reasons: ["opening"],
    } });
  }
  for (const id of view.expanded) memory(id, 3, "expanded");
  const candidates = [...groups.values()].sort((a, b) => a.priority - b.priority);
  const bodies = candidates.filter(c => c.item.role === "memory");
  const selectedInputs = candidates.filter(c => c.item.role === "input").length;
  const revisit = view.versions.filter(v => v.revisit).length;
  const shelved = view.entries.length - bodies.length;
  const lookup = "loopforge_status(view=memory)";
  const directory = lookup + (!view.entries.length ? "" : context?.independent && shelved
    ? " · directory · methods or open questions?" : " · memoryIds for text · search for excerpts");
  const header = (remaining: number, deferred: number, notice = false, route = directory) => {
    const counts = [
      view.entries.length && view.entries.length + (view.entries.length === 1 ? " entry" : " entries"),
      shelved && shelved + " shelved",
      remaining && remaining + " omitted",
    ].filter(Boolean).join(" · ");
    return [
      counts,
      route,
      notice && revisit && revisit + " marked for review · view=memory section=revisit",
      opening && "Independent opening · recorded facts and author selections. Read view=current select=restore or view=history for observation refs.",
      selectedInputs && selectedInputs + (selectedInputs === 1 ? " input selected" : " inputs selected") +
        (deferred ? " · " + deferred + " deferred by budget" : "") + ". Read pointers via view=inputs.",
    ].filter(Boolean).join("\n");
  };
  // An exact fit needs no omission notice. Reserve its cost only when
  // some work actually cannot fit, before choosing a partial display.
  const full = header(0, 0);
  let fullBytes = Buffer.byteLength(full), fullLength = full.length;
  const fits = candidates.every(({ item, line }) => {
    if (item.role === "input") fullLength += inputCosts?.get(inputKey(item.ref, item.partId!)) ?? 0;
    else if (line) {
      fullLength += line.length + 1;
      fullBytes += Buffer.byteLength(line) + 1;
    } else return false;
    return fullLength <= chars && fullBytes <= LOOP_MEMORY_LIMITS.displayBytes;
  });
  const base = fits ? full : header(candidates.length - selectedInputs, selectedInputs);
  let bytes = Buffer.byteLength(base), length = base.length;
  const blocked = new Set<number>();
  const lines: string[] = [], items: DeliveryItem[] = [];
  const shown: string[] = [], omitted: string[] = [];
  const inputChoices: InputChoices = new Map();
  let deferredInputs = 0;
  function show(item: DeliveryItem, line: string): boolean {
    const size = Buffer.byteLength(line) + 1;
    if (bytes + size > LOOP_MEMORY_LIMITS.displayBytes || length + line.length + 1 > chars) return false;
    item.range = [length + 1, length + 1 + line.length];
    lines.push(line);
    bytes += size;
    length += line.length + 1;
    return true;
  }
  for (const { priority, item, line } of candidates) {
    // Reserve only the additional prompt space in author order. Input
    // bodies stay in their source section, outside the memory byte cap.
    if (item.role === "input") {
      const key = inputKey(item.ref, item.partId!);
      const extra = inputCosts?.get(key);
      if (extra === undefined) throw new Error("Opening input is not in the visible work plan");
      if (!extra || (!blocked.has(priority) && length + extra <= chars)) {
        chars -= extra;
        inputChoices.set(key, "expand");
      } else {
        blocked.add(priority);
        deferredInputs++;
        inputChoices.set(key, "display_budget");
      }
      continue;
    }
    const body = item.role === "memory" && item.form === "body";
    if (line && !blocked.has(priority) && show(item, line)) {
      if (body) shown.push(item.ref);
    } else {
      if (line) blocked.add(priority);
      if (body) omitted.push(item.ref);
      item.form = line ? "pointer" : "omit";
      item.gap = line ? "display_budget" : "unavailable";
    }
    items.push(item);
  }
  // Choose hints after bodies and input reservations. Keep the review route
  // even in an oversized mandatory prompt when nothing competes with it.
  const gaps = items.filter(i => i.gap).length;
  const fitsHeader = (text: string) => length + text.length - base.length <= chars &&
    bytes + Buffer.byteLength(text) - Buffer.byteLength(base) <= LOOP_MEMORY_LIMITS.displayBytes;
  const review = revisit > 0 && ((!lines.length && selectedInputs === deferredInputs) ||
    fitsHeader(header(gaps, deferredInputs, true)));
  let top = header(gaps, deferredInputs, review);
  if (context?.independent && omitted.length) {
    // Bound the example, not the selection. Draft retains the full gap list.
    const memoryIds = omitted.slice(0, 3);
    const more = omitted.length > memoryIds.length ? " · more IDs via view=current select=draft" : "";
    const read = "loopforge_status(" + JSON.stringify({ view: "memory", memoryIds }) + ")" + more;
    const routes = shelved ? [directory + "\nOmitted notes · " + read, read] : [read];
    // Even the fallback fits in the existing mandatory directory line.
    top = routes.map(route => header(gaps, deferredInputs, review, route)).find(fitsHeader)
      ?? header(gaps, deferredInputs, review, lookup + " · IDs via view=current select=draft");
  }
  for (const item of items) if (item.range) item.range = item.range.map(n => n + top.length - base.length);
  return { text: [top, ...lines].join("\n"), items, shown, omitted, inputChoices, openingSource: opening?.source };
}

export function planDelivery(artifact: PromptArtifact, context: DeliveryContext,
  sections: { id: string; text: string; mandatory: boolean; inputItems?: RenderedInput[] }[],
  display: ReturnType<typeof memoryDisplay>, budget: number): DeliveryPlan {
  const { renderedPrompt: prompt, promptHash, stateHash } = artifact;
  const items: DeliveryItem[] = [];
  const requiredGaps: string[] = [];
  const bodies = new Map<string, number[]>();
  const pending = new Map(display.inputChoices);
  let cursor = 0;
  for (const id of artifact.sections) {
    const section = sections.find(s => s.id === id)!;
    const start = prompt.indexOf(section.text, cursor);
    if (start < 0) {
      if (section.mandatory) requiredGaps.push(id);
      else items.push({ ref: id, role: "section", version: stateHash, reasons: ["optional"],
        form: "notice", gap: "truncated" });
      continue;
    }
    cursor = start + section.text.length;
    items.push({ role: "section", ref: id, version: stateHash, range: [start, cursor],
      reasons: [section.mandatory ? "required" : "optional"], form: "body" });
    if (section.inputItems) {
      for (const { expectedText, ...item } of section.inputItems) {
        const range = item.range?.map(n => start + n);
        if (range && (range[0]! < start || range[1]! > cursor ||
            prompt.slice(...range) !== section.text.slice(...item.range!))) requiredGaps.push(item.ref);
        if (expectedText !== undefined && item.partId && range) {
          // The primary must already have rendered in this very prompt.
          // Resolve by identity and actual offsets, never by finding a label.
          const json = JSON.stringify(expectedText);
          const link = item.sharedWith;
          const body = link ? bodies.get(inputKey(link.localRef, link.partId))
            : [range[1]! - json.length, range[1]!];
          if (!body || (!link && body[0]! < range[0]!) || prompt.slice(...body) !== json)
            throw new Error("Unverified input body for " + item.ref);
          item.bodyRange = body;
          if (!link) bodies.set(inputKey(item.ref, item.partId), body);
        }
        if (item.partId && item.reasons.includes("opening")) {
          const key = inputKey(item.ref, item.partId);
          const choice = pending.get(key);
          if (!choice || !range || (choice === "expand"
            ? item.form !== "body" || !item.bodyRange : item.gap !== choice)) requiredGaps.push(item.ref);
          pending.delete(key);
        }
        items.push({ ...item, ...(range ? { range } : {}) });
      }
    }
    if (id === "loop_memory") {
      const offset = section.text.indexOf(display.text);
      if (offset < 0) { requiredGaps.push(id); continue; }
      for (const item of display.items) {
        const range = item.range?.map(n => start + offset + n);
        if (range && prompt.slice(range[0], range[1]) !==
          display.text.slice(item.range![0], item.range![1])) requiredGaps.push(item.ref);
        items.push({ ...item, ...(range ? { range } : {}) });
      }
    }
  }
  for (const ref of artifact.droppedSections) items.push({ ref, role: "section", version: stateHash,
    reasons: ["optional"], form: "omit", gap: "soft_budget" });
  if (pending.size) throw new Error("Missing selected input from delivery");
  if (requiredGaps.length) throw new Error("Missing mandatory payload section: " + requiredGaps.join(", "));
  const snapshotRef = digest([context.scope, context.head, stateHash, artifact.roundId, artifact.attempt]);
  const omitted = items.filter(i => i.gap).length;
  const description = { rules: DELIVERY_RULES, snapshotRef, event: context.event,
    purpose: "work" as const, scope: context.scope, capabilityRef: "visible_branch/v3",
    ...(display.openingSource ? { openingSource: display.openingSource } : {}),
    items, coverage: omitted ? "partial" as const : "complete" as const, requiredGaps, omitted,
    promptBytes: Buffer.byteLength(prompt), softOverflow: Math.max(0, prompt.length - budget) };
  return { ...description, deliveryRef: digest([description, promptHash]) };
}

/** Confirmed handoffs retain the plan and hash, without storing another
 * prompt. Digest comparisons cover the choices and their original offsets. */
export function validPlan(plan: DeliveryPlan, promptHash: string): boolean {
  if (!plan || plan.rules !== DELIVERY_RULES || !Array.isArray(plan.items) ||
      !Array.isArray(plan.requiredGaps) || plan.requiredGaps.length ||
      !/^[0-9a-f]{64}$/.test(promptHash)) return false;
  const { deliveryRef, ...facts } = plan;
  return digest([facts, promptHash]) === deliveryRef;
}

export function verifiedDelivery(artifact?: PromptArtifact): DeliveryPlan | undefined {
  const plan = artifact?.delivery;
  if (!artifact || !plan || !validPlan(plan, artifact.promptHash) ||
      createHash("sha256").update(artifact.renderedPrompt).digest("hex") !== artifact.promptHash ||
      plan.promptBytes !== Buffer.byteLength(artifact.renderedPrompt)) return;
  return plan;
}
