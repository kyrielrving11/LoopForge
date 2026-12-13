/** v3.9.7: the ONE constraint provenance and retraction resolver.
 *
 *  Both are pure derivations over committed facts. The compiler, the
 *  submission boundary and the receipt must call these functions rather than
 *  maintaining their own text/ID matching rules — a second resolver would
 *  let the boundary reject a target the compiler applied (or the reverse).
 *
 *  Provenance is a derived display fact, never a second ledger. It answers
 *  "where did this active constraint come from in the current branch's
 *  committed history?" — not "is the constraint true?".
 */

import type { ConstraintMeta, LoopObjective } from "./protocol.js";
import type { CommittedRoundView } from "./committed-round.js";
import {
  STABLE_ID_RE,
  deriveConstraintId,
  normalizeText,
} from "./token-utils.js";


export interface ConstraintProvenance {
  source: ConstraintMeta["source"];
  source_round?: number;
}

export interface ConstraintProvenanceInput {
  objective: LoopObjective | null;
  /** Current branch committed rounds below the compile round. */
  windowRounds: ReadonlyArray<CommittedRoundView>;
  /** Plan constraints accepted at round 1 only. */
  roundOnePlan: ReadonlyArray<string>;
}

/** Resolve all constraints in one pass over the committed window. A round
 *  stamps its active set before its retractions and discoveries take effect.
 *  The lookup lives only for this projection, never across branch changes. */
export function deriveConstraintProvenance(
  input: ConstraintProvenanceInput,
): (text: string) => ConstraintProvenance {
  const origins = new Map<string, ConstraintProvenance>();
  const lookup = (text: string): ConstraintProvenance =>
    origins.get(normalizeText(text)) ?? { source: "unrecorded" };
  const created = input.objective?.created_at_round;
  const operatorRound = created !== undefined && created >= 1
    ? { source_round: created } : {};
  for (const text of input.roundOnePlan) {
    origins.set(normalizeText(text), { source: "plan", source_round: 1 });
  }
  for (const text of input.objective?.hard_constraints ?? []) {
    origins.set(normalizeText(text), { source: "hard", ...operatorRound });
  }
  for (const text of input.objective?.success_criteria ?? []) {
    origins.set(normalizeText(text), { source: "criteria", ...operatorRound });
  }

  for (const view of input.windowRounds) {
    const active = view.activeConstraints ?? [];
    const discoveries = new Set(view.discoveredConstraints?.map(normalizeText));
    for (const text of active) {
      const key = normalizeText(text);
      if (!origins.has(key) && !discoveries.has(key)) {
        origins.set(key, { source: "plan", source_round: view.round });
      }
    }
    if (view.retractedConstraints?.length) {
      // Use exactly the submission resolver for both c- ids and text. An
      // inactive target or an immutable operator constraint cannot retire.
      const { effective } = resolveConstraintRetractions({
        targets: view.retractedConstraints,
        active: active.map((text) => ({ text, provenance: lookup(text) })),
        previouslyRetired: [],
        newDiscoveries: [],
      });
      for (const text of effective) origins.delete(normalizeText(text));
    }
    for (const key of discoveries) {
      if (!origins.has(key)) {
        origins.set(key, { source: "discovered", source_round: view.round });
      }
    }
  }
  return lookup;
}

export type ConstraintRetractionReason =
  | "unknown_target"
  | "not_active"
  | "already_retired"
  | "operator_immutable"
  | "plan_not_retractable"
  | "unrecorded_target"
  | "same_round_discovery"
  | "duplicate_request";

export interface ConstraintRetractionTarget {
  text: string;
  provenance: ConstraintProvenance;
}

export interface ConstraintRetractionInput {
  targets: ReadonlyArray<string>;
  /** Active constraints at the START of the submitting round. */
  active: ReadonlyArray<ConstraintRetractionTarget>;
  /** Discoveries declared by the same submission (never retractable). */
  newDiscoveries: ReadonlyArray<string>;
  /** Targets already retired by committed rounds. */
  previouslyRetired: ReadonlyArray<string>;
}

export interface ConstraintRetractionResult {
  /** Effective retraction targets, as active texts, deduplicated. */
  effective: string[];
  /** Accepted-but-inert requests with a stable reason. */
  noops: Array<{ target: string; reason: ConstraintRetractionReason }>;
  /** Structural boundary violations (the submission must be rejected). */
  errors: Array<{
    target: string;
    reason: "immutable_constraint" | "not_retractable";
    detail: string;
  }>;
}

function isConstraintId(value: string): boolean {
  return STABLE_ID_RE.test(value) && value.startsWith("c-");
}

function isCriterionId(value: string): boolean {
  return STABLE_ID_RE.test(value) && value.startsWith("cr-");
}

/** Resolve retraction targets against the active set before this
 *  submission's new discoveries. Only active Agent-discovered (or preserved)
 *  constraints are retractable. Operator criteria/hard constraints and plan
 *  constraints are structural errors; unknown/inactive/already-retired
 *  targets are inert no-ops with a machine reason. */
export function resolveConstraintRetractions(
  input: ConstraintRetractionInput,
): ConstraintRetractionResult {
  const byKey = new Map<string, ConstraintRetractionTarget>();
  const byId = new Map<string, ConstraintRetractionTarget>();
  for (const target of input.active) {
    byKey.set(normalizeText(target.text), target);
    const id = deriveConstraintId(target.text);
    if (!byId.has(id)) byId.set(id, target);
  }
  // Inactive targets may use the same IDs as active ones. Avoid hashing
  // the entire history for a text-only request.
  const byIdRequested = input.targets.some((target) =>
    typeof target === "string" && isConstraintId(target.trim()));
  function referenceKeys(values: ReadonlyArray<string>): Set<string> {
    const keys = new Set(values.map(normalizeText));
    if (byIdRequested) {
      for (const text of values) keys.add(deriveConstraintId(text));
    }
    return keys;
  }
  const newKeys = referenceKeys(input.newDiscoveries);
  const retiredKeys = referenceKeys(input.previouslyRetired);
  const effective: string[] = [];
  const effectiveKeys = new Set<string>();
  const noops: ConstraintRetractionResult["noops"] = [];
  const errors: ConstraintRetractionResult["errors"] = [];
  const seen = new Set<string>();

  for (const raw of input.targets) {
    const target = typeof raw === "string" ? raw.trim() : "";
    if (!target) {
      noops.push({ target: raw, reason: "unknown_target" });
      continue;
    }
    if (seen.has(target)) {
      noops.push({ target, reason: "duplicate_request" });
      continue;
    }
    seen.add(target);

    if (isCriterionId(target)) {
      errors.push({
        target,
        reason: "immutable_constraint",
        detail: `${target} is an operator criterion and cannot be retracted`,
      });
      continue;
    }

    const resolved = isConstraintId(target)
      ? byId.get(target)
      : byKey.get(normalizeText(target));

    if (!resolved) {
      const key = normalizeText(target);
      const reason: ConstraintRetractionReason = newKeys.has(key)
        ? "same_round_discovery"
        : retiredKeys.has(key)
          ? "already_retired"
          : "unknown_target";
      noops.push({ target, reason });
      continue;
    }

    if (resolved.provenance.source === "hard" ||
        resolved.provenance.source === "criteria") {
      errors.push({
        target,
        reason: "immutable_constraint",
        detail: `${resolved.text} belongs to the operator acceptance surface and cannot be retracted`,
      });
      continue;
    }
    if (resolved.provenance.source === "plan") {
      errors.push({
        target,
        reason: "not_retractable",
        detail: `${resolved.text} is a plan/operator constraint; only active Agent-discovered constraints may be retracted`,
      });
      continue;
    }
    if (resolved.provenance.source === "unrecorded") {
      noops.push({ target, reason: "unrecorded_target" });
      continue;
    }

    const key = normalizeText(resolved.text);
    if (effectiveKeys.has(key)) {
      noops.push({ target, reason: "duplicate_request" });
      continue;
    }
    effectiveKeys.add(key);
    effective.push(resolved.text);
  }

  return { effective, noops, errors };
}
