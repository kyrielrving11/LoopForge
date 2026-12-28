/** One projection for the work prompt and read-only orientation. Authority
 * belongs to workingInputs. Display decisions never edit the originals. */
import { createHash } from "node:crypto";
import { stableStringify } from "./stable-json.js";
import { normalizeText, uniqueNormalized } from "./token-utils.js";
import type { OperatorAcceptance, TaskDeclaration, DeliveryItem, InputPart, OperatorFocus, ReceivedInput, RoundSources } from "./protocol.js";
import { workingInputs } from "./round-sources.js";

export const inputHeadings = {
  input_focus: "Current work · source-selected requests",
  input_arrivals: "Operator requests updated this round",
  input_changes: "Changes to operator inputs",
  input_unresolved: "Unresolved operator input · verify before relying on it",
  operator_inputs: "Continuing operator inputs",
  input_prior: "Prior branch after restore. Recheck external permissions and effects before acting. Keep existing limits.",
} as const;

type Group = keyof typeof inputHeadings;
type Active = { reason: "active"; part: InputPart; sharedWith?: DeliveryItem["sharedWith"];
  indexed?: true; backgroundRef?: string };
type InputContent =
  | Active
  | { reason: "requires_revalidation"; part: InputPart }
  | { reason: "revision"; target: Omit<InputPart, "text"> }
  | { reason: "withdrawal"; original: string; indexed?: true }
  | { reason: "unresolved"; original: string };

type InputLine = InputContent & {
  ref: string;
  relation: ReceivedInput["relation"]["kind"];
  received: boolean;
};

export interface InputPlan {
  groups: Partial<Record<Group, InputLine[]>>;
  retired: { ref: string; by: string; partId?: string; span?: InputPart["span"] }[];
  earlierRetiredParts: number;
}

function address(p: Omit<InputPart, "text">) {
  return p.localRef + (p.partId ? "#" + JSON.stringify(p.partId) :
    p.span ? "[" + p.span.start + "," + p.span.end + ")" : "");
}

function scopeLabel(p: InputPart) {
  if (p.request) return (p.inactiveBy ? "Outside request scope (review only) " : "Active only for ") +
    JSON.stringify(p.request);
  if (p.scope === "reference") return "Reference only";
  return p.scope === "persistent" ? "Persistent" : "Active";
}

export const INPUT_READ_ROUTE = "[view=inputs select=read with refs=[localRef] and partId]";

/** Opening a pointer changes only the representation, never its label. */
export function renderInputLine(line: InputLine, expand = false): string {
  switch (line.reason) {
    case "active":
      return scopeLabel(line.part) + " " + address(line.part) + " " +
        (!expand && line.indexed ? INPUT_READ_ROUTE
          : !expand && line.sharedWith
            ? "[Same text as " + address(line.sharedWith) + " above. Applies independently here.]"
            : JSON.stringify(line.part.text));
    case "requires_revalidation":
      return (line.part.scope === "reference" ? "Prior reference only " :
        line.part.request ? "Prior request " + JSON.stringify(line.part.request) + " " : "Prior ") +
        address(line.part) + " " + JSON.stringify(line.part.text);
    case "revision":
      return "Revision " + line.ref + " " + line.relation + " of " + address(line.target);
    case "withdrawal":
      return "Withdrawal " + line.ref + " " + (!expand && line.indexed
        ? "[view=inputs select=read refs=" + JSON.stringify([line.ref]) + "]"
        : JSON.stringify(line.original));
    case "unresolved":
      return "Unresolved " + line.ref + " " + JSON.stringify(line.original);
  }
}

function smaller(original: string, pointer: string) {
  return pointer.length < original.length && Buffer.byteLength(pointer) < Buffer.byteLength(original);
}

/** Only explicitly optional historical text may become a read route.
 * A trusted template role is only a candidate. Require one unambiguous
 * foreground body and exact equality across the whole candidate group.
 * Never use the latest arrival, a textual heading or a past delivery as a key. */
function selectDisplay(groups: InputPlan["groups"], byRef: ReadonlyMap<string, ReceivedInput>,
    prior: ReadonlySet<string>) {
  // Only resolved withdrawals have a separate revision line for every
  // affected position. Keep that scope visible, even when the notice folds.
  for (const line of groups.input_changes ?? []) {
    if (line.reason !== "withdrawal" || line.received || prior.has(line.ref)) continue;
    const input = byRef.get(line.ref)!;
    if (input.parts || input.focusRequestIds) continue;
    if (smaller(renderInputLine(line), renderInputLine({ ...line, indexed: true }))) line.indexed = true;
  }
  if (groups.input_unresolved || groups.input_prior) return;
  type Row = InputLine & Active;
  const templates = new Map<string, { foreground: Row[]; continuing: Row[] }>();
  const edited = new Set<string>();
  const family = (i: ReceivedInput) => JSON.stringify([i.sourceKey?.source, i.requestId]);
  for (const i of byRef.values()) {
    if (i.origin === "operator" && i.relation.kind !== "new") edited.add(family(i));
  }
  const specs = new Map([...byRef.values()].flatMap(i => i.parts
    ? [[i.localRef, new Map(i.parts.map(p => [p.id, p]))] as const] : []));
  for (const group of ["input_focus", "input_arrivals", "operator_inputs"] as const) {
    for (const line of groups[group] ?? []) {
      if (line.reason !== "active" || !line.part.partId) continue;
      const spec = specs.get(line.ref)?.get(line.part.partId);
      const i = byRef.get(line.ref)!;
      if (!spec || edited.has(family(i))) continue;
      if (line.part.inactiveBy || spec.scope === "reference") {
        const { source, messageId, revision } = i.sourceKey!;
        line.backgroundRef = createHash("sha256").update(JSON.stringify([
          line.ref, source, messageId, revision, i.requestId, spec.id, spec.start, spec.end,
          spec.scope, line.part.inactiveBy, line.part.text,
        ])).digest("hex");
        if (group === "operator_inputs" && smaller(renderInputLine(line), renderInputLine({ ...line, indexed: true })))
          line.indexed = true;
        continue;
      }
      if (!spec.shareKey) continue;
      const key = JSON.stringify([i.sourceKey!.source, spec.id, spec.shareKey, spec.scope]);
      const set = templates.get(key) ?? { foreground: [], continuing: [] };
      (group === "operator_inputs" ? set.continuing : set.foreground).push(line);
      templates.set(key, set);
    }
  }
  for (const { foreground, continuing } of templates.values()) {
    if (foreground.length !== 1 || !continuing.length) continue;
    const { part } = foreground[0]!;
    if (continuing.some(line => line.part.text !== part.text)) continue;
    const sharedWith = { localRef: part.localRef, partId: part.partId! };
    for (const line of continuing) {
      const original = renderInputLine(line);
      const pointer = renderInputLine({ ...line, sharedWith });
      if (smaller(original, pointer)) line.sharedWith = sharedWith;
    }
  }
}

export function planInputs(inputs: ReceivedInput[], prior: ReadonlySet<string>, held?: RoundSources) {
  const { current, retired } = workingInputs(inputs, prior);
  const byRef = new Map(inputs.map(i => [i.localRef, i]));
  const arrivals = new Set(held?.inputs.filter(i => i.origin === "operator").map(i => i.localRef));
  const unresolved = new Set(current.unresolved);
  const selected = new Map<string, Set<string>>();
  const surviving = new Set(current.active.map(p => p.localRef));
  const seen = new Map<string, Set<string>>();
  const updated = new Map<string, Set<string>>();
  for (const i of inputs) {
    if (i.origin !== "operator" || !i.sourceKey || !i.requestId ||
        prior.has(i.localRef) || unresolved.has(i.localRef)) continue;
    const issuer = i.sourceKey.source;
    // At least one original part must survive from the time of selection.
    // A later reuse of a fully withdrawn request ID cannot inherit focus.
    if (surviving.has(i.localRef)) {
      const requests = seen.get(issuer) ?? new Set<string>();
      requests.add(i.requestId);
      seen.set(issuer, requests);
    }
    if (i.focusRequestIds)
      selected.set(issuer, new Set(i.focusRequestIds.filter(id => seen.get(issuer)?.has(id))));
    if (arrivals.has(i.localRef)) {
      const requests = updated.get(issuer) ?? new Set<string>();
      requests.add(i.requestId);
      updated.set(issuer, requests);
    }
  }

  const groups: InputPlan["groups"] = {};
  function append(group: Group, ref: string, content: InputContent) {
    const relation = byRef.get(ref)!.relation.kind;
    (groups[group] ??= []).push({ ref, relation, received: arrivals.has(ref), ...content });
  }
  // An update does not recommission every earlier whole message in its
  // family. Keep structured parts and residual spans together. Selection
  // explicitly brings a family forward, including earlier originals.
  for (const p of current.active) {
    const input = byRef.get(p.localRef)!;
    const source = input.sourceKey!.source, request = input.requestId!;
    const structured = p.partId || p.span || p.scope;
    const foreground = arrivals.has(p.localRef) || (structured && updated.get(source)?.has(request));
    const group = selected.get(source)?.has(request) ? "input_focus"
      : foreground ? "input_arrivals" : "operator_inputs";
    append(group, p.localRef, { reason: "active", part: p });
  }
  for (const p of current.priorBranch ?? [])
    append("input_prior", p.localRef, { reason: "requires_revalidation", part: p });

  const withdrawals = new Set<string>();
  for (const p of current.retired) {
    const ref = p.changedBy!;
    const kind = byRef.get(ref)!.relation.kind;
    append("input_changes", ref, { reason: "revision", target: p });
    if (kind === "withdraw") withdrawals.add(ref);
  }
  for (const ref of withdrawals)
    append("input_changes", ref, { reason: "withdrawal", original: byRef.get(ref)!.original });
  for (const ref of unresolved)
    append("input_unresolved", ref, { reason: "unresolved", original: byRef.get(ref)!.original });

  if (held) selectDisplay(groups, byRef, prior);
  const plan: InputPlan | undefined = Object.keys(groups).length ? {
    groups, earlierRetiredParts: current.earlierRetiredParts ?? 0,
    retired: retired.map(p => ({ ref: p.localRef, by: p.changedBy!,
      ...(p.partId ? { partId: p.partId } : {}), ...(p.span ? { span: p.span } : {}) })),
  } : undefined;
  return { current, plan };
}

/** The location view inherits the exact groups of the work prompt. */
export function operatorFocus(plan?: InputPlan): OperatorFocus {
  const refs = (group: Group) => [...new Set(plan?.groups[group]?.map(line => line.ref))];
  return {
    selected: refs("input_focus"),
    updated: refs("input_arrivals"),
    continuingParts: plan?.groups.operator_inputs?.length ?? 0,
    revalidationParts: plan?.groups.input_prior?.length ?? 0,
  };
}

export function orientation(plan?: InputPlan) {
  const groups = plan?.groups;
  const active = [...(groups?.input_focus ?? []), ...(groups?.input_arrivals ?? [])]
    .flatMap(line => line.reason === "active" ? [line.part] : []);
  const editsThisRound = (groups?.input_changes ?? []).flatMap(line =>
    line.received && line.reason === "revision" ? [{ ...line.target, kind: line.relation }] : []);
  return { active, editsThisRound, earlierEdits: (plan?.retired.length ?? 0) - editsThisRound.length };
}

/** Resolve scope once. Only the initial task has a body here. Historical text
 * stays at its original address, even after a partial replacement or withdrawal. */
export function taskDeclaration(acceptance: OperatorAcceptance, plan?: InputPlan,
    constraints: string[] = []): TaskDeclaration {
  const initial: OperatorAcceptance = {
    task: acceptance.task,
    success_criteria: uniqueNormalized(acceptance.success_criteria),
    hard_constraints: uniqueNormalized(acceptance.hard_constraints),
    ...(acceptance.criterion_bindings?.length && { criterion_bindings: acceptance.criterion_bindings }),
  };
  const declared = new Set([...initial.success_criteria, ...initial.hard_constraints].map(normalizeText));
  const planConstraints = uniqueNormalized(constraints).filter(text => !declared.has(normalizeText(text)));
  const requirements: TaskDeclaration["requirements"] = [];
  const unresolved: string[] = [], withdrawn: string[] = [];
  for (const group of Object.keys(inputHeadings) as Group[]) {
    for (const line of plan?.groups[group] ?? []) {
      if (line.reason === "unresolved") unresolved.push(line.ref);
      if (line.reason === "withdrawal") withdrawn.push(line.ref);
      if (line.reason !== "active" && line.reason !== "requires_revalidation") continue;
      const { text, ...part } = line.part;
      const status = line.reason === "requires_revalidation" ? "revalidate" :
        part.inactiveBy ? "inactive" : part.scope === "reference" ? "reference" : "active";
      requirements.push({ ...part, status, ...(group === "input_focus" && { selected: true }) });
    }
  }
  const declaration = { initial, planConstraints, requirements, unresolved, withdrawn };
  // Group placement can change on the next round without a change to the task.
  const revisions = requirements.map(row => stableStringify(row)).sort();
  const revision = createHash("sha256").update(stableStringify({ ...declaration, requirements: revisions })).digest("hex");
  return { revision, ...declaration };
}

export function taskIndexLines(declaration: TaskDeclaration) {
  const { requirements, unresolved, withdrawn } = declaration;
  if (!requirements.length && !unresolved.length && !withdrawn.length) return [];
  return [
    "### User updates",
    "Read current parts via view=inputs select=active or exact sources via select=read with refs and optional partId.",
    ...requirements.map(row => "- " + row.status + (row.selected ? " (selected)" : "") +
      " " + address(row) + (row.request ? " only for " + JSON.stringify(row.request) : "") +
      (row.scope === "persistent" ? " (persistent)" : "")),
    ...withdrawn.map(ref => "- Withdrawal " + ref),
    ...unresolved.map(ref => "- Unresolved · check before acting " + ref),
    "",
  ];
}
