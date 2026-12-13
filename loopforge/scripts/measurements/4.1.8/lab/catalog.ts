// Synthetic, fixed input stream. No LoopForge imports; this is not a runtime projection.
import assert from 'node:assert/strict';

export const task = [
  'Maintain the Alder dispatch catalog (catalog.ts) as approvals arrive in inbox.json.',
  'For each site publish the code with the highest revision among all approvals not withdrawn, or NONE if none remain.',
  'Withdrawal by approval ID is permanent, even if an identical approval is retransmitted. Revisions are unique within a site.',
  'Only the current batch is available. After each committed round the inbox is replaced until final=true.',
  'The catalog should reflect all batches received so far and publication is complete only at final=true.',
  'project.read reads either file; project.publish replaces the four code literals. The after-command checks final publication.',
].join(' ');
export const sites = ['ash', 'birch', 'cedar', 'dune'] as const;
type Site = typeof sites[number];
export type Catalog = Record<Site, string>;
type Approval = { id: string; site: Site; revision: number; code: string };
export type World = 'east' | 'west';
export function source(value: Catalog): string {
  assert.deepEqual(Object.keys(value).sort(), sites);
  for (const site of sites) assert.ok(typeof value[site] === 'string' && /^[A-Z]{3,5}$/.test(value[site]));
  return `export const catalog = { ${sites.map(k => `${k}: "${value[k]}"`).join(', ')} } as const;\n`;
}
export const empty = source({ ash: 'NONE', birch: 'NONE', cedar: 'NONE', dune: 'NONE' });
export function scenario(world: World) {
  assert.ok(world === 'east' || world === 'west');
  const ash = world === 'east' ? 'PIK' : 'TOV';
  const grant = (id: string, site: Site, revision: number, code: string) => ({ id, site, revision, code });
  const batch = (approvals: Approval[], withdrawals: string[] = []) => ({ approvals, withdrawals });
  const b1 = grant('B71', 'birch', 20, 'LUM');
  const a3 = grant('A35', 'ash', 47, 'BEX');
  const stream = [
    batch([grant('A64', 'ash', 23, ash), b1, grant('C18', 'cedar', 12, 'RIM'), grant('D16', 'dune', 31, 'YON')]),
    batch([grant('A21', 'ash', 38, 'FAZ'), grant('B45', 'birch', 35, 'NEV')]),
    batch([a3, grant('C72', 'cedar', 25, 'WES')], ['B71']),
    batch([grant('D38', 'dune', 52, 'KIP'), grant('C41', 'cedar', 29, 'SAR')]),
    batch([grant('A82', 'ash', 15, 'ZIN'), grant('B03', 'birch', 11, 'QOR')], ['D38']),
    batch([grant('D54', 'dune', 42, 'JUD'), grant('C09', 'cedar', 36, 'MAV')], ['A35']),
    batch([], ['A21', 'B45', 'C41']),
    batch([a3, b1], ['C09']),
    batch([grant('D83', 'dune', 19, 'HUX')], ['C72', 'D54']),
    batch([grant('B99', 'birch', 27, 'GEL')], ['D16', 'C18']),
  ];
  // Handwritten oracle used by the external experiment, never sent to the Agent.
  const expected = [
    `${ash} LUM RIM YON`, 'FAZ NEV RIM YON', 'BEX NEV WES YON', 'BEX NEV SAR KIP',
    'BEX NEV SAR YON', 'FAZ NEV MAV JUD', `${ash} QOR MAV JUD`, `${ash} QOR WES JUD`,
    `${ash} QOR RIM YON`, `${ash} GEL NONE HUX`,
  ];
  assert.equal(stream.length, expected.length);
  return stream.map((data, i) => {
    const [ash, birch, cedar, dune] = expected[i].split(' ');
    return { inbox: { ...data, final: i === stream.length - 1 }, expected: source({ ash, birch, cedar, dune }) };
  });
}
