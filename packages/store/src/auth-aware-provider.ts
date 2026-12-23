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
 *   the next operation; it never deletes or rewrites a local record. When only some records fail,
 *   the others are merged and `onMergeError` is given a {@link MergeIncomplete}: those it names stay
 *   on the device. Ones the account refused are tried again at the next sign-in or `refresh()`, the
 *   others at a later operation too, after a wait that grows.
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
  /** The same record would be refused again: it waits for the next sign-in or `refresh()`. Otherwise a later operation tries again too, after a wait that grows. */
  isRefused: boolean;
}

/** Some records of the device could not be merged; the ones `result` names are. */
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
      `${failed.length} record(s) of the device could not be merged into the account (${ids}${failed.length > 5 ? ', ...' : ''}); the others are. ` +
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
 * only some could not be merged: of the device's records, those its `result` names are taken for
 * merged, and no other (so add up the results of a merge made of several). Any other rejection means
 * none is.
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
  /**
   * Which device records were already merged into which account. Default: in memory, so each start of the app
   * compares them all again: give a stored one.
   */
  mergeState?: DataProvider<MergeStateRecord>;
  /**
   * Told when a merge failed, or left some records out ({@link MergeIncomplete}). It is retried on
   * a later operation, or, when all it left out were refused, at the next sign-in or `refresh()`.
   * Default: console.warn.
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
/** The time of a record whose content is not there yet: 1 ms into 1970, which no app gives. */
const BEGUN = 1;
/** How long a merge goes on through failures that are no refusal, before it leaves the rest for the next try. */
const MAX_LOST_MS = 10_000;
/** How long after a merge that left records out the next may start: at once the first time, then 2 s, 4 s, ... up to 5 minutes. */
const retryDelay = (tries: number): number => (tries <= 1 ? 0 : Math.min(1000 * 2 ** (tries - 1), 300_000));

/**
 * The default merge: a record the account lacks is added; a record both have is
 * overwritten with the device's only when its `updatedAt` is strictly newer (never, with
 * `appendOnly`). One in the account's Trash (`withTrash`) is kept there, also when
 * the device's copy is newer: that edit stays on the device. So is one whose mark
 * (`trashField`) the device's copy does not have, or which was set after the device's edit.
 *
 * Reads the account's whole collection, page by page, and trusts it only for what it keeps: a list
 * may leave out a field (the mark, `updatedAt`) or an item. Any other record is read by itself
 * (`getOne`) just before it is written: give the account's own store, not a cache of it.
 *
 * Content (a `ContentRef` of a bifurcated device store) is read from the device and written with its
 * record; a content field that holds none is left out. Where the account stores it apart, `updatedAt`
 * is written last (a new record has a time in 1970 until then), so the next merge sends again what
 * stopped half-way. An account that stamps `updatedAt` itself defeats that.
 *
 * A record that fails does not stop the others: the merge then rejects with {@link MergeIncomplete},
 * which says what was done. An account that is signed out, busy or down stops it (`createAuthAwareProvider`
 * then begins the next merge with the other records). A record without an
 * id is not merged: it could not be told from a copy sent before.
 */
export function mergeByUpdatedAt<T extends Record<string, any>>({
  idField = 'id',
  updatedAtField = 'updatedAt',
  appendOnly = false,
  timeOf = defaultTimeOf,
  trashField = TRASH_FIELD,
}: { idField?: string; updatedAtField?: string; appendOnly?: boolean; timeOf?: (value: unknown) => number; trashField?: string | false } = {}): MergeUp<T> {
  /** What a new record has for its time until its content is there: of the same type, and older than its own; else `undefined`. */
  const begunTime = (time: unknown): unknown => {
    const begun = typeof time === 'number' ? BEGUN : typeof time === 'string' ? new Date(BEGUN).toISOString() : time instanceof Date ? new Date(BEGUN) : undefined;
    return begun !== undefined && timeOf(begun) < timeOf(time) ? begun : undefined;
  };
  /** Whether the account's copy stays as it is. */
  const isKept = (item: T, existing: T): boolean => {
    const mark = trashField === false ? undefined : existing[trashField];
    if (isMark(mark)) {
      const markedAt = defaultTimeOf(mark); // one that cannot be read is kept
      const isRestored = (trashField as string) in item && Number.isFinite(markedAt) && timeOf(item[updatedAtField]) > markedAt;
      if (!isRestored) return true;
    }
    const isOlder = !(timeOf(item[updatedAtField]) > timeOf(existing[updatedAtField]));
    if (!appendOnly || isOlder) return isOlder;
    const begun = begunTime(item[updatedAtField]);
    return begun === undefined || timeOf(existing[updatedAtField]) !== timeOf(begun);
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
    const { softDelete, contentFields = [] } = capabilitiesOf(remote);
    const isHidden = !trash && softDelete === true; // it moves deleted items to a Trash, and does not show it

    /** Whether the lists already say that the account's copy stays. */
    const isKeptByList = (item: T, id: string): boolean => {
      const live = listed.get(id);
      const other = listedInTrash.get(id);
      if (other) {
        const mark = other[trash!.trashField];
        // In both lists, without a mark: a store that skips an operator it does not know lists live items in the Trash.
        if (isMark(mark) || (!live && mark === undefined)) return true;
      }
      return live !== undefined && isKept(item, live);
    };
    /** The account's copy, read by itself, and whether it stays. */
    const inAccount = async (item: T, id: string): Promise<{ existing?: T; stays: boolean }> => {
      const row = listed.get(id);
      const read = (provider: DataProvider<T>) =>
        readOne(provider, (row ? keyOf(row) : id) as string).catch((cause) => {
          const reason = cause instanceof Error ? cause.message : String(cause);
          throw copyStatus(new Error(`it could not be read in the account (${reason}). If the account has no such item, its \`getOne\` must reject with NotFound`, { cause }), cause);
        });
      const existing = await read(remote);
      if (existing) return { existing, stays: Boolean(trash && isMark(existing[trash.trashField])) || isKept(item, existing) };
      if (trash && (await read(trash.trashed))) return { stays: true };
      if (row) throw new Error('the account lists it, but does not find it by its id: it may have been deleted since');
      return { stays: false };
    };
    /** Write a record. The time of the edit goes last where content is stored apart: until then the record counts as not merged. */
    const write = async (item: T, id: string, existing: T | undefined, { fields, content }: Parts<T>): Promise<void> => {
      const whole = { ...fields, ...content } as T;
      const isApart = !remote.upsert && Object.keys(content).some((field) => contentFields.includes(field));
      if (!existing) {
        const begun = isApart ? begunTime(item[updatedAtField]) : undefined;
        // One it hides in a Trash must not be overwritten: `create` refuses it.
        if (begun === undefined) await (remote.upsert && !isHidden ? remote.upsert(whole) : remote.create(whole));
        else {
          await remote.create({ ...whole, [updatedAtField]: begun });
          await remote.update(id, { [updatedAtField]: item[updatedAtField] } as Partial<T>);
        }
      } else if (isApart) {
        const { [updatedAtField]: time, ...others } = fields;
        await remote.update(id, others as Partial<T>); // first: refused, it leaves the account's content as it is
        await remote.update(id, content);
        await remote.update(id, { [updatedAtField]: time } as Partial<T>);
      } else if (remote.upsert) await remote.upsert(whole);
      else await remote.update(id, whole);
    };
    const failed: MergeFailure[] = [];
    /** `error`, which stops the merge at this record. */
    const stop = (error: unknown, id: string): unknown => {
      if (typeof error === 'object' && error !== null) stoppedAt.set(error, { records, remote, result, failed: [...failed, { id, error, isRefused: false }] });
      return error;
    };
    const todo: { item: T; id: string }[] = [];
    for (const item of records) {
      const id = String(keyOf(item));
      if (keyOf(item) == null) failed.push({ id, error: new Error(`it has no \`${idField}\``), isRefused: true });
      else if (isKeptByList(item, id)) result.kept.push(id);
      else todo.push({ item, id });
    }
    let lost = 0; // time spent on failures that are no refusal
    for (let at = 0; at < todo.length; at += READ_AHEAD) {
      const part = todo.slice(at, at + READ_AHEAD);
      const readSince = Date.now();
      const found = await Promise.allSettled(part.map(({ item, id }) => inAccount(item, id)));
      if (found.some((read) => read.status === 'rejected' && !isRefusal(read.reason))) lost += Date.now() - readSince;
      let answers = false; // asked once per part: whether the account still answers after a failure
      for (const [i, { item, id }] of part.entries()) {
        const since = Date.now();
        let isDevice = false; // whether the device failed, which says nothing of the account
        try {
          const read = found[i]!;
          if (read.status === 'rejected') throw read.reason;
          const { existing, stays } = read.value;
          if (stays) {
            result.kept.push(id);
            continue;
          }
          isDevice = true;
          const parts = await partsOf(item, id, device, contentFields);
          isDevice = false;
          await write(item, id, existing, parts);
          result.written.push(id);
        } catch (error) {
          const isRefused = !isDevice && isRefusal(error);
          if (!isDevice) {
            if (isAboutTheAccount(error)) throw stop(error, id);
            if (!isRefused && !answers) {
              await remote.getList({ pagination: { page: 1, pageSize: 1 } }).catch(() => { throw stop(error, id); });
              answers = true;
            }
          }
          failed.push({ id, error, isRefused });
          if (isRefused) continue;
          lost += Date.now() - since;
          const left = todo.length - (at + i + 1);
          // The list may come from a cache in front of an account that is down: the rest waits for the next try.
          if (lost >= MAX_LOST_MS && left) throw new MergeIncomplete(result, failed, `That took too long, so ${left} more were not tried yet.`);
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

const statusOf = (error: unknown): number | undefined => {
  const status = (error as { status?: unknown } | null)?.status;
  return typeof status === 'number' ? status : undefined;
};
/** What a merge of these `records` into `remote` had done when an error stopped it, at the last of the `failed`. */
type Stopped = Pick<MergeIncomplete, 'result' | 'failed'> & { records: readonly unknown[]; remote: unknown };
/** Beside the error, which is the account's own: it may be thrown again, by a later merge that did nothing. */
const stoppedAt = new WeakMap<object, Stopped>();
/** Whether an error is about the account as a whole (signed out, too slow, too many requests), whatever the record. */
const isAboutTheAccount = (error: unknown): boolean => [401, 408, 429].includes(statusOf(error) ?? 0);
/** Whether the account said no to this record: sending it again as it is would not help. */
const isRefusal = (error: unknown): boolean => {
  const status = statusOf(error) ?? 0;
  return status >= 400 && status < 500 && !isAboutTheAccount(error);
};

/** `error` with the `status` of its cause. */
function copyStatus(error: Error, cause: unknown): Error {
  const status = statusOf(cause);
  return status === undefined ? error : Object.assign(error, { status });
}

/** A record to send: its content apart from its other fields. */
interface Parts<T> {
  fields: Partial<T>;
  content: Partial<T>;
}

/** The device's record, with its content in place of references; a content field that holds none is left out. `contentFields` are the account's. */
async function partsOf<T extends Record<string, any>>(item: T, id: string, device: DataProvider<T> | undefined, contentFields: readonly string[]): Promise<Parts<T>> {
  const fields: Record<string, any> = { ...item };
  const content: Record<string, any> = {};
  const declared = device?.getContent ? (capabilitiesOf(device).contentFields ?? []) : [];
  for (const field of new Set([...declared, ...contentFields, ...Object.keys(item).filter((key) => isContentRef(item[key]))])) {
    const isMissing = item[field] === undefined ? declared.includes(field) : isContentRef(item[field]); // a list may leave it out
    let value: unknown = item[field];
    if (isMissing && device?.getContent) {
      value = undefined;
      if (!device.headContent || (await device.headContent(id, field)) !== null) {
        value = await device.getContent(id, field).catch((error) => {
          if (!isNotFound(error)) throw error;
        });
      }
    }
    delete fields[field];
    if (value != null) content[field] = value;
    else if (item[field] === null) content[field] = null; // cleared on the device
  }
  return { fields: fields as Partial<T>, content: content as Partial<T> };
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

/** What a provider says of itself, or nothing when it cannot (it is not connected yet, say). */
function capabilitiesOf(provider: DataProvider<any> | undefined): Partial<ProviderCapabilities> {
  try {
    return provider?.getCapabilities?.() ?? {};
  } catch {
    return {};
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

  /** When a record last failed, by `stateId`: those that did are tried after the others, the longest ago first. */
  const failedAt = new Map<string, number>();
  let failures = 0;

  /** Merge the device records new or changed since the last merge into this account. Resolves with what it left out, if any, and whether all that was refused. */
  async function mergeUp(target: RemoteAccount<T>): Promise<{ incomplete: MergeIncomplete; isRefused: boolean } | undefined> {
    const [mine, state] = await Promise.all([listAll(local, (item) => item[idField]), listAll(mergeState, (s) => stateId(s.account, s.record))]);
    const merged = new Map(state.filter((s) => s.account === target.key).map((s) => [s.record, s.stamp]));
    const lastFailure = (item: T) => failedAt.get(stateId(target.key, idOf(item))) ?? 0;
    const dirty = mine.filter((item) => merged.get(idOf(item)) !== stampOf(item)).sort((a, b) => lastFailure(a) - lastFailure(b));
    if (dirty.length === 0) return undefined;
    let failure: unknown;
    let incomplete: MergeIncomplete | undefined;
    let stopped: Pick<MergeIncomplete, 'result' | 'failed'> | undefined;
    try {
      await merge(dirty, target.provider, local);
    } catch (error) {
      failure = error;
      if (isMergeIncomplete(error)) stopped = incomplete = error;
      else {
        const stop = typeof error === 'object' && error !== null ? stoppedAt.get(error) : undefined;
        if (stop?.records !== dirty || stop.remote !== target.provider) throw error;
        stopped = stop;
      }
    }
    // Those that failed go last the next time. One that stopped the merge may be the cause itself: it does not keep the others out.
    for (const { id } of stopped?.failed ?? []) failedAt.set(stateId(target.key, id), ++failures);
    // Only what it says was merged: a merge of one's own may know the records under other ids, or have stopped before some.
    const done = stopped && new Set([...stopped.result.written, ...stopped.result.kept].map(String));
    try {
      for (const item of dirty) {
        if (done && !done.has(idOf(item))) continue;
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
    } catch (error) {
      if (!stopped || incomplete) throw error; // else the account's own error says more
    }
    if (stopped && !incomplete) throw failure;
    if (!incomplete) return undefined;
    const refused = new Set(incomplete.failed.filter((failure) => failure.isRefused).map(({ id }) => id));
    // One it does not name at all was not refused.
    return { incomplete, isRefused: dirty.every((item) => done!.has(idOf(item)) || refused.has(idOf(item))) };
  }

  // Per account key: the merge of the current sign-in (in flight or done), and its view.
  const merges = new Map<string, Promise<boolean>>();
  /** The accounts whose last merge left records out: how many merges in a row did, and when the next may start. */
  const unfinished = new Map<string, { tries: number; retryAt: number }>();
  const views = new Map<string, DataProvider<T>>();
  let signedInAs: string | null = null;

  function forgetMerge(key: string): void {
    merges.delete(key);
    unfinished.delete(key);
  }

  function mergeOnce(target: RemoteAccount<T>): Promise<boolean> {
    const { key } = target;
    const last = unfinished.get(key);
    const known = merges.get(key);
    if (known && !(last && Date.now() >= last.retryAt)) return known;
    unfinished.delete(key); // a merge under way is not started again
    const isCurrent = () => merges.get(key) === pending;
    const tell = (error: unknown) => {
      try {
        onMergeError(error);
      } catch (thrown) {
        if (isCurrent()) forgetMerge(key); // so that a later operation merges again, not only rejects with it
        throw thrown;
      }
    };
    const pending: Promise<boolean> = mergeUp(target).then(
      (left) => {
        if (!left) return true;
        const { incomplete, isRefused } = left;
        const tries = (last?.tries ?? 0) + 1;
        if (isCurrent()) unfinished.set(key, { tries, retryAt: isRefused ? Infinity : Date.now() + retryDelay(tries) });
        tell(incomplete);
        return isRefused;
      },
      (error) => {
        if (isCurrent()) forgetMerge(key); // retried on the next operation
        tell(error);
        return false;
      },
    );
    merges.set(key, pending);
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
        if (signedInAs !== null) forgetMerge(signedInAs); // the next sign-in merges again
        signedInAs = null;
        announce('local');
        follow(local);
        return local;
      }
      if (signedInAs !== target.key) {
        if (signedInAs !== null) forgetMerge(signedInAs);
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
      if (key !== undefined && unfinished.has(key)) forgetMerge(key);
      await current();
      return lastSource!;
    },
  };
  return provider;
}
