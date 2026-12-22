import { describe, it, expect } from 'vitest';
import { createInMemoryProvider } from '../src/in-memory.js';
import { createAuthAwareProvider, isMergeIncomplete, mergeByUpdatedAt } from '../src/auth-aware-provider.js';
import { createBifurcatedProvider } from '../src/bifurcated-provider.js';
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

  it('reads each record it may write once, a few at a time, and none that the list settles', async () => {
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
    expect(read.length).toBe(20);
    expect(most).toBeGreaterThan(1);
    expect(most).toBeLessThanOrEqual(8);
  });

  it('a record without an id is given one by the account, and not asked for', async () => {
    const base = createInMemoryProvider<any>([]);
    const asked: string[] = [];
    let next = 0;
    const account: DataProvider<any> = { ...base, upsert: undefined, getOne: (id) => { asked.push(id); return base.getOne(id); }, create: (x) => base.create({ ...x, id: x.id ?? `made-${++next}` }) };
    await mergeByUpdatedAt<any>()([{ name: 'a' }, { name: 'b' }], account);
    expect(asked).toEqual([]);
    expect(await ids(base)).toEqual(['made-1', 'made-2']);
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
