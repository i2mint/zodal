/**
 * Mutation modes (zodal#110): where a create / update / delete shows up before the provider
 * answers. The mode lives here, on the mutation; `DataProvider<T>` stays a pure transport.
 *
 * - `'pessimistic'` (default): send, then show the provider's answer. What zodal hosts did before.
 * - `'optimistic'`: show at once, marked pending; send; replace with the provider's answer, or
 *   take the change back, mark the mutation failed and report it with a `retry`.
 * - `'undoable'`: show at once and offer Undo for `undoSeconds`; send only after the window (or
 *   on `flush()`, e.g. from `pagehide`). An undone mutation sends nothing. The `scheduled`
 *   feedback's `hold(on)` pauses the window, so a toast that pauses on hover, focus or a hidden
 *   tab (WCAG 2.2.1) never offers Undo after the send.
 *
 * Headless and framework-free: it reads and writes a {@link CollectionState} through `get`/`set`
 * (Zustand's shape). How it stays correct:
 *
 * - **The list shown is the provider's list with the open mutations applied to it**, in call order
 *   (`local-changes.ts`). A mutation that fails or is undone is left out; the others stay as they
 *   are. A refetch keeps them visible (`startRead`, as `createZustandStoreSlice`'s `fetchData` does, or `overlay`).
 * - **A mutation is asked of an item, not of an id**. One asked of the row of an open create goes to
 *   the item that create stores, under whatever id the provider gives it. When the create is
 *   refused or undone it is not sent: another item may have that id.
 * - **One record, one queue**: every mutation joins its item's queue when called, so sends for one
 *   item go in call order (an undoable mutation holds its place while its window runs). What was
 *   asked of a new item under its two ids is in two queues, and still sent one at a time.
 * - **A provider may assign the id**: a created row is re-keyed to the id the provider answers, and
 *   stays selected, or not, as it was. The id made up for the row (`newId`) keeps meaning that item.
 * - **Promises are optional**: the returned promise rejects on failure (and resolves with
 *   `undefined` after Undo), but is never an unhandled rejection; drive the UI from `onFeedback`.
 */

import type { DataProvider } from '@zodal/store';
import { createLocalChanges, idNow, type Change, type Effect, type ReadList, type Target } from './local-changes.js';
import type { CollectionState } from './store.js';

export type MutationMode = 'pessimistic' | 'optimistic' | 'undoable';
export type MutationKind = 'create' | 'update' | 'delete';

/** A mutation the store is waiting on (`CollectionState.pending`, keyed by mutation id). */
export interface PendingMutation {
  id: string;
  kind: MutationKind;
  itemId: string;
  /** `scheduled`: waiting out its Undo window; `pending`: sent; `failed`: taken back (dismiss it). */
  status: 'scheduled' | 'pending' | 'failed';
  error?: unknown;
}

/** What a host is told about a mutation's life. */
export type MutationFeedback =
  | {
      kind: 'scheduled';
      mutation: PendingMutation;
      seconds: number;
      undo: () => boolean;
      /**
       * `true` stops the window's clock, `false` restarts it with what was left (at least
       * `undoResumeMinSeconds`). One flag, not a count: combine several pause reasons before
       * calling. A window left held is not sent until released, `flush()` or `undo`. Returns
       * `false` once the window is over.
       */
      hold: (on: boolean) => boolean;
    }
  | { kind: 'committed'; mutation: PendingMutation }
  | { kind: 'undone'; mutation: PendingMutation }
  | { kind: 'failed'; mutation: PendingMutation; error: unknown; retry: () => Promise<void> };

/**
 * How long Undo is offered before an undoable mutation is sent. Ten seconds, as the undo-toast
 * research recommends for a deferred action (5 is too short to read, decide and reach the button).
 */
export const DEFAULT_UNDO_SECONDS = 10;

export interface MutationOptions {
  /** Default mode for every mutation. Default: `'pessimistic'`. */
  mode?: MutationMode;
  /**
   * Undo window for `undoable`, in seconds. Default: {@link DEFAULT_UNDO_SECONDS}. A function may
   * vary it per mutation (15 for a costly one); pass the user's own preference when there is one.
   */
  undoSeconds?: number | ((kind: MutationKind, itemId: string) => number);
  /**
   * The least time left after a held window resumes, in seconds. Default: 4. Keep it no shorter
   * than the toast's own minimum (undo-toast: `advise(...).resumeMinMs / 1000`).
   */
  undoResumeMinSeconds?: number;
  /** Told of every scheduled, committed, undone and failed mutation. */
  onFeedback?: (feedback: MutationFeedback) => void;
  /**
   * A new id for an item created optimistically or undoably without one. Default:
   * `crypto.randomUUID()`. A provider that assigns its own id anyway is fine: the row is re-keyed.
   */
  newId?: () => string;
  /** Field holding the item id. Default: `'id'`. */
  idField?: string;
  /** Timers, for tests. Default: global `setTimeout` / `clearTimeout` / `Date.now`. */
  timers?: { setTimeout(fn: () => void, ms: number): unknown; clearTimeout(handle: unknown): void; now?(): number };
}

/** A per-call override. */
export interface MutationCallOptions {
  mode?: MutationMode;
}

export interface Mutations<T> {
  /** Resolves with the stored item, or `undefined` when undone. */
  create(data: Partial<T>, options?: MutationCallOptions): Promise<T | undefined>;
  update(id: string, data: Partial<T>, options?: MutationCallOptions): Promise<T | undefined>;
  delete(id: string, options?: MutationCallOptions): Promise<void>;
  /** Send every mutation still waiting out its Undo window now (call it on `pagehide`). */
  flush(): Promise<void>;
  /** Forget a failed mutation (after the host showed it). */
  dismiss(mutationId: string): void;
  /** Drop every scheduled mutation (unsent, taken back) and clear `pending`: for a reset. */
  cancelAll(): void;
  /**
   * Call it before reading the list again: gives the function that shows the answer. Like `overlay`, and
   * with what was stored after the reading began, which the answer may not have (a deleted item would be
   * back). A new item, stored meanwhile or not yet, is shown only in the `view` it was made in, and
   * where `belongs` says the list should have it. Call `end` when the reading is over, whatever came of it.
   */
  startRead(): { overlay: (items: T[], list: ReadList<T>) => T[]; end: () => void };
  /**
   * Call it when the host gives a list itself, before it is shown. `isSame`: it is the list it had, with rows hidden,
   * shown again or changed, so a copy of a row shown before is that row. Else it may be read anew. A list not given
   * so is taken at the next mutation, as one read anew. `total`: the `totalCount` that is shown with it, when it is set anew.
   */
  given(items: T[], isSame: boolean, total?: number): void;
  /** `items`, a list just read, with every open mutation applied: show this in place of it. */
  overlay(items: readonly T[]): T[];
}

type State<T> = CollectionState<T> & { pending?: Record<string, PendingMutation> };

let seq = 0;
const defaultNewId = (): string =>
  typeof globalThis.crypto?.randomUUID === 'function' ? globalThis.crypto.randomUUID() : `tmp-${Date.now().toString(36)}-${++seq}`;

/** Do each step, also when one before it throws (a listener of the host may): then the first error is thrown. */
function all(...steps: (() => unknown)[]): void {
  const errors: unknown[] = [];
  for (const step of steps) {
    try {
      step();
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length) throw errors[0];
}

/** The names a host gives items (the keys of a selection), which may differ from the provider's ids. */
export interface ItemKeys<T> {
  /** The key of an item, at its place in the list (-1: not shown); none when it has no key of its own there. */
  keyOf: (item: T, index: number) => string | undefined;
  /** The item with this key is gone for good. */
  forget: (key: string) => void;
  /** The item with the key `from` has the key `to` now: the provider gave it another id. */
  rename: (from: string, to: string) => void;
  /** What the host names now (its selection): whether a key was in it, asked later. */
  remember: () => (key: string) => boolean;
}

const NO_KEYS: ItemKeys<unknown> = { keyOf: () => undefined, forget: () => {}, rename: () => {}, remember: () => () => false };

/** A mutation from its call until it has settled. */
interface Running<T> extends Change<T> {
  id: string;
  /** Its Undo window, while it is open. */
  window?: { end: (isSent: boolean) => void; hold: (on: boolean) => void };
  /** Undone, or asked of an item whose create was undone: never sent, and says nothing. */
  isWithdrawn?: boolean;
  /** Take it back as if undone, with what was asked of the item it was to make. */
  withdraw: () => void;
  /** Of a create: whether a key it has now is another item's (the host named it before, and that item is not gone). */
  isOthers?: (key: string) => boolean;
}

/** An item and the name the host has for it. */
interface Named {
  target: Target;
  key: string;
}

/** Build the mutation runner over a state holder and a provider. */
export function createMutations<T extends Record<string, any>>(
  provider: DataProvider<T>,
  get: () => State<T>,
  set: (fn: (s: State<T>) => Partial<State<T>> | State<T>) => void,
  options: MutationOptions = {},
  /** How the host names items, when it keeps their names (a selection), and what to call when one is gone for good. */
  { keyOf, forget, rename, remember }: ItemKeys<T> = NO_KEYS,
): Mutations<T> {
  const {
    mode: defaultMode = 'pessimistic',
    undoSeconds = DEFAULT_UNDO_SECONDS,
    undoResumeMinSeconds = 4,
    onFeedback = () => {},
    newId = defaultNewId,
    idField = 'id',
    timers = {
      setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms),
      clearTimeout: (h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>),
    },
  } = options;
  const idOf = (item: T) => String(item[idField]);
  const now = () => timers.now?.() ?? Date.now();
  const resumeMinMs = Number.isFinite(undoResumeMinSeconds) ? Math.max(0, undoResumeMinSeconds) * 1000 : 4000;
  let mutationSeq = 0;
  /** Per-item send queues (entries removed once idle). */
  const chains = new Map<string, Promise<unknown>>();
  const changes = createLocalChanges<T>(idOf);
  /** Every open mutation, in call order. */
  const running = (): Running<T>[] => changes.open() as Running<T>[];
  /** Calls to the provider under way for items it has, by id. */
  const calling = new Map<string, Promise<unknown>>();
  /** Items stored under another id than the one made up for their row, by that one. */
  const renamed = new Map<string, Target>();
  /** The key of the row of each open create, as last shown. */
  const madeKeys = new Map<Target, string>();
  /** The item of each delete that is open or failed, with its key: it may not be shown any more. */
  const beingDeleted = new Map<string, Named>();
  /** The keys of deleted items, in order: a create open then no longer takes one for another item's. */
  const deletedKeys: string[] = [];

  const feedback = (f: MutationFeedback) => {
    try {
      onFeedback(f);
    } catch (error) {
      queueMicrotask(() => {
        throw error;
      });
    }
  };
  const setPending = (m: PendingMutation | null, id: string) =>
    set((s) => {
      const pending = { ...(s.pending ?? {}) };
      if (m) pending[id] = m;
      else delete pending[id];
      return { pending };
    });
  const settle = (id: string) => {
    beingDeleted.delete(id);
    setPending(null, id);
  };

  /** The list with the changes in it; notes the keys of the rows of open creates. */
  const listNow = (): T[] => {
    const { items, made } = changes.current();
    for (const [create, index] of made) {
      const key = keyOf(items[index]!, index);
      if (key !== undefined) madeKeys.set(create, key);
    }
    return items;
  };
  /** The open creates whose row is in `totalCount`, also while the host hides it; and that count, as last set here. */
  let counted = new Set<Target>();
  let lastTotal: number | undefined;
  const recount = () => void (counted = new Set(changes.current().made.keys()));
  /**
   * Change the log and show the list it gives, keeping `totalCount` in step with rows added or removed. `settled`:
   * the item of a create that ends here, and whether it is stored.
   */
  const show = (edit: () => void, settled?: { target: Target; isStored: boolean }) => {
    const { items: before, totalCount } = get();
    const isRead = changes.sync(before);
    const notCounted = changes.dropped();
    listNow();
    if (isRead || totalCount !== lastTotal) recount(); // the host, or a fetch, counted anew
    const { made: madeBefore } = changes.current();
    edit();
    const items = listNow();
    changes.shown(items);
    const { made } = changes.current();
    let added = items.length - before.length + notCounted;
    // The row of an open create that comes back, or whose item is stored, was counted already, also when the host hid it.
    for (const target of made.keys()) if (!madeBefore.has(target) && counted.has(target)) added -= 1;
    if (settled && counted.has(settled.target) && !madeBefore.has(settled.target)) {
      const isIn = (list: readonly T[]) => list.some((item) => idOf(item) === idNow(settled.target));
      if (!settled.isStored || (isIn(items) && !isIn(before))) added -= 1;
    }
    for (const target of madeBefore.keys()) if (!made.has(target)) counted.delete(target);
    for (const target of made.keys()) counted.add(target);
    if (settled) counted.delete(settled.target);
    lastTotal = Math.max(0, totalCount + added);
    set(() => ({ items, totalCount: lastTotal }));
  };

  /** What a mutation asked of `id` is asked of. */
  const targetOf = (id: string): Target => {
    if (changes.sync(get().items)) recount();
    return changes.targetOf(id) ?? renamed.get(id) ?? changes.storedAs(id);
  };
  /** The key of a target now, or as last known. */
  const keyNow = (target: Target): string | undefined => {
    const { items } = get();
    const at = items.findIndex((item) => idOf(item) === idNow(target));
    return (
      (at === -1 ? undefined : keyOf(items[at]!, at)) ??
      madeKeys.get(target) ??
      [...beingDeleted.values()].reverse().find((d) => idNow(d.target) === idNow(target))?.key
    );
  };

  /** Join the item's queue now; `job` runs after the item's earlier mutations settle. */
  const enqueue = <R>(key: string, job: () => Promise<R>): Promise<R> => {
    const prev = chains.get(key) ?? Promise.resolve();
    const run = prev.then(job, job);
    follow(key, run);
    return run;
  };
  /** What joins this item's queue next waits for `last`. */
  const follow = (key: string, last: Promise<unknown>): void => {
    const tail = last.catch(() => {});
    chains.set(key, tail);
    void tail.then(() => {
      if (chains.get(key) === tail) chains.delete(key);
    });
  };

  /** Never an unhandled rejection: a host may ignore the promise and use `onFeedback`. */
  const quiet = <R>(p: Promise<R>): Promise<R> => {
    p.catch(() => {});
    return p;
  };

  interface Spec {
    target: Target;
    effect: Effect<T>;
    send: (itemId: string) => Promise<T | void>;
    /** Of a delete: its item, noted when it was asked for, so a retry forgets the same one. */
    item?: Named;
  }

  function run(spec: Spec, mode: MutationMode): Promise<T | undefined> {
    const { target, effect } = spec;
    const { kind } = effect;
    const id = `m${++mutationSeq}`;
    const mutation = (status: PendingMutation['status'], error?: unknown): PendingMutation => ({
      id,
      kind,
      // A create keeps the id its row was shown with, which the host knows it by.
      itemId: kind === 'create' ? target.id : idNow(target),
      status,
      ...(error === undefined ? {} : { error }),
    });
    const isLocal = mode !== 'pessimistic';
    const self: Running<T> = {
      id,
      target,
      effect,
      isLocal,
      withdraw: () => {
        self.isWithdrawn = true;
        self.window?.end(false);
        // A listener of the host may throw while the list is shown: it is undone all the same.
        all(takeBack, () => settle(id), ...askedOfIt().map((other) => () => other.withdraw()));
      },
    };
    /** The open mutations asked of the item this create makes. */
    const askedOfIt = () => (kind === 'create' ? running().filter((other) => other !== self && other.target === target) : []);
    if (kind === 'create') {
      // A key the host named before the create is another item's, which has the id too: shown or not,
      // or being deleted. It stays as it is.
      const named = isLocal ? remember() : () => false;
      const deletedBefore = deletedKeys.length;
      self.isOthers = (key) => named(key) && !deletedKeys.includes(key, deletedBefore);
    }
    /** Take the local effect back; the item of a create that came to nothing leaves the selection too. */
    const takeBack = () => {
      if (isLocal) show(() => changes.drop(self), kind === 'create' ? { target, isStored: false } : undefined);
      else changes.drop(self);
      const key = kind === 'create' ? madeKeys.get(target) : undefined;
      if (key === undefined) return;
      madeKeys.delete(target);
      if (!self.isOthers!(key)) forget(key);
    };

    const fail = (error: unknown) => {
      const failed = () => feedback({
        kind: 'failed',
        mutation: mutation('failed', error),
        error,
        retry: async () => {
          settle(id);
          // Tried again already: this one makes another item.
          const isTaken = kind === 'create' && (target.storedId !== undefined || changes.open().some((other) => other.target === target && other.effect.kind === 'create'));
          const again = isTaken ? { ...spec, target: changes.newTarget(target.id, target) } : spec;
          await run(again, mode === 'undoable' ? 'optimistic' : mode);
        },
      });
      all(
        takeBack,
        () => setPending(mutation('failed', error), id),
        // What was asked of the item is not sent: its turn comes now, and says so.
        () => askedOfIt().forEach((other) => other.window?.end(true)),
        failed,
      );
    };
    /** Show what the provider answered, and move what is known of the item to the id it was stored with. */
    const answered = (item: T | undefined) => {
      const before = idNow(target);
      const rekey = () => {
        const to = idNow(target);
        if (to === before) return;
        if (target.isNamedHere) renamed.set(target.id, target);
        // One queue still, whichever id a mutation is asked under.
        const queue = chains.get(before);
        if (queue) follow(to, Promise.all([queue, chains.get(to)]));
      };
      all(() => show(() => changes.answered(self, item), kind === 'create' ? { target, isStored: true } : undefined), rekey, () => kind === 'create' && moveKey(item));
    };
    /** The host's name for the item just created, and what is pending on it, follow it to the id it was stored with. */
    const moveKey = (item: T | undefined) => {
      const from = madeKeys.get(target);
      madeKeys.delete(target);
      const { items } = get();
      const at = items.findIndex((x) => idOf(x) === idNow(target));
      const to = at === -1 ? item && keyOf(item, -1) : keyOf(items[at]!, at);
      if (from !== undefined && !self.isOthers!(from)) {
        if (target.isGone) forget(from);
        else if (to !== undefined && from !== to) rename(from, to);
      }
      for (const other of askedOfIt()) {
        const named = beingDeleted.get(other.id);
        if (named && named.key === from && to !== undefined) named.key = to;
        const m = get().pending?.[other.id];
        if (m) setPending({ ...m, itemId: idNow(target) }, other.id);
      }
    };
    const call = async ({ send }: Spec): Promise<T | void> => {
      const itemId = idNow(target);
      const answer = send(itemId);
      if (kind === 'create') return answer;
      const over = Promise.resolve(answer).then(() => {}, () => {}).then(() => void calling.delete(itemId));
      calling.set(itemId, over);
      return answer;
    };
    const send = async (): Promise<T | undefined> => {
      // What was asked of a new item before its id was known has a queue of its own.
      while (calling.has(idNow(target))) await calling.get(idNow(target));
      if (self.isWithdrawn) return undefined;
      let r: T | void;
      try {
        // Another item may have the id that this one was to have.
        if (kind !== 'create' && target.storedId === undefined) throw new Error(`Item ${target.id} was not created: its ${kind} was not sent`);
        if (kind === 'update' && target.isGone) throw new Error(`Item ${idNow(target)} was deleted: its update was not sent`);
        if (kind === 'delete' && target.isInDoubt) throw new Error(`Item ${idNow(target)} may have been deleted: its delete was not sent`);
        setPending(mutation('pending'), id);
        changes.sent(self);
        const isDone = kind === 'delete' && target.isGone;
        r = isDone ? undefined : await call(spec);
        if (isDone) {
          changes.drop(self);
          settle(id);
          feedback({ kind: 'committed', mutation: mutation('pending') });
          return undefined;
        }
      } catch (error) {
        fail(error);
        throw error;
      }
      // An answer without an id (`{ ok: true }`) is not the item.
      const item = r && typeof r === 'object' && r[idField as keyof T] != null ? r : undefined;
      // It is stored, also when a listener of the host throws while it is shown.
      all(
        () => answered(item),
        () => {
          if (!spec.item) return;
          const { key } = spec.item;
          // A create may have made a row with this key since: a tick made on it is the new item's.
          const isNew = running().some((other) => madeKeys.get(other.target) === key && other.isOthers?.(key) === false);
          all(() => !isNew && forget(key), () => deletedKeys.push(key));
        },
        () => settle(id),
        () => feedback({ kind: 'committed', mutation: mutation('pending') }),
      );
      return r as T | undefined;
    };

    if (isLocal) show(() => changes.add(self));
    else changes.add(self);
    if (spec.item) beingDeleted.set(id, spec.item);
    const queue = idNow(target);
    if (mode !== 'undoable') {
      setPending(mutation('pending'), id);
      return quiet(enqueue(queue, send));
    }

    // undoable: hold the item's queue place now; send when the window ends (or on flush).
    const seconds = typeof undoSeconds === 'function' ? undoSeconds(kind, idNow(target)) : undoSeconds;
    setPending(mutation('scheduled'), id);
    let remaining = seconds * 1000;
    let startedAt = 0;
    let timer: unknown;
    let held = false;
    const start = () => {
      startedAt = now();
      timer = timers.setTimeout(() => self.window?.end(true), remaining);
    };
    const over = new Promise<boolean>((resolve) => {
      self.window = {
        end: (isSent) => {
          timers.clearTimeout(timer);
          delete self.window;
          resolve(isSent);
        },
        hold: (flag) => {
          const on = Boolean(flag);
          if (on === held) return;
          held = on;
          if (on) {
            timers.clearTimeout(timer);
            remaining = Math.max(0, remaining - (now() - startedAt));
          } else {
            remaining = Math.max(remaining, resumeMinMs);
            start();
          }
        },
      };
    });
    start();
    const hold = (on: boolean): boolean => {
      const { window } = self;
      window?.hold(on);
      return window !== undefined;
    };
    const undo = (): boolean => {
      if (!self.window) return false; // already sent: too late to undo
      all(
        () => self.withdraw(),
        () => feedback({ kind: 'undone', mutation: mutation('scheduled') }),
      );
      return true;
    };
    feedback({ kind: 'scheduled', mutation: mutation('scheduled'), seconds, undo, hold });
    return quiet(enqueue(queue, async () => ((await over) ? send() : undefined)));
  }

  return {
    create(data, call = {}) {
      const mode = call.mode ?? defaultMode;
      const given = (data as Record<string, unknown>)[idField];
      const isLocal = mode !== 'pessimistic';
      const isNamedHere = given == null && isLocal;
      const item = (isNamedHere ? { ...data, [idField]: newId() } : { ...data }) as T;
      // Key the queue by the item when it has an id, else by this call (unrelated creates run apart).
      const id = given == null && !isLocal ? `(new:${++mutationSeq})` : idOf(item);
      const target = Object.assign(changes.newTarget(id), isNamedHere && { isNamedHere });
      return run({ target, effect: { kind: 'create', item }, send: () => provider.create({ ...item }) }, mode);
    },

    update(id, data, call = {}) {
      return run({ target: targetOf(id), effect: { kind: 'update', data }, send: (itemId) => provider.update(itemId, data) }, call.mode ?? defaultMode);
    },

    delete(id, call = {}) {
      const target = targetOf(id);
      const item = { target, key: keyNow(target) ?? id };
      const done = run({ target, effect: { kind: 'delete' }, send: (itemId) => provider.delete(itemId), item }, call.mode ?? defaultMode);
      return done as Promise<unknown> as Promise<void>;
    },

    async flush() {
      for (const { window } of running()) window?.end(true);
      await Promise.all([...chains.values()]);
    },

    dismiss(mutationId) {
      if (get().pending?.[mutationId]?.status === 'failed') settle(mutationId);
    },

    cancelAll() {
      for (const mutation of running().reverse()) if (mutation.window) mutation.withdraw();
      beingDeleted.clear();
      set(() => ({ pending: {} }));
    },

    overlay: (items) => changes.overlay(items),

    given(items, isSame, total) {
      const isRead = changes.sync(items, isSame, total !== undefined);
      if (isRead || total !== undefined) recount();
      lastTotal = total ?? lastTotal;
    },
    startRead() {
      const reading = changes.startRead();
      // What is shown when it ends is what was read, before the host changes it.
      return {
        overlay: reading.overlay,
        end: () => {
          if (!reading.end(get().items)) return;
          recount();
          lastTotal = get().totalCount;
        },
      };
    },
  };
}
