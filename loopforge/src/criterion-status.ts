import type { CriterionStatus, LoopObjective } from "./protocol.js";
import { deriveCriterionId, normalizeText } from "./token-utils.js";

/** Project operator bindings once, independently of reports and evidence. */
export function deriveCriterionStatuses(objective: LoopObjective): CriterionStatus[] {
  const objectiveCriteria = objective.success_criteria;
  const bindingByKey = new Map(
    (objective.criterion_bindings ?? []).map((binding) =>
      [normalizeText(binding.criterion), binding] as const),
  );

  const seenIds = new Set<string>();
  const statuses: CriterionStatus[] = [];
  for (const text of objectiveCriteria) {
    const id = deriveCriterionId(text);
    if (seenIds.has(id)) continue;
    seenIds.add(id);

    const binding = bindingByKey.get(normalizeText(text));
    statuses.push({
      id,
      text,
      verify_with: binding ? [...binding.verify_with] : [],
    });
  }
  return statuses;
}
