/**
 * The changes a list shows before the provider has answered them, over the list as the provider last
 * gave it. What is shown is always `base` with the open changes applied to it, in the order they were
 * asked for. So taking a change back is leaving it out: nothing is undone by hand, and changes may
 * settle, fail or be undone in any order. What the provider has answered goes into `base` at once.
 *
 * - **A change is asked of an item, not of an id.** The item a create makes has an identity of its own
 *   ({@link Target}): what is asked of it reaches it under whatever id it is stored with, and never
 *   reaches another item that has, or had, the same id.
 * - **The row of an open create has a place in `base`**, where the host may move it: the answer goes there.
 * - **The host may change the list too** (it owns it): its order, its rows and its values are carried over
 *   to `base`, without the open changes among them ({@link LocalChanges.sync}). It gives a new array:
 *   one changed in place is not seen.
 *
 * Pure data: no provider, no timers, no feedback. {@link createMutations} runs the mutations.
 */

/** The item a change is asked of. One object per item, whatever its id is, was, or is used for later. */
export interface Target {
  /** The id it was first known by: of a new item, the one its row has until the provider has stored it. */
  readonly id: string;
  /** Since when it is known (a time of these changes, see `LocalChanges.targetOf`). */
  readonly since: number;
  /** The id the provider has it under; none while its create is open, or when that was refused. */
  storedId?: string;
  /** When its create, or a delete of it, was last sent. */
  createSent?: number;
  deleteSent?: number;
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
}

export interface LocalChanges<T> {
  /** Take `items` for the list now, when it is not the one these changes gave: the host changed it, or read it anew. */
  sync(items: T[]): void;
  /** The list with the open changes in it, and where it has the rows of open creates. */
  current(): { items: T[]; made: ReadonlyMap<Target, number> };
  /** Tell the next `sync` that a list is the one `current` gave. */
  shown(items: T[]): void;
  /** The item a new change makes. */
  newTarget(id: string): Target;
  add(change: Change<T>): void;
  /** Leave a change out: it failed, or was undone. */
  drop(change: Change<T>): void;
  /** A change is sent now. */
  sent(change: Change<T>): void;
  /** The provider has carried a change out: the item it gave, if it gave one. */
  answered(change: Change<T>, item: T | undefined): void;
  /** The open changes, in the order they were asked for. */
  open(): Change<T>[];
  /** The item a row shown under `id` is, else the one being made under it; none when it is neither. */
  targetOf(id: string): Target | undefined;
  /** The item the provider has under `id`. */
  storedAs(id: string): Target;
  /** A list just read, with the open changes in it. */
  overlay(items: readonly T[]): T[];
  /**
   * Call it before reading the list again. `overlay` is then also with what was answered since, which the
   * list may not have; a created item is added only where `belongs` says so. `end` takes the list now.
   */
  startRead(): { overlay(items: readonly T[], belongs: (item: T) => boolean): T[]; end(items: T[]): void };
}

/** A place in a list: it keeps its row, whatever the row's id or value becomes. */
type Place = object;

interface Row<T> {
  readonly item: T;
  /** Since when the list has an item with this id. */
  readonly since: number;
  /** Of the row of an open create, which is shown only while that is: the item it makes. */
  readonly made?: Target;
}

/** A list as it is kept: its rows in order, found by id, or by the create that made them. */
interface List<T> {
  readonly rows: Map<Place, Row<T>>;
  readonly byId: Map<string, Place>;
  readonly waiting: Map<Target, Place>;
  /** Some id is there twice. */
  hasDoubles: boolean;
}

/** A list with the open changes in it: what stands in the places they changed (`undefined`: nothing). */
interface View<T> {
  readonly changed: Map<Place, T | undefined>;
  readonly byId: Map<string, Place | undefined>;
}

/** An answer, as it is applied to a list. */
interface Answered<T> {
  readonly change: Change<T>;
  readonly item: T | undefined;
  readonly at: number;
  /** A delete of an item whose id is another's by now, or a create of one that is deleted since: changes no row. */
  readonly isVoid: boolean;
  /** Of a create: the item that had the id before is deleted. */
  readonly isReuse: boolean;
}

export function createLocalChanges<T extends object>(idOf: (item: T) => string): LocalChanges<T> {
  /** Counts what happens: a later event has a higher number. */
  let clock = 0;
  /** The open changes, in the order they were asked for. */
  let log: Change<T>[] = [];
  /** The items asked about, by the id the provider has them under (one may be known twice: made here, and read). */
  const targets = new Map<string, Target[]>();
  /** Ids of items deleted while a create was open, and first known since it was sent: the item it made may be among them. */
  const deletedSince = new Map<Target, Set<string>>();
  /** Open creates whose row the host took out of the list. */
  const leftOut = new Set<Target>();
  /** What was answered since each reading under way began. */
  const readings = new Set<Answered<T>[]>();

  // ---- a list ----------------------------------------------------------------------------------
  /** Put a row in a place: a new one, at the end, or one that is there. */
  const put = (list: List<T>, row: Row<T>, place: Place = {}): void => {
    list.rows.set(place, row);
    if (row.made) return void list.waiting.set(row.made, place);
    const id = idOf(row.item);
    const known = list.byId.get(id);
    if (!known) list.byId.set(id, place);
    else if (known !== place) list.hasDoubles = true;
  };
  const listOf = (rows: Iterable<readonly [Place, Row<T>]>): List<T> => {
    const list: List<T> = { rows: new Map(), byId: new Map(), waiting: new Map(), hasDoubles: false };
    for (const [place, row] of rows) put(list, row, place);
    return list;
  };
  /** The places of every row with this id. */
  const placesOf = (list: List<T>, id: string): Place[] => {
    if (list.hasDoubles) return [...list.rows].flatMap(([place, row]) => (!row.made && idOf(row.item) === id ? [place] : []));
    const place = list.byId.get(id);
    return place ? [place] : [];
  };
  const takeOut = (list: List<T>, id: string): void => {
    for (const place of placesOf(list, id)) list.rows.delete(place);
    list.byId.delete(id);
  };
  const stopWaiting = (list: List<T>, target: Target): void => {
    const place = list.waiting.get(target);
    if (place) list.rows.delete(place);
    list.waiting.delete(target);
  };

  const applyAnswer = (list: List<T>, { change: { target, effect }, item: answer, at, isVoid, isReuse }: Answered<T>, belongs: (item: T) => boolean): void => {
    if (effect.kind === 'delete') {
      if (!isVoid) takeOut(list, idNow(target));
      return;
    }
    if (effect.kind === 'create') {
      const item = answer ?? effect.item; // a provider that answers nothing: the item as it was sent
      const id = idOf(item);
      if (isReuse) takeOut(list, id);
      const known = list.byId.get(id);
      const waiting = list.waiting.get(target);
      // In the list since it was sent: what the list has is as new, or newer.
      if (isVoid || (known && list.rows.get(known)!.since > target.createSent!)) return stopWaiting(list, target);
      const place = known ?? waiting;
      if (!place && !belongs(item)) return;
      if (known) stopWaiting(list, target);
      else list.waiting.delete(target);
      put(list, { item, since: known ? list.rows.get(known)!.since : at }, place);
      return;
    }
    if (isVoid) return;
    // The list may have the item under the id of the answer already: a refetch brought it, or the update changed the id.
    const place = (answer && list.byId.get(idOf(answer))) ?? list.byId.get(idNow(target));
    if (!place) return;
    const { item: before, since } = list.rows.get(place)!;
    const item = answer ?? { ...before, ...effect.data };
    list.rows.set(place, { item, since });
    if (idOf(item) === idOf(before)) return;
    list.byId.delete(idOf(before));
    list.byId.set(idOf(item), place);
  };

  // ---- what is shown ---------------------------------------------------------------------------
  /** The list as the provider gave it, with what it has answered since, and the places of the rows of open creates. */
  let base = listOf([]);
  /** `base` with the open changes in it, and the list that gives; made again after another of them changed. */
  let view: View<T> | undefined;
  let listed: ReturnType<LocalChanges<T>['current']> | undefined;
  /** What an update made of a row, so that a row nothing changed stays the same object. */
  const merged = new WeakMap<Change<T>, { from: T; to: T }>();
  /** The list these changes gave last, and one just read that may take its place. */
  let known: T[] | undefined;
  let read: { base: List<T>; shown: T[] } | undefined;

  const withId = (v: View<T>, id: string): Place | undefined => (v.byId.has(id) ? v.byId.get(id) : base.byId.get(id));
  /** The place where a view has the item a change is asked of. */
  const placeIn = (v: View<T>, target: Target): Place | undefined => {
    const waiting = base.waiting.get(target);
    if (waiting && v.changed.get(waiting) !== undefined) return waiting;
    const place = withId(v, idNow(target));
    const row = place && base.rows.get(place)!;
    if (!row || row.made) return undefined; // the row of an open create is another item's
    // A refetch may have brought the item before its create was answered.
    return target.storedId !== undefined || row.since > (target.createSent ?? Infinity) ? place : undefined;
  };
  const showIn = (v: View<T>, change: Change<T>): void => {
    const { target, effect } = change;
    if (!change.isLocal || target.isGone) return;
    if (effect.kind === 'create') {
      const place = base.waiting.get(target);
      // An item that has the id already keeps its row.
      if (!place || leftOut.has(target) || withId(v, target.id)) return;
      v.changed.set(place, base.rows.get(place)!.item);
      v.byId.set(target.id, place);
      return;
    }
    const place = placeIn(v, target);
    if (!place) return;
    const from = v.changed.get(place) ?? base.rows.get(place)!.item;
    if (effect.kind === 'delete') {
      for (const at of base.rows.get(place)!.made ? [place] : placesOf(base, idOf(from))) v.changed.set(at, undefined);
      v.byId.set(idOf(from), undefined);
      return;
    }
    const before = merged.get(change);
    const to = before?.from === from ? before.to : { ...from, ...effect.data };
    merged.set(change, { from, to });
    v.changed.set(place, to);
    if (idOf(to) === idOf(from)) return;
    v.byId.set(idOf(from), undefined);
    v.byId.set(idOf(to), place);
  };
  const viewNow = (): View<T> => {
    if (view) return view;
    view = { changed: new Map(), byId: new Map() };
    for (const change of log) showIn(view, change);
    return view;
  };
  const stale = (): void => {
    view = undefined;
    listed = undefined;
  };
  const current = () => {
    if (listed) return listed;
    const { changed } = viewNow();
    const items: T[] = [];
    const made = new Map<Target, number>();
    for (const [place, row] of base.rows) {
      const item = changed.has(place) ? changed.get(place) : row.made ? undefined : row.item;
      if (item === undefined) continue;
      if (row.made) made.set(row.made, items.length);
      items.push(item);
    }
    return (listed = { items, made });
  };

  // ---- the items asked about -------------------------------------------------------------------
  const storedAs = (id: string, since = ++clock): Target => {
    const [first] = targets.get(id) ?? [];
    if (first) return first;
    const target: Target = { id, since, storedId: id };
    targets.set(id, [target]);
    return target;
  };
  /** The provider has stored a new item under `id`; says whether it was free because another was deleted. */
  const stored = (target: Target, id: string): boolean => {
    target.storedId = id;
    const others = targets.get(id) ?? [];
    // A provider refuses an id that is taken: when a delete was sent for an older item with it, that one is gone.
    const older = others.filter((other) => other.since < target.createSent!);
    const gone = older.some((other) => other.deleteSent !== undefined) ? older : [];
    for (const other of gone) other.isGone = true;
    targets.set(id, [...others.filter((other) => !gone.includes(other)), target]);
    return gone.length > 0;
  };
  const deleted = (target: Target): void => {
    const id = idNow(target);
    for (const other of targets.get(id) ?? [target]) other.isGone = true;
    targets.delete(id);
    // The item an open create made may have been read, and deleted, before the create is answered. (Or the
    // server gave the id of another new item, deleted by now, to it: then the next reading brings it.)
    for (const { target: made } of log) {
      if (made.createSent === undefined || made.storedId !== undefined || target.since <= made.createSent) continue;
      deletedSince.set(made, (deletedSince.get(made) ?? new Set()).add(id));
    }
  };

  // ---- a list from outside ---------------------------------------------------------------------
  /** An item of a list the host made, without the open changes it shows: a field that still holds one is as it was. */
  const withoutOpen = (item: T, shown: T, settled: T): T => {
    if (shown === settled) return item;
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
  const taken = (items: readonly T[]): List<T> => {
    const v = viewNow();
    const kept = new Map<Place, Row<T>>();
    const ids = new Set<string>();
    for (const item of items) {
      const place = withId(v, idOf(item));
      const row = place && base.rows.get(place)!;
      if (!row?.made) ids.add(idOf(item));
      if (!row || kept.has(place!)) kept.set({}, { item, since: ++clock });
      else kept.set(place!, { ...row, item: withoutOpen(item, v.changed.get(place!) ?? row.item, row.item) });
    }
    // What is not shown (an open delete hides it) stays after what came before it. What was shown, the host took out.
    const hidden = new Map<Place | undefined, [Place, Row<T>][]>();
    let before: Place | undefined;
    for (const [place, row] of base.rows) {
      if (!kept.has(place)) {
        const isShown = v.changed.has(place) ? v.changed.get(place) !== undefined : !row.made;
        if (isShown && row.made) leftOut.add(row.made);
        if (isShown || (!row.made && ids.has(idOf(row.item)))) continue;
        hidden.set(before, [...(hidden.get(before) ?? []), [place, row]]);
        continue;
      }
      before = place;
    }
    if (!hidden.size) return listOf(kept);
    const rows = [...(hidden.get(undefined) ?? [])];
    for (const entry of kept) rows.push(entry, ...(hidden.get(entry[0]) ?? []));
    return listOf(rows);
  };
  /** A list just read, with the open changes in it. */
  const overlay = (items: readonly T[], answers: readonly Answered<T>[] = [], belongs = (_: T) => true): T[] => {
    const next = listOf([]);
    const now = ++clock;
    for (const item of items) {
      const before = base.byId.get(idOf(item));
      put(next, { item, since: before ? base.rows.get(before)!.since : now });
    }
    // An update that was answered without an item: the list as it was read.
    for (const answer of answers) if (answer.item || answer.change.effect.kind !== 'update') applyAnswer(next, answer, belongs);
    for (const { target, effect, isLocal } of log) if (isLocal && effect.kind === 'create') put(next, { item: effect.item, since: 0, made: target });
    const before = base;
    const out = new Set(leftOut);
    base = next;
    leftOut.clear();
    stale();
    const shown = current().items;
    read = { base: next, shown };
    base = before; // until the host shows it
    for (const target of out) leftOut.add(target);
    stale();
    return shown;
  };
  /** Take the list that was read, if there is one. */
  const takeRead = (): T[] | undefined => {
    if (!read) return undefined;
    const { base: next, shown } = read;
    read = undefined;
    base = next;
    leftOut.clear();
    stale();
    return shown;
  };
  const sync = (items: T[]): void => {
    if (items === known) return void (read = undefined);
    const shown = takeRead();
    if (items !== shown) {
      base = taken(items);
      stale();
    }
    known = items;
  };

  return {
    storedAs,
    sync,
    current,
    shown: (items) => void (known = items),
    newTarget: (id) => ({ id, since: ++clock }),
    add(change) {
      log.push(change);
      const { target, effect } = change;
      if (change.isLocal && effect.kind === 'create') put(base, { item: effect.item, since: 0, made: target });
      showIn(viewNow(), change);
      listed = undefined;
    },
    drop(change) {
      log = log.filter((other) => other !== change);
      if (change.effect.kind === 'create') {
        stopWaiting(base, change.target);
        leftOut.delete(change.target);
        deletedSince.delete(change.target);
      }
      stale();
    },
    sent({ target, effect }) {
      if (effect.kind === 'create') target.createSent = ++clock;
      if (effect.kind === 'delete') target.deleteSent = ++clock;
    },
    answered(change, item) {
      const { target, effect } = change;
      let isVoid = target.isGone === true;
      let isReuse = false;
      if (effect.kind === 'create') {
        const id = item ? idOf(item) : target.id;
        isVoid = deletedSince.get(target)?.has(id) ?? false;
        if (isVoid) Object.assign(target, { storedId: id, isGone: true });
        else isReuse = stored(target, id);
        deletedSince.delete(target);
        leftOut.delete(target);
      }
      if (effect.kind === 'delete' && !isVoid) deleted(target);
      const answer: Answered<T> = { change, item, at: ++clock, isVoid, isReuse };
      for (const reading of readings) noteAnswer(reading, answer);
      applyAnswer(base, answer, () => true);
      log = log.filter((other) => other !== change);
      stale();
    },
    open: () => log,
    targetOf(id) {
      const place = withId(viewNow(), id);
      const row = place && base.rows.get(place)!;
      if (row) return row.made ?? storedAs(id, row.since);
      // Not shown (deleted since, on another page, or not to be shown yet): the newest item being made under this id.
      return log.filter(({ effect, target }) => effect.kind === 'create' && target.id === id).at(-1)?.target;
    },
    overlay: (items) => overlay(items),
    startRead() {
      const answers: Answered<T>[] = [];
      readings.add(answers);
      return {
        overlay: (items, belongs) => overlay(items, answers, belongs),
        end(items) {
          readings.delete(answers);
          // A store may keep a copy: the same rows are the list that was read.
          const isRead = read && items.length === read.shown.length && read.shown.every((item, at) => idOf(item) === idOf(items[at]!));
          if (isRead) {
            takeRead();
            known = items;
          } else sync(items);
        },
      };
    },
  };
}

/** Add an answer to those given while a list is read: a create goes before what was asked of its item meanwhile. */
function noteAnswer<T>(answers: Answered<T>[], answer: Answered<T>): void {
  const { target, effect } = answer.change;
  const isLater = (other: Answered<T>) => other.at > target.createSent! && idNow(other.change.target) === idNow(target) && other.change.target.since > target.createSent!;
  const at = effect.kind === 'create' ? answers.findIndex(isLater) : -1;
  answers.splice(at === -1 ? answers.length : at, 0, answer);
}
