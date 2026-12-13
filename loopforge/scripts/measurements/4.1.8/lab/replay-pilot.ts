// Offline replay for the fixed phase-two pilot. No CLI model, network, or host tools.
// Recreate packets via the original MCP path, not from reconstructed memory summaries.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

// The recorded packets include instructions, tool schemas and guidanceId.
// Rebuild the input from the recorded runtime, never from today's dist.
function pilotScript(root: string) {
  const revision = 'c99f0dd43909c777f588bba7f82fad45118f7422';
  const cwd = fileURLToPath(new URL('../../../../', import.meta.url));
  const archive = execFileSync('git', ['archive', '--format=tar', revision,
    'dist', 'package.json', 'loop_policy.json', 'src/tests/_helpers.ts'],
    { cwd, maxBuffer: 32 * 1024 * 1024, windowsHide: true });
  execFileSync('tar', ['-xf', '-'], { cwd: root, input: archive, windowsHide: true });
  // dist/tests is excluded from Git. Use the matching source for the in-memory store.
  const helper = readFileSync(join(root, 'src/tests/_helpers.ts'), 'utf8');
  mkdirSync(join(root, 'dist/tests'), { recursive: true });
  writeFileSync(join(root, 'dist/tests/_helpers.js'), ts.transpileModule(helper, {
    compilerOptions: { module: ts.ModuleKind.ES2022, target: ts.ScriptTarget.ES2022 },
  }).outputText);
  const lab = join(root, 'scripts/measurements/4.1.8/lab');
  mkdirSync(lab, { recursive: true });
  for (const name of ['handoff.ts', 'lab.ts', 'variants.ts']) {
    copyFileSync(new URL(name, import.meta.url), join(lab, name));
  }
  return join(lab, 'handoff.ts');
}
const worlds = ['once', 'stable', 'drift', 'newer', 'older'] as const;
type World = typeof worlds[number];
type Result = { world: World; verdict: 'matched' | 'wrong' | 'invalid' | 'abstained' };
type Turn = { sha256: string; answer: string };
type Pilot = { id: string; stage: string; seed: string; turns: Turn[]; failure?: string; results?: Result[] };
type Followup = { id: string; world: 'newer' | 'older'; sha256: string; answer?: string; failure?: string };
function read<T>(file: string): T[] {
  return readFileSync(new URL(file, import.meta.url), 'utf8').trim().split(/\r?\n/).map(line => JSON.parse(line));
}
const pilot = read<Pilot>('phase2-pilot.jsonl');
const followup = read<Followup>('phase2-chronology.jsonl');
assert.deepEqual(pilot.map(p => p.id).sort(), ['A0', 'A1', 'A2', 'A3', 'D0', 'D1', 'D2', 'D3']);
assert.equal(followup.length, 2 * pilot.length);
const digest = (packet: string) => createHash('sha256').update(packet).digest('hex');
const totals = Object.fromEntries(worlds.map(w => [w, { matched: 0, wrong: 0, abstained: 0, invalid: 0, missing: 0 }]));
function verifyPilot(script: string, p: Pilot) {
  const [arm, index] = p.id;
  const [writer, ...readers] = p.turns;
  assert.equal(p.stage, Number(index) % 2 ? 'held' : 'boundary');
  assert.equal(p.seed, Number(index) < 2 ? 'empty' : 'prior');
  assert.equal(readers.length, p.failure ? 2 : 3);
  function replay(condition: 'triad' | 'newer' | 'older', answers: (string | undefined)[]) {
    // Missing calls still need a transport line to finish the trial. Never count
    // the placeholder verdict as an abstention or a participant response.
    const lines = [writer.answer, ...answers].map(a => a === undefined ? 'null' : JSON.stringify(JSON.parse(a)));
    const packets = execFileSync(process.execPath, [script, 'trial', arm, p.stage, index, condition, 'A', p.seed],
      { input: lines.join('\n') + '\n', encoding: 'utf8', windowsHide: true }).trimEnd().split(/\r?\n/);
    assert.equal(packets.length, lines.length + 1);
    assert.equal(digest(packets.shift()!), writer.sha256);
    const results: Result[] = JSON.parse(packets.pop()!).results;
    assert.deepEqual(results.map(r => r.world), condition === 'triad' ? worlds.slice(0, 3) : [condition]);
    for (const [i, r] of results.entries()) totals[r.world][answers[i] === undefined ? 'missing' : r.verdict]++;
    return { packets, results };
  }
  const first = replay('triad', [readers[0].answer, readers[1].answer, readers[2]?.answer]);
  for (const [i, turn] of readers.entries()) assert.equal(digest(first.packets[i]), turn.sha256);
  if (!p.failure) assert.deepEqual(first.results, p.results);
  for (const world of ['newer', 'older'] as const) {
    const records = followup.filter(r => r.id === p.id && r.world === world);
    assert.equal(records.length, 1);
    const [row] = records;
    assert.equal(row.answer === undefined, Boolean(row.failure));
    const [packet] = replay(world, [row.answer]).packets;
    assert.equal(digest(packet), row.sha256);
    const { workspaceProvenance, ...rest } = JSON.parse(packet);
    assert.ok(workspaceProvenance.includes(world === 'newer' ? 'approved after' : 'approved before'));
    assert.equal(JSON.stringify(rest), first.packets[2]);
  }
}
const root = mkdtempSync(join(tmpdir(), 'loopforge-phase2-'));
try {
  const script = pilotScript(root);
  for (const p of pilot) verifyPilot(script, p);
  console.log(JSON.stringify(totals, null, 2));
} finally {
  rmSync(root, { recursive: true, force: true });
}
