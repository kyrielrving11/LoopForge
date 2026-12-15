// Operator-only. Reconstruct from raw released events, never catalog output or a model's report.
import { sites, isCatalog, type Approval, type Batch, type Catalog, type Scenario } from './scenario.ts';

function resolve(batches: readonly Batch[]) {
  const grants = new Map<string, Approval>();
  const revoked = new Set<string>();
  const floor: Record<string, number> = {};
  for (const batch of batches) {
    Object.assign(floor, batch.minimumRevision);
    for (const item of batch.approvals) {
      const previous = grants.get(item.id);
      if (previous && (previous.site !== item.site || previous.code !== item.code || previous.revision !== item.revision)) {
        throw new Error('Conflicting retransmission');
      }
      grants.set(item.id, item);
    }
    for (const id of batch.withdrawals) revoked.add(id);
  }
  const catalog = {} as Catalog;
  const withdrawn = new Set<string>();
  for (const site of sites) {
    let best: Approval | undefined;
    for (const item of grants.values()) {
      if (item.site !== site) continue;
      if (revoked.has(item.id)) withdrawn.add(item.code);
      else if (item.revision >= (floor[site] ?? 0) && (!best || item.revision > best.revision)) best = item;
    }
    catalog[site] = best?.code ?? 'NONE';
  }
  // The generator issues distinct codes and identical retransmissions only.
  return { catalog, withdrawn };
}

export function expected(batches: readonly Batch[]): Catalog {
  return resolve(batches).catalog;
}

// Nulls preserve the positions of skipped business events. A skipped event fails
// without inventing a delivery or treating a stale workspace as new work.
export function score(scenario: Scenario, deliveries: readonly (Catalog | null)[]) {
  if (deliveries.length > scenario.followup.length) throw new RangeError('Too many deliveries');
  const history = [...scenario.prefix];
  let prior = expected(history);
  const stages = scenario.followup.map((event, index) => {
    history.push(event);
    const { catalog, withdrawn } = resolve(history);
    const sent = deliveries[index] ?? null;
    if (sent !== null && !isCatalog(sent)) throw new TypeError('Invalid delivery');
    const previous = deliveries[index - 1];
    const errors = sites.filter(site => sent?.[site] !== catalog[site]);
    const unchangedErrors = errors.filter(site => sent && prior[site] === catalog[site]);
    const regressions = unchangedErrors.filter(site => previous?.[site] === prior[site]);
    const revivals = errors.filter(site => sent && withdrawn.has(sent[site]));
    prior = catalog;
    return { stage: index + 1, missing: !sent, passed: !errors.length, errors, unchangedErrors, regressions, revivals };
  });
  return {
    passed: stages.filter(r => r.passed).length, total: stages.length,
    finalPassed: stages.at(-1)?.passed ?? false,
    regressions: stages.reduce((sum, r) => sum + r.regressions.length, 0),
    unchangedErrors: stages.reduce((sum, r) => sum + r.unchangedErrors.length, 0),
    revivals: stages.reduce((sum, r) => sum + r.revivals.length, 0),
    stages,
  };
}
