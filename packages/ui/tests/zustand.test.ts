import { describe, it, expect } from 'vitest';
import { z } from 'zod';
import { defineCollection } from '@zodal/core';
import { createInMemoryProvider, resolveSelectionIds } from '@zodal/store';
import { createZustandStoreSlice } from '../src/state/zustand.js';

const TestSchema = z.object({
  id: z.string(),
  name: z.string(),
  status: z.enum(['active', 'inactive']),
  priority: z.number(),
});

type TestItem = z.infer<typeof TestSchema>;

const sampleData: TestItem[] = [
  { id: '1', name: 'Alpha', status: 'active', priority: 3 },
  { id: '2', name: 'Beta', status: 'inactive', priority: 1 },
  { id: '3', name: 'Gamma', status: 'active', priority: 5 },
];

/** Minimal Zustand-like mock for testing the slice pattern */
function createMockStore<T>(initializer: (set: any, get: any) => T): { getState: () => T } {
  let state: T;
  const set = (fn: (s: T) => T) => { state = fn(state); };
  const get = () => state;
  state = initializer(set, get);
  return { getState: () => state };
}

describe('createZustandStoreSlice', () => {
  it('returns a function (StateCreator pattern)', () => {
    const collection = defineCollection(TestSchema);
    const slice = createZustandStoreSlice(collection);
    expect(typeof slice).toBe('function');
  });

  it('initializer produces state with bound actions', () => {
    const collection = defineCollection(TestSchema);
    const store = createMockStore(createZustandStoreSlice<TestItem>(collection));
    const state = store.getState();

    expect(state.items).toEqual([]);
    expect(state.totalCount).toBe(0);
    expect(typeof state.setItems).toBe('function');
    expect(typeof state.setSorting).toBe('function');
    expect(typeof state.clearSelection).toBe('function');
  });

  it('bound actions mutate state', () => {
    const collection = defineCollection(TestSchema);
    const store = createMockStore(createZustandStoreSlice<TestItem>(collection));

    store.getState().setItems(sampleData, 3);
    expect(store.getState().items).toHaveLength(3);
    expect(store.getState().totalCount).toBe(3);

    store.getState().setSorting([{ id: 'name', desc: false }]);
    expect(store.getState().sorting).toEqual([{ id: 'name', desc: false }]);

    store.getState().setGlobalFilter('alpha');
    expect(store.getState().globalFilter).toBe('alpha');
    expect(store.getState().pagination.pageIndex).toBe(0); // reset on filter

    store.getState().setRowSelection({ '1': true, '3': true }); // keyed by item key
    expect(store.getState().rowSelection).toEqual({ '1': true, '3': true });

    store.getState().clearSelection();
    expect(store.getState().rowSelection).toEqual({});
  });

  it('selectAll selects all current items', () => {
    const collection = defineCollection(TestSchema);
    const store = createMockStore(createZustandStoreSlice<TestItem>(collection));

    store.getState().setItems(sampleData, 3);
    store.getState().selectAll();
    expect(store.getState().rowSelection).toEqual({ '1': true, '2': true, '3': true });
  });

  it('reset preserves items but clears UI state', () => {
    const collection = defineCollection(TestSchema);
    const store = createMockStore(createZustandStoreSlice<TestItem>(collection));

    store.getState().setItems(sampleData, 3);
    store.getState().setSorting([{ id: 'name', desc: true }]);
    store.getState().setGlobalFilter('test');
    store.getState().setRowSelection({ '0': true });

    store.getState().reset();
    expect(store.getState().items).toHaveLength(3); // preserved
    expect(store.getState().sorting).toEqual([]); // reset
    expect(store.getState().globalFilter).toBe(''); // reset
    expect(store.getState().rowSelection).toEqual({}); // reset
  });

  it('fetchData is available when provider is supplied', () => {
    const collection = defineCollection(TestSchema);
    const provider = createInMemoryProvider(sampleData);
    const store = createMockStore(createZustandStoreSlice<TestItem>(collection, provider));

    expect(typeof store.getState().fetchData).toBe('function');
  });

  it('fetchData is absent when no provider', () => {
    const collection = defineCollection(TestSchema);
    const store = createMockStore(createZustandStoreSlice<TestItem>(collection));

    expect(store.getState().fetchData).toBeUndefined();
  });

  it('fetchData loads data from provider', async () => {
    const collection = defineCollection(TestSchema);
    const provider = createInMemoryProvider(sampleData);
    const store = createMockStore(createZustandStoreSlice<TestItem>(collection, provider));

    await store.getState().fetchData!();

    expect(store.getState().items).toHaveLength(3);
    expect(store.getState().totalCount).toBe(3);
    expect(store.getState().loading).toBe(false);
    expect(store.getState().error).toBeNull();
  });

  it('fetchData handles errors', async () => {
    const collection = defineCollection(TestSchema);
    const badProvider = {
      async getList() { throw new Error('Network error'); },
      async getOne() { throw new Error(''); },
      async create() { throw new Error(''); },
      async update() { throw new Error(''); },
      async updateMany() { throw new Error(''); },
      async delete() { throw new Error(''); },
      async deleteMany() { throw new Error(''); },
    } as any;
    const store = createMockStore(createZustandStoreSlice<TestItem>(collection, badProvider));

    await store.getState().fetchData!();

    expect(store.getState().loading).toBe(false);
    expect(store.getState().error).toBe('Network error');
  });
});

describe('createZustandStoreSlice: selection', () => {
  /** A zustand-like store: `set` merges what the function returns. */
  function mergingStore<S>(init: (set: any, get: any) => S) {
    let state: S;
    const set = (fn: (s: S) => Partial<S>) => { state = { ...state, ...fn(state) }; };
    const get = () => state;
    state = init(set, get);
    return { getState: () => state };
  }

  it('binds the selection actions, and passes the store options through', () => {
    const store = mergingStore(createZustandStoreSlice<TestItem>(defineCollection(TestSchema), undefined, { key: (x) => x.name }));
    store.getState().setItems(sampleData, 3);
    store.getState().toggleSelected('Alpha');
    store.getState().selectRange('Gamma');
    expect(store.getState().rowSelection).toEqual({ Alpha: true, Beta: true, Gamma: true });
    store.getState().selectAllMatching({ filter: { field: 'status', operator: 'eq', value: 'active' } });
    expect(store.getState().rowSelection).toEqual({ Alpha: true, Gamma: true });
    store.getState().setSelectMode(true);
    store.getState().setSelectMode(false);
    expect(store.getState().rowSelection).toEqual({});
  });

  it('an optimistic update re-derives rowSelection; a delete drops the id from the selection', async () => {
    const provider = createInMemoryProvider(sampleData.map((x) => ({ ...x })), { idField: 'id' });
    const store = mergingStore(createZustandStoreSlice<TestItem>(defineCollection(TestSchema), provider, { mode: 'optimistic' }));
    await store.getState().fetchData!();
    store.getState().selectAllMatching({ filter: { field: 'status', operator: 'eq', value: 'active' } });
    expect(store.getState().rowSelection).toEqual({ '1': true, '3': true });
    await store.getState().updateItem!('1', { status: 'inactive' });
    expect(store.getState().rowSelection).toEqual({ '3': true });

    store.getState().setSelection({ kind: 'ids', ids: ['2', '3'] });
    await store.getState().deleteItem!('2');
    expect(store.getState().selection).toEqual({ kind: 'ids', ids: ['3'] });
  });

  it('a delete forgets the item by the store key, not the provider id', async () => {
    const provider = createInMemoryProvider(sampleData.map((x) => ({ ...x })), { idField: 'id' });
    const store = mergingStore(createZustandStoreSlice<TestItem>(defineCollection(TestSchema), provider, { key: (x) => x.name }));
    await store.getState().fetchData!();
    store.getState().toggleSelected('Alpha');
    await store.getState().deleteItem!('1');
    expect(store.getState().selection).toEqual({ kind: 'ids', ids: [] });
  });

  it('an undone delete stays selected though its page is no longer loaded; a delete that commits, by a retry too, does not', async () => {
    const provider = createInMemoryProvider(sampleData.map((x) => ({ ...x })), { idField: 'id' });
    const seen: any[] = [];
    let fail = false;
    const remove = provider.delete;
    provider.delete = (id) => (fail ? Promise.reject(new Error('offline')) : remove(id));
    const store = mergingStore(createZustandStoreSlice<TestItem>(defineCollection(TestSchema), provider, { key: (x) => x.name, mode: 'undoable', undoSeconds: 60, onFeedback: (f) => seen.push(f) }));
    await store.getState().fetchData!();
    store.getState().setSelection({ kind: 'ids', ids: ['Alpha', 'Beta'] });

    const undone = store.getState().deleteItem!('1');
    store.getState().setPagination({ pageIndex: 1, pageSize: 2 });
    await store.getState().fetchData!(); // page 2: neither is loaded
    expect(seen.at(-1).undo()).toBe(true);
    store.getState().setItems([sampleData[2]!], 3); // the page is drawn again before the undo settles
    await undone;
    expect(store.getState().selection).toEqual({ kind: 'ids', ids: ['Alpha', 'Beta'] });

    store.getState().setPagination({ pageIndex: 0, pageSize: 3 });
    await store.getState().fetchData!();
    fail = true;
    const failed = store.getState().deleteItem!('2');
    await store.getState().flushMutations!();
    await expect(failed).rejects.toThrow('offline');
    expect(store.getState().selection).toEqual({ kind: 'ids', ids: ['Alpha', 'Beta'] });
    fail = false;
    await seen.at(-1).retry();
    expect(store.getState().selection).toEqual({ kind: 'ids', ids: ['Alpha'] });
  });

  it('an id used again: the item that went leaves the selection, not the one that took its id', async () => {
    const make = async () => {
      const provider = createInMemoryProvider(sampleData.map((x) => ({ ...x })), { idField: 'id' });
      const seen: any[] = [];
      const store = mergingStore(createZustandStoreSlice<TestItem>(defineCollection(TestSchema), provider, { key: (x) => x.name, mode: 'undoable', undoSeconds: 60, onFeedback: (f) => seen.push(f) }));
      await store.getState().fetchData!();
      return { state: () => store.getState(), seen };
    };
    const reused = await make();
    reused.state().setSelection({ kind: 'ids', ids: ['Alpha', 'Beta', 'New'] });
    void reused.state().deleteItem!('1');
    void reused.state().createItem!({ id: '1', name: 'New', status: 'active', priority: 1 });
    await reused.state().flushMutations!();
    expect(reused.state().selection).toEqual({ kind: 'ids', ids: ['Beta', 'New'] });

    const undone = await make();
    undone.state().setSelection({ kind: 'ids', ids: ['Alpha', 'Beta'] });
    void undone.state().createItem!({ id: '1', name: 'Again', status: 'active', priority: 1 }); // `1` is there already
    undone.seen[0].undo();
    expect(undone.state().selection).toEqual({ kind: 'ids', ids: ['Alpha', 'Beta'] });

    const renamed = await make();
    void renamed.state().createItem!({ id: '9', name: 'X', status: 'active', priority: 1 });
    void renamed.state().updateItem!('9', { name: 'Y' });
    renamed.state().setSelection({ kind: 'ids', ids: ['Beta', 'Y'] });
    renamed.seen[0].undo();
    expect(renamed.state().selection).toEqual({ kind: 'ids', ids: ['Beta'] });
  });

  it('an item no longer shown is still the one its open mutations noted', async () => {
    const make = async (mode: 'optimistic' | 'undoable') => {
      const provider = createInMemoryProvider(sampleData.map((x) => ({ ...x })), { idField: 'id' });
      const seen: any[] = [];
      const store = mergingStore(createZustandStoreSlice<TestItem>(defineCollection(TestSchema), provider, { key: (x) => x.name, mode, undoSeconds: 60, onFeedback: (f) => seen.push(f) }));
      await store.getState().fetchData!();
      return { provider, seen, state: () => store.getState(), select: (...ids: string[]) => store.getState().setSelection({ kind: 'ids', ids }) };
    };
    const beta = { kind: 'ids', ids: ['Beta'] };
    const created = { id: '9', name: 'X', status: 'active', priority: 1 } as const;

    // Deleted twice, the first time in vain.
    const twice = await make('optimistic');
    const remove = twice.provider.delete;
    let calls = 0;
    twice.provider.delete = async (id) => (calls++ ? remove(id) : Promise.reject(new Error('offline')));
    twice.select('Alpha', 'Beta');
    await Promise.allSettled([twice.state().deleteItem!('1'), twice.state().deleteItem!('1')]);
    expect(twice.state().selection).toEqual(beta);

    const undoneFirst = await make('undoable');
    undoneFirst.select('Alpha', 'Beta');
    void undoneFirst.state().deleteItem!('1');
    void undoneFirst.state().deleteItem!('1');
    undoneFirst.seen[0].undo();
    await undoneFirst.state().flushMutations!();
    expect(undoneFirst.state().selection).toEqual(beta);

    // A create undone while a delete of the same item waits.
    const both = await make('undoable');
    void both.state().createItem!({ ...created });
    both.select('Beta', 'X');
    void both.state().deleteItem!('9');
    both.seen[0].undo();
    expect(both.state().selection).toEqual(beta);

    // A create, undone, of an id whose former item is being deleted.
    const reused = await make('undoable');
    void reused.state().deleteItem!('1');
    void reused.state().createItem!({ ...created, id: '1' });
    reused.select('Beta', 'X');
    reused.seen[1].undo();
    expect(reused.state().selection).toEqual(beta);

    // Created anew after a failed create, or a failed delete of an item that is gone since: undone, it leaves.
    for (const [id, name] of [['9', 'X'], ['1', 'Alpha']] as const) {
      const again = await make('undoable');
      const [create, removeIt] = [again.provider.create, again.provider.delete];
      again.provider.create = () => Promise.reject(new Error('offline'));
      again.provider.delete = () => Promise.reject(new Error('offline'));
      if (id === '9') void again.state().createItem!({ ...created }).catch(() => {});
      else void again.state().deleteItem!(id).catch(() => {});
      await again.state().flushMutations!();
      expect(again.seen.at(-1).kind).toBe('failed');
      again.provider.create = create;
      again.provider.delete = removeIt;
      if (id === '1') again.state().setItems(sampleData.slice(1).map((x) => ({ ...x })));
      again.select('Beta');
      void again.state().createItem!({ ...created, id, name });
      again.select('Beta', name);
      again.seen.at(-1).undo();
      expect(again.state().selection, name).toEqual(beta);
    }

    // A failed delete, asked for again by a new call when another page is loaded.
    const paged = await make('optimistic');
    const really = paged.provider.delete;
    paged.provider.delete = () => Promise.reject(new Error('offline'));
    paged.select('Alpha', 'Beta');
    await paged.state().deleteItem!('1').catch(() => {});
    paged.state().setItems(sampleData.slice(1).map((x) => ({ ...x })));
    paged.provider.delete = really;
    await paged.state().deleteItem!('1');
    expect(paged.state().selection).toEqual(beta);
  });

  describe('a create and the selection (#185)', () => {
    const item = { name: 'New', status: 'active', priority: 1 } as const;
    const make = async (mode: 'optimistic' | 'undoable', options: object = {}) => {
      const inner = createInMemoryProvider(sampleData.map((x) => ({ ...x })), { idField: 'id' });
      const seen: any[] = [];
      let next = 0;
      const provider = { ...inner, create: async (data: Partial<TestItem>) => inner.create({ ...data, id: `stored-${++next}` }) };
      const store = mergingStore(createZustandStoreSlice<TestItem>(defineCollection(TestSchema), provider, { mode, undoSeconds: 60, newId: () => 'tmp', onFeedback: (f) => seen.push(f), ...options }));
      await store.getState().fetchData!();
      return { inner, provider, seen, state: () => store.getState(), select: (...ids: string[]) => store.getState().setSelection({ kind: 'ids', ids }) };
    };
    const ids = (...list: string[]) => ({ kind: 'ids', ids: list });

    it('a created item stays selected, and the anchor, under the id it was stored with', async () => {
      const { state, select } = await make('optimistic');
      const created = state().createItem!({ ...item });
      select('1');
      state().toggleSelected('tmp');
      await created;
      expect(state()).toMatchObject({ selection: ids('1', 'stored-1'), selectionAnchor: 'stored-1', rowSelection: { '1': true, 'stored-1': true } });

      const all = await make('optimistic');
      all.state().selectAllMatching({});
      const second = all.state().createItem!({ ...item });
      all.state().toggleSelected('tmp');
      await second;
      expect(all.state().selection).toMatchObject({ kind: 'query', exclude: ['stored-1'] });
      expect(all.state().rowSelection).not.toHaveProperty('stored-1');
    });

    it('a refetch that brought the stored item before the answer does not show it twice', async () => {
      const { inner, provider, state, select } = await make('optimistic');
      let answer!: () => void;
      const held = new Promise<void>((done) => (answer = done));
      const create = provider.create;
      provider.create = async (data) => { const made = await create(data); await held; return made; };
      const created = state().createItem!({ ...item });
      select('tmp');
      await new Promise((r) => setTimeout(r));
      await state().fetchData!();
      answer();
      await created;
      const { total } = await inner.getList({});
      expect(state().items.map((x) => x.id)).toEqual([...sampleData.map((x) => x.id), 'stored-1']);
      expect(state()).toMatchObject({ totalCount: total, selection: ids('stored-1') });
    });

    it('an item whose create failed leaves the selection; one that had the id already keeps its row and its place', async () => {
      const { provider, state, select } = await make('optimistic');
      provider.create = () => Promise.reject(new Error('refused'));
      const created = state().createItem!({ ...item }).catch(() => {});
      select('1', 'tmp');
      await created;
      expect(state().selection).toEqual(ids('1'));
      await state().createItem!({ ...item, id: '1' }).catch(() => {});
      expect(state().items.map((x) => x.id)).toEqual(sampleData.map((x) => x.id));
      expect(state().selection).toEqual(ids('1'));
    });

    it('a create under the id of an item not shown leaves the tick of that item', async () => {
      const { provider, state, select } = await make('optimistic');
      state().setPagination({ pageIndex: 0, pageSize: 1 });
      await state().fetchData!();
      expect(state().items.map((x) => x.id)).toEqual(['1']);
      const create = provider.create;
      for (const answer of [() => Promise.reject(new Error('exists')), create]) {
        provider.create = answer;
        select('2');
        await state().createItem!({ ...item, id: '2' }).catch(() => {});
        expect(state().selection).toEqual(ids('2'));
        state().selectAllMatching({});
        state().setSelection({ ...state().selection, exclude: ['2'] } as never);
        await state().createItem!({ ...item, id: '2' }).catch(() => {});
        expect(state().selection).toMatchObject({ kind: 'query', exclude: ['2'] });
      }
    });

    it('a create that comes to nothing never ticks an item: not one that is gone, nor one unticked since', async () => {
      const gone = await make('optimistic');
      gone.select('1', '2');
      let refuse!: () => void;
      gone.provider.create = () => new Promise((_, reject) => (refuse = () => reject(new Error('refused'))));
      const removed = gone.state().deleteItem!('1');
      const created = gone.state().createItem!({ ...item, id: '1' }).catch(() => {});
      await removed;
      await new Promise((r) => setTimeout(r));
      refuse();
      await created;
      expect(gone.state().selection).toEqual(ids('2'));

      const cleared = await make('undoable');
      cleared.select('1', '2');
      void cleared.state().deleteItem!('1');
      void cleared.state().createItem!({ ...item, id: '1' });
      cleared.state().clearSelection();
      cleared.seen[1].undo();
      expect(cleared.state().selection).toEqual(ids());
    });

    it('with a key that is not the id, an answer that keeps the id moves no tick', async () => {
      const inner = createInMemoryProvider(sampleData.map((x) => ({ ...x })), { idField: 'id' });
      const store = mergingStore(createZustandStoreSlice<TestItem>(defineCollection(TestSchema), inner, { mode: 'undoable', undoSeconds: 60, key: (x) => x.name }));
      const state = () => store.getState();
      await state().fetchData!();
      void state().createItem!({ ...item, id: '9', name: 'X' });
      void state().updateItem!('9', { name: 'Y' });
      state().toggleSelected('Y');
      await state().flushMutations!();
      expect(state().items.at(-1)).toMatchObject({ id: '9', name: 'Y' });
      expect(state().selection).toEqual(ids('Y'));
    });

    it('a delete asked again forgets its own item, not a create that had its id meanwhile', async () => {
      const { inner, provider, state, select } = await make('optimistic');
      select('1');
      provider.delete = async () => { throw new Error('offline'); };
      await state().deleteItem!('1').catch(() => {});
      provider.delete = inner.delete;
      state().setPagination({ pageIndex: 1, pageSize: 1 });
      await state().fetchData!();
      await state().createItem!({ ...item, id: '1' });
      select('1', 'stored-1');
      await state().deleteItem!('1');
      expect(state().selection).toEqual(ids('stored-1'));
    });

    it('a tick made after the old item with that id is gone is the new one\'s', async () => {
      for (const isStored of [true, false]) {
        const { provider, state, select } = await make('optimistic');
        select('1');
        const create = provider.create;
        let answer!: () => void;
        const held = new Promise<void>((done) => (answer = done));
        provider.create = async (data) => { await held; if (!isStored) throw new Error('refused'); return create(data); };
        const removed = state().deleteItem!('1');
        const created = state().createItem!({ ...item, id: '1' }).catch(() => {});
        await removed;
        expect(state().selection).toEqual(ids());
        select('1');
        answer();
        await created;
        expect(state().selection).toEqual(isStored ? ids('stored-1') : ids());
      }
    });

    it('a create under an id in the list, stored under another, is a row of its own', async () => {
      const { state } = await make('optimistic');
      const before = state().items;
      await state().createItem!({ ...item, id: '1' });
      expect(state().items.map((x) => x.id)).toEqual([...before.map((x) => x.id), 'stored-1']);
      expect(state().items[0]).toEqual(before[0]);
    });

    it('an edit asked of a created row is dropped with it, though the page now shows another item with that id', async () => {
      const { inner, provider, seen, state } = await make('undoable');
      provider.update = inner.update;
      const old = await inner.getOne('2');
      state().setPagination({ pageIndex: 0, pageSize: 1 });
      await state().fetchData!();
      void state().createItem!({ ...item, id: '2' });
      void state().updateItem!('2', { name: 'Edited' });
      state().setPagination({ pageIndex: 1, pageSize: 1 });
      await state().fetchData!();
      seen[0].undo();
      await state().flushMutations!();
      expect(await inner.getOne('2')).toEqual(old);
    });

    it('a tick on a new row follows it, though the page now shows another item with that id', async () => {
      for (const outcome of ['undone', 'refused', 'stored'] as const) {
        const { provider, seen, state } = await make('undoable');
        if (outcome === 'refused') provider.create = async () => { throw new Error('exists'); };
        state().setPagination({ pageIndex: 0, pageSize: 1 });
        await state().fetchData!();
        const created = state().createItem!({ ...item, id: '2' }).catch(() => {});
        state().toggleSelected('2');
        state().setPagination({ pageIndex: 1, pageSize: 1 });
        await state().fetchData!();
        expect(state().items.map((x) => x.id)).toEqual(['2']);
        if (outcome === 'undone') seen[0].undo();
        else await state().flushMutations!();
        await created;
        expect(state().selection).toEqual(outcome === 'stored' ? ids('stored-1') : ids());
      }
    });

    it('undoing a create leaves another create of the same id, with what was asked of it', async () => {
      const { provider, seen, state } = await make('undoable');
      const sent: string[] = [];
      for (const kind of ['create', 'update', 'delete'] as const) {
        const send = provider[kind] as (...args: unknown[]) => Promise<never>;
        (provider as any)[kind] = (...args: unknown[]) => { sent.push(kind); return send(...args); };
      }
      void state().createItem!({ ...item, id: '9' });
      void state().deleteItem!('9').catch(() => {});
      void state().createItem!({ ...item, id: '9' });
      void state().updateItem!('9', { name: 'Edited' }).catch(() => {});
      seen[0].undo();
      await state().flushMutations!().catch(() => {});
      expect(sent).toEqual(['create', 'update']);
    });

    it('undoing a create that made no row leaves what is asked of the row that was there', async () => {
      const { inner, provider, seen, state } = await make('undoable');
      provider.update = inner.update;
      void state().createItem!({ ...item, id: '1' });
      void state().updateItem!('1', { name: 'Edited' });
      seen[0].undo();
      expect(state().items[0]).toMatchObject({ id: '1', name: 'Edited' });
      await state().flushMutations!();
      expect(await inner.getOne('1')).toMatchObject({ name: 'Edited' });
    });

    it('undoing a create leaves an earlier delete of the item that had its id, and what was selected of it', async () => {
      for (const isSelected of [true, false]) {
        const { inner, seen, state, select } = await make('undoable');
        const before = isSelected ? ['1', '2'] : ['2'];
        select(...before);
        void state().deleteItem!('1');
        void state().createItem!({ ...item, id: '1' });
        select('1', '2');
        seen[1].undo();
        expect(state().selection).toEqual(ids(...before));
        expect(Object.values(state().pending!)).toMatchObject([{ kind: 'delete', itemId: '1', status: 'scheduled' }]);
        await state().flushMutations!();
        await expect(inner.getOne('1')).rejects.toThrow();
        expect(state().selection).toEqual(ids('2'));
      }
    });
  });

  it('a second delete, a reset, an undone create: what is gone is never left selected', async () => {
    const make = async (mode: 'undoable' | 'optimistic') => {
      const inner = createInMemoryProvider(sampleData.map((x) => ({ ...x })), { idField: 'id' });
      const seen: any[] = [];
      let release = () => {};
      const provider = { ...inner, delete: async (id: string) => (mode === 'optimistic' && (await new Promise<void>((r) => (release = r))), inner.delete(id)) };
      const store = mergingStore(createZustandStoreSlice<TestItem>(defineCollection(TestSchema), provider, { mode, undoSeconds: 60, onFeedback: (f) => seen.push(f) }));
      await store.getState().fetchData!();
      return { store, seen, release: () => release() };
    };
    const twice = await make('undoable');
    twice.store.getState().setSelection({ kind: 'ids', ids: ['1', '2'] });
    void twice.store.getState().deleteItem!('1');
    const [first] = twice.seen;
    void twice.store.getState().deleteItem!('1');
    first.undo();
    await twice.store.getState().flushMutations!();
    expect(twice.store.getState().selection).toEqual({ kind: 'ids', ids: ['2'] });

    const reset = await make('optimistic');
    const sent = reset.store.getState().deleteItem!('1');
    await new Promise((r) => setTimeout(r));
    reset.store.getState().reset();
    reset.store.getState().setSelection({ kind: 'ids', ids: ['1', '2'] });
    reset.release();
    await sent;
    expect(reset.store.getState().selection).toEqual({ kind: 'ids', ids: ['2'] });

    const created = await make('undoable');
    void created.store.getState().createItem!({ id: '9', name: 'New', status: 'active', priority: 1 });
    const [create] = created.seen;
    created.store.getState().setSelection({ kind: 'ids', ids: ['2', '9'] });
    void created.store.getState().deleteItem!('9');
    create.undo();
    expect(created.store.getState().selection).toEqual({ kind: 'ids', ids: ['2'] });
  });

  it('a failed delete that nobody awaits is not an unhandled rejection, and keeps the selection', async () => {
    const provider = createInMemoryProvider(sampleData.map((x) => ({ ...x })), { idField: 'id' });
    provider.delete = async () => { throw new Error('boom-delete'); };
    const store = mergingStore(createZustandStoreSlice<TestItem>(defineCollection(TestSchema), provider));
    await store.getState().fetchData!();
    store.getState().toggleSelected('1');
    const unhandled: unknown[] = [];
    const onUnhandled = (e: unknown) => unhandled.push(e);
    process.on('unhandledRejection', onUnhandled);
    try {
      void store.getState().deleteItem!('1');
      await new Promise((r) => setTimeout(r, 20));
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
    expect(unhandled).toEqual([]);
    expect(store.getState().selection).toEqual({ kind: 'ids', ids: ['1'] });
  });

  it('fetchData records the query the provider ran: its rows count as matching even where the browser disagrees', async () => {
    // A provider whose search the browser cannot redo: it answers every search with every row.
    const inner = createInMemoryProvider(sampleData.map((x) => ({ ...x })), { idField: 'id' });
    const provider = { ...inner, getList: (p: any) => inner.getList({ ...p, search: undefined }) };
    const store = mergingStore(createZustandStoreSlice<TestItem>(defineCollection(TestSchema), provider));
    store.getState().setGlobalFilter('zzz');
    await store.getState().fetchData!();
    expect(store.getState().itemsAnswer).toMatchObject({ query: { search: 'zzz' }, total: 3 });
    expect(Object.keys(store.getState().itemsAnswer!.rows)).toEqual(['1', '2', '3']);
    store.getState().selectAllMatching();
    expect(store.getState().rowSelection).toEqual({ '1': true, '2': true, '3': true });
    expect(store.getState().selection).toMatchObject({ expectedCount: 3 });
    // A fetch whose params drop the search records what was actually sent.
    await store.getState().fetchData!({ search: undefined });
    expect(store.getState().itemsAnswer?.query).toEqual({});
  });

  it('a create pending during a fetch is not counted as the answer (the provider\'s count is)', async () => {
    const provider = createInMemoryProvider(sampleData.map((x) => ({ ...x })), { idField: 'id' });
    let release!: () => void;
    const slow = { ...provider, create: (d: any) => new Promise<any>((r) => { release = () => r(provider.create(d)); }) };
    const store = mergingStore(createZustandStoreSlice<TestItem>(defineCollection(TestSchema), slow, { mode: 'optimistic' }));
    const pending = store.getState().createItem!({ id: '9', name: 'Zed', status: 'active', priority: 1 });
    store.getState().setGlobalFilter('Alp');
    await store.getState().fetchData!();
    store.getState().selectAllMatching();
    expect(store.getState().selection).toMatchObject({ expectedCount: 1 });
    expect(store.getState().rowSelection).toEqual({ '1': true });
    release();
    await pending;
  });

  it('exposes the pure store, so its selectors read the slice\'s state', async () => {
    const provider = createInMemoryProvider(sampleData.map((x) => ({ ...x })), { idField: 'id' });
    const store = mergingStore(createZustandStoreSlice<TestItem>(defineCollection(TestSchema), provider));
    await store.getState().fetchData!();
    store.getState().selectAllMatching();
    const collectionStore = store.getState().getCollectionStore();
    // Persisted as JSON and merged back, the state keeps a working store.
    const restored = { ...store.getState(), ...JSON.parse(JSON.stringify(store.getState())) };
    expect(restored.getCollectionStore().selectors.getSelectedCount(restored)).toBe(3);
    expect(collectionStore.selectors.getSelectedItems(store.getState()).map((x) => x.id)).toEqual(['1', '2', '3']);
  });

  it('an optimistic create under "all matching" is evaluated, not taken as a match', async () => {
    const provider = createInMemoryProvider(sampleData.map((x) => ({ ...x })), { idField: 'id' });
    const store = mergingStore(createZustandStoreSlice<TestItem>(defineCollection(TestSchema), provider, { mode: 'optimistic' }));
    store.getState().setGlobalFilter('Alp');
    await store.getState().fetchData!();
    store.getState().selectAllMatching();
    expect(store.getState().rowSelection).toEqual({ '1': true });
    await store.getState().createItem!({ id: '9', name: 'Zed', status: 'active', priority: 1 });
    expect(store.getState().rowSelection['9']).toBeUndefined();
  });
});

describe('createZustandStoreSlice: the list, its views and the mutations together', () => {
  const active = { field: 'status', operator: 'eq' as const, value: 'active' };
  const inactive = { ...active, value: 'inactive' };
  const deferred = () => {
    let open!: () => void;
    const held = new Promise<void>((done) => (open = done));
    return { held, open };
  };
  const make = async (mode: 'optimistic' | 'undoable' | 'pessimistic' = 'optimistic', options: { evaluate?: (items: readonly TestItem[]) => readonly TestItem[]; newId?: () => string } = {}) => {
    const provider = createInMemoryProvider(sampleData.map((x) => ({ ...x })), { idField: 'id' });
    const seen: any[] = [];
    let state: any;
    const slice = createZustandStoreSlice<TestItem>(defineCollection(TestSchema), provider, { mode, undoSeconds: 60, onFeedback: (f) => seen.push(f), ...options });
    state = slice((fn) => { state = { ...state, ...fn(state) }; }, () => state);
    await state.fetchData();
    return { provider, seen, state: () => state as ReturnType<typeof slice>, shown: () => state.items.map((x: TestItem) => x.id) as string[] };
  };

  it('"all matching" keeps to the filter the list was fetched with', async () => {
    const { provider, state } = await make();
    await state().fetchData!({ filter: active });
    state().selectAllMatching();
    expect(state().selection).toMatchObject({ kind: 'query', query: { filter: active } });
    expect((await resolveSelectionIds(provider, state().selection)).ids).toEqual(['1', '3']);
    state().setGlobalFilter('Alp');
    state().selectAllMatching();
    expect(state().selection).toMatchObject({ query: { filter: active, search: 'Alp' } });
    state().setGlobalFilter('');
    await state().fetchData!({ filter: active, search: 'Gam' });
    state().selectAllMatching();
    expect(state().selection).toMatchObject({ query: { search: 'Gam' } });
    state().setGlobalFilter('Alp'); // the store's own search goes first
    state().selectAllMatching();
    expect(state().selection).toMatchObject({ query: { search: 'Alp' } });
    state().setGlobalFilter('');
    state().selectAllMatching();
    expect((await resolveSelectionIds(provider, state().selection)).ids).toEqual(['3']);
  });

  it('shows the answer to the newest fetch, whichever comes last, and an older failure says nothing', async () => {
    for (const isRefused of [false, true]) {
      const { provider, state, shown } = await make();
      const { getList } = provider;
      const slow = deferred();
      provider.getList = async (params) => {
        if (params.filter === active) {
          await slow.held;
          if (isRefused) throw new Error('offline');
        }
        return getList(params);
      };
      const older = state().fetchData!({ filter: active });
      const newer = state().fetchData!({ filter: inactive });
      await newer;
      expect(state().loading).toBe(false);
      slow.open();
      await older;
      expect(shown()).toEqual(['2']);
      expect(state()).toMatchObject({ totalCount: 1, loading: false, error: null });
    }
  });

  it('what was stored while a fetch was under way is in the list it gives', async () => {
    for (const mode of ['optimistic', 'pessimistic'] as const) {
      const { provider, state, shown } = await make(mode);
      const { getList } = provider;
      const slow = deferred();
      provider.getList = async (params) => { const answer = await getList(params); await slow.held; return answer; };
      const fetched = state().fetchData!();
      await state().deleteItem!('1');
      await state().updateItem!('2', { name: 'Edited' });
      await state().createItem!({ id: '9', name: 'New', status: 'active', priority: 1 });
      slow.open();
      await fetched;
      expect(shown()).toEqual(['2', '3', '9']);
      expect(state().items[0]).toMatchObject({ name: 'Edited' });
      expect(state().totalCount).toBe(3);
      provider.getList = getList;
      await provider.delete('9'); // by someone else: a later fetch shows what the provider says
      await state().fetchData!();
      expect(shown()).toEqual(['2', '3']);
    }
  });

  it('an item created meanwhile is not added to a view it does not match, nor to a page', async () => {
    const calls = [
      [{ filter: inactive }, ['2'], 1],
      [{ search: 'Beta' }, ['2'], 1],
      [{ pagination: { page: 1, pageSize: 2 } }, ['1', '2'], 4],
      [{ filter: active }, ['1', '3', '9'], 3],
    ] as const;
    for (const [params, expected, total] of calls) {
      const { provider, state, shown } = await make('pessimistic');
      const { getList } = provider;
      const slow = deferred();
      provider.getList = async (p) => { await slow.held; return getList(p); };
      const fetched = state().fetchData!(params as never);
      await state().createItem!({ id: '9', name: 'New', status: 'active', priority: 1 });
      slow.open();
      await fetched;
      expect(shown()).toEqual(expected);
      expect(state().totalCount).toBe(total);
    }
  });

  describe('an item edited while a view is read (#248)', () => {
    /** Read `params`, and answer it with what the provider had before `meanwhile`. */
    const readDuring = async (params: object, meanwhile: (state: any) => Promise<unknown>, mode: 'optimistic' | 'pessimistic' = 'pessimistic') => {
      const { provider, state, shown } = await make(mode);
      const { getList } = provider;
      const slow = deferred();
      provider.getList = async (p) => { const answer = await getList(p); await slow.held; return answer; };
      const fetched = state().fetchData!(params as never);
      await meanwhile(state());
      slow.open();
      await fetched;
      return [shown(), state().totalCount];
    };

    it('leaves a view it does not match any more, and enters one it matches now', async () => {
      for (const mode of ['optimistic', 'pessimistic'] as const) {
        const toInactive = (s: any) => s.updateItem('1', { status: 'inactive' });
        expect(await readDuring({ filter: active }, toInactive, mode)).toEqual([['3'], 1]);
        expect(await readDuring({ filter: inactive }, toInactive, mode)).toEqual([['2', '1'], 2]);
        expect(await readDuring({}, toInactive, mode)).toEqual([['1', '2', '3'], 3]);
      }
    });

    it('is judged as it is in the end', async () => {
      const andBack = async (s: any) => { await s.updateItem('1', { status: 'inactive' }); await s.updateItem('1', { status: 'active' }); };
      expect(await readDuring({ filter: active }, andBack)).toEqual([['1', '3'], 2]);
      expect(await readDuring({ filter: inactive }, andBack)).toEqual([['2'], 1]);
      const andGone = async (s: any) => { await s.updateItem('1', { status: 'inactive' }); await s.deleteItem('1'); };
      expect(await readDuring({ filter: inactive }, andGone)).toEqual([['2'], 1]);
    });

    it('stays where it is while a later edit of it is open: that one may take it back', async () => {
      for (const mode of ['optimistic', 'pessimistic'] as const) for (const filter of [active, inactive]) {
        const { provider, state, shown } = await make(mode);
        const { getList, update } = provider;
        const [slow, late] = [deferred(), deferred()];
        provider.getList = async (p) => { const answer = await getList(p); await slow.held; return answer; };
        const fetched = state().fetchData!({ filter } as never);
        await state().updateItem!('1', { status: 'inactive' });
        provider.update = async (...args) => { await late.held; return update(...args); };
        const back = state().updateItem!('1', { status: 'active' });
        slow.open();
        await fetched;
        late.open();
        await back;
        expect(shown()).toEqual(filter === active ? ['1', '3'] : ['2']);
      }
    });

    it('stays where a search is the provider\'s own', async () => {
      expect(await readDuring({ search: 'Alpha' }, (s) => s.updateItem('1', { name: 'Älpha' }))).toEqual([['1'], 1]);
      expect(await readDuring({ search: 'Beta' }, (s) => s.updateItem('1', { name: 'Beta too' }))).toEqual([['2'], 1]);
    });

    it('leaves a page too, and enters none: its place there is not known', async () => {
      const toInactive = (s: any) => s.updateItem('1', { status: 'inactive' });
      expect(await readDuring({ filter: active, pagination: { page: 1, pageSize: 1 } }, toInactive)).toEqual([[], 1]);
      expect(await readDuring({ filter: inactive, pagination: { page: 2, pageSize: 1 } }, toInactive)).toEqual([[], 1]);
    });

    it('stays where only the provider can tell', async () => {
      const { provider, state, shown } = await make('pessimistic');
      const { getList } = provider;
      const slow = deferred();
      provider.getList = async () => { const answer = await getList({}); await slow.held; return answer; };
      const fetched = state().fetchData!({ filter: { field: 'name', operator: 'soundsLike', value: 'x' } } as never);
      await state().updateItem!('1', { name: 'Other' });
      slow.open();
      await fetched;
      expect(shown()).toEqual(['1', '2', '3']);
    });
  });

  describe('a new item is shown in the view it was made in, and where it matches (#248)', () => {
    const NEW = { id: '9', name: 'New', status: 'active', priority: 1 } as const;
    /** A slice whose creates wait for `answer`. */
    const slowCreate = async (options?: object) => {
      const made = await make('optimistic', options);
      const held = deferred();
      const { create } = made.provider;
      made.provider.create = async (data) => { await held.held; return create(data); };
      return { ...made, answer: held.open };
    };

    it('while its create is open, and when that is answered', async () => {
      const { state, shown, answer } = await slowCreate();
      await state().fetchData!({ filter: active });
      const create = state().createItem!(NEW);
      expect([shown(), state().totalCount]).toEqual([['1', '3', '9'], 3]);
      await state().fetchData!({ filter: inactive });
      expect([shown(), state().totalCount]).toEqual([['2'], 1]);
      await state().fetchData!({ filter: active });
      expect([shown(), state().totalCount]).toEqual([['1', '3', '9'], 3]);
      await state().fetchData!({ filter: inactive });
      answer();
      await create;
      expect([shown(), state().totalCount]).toEqual([['2'], 1]);
      await state().fetchData!({});
      expect([shown(), state().totalCount]).toEqual([['1', '2', '3', '9'], 4]);
    });

    it('the answer decides: a provider may store it otherwise than asked', async () => {
      const { provider, state, shown } = await make('optimistic');
      const { create } = provider;
      const held = deferred();
      provider.create = async (data) => { await held.held; return create({ ...data, status: 'inactive' }); };
      await state().fetchData!({ filter: active });
      const made = state().createItem!(NEW);
      await state().fetchData!({ filter: inactive });
      expect(shown()).toEqual(['2']);
      held.open();
      await made;
      expect(shown()).toEqual(['2', '9']);
    });

    it('on a page: that page read again, not another one', async () => {
      const { state, shown, answer } = await slowCreate();
      const page = (n: number) => ({ pagination: { page: n, pageSize: 2 } });
      await state().fetchData!(page(1));
      const create = state().createItem!(NEW);
      await state().fetchData!(page(1));
      expect(shown()).toEqual(['1', '2', '9']);
      await state().fetchData!(page(2));
      expect([shown(), state().totalCount]).toEqual([['3'], 3]);
      answer();
      await create;
      expect([shown(), state().totalCount]).toEqual([['3'], 3]);
    });

    it('also one that does not match the view it was made in: it does not vanish as it is made', async () => {
      const { state, shown, answer } = await slowCreate();
      await state().fetchData!({ filter: inactive });
      const create = state().createItem!(NEW);
      await state().fetchData!({ filter: inactive });
      expect(shown()).toEqual(['2', '9']);
      answer();
      await create;
      expect(shown()).toEqual(['2', '9']);
      await state().fetchData!({ filter: inactive });
      expect(shown()).toEqual(['2']);
    });

    it('a create that fails, or is taken back, in another view changes nothing there', async () => {
      const { provider, state, shown } = await make('optimistic');
      const held = deferred();
      provider.create = async () => { await held.held; throw new Error('refused'); };
      await state().fetchData!({ filter: active });
      const create = state().createItem!(NEW).catch(() => 'failed');
      await state().fetchData!({ filter: inactive });
      held.open();
      await create;
      expect([shown(), state().totalCount]).toEqual([['2'], 1]);
    });

    it.each(['stored', 'refused'])('one the host puts in another list (all pages in one, say) is still being made there: %s', async (outcome) => {
      const { provider, state, shown } = await make('optimistic');
      const held = deferred();
      const { create } = provider;
      provider.create = async (data) => {
        await held.held;
        if (outcome === 'refused') throw new Error('refused');
        return create({ ...data, id: '9' });
      };
      const page = (n: number) => ({ pagination: { page: n, pageSize: 2 } });
      await state().fetchData!(page(1));
      const made = state().createItem!({ ...NEW, id: 'tmp' }).catch(() => undefined);
      void state().updateItem!('tmp', { name: 'Edited' })?.catch(() => undefined);
      const first = state().items;
      expect(first.map((x) => x.id)).toEqual(['1', '2', 'tmp']);
      await state().fetchData!(page(2));
      state().setItems([...first, ...state().items, first[2]!], 4); // and twice
      held.open();
      await made;
      await new Promise((r) => setTimeout(r, 0));
      expect(shown()).toEqual(outcome === 'stored' ? ['1', '2', '9', '3'] : ['1', '2', '3']);
      if (outcome === 'stored') expect(state().items[2]!.name).toBe('Edited');
    });

    it('a longer page that starts at the same row is the same one', async () => {
      const { state, shown, answer } = await slowCreate();
      await state().fetchData!({ pagination: { page: 1, pageSize: 1 } });
      const create = state().createItem!(NEW);
      await state().fetchData!({ pagination: { page: 1, pageSize: 2 } });
      expect([shown(), state().totalCount]).toEqual([['1', '2', '9'], 4]);
      answer();
      await create;
      expect([shown(), state().totalCount]).toEqual([['1', '2', '9'], 4]);
    });

    it('is judged with the edits of it that are open', async () => {
      const { state, shown, answer } = await slowCreate();
      await state().fetchData!({ filter: active });
      const create = state().createItem!(NEW);
      const edit = state().updateItem!('9', { status: 'inactive' });
      await state().fetchData!({ filter: inactive });
      expect(shown()).toEqual(['2', '9']);
      answer();
      await Promise.all([create, edit]);
      expect(shown()).toEqual(['2', '9']);
    });

    it('asked again after it was refused, it is still of the view it was made in', async () => {
      const { provider, state, shown, seen } = await make('optimistic');
      const { create } = provider;
      const held = deferred();
      provider.create = async () => { throw new Error('refused'); };
      const page = (n: number) => ({ pagination: { page: n, pageSize: 2 } });
      await state().fetchData!(page(1));
      await state().createItem!(NEW).catch(() => undefined);
      await state().fetchData!(page(2));
      provider.create = async (data) => { await held.held; return create(data); };
      const again = seen.find((f) => f.kind === 'failed').retry();
      expect(shown()).toEqual(['3']);
      await state().fetchData!(page(1));
      expect(shown()).toEqual(['1', '2', '9']);
      held.open();
      await again;
      expect(shown()).toEqual(['1', '2', '9']);
    });

    it('asked again twice, both are of the view the first was made in', async () => {
      const { provider, state, shown, seen } = await make('optimistic');
      const { create } = provider;
      const held = deferred();
      let n = 0;
      provider.create = async () => { throw new Error('refused'); };
      const page = (n: number) => ({ pagination: { page: n, pageSize: 2 } });
      await state().fetchData!(page(1));
      await state().createItem!(NEW).catch(() => undefined);
      await state().fetchData!(page(2));
      provider.create = async (data) => { await held.held; return create({ ...data, id: `new${++n}` }); };
      const { retry } = seen.find((f) => f.kind === 'failed');
      const again = [retry(), retry()];
      expect(shown()).toEqual(['3']);
      held.open();
      await Promise.all(again);
      expect([shown(), state().totalCount]).toEqual([['3'], 3]);
    });

    it('a row the host kept of one that was stored since is that item, once', async () => {
      const page = (n: number) => ({ pagination: { page: n, pageSize: 2 } });
      for (const outcome of ['stored', 'edited', 'deleted', 'refused']) {
        const { provider, state, shown } = await make('optimistic');
        const held = deferred();
        const { create } = provider;
        provider.create = async (data) => {
          await held.held;
          if (outcome === 'refused') throw new Error('refused');
          return create({ ...data, id: '9' });
        };
        await state().fetchData!(page(1));
        const made = state().createItem!({ ...NEW, id: 'tmp' }).catch(() => undefined);
        const first = state().items;
        await state().fetchData!(page(2));
        held.open();
        await made;
        if (outcome === 'edited') await state().updateItem!('9', { name: 'Edited' });
        if (outcome === 'deleted') await state().deleteItem!('9');
        state().setItems([...first, ...state().items], 4);
        await state().updateItem!('3', { name: 'Third' }); // anything that shows the list again
        expect(shown(), outcome).toEqual(outcome === 'stored' || outcome === 'edited' ? ['1', '2', '9', '3'] : ['1', '2', '3']);
        if (outcome === 'edited') expect(state().items[2]!.name).toBe('Edited');
      }
    });

    it('a copy the host kept of one that is open is its row, with what the host added to it', async () => {
      const page = (n: number) => ({ pagination: { page: n, pageSize: 2 } });
      for (const isRefused of [false, true]) for (const isEdited of [false, true]) {
        const { provider, state, shown } = await make('optimistic', { newId: () => 'tmp' });
        const held = deferred();
        const { create } = provider;
        provider.create = async (data) => { await held.held; if (isRefused) throw new Error('refused'); return create({ ...data, id: '9' }); };
        await state().fetchData!(page(1));
        const { id: _, ...data } = NEW;
        const made = state().createItem!(data).catch(() => undefined);
        const kept = state().items.map((x) => ({ ...x, isOpen: false }));
        const editing = isEdited ? state().updateItem!('tmp', { name: 'Edited' }).catch(() => undefined) : undefined;
        await state().fetchData!(page(2));
        state().setItems([...kept, ...state().items], 4);
        held.open();
        await Promise.all([made, editing]);
        expect(shown()).toEqual(isRefused ? ['1', '2', '3'] : ['1', '2', '9', '3']);
        if (isEdited && !isRefused) expect(state().items[2]!.name).toBe('Edited');
      }
    });

    it('rows the host kept of one item are one row, and none while its delete is open', async () => {
      const page = (n: number) => ({ pagination: { page: n, pageSize: 2 } });
      const { provider, state, shown, seen } = await make('optimistic');
      const held = deferred();
      const { create } = provider;
      provider.create = async (data) => { await held.held; return create({ ...data, id: '9' }); };
      await state().fetchData!(page(2));
      const made = state().createItem!({ ...NEW, id: 'tmp' });
      const before = state().items.at(-1)!;
      const editing = state().updateItem!('tmp', { name: 'Edited' });
      const after = state().items.at(-1)!;
      await state().fetchData!(page(1));
      held.open();
      await Promise.all([made, editing]);
      state().setItems([...state().items, before, after], 4);
      await state().updateItem!('1', { name: 'First' });
      expect(shown()).toEqual(['1', '2', '9']);
      void state().deleteItem!('9', { mode: 'undoable' });
      state().setItems([...state().items, before], 3);
      await state().updateItem!('2', { name: 'Second' });
      expect(shown()).toEqual(['1', '2']);
      seen.filter((f) => f.kind === 'scheduled').at(-1).undo();
      expect(shown()).toEqual(['1', '2', '9']);
    });

    it('an item of the host\'s own with the id of a create is not taken for its row', async () => {
      const { provider, state, shown } = await make('optimistic');
      const held = deferred();
      provider.create = async () => { await held.held; throw new Error('exists'); };
      const page = (n: number) => ({ pagination: { page: n, pageSize: 1 } });
      await state().fetchData!(page(3));
      const made = state().createItem!({ ...NEW, id: '1' }).catch(() => undefined);
      await state().fetchData!(page(1));
      const [stored] = (await provider.getList({})).data;
      await state().fetchData!(page(2));
      state().setItems([stored!, ...state().items], 3);
      held.open();
      await made;
      expect(shown()).toContain('1');
      expect(state().items.find((x) => x.id === '1')).toMatchObject({ name: stored!.name });
    });

    it('one that is deleted before it is stored does not stay when the host puts it back', async () => {
      const { provider, state, shown } = await make('optimistic');
      const { create } = provider;
      const held = deferred();
      provider.create = async (data) => { await held.held; return create({ ...data, id: '9' }); };
      const made = state().createItem!({ ...NEW, id: 'tmp' });
      const kept = state().items;
      const remove = state().deleteItem!('tmp');
      state().setItems([...kept], 4);
      held.open();
      await Promise.all([made, remove]);
      expect(shown()).toEqual(['1', '2', '3']);
    });

    it('of two made under one id, the one that is shown is the one the host puts in another list', async () => {
      const { provider, state, shown } = await make('optimistic');
      const { create } = provider;
      const held = deferred();
      let calls = 0;
      provider.create = async (data) => {
        const isFirst = !calls++;
        await held.held;
        if (!isFirst) throw new Error('refused');
        return create({ ...data, id: '9' });
      };
      const page = (n: number) => ({ pagination: { page: n, pageSize: 2 } });
      await state().fetchData!(page(1));
      const both = [1, 2].map(() => state().createItem!({ ...NEW, id: 'tmp' }).catch(() => undefined));
      const first = state().items;
      await state().fetchData!(page(2));
      state().setItems([...first, ...state().items], 4);
      held.open();
      await Promise.all(both);
      expect(shown()).toEqual(['1', '2', '9', '3']);
    });

    it('a view has one name however its request is written, and any value may be in it', async () => {
      const { state, shown } = await slowCreate({ evaluate: () => [] });
      const cyclic: Record<string, unknown> = {};
      cyclic.self = cyclic;
      const same = async (first: object, again: object) => {
        await state().fetchData!(first);
        await state().fetchData!(again);
        expect(state().error).toBeNull();
        return shown().includes('9');
      };
      await state().fetchData!({ pagination: { page: 1, pageSize: 2 } });
      void state().createItem!(NEW);
      expect(await same({}, { pagination: { pageSize: 2, page: 1 } })).toBe(true);
      const { state: other, shown: rows } = await slowCreate({ evaluate: () => [] });
      const oneOf = (value: string) => ({ filter: { field: 'status', operator: 'in', value: new Set([value]) } }) as never;
      await other().fetchData!(oneOf('active'));
      void other().createItem!(NEW);
      await other().fetchData!(oneOf('active'));
      expect(rows()).toContain('9');
      await other().fetchData!(oneOf('inactive'));
      expect(rows()).not.toContain('9');
      for (const value of [1n, cyclic]) {
        await other().fetchData!({ search: undefined, filter: { field: 'priority', operator: 'neq', value } as never });
        expect(String(other().error)).not.toMatch(/BigInt|circular/i);
      }
    });

    it('a list the host sets itself takes an item made in it', async () => {
      const { state, shown, answer } = await slowCreate();
      await state().fetchData!({ filter: inactive });
      state().setItems([{ id: '1', name: 'Mine', status: 'inactive', priority: 1 }], 1);
      const create = state().createItem!(NEW);
      expect(shown()).toEqual(['1', '9']);
      answer();
      await create;
      expect(shown()).toEqual(['1', '9']);
    });
  });

  it('whether a new item matches is for the `evaluate` option to say, and one that cannot say adds nothing', async () => {
    const cases = [
      [(items: readonly TestItem[]) => items, ['1', '2', '3', '9']],
      [() => [], ['1', '2', '3']],
      [() => { throw new Error('unknown operator'); }, ['1', '2', '3']],
    ] as const;
    for (const [evaluate, expected] of cases) {
      const { provider, state, shown } = await make('pessimistic', { evaluate });
      const { getList } = provider;
      const slow = deferred();
      provider.getList = async (p) => { const answer = await getList(p); await slow.held; return answer; };
      const fetched = state().fetchData!();
      await state().createItem!({ id: '9', name: 'New', status: 'active', priority: 1 });
      slow.open();
      await fetched;
      expect(shown()).toEqual(expected);
      expect(state().error).toBe(null);
    }
  });

  it('an update stored meanwhile may change the id, or be answered with nothing', async () => {
    for (const answers of [true, false]) {
      const { provider, state, shown } = await make('pessimistic');
      const { getList } = provider;
      const slow = deferred();
      provider.getList = async (p) => { const answer = await getList(p); await slow.held; return answer; };
      provider.update = (async (id: string, data: Partial<TestItem>) =>
        answers ? { ...sampleData.find((x) => x.id === id)!, ...data } : undefined) as typeof provider.update;
      const fetched = state().fetchData!();
      await Promise.resolve(state().updateItem!('2', { id: '20' })).catch(() => {});
      slow.open();
      await fetched;
      expect(shown()).toEqual(['1', answers ? '20' : '2', '3']);
      expect(state().error).toBe(null);
    }
  });

  it('a new item may take the id that another gave up while the list was read', async () => {
    const { provider, state, shown } = await make('pessimistic');
    const { getList } = provider;
    const slow = deferred();
    provider.getList = async () => { await slow.held; return { data: [sampleData[0]!, { ...sampleData[1]!, id: '20' }, sampleData[2]!, { ...sampleData[1]!, name: 'New' }], total: 4 }; };
    provider.update = async (_id, data) => ({ ...sampleData[1]!, ...data });
    provider.create = async (data) => data as TestItem;
    const fetched = state().fetchData!();
    await state().updateItem!('2', { id: '20' });
    await state().createItem!({ ...sampleData[1]!, name: 'New' });
    slow.open();
    await fetched;
    expect(shown()).toEqual(['1', '20', '3', '2']);
    provider.getList = getList;
  });

  it('a delete taken back puts the item where the list it came back to has it', async () => {
    const { seen, state, shown } = await make('undoable');
    void state().deleteItem!('3');
    await state().fetchData!({ sort: [{ id: 'priority', desc: true }] });
    expect(shown()).toEqual(['1', '2']);
    seen[0].undo();
    expect(shown()).toEqual(['3', '1', '2']);
  });

  it('a delete taken back in another view puts nothing in it, and is there again in its own', async () => {
    const { seen, state, shown } = await make('undoable');
    await state().fetchData!({ filter: active });
    void state().deleteItem!('1');
    await state().fetchData!({ filter: inactive });
    seen[0].undo();
    expect(shown()).toEqual(['2']);
    expect(state().totalCount).toBe(1);

    await state().fetchData!({ filter: active });
    void state().deleteItem!('1');
    await state().fetchData!({ filter: inactive });
    await state().fetchData!({ filter: active });
    expect(shown()).toEqual(['3']);
    seen.at(-1).undo();
    expect(shown()).toEqual(['1', '3']);
  });

  it('reset takes scheduled changes off the screen, newest first', async () => {
    const { provider, state, shown } = await make('undoable');
    void state().deleteItem!('1');
    void state().createItem!({ id: '9', name: 'New', status: 'active', priority: 1 });
    void state().updateItem!('2', { name: 'One' });
    void state().updateItem!('2', { name: 'Two' });
    state().reset();
    expect(shown()).toEqual(['1', '2', '3']);
    expect(state().items[1]).toMatchObject({ name: 'Beta' });
    expect(state()).toMatchObject({ totalCount: 3, pending: {} });
    await state().flushMutations!();
    expect((await provider.getList({})).data).toEqual(sampleData);
  });
});
