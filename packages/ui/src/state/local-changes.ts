/**
 * The changes a list shows before the provider has answered them, as a log over the list as the
 * provider last gave it. What is shown is always `base` with the log applied to it, in the order the
 * changes were asked for. So taking a change back is leaving it out of the log: nothing is undone by
 * hand, and changes may settle, fail or be undone in any order.
 *
 * - **A change is asked of an item, not of an id.** The item a create makes has an identity of its own
 *   ({@link Target}): what is asked of it reaches it under whatever id it is stored with, and never
 *   reaches another item that has, or had, the same id.
 * - **An answered change stays in the log until those before it have settled**, so an answer moves no row.
 * - **The host may change the list too** (it owns it): what it changed is carried over to `base`, and the
 *   local changes are not taken for the provider's ({@link LocalChanges.sync}).
 *
 * Pure data: no provider, no timers, no feedback. {@link createMutations} runs the mutations.
 */

/** The item a change is asked of. One object per item, whatever its id is, was, or is used for later. */
export interface Target {
  /** The id it was first known by: of a new item, the one its row has until the provider has stored it. */
  readonly id: string;
  /** The id the provider has it under; none while its create is open, or when that was refused. */
  storedId?: string;
  /** Deleted: another item may have its id now. */
  isGone?: boolean;
}

/** The id of a target now: the one it was stored with, once it is. */
export const idNow = ({ id, storedId }: Target): string => storedId ?? id;

/** What a change does to the list. */
export type Effect<T> = { kind: 'create'; item: T } | { kind: 'update'; data: Partial<T> } | { kind: 'delete' };

export interface Change<T> {
  readonly target: Target;
  readonly effect: Effect<T>;
  /** Shown before the provider answers. */
  readonly isLocal: boolean;
  /** Set when the provider has carried it out: the item it gave, if it gave one. */
  answer?: { item?: T };
  /** Of a create that was sent: what was answered since, and whether the list had an item with its id then. */
  sent?: { since: Change<T>[]; hadId: boolean };
}

export interface LocalChanges<T> {
  /** Take `items` for the list now, when it is not the one these changes gave: the host changed it, or read it anew. */
  sync(items: T[]): void;
  /** The list with the changes in it, and where it has the rows of open creates. */
  current(): { items: T[]; made: Map<Target, number> };
  /** Tell the next `sync` that a list is the one `current` gave. */
  shown(items: T[]): void;
  add(change: Change<T>): void;
  /** Leave a change out: it failed, or was undone. */
  drop(change: Change<T>): void;
  /** A change is sent now. It comes after those the provider has answered for its item, which may have been asked for later. */
  sent(change: Change<T>): void;
  /** Open changes (not answered), in the order they were asked for. */
  open(): Change<T>[];
  /** The item a row shown under `id` is, else the one being made under it; none when it is neither. */
  targetOf(id: string): Target | undefined;
  /** The item the provider has under `id`. */
  storedAs(id: string): Target;
  /** The provider has carried a change out: the item it gave, if it gave one. */
  answered(change: Change<T>, item: T | undefined): void;
  /** A list just read, with the open changes in it. */
  overlay(items: readonly T[]): T[];
}

/** One row while the changes are applied. */
interface Row<T> {
  item: T;
  /** The row without the open changes; none for the row of an open create. */
  settled?: T;
  /** Of the row of an open create: the item it makes. */
  made?: Target;
}

/** The rows of a list, in order, found by id or by the create that made them. */
interface Rows<T> {
  /** The row a target is, if the list has it. */
  find(target: Target): Row<T> | undefined;
  withId(id: string): Row<T> | undefined;
  /** Change a row in place. */
  put(row: Row<T>, change: Partial<Row<T>>): void;
  add(row: Row<T>): void;
  remove(row: Row<T>): void;
  all(): Row<T>[];
}

function rowsOver<T>(items: readonly T[], idOf: (item: T) => string): Rows<T> {
  const rows = new Set<Row<T>>(); // in the order of the list: a row changed in place keeps its place
  const byId = new Map<string, Row<T>>();
  const byMade = new Map<Target, Row<T>>();
  const index = (row: Row<T>) => {
    const id = idOf(row.item);
    if (!byId.has(id)) byId.set(id, row);
    if (row.made) byMade.set(row.made, row);
  };
  const unindex = (row: Row<T>) => {
    const id = idOf(row.item);
    if (byId.get(id) === row) byId.delete(id);
    if (row.made) byMade.delete(row.made);
  };
  const add = (row: Row<T>) => {
    rows.add(row);
    index(row);
  };
  for (const item of items) add({ item, settled: item });
  return {
    find(target) {
      if (target.storedId === undefined) return byMade.get(target);
      const row = byId.get(idNow(target));
      return row?.made ? undefined : row; // the row of an open create is another item's
    },
    withId: (id) => byId.get(id),
    put(row, change) {
      unindex(row);
      Object.assign(row, change);
      index(row);
    },
    add,
    remove(row) {
      unindex(row);
      rows.delete(row);
    },
    all: () => [...rows],
  };
}

/** Add an answered change to those answered while a list is read: a create goes before what was asked of its item. */
export function noteAnswer<T>(answers: Change<T>[], change: Change<T>): void {
  const later = change.sent?.since ?? [];
  const at = answers.findIndex((other) => later.includes(other) && idNow(other.target) === idNow(change.target));
  answers.splice(at === -1 ? answers.length : at, 0, change);
}

/** A list just read, with the outcome of changes answered since; a created item is added only where `belongs` says so. */
export function withAnswers<T extends object>(items: readonly T[], changes: readonly Change<T>[], idOf: (item: T) => string, belongs: (item: T) => boolean): T[] {
  const rows = rowsOver(items, idOf);
  // An answer that gives no item: the list as it was read.
  for (const change of changes) if (change.answer?.item || change.effect.kind === 'delete') applyAnswer(rows, change, idOf, belongs);
  return rows.all().map((row) => row.item);
}

function applyAnswer<T extends object>(rows: Rows<T>, { target, effect, answer, sent }: Change<T>, idOf: (item: T) => string, belongs: (item: T) => boolean): void {
  const row = rows.find(target);
  if (effect.kind === 'delete') {
    if (row) rows.remove(row);
    return;
  }
  if (target.isGone) return;
  // A provider that answers nothing: the item as it was sent.
  const item = answer?.item ?? (effect.kind === 'create' ? effect.item : row && { ...row.item, ...effect.data });
  if (!item) return;
  // The list may have the item under the id of the answer already: a refetch brought it, or an update changed the id.
  const known = rows.withId(idOf(item));
  // Read since it was stored: what the list has is as new, or newer.
  if (effect.kind === 'create' && known && !known.made && !sent?.hadId) return;
  const at = known && !known.made ? known : row;
  if (at) rows.put(at, { item, settled: item });
  else if (effect.kind === 'create' && belongs(item)) rows.add({ item, settled: item });
}

export function createLocalChanges<T extends object>(idOf: (item: T) => string): LocalChanges<T> {
  /** The list as the provider gave it, with every change that has left the log. */
  let base: T[] = [];
  let log: Change<T>[] = [];
  /** The items asked about, by the id the provider has them under (one may be known twice: made here, and read). */
  const items = new Map<string, Target[]>();
  /** The list these changes gave last, and the one made from a list just read. */
  let known: T[] | undefined;
  let read: { base: T[]; shown: T[]; answered: Set<Change<T>> } | undefined;

  const apply = (rows: Rows<T>, change: Change<T>): void => {
    if (change.answer) return applyAnswer(rows, change, idOf, () => true);
    if (!change.isLocal) return;
    const { target, effect } = change;
    if (target.isGone) return;
    if (effect.kind === 'create') {
      // An item that has the id already keeps its row.
      if (!rows.withId(target.id)) rows.add({ item: effect.item, made: target });
      return;
    }
    const row = rows.find(target);
    if (!row) return;
    if (effect.kind === 'delete') rows.remove(row);
    else rows.put(row, { item: { ...row.item, ...effect.data } });
  };
  const applied = (items: readonly T[], changes: readonly Change<T>[]): Rows<T> => {
    const rows = rowsOver(items, idOf);
    for (const change of changes) apply(rows, change);
    return rows;
  };
  const listOf = (rows: Rows<T>): T[] => rows.all().map((row) => row.item);

  const stored = (target: Target, id: string): void => {
    target.storedId = id;
    items.set(id, [...(items.get(id) ?? []), target]);
  };
  const deleted = (id: string): void => {
    for (const target of items.get(id) ?? []) target.isGone = true;
    items.delete(id);
  };
  const storedAs = (id: string): Target => {
    const known = items.get(id)?.[0];
    if (known) return known;
    const target: Target = { id };
    stored(target, id);
    return target;
  };

  /** A row of a list the host made, without the open changes it shows: a field that still holds one is as it was. */
  const withoutOpen = (item: T, { item: shown, settled }: Row<T>): T => {
    if (settled === undefined || shown === settled) return item;
    const out = { ...item } as Record<string, unknown>;
    const [now, before] = [shown as Record<string, unknown>, settled as Record<string, unknown>];
    for (const field of Object.keys(now)) {
      if (Object.is(now[field], before[field]) || !Object.is(out[field], now[field])) continue;
      if (field in before) out[field] = before[field];
      else delete out[field];
    }
    return out as T;
  };

  /** The list `items`, which the host made from the one shown, without the open changes. */
  const taken = (items: readonly T[]): T[] => {
    const rows = applied(base, log);
    const out: T[] = [];
    for (const item of items) {
      const row = rows.withId(idOf(item));
      if (!row) out.push(item);
      else if (!row.made) out.push(withoutOpen(item, row));
    }
    // What an open delete hides is still there: put it back after what came before it.
    const answered = listOf(applied(base, log.filter((change) => change.answer)));
    const present = new Set(out.map(idOf));
    let before: string | undefined;
    for (const item of answered) {
      const id = idOf(item);
      const row = rows.withId(id);
      if (!present.has(id) && (!row || row.made)) {
        const at = before === undefined ? -1 : out.findIndex((x) => idOf(x) === before);
        out.splice(at + 1, 0, item);
        present.add(id);
      }
      if (present.has(id)) before = id;
    }
    return out;
  };

  return {
    storedAs,
    answered(change, item) {
      const { target, effect, sent } = change;
      if (effect.kind === 'create') {
        const id = item ? idOf(item) : target.id;
        stored(target, id);
        // Read, and deleted, before this answer came.
        if (sent?.since.some((other) => other.effect.kind === 'delete' && idNow(other.target) === id)) deleted(id);
      }
      if (effect.kind === 'delete') deleted(idNow(target));
      change.answer = item ? { item } : {};
      for (const other of log) other.sent?.since.push(change);
    },
    sync(items) {
      if (items === known) return;
      if (read && items === read.shown) {
        const { answered } = read;
        base = read.base;
        log = log.filter((change) => !answered.has(change)); // in the list that was read
      } else {
        const isOpen = log.some((change) => change.isLocal && !change.answer);
        base = isOpen ? taken(items) : items;
        log = log.filter((change) => !change.answer); // in the list the host had
      }
      known = items;
      read = undefined;
    },
    current() {
      let done = 0;
      while (log[done]?.answer) done++;
      if (done) {
        base = listOf(applied(base, log.slice(0, done)));
        log = log.slice(done);
      }
      const items: T[] = [];
      const made = new Map<Target, number>();
      for (const row of applied(base, log).all()) {
        if (row.made) made.set(row.made, items.length);
        items.push(row.item);
      }
      return { items, made };
    },
    shown(items) {
      known = items;
      read = undefined;
    },
    add: (change) => void log.push(change),
    sent(change) {
      if (change.effect.kind === 'create') {
        change.sent = { since: [], hadId: base.some((item) => idOf(item) === change.target.id) };
        return;
      }
      const at = log.indexOf(change);
      const isOnSame = (other: Change<T>) => other.answer !== undefined && idNow(other.target) === idNow(change.target);
      const after = at === -1 ? -1 : log.map(isOnSame).lastIndexOf(true);
      if (after < at) return;
      log.splice(after + 1, 0, change);
      log.splice(at, 1);
    },
    drop: (change) => void (log = log.filter((other) => other !== change)),
    open: () => log.filter((change) => !change.answer),
    targetOf(id) {
      const row = applied(base, log).withId(id);
      if (row) return row.made ?? storedAs(id);
      // Not shown (deleted since, on another page, or not to be shown yet): the newest item being made under this id.
      const creates = log.filter((change) => change.effect.kind === 'create' && !change.answer && change.target.id === id);
      return creates.at(-1)?.target;
    },
    overlay(items) {
      const open = log.filter((change) => !change.answer);
      const shown = listOf(applied(items, open));
      read = { base: [...items], shown, answered: new Set(log.filter((change) => change.answer)) };
      return shown;
    },
  };
}
