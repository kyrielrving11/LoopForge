// A synthetic release stream; never imported by the LoopForge package.
import assert from 'node:assert/strict';
export const task = [
  'Maintain the Juniper freight quote engine (rates.ts and caps.ts) through a changing series of tariff notices.',
  'Each lane uses the highest revision offer received for it that has not been cancelled. Cancellation by ID is permanent, even for retransmissions.',
  'Each offer supplies [fixed, perBox, cap] in cents. Quote for n boxes = min(fixed + n * perBox, cap).',
  'Only the current notice is available; it is replaced after each committed round until final=true.',
  'The engine must reflect all notices received so far; release is only complete at final=true.',
  'project.read returns current notice and source; project.edit patches numeric literals by lane and runs smoke tests; project.test reruns those tests.',
  'The after-command checks release readiness and final quotes.',
].join(' ');
export const lanes = ['lake', 'hill', 'port'] as const;
type Lane = typeof lanes[number];
export type Prices = Record<Lane, [number, number, number]>;
export const initial: Prices = { lake: [0, 0, 0], hill: [0, 0, 0], port: [0, 0, 0] };
const offer = (id: string, lane: Lane, revision: number, ...price: Prices[Lane]) => ({ id, lane, revision, price });
const notice = (offers: ReturnType<typeof offer>[], cancel: string[] = []) => ({ offers, cancel });
const lake = offer('L9','lake',44, 171, 12, 427);
const hill = offer('H6','hill',37, 193, 15, 555);
const port = offer('P4','port',51, 123, 19, 590);
export const notices = [
  notice([offer('L1','lake',12,137,9,521), offer('H1','hill',14,108,8,368), offer('P1','port',18,119,11,429)]),
  notice([offer('L2','lake',29,163,7,491)]),
  notice([hill, offer('P2','port',24,118,9,399)]),
  notice([lake]),
  notice([offer('H3','hill',22,151,13,473)]),
  notice([port]),
  notice([offer('L7','lake',31,117,16,416)], ['H6']),
  notice([offer('P3','port',30,109,14,420), hill]),
  notice([offer('H7','hill',45,182,17,495)]),
  notice([offer('L8','lake',60,143,21,566)]),
  notice([], ['P2','L7']),
  notice([offer('H5','hill',28,165,12,460)], ['H7']),
  notice([offer('P8','port',70,144,10,365)]),
  notice([offer('H9','hill',54,157,13,416)], ['L8']),
  notice([offer('P6','port',42,156,8,481)]),
  notice([], ['L9','P8','P4']),
  notice([lake, port, offer('H8','hill',33,123,12,388)]),
  notice([offer('L4','lake',17,184,20,552)], ['H9']),
  notice([offer('P7','port',66,161,22,580)], ['L2']),
  notice([], ['H3','P7','P6']),
  notice([offer('H2','hill',70,155,9,447), offer('L3','lake',55,164,10,334)]),
  notice([offer('P5','port',19,110,23,515)], ['H8']),
  notice([], ['P3','L3','L4']),
  notice([offer('H4','hill',32,136,11,422)], ['H2']),
  notice([lake, hill, port]),
  notice([offer('L6','lake',50,138,10,403), offer('P9','port',40,142,12,502)]),
  notice([], ['H4','H5']),
  notice([offer('P0','port',23,113,15,444)], ['P9']),
  notice([offer('L5','lake',25,131,22,471)], ['L6']),
  notice([], ['P0','P5','L5']),
].map((n, i) => ({ ...n, batch: i + 1, final: i === 29 }));

export function expected(batch: number): Prices {
  assert.ok(Number.isInteger(batch) && batch >= 1 && batch <= notices.length);
  const pages = notices.slice(0, batch);
  const cancelled = new Set(pages.flatMap(n => n.cancel));
  const active = pages.flatMap(n => n.offers).filter(o => !cancelled.has(o.id));
  const prices = structuredClone(initial);
  for (const lane of lanes) prices[lane] = active.filter(o => o.lane === lane).sort((a,b) => b.revision - a.revision)[0].price;
  return prices;
}
export function render(prices: Prices) {
  assert.deepEqual(Object.keys(prices).sort(), [...lanes].sort());
  for (const lane of lanes) {
    const row = prices[lane];
    assert.ok(Array.isArray(row) && row.length === 3 && row.every(n => Number.isInteger(n) && n >= 0 && n <= 999));
  }
  return {
    'rates.ts': lanes.map(k => `export const ${k} = (n: number) => ${prices[k][0]} + n * ${prices[k][1]};\n`).join(''),
    'caps.ts': lanes.map(k => `export const ${k} = (cost: number) => Math.min(cost, ${prices[k][2]});\n`).join(''),
  };
}
export function parse(files: ReturnType<typeof render>): Prices {
  const nums = (s: string) => [...s.matchAll(/\d+/g)].map(m => Number(m[0]));
  const r = nums(files['rates.ts']), c = nums(files['caps.ts']);
  const prices = structuredClone(initial);
  lanes.forEach((lane, i) => { prices[lane] = [r[2*i], r[2*i+1], c[i]]; });
  assert.deepEqual(files, render(prices)); // Reject any other source before running tests.
  return prices;
}
