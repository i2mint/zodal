/*! @zodal/ui logic · SPDX-License-Identifier: Apache-2.0 · Copyright 2026 Thor Whalen */
/**
 * The headless half of a labelled list: who holds which labels, changing them (one item or
 * many at once), saving, taking a failed save back, and undo. No DOM and no package: a
 * renderer for any framework draws over it.
 *
 * A change is always a list of per-item changes with one message and one undo, so acting on
 * a selection is the same call as acting on one row. Every change can be taken back by itself
 * (`changed.undo()`), whatever happened after it: the revert removes what that change added
 * and puts back what it removed, on top of what the item holds now.
 *
 * Seams: `save` (one item's labels; a rejected promise takes the change back and says so),
 * `offerUndo` (an undo toast), `announce` (a live region), `onChange` (redraw), `messages`.
 */

import {
  TRIAGE_LABEL_SCHEME,
  applyLabel,
  countLabelViews,
  defineLabelScheme,
  describeLabelChange,
  withLabelName,
  inLabelView,
  removeLabel,
  runLabelAction,
  toggleLabel,
} from './label-families.js';
import type { LabelAction, LabelChange, LabelScheme } from './label-families.js';

/** How a change was asked for. `undo` is a change being taken back. */
export type LabelVia = 'full-swipe' | 'button' | 'menu' | 'key' | 'undo' | 'api';

/** What happened to one item. */
export interface LabelItemChange {
  id: string;
  change: LabelChange;
}

/** One change, to one item or to many: what `onChange` and `offerUndo` receive. */
export interface LabelledChange {
  /** One entry per item whose labels changed, never empty. */
  changes: LabelItemChange[];
  via: LabelVia;
  /** One sentence for a status line or a toast. */
  message: string;
  /** Take exactly this change back, whatever came after. False when there is nothing left to take back. */
  undo(): boolean;
}

/** What an undo toast needs. `undo-toast`'s `offerUndo` takes the first two fields as they are. */
export interface UndoOffer {
  message: string;
  undo: () => void;
  changed: LabelledChange;
}

/** The sentences the controller says. */
export interface LabelControllerMessages {
  undone: string;
  nothingToUndo: string;
  saveFailed: string;
  /** `saveNames` failed: the typed name is shown until the page reloads. Optional, so a full set of messages written before it still type-checks. */
  nameSaveFailed?: string;
  /** After a label with no family was taken off. */
  removed: (name: string) => string;
  /** One change to several items: the count and what one of them would have said. */
  many: (count: number, one: string) => string;
}

export const DEFAULT_LABEL_CONTROLLER_MESSAGES: LabelControllerMessages = Object.freeze({
  undone: 'Undone',
  nothingToUndo: 'Nothing to undo',
  saveFailed: 'Could not save: the label was not changed',
  nameSaveFailed: "Could not save the label's name",
  removed: (name: string) => `${name} removed`,
  many: (count: number, one: string) => `${count} items: ${one}`,
});

/** How many changes can be taken back with `undo()`, oldest dropped first. */
export const DEFAULT_UNDO_DEPTH = 20;

export interface LabelChangeOptions {
  via?: LabelVia;
  /** The sentence for this change, in place of the one made from the labels. */
  message?: string;
}

export interface LabelControllerOptions {
  /** Default: `TRIAGE_LABEL_SCHEME`. A scheme with problems throws here, naming them. */
  scheme?: LabelScheme;
  /** Each item's labels to start with. */
  labels?: Record<string, readonly string[]>;
  /** Store one item's labels. A rejected promise takes the change back and says so. */
  save?: (id: string, labels: string[], change: LabelChange) => void | Promise<void>;
  /**
   * Store the names people typed for their labels (`scheme.names` after `nameLabel`), beside the
   * labels. Each call carries the whole map, one after another: a save that never settles holds
   * back the ones after it. Names saved elsewhere meanwhile (another tab) are not merged in; a
   * store that needs that merges on its side.
   */
  saveNames?: (names: Readonly<Record<string, string>>) => void | Promise<void>;
  /** Show an undo toast. Default: none; `undo()` still works. */
  offerUndo?: (offer: UndoOffer) => void;
  /** Say a sentence to assistive tech. */
  announce?: (message: string) => void;
  /** Called after every change: redraw. */
  onChange?: (changed: LabelledChange) => void;
  messages?: Partial<LabelControllerMessages>;
  undoDepth?: number;
}

export interface LabelController {
  /** The scheme, its `names` included: read it at each use, as `nameLabel` replaces it. */
  readonly scheme: LabelScheme;
  /**
   * Keep the name a person typed for a label they made (`resolveCustomLabel`'s `name`), so it is
   * shown as typed; calls `saveNames` when it changes the names. Returns whether it did. Call it
   * before `apply`, so the redraw `apply` triggers already shows the name.
   */
  nameLabel(id: string, name: string): boolean;
  messages: LabelControllerMessages;
  labelsOf(id: string): string[];
  /** Replace an item's labels without announcing, saving or offering undo (fresh data arrived). */
  setLabels(id: string, labels: readonly string[]): void;
  /** Put a label on one item or several (a family label replaces what an item held in its slot). */
  apply(ids: string | readonly string[], labelId: string, options?: LabelVia | LabelChangeOptions): LabelledChange | null;
  /** Take a label off one item or several. */
  remove(ids: string | readonly string[], labelId: string, options?: LabelVia | LabelChangeOptions): LabelledChange | null;
  /** Apply the label, or take it off when the item holds it. */
  toggle(ids: string | readonly string[], labelId: string, options?: LabelVia | LabelChangeOptions): LabelledChange | null;
  /** Run one of `swipeActions`' actions on an item. */
  run(id: string, action: Pick<LabelAction, 'kind' | 'label'>, options?: LabelVia | LabelChangeOptions): LabelledChange | null;
  /** Take back the newest change not yet taken back. False when there is none. */
  undo(): boolean;
  canUndo(): boolean;
  /** Is the item in this view (`main`, `all`, or a label id)? */
  inView(id: string, viewId: string): boolean;
  /** How many of these items each of these views holds. */
  counts(ids: readonly string[], viewIds: readonly string[]): Record<string, number>;
  /** Every label id held by any item. */
  inUse(): string[];
}

const sameLabels = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every(l => b.includes(l));

/** Build the headless controller of a labelled list. */
export function createLabelController(options: LabelControllerOptions = {}): LabelController {
  let scheme = options.scheme ? defineLabelScheme(options.scheme) : TRIAGE_LABEL_SCHEME;
  const messages: LabelControllerMessages = { ...DEFAULT_LABEL_CONTROLLER_MESSAGES, ...(options.messages ?? {}) };
  const depth = options.undoDepth ?? DEFAULT_UNDO_DEPTH;
  const held = new Map<string, string[]>();
  /** What the store is known to hold: what a failed save goes back to. */
  const confirmed = new Map<string, string[]>();
  /** The save in flight for an item, so that saves of one item never overlap. */
  const saving = new Map<string, Promise<void>>();
  /** How many changes each item has had: only the newest save's failure takes anything back. */
  const turn = new Map<string, number>();
  for (const [id, labels] of Object.entries(options.labels ?? {})) {
    held.set(id, [...labels]);
    confirmed.set(id, [...labels]);
  }
  type Entry = { changes: LabelItemChange[]; done: boolean };
  let history: Entry[] = [];

  const say = (message: string) => { if (message) options.announce?.(message); };
  const labelsOf = (id: string) => [...(held.get(id) ?? [])];
  const optionsOf = (given?: LabelVia | LabelChangeOptions): LabelChangeOptions => (typeof given === 'string' ? { via: given } : given ?? {});

  function store(id: string, change: LabelChange): void {
    if (!options.save) return;
    const mine = (turn.get(id) ?? 0) + 1;
    turn.set(id, mine);
    if (!confirmed.has(id)) confirmed.set(id, [...change.before]); // an item first seen here: the store holds what it had
    const send = () => options.save!(id, [...change.after], change);
    let result: void | Promise<void>;
    const before = saving.get(id);
    try {
      result = before ? before.then(send, send) : send();
    } catch (error) {
      result = Promise.reject(error);
    }
    if (!result || typeof (result as Promise<void>).then !== 'function') {
      confirmed.set(id, [...change.after]);
      return;
    }
    const run = (result as Promise<void>).then(
      () => { confirmed.set(id, [...change.after]); },
      () => {
        if (turn.get(id) !== mine) return; // a newer save of this item carries the whole list
        const now = held.get(id) ?? [];
        say(messages.saveFailed);
        if (!sameLabels(now, change.after)) return; // fresh data replaced it meanwhile
        const back = [...(confirmed.get(id) ?? change.before)];
        held.set(id, back);
        const reverted: LabelChange = { before: now, after: back, added: back.filter(l => !now.includes(l)), removed: now.filter(l => !back.includes(l)) };
        options.onChange?.({ changes: [{ id, change: reverted }], via: 'undo', message: messages.saveFailed, undo: () => false });
      },
    );
    saving.set(id, run);
    void run.finally(() => { if (saving.get(id) === run) saving.delete(id); });
  }

  /**
   * Send the whole names map, one save after another, so an older slow save cannot land after a
   * newer one. Only the newest save's failure is said; a name not saved stays shown until reload.
   */
  let namesTurn = 0;
  let namesSaving: Promise<void> = Promise.resolve();
  function storeNames(names: Readonly<Record<string, string>>): void {
    if (!options.saveNames) return;
    const mine = ++namesTurn;
    const send = () => options.saveNames!(names);
    const failed = () => {
      if (namesTurn === mine) say(messages.nameSaveFailed ?? DEFAULT_LABEL_CONTROLLER_MESSAGES.nameSaveFailed ?? '');
    };
    namesSaving = namesSaving.then(send).then(undefined, failed);
  }

  function commit(changes: LabelItemChange[], given?: LabelVia | LabelChangeOptions): LabelledChange | null {
    const real = changes.filter(({ change }) => change.added.length > 0 || change.removed.length > 0);
    if (real.length === 0) return null;
    const { via = 'api', message: said } = optionsOf(given);
    for (const { id, change } of real) held.set(id, [...change.after]);
    const one = describeLabelChange(scheme, real[0]!.change, { removed: messages.removed });
    const message = said ?? (via === 'undo' ? messages.undone : real.length === 1 ? one : messages.many(real.length, one));
    const entry: Entry = { changes: real, done: via === 'undo' };
    const changed: LabelledChange = { changes: real, via, message, undo: () => revert(entry) };
    if (via !== 'undo') {
      history.push(entry);
      if (history.length > depth) history = history.slice(history.length - depth);
      options.offerUndo?.({ message, undo: () => { changed.undo(); }, changed });
    }
    say(message);
    for (const { id, change } of real) store(id, change);
    options.onChange?.(changed);
    return changed;
  }

  function revert(entry: Entry): boolean {
    if (entry.done) return false;
    entry.done = true;
    history = history.filter(e => e !== entry);
    const back: LabelItemChange[] = entry.changes.map(({ id, change }) => {
      const now = labelsOf(id);
      const after = now.filter(l => !change.added.includes(l));
      for (const label of change.removed) if (!after.includes(label)) after.push(label);
      return { id, change: { before: now, after, added: after.filter(l => !now.includes(l)), removed: now.filter(l => !after.includes(l)) } };
    });
    return commit(back, 'undo') !== null;
  }

  const each = (ids: string | readonly string[], make: (labels: string[]) => LabelChange): LabelItemChange[] =>
    (typeof ids === 'string' ? [ids] : [...new Set(ids)]).map(id => ({ id, change: make(labelsOf(id)) }));

  return {
    get scheme() {
      return scheme;
    },
    nameLabel(id, name) {
      const next = withLabelName(scheme, id, name);
      if (next === scheme) return false;
      scheme = next;
      storeNames(next.names ?? {});
      return true;
    },
    messages,
    labelsOf,
    setLabels(id, labels) {
      held.set(id, [...labels]);
      confirmed.set(id, [...labels]);
    },
    apply: (ids, labelId, given) => commit(each(ids, labels => applyLabel(scheme, labels, labelId)), given),
    remove: (ids, labelId, given) => commit(each(ids, labels => removeLabel(scheme, labels, labelId)), given),
    toggle: (ids, labelId, given) => commit(each(ids, labels => toggleLabel(scheme, labels, labelId)), given),
    run: (id, action, given) => commit(each(id, labels => runLabelAction(scheme, labels, action)), given),
    undo() {
      const entry = history[history.length - 1];
      if (!entry || !revert(entry)) {
        say(messages.nothingToUndo);
        return false;
      }
      return true;
    },
    canUndo: () => history.length > 0,
    inView: (id, viewId) => inLabelView(scheme, held.get(id) ?? [], viewId),
    counts: (ids, viewIds) => countLabelViews(scheme, ids.map(id => held.get(id) ?? []), viewIds),
    inUse() {
      const seen = new Set<string>();
      for (const labels of held.values()) for (const label of labels) seen.add(label);
      return [...seen];
    },
  };
}
