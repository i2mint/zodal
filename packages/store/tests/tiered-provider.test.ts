import { describe, it, expect, vi } from 'vitest';
import { createInMemoryProvider } from '../src/in-memory.js';
import { NotFound } from '../src/not-found.js';
import { createTieredProvider, isUnreachable } from '../src/tiered-provider.js';
import type { ResidencyRecord } from '../src/tiered-provider.js';
import { providerContract } from '../src/testing.js';
import type { DataProvider } from '../src/data-provider.js';

type Song = { id: string; title: string; status?: string };

// The tier must satisfy the DataProvider contract like any provider.
const cases = await providerContract({
  make: (seed) =>
    createTieredProvider({ cold: createInMemoryProvider(seed), hot: createInMemoryProvider([]) }),
});
describe('tiered provider: DataProvider contract', () => {
  for (const c of cases) (c.skip ? it.skip : it)(c.name, c.run);
});

function setup(seed: Song[], opts: Partial<Parameters<typeof createTieredProvider<Song>>[0]> = {}) {
  const cold = createInMemoryProvider<Song>(seed);
  const hot = createInMemoryProvider<Song>([]);
  let t = 0;
  const tier = createTieredProvider<Song>({ cold, hot, now: () => ++t, ...opts });
  return { cold, hot, tier };
}

const httpError = (status: number) => Object.assign(new Error(`HTTP ${status}`), { status });

function failing<T>(p: DataProvider<T>, error: unknown = new TypeError('Failed to fetch')): DataProvider<T> {
  const fail = () => Promise.reject(error);
  return { ...p, getList: fail, getOne: fail, create: fail, update: fail };
}

const songs = (n: number): Song[] =>
  Array.from({ length: n }, (_, i) => ({ id: `s${i}`, title: `Song ${i}` }));

const ids = (xs: Song[]) => xs.map((s) => s.id);

describe('createTieredProvider', () => {
  it('caches what is read one by one, and serves it from the hot tier', async () => {
    const { cold, hot, tier } = setup(songs(3));
    expect(await tier.getOne('s1')).toEqual({ id: 's1', title: 'Song 1' });
    expect(await hot.getOne('s1')).toEqual({ id: 's1', title: 'Song 1' });
    await cold.update('s1', { title: 'changed remotely' });
    expect((await tier.getOne('s1')).title).toBe('Song 1'); // fresh by default
  });

  it('re-reads items that are not fresh yet', async () => {
    const { cold, tier } = setup([{ id: 'a', title: 'A', status: 'pending' }], {
      isFresh: (s) => s.status === 'complete',
    });
    await tier.getOne('a');
    await cold.update('a', { status: 'complete' });
    expect((await tier.getOne('a')).status).toBe('complete');
  });

  it('evicts the least recently used beyond maxItems', async () => {
    const { tier } = setup(songs(4), { maxItems: 2 });
    await tier.getOne('s0');
    await tier.getOne('s1');
    await tier.getOne('s0'); // s0 used again: s1 is now the oldest
    await tier.getOne('s2');
    expect(ids(await tier.cached())).toEqual(['s2', 's0']);
  });

  it('keeps concurrent reads in LRU order', async () => {
    const { tier } = setup(songs(4), { maxItems: 2 });
    await tier.getOne('s1');
    await Promise.all([tier.getOne('s3'), tier.getOne('s2')]);
    expect(ids(await tier.cached()).sort()).toEqual(['s2', 's3']);
  });

  it('ranks items with no residency record (a reload) older, the later stored the newer', async () => {
    const hot = createInMemoryProvider<Song>(songs(3)); // persisted from a past session
    const cold = createInMemoryProvider<Song>(songs(6));
    const tier = createTieredProvider<Song>({ cold, hot, maxItems: 3 });
    await tier.getOne('s5');
    expect(ids(await tier.cached())).toEqual(['s5', 's2', 's1']);
  });

  it('applies a lowered budget before the first read', async () => {
    const hot = createInMemoryProvider<Song>(songs(3));
    const tier = createTieredProvider<Song>({ cold: createInMemoryProvider(songs(3)), hot, maxItems: 0 });
    expect(await tier.cached()).toEqual([]);
  });

  it('does not cache list results by default; the admit policy can', async () => {
    const { tier } = setup(songs(5));
    await tier.getList({});
    expect(await tier.cached()).toEqual([]);
    const listing = setup(songs(5), { admit: () => true, maxItems: 3 }).tier;
    await listing.getList({});
    expect((await listing.cached()).length).toBe(3);
  });

  it('answers from the hot tier when the cold tier is unreachable, and says so', async () => {
    const cold = createInMemoryProvider<Song>(songs(3));
    const hot = createInMemoryProvider<Song>([]);
    await createTieredProvider({ cold, hot }).getOne('s2');
    const onFallback = vi.fn();
    const off = createTieredProvider({ cold: failing(cold), hot, onFallback, isFresh: () => false });
    expect(ids((await off.getList({})).data)).toEqual(['s2']);
    expect((await off.getOne('s2')).title).toBe('Song 2');
    await expect(off.getOne('s0')).rejects.toThrow('Failed to fetch');
    expect(onFallback.mock.calls.map(([info]) => info.op)).toEqual(['getList', 'getOne']);
  });

  it('does not hide a 4xx behind the cache; a missing item drops the copy', async () => {
    const cold = createInMemoryProvider<Song>(songs(2));
    const hot = createInMemoryProvider<Song>([]);
    await createTieredProvider({ cold, hot, isFresh: () => false }).getOne('s1');
    const unauthorized = createTieredProvider({ cold: failing(cold, httpError(401)), hot });
    await expect(unauthorized.getList({})).rejects.toThrow('401');
    const noRoute = createTieredProvider({ cold: failing(cold, httpError(404)), hot, isFresh: () => false });
    await expect(noRoute.getOne('s1')).rejects.toThrow('404');
    expect((await hot.getOne('s1')).title).toBe('Song 1'); // a bare 404 may be a wrong route: the copy stays
    const gone = createTieredProvider({ cold: failing(cold, new NotFound('s1')), hot, isFresh: () => false });
    await expect(gone.getOne('s1')).rejects.toThrow('not found: s1');
    await expect(hot.getOne('s1')).rejects.toThrow();
    expect(isUnreachable(httpError(503))).toBe(true);
    expect(isUnreachable(httpError(404))).toBe(false);
    expect(isUnreachable(Object.assign(new Error('no such folder'), { code: 'ENOENT' }))).toBe(true); // an unmounted share: serve the cache
  });

  it('a failing cache never fails an operation the cold tier completed', async () => {
    const cold = createInMemoryProvider<Song>([]);
    const full = createInMemoryProvider<Song>([]);
    const quota = () => Promise.reject(new Error('QuotaExceededError'));
    const hot = { ...full, create: quota, upsert: quota, upsertMany: quota } as DataProvider<Song>;
    const onCacheError = vi.fn();
    const tier = createTieredProvider({ cold, hot, onCacheError });
    const created = await tier.create({ id: 'n', title: 'New' });
    expect(await cold.getOne('n')).toEqual(created);
    expect(onCacheError).toHaveBeenCalled();
  });

  it('a cache that cannot be read is not an empty one: a write still replaces the copy it may hold', async () => {
    const { cold, hot } = setup(songs(1));
    const onCacheError = vi.fn();
    let broken = false;
    const flaky: DataProvider<Song> = { ...hot, getOne: (id) => (broken ? Promise.reject(new Error('IDB closed')) : hot.getOne(id)) };
    const tier = createTieredProvider<Song>({ cold, hot: flaky, onCacheError });
    await tier.getOne('s0');
    broken = true;
    await tier.update('s0', { title: 'New' });
    expect(onCacheError).toHaveBeenCalledTimes(1);
    expect((await tier.getOne('s0')).title).toBe('New'); // from the cold tier
    broken = false;
    expect((await tier.getOne('s0')).title).toBe('New');
  });

  it('while the cache cannot be read: an item gone from the remote store is dropped, and one never admitted stays out', async () => {
    const { cold, hot } = setup([...songs(1), { id: 'secret', title: 'S' }]);
    let broken = false;
    const flaky: DataProvider<Song> = { ...hot, getOne: (id) => (broken ? Promise.reject(new Error('IDB closed')) : hot.getOne(id)) };
    const tier = createTieredProvider<Song>({ cold, hot: flaky, onCacheError: () => {}, admit: (s) => s.id !== 'secret' });
    await tier.getOne('s0');
    broken = true;
    await tier.update('secret', { title: 'S2' });
    await cold.delete('s0');
    await expect(tier.getOne('s0')).rejects.toThrow(/not found/i);
    expect((await hot.getList({})).data).toEqual([]);
  });

  it('writes through: created items are cached only after the cold tier accepts them', async () => {
    const { cold, hot, tier } = setup([]);
    const created = await tier.create({ id: 'n', title: 'New' });
    expect(await hot.getOne('n')).toEqual(created);
    const refused = createTieredProvider({ cold: failing(cold), hot });
    await expect(refused.create({ id: 'x', title: 'X' })).rejects.toThrow();
    await expect(hot.getOne('x')).rejects.toThrow();
  });

  it('update refreshes a cached copy and does not cache others', async () => {
    const { hot, tier } = setup(songs(2));
    await tier.getOne('s0');
    await tier.update('s0', { title: 'new 0' });
    await tier.update('s1', { title: 'new 1' });
    expect((await hot.getOne('s0')).title).toBe('new 0');
    await expect(hot.getOne('s1')).rejects.toThrow();
  });

  it('delete removes the item from both tiers; evict only from the hot one', async () => {
    const { cold, hot, tier } = setup(songs(2));
    await tier.getOne('s0');
    await tier.getOne('s1');
    await tier.delete('s0');
    await expect(cold.getOne('s0')).rejects.toThrow();
    await expect(hot.getOne('s0')).rejects.toThrow();
    await tier.evict();
    expect(await tier.cached()).toEqual([]);
    expect(await cold.getOne('s1')).toBeTruthy();
  });

  it('a touch merges into the residency record and keeps its other fields', async () => {
    const residency = createInMemoryProvider<ResidencyRecord>([{ id: 's1', at: 0, pinned: true }]);
    const tier = createTieredProvider<Song>({
      cold: createInMemoryProvider(songs(2)),
      hot: createInMemoryProvider([]),
      residency,
      now: () => 7,
    });
    await tier.getOne('s1');
    expect(await residency.getOne('s1')).toEqual({ id: 's1', at: 7, pinned: true });
  });

  it('reports mismatched id fields instead of silently collapsing items', async () => {
    type Keyed = { songId: string; title: string };
    const onCacheError = vi.fn();
    const tier = createTieredProvider<Keyed>({
      cold: createInMemoryProvider<Keyed>([{ songId: 'a', title: 'A' }], { idField: 'songId' }),
      hot: createInMemoryProvider<Keyed>([]),
      idField: 'songId',
      onCacheError,
    });
    await tier.getOne('a');
    expect(String(onCacheError.mock.calls[0]?.[0])).toMatch(/same idField/);
  });

  it('applies remote events in order', async () => {
    let emit: (e: any) => void = () => {};
    const base = createInMemoryProvider<Song>(songs(1));
    const cold = { ...base, subscribe: (cb: any) => ((emit = cb), () => {}) } as DataProvider<Song>;
    const hot = createInMemoryProvider<Song>([]);
    const tier = createTieredProvider({ cold, hot });
    await tier.getOne('s0');
    const seen: string[] = [];
    tier.subscribe!((e) => seen.push(e.type));
    emit({ type: 'updated', id: 's0', item: { id: 's0', title: 'x' } });
    emit({ type: 'deleted', id: 's0' });
    await new Promise((r) => setTimeout(r, 10));
    expect(seen).toEqual(['updated', 'deleted']);
    await expect(hot.getOne('s0')).rejects.toThrow();
  });
});

describe('batched list admission (#122)', () => {
  const songs = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `s${i}`, title: `Song ${i}` }));
  const counting = <T extends Record<string, any>>(seed: T[]) => {
    const p = createInMemoryProvider<T>(seed);
    const calls = { upsertMany: 0, upsert: 0, create: 0, update: 0 };
    return {
      calls,
      provider: {
        ...p,
        upsertMany: (d: T[]) => (calls.upsertMany++, p.upsertMany!(d)),
        upsert: (d: T) => (calls.upsert++, p.upsert!(d)),
        create: (d: Partial<T>) => (calls.create++, p.create(d)),
        update: (id: string, d: Partial<T>) => (calls.update++, p.update(id, d)),
      } as DataProvider<T>,
    };
  };
  it('writes a listed page in one batch per provider, first item newest', async () => {
    const hot = counting<{ id: string; title: string }>([]);
    const residency = counting<any>([]);
    let t = 1000;
    const tier = createTieredProvider({
      cold: createInMemoryProvider(songs(50)),
      hot: hot.provider,
      residency: residency.provider,
      admit: () => true,
      maxItems: 10,
      now: () => ++t,
    });
    await tier.getList({});
    await tier.cached();
    expect(hot.calls).toMatchObject({ upsertMany: 1, upsert: 0, create: 0 });
    expect(residency.calls).toMatchObject({ upsertMany: 1, upsert: 0, create: 0 });
    // The top of the list counts as the most recent, so the first 10 stay.
    expect((await tier.cached()).map((s) => s.id)).toEqual(songs(10).map((s) => s.id));
  });
  it('listRecency: last-is-newest, or a rank function', async () => {
    const make = (listRecency: any) =>
      createTieredProvider({ cold: createInMemoryProvider(songs(5)), hot: createInMemoryProvider<any>([]), admit: () => true, maxItems: 2, listRecency });
    const last = make('last-is-newest');
    await last.getList({});
    expect((await last.cached()).map((s) => s.id)).toEqual(['s4', 's3']);
    const ranked = make((s: { id: string }) => (s.id === 's2' ? 99 : 0));
    await ranked.getList({});
    expect((await ranked.cached())[0]!.id).toBe('s2');
  });
});

describe('a write the cold tier refuses', () => {
  const refused = () => Object.assign(new Error('no such title'), { status: 422 });
  it('keeps the copy, its pin and the error, also when the item cannot be read again', async () => {
    for (const readable of [true, false]) {
      let failing = false;
      const songs = createInMemoryProvider<Song>([{ id: 's1', title: 'One' } as Song]);
      const cold: DataProvider<Song> = {
        ...songs,
        update: () => ((failing = !readable), Promise.reject(refused())),
        getOne: (id) => (failing ? Promise.reject(Object.assign(new Error('down'), { status: 503 })) : songs.getOne(id)),
      };
      const residency = createInMemoryProvider<ResidencyRecord>([{ id: 's1', at: 0, pinned: true }]);
      const tier = createTieredProvider<Song>({ hot: createInMemoryProvider<Song>([]), cold, residency });
      await tier.getOne('s1');
      await expect(tier.update('s1', { title: '' } as Partial<Song>)).rejects.toMatchObject({ status: 422 });
      expect((await tier.cached()).map((s) => s.title)).toEqual(['One']);
      expect(await residency.getOne('s1')).toMatchObject({ pinned: true });
    }
  });
});

describe('writes of one item that overlap', () => {
  it('leave the cache with what the store ended with, whichever answers last', async () => {
    const base = createInMemoryProvider<any>([{ id: '1', title: 'A' }, { id: '2', title: 'A' }]);
    const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    // The write is done at once; its answer takes `ms`.
    const cold = {
      ...base,
      update: async (id: string, { ms, ...data }: any) => { const item = await base.update(id, data); await wait(ms); return item; },
      updateMany: async (ids: string[], { ms, ...data }: any) => { const items = await base.updateMany(ids, data); await wait(ms); return items; },
    };
    const tier = createTieredProvider<any>({ hot: createInMemoryProvider<any>([]), cold });
    for (const id of ['1', '2']) await tier.getOne(id);
    await Promise.all([tier.update('1', { title: 'first', ms: 30 }), tier.update('1', { title: 'second', ms: 1 })]);
    expect((await tier.getOne('1')).title).toBe('second');
    await Promise.all([tier.updateMany(['1', '2'], { title: 'third', ms: 30 }), tier.update('2', { title: 'fourth', ms: 1 })]);
    expect([(await tier.getOne('1')).title, (await tier.getOne('2')).title]).toEqual(['third', 'fourth']);
  });

  /** A tier over a store that answers an update when it is told to. */
  const held = async (more: Record<string, any> = {}) => {
    const base = createInMemoryProvider<any>([{ id: '1', title: 'v0' }]);
    const answers: (() => void)[] = [];
    let emit: (event: any) => void = () => {};
    const cold = {
      ...base,
      update: async (id: string, data: any) => { const item = await base.update(id, data); await new Promise<void>((resolve) => answers.push(resolve)); return item; },
      subscribe: (callback: (event: any) => void) => { emit = callback; return () => {}; },
      ...more,
    } as any;
    const tier = createTieredProvider<any>({ hot: createInMemoryProvider<any>([]), cold });
    tier.subscribe!(() => {});
    await tier.getOne('1');
    const update = async (title: string) => { const n = answers.length; const done = tier.update('1', { title }); while (answers.length === n) await Promise.resolve(); return { answer: async () => { answers[n]!(); await done; } }; };
    return { base, cold, tier, update, emit: (event: any) => emit(event), title: async () => (await tier.getOne('1')).title };
  };

  it.each<[string, (h: Awaited<ReturnType<typeof held>>) => Promise<unknown>]>([
    ['an upsert', (h) => h.tier.upsert!({ id: '1', title: 'v2' })],
    ['a change event', async (h) => { h.emit({ type: 'updated', item: await h.base.update('1', { title: 'v2' }) }); }],
    ['a delete and a create', async (h) => { await h.tier.delete('1'); await h.tier.create({ id: '1', title: 'v2' }); }],
  ])('%s during an update counts as one', async (_what, change) => {
    const h = await held();
    const first = await h.update('v1');
    await change(h);
    await first.answer();
    expect(await h.title()).toBe('v2');
  });

  it('a write during the read that settles a doubt is not lost', async () => {
    const h = await held();
    const [first, second] = [await h.update('v1'), await h.update('v2')];
    await first.answer();
    await second.answer();
    const { getOne } = h.cold;
    let arrive = () => {};
    h.cold.getOne = async (id: string) => { const item = await getOne(id); await new Promise<void>((resolve) => { arrive = resolve; }); return item; };
    const reading = h.tier.getOne('1');
    await new Promise((resolve) => setTimeout(resolve, 5)); // it has read v2, and is on its way
    await (await h.update('v3')).answer();
    arrive();
    await reading;
    h.cold.getOne = getOne;
    expect(await h.title()).toBe('v3');
  });

  it('an event without its item, or an answer that is no list, is passed on', async () => {
    const h = await held({ updateMany: async () => ({ count: 1 }) });
    const heard: any[] = [];
    let emit: (event: any) => void = () => {};
    const tier = createTieredProvider<any>({ hot: createInMemoryProvider<any>([]), cold: { ...h.cold, subscribe: (callback: any) => { emit = callback; return () => {}; } }, onCacheError: () => {} });
    tier.subscribe!((event) => heard.push(event.type));
    for (const type of ['created', 'updated']) emit({ type });
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(heard).toEqual(['created', 'updated']);
    expect(await tier.updateMany(['1'], { title: 'x' })).toEqual({ count: 1 });
  });

  it('writes, reads and events in any order: at rest, a read gives what the store holds', async () => {
    let seed = 1;
    const random = () => ((seed = (seed * 48271) % 2147483647) / 2147483647);
    const lag = async () => { for (let n = Math.floor(random() * 12); n > 0; n--) await Promise.resolve(); };
    for (let run = 0; run < 300; run++) {
      const base = createInMemoryProvider<any>(['1', '2'].map((id) => ({ id, title: 'v0' })));
      let emit: (event: any) => void = () => {};
      const slow = (f: (...args: any[]) => Promise<any>) => async (...args: any[]) => { await lag(); const answer = await f(...args); await lag(); return answer; };
      const cold = { ...base, getOne: base.getOne, update: slow(base.update), updateMany: slow(base.updateMany), delete: slow(base.delete), upsert: slow(base.upsert!), subscribe: (callback: any) => { emit = callback; return () => {}; } } as any;
      const tier = createTieredProvider<any>({ hot: createInMemoryProvider<any>([]), cold });
      tier.subscribe!(() => {});
      for (const id of ['1', '2']) await tier.getOne(id);
      const steps = Array.from({ length: 6 }, async (_, n) => {
        const id = random() < 0.8 ? '1' : '2';
        const [title, what] = [`v${run}.${n}`, random()];
        for (let k = Math.floor(random() * 20); k > 0; k--) await Promise.resolve();
        if (what < 0.4) await tier.update(id, { title });
        else if (what < 0.55) await tier.updateMany(['1', '2'], { title });
        else if (what < 0.7) await tier.upsert!({ id, title });
        else if (what < 0.8) await tier.delete(id);
        else emit({ type: 'updated', id, item: await base.update(id, { title }) }); // someone else's
      });
      await Promise.allSettled(steps);
      await new Promise((resolve) => setTimeout(resolve, 0));
      for (const id of ['1', '2']) {
        const [is, should] = await Promise.all([tier, base].map((p) => p.getOne(id).then((item: any) => item.title, () => 'gone')));
        expect(is, `run ${run}, item ${id}`).toBe(should);
      }
    }
  });

  it('a read that fails leaves the doubt; one that never comes holds up no write', async () => {
    const h = await held();
    const [first, second] = [await h.update('v1'), await h.update('v2')];
    const { getOne } = h.cold;
    h.cold.getOne = () => new Promise(() => {});
    await second.answer();
    await first.answer();
    h.cold.getOne = async () => { throw new Error('offline'); };
    expect(await h.title()).toBe('v1'); // what there is, offline
    h.cold.getOne = getOne;
    expect(await h.title()).toBe('v2');
    h.cold.getOne = async () => { throw new Error('offline'); };
    expect(await h.title()).toBe('v2'); // and it is known now: no fallback
  });

  it('an update that answers nothing, or a row without its id, leaves no old copy', async () => {
    for (const reply of [undefined, null, { title: 'new' }]) {
      const base = createInMemoryProvider<any>([{ id: '1', title: 'old' }, { id: '2', title: 'old' }]);
      const errors: unknown[] = [];
      const cold = {
        ...base,
        update: async (id: string, data: any) => { await base.update(id, data); return reply as any; },
        updateMany: async (ids: string[], data: any) => { await base.updateMany(ids, data); return (reply && [reply]) as any; },
      };
      const tier = createTieredProvider<any>({ hot: createInMemoryProvider<any>([]), cold, onCacheError: (e) => errors.push(e) });
      for (const id of ['1', '2']) await tier.getOne(id);
      expect(await tier.update('1', { title: 'new' })).toBe(reply);
      await tier.updateMany(['2'], { title: 'new' });
      expect([(await tier.getOne('1')).title, (await tier.getOne('2')).title]).toEqual(['new', 'new']);
      expect(errors).toEqual([]);
    }
  });

  it('one write alone reads nothing again', async () => {
    const base = createInMemoryProvider<any>([{ id: '1', title: 'A' }]);
    let reads = 0;
    const tier = createTieredProvider<any>({ hot: createInMemoryProvider<any>([]), cold: { ...base, getOne: async (id: string) => { reads++; return base.getOne(id); } } });
    await tier.getOne('1');
    await tier.update('1', { title: 'B' });
    await tier.update('1', { title: 'C' });
    expect([(await tier.getOne('1')).title, reads]).toEqual(['C', 1]);
  });
});
