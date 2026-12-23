import { describe, it, expect } from 'vitest';
import { selectMatching, resolveView, type FilterExpression } from '@zodal/core';
import { createAuthAwareProvider, createBifurcatedProvider, createInMemoryProvider, createTieredProvider, mergeByUpdatedAt, withTrash, wrapProvider, TRASH_FIELD } from '../src/index.js';
import { NotFound } from '../src/not-found.js';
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

describe('withTrash: what is deleted for good (#243)', () => {
  /** A store that skips the operator the Trash is asked with, as an adapter that does not know it may. */
  const skipping = () => {
    const base = createInMemoryProvider<Song>(seed());
    const songs = withTrash<Song>({
      ...base,
      getList: (params) => {
        const { filter } = params as { filter?: any };
        const isTrashQuery = JSON.stringify(filter ?? '').includes('isNotNull');
        return base.getList({ ...params, filter: isTrashQuery ? filter.and?.[0] : filter });
      },
    });
    return { base, songs };
  };

  it('emptyTrash and a purge of all that matches leave live items, also when the store lists them in the Trash', async () => {
    const emptied = skipping();
    await emptied.songs.deleteMany(['s1', 's2']);
    expect(await emptied.songs.emptyTrash()).toBe(2);
    expect(ids((await emptied.base.getList({})).data)).toEqual(['s3', 's4']);

    const purged = skipping();
    await purged.songs.deleteMany(['s1', 's2']);
    expect(await purged.songs.purge(selectMatching(jazz))).toEqual(['s1']);
    expect(ids((await purged.base.getList({})).data)).toEqual(['s2', 's3', 's4']);
  });

  it('an item restored elsewhere is not purged from a list that still shows its mark (#251)', async () => {
    const OLD = '2020-01-01T00:00:00.000Z';
    /** Lists as they were when `s1`, `s2` and `s3` were in the Trash; `s1` was restored since, `s3` restored and trashed again. */
    const lagging = async () => {
      const base = createInMemoryProvider<Song>(seed());
      const before = createInMemoryProvider<Song>(seed());
      await before.updateMany(['s1', 's2', 's3'], { deletedAt: OLD } as Partial<Song>);
      await base.updateMany(['s2'], { deletedAt: OLD } as Partial<Song>);
      await base.updateMany(['s3'], { deletedAt: new Date().toISOString() } as Partial<Song>);
      const read: string[] = [];
      const songs = withTrash<Song>({ ...base, getList: before.getList, getOne: (id) => (read.push(id), base.getOne(id)) }, { retentionDays: 30 });
      return { base, songs, read, left: async () => ids((await base.getList({})).data) };
    };
    const emptied = await lagging();
    expect(await emptied.songs.emptyTrash()).toBe(2);
    expect(await emptied.left()).toEqual(['s1', 's4']);
    expect(emptied.read.sort()).toEqual(['s1', 's2', 's3']); // the live one the list shows as live is not read

    const purged = await lagging();
    expect(await purged.songs.purge({ kind: 'query', query: {} })).toEqual(['s2', 's3']);
    expect(await purged.left()).toEqual(['s1', 's4']);

    const expired = await lagging();
    expect(await expired.songs.purgeExpired()).toBe(1);
    expect(await expired.left()).toEqual(['s1', 's3', 's4']);

    // One that cannot be read is not taken for trashed: nothing goes.
    const down = await lagging();
    const songs = withTrash<Song>({ ...down.songs.trashed, getOne: async (id) => { if (id === 's2') throw new Error('503'); return down.base.getOne(id); } }, { retentionDays: 30 });
    for (const call of [() => songs.emptyTrash(), () => songs.purgeExpired(), () => songs.purge({ kind: 'query', query: {} })]) await expect(call()).rejects.toThrow('503');
    expect(await down.left()).toEqual(['s1', 's2', 's3', 's4']);
  });

  it('a store whose getOne hides what is in the Trash can be emptied (#251)', async () => {
    for (const call of ['emptyTrash', 'purgeExpired', 'purge'] as const) {
      const base = createInMemoryProvider<Song>(seed());
      const songs = withTrash<Song>({ ...base, getOne: async (id) => { const row = await base.getOne(id); if (row.deletedAt) throw new NotFound(id); return row; } }, { retentionDays: 30 });
      await base.updateMany(['s1', 's2'], { deletedAt: '2020-01-01T00:00:00.000Z' } as Partial<Song>);
      await (call === 'purge' ? songs.purge({ kind: 'query', query: {} }) : songs[call]());
      expect(ids((await base.getList({})).data), call).toEqual(['s3', 's4']);
    }
  });

  it('a big Trash is read and purged part by part: a read that fails keeps only what is left (#251)', async () => {
    const all = Array.from({ length: 250 }, (_, i) => ({ id: `r${i}`, deletedAt: '2020-01-01T00:00:00.000Z' }));
    const base = createInMemoryProvider<any>(all);
    let isDown = true;
    const songs = withTrash<any>({ ...base, getOne: async (id) => { if (isDown && id === 'r150') throw new Error('503'); return base.getOne(id); } });
    await expect(songs.emptyTrash()).rejects.toThrow('503');
    expect((await base.getList({})).total).toBe(150);
    isDown = false;
    expect(await songs.emptyTrash()).toBe(150);
  });

  it('a store that lists its rows without the mark can be emptied', async () => {
    const base = createInMemoryProvider<Song>(seed());
    const songs = withTrash<Song>({
      ...base,
      getList: async (params) => {
        const { data, total } = await base.getList(params);
        return { data: data.map(({ deletedAt: _, ...row }) => row as Song), total };
      },
    });
    await songs.deleteMany(['s1', 's2']);
    expect(await songs.emptyTrash()).toBe(2);
    expect(ids((await base.getList({})).data)).toEqual(['s3', 's4']);
  });

  it('a purge takes named ids as they are, beside a query and without the ones it leaves out', async () => {
    const { base, songs } = make();
    await songs.deleteMany(['s1', 's3']);
    expect(ids((await songs.purge({ kind: 'query', query: jazz, include: ['s2'], exclude: ['s3'] })).map((id) => ({ id })))).toEqual(['s1', 's2']);
    expect(ids((await base.getList({})).data)).toEqual(['s3', 's4']);
  });

  it('restore of all that matches gives the ids it restored, not live ones', async () => {
    const { songs } = skipping();
    await songs.delete('s1');
    expect(await songs.restore(selectMatching(jazz))).toEqual(['s1']);
  });

  it('live items are not read one by one when the list shows the mark, nor taken for trashed from an old copy', async () => {
    const { base } = skipping();
    const read: string[] = [];
    const songs = withTrash<Song>({
      ...base,
      getList: () => base.getList({}),
      getOne: async (id) => (read.push(id), { ...(await base.getOne(id)), deletedAt: '2020-01-01' }),
    });
    await base.updateMany(['s2', 's3'], { deletedAt: null } as Partial<Song>);
    expect(await songs.emptyTrash()).toBe(0);
    expect(read).toEqual([]);
    expect((await base.getList({})).total).toBe(4);
  });

  it('rows whose mark is undefined are read by themselves', async () => {
    const base = createInMemoryProvider<Song>(seed());
    const songs = withTrash<Song>({ ...base, getList: async (params) => { const { data, total } = await base.getList(params); return { data: data.map((x) => ({ ...x, deletedAt: undefined })) as Song[], total }; } });
    await songs.deleteMany(['s1', 's2']);
    expect(await songs.emptyTrash()).toBe(2);
  });

  it('move to the Trash of all that matches leaves the mark, and the answer, of what is there already', async () => {
    const base = createInMemoryProvider<Song>(seed());
    const songs = withTrash<Song>({ ...base, getList: (params) => base.getList({ ...params, filter: (params as { filter?: any }).filter?.and?.[0] }) }, { stamp: () => 'now' });
    await base.update('s1', { deletedAt: 'before' } as Partial<Song>);
    expect(await songs.moveToTrash(selectMatching(jazz))).toEqual(['s3', 's4']);
    expect((await base.getOne('s1')).deletedAt).toBe('before');
  });

  it('purgeExpired reads a capped Trash whole', async () => {
    const base = createInMemoryProvider<any>(Array.from({ length: 30 }, (_, n) => ({ id: `i${n}`, deletedAt: '2020-01-01' })));
    const capped = { ...base, getList: async (params: GetListParams) => { const { data, total } = await base.getList(params); return { data: data.slice(0, 10), total }; } };
    expect(await withTrash<any>(capped, { retentionDays: 1 }).purgeExpired()).toBe(30);
  });

  it('a purge through the Trash of a tiered provider drops the copy', async () => {
    const cold = withTrash(createInMemoryProvider<Song>(seed()));
    const tier = createTieredProvider<Song>({ hot: createInMemoryProvider<Song>([]), cold });
    await tier.getOne('s1');
    await cold.delete('s1'); // elsewhere
    await tier.trashed!.delete('s1');
    await expect(tier.getOne('s1')).rejects.toThrow(/not found/i);
  });

  it('content may be stored before its item, where the provider takes that', async () => {
    const base = createInMemoryProvider<Song>(seed());
    const stored: string[] = [];
    const songs = withTrash<Song>({ ...base, setContent: async (id) => { stored.push(id); return undefined as never; } });
    await songs.setContent!('new', 'body', 'x');
    expect(stored).toEqual(['new']);
  });

  it('content is not written to an item in the Trash: Restore gives it back as it was', async () => {
    type Doc = { id: string; body?: unknown };
    const docs = withTrash(createBifurcatedProvider<Doc>({ metadataProvider: createInMemoryProvider<any>([]), contentProvider: createInMemoryProvider<any>([]), contentFields: ['body'] }));
    await docs.create({ id: '1', body: 'old' });
    await docs.delete('1');
    await expect(docs.setContent!('1', 'body', 'new')).rejects.toThrow(/Trash/);
    await docs.restore(['1']);
    expect(await docs.getContent!('1', 'body')).toBe('old');
    await docs.setContent!('1', 'body', 'new');
    expect(await docs.getContent!('1', 'body')).toBe('new');
    expect(withTrash(createInMemoryProvider<Doc>([])).setContent).toBeUndefined();
  });
});

describe('the Trash and the sign-in merge, through wrappers (#243)', () => {
  const newer = (more: Partial<Song> = {}) => [{ ...seed()[0]!, title: 'Edited', updatedAt: '2030-01-01', ...more } as Song, seed()[1]!];
  const same = { decode: (x: Song) => x, encode: (x: Song) => x };
  /** Sign in with these device records; what the merge failed with. */
  const signIn = async (provider: DataProvider<Song>, local: Song[]) => {
    const errors: unknown[] = [];
    await createAuthAwareProvider<Song>({ local: createInMemoryProvider<Song>(local), remote: () => ({ key: 'alice', provider }), onMergeError: (e) => errors.push(e) }).refresh();
    return errors;
  };
  const wrappers: [string, (account: DataProvider<Song>) => DataProvider<Song>][] = [
    ['wrapProvider', (account) => wrapProvider(account, same)],
    ['a codec that drops the mark', (account) => wrapProvider<Song, Song>(account, { ...same, decode: ({ deletedAt: _, ...x }) => x as Song })],
    ['createTieredProvider', (account) => createTieredProvider<Song>({ hot: createInMemoryProvider<Song>([]), cold: account })],
    ['both', (account) => createTieredProvider<Song>({ hot: createInMemoryProvider<Song>([]), cold: wrapProvider(account, same) })],
  ];

  it.each(wrappers)('%s: a trashed item stays in the Trash, and the others merge', async (_name, wrap) => {
    for (const canUpsert of [true, false]) {
      const base = createInMemoryProvider<Song>(seed().slice(0, 1));
      const account = withTrash<Song>(canUpsert ? base : { ...base, upsert: undefined });
      await account.delete('s1');
      expect(await signIn(wrap(account), newer())).toEqual([]);
      expect(await base.getOne('s1')).toMatchObject({ title: 'Alpha', deletedAt: expect.any(String) });
      expect(ids((await account.getList({})).data)).toEqual(['s2']);
    }
  });

  it('an account that says it has a Trash and does not show it: what may be in there is not overwritten, the others merge', async () => {
    const base = createInMemoryProvider<Song>(seed().slice(0, 1));
    const { trashed: _, ...hidden } = withTrash<Song>(base);
    await hidden.delete('s1');
    const errors = await signIn(hidden, newer());
    expect(errors).toMatchObject([{ message: expect.stringMatching(/1 record\(s\) of the device could not be merged.*\(s1\).*a Trash it does not show/), cause: { message: expect.stringContaining('already exists') } }]);
    expect(ids((await base.getList({})).data)).toEqual(['s1', 's2']); // the others are merged
    expect((await base.getOne('s1')).deletedAt).toBeTruthy();
    await hidden.restore(['s1']);
    expect(await signIn(hidden, newer().slice(0, 1))).toEqual([]); // every record is in its list
    expect((await base.getOne('s1')).title).toBe('Edited');
  });

  it('withTrash around the auth-aware provider: a newer copy without the mark does not take the item out of the Trash', async () => {
    const base = createInMemoryProvider<Song>(seed().slice(0, 1));
    await withTrash(base).delete('s1');
    const songs = (local: Song[]) => withTrash(createAuthAwareProvider<Song>({ local: createInMemoryProvider<Song>(local), remote: () => ({ key: 'alice', provider: base }) }));
    expect(ids((await songs(newer()).getList({})).data)).toEqual(['s2']);
    expect((await base.getOne('s1')).deletedAt).toBeTruthy();
    // One restored on the device, later, has the field: the newest says which it is.
    expect(ids((await songs(newer({ deletedAt: null })).getList({})).data)).toEqual(['s1', 's2']);
  });

  it('an item restored on the device once, and trashed in the account since its last edit, stays in the Trash', async () => {
    const account = (deletedAt: string) => createInMemoryProvider<any>([{ id: 's1', updatedAt: '2026-01-01', deletedAt }]);
    const device = { id: 's1', updatedAt: '2026-02-01', deletedAt: null };
    expect(await mergeByUpdatedAt<any>()([device], account('2026-03-01'))).toEqual({ written: [], kept: ['s1'] });
    expect(await mergeByUpdatedAt<any>()([device], account('yes'))).toEqual({ written: [], kept: ['s1'] });
    expect(await mergeByUpdatedAt<any>()([device], account('2026-01-15'))).toEqual({ written: ['s1'], kept: [] });
    const { deletedAt: _, ...edited } = device;
    expect(await mergeByUpdatedAt<any>({ trashField: false })([edited], account('2026-03-01'))).toEqual({ written: ['s1'], kept: [] });
  });

  it('a record the account did not list is read by itself before it is written', async () => {
    const all = Array.from({ length: 30 }, (_, n) => ({ id: `i${n}`, updatedAt: '2026-05-01', deletedAt: n === 25 ? '2026-05-02' : null }));
    const device = [{ id: 'i25', updatedAt: '2026-06-01' }, { id: 'i28', updatedAt: '2026-02-01' }, { id: 'new', updatedAt: '2026-02-01' }];
    const base = createInMemoryProvider<any>(all);
    // Ten rows, whatever is asked.
    const short: DataProvider<any> = { ...base, getList: async (params) => ({ ...(await base.getList({ ...params, pagination: { page: 1, pageSize: 10 } })) }) };
    expect(await mergeByUpdatedAt<any>()(device, withTrash(short))).toEqual({ written: ['new'], kept: ['i25', 'i28'] });
    // A read that fails is not "there is none".
    const down = withTrash<any>({ ...short, getOne: async () => { throw new Error('503'); } });
    await expect(mergeByUpdatedAt<any>()([{ ...device[2], id: 'other' }], down)).rejects.toThrow('503');
  });

  it('a store that skips operators and does not show the mark: what is in the Trash stays there, the others merge', async () => {
    const base = createInMemoryProvider<any>(seed());
    const account = withTrash<any>({ ...base, getList: async () => { const { data, total } = await base.getList({}); return { data: data.map(({ deletedAt: _, ...x }: any) => x), total }; } });
    await account.delete('s1');
    const device = ['s1', 's2'].map((id) => ({ id, title: 'Edited', updatedAt: '2030-01-01' }));
    expect(await mergeByUpdatedAt<any>()(device, account)).toEqual({ written: ['s2'], kept: ['s1'] });
  });

  it('moveToTrash of a query leaves alone what is in the Trash, on a store that skips operators and does not show the mark (#251)', async () => {
    const base = createInMemoryProvider<any>(seed());
    const songs = withTrash<any>({ ...base, getList: async () => { const { data, total } = await base.getList({}); return { data: data.map(({ deletedAt: _, ...x }: any) => x), total }; } });
    await songs.delete('s1');
    const { deletedAt } = await base.getOne('s1');
    const moved = await songs.moveToTrash(selectMatching({}));
    expect([...moved].sort()).toEqual(['s2', 's3', 's4']);
    expect((await base.getOne('s1')).deletedAt).toBe(deletedAt);
    await songs.restore(moved); // Undo
    expect((await base.getOne('s1')).deletedAt).toBe(deletedAt);
  });

  it('a field that says "not deleted" is no mark, and records without an id are not taken for one', async () => {
    const account = createInMemoryProvider<any>([{ id: 's1', updatedAt: '2026-01-01', deletedAt: false }]);
    expect((await mergeByUpdatedAt<any>()([{ id: 's1', updatedAt: '2026-02-01' }], account)).written).toEqual(['s1']);
    const merged: unknown[] = [];
    const local: DataProvider<any> = { ...createInMemoryProvider<any>([]), getList: async () => ({ data: [{ name: 'a' }, { name: 'b' }], total: 2 }) };
    await createAuthAwareProvider<any>({ local, remote: () => ({ key: 'alice', provider: account }), merge: async (records) => { merged.push(...records); return { written: [], kept: [] }; } }).refresh();
    expect(merged).toHaveLength(2);
  });

  it('an account that caps its lists is read whole: nothing leaves its Trash, and nothing newer is overwritten', async () => {
    const many = Array.from({ length: 30 }, (_, n) => ({ id: `i${n}`, updatedAt: '2026-05-01', deletedAt: n === 25 ? '2026-05-02' : null }));
    const base = createInMemoryProvider<any>(many);
    // The offset is taken from the size asked for, as PostgREST does.
    const capped: DataProvider<any> = {
      ...base,
      getList: async (params) => {
        const { data, total } = await base.getList({ ...params, pagination: undefined });
        const { page, pageSize } = params.pagination!;
        return { data: data.slice((page - 1) * pageSize, page * pageSize).slice(0, 10), total };
      },
    };
    const device = [{ id: 'i25', updatedAt: '2026-06-01' }, { id: 'i28', updatedAt: '2026-02-01' }];
    expect(await mergeByUpdatedAt<any>()(device, withTrash(capped))).toEqual({ written: [], kept: ['i25', 'i28'] });
  });

  it('the mark may have another name', async () => {
    const account = createInMemoryProvider<any>([{ id: 's1', gone: 'yes', updatedAt: 1 }]);
    const merge = mergeByUpdatedAt<any>({ trashField: 'gone' });
    expect(await merge([{ id: 's1', updatedAt: 2 }], account)).toEqual({ written: [], kept: ['s1'] });
  });
});
