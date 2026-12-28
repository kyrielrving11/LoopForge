/** Single-pass prompt renderer for canonical LoopForge state.
 *
 * L0/L1/L2 control state density only. Reasoning strategy belongs to the
 * external Agent. Mandatory task, hard-constraint, and verification sections
 * are never truncated and always render. Budgets are soft CEILINGS applied
 * to optional sections: optional sections are appended in priority order
 * while the rendered length stays under the level's budget, and the rest are
 * dropped from the prompt (the dropped content stays derivable from the
 * vault). Prompt length can exceed the ceiling when the mandatory sections
 * alone are over it — truncation of mandatory content never happens.
 */

import { createHash } from "node:crypto";
import type { CanonicalLoopState } from "./canonical-state.js";
import {
  CURRENT_USER_INSTRUCTION_AUTHORITY,
  formatCriterionRows,
  constraintProvenanceLabel,
  hashCanonicalState,
  partitionActiveConstraints,
} from "./canonical-state.js";
import type {
  PromptArtifact,
  PromptContextMode,
  PromptContextReason,
} from "./protocol.js";
import { PROMPT_ARTIFACT_SCHEMA_VERSION } from "./protocol.js";
import { inputKey, memoryDisplay, planDelivery, type DeliveryContext, type InputChoices, type RenderedInput } from "./context-delivery.js";
import { inputHeadings, renderInputLine, type InputPlan } from "./input-plan.js";
import {
  MACHINE_EVIDENCE_AUTHORITY,
  formatEvidencePostureLines,
  formatEvidencePostureSummary,
} from "./evidence-posture-view.js";
import {
  GUIDANCE_ID,
  renderSelfEvalBlock,
  renderSubmitLine,
} from "./submission-guidance.js";
import type { PromptLevel } from "./prompt-policy.js";
import {
  deriveCriterionId,
  deriveFindingId,
  deriveItemId,
  normalizeText,
} from "./token-utils.js";
import { roundGateActionFor } from "./round-gate.js";
import { LOST_HANDLE_ROUTING } from "./recovery-guidance.js";
import {
  promptContextPairIssue,
} from "./context-boundary.js";
import {
  formatContextBoundaryLabel,
  renderInvocationLostCheck,
  renderInvocationSpan,
  renderRoundGuidance,
} from "./round-guidance.js";
import { renderOperatorAssistancePrompt } from "./operator-assistance.js";
import {
  assertPromptCoverage,
  derivePromptCoverage,
  type ActiveNormativeId,
  type CoverageKind,
} from "./prompt-coverage.js";


export interface PromptBudgets {
  l0: number;
  l1: number;
  l2: number;
}

export const DEFAULT_PROMPT_BUDGETS: PromptBudgets = {
  // v4.1.1: aligned with the policy default. Density is decided by the context
  // boundary, never by a small character target.
  l0: 20000,
  // L1/L2 normally start a clean-context Agent invocation and carry a bounded
  // projection. These are high safety ceilings, not targets for routine
  // memory omission.
  l1: 50000,
  l2: 100000,
};

export interface PromptAssemblyInput {
  handoff?: ReturnType<typeof import("./committed-round.js").directHandoff>;
  delivery?: DeliveryContext;
  state: CanonicalLoopState;
  level: PromptLevel;
  budgets?: Partial<PromptBudgets>;
  attempt?: number;
  /** v3.9.4: the committed Agent-recovery facts, from the SAME
   *  `committedRecoveryBrief` the state file renders. Present only while a
   *  committed rollback directive is the current redo boundary. */
  recoveryBrief?: string[];
  /** v4.0.2/v4.0.4: the compiler-derived context boundary. REQUIRED: the
   *  assembler has no fallback, so the compiler remains the single derivation
   *  point. Not Agent input. */
  contextMode: PromptContextMode;
  contextReason: PromptContextReason;
  /** v4.0.3: compile warnings recorded on the artifact by the assembler
   *  itself, so a direct `compileLoop` caller gets a complete artifact
   *  without a driver-side post-fix. */
  warnings?: string[];
}

interface Section {
  id: string;
  text: string;
  /** Input ranges relative to this exact section, before priority ordering. */
  inputItems?: RenderedInput[];
  mandatory: boolean;
  /** v3.9.4: the active normative ids this section actually rendered. A
   *  narrative section declares `[]`; coverage is computed from these
   *  declarations, never by scanning the prompt text. */
  coverageIds: string[];
  /** v4.0.3: optional sections default to partial rendering when only some
   *  room remains. */
  allowPartial?: boolean;
}

function section(title: string, body: string): string {
  return body.trim() ? `### ${title}\n${body.trim()}\n\n` : "";
}

function bullets(values: string[], prefix = "- "): string {
  return values.map((value) => `${prefix}${value}`).join("\n");
}

/** v4.1.4: the round gate owns the ONE action table for its checks.
 *  Re-exported here for the existing coverage test. */
export { roundGateActionFor } from "./round-gate.js";

/** v3.9.7: the ONE finding renderer. The `f-` id is the stable handle the
 *  Agent can cite; the detail names an observed fact or declared combination. Actions are attached by
 *  `verificationText` once per check, so repeated findings never repeat the
 *  same continuation line. */
function verificationFlagLine(
  flag: CanonicalLoopState["verificationFlags"][number],
): string {
  const icon = flag.severity === "error"
    ? "🚫"
    : flag.severity === "warn" ? "⚠️" : "ℹ️";
  const ref = flag.ref ? ` [ref: \`${flag.ref}\`]` : "";
  return `- [\`${deriveFindingId(flag)}\`] ${icon} [${flag.check}] ` +
    `\`${flag.field}\` — ${flag.detail}${ref}`;
}

function verificationText(state: CanonicalLoopState): string {
  // Group actions by check. The highest severity in a group decides the
  // label, and the action renders once at the group's first finding.
  const actions = new Map<string, { label: string; action: string }>();
  for (const flag of state.verificationFlags) {
    if (flag.severity === "info") continue;
    const existing = actions.get(flag.check);
    if (!existing || flag.severity === "error") {
      const action = roundGateActionFor(flag.check);
      if (action === null) {
        actions.delete(flag.check);
        continue;
      }
      actions.set(flag.check, {
        label: flag.severity === "error" ? "Fix" : "Action",
        action,
      });
    }
  }
  const lines: string[] = [];
  const renderedActions = new Set<string>();
  for (const flag of state.verificationFlags) {
    lines.push(verificationFlagLine(flag));
    const action = actions.get(flag.check);
    if (action && !renderedActions.has(flag.check)) {
      lines.push(`  → ${action.label}: ${action.action}`);
      renderedActions.add(flag.check);
    }
  }
  // No verdict line. The findings name the observation or declaration
  // combination that caused the retry; the notice above them states the
  // decision.
  return lines.join("\n");
}

/** v3.9.4: the ONE identity of a text in the prompt's normative namespaces.
 *  A criterion keeps its cr-* even when it also appears in an active list;
 *  metadata supplies the id for everything else. */
function identityForText(state: CanonicalLoopState, text: string): string {
  // Criteria identity wins even if a stale/hand-built metadata row disagrees.
  const status = state.criterionStatuses.find(
    (criterion) => normalizeText(criterion.text) === normalizeText(text),
  );
  if (status) return status.id;
  if (state.successCriteria.some(
    (criterion) => normalizeText(criterion) === normalizeText(text))) {
    return deriveCriterionId(text);
  }
  const meta = state.constraintMetadata.find((entry) => entry.text === text);
  if (meta) return meta.id;
  return `c-${deriveItemId(text)}`;
}

/** v3.9.4: active constraint rows with their real ids. Shared by the hard
 *  and other partitions. */
function constraintLines(
  state: CanonicalLoopState,
  texts: ReadonlyArray<string>,
): string {
  return texts.map((text) => {
    const meta = state.constraintMetadata.find((entry) => entry.text === text);
    return `- [\`${identityForText(state, text)}\`] ${text}` +
      constraintProvenanceLabel(meta);
  }).join("\n");
}

/** v4.0.1: the active normative id set coverage must prove. The set is
 *  derived directly from the canonical state; sections render independently
 *  and declare the ids they emitted. There is no prompt-request movement any
 *  more, so a second "normative object" representation is unnecessary. */
function activeNormativeIds(
  state: CanonicalLoopState,
  recoveryBrief?: ReadonlyArray<string>,
): ActiveNormativeId[] {
  const out: ActiveNormativeId[] = [];
  const partition = partitionActiveConstraints(state);
  for (const text of [...partition.hard, ...partition.other]) {
    out.push({ id: identityForText(state, text), kind: "constraint" });
  }
  for (const text of partition.criteria) {
    out.push({ id: identityForText(state, text), kind: "criterion" });
  }
  for (const flag of state.verificationFlags) {
    out.push({ id: deriveFindingId(flag), kind: "finding" });
  }
  const brief = state.recoveryBrief ?? recoveryBrief;
  if (brief && brief.length > 0) out.push({ id: "recovery", kind: "recovery" });

  const rank: Record<CoverageKind, number> = {
    recovery: 0,
    criterion: 3,
    constraint: 4,
    finding: 6,
  };
  const byId = new Map<string, ActiveNormativeId>();
  for (const object of out) {
    const existing = byId.get(object.id);
    if (!existing || rank[object.kind] < rank[existing.kind]) {
      byId.set(object.id, object);
    }
  }
  return [...byId.values()].sort((left, right) =>
    rank[left.kind] - rank[right.kind] ||
    (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
}


/** The state-file pointer for a fixed reference heading. */
function statePointer(state: CanonicalLoopState, heading: string): string | null {
  return state.stateFilePath
    ? `→ \`${state.stateFilePath}#${heading}\``
    : null;
}

function idsInline(ids: ReadonlyArray<string>): string {
  return ids.map((id) => `\`${id}\``).join(", ");
}

function inputExpansionCosts(plan?: InputPlan) {
  const costs = new Map<string, number>();
  for (const lines of Object.values(plan?.groups ?? {})) {
    for (const line of lines) {
      if (line.reason !== "active" || !line.part.partId) continue;
      const extra = line.indexed || line.sharedWith
        ? renderInputLine(line, true).length - renderInputLine(line).length : 0;
      costs.set(inputKey(line.ref, line.part.partId), extra);
    }
  }
  return costs;
}

function operatorSections(plan: InputPlan, choices?: InputChoices): Section[] {
  const sections: Section[] = [];
  for (const id of Object.keys(inputHeadings) as (keyof typeof inputHeadings)[]) {
    const lines = plan.groups[id];
    if (!lines?.length) continue;
    const route = sections.length ? "" : " · view=inputs for originals";
    let text = "### " + inputHeadings[id] + route + "\n";
    const inputItems: RenderedInput[] = [];
    for (const line of lines) {
      const start = text.length;
      const part = "part" in line ? line.part : undefined;
      const choice = part?.partId && choices?.get(inputKey(line.ref, part.partId));
      const expand = choice === "expand";
      text += renderInputLine(line, expand);
      const sharedWith = !expand && line.reason === "active" && line.sharedWith;
      const indexed = !expand && line.reason === "active" && line.indexed;
      const reasons = line.reason !== "active" ? [line.reason]
        : part?.inactiveBy ? ["inactive_request", "by:" + part.inactiveBy]
        : part?.scope === "reference" ? ["reference"] : ["active", ...(part?.scope ? [part.scope] : [])];
      inputItems.push({ role: "input", ref: line.ref, version: line.ref,
        ...(part?.span ? { sourceSpan: part.span } : {}),
        ...(part?.partId ? { partId: part.partId, ...(!indexed ? { expectedText: part.text } : {}) } : {}),
        ...(sharedWith ? { sharedWith } : {}),
        ...(line.reason === "active" && line.backgroundRef && !choice ? { backgroundRef: line.backgroundRef } : {}),
        ...(choice === "display_budget" ? { gap: choice } : {}),
        reasons: [...reasons, line.relation, id, ...(line.received ? ["received_this_round"] : []),
          ...(choice ? ["opening"] : []), ...(sharedWith ? ["shared_verbatim"] : []),
          ...(indexed ? ["read_on_demand"] : [])],
        form: sharedWith || indexed ? "pointer" : line.reason === "revision" ? "notice" : "body",
        range: [start, text.length] });
      text += "\n";
    }
    if (id === "input_changes") {
      for (const { ref, by, partId, span } of plan.retired) inputItems.push({ role: "input", ref,
        ...(partId ? { partId } : {}), ...(span ? { sourceSpan: span } : {}),
        version: ref, form: "omit", reasons: ["retired", "by:" + by] });
      if (plan.earlierRetiredParts)
        text += plan.earlierRetiredParts + " earlier retired parts: see view=inputs.\n";
    }
    sections.push({ id, text: text + "\n", mandatory: true, coverageIds: [], inputItems });
  }
  return sections;
}

/** The normative sections. Fresh (L2) prompts inline the
 *  governance body once. A continuing invocation (L1/L0) renders the same
 *  active IDs as a list plus a pointer to the state file; hard constraints
 *  stay inline because they are short, immutable and binding. */
function commonMandatorySections(
  state: CanonicalLoopState,
  level: "l0" | "l1" | "l2",
  recoveryBrief: ReadonlyArray<string> | undefined,
): Section[] {
  const partition = partitionActiveConstraints(state);
  const overlap = state.hardConstraints.filter(text =>
    partition.criteria.some(c => normalizeText(c) === normalizeText(text)));
  const hard = partition.hard;
  const other = partition.other;
  const inlineGovernance = level === "l2" || !state.stateFilePath;
  const sections: Section[] = [];
  // v4.1.7: the Original Operator Task is one line under the objective, not
  // its own heading. The content (full text inline or the same state pointer)
  // is unchanged.
  const operatorTaskLine =
    state.operatorTask && state.operatorTask.trim() !== state.objective.trim()
      ? "Original Operator Task: " + (inlineGovernance
          ? state.operatorTask
          : statePointer(state, "initial-operator-task")!)
      : null;
  const objectiveText = operatorTaskLine
    ? `${state.objective}\n${operatorTaskLine}`
    : state.objective;
  const instruction = state.currentUserInstruction;
  const relaySection = (title: string, text: string) =>
    section(title + " · unverified relay", CURRENT_USER_INSTRUCTION_AUTHORITY + "\n" + JSON.stringify(text));
  const task = state.currentTask?.trim();
  const objectiveTitle = state.inputPlan
    ? (operatorTaskLine ? "Loop objective" : "Initial operator task · loop objective")
    : task === state.objective.trim() ? "Objective / Current Task" : "Objective";
  sections.push({ id: "objective", text: section(objectiveTitle, objectiveText),
    mandatory: true, coverageIds: [] });
  if (task && task !== state.objective.trim()) {
    sections.push({
      id: "current_task",
      text: instruction === task
        ? relaySection("Current Task", instruction)
        : section("Current Task", task),
      mandatory: true,
      coverageIds: [],
    });
  }

  if (state.inputPlan) sections.push(...operatorSections(state.inputPlan));
  if (instruction &&
      instruction !== task &&
      instruction !== state.objective.trim()) {
    sections.push({
      id: "current_user_instruction",
      text: relaySection("Current User Instruction", instruction),
      mandatory: true,
      coverageIds: [],
    });
  }

  const operatorAssistance = renderOperatorAssistancePrompt(state.operatorAssistance);
  if (operatorAssistance) {
    sections.push({
      id: "operator_assistance",
      text: section("Operator Assistance (current round)", operatorAssistance),
      mandatory: true,
      coverageIds: [],
    });
  }

  const criteria = formatCriterionRows(state.criterionStatuses, state.successCriteria);
  if (overlap.length) {
    const ids = overlap.map(text => identityForText(state, text));
    sections.push({
      id: "criterion_red_lines", mandatory: true, coverageIds: [],
      text: section("Hard Constraints (also criteria)", inlineGovernance
        ? idsInline(ids) : constraintLines(state, overlap)),
    });
  }
  const constraintIds = [...hard, ...other].map((text) => identityForText(state, text));
  if (inlineGovernance) {
    if (criteria.lines.length > 0) {
      sections.push({
        id: "criteria",
        text: section("Success Criteria", criteria.lines.join("\n")),
        mandatory: true,
        coverageIds: criteria.ids,
      });
    }
    if (hard.length > 0) {
      sections.push({
        id: "hard_constraints",
        text: section("Active Hard Constraints", constraintLines(state, hard)),
        mandatory: true,
        coverageIds: hard.map((text) => identityForText(state, text)),
      });
    }
    if (other.length > 0) {
      sections.push({
        id: "active_constraints",
        text: section("Active Constraints", constraintLines(state, other)),
        mandatory: true,
        coverageIds: other.map((text) => identityForText(state, text)),
      });
    }
  } else {
    // IDs are still complete; only the body moves behind the pointer.
    const governanceLines = [
      ...(criteria.ids.length > 0
        ? [`- Criteria: ${idsInline(criteria.ids)}`]
        : []),
      ...(constraintIds.length > 0
        ? [`- Constraints: ${idsInline(constraintIds)}`]
        : []),
      statePointer(state, "task-declaration") ?? "",
    ].filter((line) => line.length > 0);
    if (governanceLines.length > 0) {
      sections.push({
        id: "governance_ids",
        text: section("Governance (IDs)", governanceLines.join("\n")),
        mandatory: true,
        coverageIds: [...criteria.ids, ...constraintIds],
      });
    }
    if (hard.length > 0) {
      sections.push({
        id: "hard_constraints",
        text: section("Active Hard Constraints", constraintLines(state, hard)),
        mandatory: true,
        coverageIds: hard.map((text) => identityForText(state, text)),
      });
    }
  }

  const brief = state.recoveryBrief ?? recoveryBrief;
  if (brief && brief.length > 0) {
    if (level === "l2") {
      sections.push({
        id: "recovery",
        text: section("Recovery Brief", brief.join("\n")),
        mandatory: true,
        coverageIds: ["recovery"],
      });
    } else if (level === "l0") {
      sections.push({
        id: "recovery",
        text: section("Recovery", [
          "- Redo round; restored checkpoint facts are in the Recovery Brief.",
          statePointer(state, "recovery") ?? "- (state file disabled; see the redo notice)",
        ].join("\n")),
        mandatory: true,
        coverageIds: ["recovery"],
      });
    }
  }

  // A retry prompt (L0, or a held restart / invocation recovery of a
  // retry) states its rejected attempt ONCE: the decision, then the attempt's
  // gate findings with one action per check. An accepted round carries no
  // findings, so no other prompt level renders this section. An in-context
  // continuation (L1) never carries a rejected attempt.
  const findings = state.verificationFlags;
  const notice = state.rejectionNotice?.trim() ?? "";
  if (level === "l0" || (level === "l2" && notice.length > 0)) {
    sections.push({
      id: "rejected_attempt",
      text: section("Rejected attempt", [
        ...(notice.length > 0 ? [notice] : []),
        ...(findings.length > 0 ? [verificationText(state)] : []),
        "- A `memory_patch` or `next_context` submitted with the rejected attempt did not take effect; dreams recorded for this round remain.",
      ].join("\n")),
      mandatory: true,
      coverageIds: findings.map((flag) => deriveFindingId(flag)),
    });
  }

  // L2 states the previous posture once in a compact block; L1 states a
  // one-line delta; L0 (an in-context retry) saw the earlier prompt already.
  const previousPosture = state.previousEvidencePosture;
  if (level === "l2" && previousPosture) {
    sections.push({
      id: "machine_evidence_previous",
      text: section(
        `Machine Evidence — previous committed round R${previousPosture.round}`,
        [
          ...formatEvidencePostureLines(previousPosture, {
            compact: true,
            omitEmptyCollections: true,
            lastWorkspaceChangeRound: state.lastWorkspaceChangeRound,
          }),
          "",
          `> ${MACHINE_EVIDENCE_AUTHORITY}`,
        ].join("\n"),
      ),
      mandatory: true,
      coverageIds: [],
    });
  } else if (level === "l1" && previousPosture) {
    sections.push({
      id: "machine_evidence_previous",
      text: section(
        "Machine Evidence (delta)",
        `- ${formatEvidencePostureSummary(previousPosture, {
          omitEmptyCollections: true,
        })}`,
      ),
      mandatory: true,
      coverageIds: [],
    });
  }
  const attempt = state.context?.attempt ?? 1;
  if (level === "l2" && attempt > 1 && state.retryEvidencePosture) {
    sections.push({
      id: "machine_evidence_retry",
      text: section(
        "Machine Evidence — rejected attempt (not committed)",
        [
          "> Not committed history. Inspect the current workspace before acting.",
          "",
          `- ${formatEvidencePostureSummary(state.retryEvidencePosture, {
            omitEmptyCollections: true,
          })}`,
        ].join("\n"),
      ),
      mandatory: true,
      coverageIds: [],
    });
  }

  // Preserve the lookup route and only the selected complete bodies.
  return sections;
}

function optionalSections(state: CanonicalLoopState): Section[] {
  if (state.warnings.length === 0) return [];
  return [{
    id: "compile_warnings",
    text: section("Compile Warnings (machine facts)", bullets(state.warnings)),
    mandatory: false,
    coverageIds: [],
  }];
}

/** Every level renders the same section set; the level and the context
 *  boundary select governance density, machine-evidence detail and whether a
 *  rejected attempt is stated. */
function selectSections(input: PromptAssemblyInput): Section[] {
  return [
    ...commonMandatorySections(input.state, input.level, input.recoveryBrief),
    ...optionalSections(input.state),
  ];
}

/** v3.8.1: render order, in ONE place.
 *
 *  - A section absent from this table falls to DEFAULT_SECTION_PRIORITY.
 *  - A Section's `mandatory` flag means PROTECTED: never dropped, never
 *    truncated, rendered first regardless of budget.
 *  - Everything else is optional and is cut lowest-priority-first.
 *
 *  Priority belongs to the SECTION, not to policy: a budget knob must not be
 *  able to change which facts count as more important. (v3.2–v3.8 had no
 *  order at all — optional sections were appended in declaration order, so a
 *  single large early section silently pushed out every later one.)
 */
const SECTION_PRIORITY: Readonly<Record<string, number>> = {
  // ── protected (every active normative id lives here) ────────────────────
  input_focus: -4,
  input_arrivals: -3,
  input_changes: -2,
  input_unresolved: -1,
  objective: 0,
  current_task: 1,
  // v4.0.5: the host instruction sits immediately after Current Task; a
  // protected fact must outrank every narrative section.
  current_user_instruction: 1,
  operator_inputs: 1,
  input_prior: 1,
  // v4.1.5: external operator input sits beside the host instruction, before
  // governance rows. It declares no normative ids.
  operator_assistance: 2,
  criteria: 2,
  criterion_red_lines: 3,
  hard_constraints: 3,
  active_constraints: 4,
  governance_ids: 5,
  recovery: 6,
  verification: 7,
  // A retry prompt's rejected attempt takes the findings' slot: the two never
  // render together.
  rejected_attempt: 7,
  // v4.0.3: machine evidence sits with the verification authority, before the
  // retry notice; both evidence sections are protected.
  boundary_changes: 8,
  handoff: 10,
  machine_evidence_previous: 8,
  machine_evidence_retry: 9,
  // v4.1.1: Loop Memory is the LAST protected section: the Agent's own
  // cognition sits immediately beside the submission contract, after every
  // governance/evidence projection. It declares no normative ids.
  loop_memory: 12,
  // ── optional machine/anchor sections ────────────────────────────────────
  compile_warnings: 15,
};

const DEFAULT_SECTION_PRIORITY = 50;

/** v3.8.1: the smallest remaining room worth spending on a truncated
 *  section. Below this a partial render is noise, so the section is dropped
 *  whole instead. */
const TRUNCATION_MIN_CHARS = 256;

/** Cut at a line boundary so a truncated section cannot end mid-sentence. */
function truncateAtLine(text: string, room: number): string {
  const clipped = text.slice(0, room);
  const lastBreak = clipped.lastIndexOf("\n");
  return `${lastBreak > 0 ? clipped.slice(0, lastBreak) : clipped}\n`;
}

function renderWithinBudget(
  sections: Section[],
  fixedText: string,
  budget: number,
): {
  rendered: string;
  included: string[];
  dropped: string[];
  /** Optional sections rendered PARTIALLY. They are counted as included, so
   *  `dropped` alone cannot reveal the cut (v4.1.7). */
  truncated: string[];
  protectedOverflow: boolean;
} {
  // Total order: priority, then declaration order. Deterministic by
  // construction — no dependence on map iteration or insertion accidents.
  const ranked = sections
    .map((item, index) => ({ item, index }))
    .sort((a, b) =>
      (SECTION_PRIORITY[a.item.id] ?? DEFAULT_SECTION_PRIORITY) -
        (SECTION_PRIORITY[b.item.id] ?? DEFAULT_SECTION_PRIORITY) ||
      a.index - b.index);

  let rendered = fixedText;
  const included: string[] = [];
  const dropped: string[] = [];
  const truncated: string[] = [];
  for (const { item } of ranked) {
    if (!item.text || !item.mandatory) continue;
    rendered += item.text;
    included.push(item.id);
  }
  // Protected content alone can exceed the ceiling. That is RECORDED, never
  // "fixed" by truncating a protected section.
  const protectedOverflow = rendered.length > budget;

  // Optional sections, STRICT priority: find the longest optional PREFIX that
  // fits, and cut only from the tail of that ordering.
  //
  // Greedy first-fit is a different rule, and not the documented one: it can
  // render a small low-priority section into room a larger high-priority
  // section could not use, so "Blockers" could be missing while "Phase" is
  // present. "Cut lowest-priority-first" has to mean what it says.
  const optional = ranked.filter(({ item }) => item.text && !item.mandatory);
  let prefix = optional.length;
  while (prefix > 0) {
    const total = optional
      .slice(0, prefix)
      .reduce((sum, { item }) => sum + item.text.length, 0);
    if (rendered.length + total <= budget) break;
    prefix--;
  }
  for (const { item } of optional.slice(0, prefix)) {
    rendered += item.text;
    included.push(item.id);
  }
  for (const { item } of optional.slice(prefix)) {
    dropped.push(item.id);
  }

  // Whatever room is left goes to the FIRST section that did not fit, rendered
  // partially and cut at a line boundary. Exactly one section can be partial,
  // so the cut is explainable ("this one did not fit whole") rather than a
  // scatter of half-rendered sections.
  const next = optional[prefix];
  if (next && next.item.allowPartial !== false) {
    const room = budget - rendered.length;
    if (room >= TRUNCATION_MIN_CHARS) {
      rendered += truncateAtLine(next.item.text, room);
      included.push(next.item.id);
      truncated.push(next.item.id);
      dropped.shift();
    }
  }
  return { rendered, included, dropped, truncated, protectedOverflow };
}

export function assemblePromptArtifact(input: PromptAssemblyInput): PromptArtifact {
  const budgets = { ...DEFAULT_PROMPT_BUDGETS, ...input.budgets };
  const budget = budgets[input.level];
  const stateHash = hashCanonicalState(input.state);
  const attempt = Math.max(1, input.attempt ?? 1);
  // v4.0.4: context boundary inputs are REQUIRED. There is no silent default:
  // `derivePromptContextBoundary` in loop-compiler is the only derivation
  // point, and an illegal (level, mode, reason, attempt, round) tuple fails
  // closed here — the assembler never corrects it.
  const contextMode = input.contextMode;
  const contextReason = input.contextReason;
  const pairIssue = promptContextPairIssue({
    level: input.level,
    mode: contextMode,
    reason: contextReason,
    attempt,
    round: input.state.round,
  });
  if (pairIssue) {
    throw new Error(`Illegal prompt context boundary: ${pairIssue}`);
  }
  // The invocation duration fact. A fresh invocation starts at
  // this round; every other boundary keeps an earlier start. An out-of-range
  // fact fails closed — it is never clamped or guessed.
  const invocationStartRound =
    input.state.context?.invocationStartRound ?? input.state.round;
  if (!Number.isInteger(invocationStartRound) ||
      invocationStartRound < 1 ||
      invocationStartRound > input.state.round ||
      (contextMode === "fresh_invocation" &&
        invocationStartRound !== input.state.round)) {
    throw new Error(
      `Illegal prompt context boundary: invocationStartRound ` +
      `${invocationStartRound} is not legal for round ${input.state.round} ` +
      `under ${contextMode}`,
    );
  }
  const recoveryBoundary =
    (input.state.recoveryBrief?.length ?? 0) > 0 ||
    (input.recoveryBrief?.length ?? 0) > 0;
  const contextLabel = formatContextBoundaryLabel(
    contextMode,
    contextReason,
    { recoveryBoundary, attempt },
  );
  const stateFilePath = input.state.stateFilePath;
  // The header owns the ONE state-file pointer. It is a derived view, never a
  // second ledger. A fresh conversation states what the file is and the
  // hash-mismatch route once; a continuing invocation already holds that
  // sentence, so it gets the path alone.
  const stateFileRef = !stateFilePath
    ? ""
    : input.level === "l2"
      ? `📄 State file: \`${stateFilePath}\` — derived, not an independent ` +
        "ledger. If its hash does not match, treat it as stale; use " +
        "`loopforge_status(loopId, view=current)`."
      : `📄 State file: \`${stateFilePath}\``;
  // Fresh context carries 2–3 principles. A continuing invocation already
  // has the conversation and gets no LoopForge prose beyond the position.
  const authorityBoundary = input.level !== "l2"
    ? ""
    : [
        "## New conversation",
        "",
        "- Clean context is a new model conversation, not a workspace reset: " +
          "the transcript and uncommitted reasoning are gone; the loop, " +
          "workspace and committed history continue.",
        "- Agent reports are claims; Machine Evidence is observation. Loop Memory " +
          "is your own declaration for this loop's current branch.",
        "- You own judgment and action; LoopForge owns durable facts and checks.",
        ...(attempt > 1
          ? ["- The rejected attempt's posture is transient. Inspect the current workspace before acting."]
          : []),
        ...(contextReason === "invocation_recovery"
          ? ["- The previous invocation is gone; this is its cold-context replacement. Inspect the workspace before acting."]
          : []),
        "",
      ].join("\n");

  const header = [
    `## LoopForge Round ${input.state.round}`,
    `State: ${stateHash.slice(0, 12)} | Level: ${input.level.toUpperCase()} | ` +
      `Attempt: ${attempt} | Context: ${contextLabel} | Guidance: ${GUIDANCE_ID}`,
    // v4.1.7: the invocation span and the in-context loss check are ONE line.
    // A fresh invocation has no earlier prompt to expect.
    [
      `Invocation: ${renderInvocationSpan(input.state.round, invocationStartRound)}`,
      ...(contextMode === "fresh_invocation"
        ? []
        : [renderInvocationLostCheck(invocationStartRound)]),
    ].join(" · "),
    "",
    ...(authorityBoundary ? [authorityBoundary] : []),
    stateFileRef,
    "",
  ].join("\n");

  // The footer is the submission contract. A fresh conversation (L2) gets the
  // completion steps, the full contract and the round-boundary rules once; a
  // continuing invocation (L1/L0) already holds them in this conversation —
  // and the MCP instructions carry the same rules — so it gets one submit
  // line. The footer is excluded from `sectionBudget` either way.
  let footer: string;
  if (input.level === "l2") {
    const howToRespond = [
      "## How to Complete This Round",
      "",
      "1. Execute the task; check the workspace and configured command " +
        "evidence before claiming success.",
      "2. Call **`loopforge_next`** with the current `submissionHandle`; never " +
        "edit or reconstruct it. A rejection returns a new handle; an invalid " +
        "payload keeps the same one.",
      "3. Submit `evaluation` (below) or request `recovery`, never both. " +
        "See the `loopforge_next` tool schema.",
      `   ${LOST_HANDLE_ROUTING}`,
      "",
      `${renderSelfEvalBlock()}\n`,
    ].join("\n");
    const roundBoundary = [
      "## Round Boundary",
      "",
      renderRoundGuidance("prompt"),
      "",
    ].join("\n");
    footer = `${howToRespond}\n${roundBoundary}`;
  } else {
    footer = section("Submit", renderSubmitLine());
  }

  const sections = selectSections(input);
  const handoff = input.handoff;
  if (handoff && attempt === 1 && !recoveryBoundary) {
    const route = "Read the report via loopforge_status(view=current, select=handoff).";
    const quote = JSON.stringify(handoff.report);
    const room = budget - header.length - footer.length -
      sections.reduce((sum, item) => sum + item.text.length, 0);
    // Never cut a report in the middle of a qualification or repeat the current transcript.
    const inline = input.level === "l2" && quote.length <= Math.min(2048, room - 128);
    sections.push({ id: "handoff", mandatory: true, coverageIds: [],
      text: section("R" + handoff.round + " handoff · author report", inline ? quote : route) });
  }
  const context: DeliveryContext = input.delivery ?? {
    event: input.level === "l0" ? "retry" : input.state.round === 1 ? "first" : "continue",
    scope: input.state.loopId, head: stateHash, independent: false,
  };
  const changes = context.changes;
  if (changes && (changes.operator || changes.relayed || changes.workspace.round)) {
    const { operator, relayed, workspace } = changes;
    const comparison = workspace.round ? " · workspace in R" + workspace.round + ": " + workspace.files : "";
    sections.push({ id: "boundary_changes", mandatory: true, coverageIds: [],
      text: operator + " operator inputs this round" + (relayed ? " · relay present" : "") + comparison + "\n\n" });
  }
  const heading = "### Loop Memory — yours · loop `" + input.state.loopId + "` · current branch\n";
  const mandatory = sections.reduce((size, s) => size + (s.mandatory ? s.text.length : 0), 0);
  const room = budget - header.length - footer.length - mandatory - heading.length - 2;
  const costs = context.independent && input.state.loopMemory.opening?.items.some(i => i.kind === "input")
    ? inputExpansionCosts(input.state.inputPlan) : undefined;
  const display = memoryDisplay(input.state.loopMemory, context, room, costs);
  if (display.inputChoices.size) {
    const updated = operatorSections(input.state.inputPlan!, display.inputChoices);
    for (const section of updated) {
      const index = sections.findIndex(s => s.id === section.id);
      if (index < 0) throw new Error("Missing original input section for opening");
      sections[index] = section;
    }
  }
  sections.push({ id: "loop_memory", mandatory: true, coverageIds: [],
    text: heading + display.text + "\n\n" });
  const fixedText = header;
  const sectionBudget = budget - footer.length;
  const selected = renderWithinBudget(sections, fixedText, sectionBudget);
  const renderedPrompt = selected.rendered + footer;
  const promptHash = createHash("sha256").update(renderedPrompt).digest("hex");

  // v3.9.4: coverage is derived from the ORIGINAL state and the sections that
  // actually rendered. It is not text-scanned and not a second fact source.
  // An incomplete projection fails closed — no prompt or artifact escapes.
  const active = activeNormativeIds(input.state, input.recoveryBrief);
  const renderedIds = new Set<string>();
  for (const sectionId of selected.included) {
    const section = sections.find((entry) => entry.id === sectionId);
    if (!section) continue;
    for (const id of section.coverageIds) renderedIds.add(id);
  }
  const coverage = derivePromptCoverage({
    active,
    rendered: renderedIds,
  });
  assertPromptCoverage(coverage);

  const artifact: PromptArtifact = {
    schemaVersion: PROMPT_ARTIFACT_SCHEMA_VERSION,
    roundId: `loop:${input.state.loopId}:round:${input.state.round}`,
    round: input.state.round,
    attempt,
    invocationStartRound,
    level: input.level,
    contextMode,
    contextReason,
    renderedPrompt,
    promptHash,
    stateHash,
    guidanceId: GUIDANCE_ID,
    // v3.8.1: the artifact records what THIS prompt did — which sections it
    // emitted, which the budget rule dropped, and whether the protected set
    // overflowed. It records nothing about what a later prompt should do.
    sections: selected.included,
    droppedSections: selected.dropped,
    protectedOverflow: selected.protectedOverflow,
    budget: sectionBudget,
    renderedChars: selected.rendered.length,
    coverage,
    warnings: [...(input.warnings ?? [])],
    // v4.0.5: the artifact records what THIS prompt was asked to carry, even
    // when de-duplication rendered no separate section. Audit fact only.
    ...(input.state.currentUserInstruction
      ? { currentUserInstruction: input.state.currentUserInstruction }
      : {}),
    // v4.1.5: the answered Operator Assistance exchanges this prompt carried.
    // References only; the Vault records remain the authority.
    ...(input.state.operatorAssistance.length > 0
      ? {
          operatorAssistanceRequestIds: input.state.operatorAssistance.map(
            (fact) => fact.requestId),
        }
      : {}),
  };
  // v4.1.7: a non-enumerable compile fact. It is never persisted, hashed or
  // rendered; the delivery decision (Dream reduced output) reads it.
  artifact.delivery = planDelivery(artifact, context, sections, display, budget);
  Object.defineProperty(artifact, "truncatedSections", {
    enumerable: false,
    configurable: false,
    value: [...selected.truncated],
  });
  // Prove reduced Dream delivery keeps every other selected byte and
  // reminder intact. Compare the two fresh compilations, never a stored hash
  // supplied by the caller. The new state hash travels on the receipt.
  const surface = [header.replace(`State: ${stateHash.slice(0, 12)}`, "State:"), footer,
    sections.filter(s => s.id !== "loop_memory" && selected.included.includes(s.id)),
    input.state.loopMemory.matches, input.state.loopMemory.changes, display.openingSource,
    display.items.filter(i => i.gap).map(i => [i.role, i.ref, i.gap])];
  deliverySurfaces.set(artifact, createHash("sha256").update(JSON.stringify(surface)).digest("hex"));
  return artifact;
}

const deliverySurfaces = new WeakMap<PromptArtifact, string>();

export function sameDeliverySurface(a: PromptArtifact, b: PromptArtifact): boolean {
  return deliverySurfaces.has(a) && deliverySurfaces.get(a) === deliverySurfaces.get(b);
}

/** The sections a prompt budget truncated (non-enumerable artifact fact). */
export function truncatedSectionsOf(artifact: PromptArtifact): string[] {
  const value = (artifact as { truncatedSections?: unknown }).truncatedSections;
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];
}
