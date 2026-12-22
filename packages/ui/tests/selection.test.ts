/**
 * The selection slice on core `Selection` (i2mint/zodal#155): toggle, range from an anchor, all
 * shown, all matching with exceptions, select mode, and `rowSelection` as a derived projection.
 */
import { describe, it, expect } from 'vitest';
import { z } from 'zod';
import { defineCollection } from '@zodal/core';
import { createCollectionStore } from '../src/state/store.js';
import * as sel from '../src/state/selection.js';

const Song = z.object({ id: z.string(), title: z.string(), genre: z.string() });
type Song = z.infer<typeof Song>;
const songs: Song[] = [
  { id: 's1', title: 'Blue', genre: 'jazz' },
  { id: 's2', title: 'Red', genre: 'rock' },
  { id: 's3', title: 'Green', genre: 'jazz' },
  { id: 's4', title: 'Gold', genre: 'jazz' },
  { id: 's5', title: 'Grey', genre: 'rock' },
];
const jazz = { filter: { field: 'genre', operator: 'eq' as const, value: 'jazz' } };

const setup = () => {
  const store = createCollectionStore<Song>(defineCollection(Song));
  return { store, state: store.actions.setItems(store.initialState, songs) };
};

describe('selection in createCollectionStore', () => {
  it('toggles by key and sets the anchor', () => {
    const { store, state } = setup();
    const s = store.actions.toggleSelected(state, 's2');
    expect(s.selection).toEqual({ kind: 'ids', ids: ['s2'] });
    expect(s.selectionAnchor).toBe('s2');
    expect(s.rowSelection).toEqual({ s2: true });
  });

  it('shift-click selects the range from the anchor, in shown order; a second one re-draws from the same anchor', () => {
    const { store, state } = setup();
    let s = store.actions.toggleSelected(state, 's2');
    s = store.actions.selectRange(s, 's4');
    expect(store.selectors.getSelectedItems(s).map((x) => x.id)).toEqual(['s2', 's3', 's4']);
    expect(s.selectionAnchor).toBe('s2');
    // A range from an unselected anchor unselects.
    s = store.actions.toggleSelected(s, 's3'); // anchor s3, now unselected
    s = store.actions.selectRange(s, 's4');
    expect(store.selectors.getSelectedItems(s).map((x) => x.id)).toEqual(['s2']);
  });

  it('a range with no anchor toggles the item', () => {
    const { store, state } = setup();
    const s = store.actions.selectRange(state, 's3');
    expect(s.selection).toEqual({ kind: 'ids', ids: ['s3'] });
    expect(s.selectionAnchor).toBe('s3');
  });

  it('all matching: a query with exceptions, the header state, the count and the hidden count', () => {
    const { store, state } = setup();
    let s = store.actions.selectAllMatching(state, jazz, 3);
    expect(store.selectors.isAllMatching(s)).toBe(true);
    expect(s.rowSelection).toEqual({ s1: true, s3: true, s4: true });
    expect(store.selectors.getSelectionCheckState(s)).toBe('some');
    expect(store.selectors.getSelectedCount(s)).toBe(3);

    s = store.actions.toggleSelected(s, 's3'); // except this one
    s = store.actions.toggleSelected(s, 's2'); // and this one too
    expect(s.selection).toMatchObject({ kind: 'query', exclude: ['s3'], include: ['s2'] });
    expect(s.rowSelection).toEqual({ s1: true, s2: true, s4: true });
    expect(store.selectors.getSelectedCount(s)).toBe(3); // 3 matching - 1 + 1

    // Only s1 and s2 shown: two selected items are hidden.
    expect(store.selectors.getHiddenSelectedCount(s, ['s1', 's2'])).toBe(1);
    expect(store.selectors.getHiddenSelectedCount(s, ['s2', 's5'])).toBe(2);
    expect(store.selectors.getSelectionCheckState(s, ['s1', 's2'])).toBe('all');
  });

  it('all matching counts the whole result set (totalCount) when the provider pages', () => {
    const { store } = setup();
    let s = store.actions.setItems(store.initialState, songs.slice(0, 2), 340, { query: { search: 'g' } }); // the provider's page for 'g'
    s = store.actions.setGlobalFilter(s, 'g');
    s = store.actions.selectAllMatching(s);
    expect(s.selection).toEqual({ kind: 'query', query: { search: 'g' }, expectedCount: 340 });
    expect(store.selectors.getSelectedCount(s)).toBe(340);
  });

  it('all matching from column filters needs a toQuery (no silent wrong query)', () => {
    const { store, state } = setup();
    const s = store.actions.setColumnFilters(state, [{ id: 'genre', value: ['jazz'] }]);
    expect(() => store.actions.selectAllMatching(s)).toThrow(/toQuery/);
    const store2 = createCollectionStore<Song>(defineCollection(Song), {
      toQuery: (st) => ({ filter: { field: 'genre', operator: 'in', value: st.columnFilters[0]!.value as string[] } }),
    });
    const s2 = store2.actions.selectAllMatching(store2.actions.setColumnFilters(store2.actions.setItems(store2.initialState, songs), [{ id: 'genre', value: ['jazz'] }]));
    expect(s2.rowSelection).toEqual({ s1: true, s3: true, s4: true });
  });

  it('the selection survives a filter change and a new page of items', () => {
    const { store, state } = setup();
    let s = store.actions.toggleSelected(state, 's1');
    s = store.actions.setGlobalFilter(s, 'zzz');
    s = store.actions.setItems(s, songs.slice(2)); // s1 no longer loaded
    expect(s.selection).toEqual({ kind: 'ids', ids: ['s1'] });
    expect(s.rowSelection).toEqual({});
    expect(store.selectors.getHiddenSelectedCount(s)).toBe(1);
    s = store.actions.setItems(s, songs);
    expect(s.rowSelection).toEqual({ s1: true });
  });

  it('setRowSelection changes only the loaded rows', () => {
    const { store } = setup();
    let s = store.actions.setItems(store.initialState, songs.slice(0, 2));
    s = store.actions.setSelection(s, { kind: 'ids', ids: ['s5'] });
    s = store.actions.setRowSelection(s, { s1: true });
    expect(s.selection).toEqual({ kind: 'ids', ids: ['s5', 's1'] });
  });

  it('select all shown keeps what is selected elsewhere; the header box reads all', () => {
    const { store, state } = setup();
    let s = store.actions.setSelection(state, { kind: 'ids', ids: ['x9'] });
    s = store.actions.selectAllShown(s, ['s1', 's2']);
    expect(s.selection).toEqual({ kind: 'ids', ids: ['x9', 's1', 's2'] });
    expect(store.selectors.getSelectionCheckState(s, ['s1', 's2'])).toBe('all');
    expect(store.selectors.getSelectionCheckState(s)).toBe('some');
    expect(store.selectors.getSelectionCheckState(state)).toBe('none');
  });

  it('select mode: entering keeps the selection, leaving clears it', () => {
    const { store, state } = setup();
    let s = store.actions.setSelectMode(state, true);
    s = store.actions.toggleSelected(s, 's1');
    expect(s.selectMode).toBe(true);
    s = store.actions.setSelectMode(s, false);
    expect(s.selectMode).toBe(false);
    expect(store.selectors.hasSelection(s)).toBe(false);
    expect(s.rowSelection).toEqual({});
  });

  it('keys items by the collection key, or by a key option', () => {
    const Track = z.object({ path: z.string(), title: z.string() });
    const tracks = [{ path: 'a.mp3', title: 'A' }, { path: 'b.mp3', title: 'B' }];
    const byIdField = createCollectionStore<z.infer<typeof Track>>(defineCollection(Track, { idField: 'path' }));
    let s = byIdField.actions.selectAll(byIdField.actions.setItems(byIdField.initialState, tracks));
    expect(s.rowSelection).toEqual({ 'a.mp3': true, 'b.mp3': true });

    const byOption = createCollectionStore<z.infer<typeof Track>>(defineCollection(Track), { key: (t) => t.title });
    s = byOption.actions.toggleSelected(byOption.actions.setItems(byOption.initialState, tracks), 'B');
    expect(byOption.selectors.getSelectedItems(s)).toEqual([tracks[1]]);
  });
});

describe('selection functions', () => {
  it('fromRowSelection unselects a shown row that the record leaves out', () => {
    const s0 = sel.setSelection(sel.initialSelectionState(), { kind: 'ids', ids: ['a', 'b'] });
    const s = sel.fromRowSelection(s0, { b: true }, { shown: ['a', 'b'] });
    expect(s.selection).toEqual({ kind: 'ids', ids: ['b'] });
  });

  it('a query selection without matches is refused with a hint (the core rule)', () => {
    const s0 = sel.selectAllMatching(sel.initialSelectionState(), jazz);
    expect(() => sel.toggleSelected(s0, 's1')).toThrow(/queryMatcher/);
  });

  it('selectedCount of a query with no expected count falls back to the total, then to the shown matches', () => {
    const s = sel.selectAllMatching(sel.initialSelectionState(), jazz);
    const matches = (id: string) => id === 'a';
    expect(sel.selectedCount(s, { shown: ['a', 'b'], matches, total: 12 })).toBe(12);
    expect(sel.selectedCount(s, { shown: ['a', 'b'], matches })).toBe(1);
  });
});

describe('selection: review fixes', () => {
  it('rows a provider returned for the very query selected count as matching (a server search the browser cannot redo)', () => {
    const { store } = setup();
    // The server's fuzzy search for 'g' returned Blue and Red: the core evaluator would match neither.
    let s = store.actions.setItems(store.initialState, songs.slice(0, 2), 340, { query: { search: 'g' } });
    s = store.actions.setGlobalFilter(s, 'g');
    s = store.actions.selectAllMatching(s);
    expect(s.rowSelection).toEqual({ s1: true, s2: true });
    expect(store.selectors.getSelectionCheckState(s)).toBe('all');
    expect(store.selectors.getSelectedCount(s)).toBe(340);
    s = store.actions.toggleSelected(s, 's1');
    expect(store.selectors.getSelectedCount(s)).toBe(339);

    // The search changes: the new rows answer another query, so the old selection is evaluated, not assumed.
    s = store.actions.setGlobalFilter(s, 'zz');
    s = store.actions.setItems(s, songs.slice(2, 4), 2, { query: { search: 'zz' } });
    expect(s.rowSelection).toEqual({ s3: true, s4: true }); // Green, Gold: the core evaluator matches 'g'
    s = store.actions.setItems(s, [songs[1]!], 1, { query: { search: 'zz' } });
    expect(s.rowSelection).toEqual({}); // Red does not contain 'g'
  });

  it('the provider\'s answer is plain state: a second store over the same state reads it too', () => {
    const one = createCollectionStore<Song>(defineCollection(Song));
    let s = one.actions.setItems(one.initialState, songs.slice(0, 2), 2, { query: { search: 'fuzzy' } });
    s = one.actions.selectAllMatching(s, { search: 'fuzzy' });
    const two = createCollectionStore<Song>(defineCollection(Song));
    const copy = JSON.parse(JSON.stringify(s));
    expect(two.selectors.getSelectedItems(copy).map((x) => x.id)).toEqual(['s1', 's2']);
    expect(two.selectors.getSelectionCheckState(copy)).toBe('all');
  });

  it('an explicit query equal to the answered one gets the provider\'s count', () => {
    const { store } = setup();
    let s = store.actions.setItems(store.initialState, songs.slice(0, 2), 300, { query: { search: 'a' } });
    s = store.actions.selectAllMatching(s, { search: 'a' });
    expect(s.selection).toMatchObject({ expectedCount: 300 });
    expect(store.selectors.getSelectedCount(s)).toBe(300);
    expect(store.selectors.getHiddenSelectedCount(s)).toBe(298);
  });

  it('a local edit of an answered row leaves the count, and a non-matching new row does not join it', () => {
    const { store } = setup();
    let s = store.actions.setItems(store.initialState, songs.slice(0, 2), 40, { query: { search: 'fuzzy' } });
    s = store.actions.setSelection(s, { kind: 'query', query: { search: 'fuzzy' } }); // no count, e.g. from the URL
    expect(store.selectors.getSelectedCount(s)).toBe(40);
    s = store.actions.replaceItems(s, [...s.items, { id: 's9', title: 'New', genre: 'pop' }], 41);
    expect(store.selectors.getSelectedCount(s)).toBe(40);
    expect(s.rowSelection).toEqual({ s1: true, s2: true });
  });

  it('a filter operator the browser does not know matches nothing locally (never everything)', () => {
    const { store } = setup();
    for (const filter of [{ field: 'title', operator: 'fullText', value: 'x' }, { operator: 'eq', value: 'x' }, { not: undefined }, { and: [undefined] }]) {
      const query = { filter } as never;
      let s = store.actions.setItems(store.initialState, songs.slice(0, 1), 1, { query });
      s = store.actions.selectAllMatching(s, query);
      s = store.actions.replaceItems(s, [...s.items, songs[1]!]);
      expect(s.rowSelection, JSON.stringify(filter)).toEqual({ s1: true });
    }
  });

  it('a custom evaluator runs only for rows the provider did not vouch for', () => {
    const store = createCollectionStore<Song>(defineCollection(Song), { evaluate: () => { throw new Error('server-only search'); } });
    let s = store.actions.setItems(store.initialState, songs.slice(0, 2), 2, { query: { search: 'fuzzy' } });
    s = store.actions.selectAllMatching(s, { search: 'fuzzy' });
    expect(s.rowSelection).toEqual({ s1: true, s2: true });
  });

  it('a client-side search: "all matching" counts what matches, not every loaded item', () => {
    const { store, state } = setup(); // 5 songs loaded, no provider query recorded
    let s = store.actions.setGlobalFilter(state, 'gr'); // Green, Grey
    s = store.actions.selectAllMatching(s);
    expect(s.selection).toEqual({ kind: 'query', query: { search: 'gr' } });
    expect(store.selectors.getSelectedCount(s)).toBe(2);
    expect(store.selectors.getHiddenSelectedCount(s)).toBe(0);
  });

  it('a row the provider returned stays its answer while shown, even edited here; a row made here is evaluated', () => {
    const { store } = setup();
    let s = store.actions.setItems(store.initialState, songs.slice(0, 2), 2, { query: { search: 'fuzzy' } });
    s = store.actions.setGlobalFilter(s, 'fuzzy');
    s = store.actions.selectAllMatching(s);
    expect(s.rowSelection).toEqual({ s1: true, s2: true });
    s = store.actions.replaceItems(s, [{ ...songs[0]!, title: 'Changed' }, songs[1]!, { id: 's9', title: 'New', genre: 'pop' }]);
    expect(s.rowSelection).toEqual({ s1: true, s2: true });
    expect(store.selectors.getSelectedCount(s)).toBe(2);
  });

  it('the count shown is live: a row removed leaves it, and comes back with it (an undone delete)', () => {
    const { store } = setup();
    let s = store.actions.setItems(store.initialState, songs.slice(0, 3), 100, { query: { search: 'fuzzy' } });
    s = store.actions.selectAllMatching(s, { search: 'fuzzy' });
    expect(s.selection).toMatchObject({ expectedCount: 100 });
    const without = store.actions.replaceItems(s, [songs[0]!, songs[2]!]);
    expect(store.selectors.getSelectedCount(without)).toBe(99);
    const back = store.actions.replaceItems(without, songs.slice(0, 3));
    expect(back.rowSelection).toEqual({ s1: true, s2: true, s3: true });
    expect(store.selectors.getSelectedCount(back)).toBe(100);
  });

  it('keyless rows are never vouched for, and duplicate keys count once', () => {
    const keyless = createCollectionStore<{ title: string }>(defineCollection(z.object({ title: z.string() })), { key: () => undefined });
    let s = keyless.actions.setItems(keyless.initialState, [{ title: 'a' }, { title: 'b' }], 10, { query: { search: 'fuzzy' } });
    expect(s.itemsAnswer?.rows).toEqual({});
    const { store } = setup();
    s = store.actions.setItems(store.initialState, [songs[0]!, songs[0]!], 2, { query: { search: 'x' } }) as never;
    expect(Object.keys((s as any).itemsAnswer.rows)).toEqual(['s1']);
  });

  it('a row the provider returned leaves the selection when an edit here takes it out of the filter', () => {
    const { store } = setup();
    let s = store.actions.setItems(store.initialState, songs.filter((x) => x.genre === 'jazz'), 3, { query: jazz });
    s = store.actions.selectAllMatching(s, jazz);
    s = store.actions.replaceItems(s, s.items.map((x) => (x.id === 's1' ? { ...x, genre: 'rock' } : x)));
    expect(s.rowSelection).toEqual({ s3: true, s4: true });
    expect(store.selectors.getSelectedCount(s)).toBe(2);
  });

  it('rows the provider returned stay matches though the browser would judge them otherwise, until edited', () => {
    const { store } = setup();
    const wide = { filter: { field: 'genre', operator: 'eq' as const, value: 'Jazz' } }; // the provider compares case-insensitively
    let s = store.actions.setItems(store.initialState, songs.filter((x) => x.genre === 'jazz'), 3, { query: wide });
    s = store.actions.selectAllMatching(s, wide);
    expect(s.rowSelection).toEqual({ s1: true, s3: true, s4: true });
    expect(store.selectors.getSelectedCount(s)).toBe(3);
    // The browser's filter did not pass these rows as returned: it cannot judge an edit to them either.
    s = store.actions.replaceItems(s, s.items.map((x) => (x.id === 's1' ? { ...x } : x.id === 's3' ? { ...x, genre: 'rock' } : x)));
    expect(s.rowSelection).toEqual({ s1: true, s3: true, s4: true });
    // Where it did (the same filter, case and all), an edit out of it leaves.
    let t = store.actions.setItems(store.initialState, songs.filter((x) => x.genre === 'jazz'), 3, { query: jazz });
    t = store.actions.selectAllMatching(t, jazz);
    t = store.actions.replaceItems(t, t.items.map((x) => (x.id === 's3' ? { ...x, genre: 'rock' } : { ...x })));
    expect(t.rowSelection).toEqual({ s1: true, s4: true });
    expect(store.selectors.getSelectedCount(t)).toBe(2);
  });

  it('an unticked row, deleted, is counted once, before and after the next fetch', () => {
    const { store } = setup();
    let s = store.actions.setItems(store.initialState, songs, 5, { query: {} });
    s = store.actions.selectAllMatching(s, {});
    s = store.actions.toggleSelected(s, 's2');
    s = store.actions.syncSelection(store.actions.replaceItems(s, songs.filter((x) => x.id !== 's2')), ['s2']);
    expect(store.selectors.getSelectedCount(s)).toBe(4);
    s = store.actions.setItems(s, songs.filter((x) => x.id !== 's2'), 4, { query: {} });
    expect(store.selectors.getSelectedCount(s)).toBe(4);
  });

  it('an edit to a row the browser reads differently keeps it ticked and counted', () => {
    const { store } = setup();
    const wide = { filter: { field: 'genre', operator: 'eq' as const, value: 'Jazz' } }; // the provider ignores case
    let s = store.actions.setItems(store.initialState, songs.filter((x) => x.genre === 'jazz'), 3, { query: wide });
    s = store.actions.selectAllMatching(s, wide);
    s = store.actions.replaceItems(s, s.items.map((x) => (x.id === 's1' ? { ...x, title: 'Renamed' } : x)));
    expect(s.rowSelection).toEqual({ s1: true, s3: true, s4: true });
    expect(store.selectors.getSelectedCount(s)).toBe(3);
  });

  it('exceptions count while they are exceptions, also after the next fetch', () => {
    const { store } = setup();
    const jazzRows = (rows: Song[]) => rows.filter((x) => x.genre === 'jazz');
    // An unticked row edited out of the filter, then fetched again: 2 selected (s3, s4).
    let s = store.actions.setItems(store.initialState, jazzRows(songs), 3, { query: jazz });
    s = store.actions.selectAllMatching(s, jazz);
    s = store.actions.toggleSelected(s, 's1');
    const edited = songs.map((x) => (x.id === 's1' ? { ...x, genre: 'rock' } : x));
    s = store.actions.setItems(s, jazzRows(edited), 2, { query: jazz });
    expect(store.selectors.getSelectedCount(s)).toBe(2);
    // A ticked row outside the filter edited into it, then fetched again: 4 selected, not 5.
    let t = store.actions.setItems(store.initialState, jazzRows(songs), 3, { query: jazz });
    t = store.actions.selectAllMatching(t, jazz);
    t = store.actions.toggleSelected(t, 's2'); // ticked from elsewhere (a search, a link): not loaded
    expect(store.selectors.getSelectedCount(t)).toBe(4);
    const moved = songs.map((x) => (x.id === 's2' ? { ...x, genre: 'jazz' } : x));
    t = store.actions.setItems(t, jazzRows(moved), 4, { query: jazz });
    expect(store.selectors.getSelectedCount(t)).toBe(4);
  });

  it("an id such as '__proto__' is a row like any other", () => {
    const store = createCollectionStore<Song>(defineCollection(Song));
    const rows: Song[] = [{ id: '__proto__', title: 'P', genre: 'jazz' }, { id: 'a', title: 'A', genre: 'jazz' }];
    let s = store.actions.setItems(store.initialState, rows, 2, { query: jazz });
    s = store.actions.selectAllMatching(s, jazz);
    expect(store.selectors.getSelectedCount(s)).toBe(2);
    const back = JSON.parse(JSON.stringify(s));
    expect(store.selectors.getSelectedCount(store.actions.replaceItems(back, back.items))).toBe(2);
  });

  it('an unticked row edited out of the filter is not subtracted twice', () => {
    const { store } = setup();
    let s = store.actions.setItems(store.initialState, songs.filter((x) => x.genre === 'jazz'), 3, { query: jazz });
    s = store.actions.selectAllMatching(s, jazz);
    s = store.actions.toggleSelected(s, 's1');
    s = store.actions.replaceItems(s, s.items.map((x) => (x.id === 's1' ? { ...x, genre: 'rock' } : x)));
    expect(store.selectors.getSelectedCount(s)).toBe(2);
  });

  it('a removed row that was excluded is not subtracted twice', () => {
    const { store } = setup();
    let s = store.actions.setItems(store.initialState, songs, 5, { query: {} });
    s = store.actions.selectAllMatching(s, {});
    s = store.actions.toggleSelected(s, 's2');
    expect(store.selectors.getSelectedCount(s)).toBe(4);
    s = store.actions.syncSelection(store.actions.replaceItems(s, songs.filter((x) => x.id !== 's2')), ['s2']);
    expect(store.selectors.getSelectedCount(s)).toBe(4);
  });

  it('keyless rows the provider returned are not counted again', () => {
    type Row = { slug?: string; title: string };
    const rows: Row[] = [{ slug: 'a', title: 'x' }, { title: 'y' }, { title: 'z' }];
    const keyed = createCollectionStore<Row>(defineCollection(z.object({ slug: z.string().optional(), title: z.string() })), { key: (r) => r.slug });
    let s = keyed.actions.setItems(keyed.initialState, rows, 340, { query: {} });
    s = keyed.actions.selectAllMatching(s, {});
    expect(keyed.selectors.getSelectedCount(s)).toBe(340);
  });

  it('a malformed filter matches nothing locally instead of throwing', () => {
    const { store, state } = setup();
    const s = store.actions.selectAllMatching(state, { filter: { and: undefined } } as never);
    expect(s.rowSelection).toEqual({});
  });


  it('a query passed in gets no borrowed count: the count is what it matches', () => {
    const { store } = setup();
    let s = store.actions.setItems(store.initialState, songs, 1000);
    s = store.actions.selectAllMatching(s, jazz);
    expect(s.selection).toEqual({ kind: 'query', query: jazz });
    expect(store.selectors.getSelectedCount(s)).toBe(3);
  });

  it('a checkbox click through setRowSelection sets the anchor of the next shift-click', () => {
    const { store, state } = setup();
    let s = store.actions.setRowSelection(state, { s1: true });
    expect(s.selectionAnchor).toBe('s1');
    s = store.actions.selectRange(s, 's3');
    expect(store.selectors.getSelectedItems(s).map((x) => x.id)).toEqual(['s1', 's2', 's3']);
  });

  it("setRowSelection takes TanStack's updater function", () => {
    const { store, state } = setup();
    let s = store.actions.toggleSelected(state, 's1');
    s = store.actions.setRowSelection(s, (old) => ({ ...old, s2: true }));
    expect(s.selection).toEqual({ kind: 'ids', ids: ['s1', 's2'] });
  });

  it('unselectAllShown keeps what is selected off the shown rows', () => {
    const { store, state } = setup();
    let s = store.actions.setSelection(state, { kind: 'ids', ids: ['s1', 's2', 'x9'] });
    s = store.actions.unselectAllShown(s);
    expect(s.selection).toEqual({ kind: 'ids', ids: ['x9'] });
  });

  it('items without a key are selected by row position, not all at once', () => {
    const Note = z.object({ text: z.string() });
    const store = createCollectionStore<{ text: string }>(defineCollection(Note), { key: () => undefined });
    let s = store.actions.setItems(store.initialState, [{ text: 'a' }, { text: 'b' }]);
    s = store.actions.toggleSelected(s, '#1');
    expect(store.selectors.getSelectedItems(s)).toEqual([{ text: 'b' }]);
  });

  it('selecting 10 000 shown items selects them all', () => {
    const many = Array.from({ length: 10_000 }, (_, i) => ({ id: `n${i}`, title: `t${i}`, genre: 'x' }));
    const store = createCollectionStore<Song>(defineCollection(Song));
    let s = store.actions.setItems(store.initialState, many);
    s = store.actions.selectAllShown(s);
    expect(store.selectors.getSelectedCount(s)).toBe(10_000);
    expect(Object.keys(s.rowSelection)).toHaveLength(10_000);
  });
});
