/**
 * What a mutation is asked of: an item, whatever happens to its id (#242, #236, #239), and mutations
 * undone in any order (#248).
 */
import { describe, it, expect } from 'vitest';
import { z } from 'zod';
import { defineCollection } from '@zodal/core';
import { createInMemoryProvider } from '@zodal/store';
import { createZustandStoreSlice } from '../src/index.js';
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
  });

  it('a row that nothing changed stays the same object', async () => {
    const h = await setup({ mode: 'undoable' });
    void h.state.updateItem('1', { name: 'edited' });
    const before = [...h.state.items];
    void h.state.updateItem('2', { name: 'edited' });
    expect(h.state.items[0]).toBe(before[0]);
    expect(h.state.items[2]).toBe(before[2]);
  });

  it('many changes to a long list are quick', async () => {
    const many = Array.from({ length: 5000 }, (_, n) => `${n}`);
    const h = await setup({ items: rows(...many), pageSize: 5000 });
    const start = performance.now();
    for (let n = 0; n < 300; n++) void h.state.updateItem(`${n}`, { name: 'edited' });
    const asked = performance.now() - start;
    await h.state.flushMutations();
    expect(h.state.items.filter((x: Row) => x.name === 'edited')).toHaveLength(300);
    expect(asked).toBeLessThan(1000); // about 100 ms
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
