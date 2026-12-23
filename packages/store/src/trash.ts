/**
 * Soft delete with a Trash (i2mint/zodal#156): `withTrash(provider)`.
 *
 * "Delete" in an app that holds the user's data should mean **Move to Trash**: the item gets a
 * deletion mark (`deletedAt`, a timestamp), disappears from every list, and can be restored from
 * the Trash until it is deleted permanently (purged), the Trash is emptied, or an optional
 * retention period runs out. Hard delete stays right for things with no value to recover (a draft
 * never saved, a cache), and wherever the backend cannot keep a mark (then the UI confirms first).
 *
 * The wrapper is a `DataProvider` (built by spreading the wrapped provider, so its optional
 * methods carry over; like every zodal provider, the wrapped one is a plain object, not a class
 * instance), so it composes with other wrappers and renderers. Over `createBifurcatedProvider` it goes on the
 * outside: inside, a delete would leave the item in the Trash without its content, so it is refused):
 *
 * - `delete` / `deleteMany` set the mark; `getList` leaves marked items out and `getOne` rejects
 *   them, as after a hard delete (the DataProvider contract holds); `trashed.getOne` finds them.
 * - `moveToTrash`, `restore`, `purge` take ids or a `Selection` (so "move all 340 matching to the
 *   Trash" is one call, and its Undo, `restore` of the returned ids, is one call too).
 * - `trashed` is the Trash itself as a provider: its `getList` lists only marked items, its delete
 *   purges. `trashView` is the matching system view (`deletedAt isNotNull`).
 * - `emptyTrash()` and `purgeExpired()` delete for real; retention is off unless `retentionDays`.
 *   What a query finds is deleted for good only when the store shows its mark: a store that skips an
 *   operator it does not know also gives live items. Each is read again by itself first (`getOne`, a
 *   hundred at a time), since a list may lag, or come from a cache: one without the mark was restored
 *   elsewhere, and stays. Give it the store itself, not a cache of it: a cached item answers that read too.
 *
 * The mark lives in the wrapped provider's own storage, as an ordinary field, so a server-side
 * adapter keeps it in its database. **Remove** (from a playlist, a tag) is membership, not this.
 */

import type { FilterExpression, FilterOperator, IdOf, ItemId, Selection, View } from '@zodal/core';
import { defaultIdOf } from '@zodal/core';
import type { DataProvider, GetListParams, GetListResult } from './data-provider.js';
import type { Version } from './versioning.js';
import { NotFound, isNotFound } from './not-found.js';
import type { ProviderCapabilities } from './capabilities.js';
import { DEFAULT_CAPABILITIES } from './capabilities.js';
import { fetchByIds, getManyByField, walkPages } from './by-ids.js';
import { resolveSelectionIds, resolveSelectionItems } from './views.js';

/** The default name of the deletion mark. */
export const TRASH_FIELD = 'deletedAt';

/** The id of the Trash system view ({@link TrashProvider.trashView}). */
export const TRASH_VIEW_ID = 'trash';

const DAY_MS = 24 * 60 * 60 * 1000;
/** How many items are read again, and then purged, at a time. */
const PURGE_CHUNK = 100;

export interface WithTrashOptions<T> {
  /** The field holding the deletion mark: absent or `null` = live. Default {@link TRASH_FIELD}. */
  field?: string;
  /** Purge items trashed longer ago than this, when {@link TrashProvider.purgeExpired} runs. Default: never. */
  retentionDays?: number;
  /** The mark written on delete. Default: the current time as an ISO string. */
  stamp?: () => string | number;
  /** The current time in ms (retention), injectable for tests. Default `Date.now`. */
  now?: () => number;
  /** An item's id. Default: its `id` field. */
  idOf?: IdOf<T>;
  /**
   * The field holding the ids the provider goes by, so that many ids are read with one query (`in`,
   * per 100 ids) where the provider says it filters on it and on the mark (`serverFilter`,
   * `filterOperators`). Default: `'id'`, or none when `idOf` is given: then ids are read with
   * `getOne`. Give it when the provider goes by another field and its items also have an `id`.
   */
  idField?: string;
  /** At most this many `getOne` calls at once, when ids are read one by one. Default: 8. */
  concurrency?: number;
  /** The Trash view's name (what a view switcher shows). Default `'Trash'`. */
  trashViewName?: string;
}

/** A `DataProvider` whose delete moves to the Trash, plus the Trash's own operations. */
export interface TrashProvider<T> extends DataProvider<T> {
  /** Mark items as trashed; returns the ids actually moved (already trashed ones are skipped). */
  moveToTrash(target: readonly ItemId[] | Selection): Promise<ItemId[]>;
  /** Clear the mark: the items are live again. Returns the ids restored. A selection is resolved in the Trash. */
  restore(target: readonly ItemId[] | Selection): Promise<ItemId[]>;
  /** Delete permanently: ids that are named, trashed or not; of what a query finds, only what is in the Trash (each is read again first). Returns the ids purged. */
  purge(target: readonly ItemId[] | Selection): Promise<ItemId[]>;
  /** Delete everything in the Trash permanently; returns how many. An item whose mark says "no" (`false`, `''`) is listed there and stays: `restore` takes it out. */
  emptyTrash(): Promise<number>;
  /** Purge what has been in the Trash longer than `retentionDays` (nothing when unset); returns how many. */
  purgeExpired(): Promise<number>;
  /** The Trash as a provider: lists only trashed items; its delete purges. */
  readonly trashed: DataProvider<T>;
  /** The Trash system view: `deletedAt isNotNull`. */
  readonly trashView: View;
  /** The deletion mark's field. */
  readonly trashField: string;
}

/** What a wrapper passes on of a provider's Trash, when it has one. */
export type WithTrashOf<T> = Partial<Pick<TrashProvider<T>, 'trashed' | 'trashField'>>;

/** A provider's Trash, when it has one: for a wrapper to pass on, so that what is in it is not taken for missing. */
export function trashOf<T>(provider: DataProvider<T>): Pick<TrashProvider<T>, 'trashed' | 'trashField'> | undefined {
  const { trashed, trashField } = provider as Partial<TrashProvider<T>>;
  return trashed && trashField !== undefined ? { trashed, trashField } : undefined;
}

/** Whether the field of the deletion mark holds one: a time, or anything else an app sets it to but "no". Internal to the package. */
export const isMark = (value: unknown): boolean => value != null && value !== false && value !== '';

const and = (a: FilterExpression | undefined, b: FilterExpression): FilterExpression => (a ? { and: [a, b] } : b);

/**
 * Wrap a provider so that delete moves to a Trash (see the module docs).
 *
 * @example
 * ```ts
 * const songs = withTrash(createLocalStorageProvider({ key: 'songs' }));
 * await songs.delete('s1');                    // moved to the Trash
 * const moved = await songs.moveToTrash(selectMatching({ filter }));
 * await songs.restore(moved);                  // Undo: one call
 * await songs.trashed.getList({});             // what the Trash view shows
 * ```
 */
export function withTrash<T>(provider: DataProvider<T>, options: WithTrashOptions<T> = {}): TrashProvider<T> {
  const {
    field = TRASH_FIELD,
    retentionDays,
    stamp = () => new Date().toISOString(),
    now = Date.now,
    idOf = defaultIdOf,
    idField = options.idOf ? undefined : 'id',
    concurrency = 8,
    trashViewName = 'Trash',
  } = options;
  if (!(Number.isInteger(concurrency) && concurrency > 0)) throw new RangeError(`withTrash: concurrency must be a positive integer, got ${String(concurrency)}`);
  const live: FilterExpression = { field, operator: 'isNull', value: null };
  const dead: FilterExpression = { field, operator: 'isNotNull', value: null };
  const mark = (value: unknown) => ({ [field]: value }) as unknown as Partial<T>;
  const markOf = (item: T) => (item as Record<string, unknown>)[field];

  const scoped = (filter: FilterExpression) => (params: GetListParams): Promise<GetListResult<T>> =>
    provider.getList({ ...params, filter: and(params.filter, filter) });

  /**
   * The ids of the items a query finds in the Trash. The store may not know `isNotNull`, and list live items
   * too: they have no mark. When no row has a value for the field, `null` included, the store may leave it
   * out of its lists, so each is read by itself.
   */
  async function idsInTrash(query: Extract<Selection, { kind: 'query' }>['query'], isIn = isMark): Promise<ItemId[]> {
    const { items } = await resolveSelectionItems(trashed, { kind: 'query', query }, { idOf });
    if (items.some((item) => markOf(item) !== undefined)) return items.filter((item) => isIn(markOf(item))).map(idOf);
    const read = await fetchByIds(provider, items.map(idOf), { concurrency });
    return items.map(idOf).filter((id) => read.has(id) && isIn(markOf(read.get(id)!)));
  }

  /**
   * The live items a query finds. A store that skips `isNull` gives trashed ones too: they show the mark. When no
   * row has a value for the field, the store may leave it out of its lists, so the Trash is asked as well.
   */
  async function idsToTrash(selection: Extract<Selection, { kind: 'query' }>): Promise<ItemId[]> {
    const { items } = await resolveSelectionItems(wrapped, selection, { idOf });
    const isShown = !items.length || items.some((item) => markOf(item) !== undefined);
    const inTrash = new Set(isShown ? [] : (await idsInTrash(selection.query)).map(String));
    return items.filter((item) => !isMark(markOf(item)) && !inTrash.has(String(idOf(item)))).map(idOf);
  }

  /** What a call on the Trash acts on: ids that are named as they are; of what a query finds, only what `isIn`. */
  async function idsToActOn(target: readonly ItemId[] | Selection, isIn = isMark): Promise<{ named: ItemId[]; found: ItemId[] }> {
    const selection = Array.isArray(target) ? undefined : (target as Selection);
    if (selection?.kind !== 'query') return { named: await idsOf(target, trashed), found: [] };
    const excluded = new Set(selection.exclude ?? []);
    const named = new Set((selection.include ?? []).filter((id) => !excluded.has(id)));
    return { named: [...named], found: (await idsInTrash(selection.query, isIn)).filter((id) => !excluded.has(id) && !named.has(id)) };
  }

  /** Resolve a target in a scope (live items, or the Trash). */
  async function idsOf(target: readonly ItemId[] | Selection, scope: DataProvider<T>): Promise<ItemId[]> {
    if (Array.isArray(target)) return [...target];
    return (await resolveSelectionIds(scope, target as Selection, { idOf })).ids;
  }

  const purgeIds = async (ids: ItemId[]) => {
    if (ids.length) await provider.deleteMany(ids);
    return ids;
  };

  /**
   * Purge what a list showed in the Trash, but not what is found without the mark (`isIn`) when it is read by
   * itself: it was restored since. One that is not found goes too: the store may hide what is in the Trash.
   */
  async function purgeListed(ids: ItemId[], isIn = isMark): Promise<ItemId[]> {
    const purged: ItemId[] = [];
    for (let at = 0; at < ids.length; at += PURGE_CHUNK) {
      const some = ids.slice(at, at + PURGE_CHUNK);
      const read = await fetchByIds(provider, some, { concurrency });
      purged.push(...(await purgeIds(some.filter((id) => !read.has(id) || isIn(markOf(read.get(id)!))))));
    }
    return purged;
  }

  const trashed: DataProvider<T> = {
    ...provider,
    getList: scoped(dead),
    async delete(id) { await provider.delete(id); },
    async deleteMany(ids) { await purgeIds(ids); },
    getCapabilities: () => ({ ...(provider.getCapabilities?.() ?? DEFAULT_CAPABILITIES), softDelete: false }),
  };

  /** A live item, or a rejection as if it did not exist (the contract: after delete, getOne rejects). */
  async function getLive(id: ItemId): Promise<T> {
    const item = await provider.getOne(id);
    if (item != null && isMark(markOf(item))) throw new NotFound(id, 'it is in the Trash');
    return item;
  }

  /** Whether the provider itself answers a query for live items by id (one that filters in JS would read all it holds). */
  const queriesLive = (): boolean => {
    let capabilities: ProviderCapabilities | undefined;
    try {
      capabilities = provider.getCapabilities?.();
    } catch {
      return false; // it does not say
    }
    const { serverFilter, filterOperators } = capabilities ?? DEFAULT_CAPABILITIES;
    const takes = (name: string, operator: FilterOperator) =>
      (serverFilter === true || (Array.isArray(serverFilter) && serverFilter.includes(name))) &&
      (filterOperators?.[name] ?? filterOperators?.['*'] ?? [operator]).includes(operator);
    return idField !== undefined && takes(idField, 'in') && takes(field, 'isNull');
  };

  /**
   * The live ones among these ids: trashing again would move an item's mark (and its retention
   * clock), and an id that does not exist (`NotFound`, or nothing given) is skipped, as `deleteMany`
   * skips it (the contract).
   *
   * The query asks for live items only, and is trusted only for what it finds. Any other id is read by
   * itself before it is skipped: the list may lag, come from a cache while the store is offline, or
   * not know the ids. So is every id when the query fails. A failure to read one rejects: never
   * "nothing to trash". (A list that shows a trashed item as live, because it lags
   * or neither filters on the mark nor shows it, gives that item a new mark.)
   */
  async function liveAmong(ids: readonly ItemId[]): Promise<ItemId[]> {
    const byQuery = ids.length > 1 && queriesLive()
      ? await getManyByField<T>({ getList: scoped(live) }, idField!, ids).catch(() => new Map<string, T>())
      : new Map<string, T>();
    // A store that skips an operator it does not know gives trashed ones too.
    for (const [id, item] of byQuery) if (isMark(markOf(item))) byQuery.delete(id);
    const byOne = await fetchByIds(provider, [...new Set(ids)].filter((id) => !byQuery.has(String(id))), { concurrency });
    return ids.filter((id) => {
      if (byQuery.has(String(id))) return true;
      const item = byOne.get(id);
      return item !== undefined && !isMark(markOf(item));
    });
  }

  const wrapped: DataProvider<T> = {
    ...provider,
    getList: scoped(live),
    getOne: getLive,
    // A trashed item reads as absent through getOne, getVersioned, update and updateMany (the
    // contract: after delete, these reject or skip it). Conditional writes and upsert pass through.
    getVersioned: provider.getVersioned
      ? async (id: string) => {
          const found = await provider.getVersioned!(id);
          if (isMark(markOf(found.item))) throw new NotFound(id, 'it is in the Trash');
          return found;
        }
      : undefined,
    // Read, then write: a delete landing between the two still lets this update through (the
    // inner store's own conditional writes are the way to close that).
    async update(id, data) {
      await getLive(id);
      return provider.update(id, data);
    },
    // Restore gives an item back as it was: its content too. Of one that is not there (content may be
    // stored before its item) the provider decides.
    setContent: provider.setContent
      ? async (id, name, content, init) => {
          const item = await provider.getOne(id).catch((error) => {
            if (!isNotFound(error)) throw error;
          });
          if (item != null && isMark(markOf(item))) throw new NotFound(id, 'it is in the Trash');
          return provider.setContent!(id, name, content, init);
        }
      : undefined,
    async updateMany(ids, data) {
      const live = await liveAmong(ids); // a trashed id is skipped, as a missing one
      return live.length ? provider.updateMany(live, data) : [];
    },
    // updateIfVersion passes through: moving to the Trash is a write, so a version read before it conflicts.
    async delete(id) {
      await getLive(id);
      await provider.update(id, mark(stamp()));
    },
    async deleteMany(ids) {
      const liveIds = await liveAmong(ids);
      if (liveIds.length) await provider.updateMany(liveIds, mark(stamp()));
    },
    // A conditional delete is a conditional move to the Trash, never a silent hard delete: without
    // `updateIfVersion` to do that with, the wrapper offers no conditional delete at all.
    deleteIfVersion: provider.updateIfVersion
      ? async (id: string, expected: Version) => { await provider.updateIfVersion!(id, mark(stamp()), expected); }
      : undefined,
    getCapabilities: (): ProviderCapabilities => ({ ...(provider.getCapabilities?.() ?? DEFAULT_CAPABILITIES), softDelete: true }),
  };

  return {
    ...wrapped,
    trashed,
    trashField: field,
    trashView: {
      id: TRASH_VIEW_ID,
      name: trashViewName,
      scope: 'system',
      membership: { rule: { filter: dead } },
      ordering: { kind: 'sort', keys: [{ field, desc: true }] },
      version: 0,
    },

    async moveToTrash(target) {
      // What a query finds is live already; ids that were named (a list, a selection of ids, the
      // additions to a query) are checked.
      const selection = Array.isArray(target) ? undefined : (target as Selection);
      // A store that skips `isNull` gives trashed ones too: a new mark would restart their retention.
      const ids = selection?.kind === 'query' ? await idsToTrash(selection) : await idsOf(target, wrapped);
      const named = new Set(selection?.kind === 'query' ? (selection.include ?? []) : ids);
      const live = new Set(await liveAmong(ids.filter((id) => named.has(id))));
      const liveIds = ids.filter((id) => !named.has(id) || live.has(id));
      if (liveIds.length) await provider.updateMany(liveIds, mark(stamp()));
      return liveIds;
    },

    async restore(target) {
      // Also a value that is no mark (`false`, `''`): the Trash lists it, for it is not null, and this takes it out.
      const { named, found } = await idsToActOn(target, (value) => value != null);
      const ids = [...found, ...named];
      if (ids.length) await provider.updateMany(ids, mark(null));
      return ids;
    },

    async purge(target) {
      const { named, found } = await idsToActOn(target);
      return [...(await purgeListed(found)), ...(await purgeIds(named))];
    },

    async emptyTrash() {
      return (await purgeListed(await idsInTrash({}))).length;
    },

    async purgeExpired() {
      if (retentionDays === undefined) return 0;
      const cutoff = now() - retentionDays * DAY_MS;
      const items = await walkPages((page, pageSize) => trashed.getList({ pagination: { page, pageSize } }), (item) => String(idOf(item)), { pageSize: 500 });
      const isOld = (at: unknown) => {
        const t = typeof at === 'number' ? at : Date.parse(String(at));
        return Number.isFinite(t) && t < cutoff;
      };
      return (await purgeListed(items.filter((item) => isOld(markOf(item))).map(idOf), isOld)).length;
    },
  };
}
