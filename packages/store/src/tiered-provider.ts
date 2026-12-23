/**
 * Tiered Provider: a bounded local cache (the hot tier) in front of a remote
 * source of truth (the cold tier), both plain DataProviders.
 *
 * The browser pattern of "the library lives in S3, the recent part lives on this
 * device": `cold` is, say, an HTTP or S3 provider, `hot` a localStorage or
 * IndexedDB one. Reads are served from the hot tier when it holds a fresh copy and
 * fall back to it when the cold tier is unreachable, so recent items stay
 * browsable offline. Writes go to the cold tier first (write-through); the cache
 * follows only once the cold tier accepted them.
 *
 * The cache is best-effort: a hot-tier failure (a full localStorage quota) never
 * fails an operation the cold tier completed. It is reported to `onCacheError`.
 *
 * Which items are cached (`admit`) and which leave when the budget is exceeded
 * (`selectEvictions`, least recently used by default) are options, so the later
 * slices of i2mint/zodal#115 (byte budget, pins, watermarks, second-hit admission,
 * blob tiering) are added as policies without changing callers. Residency records
 * (`{id, at, ...}`) live in their own provider (`residency`), so recency survives a
 * reload when that provider is persistent, the cached items are stored unchanged,
 * and a policy can keep its own fields there (pins, hits, bytes): a touch merges
 * `at` into the record and leaves the other fields alone.
 */

import { isContentRef } from '@zodal/core';
import { isNotFound } from './not-found.js';
import type { DataProvider, GetListParams, GetListResult, DataChangeEvent } from './data-provider.js';
import type { ProviderCapabilities } from './capabilities.js';
import { DEFAULT_CAPABILITIES } from './capabilities.js';
import { createInMemoryProvider } from './in-memory.js';
import { trashOf, type WithTrashOf } from './trash.js';

/** What the tier knows about one cached item. Policies may add their own fields. */
export interface ResidencyRecord {
  id: string;
  /** Last use through the tier, in milliseconds since the epoch. */
  at: number;
  [field: string]: unknown;
}

/** A cached item as an eviction policy sees it. */
export interface Resident {
  id: string;
  /** Its residency record, when the tier has one (none: cached before the log existed). */
  record?: ResidencyRecord;
  /** Its position in the hot tier's own order (0 = first stored). */
  index: number;
}

/** How an item reached the tier: read one by one, listed, or written. */
export type AdmitVia = 'one' | 'list' | 'write';

/** Why the tier answered from the cache instead of the cold tier. */
export interface FallbackInfo {
  op: 'getList' | 'getOne';
  id?: string;
  error: unknown;
}

export interface TieredProviderOptions<T> {
  /** The local cache (e.g. localStorage or IndexedDB). */
  hot: DataProvider<T>;
  /** The source of truth (e.g. HTTP or S3). */
  cold: DataProvider<T>;
  /** Most items the hot tier keeps. Default: 200. */
  maxItems?: number;
  /**
   * Whether a cached copy may be served without asking the cold tier. Default: always.
   * Return false for items that still change remotely (a job still running), so they
   * are re-read from the cold tier until they settle.
   */
  isFresh?: (item: T) => boolean;
  /**
   * Whether an item the tier just saw is cached. Default: items read one by one and
   * items written are; items seen in a list are not (so browsing a long remote list
   * does not flush the recent items out).
   */
  admit?: (item: T, context: { via: AdmitVia }) => boolean;
  /**
   * Which cached items to drop when there are more than `maxItems`. Default: the
   * least recently used; items with no residency record count as older than every
   * recorded one, the later stored the newer.
   */
  selectEvictions?: (residents: Resident[], maxItems: number) => string[];
  /**
   * Whether a cold-tier error should be answered from the cache. Default: failures
   * with no HTTP status below 500 (the network is down, or the server is), never a
   * 4xx (a 401 is a login problem, a 404 a deleted item, not a reason to show a copy).
   */
  fallbackOn?: (error: unknown) => boolean;
  /** Told whenever a read was answered from the cache (to show "offline" in the UI). */
  onFallback?: (info: FallbackInfo) => void;
  /** Told when the cache failed (the operation itself succeeded). Default: console.warn. */
  onCacheError?: (error: unknown) => void;
  /**
   * Where residency records are kept. Default: in memory (recency is lost on reload).
   * Pass a persistent provider (e.g. localStorage) to keep LRU order across sessions.
   */
  residency?: DataProvider<ResidencyRecord>;
  /** Field name used as the unique identifier of items (hot and cold must agree). Default: 'id'. */
  idField?: string;
  /** Clock, for tests. Default: `Date.now`. */
  now?: () => number;
  /**
   * How recently used the items of one listed page count, when a list is admitted. Default:
   * `'first-is-newest'` (the top of a list is what the user sees first); `'last-is-newest'`;
   * or a function ranking an item (higher is more recent, e.g. its timestamp field).
   */
  listRecency?: 'first-is-newest' | 'last-is-newest' | ((item: T) => number);
}

/** What the tier exposes beyond the DataProvider contract. */
export interface TieredProvider<T> extends DataProvider<T>, WithTrashOf<T> {
  /** The items currently cached locally, most recently used first. */
  cached(): Promise<T[]>;
  /** Drop one item (or, with no id, everything) from the hot tier; the cold tier is untouched. */
  evict(id?: string): Promise<void>;
}

const statusOf = (error: unknown): number | undefined => {
  const status = (error as { status?: unknown } | null)?.status;
  return typeof status === 'number' ? status : undefined;
};

/** The default `fallbackOn`: no status (network failure) or a 5xx; never a missing item (it is gone). */
export function isUnreachable(error: unknown): boolean {
  if (isNotFound(error)) return false;
  const status = statusOf(error);
  return status === undefined || status >= 500;
}

/** The default `selectEvictions`: least recently used first. */
export function leastRecentlyUsed(residents: Resident[], maxItems: number): string[] {
  const rank = (r: Resident) => r.record?.at ?? Number.MIN_SAFE_INTEGER + r.index;
  const newestFirst = [...residents].sort((a, b) => rank(b) - rank(a));
  return newestFirst.slice(maxItems).map((r) => r.id);
}

/**
 * Compose a bounded local cache over a remote DataProvider.
 *
 * @example
 * ```typescript
 * const songs = createTieredProvider({
 *   cold: createHttpProvider({ baseUrl: '/api/songs' }),
 *   hot: createLocalStorageProvider({ storageKey: 'songs:recent' }),
 *   residency: createLocalStorageProvider({ storageKey: 'songs:recent:at' }),
 *   maxItems: 100,
 *   isFresh: (song) => song.status === 'complete',
 * });
 * ```
 */
export function createTieredProvider<T extends Record<string, any>>(
  options: TieredProviderOptions<T>,
): TieredProvider<T> {
  const {
    hot,
    cold,
    maxItems = 200,
    isFresh = () => true,
    admit: shouldAdmit = (_item: T, { via }: { via: AdmitVia }) => via !== 'list',
    selectEvictions = leastRecentlyUsed,
    fallbackOn = isUnreachable,
    onFallback = () => {},
    onCacheError = (error: unknown) => console.warn('zodal tiered provider: cache error', error),
    idField = 'id',
    now = Date.now,
    listRecency = 'first-is-newest',
  } = options;
  const residency = options.residency ?? createInMemoryProvider<ResidencyRecord>([]);
  if (!(maxItems >= 0)) throw new RangeError(`maxItems must be >= 0, got ${maxItems}`);

  const idOf = (item: T): string => String(item[idField]);

  // Every change to the hot tier or the residency log runs through this queue, so
  // an admit, a budget pass and a remote event never interleave.
  let queue: Promise<unknown> = Promise.resolve();
  function serial<R>(job: () => Promise<R>): Promise<R> {
    const run = queue.then(job, job);
    queue = run.catch(() => {});
    return run;
  }
  /** Run a cache job; a failure is reported, never thrown. */
  function cacheJob(job: () => Promise<void>): Promise<void> {
    return serial(job).catch(onCacheError);
  }

  /** The cached copy, `undefined` when there is none. A failed read is reported, and is `'unknown'`. */
  async function cachedCopy(id: string): Promise<{ item: T | undefined } | 'unknown'> {
    try {
      return { item: await hot.getOne(id) };
    } catch (error) {
      if (isNotFound(error)) return { item: undefined };
      onCacheError(error);
      return 'unknown';
    }
  }

  /** Write many records in one operation when the provider can (`upsertMany`), else one by one. */
  async function putMany<V extends Record<string, any>>(provider: DataProvider<V>, values: V[], idOfValue: (v: V) => string) {
    if (!values.length) return;
    if (provider.upsertMany) {
      await provider.upsertMany(values);
      return;
    }
    if (provider.upsert) {
      for (const v of values) await provider.upsert(v);
      return;
    }
    // One read to learn which exist, instead of a getOne per item.
    const existing = new Set((await provider.getList({})).data.map((v) => idOfValue(v)));
    for (const v of values) {
      const id = idOfValue(v);
      if (existing.has(id)) await provider.update(id, v);
      else await provider.create(v);
    }
  }

  /** Mark items used, at `at` (same order as `ids`); a record's other fields are kept. */
  async function touchAll(ids: string[], at: number[]): Promise<void> {
    const known = new Map((await residency.getList({})).data.map((r) => [r.id, r]));
    await putMany(residency, ids.map((id, i) => ({ ...known.get(id), id, at: at[i]! })), (r) => r.id);
  }

  function touch(id: string): Promise<void> {
    return touchAll([id], [now()]);
  }

  async function forget(ids: string[]): Promise<void> {
    if (!ids.length) return;
    await hot.deleteMany(ids);
    await residency.deleteMany(ids);
  }

  /** How many writes of an item are under way. */
  const writing = new Map<string, number>();
  /** Items whose copy may not be what the store ended with: the next `getOne` asks the store. A new mark for each reason. */
  const doubtful = new Map<string, object>();
  const doubt = (id: string) => doubtful.set(id, {});

  /**
   * Run a write of these items, and what it does to their copies. Which of two overlapping writes the
   * store did last, their answers do not say.
   */
  async function writeOf<R>(ids: string[], write: () => Promise<R>): Promise<R> {
    const written = [...new Set(ids.map(String))];
    for (const id of written) {
      const others = writing.get(id) ?? 0;
      if (others || doubtful.has(id)) doubt(id); // also for a read under way: it may miss this write
      writing.set(id, others + 1);
    }
    try {
      return await write();
    } finally {
      for (const id of written) {
        const others = writing.get(id)! - 1;
        if (others) writing.set(id, others);
        else writing.delete(id);
      }
    }
  }

  /** Refresh the copies of `ids` with what an update answered. One it does not name is doubtful. */
  async function refreshWith(ids: string[], answer: (T | null | undefined)[] | null | undefined): Promise<void> {
    const items = (Array.isArray(answer) ? answer : []).filter((item): item is T => item?.[idField] !== undefined);
    const named = new Set(items.map(idOf));
    for (const id of ids) if (!named.has(String(id))) doubt(String(id));
    await refresh(items);
  }

  /**
   * Run a write. One that fails may have been done in part, or for some of the items, so their cached
   * copies are read again from the cold tier. A copy stays as it is when that read fails: it may be
   * all there is offline.
   */
  async function rereadOnFailure<R>(ids: string[], write: () => Promise<R>): Promise<R> {
    try {
      return await write();
    } catch (error) {
      if (ids.length === 1 && isNotFound(error)) await cacheJob(() => forget(ids));
      else {
        for (const id of ids) {
          const copy = await cachedCopy(id);
          if (copy !== 'unknown' && copy.item === undefined) continue;
          try {
            await refresh([await cold.getOne(id)]);
          } catch (readError) {
            if (isNotFound(readError)) await cacheJob(() => forget([id]));
            else if (fallbackOn(readError)) break; // unreachable: the others would fail too
          }
        }
      }
      throw error;
    }
  }

  async function enforceBudget(): Promise<void> {
    const [{ data: items }, { data: log }] = await Promise.all([
      hot.getList({}),
      residency.getList({}),
    ]);
    if (items.length <= maxItems) return;
    const records = new Map(log.map((r) => [r.id, r]));
    const residents = items.map((item, index) => {
      const id = idOf(item);
      return { id, index, record: records.get(id) };
    });
    await forget(selectEvictions(residents, maxItems));
  }

  /**
   * The fields whose content the hot tier keeps apart. It refuses a reference to content it does not have,
   * and answers with references of its own, without the `url` or size of the cold tier's. So its copies
   * are not what the cold tier gives: they are served only when that cannot be reached.
   */
  const heldApart = () => hot.getCapabilities?.().contentFields ?? [];

  /** `items` without the references that the hot tier would refuse. Content it already has of such a field stays as it was. */
  function forHot(items: T[]): T[] {
    const fields = heldApart();
    if (!fields.length) return items;
    return items.map((item) => {
      const refs = fields.filter((field) => isContentRef(item[field]));
      return refs.length ? (Object.fromEntries(Object.entries(item).filter(([key]) => !refs.includes(key))) as T) : item;
    });
  }

  let checkedIds = false;
  /**
   * Cache `items` (marking them used unless `touchThem` is false), then trim once to budget.
   * Hot items and residency records are each written in one batch when the providers allow it
   * (zodal#122: one write per item rewrote a localStorage array N times).
   */
  async function store(items: T[], { touchThem = true, recency }: { touchThem?: boolean; recency?: AdmitVia } = {}): Promise<void> {
    if (!items.length || maxItems === 0) return;
    // Dedupe by id, keeping the last copy.
    const byId = new Map<string, T>();
    for (const item of items) byId.set(idOf(item), item);
    const unique = [...byId.values()];
    const ids = unique.map(idOf);
    if (touchThem) {
      // Before the write: a new item is never "oldest". Within one list, recency follows the order.
      const t = now();
      const n = ids.length;
      const at =
        recency === 'list' && n > 1
          ? typeof listRecency === 'function'
            ? (() => {
                const ranks = unique.map(listRecency);
                const order = ranks.map((r, i) => [r, i] as const).sort((a, b) => a[0] - b[0]);
                const out = new Array<number>(n);
                order.forEach(([, i], k) => (out[i] = t - (n - 1 - k) * 1e-3));
                return out;
              })()
            : ids.map((_, i) => (listRecency === 'first-is-newest' ? t - i * 1e-3 : t - (n - 1 - i) * 1e-3))
          : ids.map(() => t);
      await touchAll(ids, at);
    }
    await putMany(hot, forHot(unique), idOf);
    if (!checkedIds) {
      const id = ids[0]!;
      const copy = await cachedCopy(id);
      if (copy !== 'unknown' && copy.item === undefined) {
        throw new Error(
          `zodal tiered provider: the hot tier does not find an item by its '${idField}' ` +
            `(${id}); give hot, cold and the tier the same idField`,
        );
      }
      checkedIds = copy !== 'unknown';
    }
    await enforceBudget();
  }

  function admit(items: T[], via: AdmitVia): Promise<void> {
    const chosen = items.filter((item) => shouldAdmit(item, { via }));
    return cacheJob(() => store(chosen, { recency: via }));
  }

  /** Refresh copies already cached (a write or a remote change), without counting a use. */
  async function refresh(items: T[]): Promise<void> {
    const unknown: string[] = [];
    await cacheJob(async () => {
      const cachedOnes: T[] = [];
      for (const item of items) {
        const copy = await cachedCopy(idOf(item));
        if (copy === 'unknown') unknown.push(idOf(item));
        else if (copy.item !== undefined) cachedOnes.push(item);
      }
      await store(cachedOnes, { touchThem: false });
    });
    // Whether they are cached is not known: a copy left as it was would be served in place of the new item.
    if (unknown.length) await cacheJob(() => forget(unknown));
  }

  // A budget lowered since the last session (or maxItems 0) applies before the first read.
  const ready = cacheJob(() => (maxItems === 0 ? hot.getList({}).then(({ data }) => forget(data.map(idOf))) : enforceBudget()));

  const tier: TieredProvider<T> = {
    async getList(params: GetListParams): Promise<GetListResult<T>> {
      await ready;
      let result: GetListResult<T>;
      try {
        result = await cold.getList(params);
      } catch (error) {
        if (!fallbackOn(error)) throw error;
        let local: GetListResult<T>;
        try {
          local = await hot.getList(params);
        } catch {
          throw error;
        }
        onFallback({ op: 'getList', error });
        return local;
      }
      await admit(result.data, 'list');
      return result;
    },

    async getOne(id: string): Promise<T> {
      await ready;
      const copy = await cachedCopy(id);
      const cachedItem = copy === 'unknown' ? undefined : copy.item;
      const mark = doubtful.get(String(id));
      const isSettled = !writing.has(String(id));
      if (cachedItem !== undefined && !mark && !heldApart().length && isFresh(cachedItem)) {
        await cacheJob(() => touch(id));
        return cachedItem;
      }
      let item: T;
      try {
        item = await cold.getOne(id);
      } catch (error) {
        if (isNotFound(error) && (copy === 'unknown' || cachedItem !== undefined)) {
          await cacheJob(() => forget([id])); // deleted remotely: drop the copy
        } else if (cachedItem !== undefined && fallbackOn(error)) {
          onFallback({ op: 'getOne', id, error });
          return cachedItem; // stale beats nothing when offline
        }
        throw error;
      }
      if (mark) {
        await refresh([item]); // also where `admit` would not take it
        if (isSettled && doubtful.get(String(id)) === mark) doubtful.delete(String(id));
      }
      await admit([item], 'one');
      return item;
    },

    async create(data: Partial<T>): Promise<T> {
      return writeOf(data?.[idField] === undefined ? [] : [data[idField]], async () => {
        const item = await cold.create(data);
        await admit([item], 'write');
        return item;
      });
    },

    async update(id: string, data: Partial<T>): Promise<T> {
      return writeOf([id], async () => {
        const item = await rereadOnFailure([id], () => cold.update(id, data));
        await refreshWith([id], [item]);
        return item;
      });
    },

    async updateMany(ids: string[], data: Partial<T>): Promise<T[]> {
      return writeOf(ids, async () => {
        const items = await rereadOnFailure(ids, () => cold.updateMany(ids, data));
        await refreshWith(ids, items);
        return items;
      });
    },

    async delete(id: string): Promise<void> {
      await writeOf([id], async () => {
        await rereadOnFailure([id], () => cold.delete(id));
        await cacheJob(() => forget([id]));
      });
    },

    async deleteMany(ids: string[]): Promise<void> {
      await writeOf(ids, async () => {
        await rereadOnFailure(ids, () => cold.deleteMany(ids));
        await cacheJob(() => forget(ids));
      });
    },

    getCapabilities(): ProviderCapabilities {
      // The tier answers the full query in both tiers, so the cold tier's word holds, except
      // conditional writes, which the tier does not (yet) route through its cache.
      const { versioned: _notRouted, ...caps } = cold.getCapabilities?.() ?? DEFAULT_CAPABILITIES;
      return caps;
    },

    async cached(): Promise<T[]> {
      await ready;
      return serial(async () => {
        const [{ data: items }, { data: log }] = await Promise.all([
          hot.getList({}),
          residency.getList({}),
        ]);
        const records = new Map(log.map((r) => [r.id, r]));
        const residents = items.map((item, index) => ({ id: idOf(item), index, record: records.get(idOf(item)) }));
        const byId = new Map(items.map((item) => [idOf(item), item]));
        return leastRecentlyUsed(residents, 0).map((id) => byId.get(id)!); // newest first
      });
    },

    async evict(id?: string): Promise<void> {
      await serial(async () => {
        const ids = id === undefined ? (await hot.getList({})).data.map(idOf) : [id];
        await forget(ids);
      });
    },
  };

  if (cold.upsert) {
    const coldUpsert = cold.upsert.bind(cold);
    tier.upsert = async (data: T): Promise<T> =>
      writeOf([idOf(data)], async () => {
        const item = await coldUpsert(data);
        await admit([item], 'write');
        return item;
      });
  }
  if (cold.subscribe) {
    const coldSubscribe = cold.subscribe.bind(cold);
    tier.subscribe = (callback: (event: DataChangeEvent<T>) => void) => {
      // Events are applied, and passed on, in the order they arrived.
      let delivered: Promise<void> = Promise.resolve();
      return coldSubscribe((event) => {
        const changed = String((event as { id?: unknown }).id ?? (event as { item?: T }).item?.[idField]);
        if (writing.has(changed) || doubtful.has(changed)) doubt(changed);
        const sync =
          event.type === 'deleted'
            ? cacheJob(() => forget([event.id]))
            : event.type === 'updated'
              ? refresh([event.item])
              : Promise.resolve();
        delivered = delivered.then(() => sync).then(() => callback(event));
      });
    };
  }
  // Content stays in the cold tier in this slice (zodal#115 tiers blobs later).
  if (cold.getContent) tier.getContent = cold.getContent.bind(cold);
  if (cold.setContent) tier.setContent = cold.setContent.bind(cold);
  if (cold.getUrl) tier.getUrl = cold.getUrl.bind(cold);
  if (cold.headContent) tier.headContent = cold.headContent.bind(cold);
  // The Trash is the cold tier's (`withTrash`), and a sign-in merge must see it. What is in it is not cached,
  // but an item trashed elsewhere may still be here: a write to it there drops the copy.
  const trash = trashOf(cold);
  if (!trash) return tier;
  const dropping = <A extends unknown[], R>(write: (...args: A) => Promise<R>, idsIn: (...args: A) => string[]) => async (...args: A): Promise<R> => {
    try {
      return await write(...args);
    } finally {
      await cacheJob(() => forget(idsIn(...args))); // also when it failed: some of it may be done
    }
  };
  const { trashed, trashField } = trash;
  return Object.assign(tier, {
    trashField,
    trashed: {
      ...trashed,
      update: dropping(trashed.update, (id) => [id]),
      updateMany: dropping(trashed.updateMany, (ids) => ids),
      delete: dropping(trashed.delete, (id) => [id]),
      deleteMany: dropping(trashed.deleteMany, (ids) => ids),
      ...(trashed.upsert && { upsert: dropping(trashed.upsert, (item) => [idOf(item as T)]) }),
      ...(trashed.updateIfVersion && { updateIfVersion: dropping(trashed.updateIfVersion, (id) => [id]) }),
      ...(trashed.deleteIfVersion && { deleteIfVersion: dropping(trashed.deleteIfVersion, (id) => [id]) }),
    },
  });
}
