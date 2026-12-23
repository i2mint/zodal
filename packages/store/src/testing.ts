/**
 * `@zodal/store/testing` — the DataProvider conformance kit.
 *
 * Every `zodal-store-*` adapter is required to test the same contract (CRUD,
 * `getList` with filter/search/sort/pagination, honest capabilities, errors).
 * Before this kit each adapter wrote its own copy of those tests, and the copies
 * drifted. This module is the one statement of the contract, as plain data:
 *
 * ```ts
 * import { describe, it } from 'vitest';
 * import { providerContract } from '@zodal/store/testing';
 *
 * const cases = await providerContract({ make: (seed) => createMyProvider(seed) });
 *
 * describe('my adapter: DataProvider contract', () => {
 *   for (const c of cases) (c.skip ? it.skip : it)(c.name, c.run);
 * });
 * ```
 *
 * Filter cases whose operators a provider leaves out of its declared
 * `filterOperators` are skipped. A provider that cannot express a construct at all
 * (e.g. `not` over a compound expression) must say so with `options.skip`, so
 * the deviation is written down rather than silent.
 *
 * It depends on no test framework: each case's `run` throws a
 * {@link ContractViolation} on failure, so it works under vitest, jest, node:test
 * or a plain script.
 */

import { isContentRef } from '@zodal/core';
import { isNotFound } from './not-found.js';
import type { DataProvider } from './data-provider.js';
import type { ProviderCapabilities } from './capabilities.js';
import { DEFAULT_CAPABILITIES } from './capabilities.js';

/** The row type every contract case uses. */
export interface ContractRow {
  id: string;
  name: string;
  status: 'draft' | 'active' | 'archived';
  priority: number;
  tags: string[];
}

/** The rows a provider under test must hold when a case starts (fresh copies per case). */
export const CONTRACT_SEED: readonly Readonly<ContractRow>[] = deepFreeze([
  { id: '1', name: 'Alpha Project', status: 'active', priority: 3, tags: ['web', 'frontend'] },
  { id: '2', name: 'Beta API', status: 'draft', priority: 1, tags: ['api'] },
  { id: '3', name: 'Gamma Platform', status: 'archived', priority: 5, tags: ['web', 'api', 'backend'] },
  { id: '4', name: 'Delta Service', status: 'active', priority: 2, tags: ['api', 'microservice'] },
  { id: '5', name: 'Epsilon UI', status: 'draft', priority: 4, tags: ['web', 'frontend', 'design'] },
] as ContractRow[]);

/**
 * Ids that are unsafe as a filename, an S3 key segment or a URL segment, with a
 * label (used in case names). The contract requires each to be stored exactly as
 * given or refused.
 */
export const HOSTILE_IDS: readonly (readonly [label: string, id: string])[] = [
  ['parent traversal', '../escape'],
  ['slash', 'a/b'],
  ['backslash', 'a\\b'],
  ['dot', '.'],
  ['dot-dot', '..'],
  ['NUL', 'nul\u0000byte'],
  ['very long', 'x'.repeat(1000)],
  ['unicode and spaces', ' café ☕ '],
  ['leading tilde', '~tilde'],
  ['percent-encoded', 'a%2Fb'],
];

function deepFreeze<V>(value: V): V {
  if (value && typeof value === 'object') {
    for (const v of Object.values(value)) deepFreeze(v);
    Object.freeze(value);
  }
  return value;
}

export interface ProviderContractOptions {
  /**
   * Build a provider that holds exactly `seed` (keyed by `id`). Called once per
   * case, so cases never see each other's writes. May be async (create a temp dir,
   * seed a bucket, ...).
   */
  make: (seed: ContractRow[]) => DataProvider<ContractRow> | Promise<DataProvider<ContractRow>>;
  /**
   * Cases to skip, by name, with the reason (reported as the case's `skip`).
   * A skip is a documented deviation from the contract, not a silent one.
   */
  skip?: Record<string, string>;
  /** Release what `make` created (a temp dir, a bucket prefix...); called after each case. */
  dispose?: (provider: DataProvider<ContractRow>) => void | Promise<void>;
}

export interface ContractCase {
  /** Stable, human-readable name (also the key for `options.skip`). */
  name: string;
  /** Throws {@link ContractViolation} when the provider breaks the contract. */
  run: () => Promise<void>;
  /** Why this case is skipped (from `options.skip`, or a capability the provider declares false). */
  skip?: string;
}

/** Thrown by a contract case: what was expected, and what the provider did. */
export class ContractViolation extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ContractViolation';
  }
}

function fail(message: string): never {
  throw new ContractViolation(message);
}

function show(value: unknown): string {
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (a instanceof Date || b instanceof Date) {
    return a instanceof Date && b instanceof Date && a.getTime() === b.getTime();
  }
  if (a instanceof Map || b instanceof Map || a instanceof Set || b instanceof Set) {
    if (a.constructor !== b.constructor) return false;
    return deepEqual([...(a as any).entries()], [...(b as any).entries()]);
  }
  const ka = Object.keys(a as object);
  const kb = Object.keys(b as object);
  if (ka.length !== kb.length) return false;
  return ka.every((k) => deepEqual((a as any)[k], (b as any)[k]));
}

function equal(actual: unknown, expected: unknown, what: string): void {
  if (!deepEqual(actual, expected)) {
    fail(`${what}: expected ${show(expected)}, got ${show(actual)}`);
  }
}

/** `actual` has every field of `expected` with the same value (extra fields allowed). */
function hasFields(actual: unknown, expected: Record<string, unknown>, what: string): void {
  if (typeof actual !== 'object' || actual === null) fail(`${what}: expected an object, got ${show(actual)}`);
  for (const [k, v] of Object.entries(expected)) {
    if (!deepEqual((actual as any)[k], v)) {
      fail(`${what}: field "${k}" expected ${show(v)}, got ${show((actual as any)[k])}`);
    }
  }
}

/** `call` rejects or throws (synchronously too: a read-only stub may just `throw`). */
async function rejects(call: () => unknown, what: string): Promise<void> {
  let threw = false;
  try {
    await call();
  } catch {
    threw = true;
  }
  if (!threw) fail(`${what}: expected the call to reject, but it resolved`);
}

/** The call rejects with a `NotFound` (by name, so a copy of the class from another package counts). */
async function rejectsNotFound(call: () => unknown, what: string): Promise<void> {
  let error: unknown;
  let threw = false;
  try {
    await call();
  } catch (e) {
    threw = true;
    error = e;
  }
  if (!threw) fail(`${what}: expected a NotFound rejection, but it resolved`);
  if (!isNotFound(error)) {
    fail(`${what}: expected a NotFound rejection (zodal#168: map the backend's "absent" to it), got ${show((error as Error)?.name ?? error)}: ${(error as Error)?.message ?? ''}`);
  }
}

const ids = (rows: readonly { id: string }[]) => rows.map((r) => r.id);
const sortedIds = (rows: readonly { id: string }[]) => [...ids(rows)].sort();

/** A `skip` key that names no case skips nothing: say so (a case may have been renamed). */
function warnUnknownSkips(skip: Record<string, string> | undefined, cases: readonly { name: string }[]): void {
  const names = new Set(cases.map((c) => c.name));
  const unknown = Object.keys(skip ?? {}).filter((name) => !names.has(name));
  if (unknown.length) console.warn(`[zodal] contract: skip names no case: ${unknown.map((n) => JSON.stringify(n)).join(', ')}`);
}

/**
 * The DataProvider contract as a list of independent cases.
 *
 * Async because it builds one provider to read `getCapabilities()`. Write cases
 * are skipped, with the reason, when the provider says it cannot do them; the
 * case "a write the capabilities refuse is refused" then checks that the refused
 * call really rejects, so capabilities must be honest.
 */
export async function providerContract(options: ProviderContractOptions): Promise<ContractCase[]> {
  const seedCopy = () => CONTRACT_SEED.map((r) => ({ ...r, tags: [...r.tags] }));
  const capsOf = (provider: DataProvider<ContractRow>): ProviderCapabilities =>
    provider.getCapabilities?.() ?? DEFAULT_CAPABILITIES;

  type Body = (p: DataProvider<ContractRow>, caps: ProviderCapabilities) => Promise<void>;
  type Gate = (caps: ProviderCapabilities) => string | undefined;
  const cases: { name: string; body: Body; gate?: Gate }[] = [];
  const add = (name: string, body: Body, gate?: Gate) => cases.push({ name, body, gate });

  /** Skip when the provider declares `filterOperators` that leave one of `ops` out for `field`. */
  const ops = (field: string, ...wanted: string[]): Gate => (caps) => {
    const declared = caps.filterOperators;
    if (!declared) return undefined;
    const allowed = declared[field] ?? declared['*'];
    if (!allowed) return undefined;
    const missing = wanted.filter((o) => !(allowed as string[]).includes(o));
    return missing.length
      ? `provider declares filterOperators without ${missing.join(', ')} for "${field}"`
      : undefined;
  };

  // ---- getList: reads ------------------------------------------------------

  add('getList with no params returns every item and the total', async (p) => {
    const r = await p.getList({});
    equal(sortedIds(r.data), ['1', '2', '3', '4', '5'], 'ids');
    equal(r.total, 5, 'total');
  });

  add('getList filter eq', async (p) => {
    const r = await p.getList({ filter: { field: 'status', operator: 'eq', value: 'active' } });
    equal(sortedIds(r.data), ['1', '4'], 'ids');
    equal(r.total, 2, 'total');
  }, ops('status', 'eq'));

  add('getList filter arrayContains (a tag)', async (p) => {
    const r = await p.getList({ filter: { field: 'tags', operator: 'arrayContains', value: 'frontend' } });
    equal(sortedIds(r.data), ['1', '5'], 'ids');
  }, ops('tags', 'arrayContains'));

  add('getList filter arrayContainsAny (any of several tags)', async (p) => {
    const r = await p.getList({
      filter: { field: 'tags', operator: 'arrayContainsAny', value: ['design', 'backend'] },
    });
    equal(sortedIds(r.data), ['3', '5'], 'ids');
  }, ops('tags', 'arrayContainsAny'));

  add('getList filter and/or compound', async (p) => {
    const r = await p.getList({
      filter: {
        and: [
          { field: 'priority', operator: 'gte', value: 2 },
          {
            or: [
              { field: 'status', operator: 'eq', value: 'draft' },
              { field: 'status', operator: 'eq', value: 'archived' },
            ],
          },
        ],
      },
    });
    equal(sortedIds(r.data), ['3', '5'], 'ids');
  }, (caps) => ops('priority', 'gte')(caps) ?? ops('status', 'eq')(caps));

  add('getList filter not (negation of a compound)', async (p) => {
    const r = await p.getList({
      filter: {
        not: {
          or: [
            { field: 'status', operator: 'eq', value: 'active' },
            { field: 'priority', operator: 'gte', value: 5 },
          ],
        },
      },
    });
    equal(sortedIds(r.data), ['2', '5'], 'ids');
  }, (caps) => ops('status', 'eq')(caps) ?? ops('priority', 'gte')(caps));

  add('getList filter contains (substring of a string field)', async (p) => {
    const r = await p.getList({ filter: { field: 'name', operator: 'contains', value: 'Platform' } });
    equal(sortedIds(r.data), ['3'], 'ids');
  }, ops('name', 'contains'));

  add('getList filter in and ne', async (p) => {
    const r = await p.getList({ filter: { field: 'status', operator: 'in', value: ['draft', 'archived'] } });
    equal(sortedIds(r.data), ['2', '3', '5'], 'in ids');
    const n = await p.getList({ filter: { field: 'status', operator: 'ne', value: 'draft' } });
    equal(sortedIds(n.data), ['1', '3', '4'], 'ne ids');
  }, ops('status', 'in', 'ne'));

  // Every row has a status: a provider that drops a condition it does not know gives all of them.
  add('getList filter isNull (what a Trash asks for)', async (p) => {
    const none = await p.getList({ filter: { field: 'status', operator: 'isNull', value: null } });
    equal(sortedIds(none.data), [], 'ids');
    equal(none.total, 0, 'total');
  }, ops('status', 'isNull'));

  add('getList filter isNotNull', async (p) => {
    const all = await p.getList({ filter: { field: 'status', operator: 'isNotNull', value: null } });
    equal(sortedIds(all.data), ['1', '2', '3', '4', '5'], 'ids');
  }, ops('status', 'isNotNull'));

  add('getList search is a case-insensitive substring match', async (p) => {
    const r = await p.getList({ search: 'api' });
    equal(sortedIds(r.data), ['2'], 'ids');
    equal(r.total, 1, 'total');
  });

  add('getList sort ascending and descending', async (p) => {
    const asc = await p.getList({ sort: [{ id: 'priority', desc: false }] });
    equal(ids(asc.data), ['2', '4', '1', '5', '3'], 'ascending ids');
    const desc = await p.getList({ sort: [{ id: 'priority', desc: true }] });
    equal(ids(desc.data), ['3', '5', '1', '4', '2'], 'descending ids');
  });

  add('getList sort by several keys', async (p) => {
    const r = await p.getList({
      sort: [
        { id: 'status', desc: false },
        { id: 'priority', desc: true },
      ],
    });
    equal(ids(r.data), ['1', '4', '3', '5', '2'], 'ids');
  });

  add('getList pagination is 1-based and total counts every match', async (p) => {
    const sort = [{ id: 'priority', desc: false }];
    const page2 = await p.getList({ sort, pagination: { page: 2, pageSize: 2 } });
    equal(ids(page2.data), ['1', '5'], 'page 2 ids');
    equal(page2.total, 5, 'total');
    const last = await p.getList({ sort, pagination: { page: 3, pageSize: 2 } });
    equal(ids(last.data), ['3'], 'last page ids');
    const beyond = await p.getList({ sort, pagination: { page: 4, pageSize: 2 } });
    equal(beyond.data.length, 0, 'items beyond the last page');
    equal(beyond.total, 5, 'total beyond the last page');
  });

  add('getList search with a filter and pagination: total counts every match', async (p) => {
    // 'a ' (with the space) matches the names "Alpha Project" and "Gamma Platform",
    // and nothing else whichever string fields a provider searches, so a total
    // counted before the search (3) or after the page (1) is caught.
    const r = await p.getList({
      search: 'a ',
      filter: { field: 'tags', operator: 'arrayContains', value: 'web' },
      sort: [{ id: 'priority', desc: false }],
      pagination: { page: 1, pageSize: 1 },
    });
    equal(ids(r.data), ['1'], 'ids');
    equal(r.total, 2, 'total');
  }, ops('tags', 'arrayContains'));

  add('getList total counts filtered items, not the page', async (p) => {
    const r = await p.getList({
      filter: { field: 'tags', operator: 'arrayContains', value: 'web' },
      pagination: { page: 1, pageSize: 2 },
    });
    equal(r.data.length, 2, 'page size');
    equal(r.total, 3, 'total');
  }, ops('tags', 'arrayContains'));

  // ---- getOne --------------------------------------------------------------

  add('getOne returns the item', async (p) => {
    const item = await p.getOne('3');
    hasFields(item, { ...CONTRACT_SEED[2] }, 'getOne("3")');
  });

  add('getOne of a missing id rejects', async (p) => {
    await rejectsNotFound(() => p.getOne('nope'), 'getOne("nope")');
  });

  add('mutating a returned item, or its arrays, does not change the store', async (p) => {
    const item = await p.getOne('1');
    item.name = 'mutated';
    item.tags.push('mutated');
    hasFields(await p.getOne('1'), { name: 'Alpha Project', tags: ['web', 'frontend'] }, 'getOne("1") after mutating a getOne result');
    const listed = (await p.getList({})).data.find((r) => r.id === '1')!;
    listed.name = 'mutated';
    listed.tags.push('mutated');
    hasFields(await p.getOne('1'), { name: 'Alpha Project', tags: ['web', 'frontend'] }, 'getOne("1") after mutating a getList result');
  });

  // ---- writes (each gated on an honest capability) -------------------------

  const can = (flag: keyof ProviderCapabilities, verb: string): Gate => (caps) =>
    caps[flag] ? undefined : `provider declares ${String(flag)}: false (${verb} not supported)`;

  add(
    'create with an explicit id stores the item',
    async (p) => {
      const created = await p.create({ id: '6', name: 'Zeta', status: 'draft', priority: 6, tags: [] });
      hasFields(created, { id: '6', name: 'Zeta' }, 'create result');
      hasFields(await p.getOne('6'), { id: '6', name: 'Zeta', priority: 6 }, 'getOne("6")');
      equal((await p.getList({})).total, 6, 'total after create');
    },
    can('canCreate', 'create'),
  );

  add(
    'create without an id assigns one',
    async (p) => {
      const created = await p.create({ name: 'Eta', status: 'draft', priority: 7, tags: [] });
      if (typeof created.id !== 'string' || created.id === '') fail(`create result: expected a string id, got ${show(created.id)}`);
      if (CONTRACT_SEED.some((r) => r.id === created.id)) fail(`create result: assigned id "${created.id}" collides with an existing item`);
      hasFields(await p.getOne(created.id), { name: 'Eta' }, `getOne("${created.id}")`);
      equal((await p.getList({})).total, 6, 'total after create');
    },
    can('canCreate', 'create'),
  );

  add(
    'create with an id that already exists rejects',
    async (p) => {
      await rejects(() => p.create({ id: '1', name: 'dup', status: 'draft', priority: 0, tags: [] }), 'create({id: "1"})');
      hasFields(await p.getOne('1'), { name: 'Alpha Project' }, 'getOne("1") after the refused create');
      equal((await p.getList({})).total, 5, 'total after the refused create');
    },
    can('canCreate', 'create'),
  );

  add(
    'update merges the given fields and keeps the others',
    async (p) => {
      const updated = await p.update('2', { status: 'active' });
      hasFields(updated, { id: '2', status: 'active', name: 'Beta API', priority: 1 }, 'update result');
      hasFields(await p.getOne('2'), { status: 'active', name: 'Beta API', tags: ['api'] }, 'getOne("2")');
    },
    can('canUpdate', 'update'),
  );

  add(
    'update of a missing id rejects',
    async (p) => {
      await rejectsNotFound(() => p.update('nope', { name: 'x' }), 'update("nope")');
    },
    can('canUpdate', 'update'),
  );

  add(
    'updateMany applies the same patch to each id',
    async (p) => {
      const updated = await p.updateMany(['1', '3'], { priority: 9 });
      equal(sortedIds(updated), ['1', '3'], 'updated ids');
      hasFields(await p.getOne('1'), { priority: 9, name: 'Alpha Project' }, 'getOne("1")');
      hasFields(await p.getOne('3'), { priority: 9, name: 'Gamma Platform' }, 'getOne("3")');
      hasFields(await p.getOne('2'), { priority: 1 }, 'getOne("2") untouched');
    },
    can('canBulkUpdate', 'updateMany'),
  );

  add(
    'updateMany skips ids that do not exist',
    async (p) => {
      const updated = await p.updateMany(['1', 'nope'], { priority: 8 });
      equal(sortedIds(updated), ['1'], 'updated ids');
      hasFields(await p.getOne('1'), { priority: 8 }, 'getOne("1")');
      equal((await p.getList({})).total, 5, 'total (no item created for the missing id)');
    },
    can('canBulkUpdate', 'updateMany'),
  );

  add(
    'delete removes the item',
    async (p) => {
      await p.delete('4');
      await rejectsNotFound(() => p.getOne('4'), 'getOne("4") after delete');
      equal((await p.getList({})).total, 4, 'total after delete');
    },
    can('canDelete', 'delete'),
  );

  add(
    'update after delete rejects',
    async (p) => {
      await p.delete('4');
      await rejectsNotFound(() => p.update('4', { name: 'back' }), 'update("4") after delete');
    },
    (caps) => can('canDelete', 'delete')(caps) ?? can('canUpdate', 'update')(caps),
  );

  add(
    'delete of a missing id rejects',
    async (p) => {
      await rejectsNotFound(() => p.delete('nope'), 'delete("nope")');
    },
    can('canDelete', 'delete'),
  );

  add(
    'deleteMany removes every listed item',
    async (p) => {
      await p.deleteMany(['1', '2']);
      equal(sortedIds((await p.getList({})).data), ['3', '4', '5'], 'ids after deleteMany');
    },
    can('canBulkDelete', 'deleteMany'),
  );

  add(
    'deleteMany skips ids that do not exist',
    async (p) => {
      await p.deleteMany(['2', 'nope']);
      equal(sortedIds((await p.getList({})).data), ['1', '3', '4', '5'], 'ids after deleteMany');
    },
    can('canBulkDelete', 'deleteMany'),
  );

  add(
    'upsert inserts a new item and replaces an existing one',
    async (p) => {
      if (!p.upsert) fail('provider declares canUpsert: true but has no upsert method');
      await p.upsert({ id: '7', name: 'Theta', status: 'draft', priority: 0, tags: [] });
      hasFields(await p.getOne('7'), { name: 'Theta' }, 'getOne("7") after insert');
      await p.upsert({ id: '1', name: 'Alpha 2', status: 'archived', priority: 3, tags: [] });
      hasFields(await p.getOne('1'), { name: 'Alpha 2', status: 'archived', tags: [] }, 'getOne("1") after replace');
    },
    can('canUpsert', 'upsert'),
  );

  // ---- hostile ids (zodal#131) --------------------------------------------
  //
  // An id is stored exactly as given, or refused. It must never escape a folder,
  // nest a key, or alias another item: so a stored hostile id must come back from
  // getOne *and* be listed by getList under the same id, and delete must remove it.

  /** A refusal is any error but a programming error (a TypeError is a crash, not a refusal). */
  const isRefusal = (err: unknown) =>
    !(err instanceof TypeError || err instanceof ReferenceError || err instanceof SyntaxError);
  const seedIds = ['1', '2', '3', '4', '5'];

  for (const [label, id] of HOSTILE_IDS) {
    add(
      `hostile id (${label}) is stored as given or refused`,
      async (p) => {
        const row = { id, name: 'Hostile', status: 'draft' as const, priority: 0, tags: [] };
        try {
          await p.create(row);
        } catch (err) {
          if (!isRefusal(err)) fail(`create(${show(id)}) crashed instead of refusing: ${String(err)}`);
          equal(sortedIds((await p.getList({})).data), seedIds, 'ids after the refused create');
          return;
        }
        hasFields(await p.getOne(id), { id, name: 'Hostile' }, `getOne(${show(id)})`);
        const listed = await p.getList({});
        equal(listed.total, 6, 'total after create');
        if (!ids(listed.data).includes(id)) {
          fail(`getList: the stored id ${show(id)} is not listed (listed: ${show(ids(listed.data))}); it escaped or was renamed`);
        }
        await p.delete(id);
        equal(sortedIds((await p.getList({})).data), seedIds, 'ids after delete');
      },
      can('canCreate', 'create'),
    );

    add(`hostile id (${label}): reads and updates of a missing item reject`, async (p, caps) => {
      await rejects(() => p.getOne(id), `getOne(${show(id)})`);
      if (caps.canUpdate) await rejects(() => p.update(id, { name: 'x' }), `update(${show(id)})`);
      equal(sortedIds((await p.getList({})).data), seedIds, 'ids after the refused calls');
    });

    add(
      `hostile id (${label}) upserts as given or is refused`,
      async (p) => {
        try {
          await p.upsert!({ id, name: 'Up', status: 'draft', priority: 0, tags: [] });
        } catch (err) {
          if (!isRefusal(err)) fail(`upsert(${show(id)}) crashed instead of refusing: ${String(err)}`);
          equal(sortedIds((await p.getList({})).data), seedIds, 'ids after the refused upsert');
          return;
        }
        hasFields(await p.getOne(id), { id, name: 'Up' }, `getOne(${show(id)}) after upsert`);
        if (!ids((await p.getList({})).data).includes(id)) fail(`getList: the upserted id ${show(id)} is not listed`);
      },
      can('canUpsert', 'upsert'),
    );
  }

  // ---- conditional writes (zodal#118), when the provider declares `versioned` ----

  const versioned: Gate = (caps) =>
    !caps.versioned
      ? 'provider does not declare versioned (no conditional writes)'
      : !caps.canUpdate || !caps.canDelete
        ? 'provider declares versioned but refuses updates or deletes'
        : undefined;
  const conflicts = async (call: () => Promise<unknown>, what: string) => {
    try {
      await call();
    } catch (err) {
      if ((err as { name?: unknown } | null)?.name !== 'WriteConflict') fail(`${what}: expected a WriteConflict, got ${String(err)}`);
      return;
    }
    fail(`${what}: expected a WriteConflict, but the write went through`);
  };

  add('versioned: getVersioned of a missing id rejects with NotFound', async (p) => {
    await rejectsNotFound(() => p.getVersioned!('nope'), 'getVersioned("nope")');
  }, versioned);

  add('versioned: getVersioned after delete rejects with NotFound', async (p) => {
    await p.delete('4');
    await rejectsNotFound(() => p.getVersioned!('4'), 'getVersioned("4") after delete');
  }, versioned);

  add('versioned: a write at the read version succeeds and changes the version', async (p) => {
    const { item, version } = await p.getVersioned!('1');
    hasFields(item, { id: '1', name: 'Alpha Project' }, 'getVersioned("1").item');
    const next = await p.updateIfVersion!('1', { priority: 7 }, version);
    hasFields(next.item, { id: '1', priority: 7 }, 'updateIfVersion result');
    if (next.version === version) fail('updateIfVersion: the version did not change');
    equal((await p.getVersioned!('1')).version, next.version, 'version read back');
  }, versioned);

  add('versioned: a stale version conflicts and writes nothing', async (p) => {
    const { version } = await p.getVersioned!('1');
    await p.update('1', { name: 'changed elsewhere' });
    await conflicts(() => p.updateIfVersion!('1', { priority: 0 }, version), 'updateIfVersion with a stale version');
    hasFields(await p.getOne('1'), { name: 'changed elsewhere', priority: 3 }, 'getOne("1") after the conflict');
    await conflicts(() => p.deleteIfVersion!('1', version), 'deleteIfVersion with a stale version');
    hasFields(await p.getOne('1'), { id: '1' }, 'getOne("1") after the refused delete');
  }, versioned);

  add('versioned: delete at the read version, then a write to the deleted item conflicts', async (p) => {
    const { version } = await p.getVersioned!('2');
    await p.deleteIfVersion!('2', version);
    await rejectsNotFound(() => p.getOne('2'), 'getOne("2") after deleteIfVersion');
    await conflicts(() => p.updateIfVersion!('2', { name: 'x' }, version), 'updateIfVersion on a deleted item');
  }, versioned);

  // ---- honesty -------------------------------------------------------------

  add('capabilities are well-formed', async (_p, caps) => {
    for (const flag of ['canCreate', 'canUpdate', 'canDelete', 'canBulkUpdate', 'canBulkDelete', 'canUpsert', 'serverSearch', 'serverPagination'] as const) {
      if (typeof caps[flag] !== 'boolean') fail(`capabilities.${flag}: expected a boolean, got ${show(caps[flag])}`);
    }
    for (const flag of ['serverSort', 'serverFilter'] as const) {
      const v = caps[flag];
      if (typeof v !== 'boolean' && !(Array.isArray(v) && v.every((x) => typeof x === 'string'))) {
        fail(`capabilities.${flag}: expected a boolean or string[], got ${show(v)}`);
      }
    }
  });

  add('a write the capabilities refuse is refused', async (p, caps) => {
    const refused: [keyof ProviderCapabilities, () => Promise<unknown>][] = [
      ['canCreate', () => p.create({ id: '9', name: 'x', status: 'draft', priority: 0, tags: [] })],
      ['canUpdate', () => p.update('1', { name: 'x' })],
      ['canDelete', () => p.delete('1')],
      ['canBulkUpdate', () => p.updateMany(['1'], { name: 'x' })],
      ['canBulkDelete', () => p.deleteMany(['1'])],
    ];
    for (const [flag, call] of refused) {
      if (!caps[flag]) await rejects(call, `${String(flag)} is false, so the call`);
    }
  });

  const probe = await options.make(seedCopy());
  let caps: ProviderCapabilities;
  try {
    caps = capsOf(probe);
  } finally {
    await options.dispose?.(probe);
  }
  warnUnknownSkips(options.skip, cases);
  return cases.map(({ name, body, gate }) => {
    const skip = options.skip?.[name] ?? gate?.(caps);
    const out: ContractCase = {
      name,
      run: async () => {
        const provider = await options.make(seedCopy());
        let failure: unknown;
        try {
          await body(provider, capsOf(provider));
        } catch (err) {
          failure = err;
        }
        try {
          await options.dispose?.(provider);
        } catch (err) {
          if (failure === undefined) failure = err; // a case's own violation wins
        }
        if (failure !== undefined) throw failure;
      },
    };
    if (skip) out.skip = skip;
    return out;
  });
}

// ============================================================================
// The content contract (setContent / getContent / getUrl / headContent)
// ============================================================================

export interface ContentContractOptions {
  /**
   * Build a provider with content methods, holding the {@link CONTRACT_SEED} rows
   * (or none, for a content-only store). Called once per case.
   */
  make: (seed: ContractRow[]) => DataProvider<ContractRow> | Promise<DataProvider<ContractRow>>;
  /** The content field written in every case. Default: `'body'`. */
  field?: string;
  /** Cases to skip, by name, with the reason. */
  skip?: Record<string, string>;
  /** Release what `make` created; called after each case. */
  dispose?: (provider: DataProvider<ContractRow>) => void | Promise<void>;
  /** Read a value `getContent` returned as bytes. Default: Blob, ArrayBuffer, typed arrays and strings. */
  toBytes?: (content: unknown) => Promise<Uint8Array>;
}

async function defaultToBytes(content: unknown): Promise<Uint8Array> {
  if (content instanceof Uint8Array) return content;
  if (typeof Blob !== 'undefined' && content instanceof Blob) return new Uint8Array(await content.arrayBuffer());
  if (content instanceof ArrayBuffer) return new Uint8Array(content);
  if (ArrayBuffer.isView(content)) return new Uint8Array(content.buffer, content.byteOffset, content.byteLength);
  if (typeof content === 'string') return new TextEncoder().encode(content);
  fail(`getContent returned ${show(content)}, which the contract cannot read as bytes (pass toBytes)`);
}

/**
 * The content contract as a list of independent cases: content written with
 * `setContent` reads back byte for byte, `headContent` reports it (and `null`
 * before any write), `init.mimeType` reaches the reference, `init.ifAbsent` keeps
 * the first write, and `getUrl` resolves a string or `null`. A `ContentRef` in a
 * write never replaces content: an item read and written back keeps it, and a
 * reference to other content is not stored. Cases for a method the provider lacks,
 * or a write its capabilities refuse, are skipped with the reason.
 */
export async function contentContract(options: ContentContractOptions): Promise<ContractCase[]> {
  const field = options.field ?? 'body';
  const toBytes = options.toBytes ?? defaultToBytes;
  const seedCopy = () => CONTRACT_SEED.map((r) => ({ ...r, tags: [...r.tags] }));
  const enc = (s: string) => new TextEncoder().encode(s);
  type Body = (p: DataProvider<ContractRow>) => Promise<void>;
  type Can = 'canCreate' | 'canUpdate' | 'canBulkUpdate';
  const cases: { name: string; body: Body; needs: (keyof DataProvider<ContractRow>)[]; can?: Can }[] = [];
  const add = (name: string, needs: (keyof DataProvider<ContractRow>)[], body: Body, can?: Can) => cases.push({ name, body, needs, can });
  const bytesEqual = async (actual: unknown, expected: Uint8Array, what: string) =>
    equal([...(await toBytes(actual))], [...expected], what);

  add('setContent then getContent returns the same bytes', ['setContent', 'getContent'], async (p) => {
    const ref = await p.setContent!('1', field, enc('hello'), { mimeType: 'text/plain' });
    hasFields(ref, { _tag: 'ContentRef', field, itemId: '1' }, 'setContent result');
    await bytesEqual(await p.getContent!('1', field), enc('hello'), 'getContent bytes');
  });

  add('setContent replaces earlier content', ['setContent', 'getContent'], async (p) => {
    await p.setContent!('1', field, enc('one'));
    await p.setContent!('1', field, enc('two'));
    await bytesEqual(await p.getContent!('1', field), enc('two'), 'getContent bytes after replace');
  });

  add('headContent is null before any write', ['headContent'], async (p) => {
    equal(await p.headContent!('2', field), null, 'headContent before a write');
  });

  add('headContent reports written content and its MIME type', ['setContent', 'headContent'], async (p) => {
    await p.setContent!('1', field, enc('<svg/>'), { mimeType: 'image/svg+xml' });
    const head = await p.headContent!('1', field);
    if (!head) fail('headContent after a write: expected a ContentRef, got null');
    hasFields(head, { _tag: 'ContentRef', field, itemId: '1' }, 'headContent');
    if (head.mimeType !== undefined && !head.mimeType.startsWith('image/svg+xml')) {
      fail(`headContent.mimeType: expected image/svg+xml, got ${show(head.mimeType)}`);
    }
  });

  add('ifAbsent keeps the first write, or is refused', ['setContent', 'getContent'], async (p) => {
    await p.setContent!('1', field, enc('first'));
    let second: unknown;
    try {
      second = await p.setContent!('1', field, enc('second'), { ifAbsent: true });
    } catch {
      // Refusing ifAbsent is allowed; ignoring it is not.
      await bytesEqual(await p.getContent!('1', field), enc('first'), 'getContent after a refused ifAbsent write');
      return;
    }
    hasFields(second, { _tag: 'ContentRef', field, itemId: '1' }, 'second ifAbsent write result');
    await bytesEqual(await p.getContent!('1', field), enc('first'), 'getContent after two ifAbsent writes');
  });

  add('getUrl resolves a string or null', ['getUrl'], async (p) => {
    if (p.setContent) await p.setContent('1', field, enc('x'));
    const url = await p.getUrl!('1', field);
    if (url !== null && typeof url !== 'string') fail(`getUrl: expected a string or null, got ${show(url)}`);
  });

  // ---- A reference in a write ------------------------------------------------
  // No reference is ever stored as content, over the content it stands for. `update` takes the item's own
  // (a form writes it back) and leaves the content; `setContent` rejects one to other content. A write
  // that is refused changes nothing. A store of content alone holds no records: what is said of them is
  // not asked of it.

  /** The other fields of the write were stored. Not asked of a store that gives no names. */
  const renamed = async (p: DataProvider<ContractRow>, before: ContractRow, what: string) => {
    if (before.name !== undefined) equal((await p.getOne('1')).name, 'Renamed', `name after ${what}`);
  };
  const withRef = (ref: unknown) => ({ name: 'Renamed', [field]: ref }) as Partial<ContractRow>;
  /** The record, or `undefined` when the provider holds none with this id. */
  const recordOf = async (p: DataProvider<ContractRow>, id: string) => {
    try {
      return await p.getOne(id);
    } catch (error) {
      if (isNotFound(error)) return undefined;
      throw error;
    }
  };
  /** Make a write that the provider may refuse: did it? */
  const isRefused = async (write: () => Promise<unknown>): Promise<boolean> => {
    try {
      await write();
      return false;
    } catch {
      return true;
    }
  };
  /** Make a write to records `ids` that the provider may refuse. If it does, their names are as they were. */
  const attempt = async (p: DataProvider<ContractRow>, ids: string[], write: () => Promise<unknown>, what: string) => {
    const names = async () => Promise.all(ids.map(async (id) => (await recordOf(p, id))?.name));
    const before = await names();
    if (await isRefused(write)) equal(await names(), before, `names after a refused ${what} (refuse before anything is written)`);
  };

  add('an item read, changed and written back keeps its content', ['setContent', 'getContent'], async (p) => {
    await p.setContent!('1', field, enc('kept'));
    const item = await recordOf(p, '1');
    if (item) {
      await p.update('1', { ...item, name: 'Renamed' });
      await renamed(p, item, 'the round trip');
    }
    await bytesEqual(await p.getContent!('1', field), enc('kept'), 'getContent after the round trip');
  }, 'canUpdate');

  add('a reference to its own content, written back, leaves the content', ['setContent', 'getContent'], async (p) => {
    const own = await p.setContent!('1', field, enc('kept'));
    const item = await recordOf(p, '1');
    if (item) {
      await p.update('1', withRef(own));
      await renamed(p, item, 'update with its own reference');
    }
    await bytesEqual(await p.getContent!('1', field), enc('kept'), 'getContent after update with its own reference');
  }, 'canUpdate');

  add('setContent with a reference leaves its own content and refuses other content', ['setContent', 'getContent'], async (p) => {
    const own = await p.setContent!('1', field, enc('one'));
    const other = await p.setContent!('2', field, enc('two'));
    await isRefused(() => p.setContent!('1', field, own)); // either way
    await bytesEqual(await p.getContent!('1', field), enc('one'), 'getContent after setContent with its own reference');
    await rejects(() => p.setContent!('1', field, other), 'setContent with a reference to the content of another item');
    await bytesEqual(await p.getContent!('1', field), enc('one'), 'getContent after setContent with a reference to other content');
  });

  add('update with a reference to other content keeps the content', ['setContent', 'getContent'], async (p) => {
    await p.setContent!('1', field, enc('one'));
    const other = await p.setContent!('2', field, enc('two'));
    await attempt(p, ['1'], () => p.update('1', withRef(other)), 'update');
    await bytesEqual(await p.getContent!('1', field), enc('one'), 'getContent of the item written to');
    await bytesEqual(await p.getContent!('2', field), enc('two'), 'getContent of the item referred to');
  }, 'canUpdate');

  add('updateMany with the reference of one item keeps the content of each', ['setContent', 'getContent'], async (p) => {
    const own = await p.setContent!('1', field, enc('one'));
    await p.setContent!('2', field, enc('two'));
    await attempt(p, ['1', '2'], () => p.updateMany(['1', '2'], withRef(own)), 'updateMany');
    await bytesEqual(await p.getContent!('1', field), enc('one'), 'getContent of the item whose reference it is');
    await bytesEqual(await p.getContent!('2', field), enc('two'), 'getContent of the other item');
  }, 'canBulkUpdate');

  add('create does not store a reference as content', ['setContent', 'getContent'], async (p) => {
    const other = await p.setContent!('1', field, enc('one'));
    let id = 'new';
    const refused = await isRefused(async () => {
      const made = await p.create({ id, name: 'New', status: 'draft', priority: 0, tags: [], [field]: other } as Partial<ContractRow>);
      id = String(made?.id ?? id); // a store may give ids itself
    });
    if (refused) {
      equal((await p.getList({ filter: { field: 'name', operator: 'eq', value: 'New' } }).catch(() => ({ total: 0 }))).total, 0, 'items made by a refused create');
    }
    let stored: unknown;
    try {
      stored = await p.getContent!(id, field);
    } catch {
      return; // no such content
    }
    if (stored === undefined || stored === null) return;
    if (isContentRef(stored) || new TextDecoder().decode(await toBytes(stored)).includes('ContentRef')) {
      fail('getContent of an item created with a reference: the reference was stored as its content');
    }
  }, 'canCreate');

  const probe = await options.make(seedCopy());
  const probeCaps = probe.getCapabilities?.() ?? DEFAULT_CAPABILITIES;
  const ifAbsent = probeCaps.contentIfAbsent;
  const has = new Set((Object.keys(probe) as (keyof DataProvider<ContractRow>)[]).filter((m) => typeof (probe as any)[m] === 'function'));
  // Methods may live on a prototype.
  for (const m of ['setContent', 'getContent', 'getUrl', 'headContent'] as const) if (typeof (probe as any)[m] === 'function') has.add(m);
  await options.dispose?.(probe);

  warnUnknownSkips(options.skip, cases);
  return cases.map(({ name, body, needs, can }) => {
    const missing = needs.filter((m) => !has.has(m));
    const skip =
      options.skip?.[name] ??
      (missing.length
        ? `provider has no ${missing.join(', ')}`
        : name.startsWith('ifAbsent') && !ifAbsent
          ? 'provider does not declare contentIfAbsent (it may predate ContentWriteInit)'
          : can && !probeCaps[can]
            ? `provider declares ${can}: false`
            : undefined);
    const out: ContractCase = {
      name,
      run: async () => {
        const provider = await options.make(seedCopy());
        let failure: unknown;
        try {
          await body(provider);
        } catch (err) {
          failure = err;
        }
        try {
          await options.dispose?.(provider);
        } catch (err) {
          if (failure === undefined) failure = err;
        }
        if (failure !== undefined) throw failure;
      },
    };
    if (skip) out.skip = skip;
    return out;
  });
}
