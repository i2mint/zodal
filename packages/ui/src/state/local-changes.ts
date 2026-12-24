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
 * - **A new item is shown in the view it was made in**; in another one only where the host says that it
 *   belongs, whether its create is still open or was answered since ({@link ReadList}).
 * - **An edit moves no row by itself**: one stored while a list is read is judged with that list, as it may enter or
 *   leave it; any other stays where it is until the list is read again.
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
  /** It is taken for deleted, and its id was used more than once: it may be the item that has the id now. */
  isInDoubt?: boolean;
  /** Its first id was made up here: no other item has it. */
  isNamedHere?: boolean;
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

/** What a list just read is of. */
export interface ReadList<T> {
  /** Whether a new item should be in it: it is whole, and the item matches. */
  belongs: (item: T) => boolean;
  /** Whether an item matches it, whole or not; `undefined` when that cannot be told. Without it, no edit moves a row in or out. */
  matches?: (item: T) => boolean | undefined;
  /**
   * Names the view (its query and page): what was made while it was shown stays in it when it is read again, until
   * it is stored. Without it, only `belongs` decides once any list has been read again.
   */
  view?: string;
}

export interface LocalChanges<T> {
  /**
   * Take `items` for the list now, when it is not the one these changes gave: the host changed it, or read it anew.
   * `isSameList`: it is the one it had, changed, so a copy of a row that was shown is that row; else a copy may be the
   * item read anew, and is known only while a change of it is open. `isCounted`: the total that comes with it counts
   * its rows. Says whether it may be read anew, or a list just read was taken with it.
   */
  sync(items: T[], isSameList?: boolean, isCounted?: boolean): boolean;
  /** How many rows the host put in the list since `shown` that are not in it (deleted, or there already), and that no total counts. */
  dropped(): number;
  /** The list with the open changes in it, and where it has the rows of open creates. */
  current(): { items: T[]; made: ReadonlyMap<Target, number> };
  /** Tell the next `sync` that a list is the one `current` gave. */
  shown(items: T[]): void;
  /** The item a new change makes; `like`: in the list another was asked for in. */
  newTarget(id: string, like?: Target): Target;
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
   * list may not have. `end` takes the list now.
   */
  startRead(): { overlay(items: readonly T[], list: ReadList<T>): T[]; end(items: T[]): boolean };
}

/** A place in a list: it keeps its row, whatever the row's id or value becomes. */
type Place = object;

interface Row<T> {
  readonly item: T;
  /** Since when the provider's list has an item with this id; 0 for one the host put there, in the list it had. */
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
  /** The id the item had when it was sent. */
  readonly from: string;
  /** Of a create: the list it was asked in. */
  readonly askedOf: ReadList<T> | undefined;
  /** A delete of an item whose id is another's by now, or a create of one that is deleted since: changes no row. */
  readonly isVoid: boolean;
  /** Of a create: the item that had the id before is deleted. */
  readonly isReuse: boolean;
  /** Of an update: the item before it, when the list had it. */
  readonly before: T | undefined;
}

/** A row that the host took out: how it was shown then, and how it was without open changes. */
interface Away<T> {
  /** The item it is, when a change was asked of it before. */
  readonly target: Target | undefined;
  readonly place: Place;
  readonly shown: T;
  readonly row: Row<T>;
  readonly at: number;
}

/** What the provider last answered about an item: the whole of it, and the fields that updates answered without one set since. */
interface Latest<T> {
  readonly at: number;
  readonly item?: T;
  readonly itemAt: number;
  readonly fields: ReadonlyMap<string, { readonly at: number; readonly value: unknown }>;
}

export function createLocalChanges<T extends object>(idOf: (item: T) => string): LocalChanges<T> {
  /** Counts what happens: a later event has a higher number. */
  let clock = 0;
  /** The open changes, in the order they were asked for. */
  let log: Change<T>[] = [];
  /** The items asked about, by the id the provider has them under (one may be known twice: made here, and read). */
  const targets = new Map<string, Target[]>();
  /** What was answered while a create was open for items first known since it was sent, by id: the item it made may be among them. */
  const answeredSince = new Map<Target, Map<string, T | 'deleted'>>();
  /** The ids of items that were deleted, and those among them that a new item was stored under since. */
  const freed = new Set<string>();
  const reused = new Set<string>();
  /**
   * Rows that the host took out of the list (a filter of its own), until the list is read again: it may put them
   * back, as they were shown last. Known by the very object that was shown; and, when it was shown with an open
   * change, by the id it had then, for a host that keeps copies.
   */
  let away = new WeakMap<T, Away<T>>();
  const awayById = new Map<string, Away<T>>();
  /** Of the items the provider had: the one asked about last under each id since the list was read. */
  const askedFor = new Map<string, Target>();
  /** What a row that is put back may have missed. */
  const latest = new WeakMap<Target, Latest<T>>();
  /** `Row.since` of what the host took out. */
  const sinceOf = new WeakMap<T, number>();
  /** The items made here, by each row that was shown for one: a host may keep it, and show it again later. */
  const shownFor = new WeakMap<T, Target>();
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

  const applyAnswer = (list: List<T>, { change: { target, effect }, item: answer, at, from, isVoid, isReuse, askedOf }: Answered<T>, into: ReadList<T>): void => {
    if (effect.kind === 'delete') {
      if (!isVoid) takeOut(list, from);
      return;
    }
    if (effect.kind === 'create') {
      const item = answer ?? effect.item; // a provider that answers nothing: the item as it was sent
      const id = idOf(item);
      if (!answer && id !== target.id) return; // it has no id that is known
      // The list may have been read since, with the new item in the place it has now: else that row is the deleted one's.
      const isRead = isReuse && list.byId.has(id) && isSame(list.rows.get(list.byId.get(id)!)!.item, item);
      if (isReuse && !isRead) takeOut(list, id);
      const known = list.byId.get(id);
      const waiting = list.waiting.get(target);
      // In the list since it was sent: what the list has is as new, or newer.
      if (isVoid || (known && list.rows.get(known)!.since > target.createSent!)) return stopWaiting(list, target);
      const place = known ?? waiting;
      if (!place && !isShownIn(into, askedOf, withEdits(target, item))) return;
      if (known) stopWaiting(list, target);
      else list.waiting.delete(target);
      put(list, { item, since: known ? list.rows.get(known)!.since : at }, place);
      return;
    }
    if (isVoid) return;
    // The list may have the item under the id of the answer already: a refetch brought it, or the update changed the id.
    const place = (answer && list.byId.get(idOf(answer))) ?? list.byId.get(from);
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
  let read: { base: List<T>; shown: T[]; of: ReadList<T> } | undefined;
  /** What the list is of: what was read last. Before that, the host's own list has any item. */
  const unread: ReadList<T> = { belongs: () => true };
  let of = unread;
  /** The list each new item was asked for in. */
  const askedIn = new WeakMap<Target, ReadList<T>>();
  /** An item with the open edits of it. */
  const withEdits = (target: Target, item: T): T =>
    log.reduce((now, { target: other, effect, isLocal }) => (other === target && isLocal && effect.kind === 'update' ? { ...now, ...effect.data } : now), item);
  /** Whether a new item is shown in a list: the one it was asked in, that one read again, or one it belongs in. */
  const isShownIn = (list: ReadList<T>, asked: ReadList<T> | undefined, item: T): boolean =>
    asked === list || (asked?.view !== undefined && asked.view === list.view) || list.belongs(item);

  const withId = (v: View<T>, id: string): Place | undefined => (v.byId.has(id) ? v.byId.get(id) : base.byId.get(id));
  /** The place where a view has the item a change is asked of. */
  const placeIn = (v: View<T>, target: Target): Place | undefined => {
    const waiting = base.waiting.get(target);
    if (waiting && v.changed.get(waiting) !== undefined) return waiting;
    if (target.storedId === undefined) return undefined;
    const place = withId(v, target.storedId);
    return place && !base.rows.get(place)!.made ? place : undefined; // the row of an open create is another item's
  };
  const showIn = (v: View<T>, change: Change<T>): void => {
    const { target, effect } = change;
    if (!change.isLocal || target.isGone) return;
    if (effect.kind === 'create') {
      const place = base.waiting.get(target);
      // An item that has the id already keeps its row.
      if (!place || withId(v, target.id)) return;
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
      if (row.made) {
        made.set(row.made, items.length);
        shownFor.set(item, row.made);
      }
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
    askedFor.set(id, target);
    return target;
  };
  /** The provider has stored a new item under `id`; says whether it was free because another was deleted. */
  const stored = (target: Target, id: string): boolean => {
    target.storedId = id;
    const others = targets.get(id) ?? [];
    // A provider refuses an id that is taken: when a delete was sent for an older item with it, that one is gone.
    const older = others.filter((other) => other.since < target.createSent!);
    const gone = older.some((other) => other.deleteSent !== undefined) ? older : [];
    for (const other of gone) {
      other.isGone = true;
      // Any create sent before may have made that one. One that gets the id later still is then taken for deleted too:
      // it is not shown until the next read, and what was asked of it meanwhile fails (see `isInDoubt`).
      noteForCreates(other, id, 'deleted');
    }
    if (gone.length > 0 || freed.has(id)) reused.add(id);
    targets.set(id, [...others.filter((other) => !gone.includes(other)), target]);
    return gone.length > 0;
  };
  /**
   * The item an open create made may have been read, and changed or deleted, before the create is answered. Not
   * one that another create made, nor one that has the id after a deleted one.
   */
  const noteForCreates = ({ since, createSent }: Target, id: string, outcome: T | 'deleted'): void => {
    if (createSent !== undefined) return;
    // An item known twice, as read and as made here: the update is taken for one of what the answered create made. It
    // is not when another client deleted that one, and an open create has the id since: that shows at the next read.
    if (outcome !== 'deleted' && targets.get(id)?.some((other) => other.createSent !== undefined)) return;
    for (const { target } of log) {
      if (target.createSent === undefined || target.storedId !== undefined || since <= target.createSent) continue;
      if (answeredSince.get(target)?.get(id) === 'deleted') continue;
      answeredSince.set(target, (answeredSince.get(target) ?? new Map<string, T | 'deleted'>()).set(id, outcome));
    }
  };
  const deleted = (target: Target): void => {
    const id = idNow(target);
    freed.add(id);
    for (const other of targets.get(id) ?? [target]) other.isGone = true;
    targets.delete(id);
  };

  // ---- a list from outside ---------------------------------------------------------------------
  /** An item of a list the host made, without the open changes it shows: a field that still holds one is as it was. */
  const withoutOpen = (item: T, shown: T, settled: T): T => {
    if (item === shown) return settled;
    if (shown === settled) return item;
    const out = { ...item } as Record<string, unknown>;
    const [now, before] = [shown as Record<string, unknown>, settled as Record<string, unknown>];
    for (const field of Object.keys(now)) {
      if (Object.is(now[field], before[field]) || !isSame(out[field], now[field])) continue;
      if (field in before) out[field] = before[field];
      else delete out[field];
    }
    return out as T;
  };
  /** Whether two targets are one item: it may be known twice (an edit was asked before it was made, or read). */
  const isOne = (a: Target, b: Target): boolean =>
    a === b || (a.storedId !== undefined && a.storedId === b.storedId && !a.isGone === !b.isGone);
  const isOpen = (target: Target): boolean => log.some((change) => isOne(change.target, target));
  const isBeingMade = (target: Target): boolean => log.some((change) => change.target === target && change.effect.kind === 'create');
  /** What was answered last about an item, by whichever target. */
  const latestOf = (target: Target): Latest<T> | undefined =>
    [target, ...(targets.get(idNow(target)) ?? []).filter((other) => isOne(other, target))]
      .flatMap((one) => latest.get(one) ?? [])
      .reduce<Latest<T> | undefined>((best, one) => (best && best.at >= one.at ? best : one), undefined);
  const noteLatest = (target: Target, at: number, item: T | undefined, data: Partial<T>): void => {
    const before = latestOf(target);
    const set = Object.entries(data).map(([field, value]) => [field, { at, value }] as const);
    latest.set(target, item ? { at, item, itemAt: at, fields: new Map() } : { itemAt: 0, ...before, at, fields: new Map([...(before?.fields ?? []), ...set]) });
  };
  /** An item with what was answered about it after a time. */
  const withAnswers = (item: T, { item: whole, itemAt, fields }: Latest<T>, after: number): T => ({
    ...(whole && itemAt > after ? whole : item),
    ...Object.fromEntries([...fields].flatMap(([field, { at, value }]) => (at > after ? [[field, value]] : []))),
  });
  /**
   * Whether an item under the id of a new one is that one: the caller may have given an id that an older item has
   * too. A row of it, or a copy, has the fields it was made with, edited or not.
   */
  const isRowOf = (item: T, target: Target, made: T, shown: T): boolean => {
    const [now, before, after] = [item, made, shown] as Record<string, unknown>[];
    return target.isNamedHere === true || Object.keys(before!).every((field) => isSame(now![field], before![field]) || isSame(now![field], after![field]));
  };
  /** The item the host gave for each row of its last list: it may hold that one, older than the row, until the list is shown anew. */
  let held = new Map<Place, T>();
  /** The host took out a row that was shown so. */
  const takeAway = (place: Place, row: Row<T>, shown: T, isChanged: boolean): void => {
    const back: Away<T> = { target: row.made ?? targets.get(idOf(row.item))?.[0], place, row, shown, at: ++clock };
    for (const item of [shown, held.get(place) ?? shown]) {
      sinceOf.set(item, row.since);
      away.set(item, back);
    }
    if (isChanged) awayById.set(idOf(shown), back);
    else awayById.delete(idOf(shown));
  };
  /** The row as it is now, without open changes; none when its item is deleted, or was never stored. */
  const rowNow = ({ target: known, row, at }: Away<T>): Row<T> | undefined => {
    const target = known ?? askedFor.get(idOf(row.item));
    if (!target) return row;
    if (target.isGone) return undefined;
    if (row.made && target.storedId === undefined) return isBeingMade(target) ? row : undefined;
    const last = latestOf(target);
    if (!last || last.at <= at) return row;
    return { item: withAnswers(row.item, last, at), since: row.since || last.at };
  };
  /** The row an item is a copy of: `isSame`, whether the host only changed the list it had. */
  const copied = (item: T, isSameList: boolean): Away<T> | undefined => {
    const back = awayById.get(idOf(item));
    if (!back || !(isSameList || (back.target && isOpen(back.target)))) return undefined;
    return isSameList || !back.row.made || isRowOf(item, back.row.made, back.row.item, back.shown) ? back : undefined;
  };
  /** Whether an open delete hides what has this id. */
  const isHidden = (v: View<T>, id: string): boolean => {
    const place = base.byId.get(id);
    return place !== undefined && v.changed.has(place) && !v.changed.get(place);
  };
  /** An item the host puts back: its row as it is without open changes, `'gone'`, or none when it is not known. */
  const putBack = (item: T, ids: ReadonlySet<string>, v: View<T>, isSameList: boolean): readonly [Place, Row<T>] | 'gone' | undefined => {
    const same = away.get(item);
    const back = same ?? copied(item, isSameList);
    if (!back) return undefined;
    const row = rowNow(back);
    // An item of the host's own may have the id of one that is gone; what was shown is that one, or in the list it had a copy.
    if (!row) return same || (isSameList && isSame(item, back.shown)) ? 'gone' : undefined;
    const settled = same ? row.item : withoutOpen(item, back.shown, row.item);
    const now = idOf(settled);
    // Stored since, under another id: the list may have it already, or an open delete hides it.
    if (now !== idOf(item) && (ids.has(now) || isHidden(v, now))) return 'gone';
    return [back.place, { ...row, item: settled }];
  };
  /**
   * The row of a create that is not shown in the list, and the host puts in it: from another page, or one it kept.
   * `kept`: what the list has so far.
   */
  const madeElsewhere = (item: T, ids: ReadonlySet<string>, v: View<T>, kept: ReadonlyMap<Place, Row<T>>, isSameList: boolean): readonly [Place, Row<T>] | 'gone' | undefined => {
    const id = idOf(item);
    const settled = shownFor.get(item);
    if (settled && !isBeingMade(settled)) {
      const last = latestOf(settled);
      if (settled.isGone || !last?.item) return 'gone'; // deleted; or refused, or undone
      const now = withAnswers(last.item, last, 0);
      const place = base.byId.get(idOf(now)) ?? settled;
      if ((idOf(now) !== id && ids.has(idOf(now))) || isHidden(v, idOf(now)) || kept.has(place)) return 'gone';
      return [place, base.rows.get(place) ?? { item: now, since: last.at }];
    }
    const change = log.find(({ target, effect, isLocal }) => isLocal && effect.kind === 'create' && target.id === id);
    if (change?.effect.kind !== 'create') return undefined;
    const { target, effect } = change;
    const shown = withEdits(target, effect.item);
    if (settled !== target && !isSameList && !isRowOf(item, target, effect.item, shown)) return undefined;
    const waiting = base.waiting.get(target);
    if (waiting) return [waiting, base.rows.get(waiting)!];
    return [{}, { item: withoutOpen(item, shown, effect.item), since: 0, made: target }];
  };
  let notTaken = 0;
  /** Those of them that a total counts. */
  let countedAnyway = new Set<T>();
  /** The list `items`, which the host made from the one shown, without the open changes. */
  const taken = (items: readonly T[], isSameList: boolean, isCounted: boolean): List<T> => {
    const v = viewNow();
    const kept = new Map<Place, Row<T>>();
    const ids = new Set(items.map(idOf));
    const isMade = new Set<string>();
    const now = isSameList ? 0 : ++clock;
    const given = new Map<Place, T>();
    for (const item of items) {
      const id = idOf(item);
      const place = withId(v, id);
      const row = place && base.rows.get(place)!;
      const back = row ? undefined : (putBack(item, ids, v, isSameList) ?? madeElsewhere(item, ids, v, kept, isSameList));
      if (back === 'gone' || (back?.[1].made && isMade.has(id))) { // an item is made once
        if (isCounted) countedAnyway.add(item);
        else if (!countedAnyway.has(item)) notTaken += 1;
        continue;
      }
      if (row?.made || back?.[1].made) isMade.add(id);
      if (row && !kept.has(place!)) {
        // What it has of the item the host held is no edit either.
        const edited = withoutOpen(item, v.changed.get(place!) ?? row.item, row.item);
        kept.set(place!, { ...row, item: withoutOpen(edited, held.get(place!) ?? row.item, row.item) });
      }
      else if (back && !kept.has(back[0])) kept.set(...back);
      else {
        kept.set({}, { item, since: row?.since ?? sinceOf.get(item) ?? now });
        continue;
      }
      given.set(row ? place! : back![0], item);
    }
    // What is not shown (an open delete hides it) stays after what came before it. What was shown, the host took out.
    const hidden = new Map<Place | undefined, [Place, Row<T>][]>();
    let before: Place | undefined;
    for (const [place, row] of base.rows) {
      if (kept.has(place)) {
        before = place;
        continue;
      }
      const shown = v.changed.has(place) ? v.changed.get(place) : row.made ? undefined : row.item;
      if (shown !== undefined) {
        takeAway(place, row, shown, v.changed.has(place));
        continue;
      }
      // An open create whose item was read already: the host took that one out.
      if (row.made && !ids.has(row.made.id) && withId(v, row.made.id)) continue;
      const id = idOf(row.item);
      if (!row.made && ids.has(id) && !isMade.has(id)) continue;
      hidden.set(before, [...(hidden.get(before) ?? []), [place, row]]);
    }
    held = given;
    if (!hidden.size) return listOf(kept);
    const rows = [...(hidden.get(undefined) ?? [])];
    for (const entry of kept) rows.push(entry, ...(hidden.get(entry[0]) ?? []));
    return listOf(rows);
  };
  /** A list just read, with the open changes in it. */
  const overlay = (items: readonly T[], answers: readonly Answered<T>[] = [], list: ReadList<T> = { belongs: () => true }): T[] => {
    const next = listOf([]);
    const now = ++clock;
    for (const item of items) {
      const before = base.byId.get(idOf(item));
      put(next, { item, since: (before && base.rows.get(before)!.since) || now });
    }
    const ids = new Set(next.byId.keys());
    const asRead: ReadList<T> = { belongs: (item) => ids.has(idOf(item)) || list.belongs(item) };
    /** Rows that an update answered since changed, as they were read; and the items of those the list does not have. */
    const wasRead = new Map<Place, T>();
    const notRead = new Map<Target, Answered<T>>();
    for (const answer of answers) {
      const { change, item, from, isVoid } = answer;
      if (change.effect.kind === 'update') {
        if (!item) continue; // answered without one: the list as it was read
        const place = next.byId.get(idOf(item)) ?? next.byId.get(from);
        if (!place && !isVoid) notRead.set(change.target, { ...answer, before: notRead.get(change.target)?.before ?? answer.before });
        else if (place && !wasRead.has(place)) wasRead.set(place, next.rows.get(place)!.item);
      }
      applyAnswer(next, answer, asRead);
    }
    // An edit can take an item out of the view, or into it. Only where these changes judge the item before it as the
    // list did, and no other edit of it is open: that one may take it back.
    const matches = (item: T) => (list.matches ? list.matches(item) : undefined);
    const isBeingEdited = (id: string) => log.some(({ target, effect }) => effect.kind === 'update' && idNow(target) === id);
    for (const [place, was] of wasRead) {
      const row = next.rows.get(place);
      if (!row || isSame(was, row.item) || isBeingEdited(idOf(row.item))) continue;
      if (matches(was) && matches(row.item) === false) takeOut(next, idOf(row.item));
    }
    for (const { change, item, at, before } of notRead.values()) {
      const id = idOf(item!);
      if (change.target.isGone || next.byId.has(id) || isBeingEdited(id) || (before && matches(before))) continue;
      if (!matches(item!) || !list.belongs(item!)) continue;
      put(next, { item: item!, since: at });
    }
    for (const change of log) {
      const { target, effect, isLocal } = change;
      if (!isLocal || effect.kind !== 'create') continue;
      const asked = askedIn.get(target);
      // The first list that is read takes the place of the one before it, with what was made there.
      if ((of === unread && asked === unread) || isShownIn({ ...asRead, view: list.view }, asked, withEdits(target, effect.item))) put(next, { item: effect.item, since: 0, made: target });
    }
    const before = base;
    base = next;
    stale();
    const shown = current().items;
    base = before; // until the host shows it
    stale();
    read = { base: next, shown, of: list };
    return shown;
  };
  /** Whether the host made `items` from the list just read, and not from the one it had. */
  const isFromRead = (items: readonly T[], shown: readonly T[]): boolean => {
    if (items === shown || !known) return true;
    const [rows, ids] = [new Set(items), new Set(items.map(idOf))];
    const shared = (list: readonly T[]) => [list.filter((x) => rows.has(x)).length, list.filter((x) => ids.has(idOf(x))).length] as const;
    const [now, had] = [shared(shown), shared(known)];
    return now[0] === had[0] ? now[1] >= had[1] : now[0] > had[0];
  };
  const sync = (items: T[], isSameList = false, isCounted = !isSameList): boolean => {
    const last = read;
    read = undefined;
    if (items === known) return false;
    notTaken = 0;
    if (isCounted) countedAnyway = new Set();
    const isRead = last !== undefined && isFromRead(items, last.shown);
    if (!isSameList) for (const [id, { target }] of awayById) if (!target || !isOpen(target)) awayById.delete(id);
    if (last && isRead) {
      base = last.base;
      if (of === unread) unread.view = last.of.view;
      of = last.of;
      away = new WeakMap();
      awayById.clear();
      askedFor.clear();
      stale();
    }
    if (items !== last?.shown) {
      base = taken(items, isSameList, isCounted);
      stale();
    }
    known = items;
    return !isSameList || isRead;
  };
  /** A change is not open any more. */
  const close = (change: Change<T>): void => {
    log = log.filter((other) => other !== change);
    stale();
  };
  /** An update gave the item another id: what is asked of it goes there. */
  const renamed = (from: string, to: string): void => {
    const moved = targets.get(from) ?? [];
    for (const target of moved) target.storedId = to;
    targets.delete(from);
    targets.set(to, [...moved, ...(targets.get(to) ?? [])]);
  };

  return {
    storedAs,
    sync,
    dropped: () => notTaken,
    current,
    shown(items) {
      known = items;
      notTaken = 0;
      countedAnyway = new Set();
      held.clear();
    },
    newTarget: (id, like) => {
      const target: Target = { id, since: ++clock, ...(like?.isNamedHere && { isNamedHere: true }) };
      const asked = like && askedIn.get(like);
      if (asked) askedIn.set(target, asked);
      return target;
    },
    add(change) {
      log.push(change);
      const { target, effect } = change;
      if (effect.kind === 'create') {
        if (!askedIn.has(target)) askedIn.set(target, of); // asked again after it failed: still of that list
        if (change.isLocal && isShownIn(of, askedIn.get(target), effect.item)) put(base, { item: effect.item, since: 0, made: target });
      }
      showIn(viewNow(), change);
      listed = undefined;
    },
    drop(change) {
      if (change.effect.kind === 'create') {
        stopWaiting(base, change.target);
        answeredSince.delete(change.target);
      }
      close(change);
    },
    sent({ target, effect }) {
      if (effect.kind === 'create') {
        target.createSent = ++clock;
        answeredSince.delete(target); // it may be sent again: what was answered before is not about this item
      }
      if (effect.kind === 'delete') target.deleteSent = ++clock;
    },
    answered(change, given) {
      let item = given;
      const { target, effect } = change;
      const from = idNow(target);
      const place = base.byId.get(from);
      const before = effect.kind === 'update' && place ? base.rows.get(place)!.item : undefined;
      let isVoid = target.isGone === true;
      let isReuse = false;
      if (effect.kind === 'create') {
        const id = item ? idOf(item) : target.id;
        const later = answeredSince.get(target)?.get(id);
        isVoid = later === 'deleted';
        if (later !== undefined && later !== 'deleted') item = later;
        if (isVoid) Object.assign(target, { storedId: id, isGone: true, isInDoubt: reused.has(id) });
        else {
          isReuse = stored(target, id);
          // An update answered before was of this item: not of one that another open create makes under the id later.
          for (const outcomes of answeredSince.values()) if (outcomes.get(id) !== 'deleted') outcomes.delete(id);
        }
        answeredSince.delete(target);
      }
      if (effect.kind === 'update' && item && !isVoid && idOf(item) !== from) renamed(from, idOf(item));
      if (effect.kind === 'update' && item && !isVoid) noteForCreates(target, idOf(item), item);
      if (effect.kind === 'delete' && !isVoid) {
        noteForCreates(target, from, 'deleted');
        deleted(target);
      }
      const answer: Answered<T> = { change, item, at: ++clock, from, askedOf: askedIn.get(target), isVoid, isReuse, before };
      if (effect.kind !== 'delete' && !isVoid) noteLatest(target, answer.at, item ?? (effect.kind === 'create' ? effect.item : undefined), effect.kind === 'update' ? effect.data : {});
      for (const reading of readings) reading.push(answer);
      applyAnswer(base, answer, of);
      close(change);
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
        overlay: (items, list) => overlay(items, answers, list),
        end(items) {
          readings.delete(answers);
          return sync(items);
        },
      };
    },
  };
}

/** Whether two values are the same data: a store may keep a copy of what it is given. */
function isSame(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || !a || !b || Array.isArray(a) !== Array.isArray(b)) return false;
  if (a instanceof Date || b instanceof Date) return a instanceof Date && b instanceof Date && a.getTime() === b.getTime();
  const [x, y] = [a as Record<string, unknown>, b as Record<string, unknown>];
  const keys = Object.keys(x);
  // Of what is compared by content only when it has some: two Maps, say, are not the same for having no keys.
  return keys.length === Object.keys(y).length && (keys.length > 0 || Array.isArray(a)) && keys.every((key) => key in y && isSame(x[key], y[key]));
}
