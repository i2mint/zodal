/** Mutation modes (zodal#110), as the issue's acceptance states them. */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { z } from 'zod';
import { defineCollection } from '@zodal/core';
import { createInMemoryProvider } from '@zodal/store';
import type { DataProvider } from '@zodal/store';
import { createZustandStoreSlice, createMutations } from '../src/index.js';
import type { MutationFeedback } from '../src/index.js';

type Row = { id: string; name: string };
const collection = defineCollection(z.object({ id: z.string(), name: z.string() }));

function harness(provider: DataProvider<Row>, opts: Parameters<typeof createZustandStoreSlice<Row>>[2] = {}) {
  let state: any;
  const set = (fn: (s: any) => any) => (state = { ...state, ...fn(state) });
  const get = () => state;
  state = createZustandStoreSlice<Row>(collection, provider, opts)(set, get);
  return { get state() { return state; } };
}

const gate = () => {
  let release!: () => void;
  let fail!: (e: unknown) => void;
  const promise = new Promise<void>((r, j) => ((release = r), (fail = j)));
  return { promise, release, fail };
};

describe('optimistic', () => {
  it('shows an update at once, pending, then the provider answer', async () => {
    const inner = createInMemoryProvider<Row>([{ id: '1', name: 'old' }]);
    const g = gate();
    const provider = { ...inner, update: async (id: string, d: Partial<Row>) => (await g.promise, inner.update(id, d)) };
    const h = harness(provider, { mode: 'optimistic' });
    await h.state.fetchData();
    const done = h.state.updateItem('1', { name: 'new' });
    expect(h.state.items[0].name).toBe('new');
    expect(Object.values(h.state.pending)).toMatchObject([{ kind: 'update', itemId: '1', status: 'pending' }]);
    g.release();
    await done;
    expect(h.state.pending).toEqual({});
  });
  it('a failure restores the item, marks it failed and offers a working retry', async () => {
    const inner = createInMemoryProvider<Row>([{ id: '1', name: 'old' }, { id: '2', name: 'other' }]);
    let fails = 1;
    const provider = { ...inner, update: (id: string, d: Partial<Row>) => (fails-- > 0 ? Promise.reject(new Error('503')) : inner.update(id, d)) };
    const seen: MutationFeedback[] = [];
    const h = harness(provider, { mode: 'optimistic', onFeedback: (f) => seen.push(f) });
    await h.state.fetchData();
    await expect(h.state.updateItem('1', { name: 'new' })).rejects.toThrow('503');
    expect(h.state.items.map((r: Row) => r.name)).toEqual(['old', 'other']);
    const failed = Object.values(h.state.pending) as any[];
    expect(failed[0]).toMatchObject({ status: 'failed' });
    const rolled = seen.find((f) => f.kind === 'failed') as Extract<MutationFeedback, { kind: 'failed' }>;
    await rolled.retry();
    expect(h.state.items[0].name).toBe('new');
    expect((await inner.getOne('1')).name).toBe('new');
    expect(h.state.pending).toEqual({});
  });
  it('a created item keeps its client id, and a failed delete puts the item back in place', async () => {
    const inner = createInMemoryProvider<Row>([{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }, { id: 'c', name: 'C' }]);
    const provider = { ...inner, delete: () => Promise.reject(new Error('nope')) };
    const h = harness(provider, { mode: 'optimistic', newId: () => 'client-1' });
    await h.state.fetchData();
    const created = await h.state.createItem({ name: 'D' });
    expect(created.id).toBe('client-1');
    expect((await inner.getOne('client-1')).name).toBe('D');
    await expect(h.state.deleteItem('b')).rejects.toThrow('nope');
    expect(h.state.items.map((r: Row) => r.id)).toEqual(['a', 'b', 'c', 'client-1']);
  });
});

describe('undoable', () => {
  it('sends nothing within the Undo window; Undo restores; the window ending sends', async () => {
    vi.useFakeTimers();
    try {
      const inner = createInMemoryProvider<Row>([{ id: '1', name: 'A' }, { id: '2', name: 'B' }]);
      const del = vi.fn((id: string) => inner.delete(id));
      const seen: MutationFeedback[] = [];
      const h = harness({ ...inner, delete: del }, { mode: 'undoable', undoSeconds: 5, onFeedback: (f) => seen.push(f) });
      await h.state.fetchData();
      const first = h.state.deleteItem('1');
      expect(h.state.items.map((r: Row) => r.id)).toEqual(['2']);
      vi.advanceTimersByTime(4000);
      expect(del).not.toHaveBeenCalled();
      expect((seen.find((f) => f.kind === 'scheduled') as any).undo()).toBe(true);
      expect(await first).toBeUndefined();
      expect(h.state.items.map((r: Row) => r.id)).toEqual(['1', '2']);
      const second = h.state.deleteItem('2');
      await vi.advanceTimersByTimeAsync(5000);
      await second;
      expect(del).toHaveBeenCalledTimes(1);
      expect(del).toHaveBeenCalledWith('2');
    } finally {
      vi.useRealTimers();
    }
  });
  it('offers Undo for ten seconds by default (#146)', async () => {
    vi.useFakeTimers();
    try {
      const inner = createInMemoryProvider<Row>([{ id: '1', name: 'A' }]);
      const del = vi.fn((id: string) => inner.delete(id));
      const seen: MutationFeedback[] = [];
      const h = harness({ ...inner, delete: del }, { mode: 'undoable', onFeedback: (f) => seen.push(f) });
      await h.state.fetchData();
      const done = h.state.deleteItem('1');
      expect((seen[0] as any).seconds).toBe(10);
      await vi.advanceTimersByTimeAsync(9_900);
      expect(del).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(100);
      await done;
      expect(del).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
  it('flush sends what is waiting', async () => {
    const inner = createInMemoryProvider<Row>([{ id: '1', name: 'A' }]);
    const h = harness(inner, { mode: 'undoable', undoSeconds: 60 });
    await h.state.fetchData();
    const p = h.state.updateItem('1', { name: 'Z' });
    await h.state.flushMutations();
    await p;
    expect((await inner.getOne('1')).name).toBe('Z');
  });
});

describe('pessimistic (default)', () => {
  it('shows nothing until the provider answers, as before', async () => {
    const inner = createInMemoryProvider<Row>([{ id: '1', name: 'old' }]);
    const g = gate();
    const h = harness({ ...inner, update: async (id: string, d: Partial<Row>) => (await g.promise, inner.update(id, d)) });
    await h.state.fetchData();
    const done = h.state.updateItem('1', { name: 'new' });
    expect(h.state.items[0].name).toBe('old');
    g.release();
    await done;
    expect(h.state.items[0].name).toBe('new');
  });
  it('a per-call mode overrides the slice mode, and mutations of one item go in order', async () => {
    const inner = createInMemoryProvider<Row>([{ id: '1', name: 'a' }]);
    const order: string[] = [];
    const provider = { ...inner, update: async (id: string, d: Partial<Row>) => (order.push(String(d.name)), inner.update(id, d)) };
    let state: any;
    const set = (fn: (s: any) => any) => (state = { ...state, ...fn(state) });
    state = { items: [{ id: '1', name: 'a' }], totalCount: 1 };
    const m = createMutations<Row>(provider, () => state, set);
    await Promise.all([m.update('1', { name: 'b' }, { mode: 'optimistic' }), m.update('1', { name: 'c' }, { mode: 'optimistic' })]);
    expect(order).toEqual(['b', 'c']);
    expect(state.items[0].name).toBe('c');
  });
});

describe('review fixes (zodal#110)', () => {
  it('a provider that assigns its own id re-keys the optimistic row instead of duplicating it', async () => {
    const inner = createInMemoryProvider<Row>([]);
    const provider = { ...inner, create: (d: Partial<Row>) => inner.create({ ...d, id: 'server-7' }) };
    const h = harness(provider, { mode: 'optimistic', newId: () => 'tmp' });
    await h.state.fetchData();
    await h.state.createItem({ name: 'X' });
    expect(h.state.items.map((r: Row) => r.id)).toEqual(['server-7']);
    expect(h.state.totalCount).toBe(1);
  });
  it('a failed update takes back only its own fields, and keeps a later edit', async () => {
    const inner = createInMemoryProvider<any>([{ id: '1', name: 'n0', note: 'x0' }]);
    let call = 0;
    const g = gate();
    const provider = { ...inner, update: async (id: string, d: any) => (++call === 1 ? (await g.promise, Promise.reject(new Error('503'))) : inner.update(id, d)) };
    const h = harness(provider, { mode: 'optimistic' });
    await h.state.fetchData();
    const a = h.state.updateItem('1', { name: 'n1' });
    const b = h.state.updateItem('1', { note: 'x1' });
    g.release();
    await expect(a).rejects.toThrow('503');
    await b;
    expect(h.state.items[0]).toMatchObject({ name: 'n0', note: 'x1' });
  });
  it('a refetch mid-mutation keeps the unsettled change visible', async () => {
    vi.useFakeTimers();
    try {
      const inner = createInMemoryProvider<Row>([{ id: '1', name: 'A' }, { id: '2', name: 'B' }]);
      const h = harness(inner, { mode: 'undoable', undoSeconds: 5 });
      await h.state.fetchData();
      const p = h.state.deleteItem('1');
      await h.state.fetchData();
      expect(h.state.items.map((r: Row) => r.id)).toEqual(['2']);
      await vi.advanceTimersByTimeAsync(5000);
      await p;
      await h.state.fetchData();
      expect(h.state.items.map((r: Row) => r.id)).toEqual(['2']);
    } finally {
      vi.useRealTimers();
    }
  });
  it('ignored promises never reject unhandled; a failed mutation can be dismissed', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (e: unknown) => unhandled.push(e);
    process.on('unhandledRejection', onUnhandled);
    try {
      const inner = createInMemoryProvider<Row>([{ id: '1', name: 'A' }]);
      const h = harness({ ...inner, update: () => Promise.reject(new Error('down')) }, { mode: 'optimistic' });
      await h.state.fetchData();
      void h.state.updateItem('1', { name: 'Z' });
      await new Promise((r) => setTimeout(r, 10));
      expect(unhandled).toEqual([]);
      const [mid] = Object.keys(h.state.pending);
      h.state.dismissMutation(mid);
      expect(h.state.pending).toEqual({});
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
  it('a failed delete returns next to its old neighbour; undoing a create drops its scheduled update', async () => {
    vi.useFakeTimers();
    try {
      const inner = createInMemoryProvider<Row>([{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }]);
      const seen: MutationFeedback[] = [];
      const h = harness({ ...inner, delete: () => Promise.reject(new Error('no')) }, { mode: 'undoable', undoSeconds: 5, onFeedback: (f) => seen.push(f), newId: () => 'n' });
      await h.state.fetchData();
      void h.state.createItem({ name: 'N' });
      void h.state.updateItem('n', { name: 'N2' });
      (seen.find((f) => f.kind === 'scheduled' && f.mutation.kind === 'create') as any).undo();
      expect(h.state.items.map((r: Row) => r.id)).toEqual(['a', 'b']);
      expect(h.state.pending).toEqual({});
      void h.state.deleteItem('b');
      h.state.setItems([{ id: 'z', name: 'Z' }, ...h.state.items]);
      await vi.advanceTimersByTimeAsync(5000);
      expect(h.state.items.map((r: Row) => r.id)).toEqual(['z', 'a', 'b']);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('a held Undo window (zodal#146)', () => {
  const scheduled = async (opts: Parameters<typeof createZustandStoreSlice<Row>>[2] = {}) => {
    vi.useFakeTimers();
    const inner = createInMemoryProvider<Row>([{ id: '1', name: 'old' }]);
    const send = vi.fn(inner.delete);
    let offer!: Extract<MutationFeedback, { kind: 'scheduled' }>;
    const h = harness({ ...inner, delete: send }, {
      mode: 'undoable',
      undoSeconds: 10,
      onFeedback: (f) => {
        if (f.kind === 'scheduled') offer = f;
      },
      ...opts,
    });
    await h.state.fetchData();
    void h.state.deleteItem('1');
    return { h, send, offer };
  };
  const wait = (seconds: number) => vi.advanceTimersByTimeAsync(seconds * 1000);
  afterEach(() => vi.useRealTimers());

  it('sends nothing while held, then waits only what was left', async () => {
    const { send, offer } = await scheduled();
    await wait(3);
    expect(offer.hold(true)).toBe(true);
    await wait(60);
    expect(send).not.toHaveBeenCalled();
    offer.hold(false);
    await wait(6.9);
    expect(send).not.toHaveBeenCalled();
    await wait(0.2);
    expect(send).toHaveBeenCalledTimes(1);
    expect(offer.hold(true)).toBe(false);
  });

  it('resumes with a few seconds left at least, and repeated calls do not shift the clock', async () => {
    const { send, offer } = await scheduled({ undoResumeMinSeconds: 4 });
    await wait(9);
    offer.hold(true);
    offer.hold(true);
    offer.hold(false);
    await wait(2);
    offer.hold(false);
    await wait(1.9);
    expect(send).not.toHaveBeenCalled();
    await wait(0.2);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('can still be undone while held, and flush sends a held window', async () => {
    const first = await scheduled();
    first.offer.hold(true);
    expect(first.offer.undo()).toBe(true);
    await wait(60);
    expect(first.send).not.toHaveBeenCalled();
    expect(first.h.state.items).toHaveLength(1);

    const second = await scheduled();
    second.offer.hold(true);
    await second.h.state.flushMutations();
    expect(second.send).toHaveBeenCalledTimes(1);
  });
});
