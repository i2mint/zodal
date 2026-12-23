import { afterEach, describe, it, expect, vi } from 'vitest';
import { createInMemoryProvider } from '../src/in-memory.js';
import { createAuthAwareProvider, isMergeIncomplete, mergeByUpdatedAt, MergeIncomplete } from '../src/auth-aware-provider.js';
import { createBifurcatedProvider } from '../src/bifurcated-provider.js';
import { createTieredProvider } from '../src/tiered-provider.js';
import { NotFound } from '../src/not-found.js';
import { withTrash } from '../src/trash.js';
import { providerContract } from '../src/testing.js';
import type { DataProvider } from '../src/data-provider.js';

interface Preset {
  id: string;
  name: string;
  updatedAt?: string;
  [k: string]: unknown;
}

const p = (id: string, name: string, updatedAt = '2026-01-01T00:00:00Z'): Preset => ({ id, name, updatedAt });

/** A device store and two accounts; `auth.user` picks the account, null is signed out. */
function setup(localSeed: Preset[], remoteSeed: Preset[], extra = {}) {
  const local = createInMemoryProvider<Preset>(localSeed);
  const accounts: Record<string, DataProvider<Preset>> = {
    alice: createInMemoryProvider<Preset>(remoteSeed),
    bob: createInMemoryProvider<Preset>([]),
  };
  const auth: { user: string | null } = { user: null };
  const provider = createAuthAwareProvider<Preset>({
    local,
    remote: () => (auth.user ? { key: auth.user, provider: accounts[auth.user] } : null),
    ...extra,
  });
  return { local, accounts, account: accounts.alice, auth, provider };
}

const ids = async (dp: DataProvider<Preset>) => (await dp.getList({})).data.map((x) => x.id).sort();

describe('createAuthAwareProvider', () => {
  it('reads and writes local while signed out', async () => {
    const { local, account, provider } = setup([p('a', 'A')], [p('r', 'R')]);
    await provider.create(p('b', 'B'));
    expect(await ids(provider)).toEqual(['a', 'b']);
    expect(await ids(local)).toEqual(['a', 'b']);
    expect(await ids(account)).toEqual(['r']);
    expect(provider.source()).toBe('local');
  });

  it('merges device records up on sign-in: union, the newer updatedAt wins', async () => {
    const { account, auth, provider } = setup(
      [p('a', 'local-new', '2026-03-01T00:00:00Z'), p('b', 'local-old', '2026-01-01T00:00:00Z'), p('c', 'only-local')],
      [p('a', 'remote-old', '2026-02-01T00:00:00Z'), p('b', 'remote-new', '2026-02-01T00:00:00Z'), p('r', 'R')],
    );
    auth.user = 'alice';
    expect(await provider.refresh()).toBe('remote');
    const byId = Object.fromEntries((await account.getList({})).data.map((x) => [x.id, x.name]));
    expect(byId).toEqual({ a: 'local-new', b: 'remote-new', c: 'only-local', r: 'R' });
    expect(await ids(provider)).toEqual(['a', 'b', 'c', 'r']);
  });

  it('appendOnly: union, never overwriting', async () => {
    const { account, auth, provider } = setup(
      [p('a', 'local', '2030-01-01T00:00:00Z'), p('c', 'new')],
      [p('a', 'remote', '2020-01-01T00:00:00Z')],
      { appendOnly: true },
    );
    auth.user = 'alice';
    await provider.refresh();
    expect((await account.getOne('a')).name).toBe('remote');
    expect((await account.getOne('c')).name).toBe('new');
  });

  it('signed in, writes go to the account and never to local; after sign-out local is the device again', async () => {
    const { local, account, auth, provider } = setup([p('a', 'A')], []);
    auth.user = 'alice';
    await provider.create(p('s', 'signed-in'));
    await provider.getOne('s');
    expect(await ids(account)).toEqual(['a', 's']);
    expect(await ids(local)).toEqual(['a']);
    auth.user = null;
    expect(await ids(provider)).toEqual(['a']);
  });

  it('records made between two sign-ins are merged on the second one', async () => {
    const { account, auth, provider } = setup([], []);
    auth.user = 'alice';
    await provider.refresh();
    auth.user = null;
    await provider.create(p('offline', 'made signed out'));
    auth.user = 'alice';
    await provider.refresh();
    expect(await ids(account)).toEqual(['offline']);
  });

  it("never merges one account's records into another", async () => {
    const { accounts, auth, provider } = setup([p('device', 'D')], [p('secretA', 'A only')]);
    auth.user = 'alice';
    await provider.getOne('secretA');
    auth.user = null;
    await provider.refresh();
    auth.user = 'bob';
    await provider.refresh();
    expect(await ids(accounts.bob)).toEqual(['device']);
  });

  it('a device record merged once is not brought back after the account deletes it', async () => {
    const { account, auth, provider } = setup([p('d', 'D')], []);
    auth.user = 'alice';
    await provider.refresh();
    await account.delete('d'); // deleted on another device
    auth.user = null;
    await provider.refresh();
    auth.user = 'alice';
    await provider.refresh();
    expect(await ids(account)).toEqual([]);
  });

  it('keys accounts, not provider objects: a new provider per call merges once', async () => {
    let merges = 0;
    const local = createInMemoryProvider<Preset>([p('a', 'A')]);
    const store = createInMemoryProvider<Preset>([]);
    const provider = createAuthAwareProvider<Preset>({
      local,
      remote: () => ({ key: 'alice', provider: { ...store } }),
      merge: async (records, remote) => {
        merges++;
        return mergeByUpdatedAt<Preset>()(records, remote);
      },
    });
    for (let i = 0; i < 5; i++) await provider.getList({});
    expect(merges).toBe(1);
  });

  it('merges against every page of a paginated account', async () => {
    const remote = createInMemoryProvider<Preset>([p('a', 'remote-newer', '2026-09-01T00:00:00Z'), p('z', 'Z')]);
    const capped: DataProvider<Preset> = {
      ...remote,
      getList: (params) =>
        remote.getList({ ...params, pagination: { page: params.pagination?.page ?? 1, pageSize: 1 } }),
    };
    const provider = createAuthAwareProvider<Preset>({
      local: createInMemoryProvider([p('a', 'local-older', '2020-01-01T00:00:00Z')]),
      remote: () => ({ key: 'k', provider: capped }),
    });
    await provider.refresh();
    expect((await remote.getOne('a')).name).toBe('remote-newer');
  });

  it('a failed merge is retried and never touches local', async () => {
    const errors: unknown[] = [];
    let fail = true;
    const { local, account, auth, provider } = setup([p('a', 'A'), p('b', 'B')], [], {
      merge: async (records: Preset[], r: DataProvider<Preset>) => {
        if (fail) throw new Error('offline');
        return mergeByUpdatedAt<Preset>()(records, r);
      },
      onMergeError: (e: unknown) => errors.push(e),
    });
    auth.user = 'alice';
    await provider.getList({});
    expect(errors).toHaveLength(1);
    expect(await ids(local)).toEqual(['a', 'b']);
    fail = false;
    await provider.getList({});
    expect(await ids(account)).toEqual(['a', 'b']);
  });

  it('an opt-in cache per account serves the account through a tier', async () => {
    const caches: Record<string, DataProvider<Preset>> = {};
    const { local, auth, provider } = setup([], [p('r', 'R')], {
      cache: (key: string) => (caches[key] ??= createInMemoryProvider<Preset>([])),
    });
    auth.user = 'alice';
    await provider.getOne('r');
    expect(await ids(caches.alice)).toEqual(['r']);
    expect(await ids(local)).toEqual([]);
  });

  it('announces switches, naming the account', async () => {
    const { auth, provider } = setup([], []);
    const switches: unknown[] = [];
    provider.onSwitch((e) => switches.push(e));
    await provider.refresh();
    auth.user = 'alice';
    await provider.refresh();
    auth.user = 'bob';
    await provider.refresh();
    auth.user = null;
    await provider.refresh();
    expect(switches).toEqual([
      { from: 'local', to: 'remote', account: 'alice' },
      { from: 'remote', to: 'remote', account: 'bob' },
      { from: 'remote', to: 'local', account: 'bob' },
    ]);
  });
});

describe('auth-aware provider: DataProvider contract', async () => {
  for (const signedIn of [false, true]) {
    const cases = await providerContract({
      make: (seed) => {
        const local = createInMemoryProvider<any>(signedIn ? [] : seed);
        const account = createInMemoryProvider<any>(signedIn ? seed : []);
        return createAuthAwareProvider<any>({ local, remote: () => (signedIn ? account : null) });
      },
    });
    for (const c of cases) (c.skip ? it.skip : it)(`${signedIn ? 'signed in' : 'signed out'}: ${c.name}`, c.run);
  }
});

// ============================================================================
// Lists that leave out fields, content, and records the account refuses (#251, #227, #243)
// ============================================================================

describe('the sign-in merge trusts a list only for what it keeps (#251)', () => {
  /** The same store, whose lists leave out `field`. */
  const leavesOut = <T extends object>(base: DataProvider<T>, field: string): DataProvider<T> => ({
    ...base,
    getList: async (params) => {
      const { data, total } = await base.getList(params);
      return { data: data.map((item) => Object.fromEntries(Object.entries(item).filter(([k]) => k !== field)) as T), total };
    },
  });

  it('a list without the mark: what is in the Trash stays there', async () => {
    const base = createInMemoryProvider<any>([{ ...p('a', 'account'), deletedAt: '2026-01-02T00:00:00Z' }]);
    const provider = withTrash(createAuthAwareProvider<any>({
      local: createInMemoryProvider<any>([p('a', 'device', '2030-01-01T00:00:00Z'), p('b', 'B')]),
      remote: () => ({ key: 'alice', provider: leavesOut(base, 'deletedAt') }),
    }));
    await provider.getList({});
    expect(await base.getOne('a')).toMatchObject({ name: 'account', deletedAt: '2026-01-02T00:00:00Z' });
    expect((await base.getOne('b')).name).toBe('B');
  });

  it('a list without the time: a newer record is not overwritten, an older one is', async () => {
    for (const wrap of [(x: DataProvider<any>) => x, (x: DataProvider<any>) => withTrash(x)]) {
      const base = createInMemoryProvider<any>([p('a', 'account', '2026-09-01T00:00:00Z'), p('b', 'account', '2020-01-01T00:00:00Z')]);
      const result = await mergeByUpdatedAt<any>()([p('a', 'device'), p('b', 'device')], wrap(leavesOut(base, 'updatedAt')));
      expect(result).toEqual({ written: ['b'], kept: ['a'] });
      expect((await base.getOne('a')).name).toBe('account');
    }
  });

  it('reads each record it may write, in the live items and then in the Trash, a few at a time, and none that the list settles', async () => {
    const base = createInMemoryProvider<any>([p('old', 'account', '2026-09-01T00:00:00Z')]);
    let open = 0;
    let most = 0;
    const read: string[] = [];
    const counting: DataProvider<any> = {
      ...base,
      getOne: async (id) => {
        read.push(id);
        most = Math.max(most, ++open);
        await new Promise((r) => setTimeout(r, 1));
        open -= 1;
        return base.getOne(id);
      },
    };
    const device = [p('old', 'device'), ...Array.from({ length: 20 }, (_, n) => p(`n${n}`, 'device'))];
    const { written, kept } = await mergeByUpdatedAt<any>()(device, withTrash(counting));
    expect([written.length, kept]).toEqual([20, ['old']]);
    expect(read.length).toBe(40);
    read.length = 0;
    await mergeByUpdatedAt<any>()([p('new', 'device')], counting); // no Trash: once
    expect(read).toEqual(['new']);
    expect(most).toBeGreaterThan(1);
    expect(most).toBeLessThanOrEqual(8);
  });

  it('a record without an id is not merged, for a second copy could not be told from the first, and is reported', async () => {
    const base = createInMemoryProvider<any>([]);
    const error = await mergeByUpdatedAt<any>()([{ name: 'a' }, p('b', 'B'), { name: 'c' }], base).catch((e) => e);
    expect(error).toMatchObject({ result: { written: ['b'], kept: [] }, failed: [{ isRefused: true }, { isRefused: true }], message: expect.stringContaining('it has no `id`') });
    expect(await ids(base)).toEqual(['b']);
  });

  it('a Trash whose `getOne` finds only what is in it: a live item is read among the live ones', async () => {
    const base = createInMemoryProvider<any>([p('a', 'account'), p('b', 'account', '2030-01-01T00:00:00Z')]);
    const songs = withTrash(base);
    const account = { ...songs, getList: async (q: any) => { const { data } = await songs.getList(q); const shown = data.filter((x: any) => x.id !== 'b'); return { data: shown, total: shown.length }; }, trashed: { ...songs.trashed, getOne: async (id: string) => { throw new NotFound(id); } } };
    expect(await mergeByUpdatedAt<any>()([p('a', 'device', '2028-01-01T00:00:00Z'), p('b', 'device')], account)).toEqual({ written: ['a'], kept: ['b'] });
    expect((await base.getOne('b')).name).toBe('account');
  });

  it('an item that is listed and not found by its id is reported, not taken for merged', async () => {
    const base = createInMemoryProvider<any>([p('a', 'account')]);
    const account: DataProvider<any> = { ...base, getOne: async (id) => { throw new NotFound(id); } };
    const error = await mergeByUpdatedAt<any>()([p('a', 'device', '2030-01-01T00:00:00Z')], account).catch((e) => e);
    expect(error).toMatchObject({ result: { written: [], kept: [] }, failed: [{ id: 'a', isRefused: false }] });
  });

  it('an account whose missing items reject with a plain Error: the error names the contract', async () => {
    const base = createInMemoryProvider<any>([]);
    const untyped: DataProvider<any> = { ...base, getOne: async (id) => { throw new Error(`Item not found: ${id}`); } };
    await expect(mergeByUpdatedAt<any>()([p('a', 'A')], untyped)).rejects.toThrow(/Item not found: a.*must reject with NotFound/);
    expect(await ids(base)).toEqual([]);
  });

  it('a mark that says "no" is none, for the Trash as for the merge', async () => {
    for (const deletedAt of [false, '']) {
      const base = createInMemoryProvider<any>([{ ...p('a', 'A'), deletedAt }, { ...p('b', 'B'), deletedAt: '2026-01-02' }]);
      const songs = withTrash(base);
      expect((await songs.getOne('a')).name).toBe('A');
      expect(await songs.emptyTrash()).toBe(1);
      expect(await ids(base)).toEqual(['a']);
      // The Trash lists it, for it is not null: the merge still takes it for live, and a restore takes it out.
      expect(await mergeByUpdatedAt<any>()([p('a', 'device', '2030-01-01T00:00:00Z')], songs)).toEqual({ written: ['a'], kept: [] });
      await base.update('a', { deletedAt });
      expect(await songs.restore({ kind: 'query', query: {} } as never)).toEqual(['a']);
      expect((await songs.trashed.getList({})).data).toEqual([]);
    }
  });
});

describe('the sign-in merge carries content (#227)', () => {
  const store = (items: any[], contents: any[], more = {}) => createBifurcatedProvider<any>({
    metadataProvider: createInMemoryProvider<any>(items),
    contentProvider: createInMemoryProvider<any>(contents),
    contentFields: ['body', 'cover'],
    ...more,
  });

  for (const strategies of [{}, { listStrategy: 'omit' }, { detailStrategy: 'eager' }] as const) {
    it(`between two bifurcated stores (${JSON.stringify(strategies)})`, async () => {
      const local = store([p('a', 'device', '2030-01-01T00:00:00Z'), p('b', 'device'), p('c', 'device'), p('d', 'device')], [{ id: 'a', body: 'new' }, { id: 'b', body: 'mine', cover: 'png' }, { id: 'd', body: 'older' }], strategies);
      const account = store([p('a', 'account'), p('d', 'account', '2030-01-01T00:00:00Z')], [{ id: 'a', body: 'old', cover: 'kept' }, { id: 'd', body: 'theirs' }]);
      const errors: unknown[] = [];
      await createAuthAwareProvider<any>({ local, remote: () => ({ key: 'alice', provider: account }), onMergeError: (e) => errors.push(e) }).refresh();
      expect(errors).toEqual([]);
      expect((await account.getOne('a')).name).toBe('device');
      expect(await account.getContent!('a', 'body')).toBe('new');
      expect(await account.getContent!('a', 'cover')).toBe('kept'); // the device has none: left as it is
      expect(await account.getContent!('b', 'body')).toBe('mine');
      expect(await account.getContent!('b', 'cover')).toBe('png');
      expect((await account.getOne('c')).name).toBe('device');
      expect(await account.headContent!('c', 'body')).toBeNull();
      expect(await account.getContent!('d', 'body')).toBe('theirs');
    });
  }

  it('content that cannot be read is not passed over: the record stays on the device and is reported', async () => {
    const local = store([p('a', 'A'), p('b', 'B')], [{ id: 'a', body: 'x' }, { id: 'b', body: 'y' }]);
    const account = store([], []);
    const broken: DataProvider<any> = { ...local, getContent: (id, field) => (id === 'a' ? Promise.reject(new Error('disk error')) : local.getContent!(id, field)) };
    const error = await mergeByUpdatedAt<any>()([await local.getOne('a'), await local.getOne('b')], account, broken).then(() => undefined, (e) => e);
    expect(isMergeIncomplete(error)).toBe(true);
    expect(error).toMatchObject({ result: { written: ['b'], kept: [] }, failed: [{ id: 'a', error: { message: 'disk error' } }] });
    await expect(account.getOne('a')).rejects.toThrow();
  });
});

describe('one record the account refuses does not stop the others (#243)', () => {
  /** An account that refuses the records with these names. */
  const refusing = (names: Set<string>) => {
    const base = createInMemoryProvider<any>([]);
    const calls: string[] = [];
    const check = (x: any) => { calls.push(x.id); if (names.has(x.name)) throw Object.assign(new Error(`${x.name} is not allowed`), { status: 422 }); };
    const account: DataProvider<any> = { ...base, create: async (x) => { check(x); return base.create(x); }, upsert: async (x) => { check(x); return base.upsert!(x); } };
    return { base, account, calls };
  };

  it('the rest are merged, the one is reported once, and tried again at the next sign-in or refresh()', async () => {
    const bad = new Set(['bad']);
    const { base, account, calls } = refusing(bad);
    const errors: any[] = [];
    let isSignedIn = true;
    const provider = createAuthAwareProvider<any>({
      local: createInMemoryProvider<any>([p('a', 'A'), p('x', 'bad'), p('b', 'B')]),
      remote: () => (isSignedIn ? { key: 'alice', provider: account } : null),
      onMergeError: (e) => errors.push(e),
    });
    await provider.getList({});
    expect(await ids(base)).toEqual(['a', 'b']);
    expect(errors).toHaveLength(1);
    expect(isMergeIncomplete(errors[0])).toBe(true);
    expect(errors[0]).toMatchObject({ result: { written: ['a', 'b'] }, failed: [{ id: 'x' }], message: expect.stringContaining('bad is not allowed') });
    await provider.getList({});
    await provider.getOne('a');
    expect(calls).toEqual(['a', 'x', 'b']); // not once per operation
    await provider.refresh();
    expect(calls).toEqual(['a', 'x', 'b', 'x']); // only the refused one
    bad.clear();
    isSignedIn = false;
    await provider.getList({});
    isSignedIn = true;
    await provider.getList({});
    expect(await ids(base)).toEqual(['a', 'b', 'x']);
  });

  it('a store that is down is not called once per record', async () => {
    const failures: [string, unknown][] = [['a 503', Object.assign(new Error('503'), { status: 503 })], ['signed out', Object.assign(new Error('401'), { status: 401 })], ['no status', new TypeError('fetch failed')]];
    for (const [name, failure] of failures) {
      const base = createInMemoryProvider<any>([]);
      let writes = 0;
      let isDown = false;
      const account: DataProvider<any> = {
        ...base,
        getList: async (params) => { if (isDown) throw failure; return base.getList(params); },
        upsert: async () => { writes += 1; isDown = true; throw failure; },
      };
      await expect(mergeByUpdatedAt<any>()(Array.from({ length: 30 }, (_, n) => p(`r${n}`, 'R')), account), name).rejects.toBe(failure);
      expect(writes, name).toBe(1);
    }
  });
});

describe('what a merge leaves out is merged later, and nothing else is taken for merged', () => {
  afterEach(() => vi.useRealTimers());
  const signIn = (local: DataProvider<any>, provider: DataProvider<any>, more = {}) => {
    const errors: any[] = [];
    return { errors, account: createAuthAwareProvider<any>({ local, remote: () => ({ key: 'alice', provider }), onMergeError: (e) => errors.push(e), ...more }) };
  };
  const refusal = (status?: number) => Object.assign(new Error('no'), status ? { status } : {});

  it('content whose write fails once is written the next time, with its record', async () => {
    const store = (items: any[], contents: any[]) => {
      const contentProvider = createInMemoryProvider<any>(contents);
      return { contentProvider, provider: createBifurcatedProvider<any>({ metadataProvider: createInMemoryProvider<any>(items), contentProvider, contentFields: ['body'] }) };
    };
    for (const status of [undefined, 413, 503]) {
      const local = store([p('a', 'device', '2030-01-01T00:00:00Z')], [{ id: 'a', body: 'new' }]).provider;
      const { contentProvider, provider } = store([p('a', 'account')], [{ id: 'a', body: 'old' }]);
      let isBroken = true;
      for (const name of ['update', 'upsert', 'create'] as const) {
        const real = contentProvider[name] as (...args: any[]) => Promise<any>;
        contentProvider[name] = (async (...args: any[]) => { if (isBroken) throw refusal(status); return real(...args); }) as never;
      }
      const { errors, account } = signIn(local, provider);
      await account.getList({});
      expect(errors).toHaveLength(1);
      expect((await provider.getOne('a')).updatedAt).toBe(p('a', '').updatedAt); // not yet the edit of the device
      isBroken = false;
      await account.refresh();
      expect([(await provider.getOne('a')).name, await provider.getContent!('a', 'body')], String(status)).toEqual(['device', 'new']);
    }
  });

  /** A device and an account that store the body apart, and whether the account's stores fail. */
  const apart = (items: any[] = [], contents: any[] = []) => {
    const down = { content: false, metadata: undefined as unknown, undo: false };
    const contentProvider = createInMemoryProvider<any>(contents);
    const metadataProvider = createInMemoryProvider<any>(items);
    const failing = (base: DataProvider<any>, error: (name: string, args: any[]) => unknown) =>
      Object.fromEntries(Object.entries(base).map(([k, f]) => [k, ['create', 'update', 'upsert', 'delete'].includes(k) ? async (...args: any[]) => { const e = error(k, args); if (e) throw e; return (f as any)(...args); } : f])) as unknown as DataProvider<any>;
    const provider = createBifurcatedProvider<any>({
      metadataProvider: failing(metadataProvider, (name, [, data]) => (name === 'delete' ? down.undo && refusal() : name === 'update' && down.metadata && data ? down.metadata : undefined)),
      contentProvider: failing(contentProvider, () => down.content && refusal()),
      contentFields: ['body'],
    });
    return { provider, down };
  };

  it('content of a new record that was lost half-way, also its undo, is sent the next time', async () => {
    const { provider: local } = apart([p('a', 'A'), p('b', 'B')], [{ id: 'a', body: 'mine' }]);
    const { provider, down } = apart();
    down.content = down.undo = true;
    const { errors, account } = signIn(local, provider);
    await account.getList({});
    expect(errors).toMatchObject([{ failed: [{ id: 'a' }] }]);
    expect((await provider.getOne('a')).name).toBe('A'); // the row is there, its content not
    down.content = down.undo = false;
    await account.getList({});
    expect(await provider.getContent!('a', 'body')).toBe('mine');
    expect((await provider.getOne('a')).updatedAt).toBe(p('a', '').updatedAt);
    // Content removed in the account since does not come back, at the next start either.
    await provider.update('a', { body: null });
    expect(await mergeByUpdatedAt<any>()((await local.getList({})).data, provider, local)).toMatchObject({ written: [] });
    expect(await provider.headContent!('a', 'body')).toBeNull();
  });

  it('the same for an append-only collection, and whatever the time is written as', async () => {
    for (const time of ['2026-01-01T00:00:00Z', 1_767_225_600_000, new Date('2026-01-01')]) {
      const { provider: local } = apart([{ ...p('a', 'A'), updatedAt: time }], [{ id: 'a', body: 'mine' }]);
      const { provider, down } = apart([{ ...p('b', 'theirs'), updatedAt: '2020-01-01T00:00:00Z' }]);
      await local.create({ ...p('b', 'device'), updatedAt: time });
      down.content = down.undo = true;
      const { account } = signIn(local, provider, { appendOnly: true });
      await account.getList({});
      down.content = down.undo = false;
      await account.getList({});
      expect([await provider.getContent!('a', 'body'), (await provider.getOne('a')).updatedAt]).toEqual(['mine', time]);
      expect((await provider.getOne('b')).name).toBe('theirs');
    }
  });

  it('a record whose fields the account refuses leaves its content as it is', async () => {
    const { provider: local } = apart([p('a', 'device', '2030-01-01T00:00:00Z')], [{ id: 'a', body: 'device' }]);
    const { provider, down } = apart([p('a', 'account')], [{ id: 'a', body: 'account' }]);
    down.metadata = refusal(422);
    const { errors, account } = signIn(local, provider);
    await account.getList({});
    expect(errors).toMatchObject([{ failed: [{ id: 'a', isRefused: true }] }]);
    expect(await provider.getContent!('a', 'body')).toBe('account');
  });

  it('an account that stores a record in one piece is written in one call, also one with content', async () => {
    const { provider: local } = apart([p('a', 'device', '2030-01-01T00:00:00Z')], [{ id: 'a', body: 'device' }]);
    const base = createInMemoryProvider<any>([{ ...p('a', 'account'), old: 1 }]);
    const calls: string[] = [];
    const provider: DataProvider<any> = { ...base, update: async (id, x) => { calls.push('update'); return base.update(id, x); }, upsert: async (x) => { calls.push('upsert'); return base.upsert!(x); } };
    await mergeByUpdatedAt<any>()((await local.getList({})).data, provider, local);
    expect(calls).toEqual(['upsert']);
    expect(await base.getOne('a')).toEqual({ ...p('a', 'device', '2030-01-01T00:00:00Z'), body: 'device' });
  });

  it('slow failures and refusals at the front do not keep the others out', async () => {
    for (const [status, ms, bad] of [[504, 11_000, 1], [422, 60, 200], [undefined, 4000, 5]] as const) {
      vi.useFakeTimers({ toFake: ['Date'], now: 0 });
      const base = createInMemoryProvider<any>([]);
      const provider: DataProvider<any> = { ...base, upsert: async (x) => { if (x.name !== 'bad') return base.upsert!(x); vi.setSystemTime(Date.now() + ms); throw refusal(status); } };
      const { account } = signIn(createInMemoryProvider<any>([...Array.from({ length: bad }, (_, n) => p(`x${n}`, 'bad')), p('good', 'good')]), provider);
      for (let n = 0; n < 4; n++) {
        await account.getList({});
        vi.setSystemTime(Date.now() + 600_000);
      }
      expect(await ids(base), String(status)).toEqual(['good']);
      vi.useRealTimers();
    }
  });

  it('an account that cannot say what it can do yet is merged into all the same', async () => {
    const base = createInMemoryProvider<any>([]);
    await mergeByUpdatedAt<any>()([p('a', 'A')], { ...base, getCapabilities: () => { throw new Error('not connected'); } });
    expect(await ids(base)).toEqual(['a']);
  });

  it("a merge of one's own that leaves records out without a word is run again", async () => {
    const seen: string[][] = [];
    const merge = async (records: any[]) => { seen.push(records.map((x) => x.id)); throw new MergeIncomplete({ written: [records[0].id], kept: [] }, []); };
    const { account } = signIn(createInMemoryProvider<any>([p('a', 'A'), p('b', 'B')]), createInMemoryProvider<any>([]), { merge });
    await account.getList({});
    await account.getList({});
    expect(seen).toEqual([['a', 'b'], ['b']]);
  });

  it("a merge of one's own, in parts or under other ids: only what it says was merged is", async () => {
    const merge = mergeByUpdatedAt<any>();
    const parts = async (records: any[], remote: DataProvider<any>) => {
      const rename = records.map((x) => ({ ...x, id: `u-${x.id}` }));
      await merge(rename.slice(0, 2), remote);
      return merge(rename.slice(2), remote);
    };
    const base = createInMemoryProvider<any>([]);
    let isRefusing = true;
    const provider: DataProvider<any> = { ...base, upsert: async (x) => { if (isRefusing && x.name === 'bad') throw refusal(422); return base.upsert!(x); } };
    const { account } = signIn(createInMemoryProvider<any>([p('a', 'bad'), p('b', 'B'), p('c', 'C'), p('d', 'D')]), provider, { merge: parts });
    await account.getList({});
    expect(await ids(base)).toEqual(['u-b']);
    isRefusing = false;
    await account.refresh();
    expect(await ids(base)).toEqual(['u-a', 'u-b', 'u-c', 'u-d']);
  });

  it('a short outage behind a cache is no refusal: the next operation sends the records', async () => {
    const base = createInMemoryProvider<any>([]);
    let isDown = false;
    let goesDown = true; // between the reads and the first write
    const offline = (f: any) => async (...args: any[]) => { if (isDown) throw new TypeError('fetch failed'); return f(...args); };
    const cold = Object.fromEntries(Object.entries(base).map(([k, f]) => [k, k === 'getCapabilities' || k === 'subscribe' ? f : offline(f)])) as unknown as DataProvider<any>;
    const tiered = createTieredProvider<any>({ hot: createInMemoryProvider<any>([]), cold });
    await tiered.getList({});
    const { errors, account } = signIn(createInMemoryProvider<any>([p('a', 'A'), p('b', 'B')]), { ...tiered, getOne: (id) => tiered.getOne(id).finally(() => { isDown = goesDown; }) });
    await account.getList({}).catch(() => {});
    expect(errors).toHaveLength(1);
    expect(errors[0].failed.map((f: any) => f.isRefused)).toEqual([false, false]);
    isDown = goesDown = false;
    await account.getList({});
    expect(await ids(base)).toEqual(['a', 'b']);
  });

  it('a record that always gets a 401, 408 or 429 does not keep the others out (#258)', async () => {
    for (const status of [401, 408, 429]) {
      const base = createInMemoryProvider<any>([]);
      const bad = new Set(['a', 'b']);
      const { errors, account } = signIn(createInMemoryProvider<any>(['a', 'b', 'c', 'd'].map((id) => p(id, id))), {
        ...base,
        upsert: async (x: any) => { if (bad.has(x.id)) throw refusal(status); return base.upsert!(x); },
      });
      for (let i = 0; i < 3; i++) await account.getList({});
      expect(await ids(base), String(status)).toEqual(['c', 'd']);
      expect(errors.every((error) => error.status === status && !isMergeIncomplete(error))).toBe(true); // the account's own error, as it is
      bad.clear();
      await account.getList({});
      expect(await ids(base)).toEqual(['a', 'b', 'c', 'd']);
    }
  });

  it('what was merged before the account stopped the merge is not merged again, nor brought back once deleted there', async () => {
    const failures: [string, unknown][] = [['a 401', refusal(401)], ['down', refusal()]];
    for (const [name, failure] of failures) {
      const base = createInMemoryProvider<any>([]);
      let isDown = false;
      let reads = 0;
      const { account } = signIn(createInMemoryProvider<any>(['bad', 'c', 'd'].map((id) => p(id, id))), {
        ...base,
        getList: async (params) => { if (isDown) { isDown = false; throw failure; } return base.getList(params); },
        getOne: async (id) => { reads += 1; return base.getOne(id); },
        upsert: async (x: any) => { if (x.id === 'bad') { isDown = failure !== failures[0]![1]; throw failure; } return base.upsert!(x); },
      });
      for (let i = 0; i < 2; i++) await account.getList({}).catch(() => {});
      expect(await ids(base), name).toEqual(['c', 'd']);
      await base.delete('c');
      reads = 0;
      await account.getList({}).catch(() => {});
      expect(await ids(base), name).toEqual(['d']);
      expect(reads, name).toBe(1); // the bad one only
    }
  });

  it('an error thrown again by a merge that did nothing marks nothing as merged', async () => {
    const same = refusal(401); // one error object for every call, as a token refresh that is kept gives
    const bases = { alice: createInMemoryProvider<any>([]), bob: createInMemoryProvider<any>([]) };
    let user: 'alice' | 'bob' = 'alice';
    let isBobDown = true;
    const account = createAuthAwareProvider<any>({
      local: createInMemoryProvider<any>(['a', 'b', 'z'].map((id) => p(id, id))),
      remote: () => ({
        key: user,
        provider: user === 'alice'
          ? { ...bases.alice, upsert: async (x: any) => { if (x.id === 'z') throw same; return bases.alice.upsert!(x); } }
          : { ...bases.bob, getList: async (params) => { if (isBobDown) throw same; return bases.bob.getList(params); } },
      }),
      onMergeError: () => {},
    });
    await account.getList({});
    expect(await ids(bases.alice)).toEqual(['a', 'b']);
    user = 'bob';
    await account.getList({}).catch(() => {});
    isBobDown = false;
    await account.getList({});
    expect(await ids(bases.bob)).toEqual(['a', 'b', 'z']);
  });

  it('a merge of one\'s own that stops at another store marks nothing as merged into the account', async () => {
    const [base, backup] = [createInMemoryProvider<any>([]), createInMemoryProvider<any>([])];
    let isBackupDown = true;
    const down = { ...backup, upsert: async (x: any) => { if (isBackupDown && x.id === 'z') throw refusal(401); return backup.upsert!(x); } };
    const merge = mergeByUpdatedAt<any>({});
    const account = createAuthAwareProvider<any>({
      local: createInMemoryProvider<any>(['a', 'z'].map((id) => p(id, id))),
      remote: () => ({ key: 'alice', provider: base }),
      merge: async (records, remote, local) => { await merge(records, down, local); return merge(records, remote, local); },
      onMergeError: () => {},
    });
    await account.getList({});
    expect(await ids(base)).toEqual([]);
    isBackupDown = false;
    await account.getList({});
    expect(await ids(base)).toEqual(['a', 'z']);
  });

  it('reports the error that stopped the merge, also when what was merged cannot be noted', async () => {
    const base = createInMemoryProvider<any>([]);
    const mergeState = { ...createInMemoryProvider<any>([]), upsert: async () => { throw new Error('disk full'); } };
    const { errors, account } = signIn(createInMemoryProvider<any>([p('a', 'A'), p('z', 'Z')]), { ...base, upsert: async (x: any) => { if (x.id === 'z') throw refusal(401); return base.upsert!(x); } }, { mergeState });
    await account.getList({});
    expect(errors).toMatchObject([{ status: 401 }]);
  });

  it('a failure that may pass is tried again after a wait that grows, not on every operation', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: 0 });
    const base = createInMemoryProvider<any>([]);
    let tries = 0;
    const { account } = signIn(createInMemoryProvider<any>([p('a', 'A')]), { ...base, upsert: async () => { tries += 1; throw refusal(); } });
    const after: number[] = [];
    for (const second of [0, 0, 0, 1, 2, 3, 6, 7, 3600, 3600, 3899, 3900]) {
      vi.setSystemTime(second * 1000);
      await account.getList({});
      after.push(tries);
    }
    expect(after).toEqual([1, 2, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6]);
    await account.refresh();
    expect(tries).toBe(7);
  });

  it('a merge gives up on an account that takes long to fail, and leaves the rest for later', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: 0 });
    let writes = 0;
    const account: DataProvider<any> = { ...createInMemoryProvider<any>([]), upsert: async () => { writes += 1; vi.setSystemTime(Date.now() + 4000); throw new TypeError('timeout'); } };
    const error = await mergeByUpdatedAt<any>()(Array.from({ length: 30 }, (_, n) => p(`r${n}`, 'R')), account).catch((e) => e);
    expect(writes).toBe(3);
    expect(error.failed.map((f: any) => f.id)).toEqual(['r0', 'r1', 'r2']);
    expect(error.message).toContain('27 more were not tried yet');
  });

  it("the device's own failure to read content stops no other record", async () => {
    const store = (items: any[], contents: any[]) => createBifurcatedProvider<any>({ metadataProvider: createInMemoryProvider<any>(items), contentProvider: createInMemoryProvider<any>(contents), contentFields: ['body'] });
    const local = store([p('a', 'A'), p('b', 'B')], [{ id: 'a', body: 'x' }, { id: 'b', body: 'y' }]);
    const broken: DataProvider<any> = { ...local, getContent: (id, field) => (id === 'a' ? Promise.reject(refusal(500)) : local.getContent!(id, field)) };
    const provider = store([], []);
    const { errors, account } = signIn(broken, provider);
    await account.getList({});
    expect(await provider.getContent!('b', 'body')).toBe('y');
    expect(errors).toMatchObject([{ failed: [{ id: 'a', isRefused: false }] }]);
  });

  it('refresh() while a merge runs waits for it, also after a refusal at an earlier sign-in', async () => {
    const base = createInMemoryProvider<any>([]);
    const local = createInMemoryProvider<any>([p('x', 'bad')]);
    const calls: string[] = [];
    let isSignedIn = true;
    const errors: any[] = [];
    const slow = async (x: any) => { calls.push(x.id); await new Promise((r) => setTimeout(r, 5)); if (x.name === 'bad') throw refusal(422); return base.create(x); };
    const account = createAuthAwareProvider<any>({ local, remote: () => (isSignedIn ? { key: 'alice', provider: { ...base, upsert: undefined, create: slow } } : null), onMergeError: (e) => errors.push(e) });
    await account.getList({});
    isSignedIn = false;
    await account.getList({});
    await local.create(p('n', 'new'));
    calls.length = errors.length = 0;
    isSignedIn = true;
    const first = account.getList({});
    await new Promise((r) => setTimeout(r, 1));
    await Promise.all([first, account.refresh()]);
    expect(calls).toEqual(['n', 'x']); // each once; the one that failed before goes last
    expect(errors).toHaveLength(1);
  });

  it('a handler that throws does not lock the provider', async () => {
    const base = createInMemoryProvider<any>([]);
    let isRefusing = true;
    const provider: DataProvider<any> = { ...base, upsert: async (x) => { if (isRefusing) throw refusal(422); return base.upsert!(x); } };
    const { account } = signIn(createInMemoryProvider<any>([p('a', 'A')]), provider, { onMergeError: (e: unknown) => { throw e; } });
    await expect(account.getList({})).rejects.toThrow('could not be merged');
    isRefusing = false;
    expect((await account.getList({})).data).toHaveLength(1);
  });
});
