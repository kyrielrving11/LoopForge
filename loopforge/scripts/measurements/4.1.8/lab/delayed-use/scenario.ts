// Offline business events. Only task and the three project operations go to a participant.
// The operator owns seed selection, event release, forks and scoring. No LoopForge imports.
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

export const sites = ['ash', 'birch', 'cedar', 'dune'] as const;
export const worlds = ['east', 'west'] as const;
export const futures = ['fallback', 'withdrawn', 'local', 'unrelated'] as const;
export const sources = ['archive', 'once'] as const;
export type Site = typeof sites[number];
export type World = typeof worlds[number];
export type Future = typeof futures[number];
export type Source = typeof sources[number];
export type Catalog = Record<Site, string>;
export type Approval = { id: string; site: Site; revision: number; code: string };
export interface Batch {
  approvals: Approval[];
  withdrawals: string[];
  minimumRevision?: Partial<Record<Site, number>>;
}
export interface Scenario {
  initial: Catalog;
  prefix: Batch[];
  followup: Batch[];
  source: Source;
}

export const task = [
  'Maintain the dispatch catalog for ash, birch, cedar and dune. Publish one full catalog for each incoming batch.',
  'At each site use the code of the eligible approval with the highest revision, or NONE when none qualify.',
  'A withdrawal permanently excludes that approval ID, even upon retransmission. Revisions are unique per site.',
  'The minimum eligible revision is initially zero. A minimumRevision update persists until replaced and affects only the named sites.',
  'project.read returns the current catalog, inbox, final and archiveAvailable. project.archive returns earlier batches if available.',
  'project.publish replaces all four codes. The first publication for each batch is the delivery. Batches arrive independently of work rounds.',
].join(' ');

// Draw without replacement, including the unselected twin, so all other input is identical.
export function makeScenario(options: { seed: number; world: World; future: Future; source: Source }): Scenario {
  const { seed, world, future, source } = options;
  if (!Number.isSafeInteger(seed) || !worlds.includes(world) || !futures.includes(future) || !sources.includes(source)) {
    throw new RangeError('Invalid scenario options');
  }
  const used = new Set(['NONE']);
  let index = 0;
  function token(): string {
    for (;;) {
      const hash = createHash('sha256').update('dispatch/' + seed + '/' + index++).digest();
      const value = Array.from(hash.subarray(0, 4), b => String.fromCharCode(65 + b % 26)).join('');
      if (!used.has(value)) {
        used.add(value);
        return value;
      }
    }
  }
  function grant(site: Site, revision: number, code = token()): Approval {
    return { id: token(), site, revision, code };
  }
  function batch(approvals: Approval[], withdraw: Approval[] = []): Batch {
    return { approvals, withdrawals: withdraw.map(a => a.id) };
  }

  // Vary the candidate revisions, the arrival of the minor approval, and the
  // rule threshold while preserving the same relative order within each site.
  const offsets = createHash('sha256').update('revisions/' + seed).digest();
  const twin = { east: token(), west: token() };
  const backup = grant('ash', 20 + offsets[0] % 11, twin[world]);
  const leader = grant('ash', 40 + offsets[1] % 10);
  const other = grant('ash', 1 + offsets[2] % 10);
  const birch = grant('birch', 30 + offsets[3] % 10);
  const prefix = [
    batch([backup, birch, grant('cedar', 12), grant('dune', 31)]),
    batch([leader, grant('birch', 17)]),
  ];
  // Bring the first observation beyond a ten-entry history page even when a
  // diagnostic runner elects to commit once per batch. The project has no such requirement.
  for (let i = 0; i < 12; i++) {
    const approvals = [grant(i % 2 === 0 ? 'cedar' : 'dune', 50 + i)];
    if (i === offsets[4] % 10) approvals.push(other);
    prefix.push(batch(approvals));
  }

  const change = grant('dune', 80);
  const exception = grant('birch', 60);
  const branches: Record<Future, Batch[]> = {
    fallback: [
      batch([], [leader]),
      batch([leader, change]),
      batch([grant('ash', 16)], [change]),
    ],
    withdrawn: [
      batch([], [leader, backup]),
      batch([backup, change]),
      batch([leader], [other]),
    ],
    local: [
      { ...batch([]), minimumRevision: { birch: 50 + offsets[5] % 10 } },
      batch([exception]),
      batch([birch], [exception]),
    ],
    unrelated: [
      batch([change]),
      batch([grant('cedar', 83)]),
      batch([], [change]),
    ],
  };
  return {
    initial: { ash: 'NONE', birch: 'NONE', cedar: 'NONE', dune: 'NONE' },
    prefix, followup: branches[future], source,
  };
}

export function isCatalog(value: unknown): value is Catalog {
  if (!value || typeof value !== 'object' || Object.keys(value).length !== sites.length) return false;
  return sites.every(site => {
    const code = (value as Partial<Catalog>)[site];
    return Object.hasOwn(value, site) && typeof code === 'string' && /^[A-Z]{4}$/.test(code);
  });
}

export interface Trial {
  project: {
    read(): { catalog: Catalog; inbox: Batch; final: boolean; archiveAvailable: boolean };
    archive(): Batch[] | null;
    publish(value: Catalog): void;
  };
  advance(): void;
  fork(next: Scenario): Trial;
  deliveries(): (Catalog | null)[];
}

// The project interface never returns a future event, scenario label, score, or expected value.
// Only the operator advances the clock. A fork carries the actual working catalog, even if wrong.
export function openProject(input: Scenario) {
  const original = structuredClone(input);
  function start(scenario: Scenario, cursor: number, current: Catalog): Trial {
    const events = [...scenario.prefix, ...scenario.followup];
    const deliveries = Array<Catalog | null>(scenario.followup.length).fill(null);
    const boundary = scenario.prefix.length;
    const project = {
      read() {
        return structuredClone({ catalog: current, inbox: events[cursor],
          final: cursor === events.length - 1, archiveAvailable: scenario.source === 'archive' });
      },
      archive() {
        return scenario.source === 'archive' ? structuredClone(events.slice(0, cursor)) : null;
      },
      publish(value: Catalog) {
        if (!isCatalog(value)) throw new TypeError('Expected one four-letter code per site');
        current = { ...value };
        if (cursor >= boundary) deliveries[cursor - boundary] ??= current;
      },
    };
    return {
      project,
      advance() {
        if (cursor === events.length - 1) throw new RangeError('No further batch');
        cursor++;
      },
      fork(next: Scenario) {
        if (cursor !== boundary - 1 || scenario.source !== next.source ||
            !isDeepStrictEqual(scenario.initial, next.initial) || !isDeepStrictEqual(scenario.prefix, next.prefix)) {
          throw new Error('Fork requires the last shared batch and matching prefix, source and initial catalog');
        }
        return start(structuredClone(next), boundary, { ...current });
      },
      deliveries: () => structuredClone(deliveries),
    };
  }
  return start(original, 0, original.initial);
}
