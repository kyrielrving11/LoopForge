// Node 24 lab only. Execute only regenerated, numeric-only functions, never arbitrary input.
import * as nodeModule from 'node:module';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expected, lanes, parse, render, type Prices } from './freight.ts';
// The package targets Node 18; this lab runs on 24 without changing package types.
const { stripTypeScriptTypes } = nodeModule as typeof nodeModule & { stripTypeScriptTypes(body: string): string };
export function read(root: string) {
  const text = (name: string) => readFileSync(join(root, name), 'utf8');
  const files = { 'rates.ts': text('rates.ts'), 'caps.ts': text('caps.ts') };
  return { files, prices: parse(files), notice: JSON.parse(text('notice.json')) };
}
export function write(root: string, prices: Prices) {
  const files = render(prices);
  for (const [name, body] of Object.entries(files)) writeFileSync(join(root, name), body);
}
export async function test(prices: Prices, batch: number, full = false) {
  const files = render(prices);
  const load = (body: string) => import(`data:text/javascript;base64,${Buffer.from(stripTypeScriptTypes(body)).toString('base64')}`);
  const rates = await load(files['rates.ts']), caps = await load(files['caps.ts']);
  const targets = expected(batch);
  const sizes = full ? Array.from({ length: 101 }, (_, i) => i) : [1, 12, 60];
  for (const lane of lanes) {
    const [flat, each, limit] = targets[lane];
    for (const boxes of sizes) {
      const want = Math.min(flat + boxes * each, limit);
      const actual = caps[lane](rates[lane](boxes));
      if (actual !== want) return { ok: false, lane, boxes, want, actual };
    }
  }
  return { ok: true };
}
