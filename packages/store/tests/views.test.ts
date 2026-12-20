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

  it('fetches explicit ids with one in-query by default, and with getOne (capped) for a custom idOf', async () => {
    const provider = songs();
    const getOne = vi.spyOn(provider, 'getOne');
    const getList = vi.spyOn(provider, 'getList');
    await resolveSelectionItems(provider, selectIds(['a', 'b', 'c']));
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
    const got = await resolveSelectionItems(slow, selectIds(['a', 'b', 'c', 'nope']), { idOf: (i) => i.id, concurrency: 2 });
    expect(got.items.map((i) => i.id)).toEqual(['a', 'b', 'c']);
    expect(got.missing).toEqual(['nope']);
    expect(peak).toBe(2);
  });

  it('rejects on a read failure that is not NotFound', async () => {
    const broken: DataProvider<(typeof items)[number]> = { ...songs(), getOne: async () => { throw new Error('offline'); } };
    await expect(resolveSelectionItems(broken, selectIds(['a']), { idOf: (i) => i.id })).rejects.toThrow('offline');
  });

  it('takes acture\'s read-only Selection under strict TypeScript, with no cast', async () => {
    const fromActure: ActureSelection = { kind: 'query', query: { filter: xs.filter }, include: ['b'] };
    const got = await resolveSelectionItems(songs(), fromActure);
    expect(got.items.map((i) => i.id)).toEqual(['a', 'c', 'b']);
    const ids = await resolveSelectionIds(songs(), fromActure);
    expect(ids.ids).toEqual(['a', 'c', 'b']);
  });
});
