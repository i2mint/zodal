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
 * - **Each mutation is a pure transform of the item list** (`overlay`). Its local effect is that
 *   transform; a refetch that replaces `items` keeps every unsettled mutation visible by
 *   re-applying the overlays (`overlay(items)`; `createZustandStoreSlice`'s `fetchData` does).
 * - **Rollback is precise**: an update takes back only the fields it set, and only where they
 *   still hold its value (a later edit to the same field survives); a delete puts the item back
 *   next to its old neighbour, only if it is still gone; a create removes only its own row.
 * - **One record, one queue**: every mutation joins its item's queue when called, so sends for one
 *   item go in call order (an undoable mutation holds its place while its window runs).
 * - **A provider may assign the id**: a created row is re-keyed to the id the provider answers, and
 *   stays selected, or not, as it was.
 * - **Promises are optional**: the returned promise rejects on failure (and resolves with
 *   `undefined` after Undo), but is never an unhandled rejection; drive the UI from `onFeedback`.
 */

import type { DataProvider } from '@zodal/store';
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
   * back). An item created meanwhile is added only where `belongs` says the list should have it. Call
   * `end` when the reading is over, whatever came of it.
   */
  startRead(): { overlay: (items: T[], belongs: (item: T) => boolean) => T[]; end: () => void };
  /** `items` with every unsettled mutation applied: re-apply after a refetch replaced the list. */
  overlay(items: readonly T[]): T[];
}

type State<T> = CollectionState<T> & { pending?: Record<string, PendingMutation> };

let seq = 0;
const defaultNewId = (): string =>
  typeof globalThis.crypto?.randomUUID === 'function' ? globalThis.crypto.randomUUID() : `tmp-${Date.now().toString(36)}-${++seq}`;

/** The names a host gives items (the keys of a selection), which may differ from the provider's ids. */
export interface ItemKeys {
  /** The key of the item with this id, when the list shows it. */
  keyOf: (itemId: string) => string | undefined;
  /** The item with this key is gone for good. */
  forget: (key: string) => void;
  /** The item with the key `from` has the key `to` now: the provider gave it another id. */
  rename?: (from: string, to: string) => void;
  /** What the host names now (its selection): whether a key was in it, asked later. */
  remember?: () => (key: string) => boolean;
}

/** Build the mutation runner over a state holder and a provider. */
export function createMutations<T extends Record<string, any>>(
  provider: DataProvider<T>,
  get: () => State<T>,
  set: (fn: (s: State<T>) => Partial<State<T>> | State<T>) => void,
  options: MutationOptions = {},
  /** How the host names items, when it keeps their names (a selection), and what to call when one is gone for good. */
  { keyOf, forget, rename = () => {}, remember = () => () => false }: ItemKeys = { keyOf: () => undefined, forget: () => {} },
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
  /** Unsettled mutations' list transforms, in call order (re-applied after a refetch). */
  const overlays = new Map<string, (items: T[]) => T[]>();
  /** Undoable mutations in their window: release (send now) or cancel (undo). */
  const windows = new Map<string, { release: () => void; cancel: () => void; hold: (on: boolean) => void; itemId: string; takeBack: () => void; isOwn?: () => boolean; madeBy?: string }>();
  type Stored = (items: T[], belongs: (item: T) => boolean) => T[];
  /** Readings of the list under way: what was stored since each began. */
  const readings = new Set<Stored[]>();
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
  /** The key of the item each unsettled or failed mutation is on: the item may not be shown any more. */
  const noted = new Map<string, { itemId: string; key: string }>();
  const settle = (id: string) => {
    noted.delete(id);
    setPending(null, id);
  };
  /** The key of an item now, or as the last mutation on it that is still open, or failed, noted it. */
  const keyNow = (itemId: string): string | undefined =>
    keyOf(itemId) ?? [...noted.values()].reverse().find((n) => n.itemId === itemId)?.key;
  /** Replace the list, keeping `totalCount` in step with rows added or removed. */
  const edit = (fn: (items: T[]) => T[]) =>
    set((s) => {
      const items = fn([...s.items]);
      return { items, totalCount: Math.max(0, s.totalCount + items.length - s.items.length) };
    });

  /** Join the item's queue now; `job` runs after the item's earlier mutations settle. */
  const enqueue = <R>(key: string, job: () => Promise<R>): Promise<R> => {
    const prev = chains.get(key) ?? Promise.resolve();
    const run = prev.then(job, job);
    const tail = run.catch(() => {});
    chains.set(key, tail);
    void tail.then(() => {
      if (chains.get(key) === tail) chains.delete(key);
    });
    return run;
  };

  /** Never an unhandled rejection: a host may ignore the promise and use `onFeedback`. */
  const quiet = <R>(p: Promise<R>): Promise<R> => {
    p.catch(() => {});
    return p;
  };

  interface Spec<R> {
    kind: MutationKind;
    itemId: string;
    /** The local effect, as a list transform (none for pessimistic). */
    overlay: (items: T[]) => T[];
    /** Take the local effect back. */
    rollback: () => void;
    send: () => Promise<R>;
    /** Show the provider's answer. */
    answer: (r: R) => void;
    /** Of a delete: the key of its item, noted when it was asked for, so a retry forgets the same item. */
    key?: string;
    /** Of a create: whether the row with its id is the one it made (not one that was there). */
    isOwn?: () => boolean;
  }

  function run<R>(spec: Spec<R>, mode: MutationMode): Promise<R | undefined> {
    const id = `m${++mutationSeq}`;
    const mutation = (status: PendingMutation['status'], error?: unknown): PendingMutation => ({
      id,
      kind: spec.kind,
      itemId: spec.itemId,
      status,
      ...(error === undefined ? {} : { error }),
    });
    const local = mode !== 'pessimistic';
    // A key the host named before the create is another item's, which has the id too: shown or not,
    // or being deleted. It stays as it is.
    const named = local && spec.kind === 'create' ? remember() : () => false;
    const deletedBefore = deletedKeys.length;
    const wasNamed = (key: string) => named(key) && !deletedKeys.includes(key, deletedBefore);
    let made = false;
    /** The key of the row this create made, as it is now (it may have been renamed), or as it was if the list shows another page. */
    const madeKey = (): string | undefined => (spec.isOwn?.() ? keyNow(spec.itemId) : made ? noted.get(id)?.key : undefined);
    /** Take the local effect back; the item of a create that came to nothing leaves the selection too. */
    const takeBack = () => {
      overlays.delete(id);
      const key = madeKey();
      spec.rollback();
      if (key !== undefined && !wasNamed(key)) forget(key);
    };

    const fail = (error: unknown) => {
      if (local) takeBack();
      setPending(mutation('failed', error), id);
      feedback({
        kind: 'failed',
        mutation: mutation('failed', error),
        error,
        retry: async () => {
          settle(id);
          await run(spec, mode === 'undoable' ? 'optimistic' : mode);
        },
      });
    };
    const send = async (): Promise<R> => {
      setPending(mutation('pending'), id);
      try {
        const r = await spec.send();
        overlays.delete(id);
        const from = local ? madeKey() : undefined;
        spec.answer(r);
        for (const stored of readings) stored.push((items, belongs) => withStored(items, belongs, spec.kind, spec.itemId, r));
        const storedId = from === undefined ? spec.itemId : idOf(r as unknown as T);
        // Only for another id: with a key of its own, an answer may show a value that a later change replaces.
        const to = storedId === spec.itemId ? undefined : keyOf(storedId);
        if (from !== undefined && to !== undefined && from !== to && !wasNamed(from)) rename(from, to);
        if (spec.key !== undefined) {
          forget(spec.key);
          deletedKeys.push(spec.key);
        }
        settle(id);
        feedback({ kind: 'committed', mutation: mutation('pending') });
        return r;
      } catch (error) {
        fail(error);
        throw error;
      }
    };

    if (local) {
      overlays.set(id, spec.overlay);
      edit(spec.overlay);
      made = spec.isOwn?.() ?? false;
    }
    const key = spec.key ?? (spec.kind === 'create' ? keyOf(spec.itemId) : undefined);
    if (key !== undefined) noted.set(id, { itemId: spec.itemId, key });
    if (mode !== 'undoable') {
      setPending(mutation('pending'), id);
      return quiet(enqueue(spec.itemId, send));
    }

    // undoable: hold the item's queue place now; send when the window ends (or on flush).
    const seconds = typeof undoSeconds === 'function' ? undoSeconds(spec.kind, spec.itemId) : undoSeconds;
    setPending(mutation('scheduled'), id);
    let release!: () => void;
    let cancel!: () => void;
    const window = new Promise<boolean>((resolve) => {
      release = () => resolve(true);
      cancel = () => resolve(false);
    });
    let remaining = seconds * 1000;
    let startedAt = 0;
    let timer: unknown;
    let held = false;
    const start = () => {
      startedAt = now();
      timer = timers.setTimeout(() => windows.get(id)?.release(), remaining);
    };
    const close = () => {
      timers.clearTimeout(timer);
      windows.delete(id);
    };
    start();
    // The open create that made the row this is asked of, if one did: undoing it takes this back too.
    // Another create is asked of no row.
    const madeBy = spec.isOwn ? undefined : [...windows].reverse().find(([, w]) => w.itemId === spec.itemId && w.isOwn?.())?.[0];
    windows.set(id, {
      itemId: spec.itemId,
      takeBack,
      ...(spec.isOwn ? { isOwn: spec.isOwn } : {}),
      ...(madeBy !== undefined ? { madeBy } : {}),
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
      release: () => {
        close();
        release();
      },
      cancel: () => {
        close();
        cancel();
      },
    });
    const hold = (on: boolean): boolean => {
      const w = windows.get(id);
      w?.hold(on);
      return w !== undefined;
    };
    const undo = (): boolean => {
      const w = windows.get(id);
      if (!w) return false; // already sent: too late to undo
      w.cancel();
      takeBack();
      settle(id);
      feedback({ kind: 'undone', mutation: mutation('scheduled') });
      // Undoing a create also drops what was scheduled on the item it made; not what was asked of
      // another item that had its id.
      for (const [mid, other] of [...windows]) if (other.madeBy === id) cancelScheduled(mid);
      return true;
    };
    feedback({ kind: 'scheduled', mutation: mutation('scheduled'), seconds, undo, hold });
    return quiet(enqueue(spec.itemId, async () => ((await window) ? send() : undefined)));
  }

  /** Cancel a scheduled mutation as if undone, without feedback (its item is gone). */
  function cancelScheduled(mid: string): void {
    windows.get(mid)?.cancel();
    overlays.delete(mid);
    settle(mid);
  }

  // ---- precise local effects ---------------------------------------------------------------
  const indexOf = (items: T[], id: string) => items.findIndex((x) => idOf(x) === id);

  /** The list with the outcome of a mutation the provider has carried out. */
  function withStored(items: T[], belongs: (item: T) => boolean, kind: MutationKind, itemId: string, answer: unknown): T[] {
    if (kind === 'delete') return items.filter((x) => idOf(x) !== itemId);
    if (!answer || typeof answer !== 'object') return items; // a provider that answers nothing: the list as read
    const item = answer as T;
    // An update may change the id: the list has the item under the new one already, or still the old.
    const stored = indexOf(items, idOf(item));
    const at = stored === -1 && kind === 'update' ? indexOf(items, itemId) : stored;
    if (at === -1) return kind === 'create' && belongs(item) ? [...items, item] : items;
    return items.map((x, i) => (i === at ? item : x));
  }

  const overlay = (items: T[]): T[] => {
    let out = [...items];
    for (const f of overlays.values()) out = f(out);
    return out;
  };

  return {
    create(data, call = {}) {
      const mode = call.mode ?? defaultMode;
      const given = (data as Record<string, unknown>)[idField];
      const local = mode !== 'pessimistic';
      const item = (given == null && local ? { ...data, [idField]: newId() } : { ...data }) as T;
      // Key the queue by the item when it has an id, else by this call (unrelated creates run apart).
      const itemId = given == null && !local ? `(new:${++mutationSeq})` : idOf(item);
      let isOwn = false;
      return run<T>(
        {
          kind: 'create',
          itemId,
          isOwn: () => isOwn,
          overlay: (items) => {
            isOwn = indexOf(items, itemId) === -1;
            return isOwn ? [...items, item] : items;
          },
          rollback: () => {
            if (isOwn) edit((items) => items.filter((x) => idOf(x) !== itemId));
          },
          send: () => provider.create(item),
          answer: (created) =>
            edit((items) => {
              // The provider may assign its own id: re-key our row rather than append a second one.
              const at = indexOf(items, isOwn ? itemId : idOf(created));
              if (at === -1) return [...items, created];
              // A refetch meanwhile may have brought it under its stored id already.
              return items.flatMap((x, i) => (i === at ? [created] : idOf(x) === idOf(created) ? [] : [x]));
            }),
        },
        mode,
      );
    },

    update(id, data, call = {}) {
      const mode = call.mode ?? defaultMode;
      const keys = Object.keys(data) as (keyof T)[];
      /** The values before this update, for the fields it sets. */
      let previous: Partial<T> | undefined;
      const apply = (items: T[]) => {
        const at = indexOf(items, id);
        if (at === -1) return items;
        if (previous === undefined) previous = Object.fromEntries(keys.map((k) => [k, items[at]![k]])) as Partial<T>;
        const out = [...items];
        out[at] = { ...items[at]!, ...data };
        return out;
      };
      return run<T>(
        {
          kind: 'update',
          itemId: id,
          overlay: apply,
          rollback: () =>
            edit((items) => {
              const at = indexOf(items, id);
              if (at === -1 || !previous) return items; // never brings back a row that is gone
              const current = items[at]!;
              const restored = { ...current };
              // Only fields still holding this update's value: a later edit to the field survives.
              for (const k of keys) if (Object.is(current[k], data[k])) restored[k] = previous[k] as T[keyof T];
              const out = [...items];
              out[at] = restored;
              return out;
            }),
          send: () => provider.update(id, data),
          answer: (updated) =>
            edit((items) => {
              const at = indexOf(items, id);
              if (at === -1) return items;
              const out = [...items];
              out[at] = updated;
              return out;
            }),
        },
        mode,
      );
    },

    delete(id, call = {}) {
      const mode = call.mode ?? defaultMode;
      let removed: { item: T; before: string | undefined } | undefined;
      return run<void>(
        {
          kind: 'delete',
          itemId: id,
          key: keyNow(id) ?? id,
          overlay: (items) => {
            const at = indexOf(items, id);
            // The list shows something else now (another view or page): nothing to put back there.
            if (at === -1) {
              removed = undefined;
              return items;
            }
            removed = { item: items[at]!, before: at > 0 ? idOf(items[at - 1]!) : undefined };
            return items.filter((_, i) => i !== at);
          },
          rollback: () =>
            edit((items) => {
              if (!removed || indexOf(items, id) !== -1) return items;
              // Back next to its old neighbour (an index would drift after other inserts).
              const after = removed.before === undefined ? -1 : indexOf(items, removed.before);
              const out = [...items];
              out.splice(after + 1, 0, removed.item);
              return out;
            }),
          send: () => provider.delete(id),
          answer: () => edit((items) => items.filter((x) => idOf(x) !== id)),
        },
        mode,
      ) as Promise<void>;
    },

    async flush() {
      const open = [...windows.values()];
      for (const w of open) w.release();
      await Promise.all([...chains.values()]);
    },

    dismiss(mutationId) {
      if (get().pending?.[mutationId]?.status === 'failed') settle(mutationId);
    },

    cancelAll() {
      for (const [mid, w] of [...windows].reverse()) {
        w.takeBack();
        cancelScheduled(mid);
      }
      noted.clear();
      set(() => ({ pending: {} }));
    },

    overlay,

    startRead() {
      const stored: Stored[] = [];
      readings.add(stored);
      return {
        overlay: (items, belongs) => overlay(stored.reduce((out, f) => f(out, belongs), items)),
        end: () => void readings.delete(stored),
      };
    },
  };
}
