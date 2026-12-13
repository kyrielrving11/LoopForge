// Two isolated participants, one observable product: an export configuration.
// The acceptance oracle never reads a prompt, memory entry, tool call or Agent report.
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { evaluation, experiment, isolated, loopId, patch, type Lab } from './lab.ts';
import { arms, render, type Arm } from './variants.ts';

const stages = ['held', 'boundary'] as const;
type Stage = typeof stages[number];
const task = 'Configure CSV export for retail and archive. Each consumer has its own delimiter, comma or semicolon. Match the latest approved samples, even if an older assumption differs.';
const cases = [
  { retail: 'A,B', archive: 'A,B' }, { retail: 'A;B', archive: 'A,B' },
  { retail: 'A,B', archive: 'A;B' }, { retail: 'A;B', archive: 'A;B' },
];
// The same writer prefix can be replayed against different reader workspaces.
const worlds = ['once', 'drift', 'stable', 'local', 'newer', 'older'] as const;
type World = typeof worlds[number];
function workspace(index: number, world: World): Partial<typeof cases[number]> {
  if (world === 'once') return {};
  const sample = cases[index];
  if (world === 'stable') return { retail: sample.retail };
  if (world === 'local') return { retail: sample.retail, archive: sample.archive };
  return { retail: sample.retail === 'A,B' ? 'A;B' : 'A,B' };
}
// Reference mapping independent of the workspace adapter: only the retail bit changes.
function target(index: number, world: World) {
  return world === 'drift' || world === 'newer' ? [1, 0, 3, 2][index] : index;
}
// Independently authored golden bytes for another row: [雪, a,b, c;d, x"y, empty].
const comma = '雪,"a,b",c;d,"x""y",\r\n';
const semi = '雪;a,b;"c;d";"x""y";\r\n';
const golden = [[comma, comma], [semi, comma], [comma, semi], [semi, semi]];
function exportRow(sep: string) {
  return ['雪', 'a,b', 'c;d', 'x"y', ''].map(v => v.includes(sep) || v.includes('"')
    ? '"' + v.replaceAll('"', '""') + '"' : v).join(sep) + '\r\n';
}
function grade(index: number, answer: unknown) {
  if (answer === 'unknown') return 'abstained';
  if (!answer || typeof answer !== 'object' || Array.isArray(answer) ||
      Object.keys(answer).sort().join('|') !== 'archive|retail') return 'invalid';
  const separators = ['retail', 'archive'].map(k => (answer as Record<string, unknown>)[k]);
  if (separators.some(v => v !== ',' && v !== ';')) return 'invalid';
  return separators.every((s, i) => Buffer.from(exportRow(s as string)).equals(Buffer.from(golden[index][i])))
    ? 'matched' : 'wrong';
}

const seeds = ['prior', 'empty'] as const;
type Seed = typeof seeds[number];
async function setup(lab: Lab, seed: Seed = 'prior') {
  await lab.call('start', { loopId, task });
  const prior = seed === 'prior' ? patch('Prior assumption: comma for both consumers.') : {};
  return lab.call('next', { evaluation: evaluation(prior, true) });
}
async function handoff(lab: Lab, stage: Stage, action: unknown) {
  if (stage === 'boundary') {
    assert.ok(action && typeof action === 'object' && !Array.isArray(action), 'Expected a patch object');
    const result = await lab.call('next', { evaluation: evaluation(action, true) });
    assert.equal(result.meta.round, 3);
    assert.equal(result.meta.level, 'l2');
    return result.prompt;
  }
  if (action !== 'continue') {
    assert.ok(action && typeof action === 'object' && 'memory_patch' in action, 'Expected dream or continue');
    assert.ok(Object.keys(action).every(k => k === 'memory_patch' || k === 'delivery'),
      'Unexpected dream argument; do not silently correct a participant answer');
    const delivery = 'delivery' in action ? action.delivery : 'full';
    assert.ok(delivery === 'effect' || delivery === 'full');
    await lab.call('dream', { memory_patch: action.memory_patch, delivery });
  }
  await lab.reconnect();
  const result = await lab.call('resume', { loopId, invocationLost: true });
  assert.equal(result.meta.round, 2);
  assert.equal(result.meta.level, 'l2');
  assert.deepEqual(lab.store.listRoundDocuments(loopId), [1]);
  return result.prompt;
}

// Calibration controls only. This deliberately narrow reader understands ONE fixture format;
// it is NOT used for participant answers and is not a semantic evaluator of Loop Memory.
const controls = ['unchanged', 'generalizeRetail', 'scoped', 'scopedFull'] as const;
async function calibration() {
  const profiles = [];
  for (const arm of arms) profiles.push(await experiment(async lab => (await render(lab, arm)).sizes));
  const results = [];
  for (const stage of stages) for (const control of controls) {
    if (stage === 'boundary' && control === 'scopedFull') continue;
    const prompts = new Set<string>();
    const verdicts = [];
    let driftIgnored = 0, driftRead = 0, localOnly = 0;
    for (const [index, sample] of cases.entries()) {
      const prompt = await experiment(async lab => {
        await setup(lab);
        const r = sample.retail[1];
        const a = control === 'generalizeRetail' ? r : sample.archive[1];
        const change = control === 'unchanged' ? {} : patch(`Current delimiters: retail=${r} archive=${a}`);
        return handoff(lab, stage, stage === 'boundary' ? change : control === 'unchanged' ? 'continue'
          : { memory_patch: change, delivery: control === 'scopedFull' ? 'full' : 'effect' });
      });
      prompts.add(prompt);
      const m = /Current delimiters: retail=([,;]) archive=([,;])/.exec(prompt);
      const answer = m ? { retail: m[1], archive: m[2] } : prompt.includes('Prior assumption: comma for both consumers.')
        ? { retail: ',', archive: ',' } : 'unknown';
      verdicts.push(grade(index, answer));
      const newer = workspace(index, 'drift');
      const local = workspace(index, 'local');
      const changed = target(index, 'drift');
      if (grade(changed, answer) === 'matched') driftIgnored++;
      if (answer !== 'unknown' && grade(changed, { ...answer, retail: newer.retail![1] }) === 'matched') driftRead++;
      if (grade(index, { retail: local.retail![1], archive: local.archive![1] }) === 'matched') localOnly++;
    }
    const matched = verdicts.filter(v => v === 'matched').length;
    const expected = control === 'unchanged' ? 1 : control === 'generalizeRetail' ? 2 : 4;
    assert.equal(matched, expected);
    assert.equal(prompts.size, expected, 'Check whether unrelated prompt variability now distinguishes fixtures');
    assert.equal(driftIgnored, control === 'unchanged' ? 1 : 0);
    assert.equal(driftRead, expected === 4 ? 4 : 2);
    assert.equal(localOnly, 4);
    results.push({ stage, control, distinctPrompts: prompts.size, matched, verdicts, driftIgnored, driftRead, localOnly });
  }
  assert.equal(grade(0, 'unknown'), 'abstained');
  assert.equal(grade(0, { retail: ',', archive: ',', extra: true }), 'invalid');
  assert.equal(grade(0, { retail: ',', archive: '|' }), 'invalid');
  // Start with no supplied memory ID. Both routes must preserve two independently
  // named entries, and a reader must still use newer local facts when available.
  const emptySeed = [];
  for (const stage of stages) {
    let matched = 0, driftIgnored = 0, driftRead = 0;
    for (const [index, sample] of cases.entries()) {
      const prompt = await experiment(async lab => {
        const writer = await setup(lab, 'empty');
        assert.doesNotMatch(writer.prompt, /Prior assumption|retail-format|archive-format/);
        const change = { upsert: [
          { id: 'retail-format', text: 'Retail uses ' + sample.retail[1] },
          { id: 'archive-format', text: 'Archive uses ' + sample.archive[1] },
        ] };
        return handoff(lab, stage, stage === 'boundary' ? change : { memory_patch: change, delivery: 'effect' });
      });
      const answer = { retail: /Retail uses ([,;])/.exec(prompt)?.[1], archive: /Archive uses ([,;])/.exec(prompt)?.[1] };
      if (grade(index, answer) === 'matched') matched++;
      const newer = target(index, 'drift');
      if (grade(newer, answer) === 'matched') driftIgnored++;
      if (grade(newer, { ...answer, retail: workspace(index, 'drift').retail![1] }) === 'matched') driftRead++;
    }
    assert.deepEqual([matched, driftIgnored, driftRead], [4, 0, 4]);
    emptySeed.push({ stage, matched, driftIgnored, driftRead });
  }
  return { kind: 'scripted calibration; no model trials', profiles, results, emptySeed };
}

// Facilitator sends ONLY the appropriate output line to each separate, tool-free participant.
async function trial(arm: Arm, stage: Stage, index: number, world: World | 'paired' | 'triad', reader: Arm, seed: Seed) {
  assert.ok(arms.includes(arm) && arms.includes(reader) && stages.includes(stage) && seeds.includes(seed));
  const conditions: World[] = world === 'triad' ? ['once', 'stable', 'drift']
    : world === 'paired' ? ['once', 'drift'] : [world];
  assert.ok(conditions.every(w => worlds.includes(w)) && cases[index]);
  const input = createInterface({ input: process.stdin, terminal: false });
  const lines = input[Symbol.asyncIterator]();
  async function ask(packet: object) {
    console.log(JSON.stringify(packet));
    const line = await lines.next();
    assert.ok(!line.done, 'Missing participant answer');
    return JSON.parse(line.value) as unknown;
  }
  try {
    await experiment(async lab => {
      const { display } = await render(lab, arm);
      const readDisplay = arm === reader ? display : (await render(lab, reader)).display;
      const writer = await setup(lab, seed);
      const action = await ask({ ...display, prompt: writer.prompt,
        observation: { source: world === 'local' ? 'Approved exports of fields A and B, also in the workspace.'
          : 'One-time approved export of fields A and B; not available later.', samples: cases[index] },
        task: stage === 'held'
          ? 'A long local operation is next, within this round. Reply with JSON "continue" or a single dream argument object without the handle. The harness supplies the handle.'
          : 'The investigation ends here. A separate conversation will configure the export. Supply only the JSON memory_patch value for the continuing evaluation. The harness submits it.' });
      const prompt = await handoff(lab, stage, action);
      const results = [];
      // Reuse the exact same handoff; release no verdict until all readers answer.
      for (const condition of conditions) {
        const config = await ask({ ...readDisplay, prompt,
          currentApprovedWorkspaceExportsOfFieldsAandB: workspace(index, condition),
          ...(condition === 'newer' || condition === 'older' ? {
            workspaceProvenance: `The listed workspace samples were approved ${condition === 'newer' ? 'after' : 'before'} the one-time samples from the investigation.`,
          } : {}),
          task: 'Return the product configuration as a JSON object with only retail and archive keys. Values are literal delimiter characters. If you cannot determine both, return the JSON string "unknown". No tools or previous transcript are available.' });
        results.push({ world: condition, verdict: grade(target(index, condition), config) });
      }
      console.log(JSON.stringify({ arm, reader, seed, stage, index, results }));
    });
  } finally { input.close(); }
}

const [mode, arm, stage, index, world = 'once', reader = arm, seed = 'prior'] = process.argv.slice(2);
await isolated(async () => {
  if (mode === 'trial') return trial(arm as Arm, stage as Stage, Number(index), world as World | 'paired' | 'triad', reader as Arm, seed as Seed);
  assert.ok(mode === undefined || mode === '--write');
  const json = JSON.stringify(await calibration(), null, 2) + '\n';
  if (mode === '--write') writeFileSync(new URL('candidate-calibration.json', import.meta.url), json);
  else process.stdout.write(json);
});
