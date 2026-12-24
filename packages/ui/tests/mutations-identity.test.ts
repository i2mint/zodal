/**
 * What a mutation is asked of: an item, whatever happens to its id (#242, #236, #239), and mutations
 * undone in any order (#248).
 */
import { describe, it, expect } from 'vitest';
import { z } from 'zod';
import { defineCollection } from '@zodal/core';
import { createInMemoryProvider } from '@zodal/store';
import { createMutations, createZustandStoreSlice } from '../src/index.js';
import type { MutationFeedback, MutationMode } from '../src/index.js';

type Row = { id: string; name: string };
const collection = defineCollection(z.object({ id: z.string(), name: z.string() }));
const rows = (...ids: string[]): Row[] => ids.map((id) => ({ id, name: `item ${id}` }));

/** A slice over a provider that refuses an id it has, and answers a create when told to. */
async function setup({ mode = 'optimistic', items = rows('1', '2', '3', '4'), assigns, pageSize = 100, isCopied = false }: { mode?: MutationMode; items?: Row[]; assigns?: string; pageSize?: number; isCopied?: boolean } = {}) {
  const inner = createInMemoryProvider<Row>(items);
  const sent: string[] = [];
  const holds: (() => void)[] = [];
  const isHeld = { create: true, delete: false };
  const held = (kind: keyof typeof isHeld) => (isHeld[kind] ? new Promise<void>((go) => holds.push(go)) : Promise.resolve());
  const isRefused = { create: false, delete: false };
  const provider = {
    ...inner,
    async create(data: Partial<Row>) {
      sent.push(`create ${data.id}`);
      await held('create');
      const has = await inner.getOne(assigns ?? data.id!).then(() => true, () => false);
      if (has || isRefused.create) throw new Error(`exists: ${data.id}`);
      return inner.create(assigns === undefined ? data : { ...data, id: assigns });
    },
    async update(id: string, data: Partial<Row>) {
      sent.push(`update ${id}`);
      return inner.update(id, data);
    },
    async delete(id: string) {
      sent.push(`delete ${id}`);
      await held('delete');
      if (isRefused.delete) throw new Error('refused');
      return inner.delete(id);
    },
  };
  const seen: MutationFeedback[] = [];
  /** `onSet`: at that many changes of the state from now one throws, as a listener of the host may. */
  const faults = { onSet: 0 };
  let state: any;
  let made = 0;
  state = createZustandStoreSlice<Row>(collection, provider, { mode, undoSeconds: 3600, newId: () => `tmp${++made}`, onFeedback: (f) => seen.push(f) })(
    (fn) => {
      state = { ...state, ...fn(state) };
      if (isCopied) state.items = state.items.map((x: Row) => ({ ...x }));
      if (faults.onSet && --faults.onSet === 0) throw new Error('listener');
    },
    () => state,
  );
  state.setPagination({ pageIndex: 0, pageSize });
  await state.fetchData();
  return {
    inner, provider, sent, seen, isRefused, isHeld, faults,
    get state() { return state; },
    get ids() { return state.items.map((x: Row) => x.id); },
    /** Answer what is held, and let all settle. */
    async settle() {
      isHeld.create = isHeld.delete = false;
      for (const go of holds.splice(0)) go();
      await state.flushMutations();
      for (const go of holds.splice(0)) go();
      await state.flushMutations();
    },
    /** The undo of the nth mutation scheduled. */
    undo: (n: number) => (seen.filter((f) => f.kind === 'scheduled')[n] as Extract<MutationFeedback, { kind: 'scheduled' }>).undo(),
    failed: () => seen.flatMap((f) => (f.kind === 'failed' ? [f.mutation.kind] : [])),
  };
}
const tick = () => new Promise((done) => setTimeout(done));

describe('a create that is refused, or undone (#242)', () => {
  it.each(['optimistic', 'undoable'] as const)('%s: what was asked of its row does not reach the item that has the id', async (mode) => {
    for (const ask of ['updateItem', 'deleteItem'] as const) {
      const h = await setup({ mode, pageSize: 1 });
      expect(h.ids).toEqual(['1']);
      const create = h.state.createItem({ id: '2', name: 'new' });
      const asked = ask === 'updateItem' ? h.state.updateItem('2', { name: 'for the new one' }) : h.state.deleteItem('2');
      const outcomes = Promise.allSettled([create, asked]);
      await h.settle();
      expect((await outcomes).map((x) => x.status)).toEqual(['rejected', 'rejected']);
      expect(await h.inner.getOne('2')).toEqual({ id: '2', name: 'item 2' });
      expect(h.sent).toEqual(['create 2']);
      expect(h.failed()).toEqual(['create', ask === 'updateItem' ? 'update' : 'delete']);
      expect(h.ids).toEqual(['1']);
      expect(h.state.totalCount).toBe(4);
    }
  });

  it('a retry of what was asked goes to the item once its create went through, and not before', async () => {
    const h = await setup({ items: rows('1') });
    h.isRefused.create = true;
    h.state.createItem({ id: '9', name: 'new' }).catch(() => {});
    h.state.updateItem('9', { name: 'edited' }).catch(() => {});
    await h.settle();
    const [create, update] = h.seen as Extract<MutationFeedback, { kind: 'failed' }>[];
    await expect(update!.retry()).rejects.toThrow('not created');
    expect(h.sent).toEqual(['create 9']);
    h.isRefused.create = false;
    await create!.retry();
    await update!.retry();
    expect(await h.inner.getOne('9')).toEqual({ id: '9', name: 'edited' });
    expect(h.state.items.at(-1)).toEqual({ id: '9', name: 'edited' });
  });

  it('an edit past its own Undo window is not sent when the create, still held, is undone', async () => {
    const h = await setup({ mode: 'undoable', pageSize: 1 });
    void h.state.createItem({ id: '2', name: 'new' });
    const edit = h.state.updateItem('2', { name: 'for the new one' }, { mode: 'optimistic' });
    await tick();
    h.undo(0);
    await edit;
    await h.settle();
    expect(h.sent).toEqual([]);
    expect(await h.inner.getOne('2')).toEqual({ id: '2', name: 'item 2' });
  });

  it('after an undone create, what was asked of it is not shown on another item with its id', async () => {
    for (const ask of ['updateItem', 'deleteItem'] as const) {
      const h = await setup({ mode: 'undoable', pageSize: 1 });
      void h.state.createItem({ id: '2', name: 'new' });
      if (ask === 'updateItem') void h.state.updateItem('2', { name: 'for the new one' }, { mode: 'optimistic' });
      else void h.state.deleteItem('2', { mode: 'optimistic' });
      h.state.setPagination({ pageIndex: 1, pageSize: 1 });
      await h.state.fetchData();
      expect(h.state.items[0]).toEqual({ id: '2', name: 'item 2' });
      h.undo(0);
      expect(h.state.items).toEqual([{ id: '2', name: 'item 2' }]);
    }
  });

  it('a delete asked of a row whose create is refused does not put the row back', async () => {
    const h = await setup();
    h.isRefused.create = true;
    h.state.createItem({ id: '9', name: 'new' }).catch(() => {});
    h.state.deleteItem('9').catch(() => {});
    await h.settle();
    expect(h.ids).toEqual(['1', '2', '3', '4']);
    expect(h.state.totalCount).toBe(4);
  });

  it('a delete that commits leaves the tick of a new item with the same id', async () => {
    const h = await setup();
    h.isHeld.delete = true;
    void h.state.deleteItem('1');
    void h.state.createItem({ id: '1', name: 'new' });
    h.state.toggleSelected('1');
    await h.settle();
    expect(h.state.items.at(-1)).toEqual({ id: '1', name: 'new' });
    expect(h.state.selection).toEqual({ kind: 'ids', ids: ['1'] });
  });

  it('a mutation left waiting does not reach a new item made under the id of a deleted one', async () => {
    const h = await setup();
    h.isHeld.create = false;
    h.isRefused.delete = true;
    await h.state.deleteItem('1').catch(() => {});
    const retry = (h.seen[0] as Extract<MutationFeedback, { kind: 'failed' }>).retry;
    h.isRefused.delete = false;
    await h.state.deleteItem('1');
    await h.state.createItem({ id: '1', name: 'new' });
    await retry();
    expect(await h.inner.getOne('1')).toEqual({ id: '1', name: 'new' });
    expect(h.ids).toContain('1');
  });
});

describe('a create stored under an id the provider gives (#236)', () => {
  it('what was asked of its row meanwhile goes to the stored item, and pending names it', async () => {
    const h = await setup({ assigns: 'c1' });
    const create = h.state.createItem({ name: 'a' });
    const edit = h.state.updateItem('tmp1', { name: 'b' }, { mode: 'undoable' });
    expect(h.state.items.at(-1)).toEqual({ id: 'tmp1', name: 'b' });
    await tick();
    h.isHeld.create = false;
    const settled = h.settle();
    await create;
    expect(h.state.items.at(-1)).toEqual({ id: 'c1', name: 'b' });
    expect(Object.values(h.state.pending)).toMatchObject([{ kind: 'update', itemId: 'c1' }]);
    await settled;
    await edit;
    expect(await h.inner.getOne('c1')).toEqual({ id: 'c1', name: 'b' });
    expect(h.failed()).toEqual([]);
  });

  it('a delete too', async () => {
    const h = await setup({ assigns: 'c1' });
    void h.state.createItem({ name: 'a' });
    void h.state.deleteItem('tmp1');
    await h.settle();
    expect(h.sent).toEqual(['create tmp1', 'delete c1']);
    expect(h.ids).toEqual(['1', '2', '3', '4']);
    expect(h.state.totalCount).toBe(4);
  });

  it('and so does what is asked under the old id after the answer', async () => {
    const h = await setup({ assigns: 'c1' });
    h.isHeld.create = false;
    await h.state.createItem({ name: 'a' });
    await h.state.updateItem('tmp1', { name: 'b' });
    expect(h.state.items.at(-1)).toEqual({ id: 'c1', name: 'b' });
    await h.state.deleteItem('tmp1');
    expect(h.sent).toEqual(['create tmp1', 'update c1', 'delete c1']);
  });

  it('an id the caller chose names, after the answer, only the item that has it', async () => {
    const h = await setup({ assigns: 'c1', pageSize: 1 });
    h.isHeld.create = false;
    await h.state.createItem({ id: '2', name: 'new' });
    await h.state.updateItem('2', { name: 'for item 2' });
    expect(await h.inner.getOne('2')).toEqual({ id: '2', name: 'for item 2' });
    expect(await h.inner.getOne('c1')).toEqual({ id: 'c1', name: 'new' });
  });
});

describe('a delete taken back while a create of the same id is open (#239)', () => {
  it.each(['undone', 'refused'] as const)('the create is %s: the old item is in the list', async (how) => {
    const h = await setup({ mode: 'undoable' });
    void h.state.deleteItem('1');
    h.state.createItem({ id: '1', name: 'new' }).catch(() => {});
    h.undo(0);
    if (how === 'undone') h.undo(1);
    await h.settle();
    expect(h.state.items).toEqual(rows('1', '2', '3', '4'));
    expect(h.state.totalCount).toBe(4);
  });

  it('the new item is stored under another id: both are', async () => {
    const h = await setup({ mode: 'undoable', assigns: 'c1' });
    void h.state.deleteItem('1');
    void h.state.createItem({ id: '1', name: 'new' });
    h.undo(0);
    await h.settle();
    expect(h.state.items).toEqual([...rows('1', '2', '3', '4'), { id: 'c1', name: 'new' }]);
    expect(h.state.totalCount).toBe(5);
  });

  it('the delete is refused: the same', async () => {
    const h = await setup();
    h.isRefused.delete = true;
    h.state.deleteItem('1').catch(() => {});
    h.state.createItem({ id: '1', name: 'new' }).catch(() => {});
    await h.settle();
    expect(h.state.items).toEqual(rows('1', '2', '3', '4'));
    expect(h.state.totalCount).toBe(4);
  });
});

describe('what the host and the server do meanwhile', () => {
  it('a server that uses the id of a deleted item again: the new item is in the list, whichever answer comes first', async () => {
    for (const mode of ['pessimistic', 'optimistic'] as const) {
      for (const isDeleteFirst of [true, false]) {
        const h = await setup({ mode, assigns: '4' });
        const answers: Record<string, () => void> = {};
        const later = <R>(name: string, act: () => Promise<R>) => act().then((value) => new Promise<R>((done) => { answers[name] = () => done(value); }));
        Object.assign(h.provider, { delete: (id: string) => later('delete', () => h.inner.delete(id)), create: (data: Row) => later('create', () => h.inner.create({ ...data, id: '4' })) });
        const all = [h.state.deleteItem('4'), h.state.createItem({ name: 'new' })];
        await tick();
        for (const name of isDeleteFirst ? ['delete', 'create'] : ['create', 'delete']) {
          answers[name]!();
          await tick();
        }
        await Promise.all(all);
        expect(h.state.items).toEqual([...rows('1', '2', '3'), { id: '4', name: 'new' }]);
        expect(h.state.totalCount).toBe(4);
        Object.assign(h.provider, { update: h.inner.update });
        await h.state.updateItem('4', { name: 'edited' });
        expect(h.state.items.at(-1).name).toBe('edited');
      }
    }
  });

  it.each(['pessimistic', 'optimistic'] as const)('%s: a placeholder of the host is replaced by the stored item', async (mode) => {
    for (const isBefore of [true, false]) {
      const h = await setup({ mode });
      const place = () => h.state.replaceItems([...h.state.items.filter((x: Row) => x.id !== '5'), { id: '5', name: 'saving...' }]);
      if (isBefore) place();
      const create = h.state.createItem({ id: '5', name: 'new' });
      if (!isBefore) place();
      const edit = h.state.updateItem('5', { name: 'edited' });
      await tick();
      expect(h.ids).toEqual(['1', '2', '3', '4', '5']);
      await h.settle();
      await Promise.all([create, edit]);
      expect(h.state.items.at(-1)).toEqual({ id: '5', name: 'edited' });
      expect(h.sent).toEqual(['create 5', 'update 5']);
    }
  });

  it('the row of an open create stays where the host puts it, with what the host writes, and out when it takes it out', async () => {
    const h = await setup({ mode: 'optimistic', assigns: 'c1' });
    void h.state.createItem({ name: 'new' });
    h.state.replaceItems([{ ...h.state.items.at(-1), name: 'by the host' }, ...h.state.items.slice(0, -1)]);
    h.isHeld.delete = true;
    void h.state.deleteItem('2');
    expect(h.state.items[0]).toEqual({ id: 'tmp1', name: 'by the host' });
    await tick();
    const { items } = h.state;
    await h.settle();
    expect(h.ids).toEqual(['c1', '1', '3', '4']);
    expect(items).toHaveLength(4);

    const out = await setup();
    void out.state.createItem({ id: '9', name: 'new' });
    out.state.replaceItems(rows('1', '2'), 2);
    await out.state.updateItem('1', { name: 'edited' });
    expect([out.ids, out.state.totalCount]).toEqual([['1', '2'], 2]);
    await out.settle();
  });

  it('a store that keeps a copy of what it is given: an undone change is not in the page just read', async () => {
    const h = await setup({ mode: 'undoable', pageSize: 2, isCopied: true });
    void h.state.deleteItem('1');
    void h.state.updateItem('3', { name: 'edited' });
    h.state.setPagination({ pageIndex: 1, pageSize: 2 });
    await h.state.fetchData();
    expect(h.state.items).toEqual([{ id: '3', name: 'edited' }, ...rows('4')]);
    h.undo(0);
    h.undo(1);
    expect(h.state.items).toEqual(rows('3', '4'));
  });

  it('a delete takes every copy of a row that is in the list twice', async () => {
    for (const mode of ['pessimistic', 'optimistic'] as const) {
      const h = await setup({ mode });
      h.state.setItems(rows('1', '2', '1'));
      await h.state.deleteItem('1');
      expect([h.ids, h.state.totalCount]).toEqual([['2'], 1]);
    }
  });

  it('two edits of one new item, under its two ids: the list has what the server has', async () => {
    const h = await setup({ assigns: 'c1' });
    const answers: (() => void)[] = [];
    Object.assign(h.provider, { update: (id: string, data: Partial<Row>) => h.inner.update(id, data).then((value) => new Promise((done) => answers.push(() => done(value)))) });
    Object.assign(h.provider, { create: (data: Row) => h.inner.create({ ...data, id: 'c1' }).then((value) => new Promise((done) => answers.push(() => done(value)))) });
    const all = [h.state.createItem({ name: 'a' }), h.state.updateItem('tmp1', { name: 'first' })];
    await tick();
    await h.state.fetchData();
    all.push(h.state.updateItem('c1', { name: 'second' }));
    await tick();
    while (answers.length) {
      answers.shift()!();
      await tick();
    }
    await Promise.all(all);
    expect(h.state.items.at(-1)).toEqual(await h.inner.getOne('c1'));
  });

  it('a delete that was carried out and reported as failed does not, tried again, reach a new item with the id', async () => {
    const h = await setup({ items: rows('1', '2') });
    h.isHeld.create = false;
    Object.assign(h.provider, { delete: async (id: string) => { await h.inner.delete(id); throw new Error('timeout'); } });
    await h.state.deleteItem('2').catch(() => {});
    await h.state.createItem({ id: '2', name: 'new' });
    await (h.seen.find((f) => f.kind === 'failed') as Extract<MutationFeedback, { kind: 'failed' }>).retry();
    expect(await h.inner.getOne('2')).toEqual({ id: '2', name: 'new' });
    expect(h.ids).toEqual(['1', '2']);
  });

  it('a listener that throws while the answer is shown leaves nothing pending, and the change is reported as made', async () => {
    const h = await setup();
    const edit = h.state.updateItem('1', { name: 'edited' });
    h.faults.onSet = 2; // the item is marked as sent first
    await expect(edit).rejects.toThrow('listener');
    expect(h.seen.map((f) => f.kind)).toEqual(['committed']);
    expect(h.state.pending).toEqual({});

    const made = await setup({ assigns: 'c1' });
    const create = made.state.createItem({ name: 'new' });
    await tick();
    made.faults.onSet = 1;
    void made.settle();
    await expect(create).rejects.toThrow('listener');
    await made.state.updateItem('tmp1', { name: 'edited' });
    expect(made.sent.at(-1)).toBe('update c1');

    const refused = await setup();
    refused.isRefused.delete = true;
    const deleted = refused.state.deleteItem('1');
    refused.faults.onSet = 2;
    await expect(deleted).rejects.toThrow();
    expect(refused.failed()).toEqual(['delete']);
  });

  it('a row the host hides and shows again is still the one its change was asked of', async () => {
    for (const isRefused of [true, false]) {
      const h = await setup({ assigns: 'c1' });
      h.isRefused.create = isRefused;
      h.state.createItem({ name: 'new' }).catch(() => {});
      const all = h.state.items;
      h.state.replaceItems(all.slice(0, 2));
      await h.state.updateItem('1', { name: 'edited' });
      h.state.replaceItems([...h.state.items, ...all.slice(2)]);
      await h.settle();
      expect(h.ids).toEqual(['1', '2', '3', '4', ...(isRefused ? [] : ['c1'])]);
    }
    const h = await setup({ mode: 'undoable' });
    void h.state.updateItem('2', { name: 'edited' });
    const all = h.state.items;
    h.state.replaceItems(all.filter((x: Row) => x.id !== '2'));
    void h.state.updateItem('1', { name: 'other' });
    h.state.replaceItems([h.state.items[0], ...all.slice(1)]);
    h.undo(0);
    expect(h.state.items[1]).toEqual({ id: '2', name: 'item 2' });
  });

  it('a row shown again after its change has settled is as the provider has it', async () => {
    for (const isRefused of [true, false]) {
      const h = await setup({ assigns: 'c1' });
      h.isRefused.create = isRefused;
      h.state.createItem({ name: 'new' }).catch(() => {});
      const all = h.state.items;
      h.state.replaceItems(all.slice(0, 2));
      await h.state.updateItem('1', { name: 'edited' });
      await h.settle();
      h.state.replaceItems([...h.state.items, ...all.filter((x: Row) => !h.ids.includes(x.id))]);
      await h.state.updateItem('1', { name: 'again' });
      expect([...h.ids].sort()).toEqual(['1', '2', '3', '4', ...(isRefused ? [] : ['c1'])]);
    }
  });

  it('a placeholder the host puts in after the create was sent is replaced too', async () => {
    const h = await setup({ mode: 'pessimistic' });
    void h.state.createItem({ id: '5', name: 'new' });
    await tick();
    h.state.replaceItems([...h.state.items, { id: '5', name: 'saving...' }]);
    await h.settle();
    expect(h.state.items.at(-1)).toEqual({ id: '5', name: 'new' });
  });

  it('a row the host puts back while its delete is open is there once', async () => {
    const h = await setup({ mode: 'undoable' });
    void h.state.deleteItem('1');
    h.state.replaceItems(rows('1', '2', '3', '4'));
    h.undo(0);
    expect(h.ids).toEqual(['1', '2', '3', '4']);
  });

  it('a create tried again after its item was stored makes another item, which can be changed', async () => {
    const h = await setup({ items: rows('1') });
    h.isRefused.create = true;
    h.state.createItem({ id: '9', name: 'new' }).catch(() => {});
    await h.settle();
    h.isRefused.create = false;
    const { retry } = h.seen[0] as Extract<MutationFeedback, { kind: 'failed' }>;
    await retry();
    await h.state.deleteItem('9');
    await retry();
    expect(h.ids).toEqual(['1', '9']);
    await h.state.deleteItem('9');
    expect([h.ids, (await h.inner.getList({})).total]).toEqual([['1'], 1]);
  });

  it('a create without an id, answered with nothing, adds no row', async () => {
    const h = await setup({ mode: 'pessimistic' });
    Object.assign(h.provider, { create: async () => undefined });
    await h.state.createItem({ name: 'new' });
    expect(h.ids).toEqual(['1', '2', '3', '4']);
  });

  it('what is asked of an item goes with it when an update gives it another id', async () => {
    const h = await setup({ mode: 'undoable' });
    Object.assign(h.provider, { update: async (id: string, data: Partial<Row>) => ({ ...(await h.inner.getOne(id)), ...data }) });
    const edit = h.state.updateItem('2', { id: 'z' } as Partial<Row>, { mode: 'pessimistic' });
    void h.state.deleteItem('2');
    await edit;
    h.isHeld.delete = true;
    void h.state.flushMutations().catch(() => {});
    await tick();
    expect(h.sent).toEqual(['delete z']);
    expect(h.ids).toEqual(['1', '3', '4']);
  });

  it('a new item read, and deleted, before its create is answered is gone from the selection too', async () => {
    const h = await setup();
    Object.assign(h.provider, { create: (data: Row) => h.inner.create({ ...data, id: 'c1' }).then((item) => new Promise((done) => setTimeout(() => done(item), 30))) });
    const create = h.state.createItem({ name: 'new' });
    h.state.toggleSelected('tmp1');
    await tick();
    await h.state.fetchData();
    await h.state.deleteItem('c1');
    await create;
    expect(h.ids).toEqual(['1', '2', '3', '4']);
    expect(h.state.selection).toEqual({ kind: 'ids', ids: [] });
  });

  it('a create tried again while another item with its id is being deleted is shown once stored', async () => {
    const h = await setup({ items: rows('1') });
    h.isRefused.create = true;
    h.state.createItem({ id: '9', name: 'first' }).catch(() => {});
    await h.settle();
    h.isRefused.create = false;
    const { retry } = h.seen[0] as Extract<MutationFeedback, { kind: 'failed' }>;
    await h.state.createItem({ id: '9', name: 'second' });
    await Promise.all([h.state.deleteItem('9'), retry()]);
    expect(h.state.items).toEqual([...rows('1'), { id: '9', name: 'first' }]);
  });

  it('an item read, and deleted, before its create is answered is not the next one the server gives its id to', async () => {
    const h = await setup();
    const answers: (() => void)[] = [];
    Object.assign(h.provider, { create: (data: Row) => h.inner.create({ ...data, id: '5' }).then((item) => new Promise((done) => answers.push(() => done(item)))) });
    const first = h.state.createItem({ name: 'first' });
    await tick();
    await h.state.fetchData();
    await h.state.deleteItem('5');
    const second = h.state.createItem({ name: 'second' });
    await tick();
    answers[1]!();
    await second;
    await h.state.updateItem('5', { name: 'edited' });
    answers[0]!();
    await first;
    await h.state.updateItem('tmp1', { name: 'for the first' }).catch(() => {});
    expect(await h.inner.getOne('5')).toEqual({ id: '5', name: 'edited' });
    expect(h.state.items.at(-1)).toEqual({ id: '5', name: 'edited' });
  });

  it('a create tried again twice at once makes two items, each with its own changes', async () => {
    const h = await setup({ items: rows('1') });
    h.isRefused.create = true;
    h.state.createItem({ name: 'new' }).catch(() => {});
    await h.settle();
    let n = 0;
    Object.assign(h.provider, { create: (data: Row) => h.inner.create({ ...data, id: `s${++n}` }) });
    const { retry } = h.seen[0] as Extract<MutationFeedback, { kind: 'failed' }>;
    await Promise.all([retry(), retry()]);
    await h.state.updateItem('s1', { name: 'edited' });
    await h.state.deleteItem('s2');
    expect(h.sent.slice(-2)).toEqual(['update s1', 'delete s2']);
    expect(h.state.items).toEqual([...rows('1'), { id: 's1', name: 'edited' }]);
  });

  it('a list the host read itself is taken as it is, whatever was asked of its rows before', async () => {
    const h = await setup();
    // Deleted, and made again elsewhere.
    void h.state.updateItem('1', { name: 'edited' });
    h.state.setItems(rows('2', '3'), 4);
    await h.settle();
    h.state.setItems(rows('1', '2'), 4);
    await h.state.deleteItem('1');
    h.state.setItems(rows('1', '2'), 4);
    await h.state.updateItem('2', { name: 'other' });
    expect(h.ids).toEqual(['1', '2']);
    // Changed back elsewhere.
    void h.state.updateItem('3', { name: 'edited' });
    h.state.setItems(rows('1', '2'), 4);
    await h.settle();
    h.state.setItems(rows('3', '4'), 4);
    await h.state.updateItem('4', { name: 'other' });
    expect(h.state.items[0]).toEqual({ id: '3', name: 'item 3' });
    // Reported as failed, and stored all the same.
    h.isRefused.create = h.isHeld.create = true;
    h.state.createItem({ id: '9', name: 'new' }).catch(() => {});
    h.state.setItems(rows('3', '4'), 4);
    await h.settle();
    h.state.setItems([...rows('3'), { id: '9', name: 'new' }], 5);
    await h.state.updateItem('3', { name: 'again' });
    expect(h.ids).toEqual(['3', '9']);
  });

  it('an item asked about before it was made is one item: a row of it that was hidden is as the provider has it', async () => {
    for (const isRead of [true, false]) {
      const h = await setup();
      h.isHeld.create = false;
      await h.state.updateItem('5', { name: 'too early' }).catch(() => {});
      const create = h.state.createItem({ id: '5', name: 'new' });
      const edit = h.state.updateItem('5', { name: 'edited' });
      await create;
      const row = h.state.items.at(-1);
      h.state.setItems(rows('1', '2'), 5);
      void h.state.updateItem('1', { name: 'other' });
      await edit;
      h.state.setItems([...rows('2'), isRead ? await h.inner.getOne('5') : row], 5);
      await h.state.updateItem('2', { name: 'other' });
      expect(h.state.items.at(-1)).toEqual({ id: '5', name: 'edited' });
    }
  });

  it('a row whose edit was undone while the host hid it is shown again as it was, also after a mutation that shows nothing', async () => {
    const h = await setup({ mode: 'undoable' });
    void h.state.updateItem('2', { name: 'edited' });
    h.state.replaceItems([...h.state.items].reverse());
    await h.state.updateItem('nobody', { name: 'x' }, { mode: 'pessimistic' }).catch(() => {});
    const all = h.state.items;
    h.state.replaceItems(all.filter((x: Row) => x.id !== '2'));
    h.undo(0);
    h.state.replaceItems(all);
    await h.state.updateItem('1', { name: 'other' }, { mode: 'optimistic' });
    expect(h.state.items.find((x: Row) => x.id === '2')).toEqual({ id: '2', name: 'item 2' });
  });

  it('a row shown again whose item was deleted meanwhile is gone, or hidden while that may be undone', async () => {
    for (const mode of ['optimistic', 'undoable'] as const) {
      const h = await setup({ items: rows('1', '2'), assigns: 's1' });
      const create = h.state.createItem({ name: 'new' });
      const row = h.state.items.at(-1);
      h.state.replaceItems(h.state.items.slice(0, 2));
      await h.state.updateItem('1', { name: 'edited' });
      await h.settle();
      await create;
      const deleted = h.state.deleteItem('s1', { mode });
      if (mode === 'optimistic') await deleted;
      h.state.replaceItems([...h.state.items, row]);
      await h.state.updateItem('1', { name: 'again' });
      expect(h.ids).toEqual(['1', '2']);
      if (mode === 'optimistic') continue;
      h.undo(0);
      expect(h.ids).toEqual(['1', '2', 's1']);
    }
  });

  it.each([undefined, { ok: true }])('an update answered with %o keeps the item, also one that was hidden, deleted and made again', async (answer) => {
    const h = await setup();
    h.isHeld.create = false;
    Object.assign(h.provider, { update: async (id: string, data: Partial<Row>) => { h.sent.push(`update ${id}`); await h.inner.update(id, data); return answer; } });
    const edit = h.state.updateItem('1', { name: 'edited' });
    const all = h.state.items;
    h.state.replaceItems(all.slice(1));
    await h.state.updateItem('2', { name: 'other' });
    await edit;
    h.state.replaceItems([all[0], ...h.state.items]);
    await h.state.deleteItem('1');
    await h.state.createItem({ id: '1', name: 'new' });
    await h.state.updateItem('1', { name: 'last' });
    await h.state.updateItem('1', { name: 'very last' });
    expect(h.sent.at(-1)).toBe('update 1');
    expect(h.state.items.find((x: Row) => x.id === '1')).toEqual({ id: '1', name: 'very last' });
    expect(h.state.pending).toEqual({});
  });

  it('a new item read before its create is answered stays out when the host takes it out', async () => {
    const h = await setup({ mode: 'optimistic' });
    let answer = () => {};
    Object.assign(h.provider, { create: (data: Row) => h.inner.create(data).then((item) => new Promise((done) => (answer = () => done(item)))) });
    const create = h.state.createItem({ id: '9', name: 'new' });
    await tick();
    await h.state.fetchData();
    expect(h.ids).toEqual(['1', '2', '3', '4', '9']);
    h.state.replaceItems(h.state.items.slice(0, 4), 4);
    await h.state.updateItem('1', { name: 'edited' });
    expect([h.ids, h.state.totalCount]).toEqual([['1', '2', '3', '4'], 4]);
    answer();
    await create;
  });

  it('answers that a list just read does not have are put in it as they were made, whichever came first', async () => {
    const h = await setup();
    let answerCreate = () => {};
    let answerList = () => {};
    Object.assign(h.provider, { create: (data: Row) => h.inner.create({ ...data, id: 'c1' }).then((item) => new Promise((done) => (answerCreate = () => done(item)))) });
    const create = h.state.createItem({ name: 'new' });
    await tick();
    await h.state.fetchData();
    Object.assign(h.provider, { getList: () => new Promise((done) => (answerList = () => done({ data: rows('1', '2', '3', '4'), total: 4 }))) });
    const fetched = h.state.fetchData();
    await h.state.updateItem('c1', { name: 'edited' });
    answerCreate();
    await create;
    answerList();
    await fetched;
    expect(h.state.items.at(-1)).toEqual({ id: 'c1', name: 'edited' });
  });

  it('a page that has the new item keeps it, when an older one with its id was deleted meanwhile', async () => {
    const h = await setup({ mode: 'pessimistic', pageSize: 2 });
    let answerList = () => {};
    Object.assign(h.provider, {
      create: async (data: Row) => ({ ...data, id: '1' }),
      getList: () => new Promise((done) => (answerList = () => done({ data: [{ id: '1', name: 'new' }, ...rows('2')], total: 4 }))),
    });
    const fetched = h.state.fetchData();
    await h.state.deleteItem('1');
    await h.state.createItem({ name: 'new' });
    answerList();
    await fetched;
    expect(h.state.items).toContainEqual({ id: '1', name: 'new' });
  });

  describe('a host that calls createMutations itself', () => {
    const direct = () => {
      let state: any = { items: rows('1', '2', '3'), totalCount: 3, pending: {} };
      let undo = () => false;
      const m = createMutations<any>(createInMemoryProvider<Row>(rows('1', '2', '3')), () => state, (fn) => { state = { ...state, ...fn(state) }; }, { mode: 'undoable', undoSeconds: 3600, onFeedback: (f) => { if (f.kind === 'scheduled') undo = f.undo; } });
      return { m, undo: () => undo(), get items() { return state.items; }, set items(items: any[]) { state = { ...state, items }; } };
    };

    it('may change what it is given of a list just read', () => {
      const h = direct();
      const reading = h.m.startRead();
      h.items = reading.overlay(rows('1', '2'), { belongs: () => true }).map((x) => ({ ...x, name: x.name.toUpperCase() }));
      reading.end();
      void h.m.update('1', { name: 'edited' });
      expect(h.items).toEqual([{ id: '1', name: 'edited' }, { id: '2', name: 'ITEM 2' }]);
      h.undo();
      expect(h.items[0].name).toBe('ITEM 1');
    });

    it('need not name its views: what is made in a list stays in it when it is stored', async () => {
      let state: any = { items: [], totalCount: 0, pending: {} };
      const m = createMutations<any>(createInMemoryProvider<Row>(rows('1', '2')), () => state, (fn) => { state = { ...state, ...fn(state) }; }, { mode: 'pessimistic' });
      const reading = m.startRead();
      state = { ...state, items: reading.overlay(rows('1', '2'), { belongs: () => false }) };
      reading.end();
      await m.create(rows('9')[0]!);
      expect(state.items.map((x: Row) => x.id)).toEqual(['1', '2', '9']);
    });

    it('may have something made before its first list is read: it stays when that arrives', async () => {
      let state: any = { items: [], totalCount: 0, pending: {} };
      let answer = () => {};
      const held = new Promise<void>((resolve) => { answer = resolve; });
      const provider = createInMemoryProvider<Row>(rows('1', '2'));
      const { create } = provider;
      provider.create = async (data) => { await held; return create(data); };
      const m = createMutations<any>(provider, () => state, (fn) => { state = { ...state, ...fn(state) }; }, { mode: 'optimistic' });
      const reading = m.startRead();
      const made = m.create(rows('9')[0]!);
      state = { ...state, items: reading.overlay(rows('1', '2'), { belongs: () => false, view: 'page 1' }) };
      reading.end();
      const ids = () => state.items.map((x: Row) => x.id);
      expect(ids()).toEqual(['1', '2', '9']);
      answer();
      await made;
      expect(ids()).toEqual(['1', '2', '9']);
    });

    it('may leave a list it read unused', () => {
      const h = direct();
      void h.m.update('1', { name: 'edited' });
      h.m.overlay(rows('7', '8'));
      h.items = [...h.items].reverse();
      h.undo();
      expect(h.items).toEqual(rows('3', '2', '1'));
    });

    it('may keep a copy of every value', () => {
      const h = direct();
      h.items = [{ id: '1', name: 'a', tags: ['x'] }];
      void h.m.update('1', { tags: ['y'] });
      h.items = structuredClone(h.items);
      h.undo();
      expect(h.items).toEqual([{ id: '1', name: 'a', tags: ['x'] }]);
    });
  });

  it('a row that nothing changed stays the same object', async () => {
    const h = await setup({ mode: 'undoable' });
    void h.state.updateItem('1', { name: 'edited' });
    const before = [...h.state.items];
    void h.state.updateItem('2', { name: 'edited' });
    h.undo(1);
    expect(h.state.items[0]).toBe(before[0]);
    expect(h.state.items[2]).toBe(before[2]);
  });

  it('a change costs about the same however many are open', { retry: 3 }, async () => { // a busy machine can spoil one try
    const h = await setup({ mode: 'undoable', items: rows(...Array.from({ length: 1000 }, (_, n) => `${n}`)), pageSize: 1000 });
    /** The time 50 changes take: the best of four, as the machine may be busy with something else. */
    const timeOf50 = (from: number) => Math.min(...[0, 1, 2, 3].map((part) => {
      const start = performance.now();
      for (let n = 0; n < 50; n++) void h.state.updateItem(`${from + part * 50 + n}`, { name: 'edited' });
      return performance.now() - start;
    }));
    const first = timeOf50(0);
    for (let n = 200; n < 800; n++) void h.state.updateItem(`${n}`, { name: 'edited' });
    const last = timeOf50(800);
    expect(h.state.items.every((x: Row) => x.name === 'edited')).toBe(true);
    expect(last / first).toBeLessThan(10); // about 3; about 20 when each open change is found by going through the list
  });
});

describe('undone in any order (#248)', () => {
  it('neighbours deleted come back in their places', async () => {
    for (const order of [[0, 1, 2], [2, 1, 0], [1, 0, 2], [1, 2, 0]]) {
      const h = await setup({ mode: 'undoable' });
      for (const id of ['1', '2', '3']) void h.state.deleteItem(id);
      for (const n of order) h.undo(n);
      expect(h.ids).toEqual(['1', '2', '3', '4']);
      expect(h.state.totalCount).toBe(4);
    }
  });

  it('an edit undone while its item is deleted is not in the item that comes back', async () => {
    const h = await setup({ mode: 'undoable' });
    void h.state.updateItem('2', { name: 'edited' });
    void h.state.deleteItem('2');
    h.undo(0);
    h.undo(1);
    expect(h.state.items).toEqual(rows('1', '2', '3', '4'));
  });

  it('an edit that settles while a delete is open stays in the item that comes back', async () => {
    const h = await setup({ mode: 'undoable' });
    const edit = h.state.updateItem('2', { name: 'edited' }, { mode: 'optimistic' });
    void h.state.deleteItem('2');
    await edit;
    h.undo(0);
    expect(h.state.items[1]).toEqual({ id: '2', name: 'edited' });
  });

  it('a list the host changed keeps its change, and loses what is taken back', async () => {
    const h = await setup({ mode: 'undoable' });
    void h.state.updateItem('2', { name: 'edited' });
    void h.state.deleteItem('3');
    h.state.replaceItems([{ id: 'x', name: 'host' }, ...h.state.items.map((x: Row) => (x.id === '1' ? { ...x, name: 'host' } : { ...x }))]);
    expect(h.ids).toEqual(['x', '1', '2', '4']);
    h.undo(0);
    h.undo(1);
    expect(h.state.items).toEqual([{ id: 'x', name: 'host' }, { id: '1', name: 'host' }, ...rows('2', '3', '4')]);
  });
});

describe('what the host took out of the list, or reads itself (#252)', () => {
  const edited = { id: '2', name: 'edited' };

  it('a new row the host hides is counted once, whatever becomes of its create', async () => {
    for (const isRefused of [false, true]) {
      const h = await setup({ assigns: 'c1' });
      h.isRefused.create = isRefused;
      h.state.createItem({ name: 'new' }).catch(() => {});
      expect(h.state.totalCount).toBe(5);
      h.state.replaceItems(h.state.items.slice(0, 4));
      await h.settle();
      expect(h.state.totalCount).toBe(isRefused ? 4 : 5);
    }
    const h = await setup({ mode: 'undoable' });
    void h.state.createItem({ name: 'new' });
    h.state.replaceItems(h.state.items.slice(0, 4));
    h.undo(0);
    expect(h.state.totalCount).toBe(4);
  });

  it('a new row the host hides and shows again, or that is read again, is counted once', async () => {
    const h = await setup({ assigns: 'c1' });
    void h.state.createItem({ name: 'new' });
    const all = h.state.items;
    h.state.replaceItems(all.slice(0, 4));
    h.state.replaceItems(all);
    await h.settle();
    expect([h.ids.length, h.state.totalCount]).toEqual([5, 5]);
    const again = await setup({ assigns: 'c1' });
    void again.state.createItem({ name: 'new' });
    again.state.replaceItems(again.state.items.slice(0, 4));
    await again.state.fetchData();
    const { totalCount, items } = again.state;
    expect(totalCount).toBe(items.length);
    await again.settle();
    expect(again.state.totalCount).toBe(again.state.items.length);
  });

  it('an undo that a listener interrupts is still an undo', async () => {
    const h = await setup({ mode: 'undoable' });
    void h.state.updateItem('2', { name: 'edited' });
    h.faults.onSet = 1;
    expect(() => h.undo(0)).toThrow('listener');
    expect(h.state.pending).toEqual({});
    expect(h.seen.at(-1)!.kind).toBe('undone');
    await h.settle();
    expect(h.sent).toEqual([]);
  });

  it.each([true, false])('a hidden row put back after its change was undone is as it was (a copy: %s)', async (isCopy) => {
    const h = await setup({ mode: 'undoable' });
    void h.state.updateItem('2', { name: 'edited' });
    const all: Row[] = h.state.items;
    expect(all[1]).toEqual(edited);
    h.state.replaceItems(all.filter((x) => x.id !== '2'));
    h.undo(0);
    h.state.replaceItems(isCopy ? all.map((x) => ({ ...x })) : all);
    void h.state.updateItem('1', { name: 'other' });
    expect(h.state.items[1]).toEqual({ id: '2', name: 'item 2' });
  });

  it.each([true, false])('a hidden new row put back after it was stored has its id, and can be changed (a copy: %s)', async (isCopy) => {
    const h = await setup({ assigns: 'c1' });
    void h.state.createItem({ name: 'new' });
    const all: Row[] = h.state.items;
    // The host keeps the row out of the list when it comes with the answer.
    h.state.replaceItems(all.slice(0, 4));
    await h.settle();
    h.state.replaceItems(all.slice(0, 4));
    h.state.replaceItems(isCopy ? all.map((x) => ({ ...x })) : all);
    await h.state.updateItem('c1', { name: 'edited' });
    expect(h.state.items.at(-1)).toEqual({ id: 'c1', name: 'edited' });
    expect(h.ids).toEqual(['1', '2', '3', '4', 'c1']);
  });

  it('a hidden row that is changed or deleted by its id, and put back as it was', async () => {
    const h = await setup();
    const all: Row[] = h.state.items;
    h.state.replaceItems(all.slice(0, 1));
    await h.state.updateItem('2', { name: 'edited' });
    await h.settle();
    await h.state.deleteItem('3');
    h.state.replaceItems(all);
    await h.state.updateItem('1', { name: 'other' });
    expect(h.state.items).toEqual([{ id: '1', name: 'other' }, edited, { id: '4', name: 'item 4' }]);
  });

  it('what the host changed itself in a row it puts back stays', async () => {
    const h = await setup();
    const all: Row[] = h.state.items;
    h.state.replaceItems(all.slice(0, 1));
    h.state.replaceItems([all[0], { id: '2', name: 'by the host' }]);
    await h.state.updateItem('1', { name: 'other' });
    expect(h.state.items[1]).toEqual({ id: '2', name: 'by the host' });
  });

  it('an older item with the id of a new one is not taken for it when the host lists it', async () => {
    const h = await setup({ items: rows('1', '2', '3'), pageSize: 2 });
    h.state.setItems(rows('3'), 3);
    h.state.createItem({ id: '2', name: 'new' }).catch(() => {});
    h.state.updateItem('2', { name: 'edited' }).catch(() => {});
    h.state.setItems(rows('3'), 3);
    h.state.setItems(rows('1', '2'), 3);
    void h.state.updateItem('1', { name: 'other' });
    expect(h.state.items).toEqual([{ id: '1', name: 'other' }, { id: '2', name: 'item 2' }]);
    await h.settle();
    expect(h.state.items).toEqual([{ id: '1', name: 'other' }, { id: '2', name: 'item 2' }]);
  });

  it('nor once that one is stored under another id', async () => {
    const h = await setup({ items: rows('1', '2', '3'), assigns: 'c1' });
    h.state.setItems(rows('3'), 3);
    void h.state.createItem({ id: '2', name: 'new' });
    h.state.setItems(rows('1'), 3);
    await h.settle();
    h.state.setItems(rows('1', '2'), 4);
    await h.state.updateItem('1', { name: 'other' });
    expect(h.state.items).toEqual([{ id: '1', name: 'other' }, { id: '2', name: 'item 2' }]);
    await h.state.updateItem('2', edited);
    expect(h.sent.at(-1)).toBe('update 2');
  });

  it.each(['undone', 'refused'])('the row of a new item whose create was %s is not counted when the host puts it back', async (how) => {
    for (const isCopy of [false, true]) {
      const h = await setup({ mode: how === 'undone' ? 'undoable' : 'optimistic' });
      h.isRefused.create = true;
      h.state.createItem({ name: 'new' }).catch(() => {});
      const all = h.state.items.map((x: Row) => (isCopy ? { ...x } : x));
      h.state.replaceItems(h.state.items.slice(0, 4));
      if (how === 'undone') h.undo(0);
      else await h.settle();
      h.state.replaceItems(all);
      await h.state.updateItem('1', { name: 'other' }, { mode: 'optimistic' });
      expect([h.ids, h.state.totalCount]).toEqual([['1', '2', '3', '4'], 4]);
    }
  });

  it('nor is one that is in the list already, under the id it was stored with', async () => {
    const h = await setup({ assigns: 'c1' });
    void h.state.createItem({ name: 'new' });
    const kept = h.state.items[4];
    h.state.replaceItems(h.state.items.slice(0, 4));
    await h.settle();
    h.state.replaceItems([...h.state.items, kept]);
    await h.state.updateItem('1', { name: 'other' }, { mode: 'optimistic' });
    expect([h.ids, h.state.totalCount]).toEqual([['1', '2', '3', '4', 'c1'], 5]);
  });

  it('a fetch that fails does not count a hidden new row again', async () => {
    const h = await setup({ assigns: 'c1' });
    void h.state.createItem({ name: 'new' });
    h.state.replaceItems(h.state.items.slice(0, 4));
    h.provider.getList = () => Promise.reject(new Error('offline'));
    await h.state.fetchData();
    await h.settle();
    expect([h.ids, h.state.totalCount]).toEqual([['1', '2', '3', '4', 'c1'], 5]);
  });

  it('a new row whose fields the host sets is that row, in a list read anew too', async () => {
    for (const give of ['setItems', 'replaceItems']) {
      const h = await setup({ mode: 'undoable' });
      void h.state.createItem({ id: '9', name: 'new' });
      h.state[give](h.state.items.map((x: Row, n: number) => ({ ...x, name: `row ${n}` })), 5);
      h.state.updateItem('9', { name: 'edited' }).catch(() => {});
      h.undo(0);
      await h.settle();
      expect([h.ids, h.state.totalCount, h.sent]).toEqual([['1', '2', '3', '4'], 4, []]);
    }
  });

  it('a row put back has what was answered while it was hidden, and nothing from before', async () => {
    const h = await setup();
    const { update } = h.provider;
    h.provider.update = async (id: string, data: Partial<Row>) => void (await update(id, data)) as unknown as Row; // answers without the item
    await h.state.updateItem('2', { name: 'edited' });
    await h.inner.update('2', { name: 'by another client' });
    await h.state.fetchData();
    void h.state.updateItem('2', { note: 'later' });
    const all = h.state.items;
    h.state.replaceItems(h.state.items.filter((x: Row) => x.id !== '2'));
    await h.settle();
    h.state.replaceItems(all);
    await h.state.updateItem('1', { name: 'other' }, { mode: 'optimistic' });
    expect(h.state.items[1]).toEqual({ id: '2', name: 'by another client', note: 'later' });
  });

  it('rows of a list the host read, hidden at once and put back after a delete, are as they are now', async () => {
    const h = await setup();
    const read = rows('1', '2', '3', '4');
    h.state.setItems(read, 4);
    h.state.replaceItems(read.slice(0, 1));
    await h.state.updateItem('3', { name: 'edited' });
    await h.state.deleteItem('2');
    h.state.replaceItems(read);
    await h.state.updateItem('1', { name: 'other' }, { mode: 'optimistic' });
    expect(h.state.items).toEqual([{ id: '1', name: 'other' }, { id: '3', name: 'edited' }, { id: '4', name: 'item 4' }]);
  });

  it('a new row that was hidden is that row when the host puts it back with other fields', async () => {
    const h = await setup({ mode: 'undoable' });
    void h.state.createItem({ id: '9', name: 'new' });
    const row = h.state.items[4];
    h.state.replaceItems(h.state.items.slice(0, 4));
    h.state.replaceItems([...h.state.items, { ...row, name: 'by the host' }]);
    h.state.updateItem('9', { name: 'edited' }).catch(() => {});
    h.undo(0);
    await h.settle();
    expect([h.ids, h.state.totalCount, h.sent]).toEqual([['1', '2', '3', '4'], 4, []]);
  });

  it('a row put back, and then changed by the host in another field, has the answer in the others', async () => {
    const h = await setup();
    const all = h.state.items;
    h.state.replaceItems(all.filter((x: Row) => x.id !== '2'));
    await h.state.updateItem('2', { name: 'edited' });
    h.state.replaceItems(all);
    h.state.replaceItems(h.state.items.map((x: Row) => (x.id === '2' ? { ...x, note: 'by the host' } : x)));
    void h.state.updateItem('1', { name: 'other' });
    expect(h.state.items[1]).toEqual({ id: '2', name: 'edited', note: 'by the host' });
  });

  it('a row that is not in the list is left out of a total that counts it', async () => {
    for (const give of [(s: any, all: Row[]) => { s().setItems(all); s().replaceItems([...all].reverse()); }, (s: any, all: Row[]) => s().replaceItems(all, all.length)]) {
      const h = await setup({ mode: 'undoable' });
      void h.state.createItem({ name: 'new' });
      const all = h.state.items;
      h.state.replaceItems(all.slice(0, 4));
      h.undo(0);
      give(() => h.state, all);
      void h.state.updateItem('1', { name: 'other' });
      expect([h.ids.sort(), h.state.totalCount]).toEqual([['1', '2', '3', '4'], 4]);
    }
  });

  it('a hidden new row is counted once, also when the total was another since', async () => {
    for (const isRefused of [false, true]) {
      const h = await setup();
      h.isRefused.create = isRefused;
      h.state.createItem({ name: 'new' }).catch(() => {});
      await h.inner.create({ id: '5', name: 'by another client' });
      await h.state.fetchData();
      expect(h.state.totalCount).toBe(6);
      h.state.replaceItems(h.state.items.filter((x: Row) => x.id !== 'tmp1'));
      await h.settle();
      expect(h.state.totalCount).toBe(isRefused ? 5 : 6);
    }
  });

  it('a row the host holds from before it was put right is not taken for an edit of its own', async () => {
    const h = await setup();
    const all = h.state.items;
    h.state.replaceItems(all.filter((x: Row) => x.id !== '2'));
    await h.state.updateItem('2', { name: 'edited' });
    h.state.replaceItems(all);
    h.state.replaceItems([...all].reverse()); // the same rows again, before the list is shown anew
    void h.state.updateItem('1', { name: 'other' });
    expect(h.state.items[2]).toEqual({ id: '2', name: 'edited' });
    // A list it read while an edit was open, hidden at once.
    void h.state.updateItem('3', { name: 'first' });
    const read = rows('1', '2', '3', '4');
    h.state.setItems(read, 4);
    h.state.replaceItems([]);
    await h.settle();
    h.state.replaceItems(read);
    await h.state.updateItem('1', { name: 'last' });
    expect(h.state.items[2]).toEqual({ id: '3', name: 'first' });
  });

  it('a row put back in any state it was shown in is as it is now', async () => {
    const h = await setup();
    const without = () => h.state.replaceItems(h.state.items.filter((x: Row) => x.id !== '2'));
    void h.state.updateItem('2', { name: 'a' });
    const first: Row[] = h.state.items;
    without();
    void h.state.updateItem('2', { name: 'b' });
    h.state.replaceItems(first);
    void h.state.updateItem('1', { name: 'other' });
    without();
    await h.settle();
    h.state.replaceItems(first);
    await h.state.updateItem('1', { name: 'last' });
    expect(h.state.items[1]).toEqual({ id: '2', name: 'b' });
  });

  it('so is a new one that was stored, and changed, while it was hidden', async () => {
    const h = await setup({ assigns: 'c1' });
    void h.state.createItem({ name: 'new' });
    const first: Row[] = h.state.items;
    h.state.replaceItems(first.slice(0, 4));
    await h.settle();
    h.state.replaceItems(first);
    void h.state.updateItem('c1', { name: 'edited' });
    h.state.replaceItems(h.state.items.slice(0, 4));
    await h.settle();
    h.state.replaceItems(first);
    await h.state.updateItem('1', { name: 'other' });
    expect(h.state.items.at(-1)).toEqual({ id: 'c1', name: 'edited' });
  });

  it('a list the host reads itself is as it was read, also where it has the value of a change that was undone', async () => {
    const h = await setup({ mode: 'undoable' });
    void h.state.updateItem('2', { name: 'done' });
    h.state.setItems(rows('3', '4'), 4);
    h.undo(0);
    h.state.setItems([{ id: '1', name: 'item 1' }, { id: '2', name: 'done' }], 4); // another client did it
    void h.state.updateItem('1', { name: 'other' });
    expect(h.state.items[1]).toEqual({ id: '2', name: 'done' });
  });

  it('a count the host gives is of its list, also when it is the count there was', async () => {
    for (const isUndone of [false, true]) {
      const h = await setup({ mode: isUndone ? 'undoable' : 'optimistic', assigns: 'c1' });
      void h.state.createItem({ name: 'new' });
      h.state.setItems(rows('1', '2', '3', '4', '5'), 5);
      if (isUndone) h.undo(0);
      else await h.settle();
      expect(h.state.totalCount).toBe(h.state.items.length);
    }
  });

  it('a refused create that the provider stored after all is shown when the host lists it, though it is the very object', async () => {
    const h = await setup();
    const kept: Row[] = [];
    Object.assign(h.provider, { create: async (item: Row) => { kept.push(item); throw new Error('timeout'); } });
    h.state.createItem({ id: '9', name: 'new' }).catch(() => {});
    h.state.replaceItems(h.state.items.slice(0, 4));
    await h.settle();
    h.state.setItems([...h.state.items, ...kept]);
    await h.state.updateItem('1', { name: 'other' });
    expect(h.ids).toEqual(['1', '2', '3', '4', '9']);
  });

  it('a new item with the id of a deleted one keeps its place when the list was read in between', async () => {
    const h = await setup({ items: rows('1', '2', '3'), assigns: '2' });
    h.isHeld.create = false;
    let answer = () => {};
    const { create } = h.provider;
    Object.assign(h.provider, { create: async (data: Row) => { const stored = await create(data); await new Promise<void>((go) => (answer = go)); return stored; } });
    const deleting = h.inner.delete('2'); // on the server, by the delete below
    await deleting;
    Object.assign(h.provider, { delete: async () => {} });
    void h.state.createItem({ name: 'new' });
    await h.state.deleteItem('2');
    await tick();
    await h.state.fetchData();
    const before = h.ids.indexOf('2');
    void h.state.createItem({ id: '7', name: 'after' }, { mode: 'undoable' });
    answer();
    await tick();
    expect(before).toBeGreaterThan(-1);
    expect(h.ids.indexOf('2')).toBe(before);
  });
});

describe('an id that the server gives again after a delete (#277)', () => {
  /** A server that gives a new item the next id after the highest it has, and handles and answers a call when told to. */
  async function world() {
    const server = new Map(rows('1', '2', '3', '4').map((row) => [row.id, row]));
    const open: { name: string; handle: () => void; answer: () => void }[] = [];
    /** A call that is handled, and answered, when the test says so. */
    const call = <R>(name: string, act: () => R) => new Promise<R>((resolve) => {
      let done: { value: R } | undefined;
      const handle = () => { done ??= { value: act() }; };
      open.push({ name, handle, answer: () => { handle(); resolve(done!.value); } });
    });
    const handle = (name: string) => open.find((one) => one.name === name)!.handle();
    const answer = async (name: string) => {
      const [one] = open.splice(open.findIndex((other) => other.name === name), 1);
      expect(one!.name).toBe(name);
      one!.answer();
      await tick();
    };
    const store = (row: Row) => { server.set(row.id, row); return { ...row }; };
    const provider = {
      ...createInMemoryProvider<Row>([]),
      getList: () => call('list', () => ({ data: [...server.values()].map((row) => ({ ...row })), total: server.size })),
      create: (data: Partial<Row>) => call(`create ${data.name}`, () => store({ ...data, id: String(Math.max(...[...server.keys()].map(Number)) + 1) } as Row)),
      update: (id: string, data: Partial<Row>) => call(`update ${id}`, () => store({ ...server.get(id)!, ...data })),
      delete: (id: string) => call(`delete ${id}`, () => { server.delete(id); }),
    };
    let state: any;
    let made = 0;
    const seen: string[] = [];
    const onFeedback = (f: MutationFeedback) => { if (f.kind !== 'scheduled') seen.push(`${f.kind} ${f.mutation.kind}`); };
    state = createZustandStoreSlice<Row>(collection, provider, { mode: 'optimistic', newId: () => `tmp${++made}`, onFeedback })(
      (fn) => { state = { ...state, ...fn(state) }; }, () => state);
    const read = async () => { void state.fetchData(); await tick(); await answer('list'); };
    await read();
    return { state: () => state, server, store, seen, handle, answer, read, waiting: () => open.map((one) => one.name) };
  }

  it.each(['before', 'after'])('a delete of a new item that may be there is not said to be done: the first one is answered %s the id is used again', async (when) => {
    const { state, server, store, seen, handle, answer, read, waiting } = await world();
    void state().createItem({ name: 'slow' });
    await tick();
    store({ id: '5', name: 'of another client' });
    await read();
    void state().deleteItem('5');
    await tick();
    if (when === 'before') await answer('delete 5');
    else handle('delete 5');
    void state().createItem({ name: 'quick' });
    await tick();
    await answer('create quick'); // as 5
    if (when === 'after') await answer('delete 5');
    void state().deleteItem('5');
    await tick();
    await answer('delete 5');
    seen.length = 0;
    const asked = state().deleteItem('tmp1');
    asked.catch(() => {});
    await tick();
    await answer('create slow'); // as 5
    await expect(asked).rejects.toThrow('Item 5 may have been deleted: its delete was not sent');
    expect([seen, waiting()]).toEqual([['committed create', 'failed delete'], []]);
    await read();
    expect(state().items).toEqual([...server.values()]);
    expect(server.get('5')).toEqual({ id: '5', name: 'slow' });
  });

  it('an update of the deleted item is not shown on the one that another open create makes', async () => {
    const { state: now, handle, answer, read } = await world();
    const state = now();
    void state.createItem({ name: 'slow' });
    void state.createItem({ name: 'quick' });
    await tick();
    handle('create quick'); // as 5
    await read();
    void state.updateItem('5', { name: 'edited' });
    await tick();
    await answer('update 5');
    void state.deleteItem('tmp2');
    await tick();
    await answer('create quick');
    await answer('delete 5');
    await answer('create slow'); // as 5
    expect(now().items).toEqual([...rows('1', '2', '3', '4'), { id: '5', name: 'slow' }]);
  });
});
