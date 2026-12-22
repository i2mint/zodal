import { describe, it, expect } from 'vitest';
import { selectMatching, resolveView, type FilterExpression } from '@zodal/core';
import { createAuthAwareProvider, createBifurcatedProvider, createInMemoryProvider, withTrash, TRASH_FIELD } from '../src/index.js';
import { providerContract } from '../src/testing.js';
import type { DataProvider, GetListParams } from '../src/data-provider.js';

type Song = { id: string; title: string; genre: string; deletedAt?: string | number | null };
const seed = (): Song[] => [
  { id: 's1', title: 'Alpha', genre: 'jazz' },
  { id: 's2', title: 'Beta', genre: 'rock' },
  { id: 's3', title: 'Gamma', genre: 'jazz' },
  { id: 's4', title: 'Delta', genre: 'jazz' },
];
const ids = (xs: { id: string }[]) => xs.map((x) => x.id).sort();
const jazz = { filter: { field: 'genre', operator: 'eq' as const, value: 'jazz' } };

function make(options: Parameters<typeof withTrash<Song>>[1] = {}) {
  const base = createInMemoryProvider<Song>(seed());
  let t = 0;
  const songs = withTrash(base, { stamp: () => new Date(Date.UTC(2026, 0, 1) + ++t * 1000).toISOString(), ...options });
  return { base, songs };
}

// The wrapper is a DataProvider: it passes the whole contract (delete means "gone from the live
// collection": getOne rejects, getList leaves it out).
const cases = await providerContract({ make: (rows) => withTrash(createInMemoryProvider(rows)) as DataProvider<any> });
describe('withTrash: DataProvider contract', () => {
  for (const c of cases) (c.skip ? it.skip : it)(c.name, c.run);
});

describe('withTrash', () => {
  it('delete marks instead of deleting; lists and getOne hide it; the Trash shows it', async () => {
    const { base, songs } = make();
    await songs.delete('s1');
    expect(ids((await songs.getList({})).data)).toEqual(['s2', 's3', 's4']);
    await expect(songs.getOne('s1')).rejects.toThrow(/Trash/);
    expect((await base.getOne('s1')).deletedAt).toBe('2026-01-01T00:00:01.000Z');
    expect(ids((await songs.trashed.getList({})).data)).toEqual(['s1']);
    expect((await songs.trashed.getOne('s1')).id).toBe('s1');
    await expect(songs.delete('s1')).rejects.toThrow(); // already gone from the live collection
  });

  it('keeps a caller filter, and the totals count only live items', async () => {
    const { songs } = make();
    await songs.deleteMany(['s1', 's3']);
    const r = await songs.getList({ filter: jazz.filter });
    expect(ids(r.data)).toEqual(['s4']);
    expect(r.total).toBe(1);
  });

  it('moves a selection to the Trash in one call, and Undo is one restore of what it returns', async () => {
    const { songs } = make();
    const moved = await songs.moveToTrash({ kind: 'query', query: jazz, exclude: ['s4'] });
    expect(moved.sort()).toEqual(['s1', 's3']);
    expect(ids((await songs.getList({})).data)).toEqual(['s2', 's4']);
    expect((await songs.restore(moved)).sort()).toEqual(['s1', 's3']);
    expect(ids((await songs.getList({})).data)).toEqual(['s1', 's2', 's3', 's4']);
    expect((await songs.trashed.getList({})).total).toBe(0);
  });

  it('does not re-stamp an item already in the Trash', async () => {
    const { base, songs } = make();
    await songs.moveToTrash(['s1']);
    const first = (await base.getOne('s1')).deletedAt;
    expect(await songs.moveToTrash(['s1', 's2'])).toEqual(['s2']);
    expect((await base.getOne('s1')).deletedAt).toBe(first);
  });

  it('restores and purges a selection resolved in the Trash', async () => {
    const { base, songs } = make();
    await songs.deleteMany(['s1', 's2', 's3']);
    expect(await songs.restore(selectMatching({ search: 'gam' }))).toEqual(['s3']);
    expect((await songs.purge(selectMatching(jazz))).sort()).toEqual(['s1']);
    await expect(base.getOne('s1')).rejects.toThrow();
    expect(ids((await songs.trashed.getList({})).data)).toEqual(['s2']);
  });

  it('empties the Trash for real, leaving live items', async () => {
    const { base, songs } = make();
    await songs.deleteMany(['s1', 's2']);
    expect(await songs.emptyTrash()).toBe(2);
    expect(ids((await base.getList({})).data)).toEqual(['s3', 's4']);
    expect(await songs.emptyTrash()).toBe(0);
  });

  it('the Trash view deletes permanently', async () => {
    const { base, songs } = make();
    await songs.delete('s2');
    await songs.trashed.delete('s2');
    await expect(base.getOne('s2')).rejects.toThrow();
  });

  it('purges what has been in the Trash past the retention, and nothing without one', async () => {
    let clock = Date.UTC(2026, 0, 1);
    const base = createInMemoryProvider<Song>(seed());
    const songs = withTrash(base, { retentionDays: 30, stamp: () => clock, now: () => clock });
    await songs.delete('s1');
    clock += 20 * 86_400_000;
    await songs.delete('s2');
    clock += 15 * 86_400_000; // s1: 35 days, s2: 15 days
    expect(await songs.purgeExpired()).toBe(1);
    await expect(base.getOne('s1')).rejects.toThrow();
    expect(ids((await songs.trashed.getList({})).data)).toEqual(['s2']);
    expect(await make().songs.purgeExpired()).toBe(0);
  });

  it('declares softDelete, and the Trash view matches the trashed items', async () => {
    const { base, songs } = make();
    expect(songs.getCapabilities!().softDelete).toBe(true);
    expect(songs.trashed.getCapabilities!().softDelete).toBe(false);
    expect(songs.trashField).toBe(TRASH_FIELD);
    await songs.delete('s3');
    const all = (await base.getList({})).data;
    expect(ids(resolveView(songs.trashView, all))).toEqual(['s3']);
    expect(songs.trashView).toMatchObject({ id: 'trash', scope: 'system', name: 'Trash' });
  });

  it('takes another mark field', async () => {
    const base = createInMemoryProvider<Song & { trashedAt?: number }>(seed());
    const songs = withTrash(base, { field: 'trashedAt', stamp: () => 1 });
    await songs.delete('s1');
    expect((await base.getOne('s1')).trashedAt).toBe(1);
    expect((await songs.getList({})).total).toBe(3);
  });

  it('a versioned delete moves to the Trash under the version check', async () => {
    const calls: unknown[] = [];
    const base = createInMemoryProvider<Song>(seed());
    const versioned = {
      ...base,
      async updateIfVersion(id: string, data: Partial<Song>, expected: string | number) {
        calls.push([id, data, expected]);
        return { item: await base.update(id, data), version: 2 };
      },
      async deleteIfVersion() { throw new Error('hard delete must not be reached'); },
    } as DataProvider<Song>;
    const songs = withTrash(versioned, { stamp: () => 7 });
    await songs.deleteIfVersion!('s1', 1);
    expect(calls).toEqual([['s1', { deletedAt: 7 }, 1]]);
    expect(withTrash({ ...base, updateIfVersion: undefined } as DataProvider<Song>).deleteIfVersion).toBeUndefined();
  });
});

describe('withTrash: reading many ids (#183)', () => {
  /** A store that counts its reads; `filters`: it says it answers filters itself. */
  function counting(capabilities: Record<string, unknown> = {}, over: Partial<DataProvider<Song>> = {}) {
    const base = createInMemoryProvider<Song>(Array.from({ length: 30 }, (_, i) => ({ id: `s${i}`, title: `T${i}`, genre: 'jazz' })));
    const reads = { one: 0, list: 0, atOnce: 0, most: 0 };
    const store: DataProvider<Song> = {
      ...base,
      getOne: async (id) => {
        reads.one++;
        reads.most = Math.max(reads.most, ++reads.atOnce);
        await new Promise((done) => setTimeout(done, 1));
        reads.atOnce--;
        return base.getOne(id);
      },
      getList: async (params) => (reads.list++, base.getList(params)),
      getCapabilities: () => ({ ...base.getCapabilities!(), ...capabilities }) as never,
      ...over,
    };
    return { base, store, reads };
  }
  const all = Array.from({ length: 30 }, (_, i) => `s${i}`);

  it('one query where the store filters; only an id it does not give is read by itself', async () => {
    for (const caps of [{ serverFilter: true }, { serverFilter: ['id', 'deletedAt'] }, { serverFilter: true, filterOperators: { '*': ['eq', 'in', 'isNull'] } }]) {
      const { base, store, reads } = counting(caps);
      expect(await withTrash(store).moveToTrash(all.slice(5))).toEqual(all.slice(5));
      expect(reads).toMatchObject({ one: 0, list: 1 });
      await base.update('s7', { deletedAt: 'before' });
      expect(await withTrash(store).moveToTrash(all.slice(0, 8))).toEqual(all.slice(0, 5));
      expect(reads).toMatchObject({ one: 3, list: 2 });
      expect((await base.getOne('s7')).deletedAt).toBe('before');
    }
  });

  it('a store that answers with trashed items too gives none a new mark, and none is edited', async () => {
    const drops: ((params: GetListParams) => GetListParams)[] = [
      (params) => ({ ...params, filter: (params.filter as { and?: FilterExpression[] })?.and?.find((f) => (f as { operator?: string }).operator === 'in') ?? params.filter }), // no `isNull`
      ({ filter: _, ...params }) => params, // no filter at all
    ];
    for (const drop of drops) {
      const { base, store } = counting({ serverFilter: true });
      await base.update('s1', { deletedAt: 'before' });
      const songs = withTrash({ ...store, getList: (params) => store.getList(drop(params)) }, { stamp: () => 'now' });
      await songs.updateMany(['s1', 's2'], { genre: 'new' });
      expect((await base.getOne('s1')).genre).not.toBe('new');
      expect((await base.getOne('s2')).genre).toBe('new');
      expect(await songs.moveToTrash(['s1', 's2'])).toEqual(['s2']);
      await songs.deleteMany(['s1', 's3']);
      expect((await base.getOne('s1')).deletedAt).toBe('before');
      expect((await base.getOne('s3')).deletedAt).toBe('now');
    }
  });

  it('a store that cannot say what it filters on is read by id', async () => {
    const { store, reads } = counting({ serverFilter: true });
    const songs = withTrash({ ...store, getCapabilities: () => { throw new Error('offline'); } });
    expect(await songs.moveToTrash(['s1', 's2'])).toEqual(['s1', 's2']);
    expect(reads).toMatchObject({ one: 2, list: 0 });
  });

  it('a list that still shows an old mark, or shows none, neither skips an item nor marks it twice', async () => {
    const { base, store } = counting({ serverFilter: true });
    const songs = withTrash(store, { stamp: () => 'now' });
    await base.update('s1', { deletedAt: 'before' });
    const old = structuredClone((await base.getList({})).data);
    const listing = (rows: Song[]) => withTrash({ ...store, getList: (params) => createInMemoryProvider<Song>(structuredClone(rows)).getList(params) }, { stamp: () => 'now' });
    await songs.restore(['s1']);
    await listing(old).deleteMany(['s1', 's2']); // the list lags behind the restore
    expect((await base.getOne('s1')).deletedAt).toBe('now');
    // The store filters on the mark, and leaves it out of the rows it lists.
    const summary = withTrash({ ...store, getList: async (params) => { const got = await base.getList(params); return { ...got, data: got.data.map(({ deletedAt: _, ...row }) => row as Song) }; } }, { stamp: () => 'later' });
    expect(await summary.moveToTrash(['s1', 's3'])).toEqual(['s3']);
    expect((await base.getOne('s1')).deletedAt).toBe('now');
  });

  it('else one by one, a few at once: no filter in the store, none on the id, or an id read by `idOf`', async () => {
    for (const [caps, options] of [
      [{}, {}],
      [{ serverFilter: ['genre'] }, {}],
      [{ serverFilter: ['id'] }, {}], // the mark would be filtered in JS
      [{ serverFilter: true, filterOperators: { id: ['eq'] } }, {}],
      [{ serverFilter: true }, { idOf: (s: Song) => s.id }],
      [{}, { concurrency: 3 }],
    ] as const) {
      const { store, reads } = counting(caps);
      expect(await withTrash(store, options).moveToTrash(all)).toEqual(all);
      expect(reads).toMatchObject({ one: 30, list: 0, most: 'concurrency' in options ? 3 : 8 });
    }
    expect(() => withTrash(counting().store, { concurrency: 0 })).toThrow(RangeError);
  });

  it('an id the query does not find is asked for by itself: a list that lags, or an answer from a cache', async () => {
    const { base, store, reads } = counting({ serverFilter: true }, { getList: async () => ({ data: [], total: 0 }) });
    expect(await withTrash(store).moveToTrash(['s1', 'nope'])).toEqual(['s1']);
    expect((await base.getOne('s1')).deletedAt).toBeTruthy();
    expect(reads.one).toBe(2);
    const elsewhere = counting({ serverFilter: true }, { getList: async () => { throw new Error('no column "id"'); } });
    expect(await withTrash(elsewhere.store).moveToTrash(['s1', 's2'])).toEqual(['s1', 's2']);
    const offline = { ...store, getOne: async () => { throw new Error('offline'); } } as DataProvider<Song>;
    await expect(withTrash(offline).deleteMany(['s1', 's2'])).rejects.toThrow('offline');
  });
});

describe('withTrash beside other wrappers', () => {
  it('ids named by a selection are checked as a list of ids is: a trashed one keeps its mark', async () => {
    const targets = [
      ['s1', 's2', 'nope'],
      { kind: 'ids' as const, ids: ['s1', 's2', 'nope'] },
      { kind: 'query' as const, query: { filter: { field: 'title', operator: 'eq' as const, value: 'Beta' } }, include: ['s1', 'nope'] },
    ];
    for (const target of targets) {
      const { base, songs } = make();
      await songs.delete('s1');
      const { deletedAt } = await base.getOne('s1');
      expect(await songs.moveToTrash(target)).toEqual(['s2']);
      expect((await base.getOne('s1')).deletedAt).toBe(deletedAt);
    }
  });

  it('goes outside a bifurcated provider, which refuses it inside and says so', async () => {
    type Doc = { id: string; title: string; body?: unknown; deletedAt?: string | null };
    const parts = () => ({ contentProvider: createInMemoryProvider<any>([]), contentFields: ['body'] });
    expect(() => createBifurcatedProvider<Doc>({ metadataProvider: withTrash(createInMemoryProvider<any>([])), ...parts() })).toThrow(/withTrash\(createBifurcatedProvider/);
    const docs = withTrash(createBifurcatedProvider<Doc>({ metadataProvider: createInMemoryProvider<any>([]), ...parts() }));
    await docs.create({ id: '1', title: 'A', body: 'text' });
    await docs.delete('1');
    await docs.restore(['1']);
    expect(await docs.getContent!('1', 'body')).toBe('text');
  });

  it('a newer edit from the device reaches a live item, also when the store cannot filter on the mark', async () => {
    const base = createInMemoryProvider<Song>(seed().slice(0, 1));
    const ignoresFilters = { ...base, getList: (params: Parameters<typeof base.getList>[0]) => base.getList({ ...params, filter: undefined }) };
    const songs = createAuthAwareProvider<Song>({
      local: createInMemoryProvider<Song>([{ ...seed()[0]!, title: 'Edited', updatedAt: '2030-01-01' } as Song]),
      remote: () => ({ key: 'alice', provider: withTrash<Song>(ignoresFilters) }),
    });
    await songs.refresh();
    expect((await base.getOne('s1')).title).toBe('Edited');
  });

  it('a trashed item stays in the Trash when the account lists its rows without the mark', async () => {
    const base = createInMemoryProvider<Song>(seed().slice(0, 1));
    const account = withTrash<Song>({
      ...base,
      getList: async (params) => {
        const { data, total } = await base.getList(params);
        return { data: data.map(({ deletedAt: _, ...row }) => row as Song), total };
      },
    });
    await account.delete('s1');
    const songs = createAuthAwareProvider<Song>({
      local: createInMemoryProvider<Song>([{ ...seed()[0]!, title: 'Edited', updatedAt: '2030-01-01' } as Song]),
      remote: () => ({ key: 'alice', provider: account }),
    });
    await songs.refresh();
    expect((await base.getOne('s1')).deletedAt).toBeTruthy();
    expect((await base.getOne('s1')).title).not.toBe('Edited');
  });

  it("a device's records merge into an account without touching what is in its Trash", async () => {
    for (const canUpsert of [true, false]) {
      const base = createInMemoryProvider<Song>(seed().slice(0, 1));
      const account = withTrash(canUpsert ? base : { ...base, upsert: undefined });
      await account.delete('s1');
      const errors: unknown[] = [];
      const songs = createAuthAwareProvider<Song>({
        local: createInMemoryProvider<Song>(seed().slice(0, 2)),
        remote: () => ({ key: 'alice', provider: account }),
        onMergeError: (e) => errors.push(e),
      });
      await songs.refresh();
      expect(errors).toEqual([]);
      expect(ids((await account.getList({})).data)).toEqual(['s2']);
      expect(ids((await account.trashed.getList({})).data)).toEqual(['s1']);
    }
  });
});
