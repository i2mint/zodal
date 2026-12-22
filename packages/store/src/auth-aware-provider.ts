/**
 * Auth-aware provider: the device's records until the user signs in, their account's
 * store after, with the device's records merged up on sign-in (i2mint/zodal#147).
 *
 * `remote()` is asked before every operation: `null` means signed out (use `local`); an
 * account (`{ key, provider }`, or just a provider) means signed in (use the account's
 * provider). Three rules keep data where it belongs:
 *
 * - **`local` only ever holds the device's own records.** Account records are never
 *   written to it, so one account's data cannot be merged into another account, and a
 *   record deleted in the account is not brought back from a stale local copy. An
 *   offline cache of the account is opt-in and per account: `cache: (key) => provider`
 *   puts `createTieredProvider` between the account and that cache.
 * - **The device's records are merged up on every sign-in**, but only those new or
 *   changed since they were last merged into that account (`mergeState` remembers, in
 *   memory by default; pass a persistent provider so a reload does not merge again).
 *   The default merge is a union by id where the strictly newer `updatedAt` wins; with
 *   `appendOnly`, a union that never overwrites. An item in the account's Trash stays there.
 * - **Until a merge has succeeded nothing is cached**, and a failed merge is retried on
 *   the next operation; it never deletes or rewrites a local record. When the account refuses only
 *   some records, the others are merged and `onMergeError` is given a {@link MergeIncomplete}: those
 *   it names stay on the device, and are tried again at the next sign-in or `refresh()`.
 *
 * Accounts are told apart by `key`: return the same key for the same account even when
 * `remote()` builds a new provider object each call. A bare provider is keyed by identity.
 *
 * `DataChangeEvent` has no "source switched" event, so a switch is announced through
 * `onSwitch(listener)`. Switches are noticed on the next operation; call `refresh()` when
 * the auth state changes so listeners and `subscribe` follow at once.
 */

import { TRASH_FIELD, isMark, trashOf } from './trash.js';
import { isNotFound } from './not-found.js';
import { walkPages } from './by-ids.js';
import { isContentRef, type ContentRef } from '@zodal/core';
import type { ContentWriteInit, DataProvider, DataChangeEvent, GetListParams, GetListResult } from './data-provider.js';
import type { ProviderCapabilities } from './capabilities.js';
import { DEFAULT_CAPABILITIES } from './capabilities.js';
import { createInMemoryProvider } from './in-memory.js';
import { createTieredProvider, type TieredProviderOptions } from './tiered-provider.js';

/** Which provider an auth-aware provider is using. */
export type AuthSource = 'local' | 'remote';

/** Announced when the provider switches between local and an account. */
export interface AuthSwitchEvent {
  from: AuthSource;
  to: AuthSource;
  /** The account signed into (`to: 'remote'`) or out of (`from: 'remote'`). */
  account?: string;
}

/** A signed-in account: a stable key and its store. */
export interface RemoteAccount<T> {
  key: string;
  provider: DataProvider<T>;
}

/** What a merge did: the ids written to the account, and the ids left as they were there. */
export interface MergeResult {
  written: string[];
  kept: string[];
}

/** A record that a merge could not bring to the account, and why. */
export interface MergeFailure {
  id: string;
  error: unknown;
}

/** The account refused some records of the device; the others are merged. */
export class MergeIncomplete extends Error {
  constructor(
    /** What was merged. */
    readonly result: MergeResult,
    readonly failed: readonly MergeFailure[],
    /** What to do about it, when there is more to say. */
    hint?: string,
  ) {
    const first = failed[0]?.error;
    const ids = failed.slice(0, 5).map(({ id }) => id).join(', ');
    super(
      `The account refused ${failed.length} record(s) of the device (${ids}${failed.length > 5 ? ', ...' : ''}); the others are merged. ` +
        `The first: ${first instanceof Error ? first.message : String(first)}.${hint ? ` ${hint}` : ''}`,
      { cause: first },
    );
    this.name = 'MergeIncomplete';
  }
}

/** Whether an error is a {@link MergeIncomplete} (also across package copies, by name). */
export function isMergeIncomplete(error: unknown): error is MergeIncomplete {
  return error instanceof MergeIncomplete || (error as { name?: unknown } | null)?.name === 'MergeIncomplete';
}

/**
 * Merges device records (the ones new or changed since the last merge) into an account. `device` is
 * the store they come from, to read their content from. Reject with {@link MergeIncomplete} when
 * only some could not be merged; any other rejection means none is taken for merged.
 */
export type MergeUp<T> = (records: T[], remote: DataProvider<T>, device?: DataProvider<T>) => Promise<MergeResult>;

/** What `mergeState` stores: one per (account, record) merged. */
export interface MergeStateRecord {
  id: string;
  account: string;
  record: string;
  /** The record's fingerprint when it was merged. */
  stamp: string;
  [field: string]: unknown;
}

export interface AuthAwareProviderOptions<T> {
  /** The device's own records (localStorage, IndexedDB): used signed out, merged up on sign-in. */
  local: DataProvider<T>;
  /** The signed-in account, or `null` when signed out. Asked before every operation. */
  remote: () => RemoteAccount<T> | DataProvider<T> | null;
  /** How device records reach the account. Default: {@link mergeByUpdatedAt}. */
  merge?: MergeUp<T>;
  /** An append-only collection (a log): the default merge adds missing records and never overwrites. */
  appendOnly?: boolean;
  /** Field naming the unique id (local and remote must agree). Default: 'id'. */
  idField?: string;
  /** Field the default merge compares. Default: 'updatedAt'. The local provider must stamp it on every edit. */
  updatedAtField?: string;
  /**
   * The mark of an item in a Trash that is not the account's own provider (`withTrash` around this one). Default:
   * {@link TRASH_FIELD}; give both the same name. An item with the mark in the account keeps it, unless the
   * device's copy has the field too and was changed after the mark was set. `false`: the field is one like any other.
   */
  trashField?: string | false;
  /** Reads `updatedAtField` as milliseconds. Default: Date, ISO string, or a number of milliseconds. */
  timeOf?: (value: unknown) => number;
  /** An offline cache for an account (opt-in): the account is read through `createTieredProvider` over it. */
  cache?: (accountKey: string) => DataProvider<T>;
  /** Options for that tier (`maxItems`, `isFresh`, ...). */
  tier?: Omit<TieredProviderOptions<T>, 'hot' | 'cold' | 'idField'>;
  /** Which device records were already merged into which account. Default: in memory. */
  mergeState?: DataProvider<MergeStateRecord>;
  /**
   * Told when a merge failed (it is retried on the next operation), or left some records out
   * ({@link MergeIncomplete}: retried at the next sign-in or `refresh()`). Default: console.warn.
   */
  onMergeError?: (error: unknown) => void;
}

/** What the provider exposes beyond the DataProvider contract. */
export interface AuthAwareProvider<T> extends DataProvider<T> {
  /** Whether an account is signed in now (asks `remote()`). */
  source(): AuthSource;
  /** Listen for switches between local and an account; returns an unsubscribe function. */
  onSwitch(listener: (event: AuthSwitchEvent) => void): () => void;
  /** Check `remote()` now (call it on every auth change), merging up if needed, also what the account refused before. */
  refresh(): Promise<AuthSource>;
}

/** The default `timeOf`: a Date, an ISO string, or a number of milliseconds; anything else is oldest. */
export function defaultTimeOf(value: unknown): number {
  if (value instanceof Date) return value.getTime();
  if (typeof value === 'number') return value;
  if (typeof value === 'string') {
    const t = Date.parse(value);
    return Number.isNaN(t) ? Number.NEGATIVE_INFINITY : t;
  }
  return Number.NEGATIVE_INFINITY;
}

const PAGE_SIZE = 500;

/** Every item of a provider, page by page (an API may cap a list, also below the page size asked for). One without a key counts. */
const listAll = <T extends Record<string, any>>(provider: DataProvider<T>, keyOf: (item: T) => unknown): Promise<T[]> => {
  let unnamed = 0;
  return walkPages((page, pageSize) => provider.getList({ pagination: { page, pageSize } }), (item) => String(keyOf(item) ?? `\u0000${++unnamed}`), { pageSize: PAGE_SIZE });
};

/** How many records are read at once from the account, just before they are written. */
const READ_AHEAD = 8;

/**
 * The default merge: a record the account lacks is added; a record both have is
 * overwritten with the device's only when its `updatedAt` is strictly newer (never, with
 * `appendOnly`). One in the account's Trash (`withTrash`) is kept there, also when
 * the device's copy is newer: that edit stays on the device. So is one whose mark
 * (`trashField`) the device's copy does not have, or which was set after the device's edit.
 *
 * Reads the account's whole collection, page by page, and trusts it only for what it keeps: a list
 * may leave out a field (the mark, `updatedAt`) or an item. Any other record is read by itself
 * just before it is written.
 *
 * Content (a `ContentRef` of a bifurcated device store) is read from the device and written with its
 * record; a content field that holds none is left out.
 *
 * A record the account refuses does not stop the others: the merge then rejects with
 * {@link MergeIncomplete}, which says what was done. A store that is down stops it at once.
 */
export function mergeByUpdatedAt<T extends Record<string, any>>({
  idField = 'id',
  updatedAtField = 'updatedAt',
  appendOnly = false,
  timeOf = defaultTimeOf,
  trashField = TRASH_FIELD,
}: { idField?: string; updatedAtField?: string; appendOnly?: boolean; timeOf?: (value: unknown) => number; trashField?: string | false } = {}): MergeUp<T> {
  /** Whether the account's copy stays as it is. */
  const isKept = (item: T, existing: T): boolean => {
    const mark = trashField === false ? undefined : existing[trashField];
    if (isMark(mark)) {
      const markedAt = defaultTimeOf(mark); // one that cannot be read is kept
      const isRestored = (trashField as string) in item && Number.isFinite(markedAt) && timeOf(item[updatedAtField]) > markedAt;
      if (!isRestored) return true;
    }
    return appendOnly || !(timeOf(item[updatedAtField]) > timeOf(existing[updatedAtField]));
  };

  return async (records, remote, device) => {
    const result: MergeResult = { written: [], kept: [] };
    if (records.length === 0) return result;
    const keyOf = (item: T) => item[idField];
    const byId = (items: T[]) => new Map(items.map((item) => [String(keyOf(item)), item]));
    const listed = byId(await listAll(remote, keyOf));
    // An item in the account's Trash (`withTrash`) was deleted there: it stays there, and can be restored.
    const trash = trashOf(remote);
    const listedInTrash = byId(trash ? await listAll(trash.trashed, keyOf) : []);
    const isHidden = !trash && hidesTrash(remote);

    /** Whether the lists already say that the account's copy stays. */
    const isKeptByList = (item: T, id: string): boolean => {
      const live = listed.get(id);
      const other = listedInTrash.get(id);
      // In both lists, without a mark: a store that skips an operator it does not know lists live items in the Trash.
      if (other && (!live || isMark(other[trash!.trashField]))) return true;
      return live !== undefined && isKept(item, live);
    };
    /** The account's copy, read by itself: from the Trash where there is one, which sees live items too. */
    const inAccount = async (item: T, id: string): Promise<T | 'kept' | undefined> => {
      if (keyOf(item) == null) return undefined; // the account gives it an id
      const found = await readOne(trash?.trashed ?? remote, id).catch((cause) => {
        const reason = cause instanceof Error ? cause.message : String(cause);
        throw copyStatus(new Error(`it could not be read in the account (${reason}). If the account has no such item, its \`getOne\` must reject with NotFound`, { cause }), cause);
      });
      if (!found) return listed.has(id) ? 'kept' : undefined; // listed, and not to be read: deleted since, or hidden in a Trash
      return (trash && isMark(found[trash.trashField])) || isKept(item, found) ? 'kept' : found;
    };
    const write = async (item: T, id: string, existing: T | undefined): Promise<void> => {
      const whole = await withContent(item, id, device);
      // One it hides in a Trash must not be overwritten: `create` refuses it.
      if (existing === undefined && isHidden) await remote.create(whole);
      else if (remote.upsert) await remote.upsert(whole);
      else if (existing === undefined) await remote.create(whole);
      else await remote.update(id, whole);
    };

    const todo: { item: T; id: string }[] = [];
    for (const item of records) {
      const id = String(keyOf(item));
      if (keyOf(item) != null && isKeptByList(item, id)) result.kept.push(id);
      else todo.push({ item, id });
    }
    const failed: MergeFailure[] = [];
    for (let at = 0; at < todo.length; at += READ_AHEAD) {
      const part = todo.slice(at, at + READ_AHEAD);
      const found = await Promise.allSettled(part.map(({ item, id }) => inAccount(item, id)));
      let answers = false; // asked once per part: whether the account still answers after a failure
      for (const [i, { item, id }] of part.entries()) {
        const read = found[i]!;
        try {
          if (read.status === 'rejected') throw read.reason;
          if (read.value === 'kept') {
            result.kept.push(id);
            continue;
          }
          await write(item, id, read.value);
          result.written.push(id);
        } catch (error) {
          if (isAboutTheStore(error)) throw error;
          if (!answers) await remote.getList({ pagination: { page: 1, pageSize: 1 } }).catch(() => { throw error; });
          answers = true;
          failed.push({ id, error });
        }
      }
    }
    if (failed.length) {
      throw new MergeIncomplete(result, failed, isHidden
        ? 'It has a Trash it does not show (softDelete, without `trashed`), and they may be in there. Pass `trashed` and `trashField` on through the wrapper around withTrash (`trashOf` reads them), or give a merge of your own.'
        : undefined);
    }
    return result;
  };
}

/** Whether an error is about the account as a whole (signed out, too many requests, a failing server), whatever the record. */
function isAboutTheStore(error: unknown): boolean {
  const status = (error as { status?: unknown } | null)?.status;
  return typeof status === 'number' && ([401, 408, 429].includes(status) || status >= 500);
}

/** `error` with the `status` of its cause. */
function copyStatus(error: Error, cause: unknown): Error {
  const status = (cause as { status?: unknown } | null)?.status;
  return status === undefined ? error : Object.assign(error, { status });
}

/** The device's record with its content in place of references; a content field that holds none is left out. */
async function withContent<T extends Record<string, any>>(item: T, id: string, device: DataProvider<T> | undefined): Promise<T> {
  if (!device?.getContent) return item;
  const declared = device.getCapabilities?.()?.contentFields;
  const fields = declared
    ? declared.filter((field) => item[field] === undefined || isContentRef(item[field])) // a list may leave them out
    : Object.keys(item).filter((field) => isContentRef(item[field]));
  const whole: Record<string, any> = { ...item };
  for (const field of fields) {
    delete whole[field];
    if (device.headContent && (await device.headContent(id, field)) === null) continue;
    const content = await device.getContent(id, field).catch((error) => {
      if (!isNotFound(error)) throw error;
    });
    if (content != null) whole[field] = content;
  }
  return whole as T;
}

/** An item, or `undefined` when there is none. A read that fails rejects: never "there is none". */
async function readOne<T>(provider: DataProvider<T>, id: string): Promise<T | undefined> {
  try {
    return (await provider.getOne(id)) ?? undefined;
  } catch (error) {
    if (isNotFound(error)) return undefined;
    throw error;
  }
}

/** Whether a provider says it moves deleted items to a Trash. */
function hidesTrash(provider: DataProvider<any>): boolean {
  try {
    return provider.getCapabilities?.()?.softDelete === true;
  } catch {
    return false; // it does not say
  }
}

/**
 * A provider that holds the device's records while signed out and the account's store
 * while signed in, merging the device's records up on sign-in. See the module docs.
 *
 * ```ts
 * const presets = createAuthAwareProvider({
 *   local: createLocalStorageProvider({ storageKey: 'presets' }),
 *   remote: () => auth.user && { key: auth.user.id, provider: accountPresets(auth.user) },
 * });
 * ```
 */
export function createAuthAwareProvider<T extends Record<string, any>>(
  options: AuthAwareProviderOptions<T>,
): AuthAwareProvider<T> {
  const {
    local,
    idField = 'id',
    updatedAtField = 'updatedAt',
    appendOnly = false,
    timeOf = defaultTimeOf,
    trashField = TRASH_FIELD,
    cache,
    tier = {},
    onMergeError = (error: unknown) => console.warn('zodal auth-aware provider: merge failed', error),
  } = options;
  const merge = options.merge ?? mergeByUpdatedAt<T>({ idField, updatedAtField, appendOnly, timeOf, trashField });
  const mergeState = options.mergeState ?? createInMemoryProvider<MergeStateRecord>([]);

  const anonymousKeys = new WeakMap<DataProvider<T>, string>();
  let anonymousCount = 0;
  function account(): RemoteAccount<T> | null {
    const r = options.remote();
    if (!r) return null;
    const maybe = r as Partial<RemoteAccount<T>>;
    if (typeof maybe.key === 'string' && maybe.provider) return r as RemoteAccount<T>;
    const provider = r as DataProvider<T>;
    let key = anonymousKeys.get(provider);
    if (!key) anonymousKeys.set(provider, (key = `provider-${++anonymousCount}`));
    return { key, provider };
  }

  const idOf = (item: T) => String(item[idField]);
  const stampOf = (item: T) => JSON.stringify(item);
  const stateId = (accountKey: string, id: string) => `${accountKey}\u0000${id}`;

  /** Merge the device records new or changed since the last merge into this account. Resolves with what it refused, if any. */
  async function mergeUp(target: RemoteAccount<T>): Promise<MergeIncomplete | undefined> {
    const [mine, state] = await Promise.all([listAll(local, (item) => item[idField]), listAll(mergeState, (s) => stateId(s.account, s.record))]);
    const merged = new Map(state.filter((s) => s.account === target.key).map((s) => [s.record, s.stamp]));
    const dirty = mine.filter((item) => merged.get(idOf(item)) !== stampOf(item));
    if (dirty.length === 0) return undefined;
    let incomplete: MergeIncomplete | undefined;
    try {
      await merge(dirty, target.provider, local);
    } catch (error) {
      if (!isMergeIncomplete(error)) throw error;
      incomplete = error;
    }
    const refused = new Set(incomplete?.failed.map(({ id }) => id));
    for (const item of dirty) {
      if (refused.has(idOf(item))) continue;
      const record: MergeStateRecord = {
        id: stateId(target.key, idOf(item)),
        account: target.key,
        record: idOf(item),
        stamp: stampOf(item),
      };
      if (mergeState.upsert) await mergeState.upsert(record);
      else {
        await mergeState.delete(record.id).catch(() => {});
        await mergeState.create(record);
      }
    }
    return incomplete;
  }

  // Per account key: the merge of the current sign-in (in flight or done), and its view.
  const merges = new Map<string, Promise<boolean>>();
  /** The accounts that refused some records at the last merge. */
  const refusing = new Set<string>();
  const views = new Map<string, DataProvider<T>>();
  let signedInAs: string | null = null;

  function mergeOnce(target: RemoteAccount<T>): Promise<boolean> {
    let pending = merges.get(target.key);
    if (!pending) {
      pending = mergeUp(target).then(
        (incomplete) => {
          if (incomplete) {
            refusing.add(target.key);
            onMergeError(incomplete);
          }
          return true;
        },
        (error) => {
          merges.delete(target.key); // retried on the next operation
          onMergeError(error);
          return false;
        },
      );
      merges.set(target.key, pending);
    }
    return pending;
  }

  function viewOf(target: RemoteAccount<T>): DataProvider<T> {
    if (!cache) return target.provider;
    let view = views.get(target.key);
    if (!view) {
      view = createTieredProvider<T>({ ...tier, hot: cache(target.key), cold: target.provider, idField });
      views.set(target.key, view);
    }
    return view;
  }

  const switchListeners = new Set<(event: AuthSwitchEvent) => void>();
  const changeListeners = new Set<(event: DataChangeEvent<T>) => void>();
  let lastSource: AuthSource | null = null;
  let lastAccount: string | undefined;
  let active: DataProvider<T> | null = null;
  let unsubscribeActive: (() => void) | null = null;

  function follow(provider: DataProvider<T>): void {
    if (provider === active) return;
    unsubscribeActive?.();
    unsubscribeActive = null;
    active = provider;
    if (provider.subscribe && changeListeners.size) {
      unsubscribeActive = provider.subscribe((event) => changeListeners.forEach((l) => l(event)));
    }
  }

  function announce(source: AuthSource, accountKey?: string): void {
    if (lastSource !== null && (lastSource !== source || lastAccount !== accountKey)) {
      const event: AuthSwitchEvent = { from: lastSource, to: source };
      const named = accountKey ?? lastAccount;
      if (named !== undefined) event.account = named;
      switchListeners.forEach((listener) => listener(event));
    }
    lastSource = source;
    lastAccount = accountKey;
  }

  async function current(): Promise<DataProvider<T>> {
    for (;;) {
      const target = account();
      if (!target) {
        if (signedInAs !== null) merges.delete(signedInAs); // the next sign-in merges again
        signedInAs = null;
        announce('local');
        follow(local);
        return local;
      }
      if (signedInAs !== target.key) {
        if (signedInAs !== null) merges.delete(signedInAs);
        signedInAs = target.key;
      }
      const merged = await mergeOnce(target);
      if (account()?.key !== target.key) continue; // auth changed during the merge
      const provider = merged ? viewOf(target) : target.provider;
      announce('remote', target.key);
      follow(provider);
      return provider;
    }
  }

  /** Forward an optional method to the provider in use, refusing when it lacks it. */
  function optional(name: keyof DataProvider<T>) {
    return async (...args: unknown[]) => {
      const p = await current();
      const method = p[name] as ((...a: unknown[]) => Promise<unknown>) | undefined;
      if (!method) throw new TypeError(`the ${lastSource} provider has no ${String(name)}`);
      return method.apply(p, args);
    };
  }

  const provider: AuthAwareProvider<T> = {
    async getList(params: GetListParams): Promise<GetListResult<T>> {
      return (await current()).getList(params);
    },
    async getOne(id) {
      return (await current()).getOne(id);
    },
    async create(data) {
      return (await current()).create(data);
    },
    async update(id, data) {
      return (await current()).update(id, data);
    },
    async updateMany(ids, data) {
      return (await current()).updateMany(ids, data);
    },
    async delete(id) {
      return (await current()).delete(id);
    },
    async deleteMany(ids) {
      return (await current()).deleteMany(ids);
    },
    async upsert(data) {
      const p = await current();
      if (p.upsert) return p.upsert(data);
      const id = idOf(data);
      try {
        await p.getOne(id);
      } catch (error) {
        // Create only when the read said "missing": a failed read (offline, forbidden) must not
        // create over an item that exists.
        if (!isNotFound(error)) throw error;
        return p.create(data);
      }
      return p.update(id, data);
    },
    async upsertMany(data) {
      const p = await current();
      if (p.upsertMany) return p.upsertMany(data);
      const out: T[] = [];
      for (const item of data) out.push(await provider.upsert!(item));
      return out;
    },
    getVersioned: optional('getVersioned') as DataProvider<T>['getVersioned'],
    updateIfVersion: optional('updateIfVersion') as DataProvider<T>['updateIfVersion'],
    deleteIfVersion: optional('deleteIfVersion') as DataProvider<T>['deleteIfVersion'],
    getContent: optional('getContent') as DataProvider<T>['getContent'],
    setContent: optional('setContent') as (
      id: string,
      field: string,
      content: unknown,
      init?: ContentWriteInit,
    ) => Promise<ContentRef>,
    headContent: optional('headContent') as DataProvider<T>['headContent'],
    getUrl: optional('getUrl') as DataProvider<T>['getUrl'],
    getCapabilities(): ProviderCapabilities {
      // What the provider in use reports, as current() would pick it now.
      const target = account();
      if (!target) return local.getCapabilities?.() ?? DEFAULT_CAPABILITIES;
      const p = cache && merges.has(target.key) ? viewOf(target) : target.provider;
      return p.getCapabilities?.() ?? DEFAULT_CAPABILITIES;
    },
    subscribe(callback) {
      changeListeners.add(callback);
      if (active && !unsubscribeActive && active.subscribe) {
        unsubscribeActive = active.subscribe((event) => changeListeners.forEach((l) => l(event)));
      }
      return () => {
        changeListeners.delete(callback);
        if (!changeListeners.size) {
          unsubscribeActive?.();
          unsubscribeActive = null;
        }
      };
    },
    source() {
      return account() ? 'remote' : 'local';
    },
    onSwitch(listener) {
      switchListeners.add(listener);
      return () => switchListeners.delete(listener);
    },
    async refresh() {
      const key = account()?.key;
      if (key !== undefined && refusing.delete(key)) merges.delete(key);
      await current();
      return lastSource!;
    },
  };
  return provider;
}
