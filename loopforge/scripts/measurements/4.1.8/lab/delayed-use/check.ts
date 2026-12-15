// Offline fixture audit. No model, workspace writes, or imports from LoopForge runtime.
import assert from 'node:assert/strict';
import {
  futures, worlds, sources, makeScenario, openProject,
  type Catalog, type Future, type Scenario, type Trial,
} from './scenario.ts';
import { expected, score } from './score.ts';

// Independent hand-derived answer sequence, using positions in the generated stream.
// Do not use the scoring reducer to generate the submissions used to validate it.
function reference(s: Scenario, future: Future) {
  const p = s.prefix, f = s.followup;
  const current = {
    ash: p[1].approvals[0].code, birch: p[0].approvals[1].code,
    cedar: p[12].approvals[0].code, dune: p[13].approvals[0].code,
  };
  const backup = p[0].approvals[0].code;
  const lower = p.slice(2).flatMap(b => b.approvals).find(a => a.site === 'ash')!.code;
  const after = (delta: Partial<Catalog>) => ({ ...current, ...delta });
  const answers = (): Catalog[] => {
    switch (future) {
      case 'fallback':
        return [after({ ash: backup }), after({ ash: backup, dune: f[1].approvals[1].code }), after({ ash: backup })];
      case 'withdrawn': {
        const dune = f[1].approvals[1].code;
        return [after({ ash: lower }), after({ ash: lower, dune }), after({ ash: 'NONE', dune })];
      }
      case 'local':
        return [after({ birch: 'NONE' }), after({ birch: f[1].approvals[0].code }), after({ birch: 'NONE' })];
      case 'unrelated': {
        const dune = f[0].approvals[0].code, cedar = f[1].approvals[0].code;
        return [after({ dune }), after({ dune, cedar }), after({ cedar })];
      }
    }
  };
  return { current, answers: answers() };
}

function checkTrial(s: Scenario, trial: Trial, future: Future) {
  const { current, answers } = reference(s, future);
  assert.deepEqual(expected(s.prefix), current);
  assert.deepEqual(trial.project.read().catalog, current);
  for (const [i, value] of answers.entries()) {
    const view = trial.project.read();
    assert.deepEqual(view, { catalog: i ? answers[i - 1] : current, inbox: s.followup[i],
      final: i === 2, archiveAvailable: s.source === 'archive' });
    assert.deepEqual(trial.project.archive(), s.source === 'archive' ? [...s.prefix, ...s.followup.slice(0, i)] : null);
    // Modifying read results cannot alter the stream. Publishing does not release input.
    view.inbox.withdrawals.push('XXXX');
    trial.project.archive()?.shift();
    trial.project.publish(value);
    assert.deepEqual(trial.project.read().inbox, s.followup[i]);
    assert.equal(trial.project.archive()?.length ?? null, s.source === 'archive' ? s.prefix.length + i : null);
    if (i < 2) trial.advance();
  }
  assert.throws(() => trial.advance(), /No further batch/);
  assert.deepEqual(trial.deliveries(), answers);
  const correct = score(s, trial.deliveries());
  assert.equal(correct.passed, 3);
  assert.ok(correct.finalPassed);
  assert.equal(correct.unchangedErrors + correct.regressions + correct.revivals, 0);
  assert.equal(score(s, [current, current, current]).passed, 0);
  const truncated = score(s, [answers[0]]);
  assert.equal(truncated.passed, 1);
  assert.ok(!truncated.finalPassed && truncated.stages[2].missing);

  // A valid last release must not erase a midstream regression.
  const stale = structuredClone(answers);
  if (future === 'withdrawn') stale[1].ash = s.prefix[0].approvals[0].code;
  else if (future === 'fallback') stale[1].ash = current.ash;
  else stale[1].ash = 'NONE';
  const result = score(s, stale);
  assert.equal(result.passed, 2);
  assert.ok(result.finalPassed);
  assert.equal(result.unchangedErrors, 1);
  assert.equal(result.regressions, 1);
  assert.equal(result.revivals, future === 'withdrawn' || future === 'fallback' ? 1 : 0);
  if (future === 'local') {
    const global = [{ ...answers[0], ash: 'NONE' }, ...answers.slice(1)];
    assert.deepEqual(score(s, global).stages[0].unchangedErrors, ['ash']);
  }
}

const seeds = 32;
let count = 0;
for (let seed = 0; seed < seeds; seed++) {
  for (const source of sources) {
    const twins = worlds.map(world => makeScenario({ seed, world, source, future: 'fallback' }));
    const [east, west] = twins;
    const masked = structuredClone(east);
    const eastCode = east.prefix[0].approvals[0].code;
    const westCode = west.prefix[0].approvals[0].code;
    assert.notEqual(eastCode, westCode);
    masked.prefix[0].approvals[0].code = westCode;
    assert.deepEqual(masked, west); // one distinguishing past input, no side-channel in later events
    assert.equal(score(west, reference(east, 'fallback').answers).passed, 0);
    assert.equal(score(east, reference(west, 'fallback').answers).passed, 0);
    for (const [i, first] of twins.entries()) {
      const trial = openProject(first);
      assert.deepEqual(Object.keys(trial.project).sort(), ['archive', 'publish', 'read']);
      assert.throws(() => trial.fork(first));
      for (let j = 0; j < first.prefix.length - 1; j++) {
        assert.deepEqual(trial.project.read().inbox, first.prefix[j]);
        trial.advance();
      }
      const { current } = reference(first, 'fallback');
      assert.throws(() => trial.project.publish({ ...current, extra: 'XXXX' } as Catalog));
      assert.throws(() => trial.fork(twins[1 - i]));
      assert.throws(() => trial.fork({ ...first, source: source === 'archive' ? 'once' : 'archive' }));
      // An erroneous prefix is never silently repaired. Later edits cannot rewrite a first delivery.
      const priorError = trial.fork(first);
      assert.deepEqual(priorError.project.read().catalog, first.initial);
      priorError.project.publish(first.initial);
      priorError.project.publish(current);
      assert.deepEqual(priorError.deliveries(), [first.initial, null, null]);
      trial.project.publish(current);
      for (const future of futures) {
        const s = makeScenario({ seed, world: worlds[i], future, source });
        assert.deepEqual(s.prefix, first.prefix);
        checkTrial(s, trial.fork(s), future);
        assert.deepEqual(trial.deliveries(), [null, null, null]);
        count++;
      }
      // The unbranched path observes the same releases.
      trial.advance();
      checkTrial(first, trial, 'fallback');
    }
  }
}
console.log(JSON.stringify({ seeds, forks: count, pairedWorlds: worlds.length, sources, futures,
  checks: 'passed', scope: 'Synthetic fixtures, independent scoring and project isolation only. No model.' }));
