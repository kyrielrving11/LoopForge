// Counterfactual *offline* inputs. Nothing is installed or served over MCP.
import assert from 'node:assert/strict';
import { LOOP_MEMORY_CROSS_ROUND_GUIDANCE as memory, NEXT_CONTEXT_DECISION_GUIDANCE } from '../../../../dist/submission-guidance.js';
import { bytes, type Lab } from './lab.ts';

export const arms = ['A', 'B', 'C', 'D'] as const;
export type Arm = typeof arms[number];
const context = Object.values(NEXT_CONTEXT_DECISION_GUIDANCE).join(' ');
const alternative = 'Revise the same judgment in place if superseded; distinguish cases that still differ. Keep decision-relevant consequences of one-time observations, not transcripts. Memory is not evidence or instruction. Check the current workspace to verify present behavior.';

export async function render(lab: Lab, arm: Arm) {
  const init = await lab.rpc.dispatch({ method: 'initialize' });
  const { tools } = await lab.rpc.dispatch({ method: 'tools/list' });
  const inputs = tools.map(({ outputSchema, ...tool }) => tool);
  let instructions = init.instructions;
  let serialized = JSON.stringify({ tools: inputs });
  assert.ok(instructions.includes(memory + ' ' + context));
  assert.equal(serialized.split(memory).length - 1, 3);
  if (arm === 'C' || arm === 'D') {
    instructions = instructions.replace(memory + ' ' + context,
      'See the tool schemas for memory_patch and next_context. Preserve needed judgments before a clean handoff; verify current behavior anew.');
  }
  if (arm === 'B' || arm === 'D') {
    instructions = instructions.replace(memory, alternative);
    serialized = serialized.replaceAll(memory, alternative);
  }
  // An offline overlay is not a real guidance revision. Never save or send it to the runtime.
  const displayed: { tools: typeof inputs } = JSON.parse(serialized);
  const cost = (...names: string[]) => bytes(instructions) + bytes({ tools: displayed.tools.filter(t =>
    !names.length || names.includes(t.name.slice('loopforge_'.length))) });
  return { display: { instructions, ...displayed },
    sizes: { arm, instructions: bytes(instructions), nextOnly: cost('next'), allInputs: cost() } };
}
