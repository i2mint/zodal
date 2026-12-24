/**
 * Random runs of the slice against a small server that answers in any order, refuses, and may give its
 * own ids. Every item carries a `token` that the ids do not show, so a change that reaches another item
 * than the one it was asked of is seen, whatever the ids are.
 */
import { describe, it, expect } from 'vitest';
import { z } from 'zod';
import { defineCollection } from '@zodal/core';
import type { DataProvider, GetListParams } from '@zodal/store';
import { createZustandStoreSlice } from '../src/index.js';
import type { MutationFeedback } from '../src/index.js';

type Row = { id: string; token: string; note: string; tag: string };
const collection = defineCollection(z.object({ id: z.string(), token: z.string(), note: z.string(), tag: z.string() }));

/** mulberry32: a small seeded generator, so that a failing run can be run again. */
function generator(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const tick = () => new Promise<void>((done) => setImmediate(done));

interface Options {
  /** The server stores a new item under an id of its own. */
  assignsIds: boolean;
  /** That id is one more than the highest it has: the id of the last item is used again once it is deleted. */
  reusesIds?: boolean;
  /** Callers choose ids, from a few: they are used again, and collide. */
  givesIds: boolean;
  /** The list is a page: some items are not shown. */
  pageSize: number;
  /** The host also hides rows for longer, keeps what it was given, and reads lists itself. */
  isKeeping?: boolean;
}

async function play(seed: number, { assignsIds, reusesIds, givesIds, pageSize, isKeeping }: Options) {
  const random = generator(seed);
  const pick = <V>(list: readonly V[]): V => list[Math.floor(random() * list.length)]!;
  const story: string[] = [];
  const wrong: string[] = [];

  // ---- the server ----
  const server = new Map<string, Row>(['1', '2', '3', '4'].map((id) => [id, { id, token: `seed-${id}`, note: '', tag: '' }]));
  const waiting: { name: string; settle: (isRefused: boolean) => void }[] = [];
  let stored = 0;
  /** A call the test answers later: what it does is done when it is called, or when it is answered. */
  const call = <R>(name: string, act: () => R): Promise<R> =>
    new Promise((resolve, reject) => {
      const isEarly = random() < 0.5;
      const attempt = () => {
        try {
          const value = act();
          return () => resolve(value);
        } catch (error) {
          return () => reject(error);
        }
      };
      const early = isEarly ? attempt() : undefined;
      waiting.push({ name, settle: (isRefused) => (early ? early() : isRefused ? reject(new Error('refused')) : attempt()()) });
    });
  /** What was asked, by the token of the row it was asked of. */
  const askedOf = new Map<string, string>(); // note or tag of an update -> token
  const deletesAsked = new Set<string>();
  const provider = {
    getList: ({ pagination }: GetListParams) =>
      call('list', () => {
        const { page, pageSize: size } = pagination!;
        return { data: [...server.values()].slice((page - 1) * size, page * size).map((x) => ({ ...x })), total: server.size };
      }),
    create: (data: Partial<Row>) =>
      call(`create ${data.id} ${data.token}`, () => {
        const id = reusesIds ? String(Math.max(0, ...[...server.keys()].map(Number)) + 1) : assignsIds ? `s${++stored}` : data.id!;
        if (server.has(id)) throw new Error(`exists: ${id}`);
        server.set(id, { ...(data as Row), id });
        return { ...server.get(id)! };
      }),
    update: (id: string, data: Partial<Row>) =>
      call(`update ${id} ${JSON.stringify(data)}`, () => {
        const item = server.get(id);
        if (!item) throw new Error(`not found: ${id}`);
        const token = askedOf.get(Object.values(data)[0] as string);
        if (item.token !== token) wrong.push(`${JSON.stringify(data)} was asked of ${token} and reached ${item.token}`);
        server.set(id, { ...item, ...data });
        return { ...server.get(id)! };
      }),
    delete: (id: string) =>
      call(`delete ${id}`, () => {
        const item = server.get(id);
        if (!item) throw new Error(`not found: ${id}`);
        if (!deletesAsked.has(item.token)) wrong.push(`a delete reached ${item.token}`);
        server.delete(id);
      }),
  } as unknown as DataProvider<Row>;

  // ---- the host ----
  const scheduled: Extract<MutationFeedback, { kind: 'scheduled' }>[] = [];
  const retries: (() => Promise<void>)[] = [];
  /** The ids made up for new rows, which the host may still hold after the item got another. */
  const held = new Map<string, string>();
  /** The tokens of the items ticked. */
  const ticked = new Set<string>();
  /** The tokens of the items whose create has not been answered. */
  const unanswered = new Set<string>();
  /** The tokens of the items whose create was undone. */
  const undone = new Set<string>();
  let ids = 0;
  let state: any;
  const slice = createZustandStoreSlice<Row>(collection, provider, {
    undoSeconds: 3600,
    newId: () => `new-${++ids}`,
    onFeedback: (f) => {
      if (f.kind === 'scheduled') scheduled.push(f);
      if (f.kind === 'failed' && random() < 0.3) {
        retries.push(() => {
          if (f.mutation.kind === 'create') unanswered.add(held.get(f.mutation.itemId) ?? '');
          return f.retry();
        });
      }
      // A row that goes leaves the selection, also when its create is tried again.
      if (f.kind !== 'scheduled' && f.mutation.kind === 'create') unanswered.delete(held.get(f.mutation.itemId) ?? '');
      if (f.kind === 'failed' && f.mutation.kind === 'create') ticked.delete(held.get(f.mutation.itemId) ?? '');
    },
  });
  state = slice((fn) => { state = { ...state, ...fn(state) }; }, () => state);
  state.setPagination({ pageIndex: 0, pageSize });
  const fetched = state.fetchData();
  waiting.shift()!.settle(false);
  await fetched;

  let count = 0;
  const mode = () => ({ mode: pick(['optimistic', 'undoable', 'pessimistic'] as const) });
  const target = (): { id: string; token: string } | undefined => {
    if (held.size && random() < 0.2) {
      const [id, token] = pick([...held]);
      return { id, token };
    }
    return state.items.length ? pick(state.items as Row[]) : undefined;
  };
  /** The list has copies no mutation has seen: one put back after its change was undone is not known. */
  let copies: Row[] = [];
  let keptRows: Row[] = [];
  /** What the open updates shown in the list have set. */
  const openValues = new Set<string>();
  const steps: Record<string, () => void> = {
    create() {
      const token = `t${++count}`;
      const options = mode();
      const id = givesIds && random() < 0.7 ? pick(['1', '2', '3', '4', '5', '6']) : options.mode === 'pessimistic' ? `own-${count}` : undefined;
      if (id === undefined) held.set(`new-${ids + 1}`, token);
      story.push(`create ${id ?? `new-${ids + 1}`} ${token} ${options.mode}`);
      unanswered.add(token);
      void state.createItem({ ...(id === undefined ? {} : { id }), token, note: '', tag: '' }, options).catch(() => {});
    },
    update() {
      const row = target();
      if (!row) return;
      const value = `u${++count}`;
      const options = mode();
      askedOf.set(value, row.token);
      story.push(`update ${row.id} (${row.token}) ${value} ${options.mode}`);
      if (options.mode !== 'pessimistic') openValues.add(value);
      void state.updateItem(row.id, { [pick(['note', 'tag'])]: value }, options).catch(() => {}).then(() => openValues.delete(value));
    },
    delete() {
      const row = target();
      if (!row) return;
      const options = mode();
      deletesAsked.add(row.token);
      story.push(`delete ${row.id} (${row.token}) ${options.mode}`);
      void state.deleteItem(row.id, options).catch(() => {});
    },
    undo() {
      if (!scheduled.length) return;
      const [f] = scheduled.splice(Math.floor(random() * scheduled.length), 1);
      const isUndone = f!.undo();
      story.push(`undo ${f!.mutation.kind} ${f!.mutation.itemId}: ${isUndone}`);
      if (isUndone && f!.mutation.kind === 'create') undone.add(held.get(f!.mutation.itemId) ?? '');
    },
    flush() {
      story.push('flush');
      void state.flushMutations();
    },
    answer() {
      if (!waiting.length) return;
      const [one] = waiting.splice(Math.floor(random() * waiting.length), 1);
      const isRefused = random() < 0.25;
      story.push(`answer ${one!.name}${isRefused ? ' (refused, if it can be)' : ''}`);
      one!.settle(isRefused);
    },
    retry() {
      const again = retries.pop();
      if (!again) return;
      story.push('retry');
      void again().catch(() => {});
    },
    fetch() {
      const last = Math.max(0, Math.ceil(server.size / pageSize) - 1);
      state.setPagination({ pageIndex: Math.floor(random() * (last + 1)), pageSize });
      story.push(`fetch page ${state.pagination.pageIndex}`);
      void state.fetchData().then(() => (keptRows = []));
    },
    /** The host puts the rows in another order, and hands them back: they stay so. */
    sort() {
      const order = [...state.items].sort(() => random() - 0.5);
      story.push(`sort ${order.map((x: Row) => x.id)}`);
      state.replaceItems(order);
      expect(state.items.map((x: Row) => x.token), fails('the order')).toEqual(order.map((x: Row) => x.token));
    },
    /** The host hides some rows, something else happens, and it shows them again as they were. */
    hide() {
      if (givesIds) return; // a new item may have the id of a hidden one: this host tells rows apart by id
      if (copies.length) return;
      const before = [...state.items] as Row[];
      const hidden = before.filter(() => random() < 0.4);
      story.push(`hide ${hidden.map((x) => x.id)}`);
      state.replaceItems(before.filter((x) => !hidden.includes(x)));
      if (random() < 0.5) steps.update!();
      else {
        steps.undo!();
        isCounted = false;
      }
      const now = new Map((state.items as Row[]).map((x) => [x.id, x]));
      const back = before.flatMap((x) => now.get(x.id) ?? (hidden.includes(x) ? [x] : []));
      const others = (state.items as Row[]).filter((x) => !before.some((y) => y.id === x.id));
      story.push('show');
      state.replaceItems([...back, ...others]);
      // What the host shows again of a change taken back meanwhile goes with the next mutation.
      const row = (state.items as Row[]).find((x) => now.has(x.id));
      if (!row) return void state.replaceItems(back.filter((x) => !undone.has(x.token)));
      const value = `u${++count}`;
      askedOf.set(value, row.token);
      story.push(`update ${row.id} (${row.token}) ${value}`);
      void state.updateItem(row.id, { tag: value }, { mode: 'optimistic' }).catch(() => {});
    },
    /** The host hands the list back, copied. */
    copy() {
      story.push('copy');
      copies = state.items.map((x: Row) => ({ ...x }));
      state.replaceItems(copies);
    },
    /** The host hides rows, and keeps them as they were shown, until it has another list: a copy, of one with an open change. */
    keep() {
      const rows = (state.items as Row[]).filter(() => random() < 0.4);
      story.push(`keep ${rows.map((x) => x.id)}`);
      const isChanged = (x: Row) => openValues.has(x.note) || openValues.has(x.tag) || (held.get(x.id) === x.token && unanswered.has(x.token));
      keptRows.push(...rows.map((x) => (isChanged(x) && random() < 0.5 ? { ...x } : x)));
      state.replaceItems((state.items as Row[]).filter((x) => !rows.includes(x)));
    },
    /** It shows some of them again, as they were: of those it has no row of. */
    putBack() {
      const has = new Set((state.items as Row[]).map((x) => x.token));
      const back = keptRows.filter((x) => random() < 0.6 && !has.has(x.token) && has.add(x.token) && !undone.has(x.token));
      if (!back.length) return;
      story.push(`put back ${back.map((x) => `${x.id} (${x.token})`)}`);
      state.replaceItems([...state.items, ...back]);
    },
    /** It reads a list itself. */
    list() {
      const rows = [...server.values()].filter(() => random() < 0.7).map((x) => ({ ...x }));
      story.push(`list ${rows.map((x) => x.id)}`);
      keptRows = [];
      state.setItems(rows, server.size);
    },
    tick() {
      if (!state.items.length) return;
      const row = pick(state.items as Row[]);
      // Read before its create is answered: for that long, one item has two names.
      if (unanswered.has(row.token) && held.get(row.id) !== row.token) return;
      story.push(`tick ${row.id} (${row.token})`);
      state.toggleSelected(row.id);
      if (!ticked.delete(row.token)) ticked.add(row.token);
    },
  };
  /** A row that came or went while the host hid it is not in its count. */
  let isCounted = true;
  const names = ['create', 'create', 'update', 'update', 'update', 'delete', 'delete', 'undo', 'undo', 'flush', 'answer', 'answer', 'answer', 'answer', 'retry', 'fetch', 'copy', 'sort', 'hide', 'tick'];
  if (isKeeping) names.splice(names.indexOf('copy'), 4, 'keep', 'keep', 'putBack', 'putBack', 'list');
  const fails = (what: string) => `seed ${seed} ${JSON.stringify({ assignsIds, reusesIds, givesIds, pageSize })}: ${what}\n${story.join('\n')}`;
  const check = () => {
    expect(wrong, fails('a change reached another item')).toEqual([]);
    const shown = state.items.map((x: Row) => x.id);
    expect(new Set(shown).size, fails(`an id is shown twice: ${shown}`)).toBe(shown.length);
  };
  for (let i = 0; i < 40; i++) {
    const before: string[] = state.items.map((x: Row) => x.token);
    const name = pick(names);
    steps[name]!();
    if (!copies.some((x) => state.items.includes(x))) copies = [];
    await tick();
    check();
    // Rows may come and go; those that stay keep their order, unless the list is read again or sorted.
    const after: string[] = state.items.map((x: Row) => x.token);
    const isRead = isKeeping || name === 'sort' || name === 'hide' || (name === 'answer' && story.at(-1)?.startsWith('answer list'));
    // An item read before its create is answered is there twice for that long: left out.
    const once = (x: string) => [before, after].every((list) => list.filter((y) => y === x).length === 1);
    if (!isRead) expect(after.filter(once), fails('the order')).toEqual(before.filter(once));
  }

  // ---- all settles ----
  while (waiting.length || Object.values(state.pending ?? {}).some((m: any) => m.status !== 'failed')) {
    void state.flushMutations();
    await tick();
    steps.answer!();
    await tick();
    check();
  }
  return { state, server, ticked, fails, isCounted };
}

const FIRST = Number(process.env.FIRST ?? 1);
const RUNS = Number(process.env.RUNS ?? 100);

describe('random runs (#242, #236, #239)', () => {
  const cases: Options[] = [true, false].flatMap((assignsIds) => [true, false].map((givesIds) => ({ assignsIds, givesIds, pageSize: 100 })));
  cases.push({ assignsIds: true, reusesIds: true, givesIds: false, pageSize: 100 });

  it.each(cases)('the whole list: %o', async (options) => {
    for (let seed = FIRST; seed < FIRST + RUNS; seed++) {
      const { state, server, ticked, fails, isCounted } = await play(seed, options);
      const tokens = (rows: Iterable<Row>) => [...rows].map((x) => `${x.id}:${x.token}:${x.note}:${x.tag}`).sort();
      const [shown, there] = [tokens(state.items), tokens(server.values())];
      if (options.reusesIds) {
        // One of two new items can have the id the other had: which of them was deleted is not known, and the list may lack one.
        expect(shown.filter((x) => !there.includes(x)), fails('the list has what the server has not')).toEqual([]);
        continue;
      }
      expect(shown, fails(`the list is not what the server has: ${shown.filter((x) => !there.includes(x))} / ${there.filter((x) => !shown.includes(x))}`)).toEqual(there);
      const byId = (rows: Iterable<Row>) => [...rows].sort((a, b) => (a.id < b.id ? -1 : 1));
      expect(byId(state.items), fails('the list is not what the server has')).toEqual(byId(server.values()));
      if (isCounted) expect(state.totalCount, fails('the count')).toBe(server.size);
      if (options.givesIds || options.reusesIds) continue; // the host names items by id: one used again names the new item too
      const expected = [...server.values()].filter((x) => ticked.has(x.token)).map((x) => x.id);
      expect([...state.selection.ids].sort(), fails(`the selection; ticked: ${[...ticked]}`)).toEqual(expected.sort());
    }
  });

  it.each([
    [700839, 100],
    [696369, 100],
    [699698, 2],
  ])('an item whose id is used again leaves no row, and takes no change of the next one: run %i, pages of %i (#277)', async (seed, pageSize) => {
    const { state, server, fails } = await play(seed, { assignsIds: true, reusesIds: true, givesIds: false, pageSize });
    for (const row of state.items as Row[]) expect(row, fails(`row ${row.id} (${row.token})`)).toEqual(server.get(row.id));
  });

  it.each([true, false].map((assignsIds) => ({ assignsIds, givesIds: false, pageSize: 100, isKeeping: true })))('rows kept, put back and read by the host: %o', async (options) => {
    for (let seed = FIRST; seed < FIRST + RUNS; seed++) {
      const { state, server, fails } = await play(seed, options);
      for (const row of state.items as Row[]) expect(row, fails(`row ${row.id} (${row.token})`)).toEqual(server.get(row.id));
    }
  });

  it.each(cases.map((options) => ({ ...options, pageSize: 2 })))('a page of it: %o', async (options) => {
    for (let seed = FIRST; seed < FIRST + RUNS; seed++) {
      const { state, server, fails } = await play(seed, options);
      for (const row of state.items as Row[]) expect(row, fails(`row ${row.id}`)).toEqual(server.get(row.id));
    }
  });
});
