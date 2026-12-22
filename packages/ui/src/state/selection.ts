/**
 * Selection state: what a list's checkboxes hold, on the core `Selection` (i2mint/zodal#155).
 *
 * One record, three fields: the `selection` itself (explicit ids, or "all matching" as a query
 * plus exceptions), the `anchor` a shift-click extends from, and whether the list is in
 * `selectMode` (touch: a long-press enters it, and taps then select instead of open). Items are
 * named by a key (`IdOf`), never by row index, so a selection survives a sort, a filter change,
 * a page change and Back.
 *
 * Everything here is a pure function `(state, ...) → state`. `createCollectionStore` and
 * `createSelectionSlice` are both built on these, so the rules live once. TanStack Table's
 * `rowSelection` is a projection ({@link toRowSelection}, keyed by the same key: give the table
 * `getRowId`), and {@link fromRowSelection} reads its change back.
 *
 * "Shown" is the ids the person can see, in their order: what a range and "select all shown"
 * apply to, and what a query selection's matcher is built over.
 */

import {
  EMPTY_SELECTION,
  forgetSelected,
  isSelectionEmpty,
  jsonEqual,
  renameSelected as renameSelectedCore,
  selectionPredicate,
  selectMatching as selectMatchingCore,
  selectRange as selectRangeCore,
  setSelected,
  toggleSelected as toggleSelectedCore,
} from '@zodal/core';
import type { ItemId, Query, Selection } from '@zodal/core';

/** The selection part of a collection UI's state. */
export interface SelectionState {
  /** What is selected: ids, or a query plus exceptions ("all 340 matching, except these 3"). */
  selection: Selection;
  /** Where a shift-click range starts: the item last toggled. `null`: none yet. */
  selectionAnchor: ItemId | null;
  /** Touch select mode: taps select instead of opening. Leaving it clears the selection. */
  selectMode: boolean;
}

/** What the person can see now: the ids, in order, and (for a query selection) which match. */
export interface ShownContext {
  /** The ids shown, in their order. */
  shown: readonly ItemId[];
  /**
   * Whether an id matches a query selection's query (`queryMatcher(query, items)`). Needed only
   * while the selection is a query; an explicit selection never reads it.
   */
  matches?: (id: ItemId) => boolean;
  /**
   * Whether `matches` is current for an id (it is loaded, or the provider's answer covers it).
   * With a live `total`, an exception is then counted only while it is one: an excluded id that
   * no longer matches is not subtracted, an included id that now matches is not added again.
   * An id it does not know (another page) is counted as the selection holds it.
   */
  knows?: (id: ItemId) => boolean;
}

/** The header checkbox: nothing shown is selected, some are, or all of them. */
export type SelectionCheckState = 'none' | 'some' | 'all';

/** Nothing selected, no anchor, not in select mode. */
export const initialSelectionState = (): SelectionState => ({
  selection: EMPTY_SELECTION,
  selectionAnchor: null,
  selectMode: false,
});

const opts = (ctx: Pick<ShownContext, 'matches'>) => (ctx.matches ? { matches: ctx.matches } : {});

/** Replace the selection (from a saved state, the URL, another view). The anchor is dropped. */
export function setSelection<S extends SelectionState>(state: S, selection: Selection): S {
  return { ...state, selection, selectionAnchor: null };
}

/** Select or unselect one item; it becomes the anchor of the next range. */
export function toggleSelected<S extends SelectionState>(state: S, id: ItemId, ctx: Pick<ShownContext, 'matches'> = {}): S {
  return { ...state, selection: toggleSelectedCore(state.selection, id, opts(ctx)), selectionAnchor: id };
}

/**
 * Shift-click on `id`: every shown item from the anchor to `id` takes the anchor's state. With no
 * anchor, or one not shown, it toggles `id` (which becomes the anchor). The anchor stays where it
 * was, so a second shift-click re-draws the range from it.
 */
export function selectRange<S extends SelectionState>(state: S, id: ItemId, ctx: ShownContext): S {
  const anchor = state.selectionAnchor;
  if (anchor === null || !ctx.shown.includes(anchor)) return toggleSelected(state, id, ctx);
  return { ...state, selection: selectRangeCore(state.selection, { anchor, id, shown: ctx.shown }, opts(ctx)) };
}

/** Select every shown item, keeping what was already selected elsewhere. */
export function selectAllShown<S extends SelectionState>(state: S, ctx: ShownContext): S {
  return { ...state, selection: setSelected(state.selection, ctx.shown, true, opts(ctx)) };
}

/** Unselect every shown item, keeping what is selected elsewhere (the header box, unticked). */
export function unselectAllShown<S extends SelectionState>(state: S, ctx: ShownContext): S {
  return { ...state, selection: setSelected(state.selection, ctx.shown, false, opts(ctx)) };
}

/**
 * Select every item matching `query`, kept as the query (an action resolves it when it runs).
 * `expectedCount` is the count the person saw ("All 340 matching"), checked when the action runs.
 */
export function selectAllMatching<S extends SelectionState>(state: S, query: Query, expectedCount?: number): S {
  return { ...state, selection: selectMatchingCore(query, expectedCount), selectionAnchor: null };
}

/** The item `from` is now named `to` (its id was assigned when it was stored): it stays selected, or not, as it was. */
export function renameSelected<S extends SelectionState>(state: S, from: ItemId, to: ItemId): S {
  return {
    ...state,
    selection: renameSelectedCore(state.selection, from, to),
    selectionAnchor: state.selectionAnchor === from ? to : state.selectionAnchor,
  };
}

/**
 * `id` is selected, or not, as in the selection `before`; the rest stays. For an item whose id
 * another one had for a while. `before` must be of the same kind (and query), else nothing changes:
 * the person chose anew since.
 */
export function restoreSelected<S extends SelectionState>(state: S, id: ItemId, before: Selection): S {
  const now = state.selection;
  if (now.kind === 'ids') {
    if (before.kind !== 'ids' || now.ids.includes(id) === before.ids.includes(id)) return state;
    return { ...state, selection: before.ids.includes(id) ? { kind: 'ids', ids: [...now.ids, id] } : forgetSelected(now, [id]) };
  }
  if (before.kind === 'ids' || !jsonEqual(now.query, before.query)) return state;
  const bare = forgetSelected(now, [id]) as typeof now;
  return {
    ...state,
    selection: {
      ...bare,
      ...(before.include?.includes(id) ? { include: [...(bare.include ?? []), id] } : {}),
      ...(before.exclude?.includes(id) ? { exclude: [...(bare.exclude ?? []), id] } : {}),
    },
  };
}

/** Nothing selected, and out of select mode. */
export function clearSelection<S extends SelectionState>(state: S): S {
  return { ...state, selection: EMPTY_SELECTION, selectionAnchor: null, selectMode: false };
}

/** Enter or leave touch select mode. Leaving it clears the selection (the platforms' convention). */
export function setSelectMode<S extends SelectionState>(state: S, on: boolean): S {
  return on ? { ...state, selectMode: true } : clearSelection(state);
}

/** Whether an id is selected, as a predicate built once (what a list asks for every row). */
export const selectedPredicate = (state: SelectionState, ctx: Pick<ShownContext, 'matches'>): ((id: ItemId) => boolean) =>
  selectionPredicate(state.selection, opts(ctx));

/** TanStack's `rowSelection` for the shown rows, keyed by item key (pass the table `getRowId`). */
export function toRowSelection(state: SelectionState, ctx: ShownContext): Record<string, boolean> {
  const on = selectedPredicate(state, ctx);
  const out: Record<string, boolean> = {};
  for (const id of ctx.shown) if (on(id)) out[id] = true;
  return out;
}

/** A TanStack state change: the new value, or a function of the old one (`Updater<T>`). */
export type RowSelectionUpdate = Record<string, boolean> | ((old: Record<string, boolean>) => Record<string, boolean>);

/**
 * Read a TanStack `rowSelection` change back (a record or TanStack's updater function): each
 * shown row takes the state the record gives it (absent = unselected); rows not shown keep
 * theirs, so a page or filter change loses nothing. A change of exactly one row (a checkbox
 * click) makes it the anchor of the next shift-click.
 */
export function fromRowSelection<S extends SelectionState>(state: S, update: RowSelectionUpdate, ctx: ShownContext): S {
  const before = toRowSelection(state, ctx);
  const rowSelection = typeof update === 'function' ? update(before) : update;
  const changed = ctx.shown.filter((id) => !!rowSelection[id] !== !!before[id]);
  if (changed.length === 0) return state;
  const on = changed.filter((id) => rowSelection[id]);
  const off = changed.filter((id) => !rowSelection[id]);
  const selection = setSelected(setSelected(state.selection, off, false, opts(ctx)), on, true, opts(ctx));
  return { ...state, selection, ...(changed.length === 1 ? { selectionAnchor: changed[0]! } : {}) };
}

/** How many shown items are selected. */
export function shownSelectedCount(state: SelectionState, ctx: ShownContext): number {
  const on = selectedPredicate(state, ctx);
  return ctx.shown.filter(on).length;
}

/**
 * How many items are selected in all. Explicit: the ids. A query: the live count of matches
 * (`total`: pass it only when it counts this selection's query), else the count the person saw
 * (`expectedCount`), else the shown matches; plus the included, minus the excluded
 * (the core keeps `include` to non-matching ids and `exclude` to matching ones).
 */
export function selectedCount(state: SelectionState, ctx: ShownContext & { total?: number }): number {
  const s = state.selection;
  if (s.kind === 'ids') return s.ids.length;
  // The live count first (`ctx.total`): `expectedCount` is the count the person saw when they
  // selected, which an action checks against when it runs, not what the bar shows now.
  const matched = ctx.total ?? s.expectedCount ?? (ctx.matches ? ctx.shown.filter(ctx.matches).length : 0);
  const { matches, knows } = ctx;
  if (ctx.total === undefined || !matches || !knows) return Math.max(0, matched + (s.include?.length ?? 0) - (s.exclude?.length ?? 0));
  // A live count is of what matches now: the exceptions count only while they are exceptions.
  const included = (s.include ?? []).filter((id) => !(knows(id) && matches(id))).length;
  const excluded = (s.exclude ?? []).filter((id) => !knows(id) || matches(id)).length;
  return Math.max(0, matched + included - excluded);
}

/**
 * How many selected items are not in `shown`. Pass as `shown` what the sentence means: every item
 * the current filter lets through for "3 selected items are hidden by the filter", or the page's
 * rows for "3 selected items are on other pages or filtered out".
 */
export function hiddenSelectedCount(state: SelectionState, ctx: ShownContext & { total?: number }): number {
  return Math.max(0, selectedCount(state, ctx) - shownSelectedCount(state, ctx));
}

/** The header checkbox: `'some'` draws as indeterminate. Nothing shown reads as `'none'`. */
export function selectionCheckState(state: SelectionState, ctx: ShownContext): SelectionCheckState {
  const n = shownSelectedCount(state, ctx);
  if (n === 0) return 'none';
  return n === ctx.shown.length ? 'all' : 'some';
}

/** Whether anything is selected (a query selection counts, whatever it matches now). */
export const hasSelection = (state: SelectionState): boolean => !isSelectionEmpty(state.selection);

/** Whether the selection is "all matching" (a query), for the "All 340 matching selected, Clear" bar. */
export const isAllMatching = (state: SelectionState): boolean => state.selection.kind === 'query';
