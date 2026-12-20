import { describe, it, expect, vi } from 'vitest';
import { selectIds, selectMatching } from '@zodal/core';
import type { Selection } from '@zodal/core';
import { NotFound, createInMemoryProvider, resolveSelectionIds, resolveSelectionItems } from '../src/index.js';
import type { DataProvider } from '../src/index.js';

const items = [
  { id: 'a', kind: 'x' },
  { id: 'b', kind: 'y' },
  { id: 'c', kind: 'x' },
];
const xs = { filter: { field: 'kind', operator: 'eq' as const, value: 'x' } };

describe('resolveSelectionIds against a provider', () => {
  it('lets the provider run the query, walking every page, with exceptions', async () => {
    const many = Array.from({ length: 12 }, (_, i) => ({ id: `i${i}`, kind: i % 2 ? 'x' : 'y' }));
    const provider = createInMemoryProvider(many);
    const spy = vi.spyOn(provider, 'getList');
    const sel: Selection = { kind: 'query', query: xs, include: ['i0'], exclude: ['i1'], expectedCount: 6 };
    const got = await resolveSelectionIds(provider, sel, { pageSize: 4 });
    expect(got.ids).toEqual(['i3', 'i5', 'i7', 'i9', 'i11', 'i0']);
    expect(got.countChanged).toBe(false);
    expect(got.matched).toBe(6); // before the exceptions: what acture's planSelection checks expectedCount against
    expect(spy.mock.calls.length).toBe(2);
    expect(spy.mock.calls[0]![0]).toMatchObject({ filter: xs.filter, pagination: { page: 1, pageSize: 4 } });
  });
  it('says when the count moved since the user chose', async () => {
    const provider = createInMemoryProvider(items);
    const got = await resolveSelectionIds(provider, selectMatching(xs, 3));
    expect(got).toEqual({ ids: ['a', 'c'], countChanged: true, matched: 2 });
  });
  it('compares the matches, not the ids after exceptions, with the count the user saw', async () => {
    const provider = createInMemoryProvider(items);
    const all = await resolveSelectionIds(provider, { kind: 'query', query: {}, expectedCount: items.length, exclude: [String(items[0]!.id)] });
    expect(all.countChanged).toBe(false);
    expect(all.ids.length).toBe(items.length - 1);
  });
  it('returns an explicit selection as is', async () => {
    const provider = createInMemoryProvider(items);
    expect(await resolveSelectionIds(provider, selectIds(['b']))).toEqual({ ids: ['b'], countChanged: false });
  });
});

/** acture's `Selection` (acture/selection), as it is declared there: read-only, its filter `unknown`. */
type ActureSelection =
  | { readonly kind: 'ids'; readonly ids: readonly string[] }
  | {
      readonly kind: 'query';
      readonly query: { readonly filter?: unknown; readonly search?: string };
      readonly include?: readonly string[];
      readonly exclude?: readonly string[];
      readonly expectedCount?: number;
    };

describe('resolveSelectionItems: the items for acture\'s resolve seam (#189)', () => {
  const songs = () => createInMemoryProvider(items.map((i) => ({ ...i })));

  it('returns the query\'s items as walked, with no request per item', async () => {
    const provider = songs();
    const getOne = vi.spyOn(provider, 'getOne');
    const getList = vi.spyOn(provider, 'getList');
    const got = await resolveSelectionItems(provider, { kind: 'query', query: xs, expectedCount: 2 });
    expect(got).toEqual({ items: [items[0], items[2]], missing: [], countChanged: false, matched: 2 });
    expect(getOne).not.toHaveBeenCalled();
    expect(getList).toHaveBeenCalledTimes(1);
  });

  it('reports chosen ids whose item is gone in missing, never failing the whole action', async () => {
    const provider = songs();
    const got = await resolveSelectionItems(provider, selectIds(['c', 'gone', 'a', 'c']));
    expect(got.items.map((i) => i.id)).toEqual(['c', 'a']);
    expect(got.missing).toEqual(['gone']);
    expect(got.matched).toBeUndefined();
    const withInclude = await resolveSelectionItems(provider, { kind: 'query', query: xs, include: ['b', 'a', 'gone'], exclude: ['c'] });
    expect(withInclude.items.map((i) => i.id)).toEqual(['a', 'b']); // a matched; b fetched; c excluded
    expect(withInclude.missing).toEqual(['gone']);
    expect(withInclude.matched).toBe(2);
  });

  it('fetches explicit ids with getOne (capped) by default, and with one in-query per chunk given idField', async () => {
    const provider = songs();
    const getOne = vi.spyOn(provider, 'getOne');
    const getList = vi.spyOn(provider, 'getList');
    await resolveSelectionItems(provider, selectIds(['a', 'b', 'c']), { idField: 'id' });
    expect(getOne).not.toHaveBeenCalled();
    expect(getList.mock.calls[0]![0]).toMatchObject({ filter: { field: 'id', operator: 'in', value: ['a', 'b', 'c'] } });

    let running = 0;
    let peak = 0;
    const slow: DataProvider<(typeof items)[number]> = {
      ...songs(),
      getOne: async (id: string) => {
        running++;
        peak = Math.max(peak, running);
        await new Promise((r) => setTimeout(r, 1));
        running--;
        const found = items.find((i) => i.id === id);
        if (!found) throw new NotFound(id);
        return found;
      },
    };
    const got = await resolveSelectionItems(slow, selectIds(['a', 'b', 'c', 'nope']), { concurrency: 2 });
    expect(got.items.map((i) => i.id)).toEqual(['a', 'b', 'c']);
    expect(got.missing).toEqual(['nope']);
    expect(peak).toBe(2);
  });

  it('never reports an item that exists as missing: a provider that caps its page size, numeric ids', async () => {
    const many = Array.from({ length: 7 }, (_, i) => ({ id: `i${i}`, kind: 'x' }));
    const inner = createInMemoryProvider(many);
    const capped: DataProvider<(typeof many)[number]> = {
      ...inner,
      getList: (params) => inner.getList({ ...params, pagination: params.pagination && { ...params.pagination, pageSize: Math.min(2, params.pagination.pageSize) } }),
    };
    const byIn = await resolveSelectionItems(capped, selectIds(many.map((m) => m.id)), { idField: 'id' });
    expect(byIn.missing).toEqual([]);
    expect(byIn.items).toHaveLength(7);
    const query = await resolveSelectionItems(capped, { kind: 'query', query: xs, expectedCount: 7 });
    expect(query).toMatchObject({ matched: 7, countChanged: false });

    const numeric = createInMemoryProvider([{ id: 1, kind: 'x' }, { id: 2, kind: 'y' }] as unknown as { id: string; kind: string }[]);
    const got = await resolveSelectionItems(numeric, selectIds(['1', '2', '3']), { idField: 'id', idOf: (i) => String(i.id) });
    expect(got.items).toHaveLength(2);
    expect(got.missing).toEqual(['3']);
  });

  it('asks by the field (eq per id) when the provider will not take in on it, never getOne', async () => {
    const bySlug = createInMemoryProvider([{ id: '1', slug: 'a' }, { id: '2', slug: 'b' }]);
    const strict: DataProvider<{ id: string; slug: string }> = {
      ...bySlug,
      getCapabilities: () => ({ ...bySlug.getCapabilities!(), filterOperators: { slug: ['eq'] } }),
    };
    const getOne = vi.spyOn(strict, 'getOne');
    const got = await resolveSelectionItems(strict, selectIds(['a', 'zz']), { idField: 'slug', idOf: (i) => i.slug });
    expect(got.items.map((i) => i.slug)).toEqual(['a']);
    expect(got.missing).toEqual(['zz']);
    expect(getOne).not.toHaveBeenCalled();
  });

  it('by eq, keeps only the row whose field is the key, asks a numeric key as a number, and lets list errors reject', async () => {
    const rows = [{ id: 'x1', n: 1 }, { id: 'x2', n: 2 }];
    const inner = createInMemoryProvider(rows);
    const ignoring: DataProvider<(typeof rows)[number]> = {
      ...inner,
      getCapabilities: () => ({ ...inner.getCapabilities!(), filterOperators: { n: ['eq'] } }),
      getList: async (params) => {
        const f = params.filter as { value?: unknown } | undefined;
        return f?.value === 2 ? inner.getList({ ...params, filter: { field: 'n', operator: 'eq', value: 2 } }) : inner.getList({ pagination: params.pagination });
      },
    };
    const got = await resolveSelectionItems(ignoring, selectIds(['2', '7']), { idField: 'n', idOf: (r) => String(r.n) });
    expect(got.items.map((r) => r.id)).toEqual(['x2']);
    expect(got.missing).toEqual(['7']);

    const containsOnly: DataProvider<(typeof rows)[number]> = { ...inner, getCapabilities: () => ({ ...inner.getCapabilities!(), filterOperators: { n: ['contains'] } }) };
    await expect(resolveSelectionItems(containsOnly, selectIds(['1']), { idField: 'n' })).rejects.toThrow(/neither 'in' nor 'eq'/);

    const broken: DataProvider<(typeof rows)[number]> = {
      ...ignoring,
      getList: async () => { throw Object.assign(new Error('no such route'), { status: 404 }); },
    };
    await expect(resolveSelectionItems(broken, selectIds(['1']), { idField: 'n' })).rejects.toThrow(/no such route/);
  });

  it('reads every row from a provider that takes the offset from the size asked, then caps it (PostgREST max rows)', async () => {
    const rows = Array.from({ length: 1200 }, (_, i) => ({ id: `r${String(i).padStart(4, '0')}`, slug: `s${i}`, kind: 'x' }));
    const inner = createInMemoryProvider(rows);
    const capped: DataProvider<(typeof rows)[number]> = {
      ...inner,
      getList: async (params) => {
        const { page, pageSize } = params.pagination!;
        const all = await inner.getList({ filter: params.filter, search: params.search, sort: [{ id: 'id', desc: false }] });
        const from = (page - 1) * pageSize;
        return { data: all.data.slice(from, from + Math.min(pageSize, 100)), total: all.total };
      },
    };
    const got = await resolveSelectionItems(capped, { kind: 'query', query: {} }, { pageSize: 500 });
    expect(got.matched).toBe(1200);
    // An order that repeats page 1 in place of page 2 once on the first re-read loses page 2's
    // rows to any walk; what matters is that the shrink holds (undone, it would skip 400 rows).
    let calls = 0;
    const unstable: DataProvider<(typeof rows)[number]> = {
      ...capped,
      getList: async (params) => (++calls === 2 ? capped.getList({ ...params, pagination: { page: 1, pageSize: params.pagination!.pageSize } }) : capped.getList(params)),
    };
    expect((await resolveSelectionItems(unstable, { kind: 'query', query: {} }, { pageSize: 500 })).matched).toBe(1100);

    // a cap that varies by page (a response-size limit) is read in full too
    const caps = [180, 170, 175];
    let n = 0;
    const varying: DataProvider<(typeof rows)[number]> = {
      ...inner,
      getList: async (params) => {
        const { page, pageSize } = params.pagination!;
        const all = await inner.getList({ sort: [{ id: 'id', desc: false }] });
        const from = (page - 1) * pageSize;
        return { data: all.data.slice(from, from + Math.min(pageSize, caps[n++ % caps.length]!)), total: all.total };
      },
    };
    expect((await resolveSelectionItems(varying, { kind: 'query', query: {} }, { pageSize: 500 })).matched).toBe(1200);
    expect(new Set(got.items.map((r) => r.id)).size).toBe(1200);
    // the id lookup by `in` walks the same way
    const slugs = rows.slice(0, 250).map((r) => r.slug);
    const byIn = await resolveSelectionItems(capped, selectIds(slugs), { idField: 'slug', idOf: (r) => r.slug });
    expect(byIn.items).toHaveLength(250);
    expect(byIn.missing).toEqual([]);
  });

  it('reads every match from a provider that pages the raw rows and filters each page itself', async () => {
    const rows = Array.from({ length: 3000 }, (_, i) => ({ id: `q${String(i).padStart(4, '0')}`, kind: i % 7 === 0 ? 'x' : 'y' }));
    const inner = createInMemoryProvider(rows);
    const localFilter: DataProvider<(typeof rows)[number]> = {
      ...inner,
      getList: async (params) => {
        const { page, pageSize } = params.pagination!;
        const raw = rows.slice((page - 1) * pageSize, page * pageSize);
        const data = raw.filter((r) => r.kind === 'x');
        return { data, total: Number.NaN };
      },
    };
    const got = await resolveSelectionItems(localFilter, { kind: 'query', query: { filter: { field: 'kind', operator: 'eq', value: 'x' } } }, { pageSize: 500 });
    expect(got.matched).toBe(rows.filter((r) => r.kind === 'x').length);
  });

  it("reads filterOperators' '*' entry for a field without its own", async () => {
    const rows = [{ id: 'x1', slug: 'a' }];
    const inner = createInMemoryProvider(rows);
    const eqOnly: DataProvider<(typeof rows)[number]> = { ...inner, getCapabilities: () => ({ ...inner.getCapabilities!(), filterOperators: { '*': ['eq'] } }) };
    const got = await resolveSelectionItems(eqOnly, selectIds(['a']), { idField: 'slug', idOf: (r) => r.slug });
    expect(got.items.map((r) => r.id)).toEqual(['x1']);
    const none: DataProvider<(typeof rows)[number]> = { ...inner, getCapabilities: () => ({ ...inner.getCapabilities!(), filterOperators: { '*': [] } }) };
    await expect(resolveSelectionItems(none, selectIds(['a']), { idField: 'slug' })).rejects.toThrow(/neither 'in' nor 'eq'/);
  });

  it('walks a provider that uses its own page size, and stops on pages that wrap around', async () => {
    const rows = Array.from({ length: 250 }, (_, i) => ({ id: `w${i}`, kind: 'x' }));
    const inner = createInMemoryProvider(rows);
    const ownSize: DataProvider<(typeof rows)[number]> = {
      ...inner,
      getList: (params) => inner.getList({ ...params, pagination: params.pagination && { ...params.pagination, pageSize: 100 } }),
    };
    expect((await resolveSelectionItems(ownSize, { kind: 'query', query: xs }, { pageSize: 50 })).matched).toBe(250);

    let calls = 0;
    const wrapping: DataProvider<(typeof rows)[number]> = {
      ...inner,
      getList: async (params) => {
        calls++;
        const page = ((params.pagination!.page - 1) % 2) + 1; // page 3 is page 1 again; no true total
        const got = await inner.getList({ ...params, pagination: { page, pageSize: 10 } });
        return { data: got.data, total: Number.MAX_SAFE_INTEGER };
      },
    };
    expect((await resolveSelectionItems(wrapping, { kind: 'query', query: {} }, { pageSize: 10 })).matched).toBe(20);
    expect(calls).toBe(4); // two pages with nothing new, with a total

    // An unstable order that repeats one page once, with a true total, still reads everything.
    const six = createInMemoryProvider(rows.slice(0, 6));
    let asked = 0;
    const unstable: DataProvider<(typeof rows)[number]> = {
      ...six,
      getList: async (params) => (++asked === 2 ? six.getList({ ...params, pagination: { page: 1, pageSize: 1 } }) : six.getList({ ...params, pagination: { page: params.pagination!.page - (asked > 2 ? 1 : 0), pageSize: 1 } })),
    };
    expect((await resolveSelectionItems(unstable, { kind: 'query', query: {} }, { pageSize: 1 })).matched).toBe(6);
  });

  it('reads a null filter as no filter, and refuses items with no id', async () => {
    const provider = songs();
    expect((await resolveSelectionItems(provider, { kind: 'query', query: { filter: null } })).matched).toBe(3);
    const noIds = createInMemoryProvider([{ name: 'x' }, { name: 'y' }] as unknown as { id: string }[], { idField: 'name' } as never);
    await expect(resolveSelectionItems(noIds, { kind: 'query', query: {} })).rejects.toThrow(/has no id.*pass idOf/);
  });

  it('reads an adapter\'s untyped "not found" as missing', async () => {
    const plainNotFound: DataProvider<(typeof items)[number]> = {
      ...songs(),
      getOne: async (id: string) => {
        const found = items.find((i) => i.id === id);
        if (!found) throw new Error(`Item not found: ${id}`);
        return found;
      },
    };
    const got = await resolveSelectionItems(plainNotFound, selectIds(['a', 'gone']));
    expect(got).toMatchObject({ missing: ['gone'] });
    expect(got.items.map((i) => i.id)).toEqual(['a']);
  });

  it('reads few pages from a provider that ignores the in filter, stopping once every id is found', async () => {
    const big = Array.from({ length: 1000 }, (_, i) => ({ id: `r${i}`, kind: 'x' }));
    const inner = createInMemoryProvider(big);
    const careless: DataProvider<(typeof big)[number]> = { ...inner, getList: (params) => inner.getList({ ...params, filter: undefined }) };
    const getList = vi.spyOn(careless, 'getList');
    const got = await resolveSelectionItems(careless, selectIds(['r3', 'r7']), { idField: 'id' });
    expect(got.items.map((i) => i.id)).toEqual(['r3', 'r7']);
    expect(getList).toHaveBeenCalledTimes(1);
  });

  it('refuses a filter that is not zodal\'s shape, and bad options, before asking the provider', async () => {
    const provider = songs();
    const getList = vi.spyOn(provider, 'getList');
    await expect(resolveSelectionItems(provider, { kind: 'query', query: { filter: 'kind = x' } })).rejects.toThrow(/not a zodal FilterExpression/);
    await expect(resolveSelectionItems(provider, selectIds([]), { concurrency: 0 })).rejects.toThrow(/concurrency/);
    await expect(resolveSelectionItems(provider, selectIds(['a']), { idField: 'id', pageSize: 0 })).rejects.toThrow(/pageSize/);
    expect(getList).not.toHaveBeenCalled();
  });

  it('rejects on a read failure that is not NotFound, and stops asking', async () => {
    let calls = 0;
    const broken: DataProvider<(typeof items)[number]> = { ...songs(), getOne: async () => { calls++; throw new Error('offline'); } };
    const ids = Array.from({ length: 40 }, (_, i) => `x${i}`);
    await expect(resolveSelectionItems(broken, selectIds(ids), { concurrency: 4 })).rejects.toThrow('offline');
    expect(calls).toBeLessThanOrEqual(4);
  });

  it('takes acture\'s read-only Selection under strict TypeScript, with no cast, and fits its resolve seam', async () => {
    // acture's seam: resolve: (selection: Selection<Q>) => Resolved<T> | Promise<Resolved<T>>
    type Resolved<T> = readonly T[] | { readonly items: readonly T[]; readonly matched?: number };
    const provider = songs();
    const resolve: (s: ActureSelection) => Promise<Resolved<(typeof items)[number]>> = (s) => resolveSelectionItems(provider, s);
    expect((await resolve(selectIds(['a'])) as { items: unknown[] }).items).toHaveLength(1);
    const fromActure: ActureSelection = { kind: 'query', query: { filter: xs.filter }, include: ['b'] };
    const got = await resolveSelectionItems(songs(), fromActure);
    expect(got.items.map((i) => i.id)).toEqual(['a', 'c', 'b']);
    const ids = await resolveSelectionIds(songs(), fromActure);
    expect(ids.ids).toEqual(['a', 'c', 'b']);
  });
});
