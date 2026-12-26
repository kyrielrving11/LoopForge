/** One projection for the work prompt and read-only orientation. Authority
 * belongs to workingInputs. Presentation may only move surviving parts. */
import type { InputPart, OperatorFocus, ReceivedInput, RoundSources } from "./protocol.js";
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
type InputContent =
  | { reason: "active" | "requires_revalidation"; part: InputPart }
  | { reason: "revision"; target: Omit<InputPart, "text"> }
  | { reason: "withdrawal" | "unresolved"; original: string };

type InputLine = InputContent & {
  ref: string;
  relation: ReceivedInput["relation"]["kind"];
  received: boolean;
};

export interface InputPlan {
  groups: Partial<Record<Group, InputLine[]>>;
  retired: { ref: string; by: string }[];
  earlierRetiredParts: number;
}

function address(p: Omit<InputPart, "text">) {
  return p.localRef + (p.partId ? "#" + JSON.stringify(p.partId) :
    p.span ? "[" + p.span.start + "," + p.span.end + ")" : "");
}

/** Keep originals and positions structured until the prompt is rendered. */
export function renderInputLine(line: InputLine): string {
  switch (line.reason) {
    case "active": case "requires_revalidation":
      return (line.reason === "active" ? "Active " : "Prior ") +
        address(line.part) + " " + JSON.stringify(line.part.text);
    case "revision":
      return "Revision " + line.ref + " " + line.relation + " of " + address(line.target);
    case "withdrawal": case "unresolved":
      return (line.reason === "withdrawal" ? "Withdrawal " : "Unresolved ") +
        line.ref + " " + JSON.stringify(line.original);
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
  // Keep supplements, residual spans and their active antecedents together.
  // Order within a group follows the source, never a lexical sort of IDs.
  for (const p of current.active) {
    const input = byRef.get(p.localRef)!;
    const source = input.sourceKey!.source, request = input.requestId!;
    const group = selected.get(source)?.has(request) ? "input_focus"
      : updated.get(source)?.has(request) ? "input_arrivals" : "operator_inputs";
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

  const plan: InputPlan | undefined = Object.keys(groups).length ? {
    groups, earlierRetiredParts: current.earlierRetiredParts ?? 0,
    retired: retired.map(p => ({ ref: p.localRef, by: p.changedBy! })),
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
