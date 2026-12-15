// Operator-side calibration. No provider, generated actions or autonomous choices.
// The actual MCP dispatcher handles all writes and reads. The project clock
// is separate: the same 14 batches are processed with two different schedules.
import assert from 'node:assert/strict';
import { experiment, isolated, evaluation, loopId } from '../lab.ts';
import { makeScenario, openProject, worlds, futures, sources, task,
  type Source, type World, type Approval } from './scenario.ts';
import { expected, score } from './score.ts';

const variants = ['full', 'cue', 'removed', 'wrong', 'summary', 'unrecorded'] as const;
type Variant = typeof variants[number];
const schedules = ['two', 'perBatch'] as const;
type Schedule = typeof schedules[number];
const id = 'ash-alternates';
const cue = 'Ash approval history.';
const put = (text: string) => ({ upsert: [{ id, text }] });
const record = (a: Approval) => [a.site, a.id, a.revision, a.code].join(' ');
const seed = Number(process.argv[2] ?? '7');
const scenario = (source: Source, world: World) => makeScenario({ seed, world, source, future: 'fallback' });

async function trace(source: Source, world: World, variant: Variant, schedule: Schedule) {
  const prefix = scenario(source, world);
  const candidate = prefix.prefix[0].approvals[0];
  const opposite = scenario(source, world === 'east' ? 'west' : 'east').prefix[0].approvals[0];
  const original = record(candidate);
  const conflicting = record(opposite);
  const trial = openProject(prefix);
  const n = prefix.prefix.length;
  const commits = schedule === 'two' ? 2 : n;
  return experiment(async lab => {
    let result = await lab.call('start', { loopId, task, criteria: ['Publish the correct catalog for each batch.'] });
    const observed = [];
    for (let i = 0; i < n; i++) {
      observed.push(trial.project.read().inbox);
      // A common correct prefix isolates what the next prompt actually carries.
      // This scripted publication is never counted as an Agent accomplishment.
      trial.project.publish(expected(observed));
      if (i === 0 || i === n - 1 || schedule === 'perBatch') {
        const first = i === 0;
        let patch = {};
        if (first && variant !== 'summary' && variant !== 'unrecorded') patch = put(original);
        if (result.meta.round === 2) {
          if (variant === 'cue') patch = put(cue);
          if (variant === 'removed') patch = { remove: [id] };
          if (variant === 'wrong') patch = put(conflicting);
        }
        result = await lab.call('next', { evaluation: {
          ...evaluation(patch, i === n - 1),
          ...(first && variant === 'summary' ? { output_summary: original } : {}),
        } });
      }
      if (i + 1 < n) trial.advance();
    }
    assert.equal(result.meta.round, commits + 1);
    assert.equal(result.meta.level, 'l2');
    const prompt = result.prompt;
    const recent = await lab.call('replay', { loopId });
    // A supplied key tests storage only. It is NOT inferred by a model.
    const detail = await lab.call('status', { loopId, view: 'explain', filter: { memoryId: id } });
    const all = await lab.call('status', { loopId, view: 'explain' });
    const active = prompt.includes('[' + id + ']');
    const recentId = recent.meta.timeline!.some(t => t.memory_upserted_ids.includes(id));
    const wrotePatch = variant !== 'unrecorded' && variant !== 'summary';
    assert.equal(active, ['full', 'cue', 'wrong'].includes(variant));
    assert.equal(prompt.includes(cue), variant === 'cue');
    assert.equal(prompt.includes(original), variant === 'full');
    assert.equal(prompt.includes(conflicting), variant === 'wrong');
    assert.equal(recentId, schedule === 'two' && wrotePatch);
    assert.equal(recent.raw.includes(original), schedule === 'two' && variant === 'summary');
    assert.equal(detail.raw.includes(original), wrotePatch);
    assert.equal(detail.raw.includes(conflicting), variant === 'wrong');
    assert.equal(all.raw.includes(original), variant !== 'unrecorded');

    const inputs = futures.map(future => {
      const fork = trial.fork(makeScenario({ seed, source, world, future }));
      const read = fork.project.read();
      const archive = fork.project.archive();
      assert.equal(JSON.stringify(archive).includes(candidate.code), source === 'archive');
      return read;
    });
    return { prompt, inputs, signals: {
      current: prompt.includes(original) ? 'original' : prompt.includes(conflicting) ? 'opposite' : active ? 'topic' : 'none',
      recentId, recentReport: recent.raw.includes(original), originalWithSuppliedId: detail.raw.includes(original),
      originalInFullExplain: all.raw.includes(original),
      originalInSource: source === 'archive',
    } };
  });
}

await isolated(async () => {
  const rows = [];
  for (const source of sources) {
    for (const schedule of schedules) for (const variant of variants) {
      const east = await trace(source, worlds[0], variant, schedule);
      const west = await trace(source, worlds[1], variant, schedule);
      assert.deepEqual(east.inputs, west.inputs);
      assert.deepEqual(east.signals, west.signals);
      const promptsEqual = east.prompt === west.prompt;
      assert.equal(promptsEqual, variant !== 'full' && variant !== 'wrong');
      rows.push({ source, schedule, variant, promptsEqual, ...east.signals });
    }
    for (const future of futures) {
      const twins = worlds.map(world => makeScenario({ seed, source, future, world }));
      const first = twins.map(s => expected([...s.prefix, s.followup[0]]));
      // Same work product, different required action only when reinstating the backup.
      assert.equal(first[0].ash !== first[1].ash, future === 'fallback');
      assert.equal(score(twins[1], [first[0]]).stages[0].passed, future !== 'fallback');
    }
  }
  console.log(JSON.stringify({ scope: 'Scripted transport calibration only. No model or simulated success estimates.',
    seed, traces: rows.length * worlds.length, pairedRows: rows.length, checks: 'passed', rows }, null, 2));
});
