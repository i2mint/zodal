/**
 * Collection Store: Framework-agnostic state factory.
 *
 * Creates a state object + action functions for managing collection UI state.
 * This is headless — it doesn't depend on React, Zustand, or any framework.
 */

import type {
  CollectionDefinition,
  PaginationConfig,
  SortingState,
  ColumnFilter,
  PaginationState,
  ViewMode,
  ItemId,
  Query,
  Selection,
  FilterCondition,
  FilterExpression,
} from '@zodal/core';
import { FILTER_OPERATORS, forgetSelected, jsonEqual, queryMatcher, selectionPredicate } from '@zodal/core';
import { availableViews, initialView } from '../generators/view-config.js';
import { FEEDBACK_MS } from '../logic/feedback.js';
import * as sel from './selection.js';
import type { RowSelectionUpdate, SelectionCheckState, SelectionState, ShownContext } from './selection.js';

// ============================================================================
// State Types
// ============================================================================

/**
 * Where a collection's data is in its load cycle (zodal#111). `loading` stays the boolean hosts
 * read; this tells a first load (nothing to show yet: draw skeleton rows) from a refresh (keep
 * the rows, dimmed), and an empty result from an error.
 */
export type LoadStatus = 'idle' | 'first-load' | 'refreshing' | 'ready' | 'empty' | 'error';

/** What a view should draw for the load state: skeleton rows, the old rows marked stale, or nothing. */
export type LoadFeedback = 'skeleton' | 'stale' | 'none';

/**
 * The load feedback a view owes. `elapsedMs` (time since the load started) defers any indicator
 * until {@link FEEDBACK_MS}.indicator, so a fast load shows nothing; omit it to decide now.
 */
export function getLoadFeedback(
  state: Pick<CollectionState<unknown>, 'loading' | 'loadStatus' | 'items'>,
  { elapsedMs }: { elapsedMs?: number } = {},
): LoadFeedback {
  const status = state.loadStatus ?? (state.loading ? (state.items.length ? 'refreshing' : 'first-load') : 'ready');
  if (status !== 'first-load' && status !== 'refreshing') return 'none';
  if (elapsedMs !== undefined && elapsedMs < FEEDBACK_MS.indicator) return 'none';
  return status === 'first-load' ? 'skeleton' : 'stale';
}

function settledStatus(state: Pick<CollectionState<unknown>, 'error' | 'items'>): LoadStatus {
  if (state.error) return 'error';
  return state.items.length ? 'ready' : 'empty';
}

/** What a provider answered for the loaded items (see `CollectionState.itemsAnswer`). */
export interface ItemsAnswer<T = unknown> {
  /** The query it ran. */
  query: Query;
  /** The rows it returned, by key, as it returned them (keyless rows left out). */
  rows: Record<ItemId, T>;
  /** Its count of matches. */
  total: number;
}

/** What `setItems` is told a provider answered. */
export interface ItemsSource<T> {
  query: Query;
  /** The rows it returned (default: the items). */
  rows?: readonly T[];
  /** Its count of matches (default: the total given to `setItems`). */
  total?: number;
}

/**
 * The full state shape for a collection UI.
 * Compatible with TanStack Table's state model.
 */
export interface CollectionState<T> extends SelectionState {
  // Data
  items: T[];
  totalCount: number;
  loading: boolean;
  /**
   * The load cycle (see {@link LoadStatus}), kept in step by `setLoading`, `setItems` and
   * `setError`. Optional so a host building its own state object still type-checks.
   */
  loadStatus?: LoadStatus;
  error: string | null;

  // TanStack Table-compatible state
  sorting: SortingState[];
  columnFilters: ColumnFilter[];
  globalFilter: string;
  pagination: PaginationState;
  /**
   * TanStack's `rowSelection`, derived from `selection` over `items` and keyed by item key (not
   * row index): give the table `getRowId` with the same key. Kept in step by every action;
   * write it back with `setRowSelection`, never by hand.
   */
  rowSelection: Record<string, boolean>;
  /**
   * What a provider answered for the loaded `items` (`setItems`' fourth argument; the zustand
   * slice's `fetchData` sets it): the query it ran, the rows it returned (by key, as returned), and
   * its count. While "all matching" selects this same query, a row it returned counts as matching
   * while it is loaded, whatever the browser's evaluator would say (a ranked or fuzzy search, a
   * field the list does not carry, a looser comparison); a row edited here since is judged again
   * by the query's filter only where that filter passed the row as returned; a row made here is
   * judged by the evaluator. The count is its count, less its rows not shown or edited out, plus the rows made
   * here that match. Keyless rows are never vouched for. Plain data, so a second store over the
   * same state, or a state saved and restored, reads it too. `rows` must be every loaded row it
   * returned for this query (an infinite list passes all its pages, not only the newest).
   */
  itemsAnswer?: ItemsAnswer<T>;
  columnVisibility: Record<string, boolean>;
  columnOrder: string[];
  grouping: string[];

  /**
   * The view the collection is drawn through (`'table'`, `'list'`, `'grid'`...): one field, so
   * selection, sort and filters are shared by every view (zodal-graphs' view-switch model).
   * Persisted as `ViewState.viewMode`.
   */
  activeView: ViewMode;

  /**
   * Mutations not yet confirmed, by mutation id (zodal#110): scheduled (in an Undo window), pending
   * (sent) or failed (rolled back). Optional, so a host building its own state still type-checks.
   */
  pending?: Record<string, import('./mutations.js').PendingMutation>;

  /** Per-item, per-field content loading status. For bifurcated providers. */
  contentLoading: Record<string, Record<string, boolean>>;
}

/**
 * Actions that modify collection state.
 * Each action takes the current state and returns a new state (pure functions).
 */
export interface CollectionActions<T> {
  /**
   * The loaded items. `source`: what a provider answered — the query it ran, the rows it returned
   * (default: `items`; pass the provider's own rows when `items` also holds local ones, such as
   * unconfirmed mutations) and its count (default: `total`). See `itemsAnswer`. A host that pages
   * should pass it, or "all matching" is counted from the loaded page only.
   */
  setItems(state: CollectionState<T>, items: T[], total?: number, source?: ItemsSource<T>): CollectionState<T>;
  /**
   * Change the loaded items locally (an edit, a create, a removal not yet fetched again), keeping
   * `itemsAnswer`, and re-derive the selection. The zustand slice routes the mutation overlays
   * through it.
   */
  replaceItems(state: CollectionState<T>, items: T[], total?: number): CollectionState<T>;
  setSorting(state: CollectionState<T>, sorting: SortingState[]): CollectionState<T>;
  setColumnFilters(state: CollectionState<T>, filters: ColumnFilter[]): CollectionState<T>;
  setGlobalFilter(state: CollectionState<T>, filter: string): CollectionState<T>;
  setPagination(state: CollectionState<T>, pagination: PaginationState): CollectionState<T>;
  /**
   * A TanStack `rowSelection` change (the record, or TanStack's updater function, so
   * `onRowSelectionChange` can be wired directly): each loaded row takes the state it gives.
   */
  setRowSelection(state: CollectionState<T>, selection: RowSelectionUpdate): CollectionState<T>;
  /** Replace the selection (from the URL, a saved state, another view). */
  setSelection(state: CollectionState<T>, selection: Selection): CollectionState<T>;
  /** Select or unselect one item by key; it becomes the anchor of a shift-click range. */
  toggleSelected(state: CollectionState<T>, id: ItemId): CollectionState<T>;
  /** Shift-click: from the anchor to `id`, over `shown` (default: the loaded items' keys). */
  selectRange(state: CollectionState<T>, id: ItemId, shown?: readonly ItemId[]): CollectionState<T>;
  /** Select every shown item (default: the loaded items), keeping the rest. */
  selectAllShown(state: CollectionState<T>, shown?: readonly ItemId[]): CollectionState<T>;
  /** Unselect every shown item (the header box, unticked), keeping what is selected elsewhere. */
  unselectAllShown(state: CollectionState<T>, shown?: readonly ItemId[]): CollectionState<T>;
  /**
   * Select every item matching `query` (default: the store's `toQuery` of the current search and
   * filters). `expectedCount`, the count an action checks against when it runs, defaults to the
   * provider's count when the loaded items are its answer to that query (`itemsAnswer`), and is
   * otherwise left unset; the count shown (`getSelectedCount`) is always the live one.
   */
  selectAllMatching(state: CollectionState<T>, query?: Query, expectedCount?: number): CollectionState<T>;
  /** Enter or leave touch select mode; leaving clears the selection. */
  setSelectMode(state: CollectionState<T>, on: boolean): CollectionState<T>;
  /**
   * Re-derive `rowSelection` and drop `removedIds` from the selection. To change `items`, use
   * `replaceItems` (or `setItems`), which keep `itemsAnswer` true.
   */
  syncSelection(state: CollectionState<T>, removedIds?: readonly ItemId[]): CollectionState<T>;
  setColumnVisibility(state: CollectionState<T>, visibility: Record<string, boolean>): CollectionState<T>;
  setColumnOrder(state: CollectionState<T>, order: string[]): CollectionState<T>;
  setGrouping(state: CollectionState<T>, grouping: string[]): CollectionState<T>;
  /** Switch the view; a view the collection does not offer leaves the state unchanged. */
  setActiveView(state: CollectionState<T>, view: ViewMode): CollectionState<T>;
  setLoading(state: CollectionState<T>, loading: boolean): CollectionState<T>;
  setError(state: CollectionState<T>, error: string | null): CollectionState<T>;
  clearSelection(state: CollectionState<T>): CollectionState<T>;
  /** @deprecated Use `selectAllShown`: the same with no `shown`. */
  selectAll(state: CollectionState<T>): CollectionState<T>;
  reset(state: CollectionState<T>): CollectionState<T>;
  setContentLoading(state: CollectionState<T>, itemId: string, field: string, loading: boolean): CollectionState<T>;
}

/**
 * A collection store: initial state + pure action functions + derived selectors.
 */
export interface CollectionStore<T> {
  /** The initial state, derived from the collection definition. */
  initialState: CollectionState<T>;
  /** Pure functions that produce new state from old state + args. */
  actions: CollectionActions<T>;
  /** An item's key, as the selection names it (`index`: its row, for an item with no key). */
  keyOf(item: T, index: number): ItemId;
  /** Derived data selectors (computed from state). */
  selectors: {
    /** The loaded items that are selected, in their order. */
    getSelectedItems(state: CollectionState<T>): T[];
    /** How many are selected in all (a query: the count seen, plus and minus its exceptions). */
    getSelectedCount(state: CollectionState<T>): number;
    getPageCount(state: CollectionState<T>): number;
    /** @deprecated Use `getSelectionCheckState(state) === 'all'`. */
    isAllSelected(state: CollectionState<T>): boolean;
    hasSelection(state: CollectionState<T>): boolean;
    /** The header checkbox over `shown` (default: the loaded items): `'some'` is indeterminate. */
    getSelectionCheckState(state: CollectionState<T>, shown?: readonly ItemId[]): SelectionCheckState;
    /**
     * How many selected items are not in `shown` (default: the loaded items). Pass every item the
     * filter lets through for "hidden by the filter"; the default also counts other pages.
     */
    getHiddenSelectedCount(state: CollectionState<T>, shown?: readonly ItemId[]): number;
    /** Whether the selection is "all matching" (a query plus exceptions). */
    isAllMatching(state: CollectionState<T>): boolean;
    getVisibleItems(state: CollectionState<T>): T[];
  };
}

// ============================================================================
// createCollectionStore
// ============================================================================

/**
 * Create a collection store from a CollectionDefinition.
 *
 * Returns initial state, pure action functions, and derived selectors.
 * Framework-agnostic: use with Zustand, Redux, useReducer, or plain objects.
 */
export function createCollectionStore<T>(
  collection: CollectionDefinition<any>,
  options: CollectionStoreOptions<T> = {},
): CollectionStore<T> {
  const toQuery = options.toQuery ?? defaultToQuery;
  const userKey = options.key;
  let warnedKeyless = false;
  /** An item's key; an item with none gets its row position, and one warning. */
  /** An item's own key, or `undefined` when it has none. */
  const ownKey = (item: T): ItemId | undefined => {
    const key = userKey ? userKey(item) : (collection.key?.keyOf(item) ?? (item as { id?: unknown })?.id);
    return key !== undefined && key !== null && key !== '' ? String(key) : undefined;
  };
  const keyAt = (item: T, index: number): ItemId => {
    const key = ownKey(item);
    if (key !== undefined) return key;
    if (!warnedKeyless) {
      warnedKeyless = true;
      console.warn('[zodal] an item has no key, so its selection follows its row position; set idField or the key option');
    }
    return `#${index}`;
  };
  const keysOf = (items: readonly T[]): ItemId[] => items.map(keyAt);
  /** The provider's answer, when the loaded items are its answer to this query. */
  const answerFor = (state: CollectionState<T>, query: Query): ItemsAnswer<T> | undefined =>
    state.itemsAnswer && jsonEqual(query, state.itemsAnswer.query) ? state.itemsAnswer : undefined;
  /**
   * The browser's judgement of a query over the loaded items, built on first use and reused while
   * the items and the query are the same objects. A filter operator the core evaluator does not
   * know matches nothing here (never everything), unless an `evaluate` option knows it.
   */
  let memo: { items: readonly T[]; byQuery: Map<string, (id: ItemId) => boolean> } | undefined;
  const matcher = (query: Query, items: readonly T[]) => {
    const name = JSON.stringify(query);
    return (id: ItemId): boolean => {
      if (memo?.items !== items) memo = { items, byQuery: new Map() };
      let matches = memo.byQuery.get(name);
      if (!matches) {
        const keys = new Map(items.map((item, i) => [item, keyAt(item, i)]));
        matches = !options.evaluate && usesUnknownOperator(query.filter)
          ? () => false
          : queryMatcher(query, items, { idOf: (item) => keys.get(item) ?? keyAt(item, -1), ...(options.evaluate ? { evaluate: options.evaluate } : {}) });
        memo.byQuery.set(name, matches);
      }
      return matches(id);
    };
  };
  /** The filter's judgement of the rows a provider returned, as returned; one per answer. */
  const returnedMemo = new WeakMap<ItemsAnswer<T>, Map<string, (id: ItemId) => boolean>>();
  const returnedMatcher = (answer: ItemsAnswer<T>, filter: NonNullable<Query['filter']>) => {
    let byFilter = returnedMemo.get(answer);
    if (!byFilter) returnedMemo.set(answer, (byFilter = new Map()));
    const name = JSON.stringify(filter);
    let held = byFilter.get(name);
    if (!held) {
      const rows = Object.entries(answer.rows);
      const keyOfRow = new Map(rows.map(([key, row]) => [row, key]));
      held = queryMatcher({ filter }, rows.map(([, row]) => row), { idOf: (row) => keyOfRow.get(row) ?? '' });
      byFilter.set(name, held);
    }
    return held;
  };
  /** What the person sees, for the selection functions. */
  const shownOf = (state: CollectionState<T>, shown?: readonly ItemId[]): ShownContext & { total?: number } => {
    const s = state.selection;
    const keys = shown ?? keysOf(state.items);
    if (s.kind !== 'query') return { shown: keys };
    const evaluated = matcher(s.query, state.items);
    const answer = answerFor(state, s.query);
    if (!answer) return { shown: keys, matches: evaluated };
    // The provider ran this very query: a row it returned is a match, as it said, while it is
    // loaded. A row edited here since is judged again by the query's filter only where the browser
    // could reproduce the provider's verdict on the row as returned (every operator known, no
    // custom evaluator, and the filter passed that row): otherwise the browser reads the filter
    // differently (a field the list does not carry, a looser comparison) and cannot judge the edit.
    // A row made here is judged by the evaluator.
    const loaded = keysOf(state.items);
    const byKey = new Map<ItemId, T>();
    state.items.forEach((item, i) => byKey.set(keyAt(item, i), item));
    const answered = answer.rows;
    const answeredIds = Object.keys(answered);
    const isAnswered = (id: ItemId) => Object.prototype.hasOwnProperty.call(answered, id);
    const filter = s.query.filter;
    const judges = filter !== undefined && !options.evaluate && !usesUnknownOperator(filter);
    const holdsNow = judges ? matcher({ filter }, state.items) : () => true;
    const heldAsReturned = judges ? returnedMatcher(answer, filter) : () => false;
    const vouched = new Set(answeredIds.filter((id) => {
      if (!byKey.has(id)) return false;
      return byKey.get(id) === answered[id] || !heldAsReturned(id) || holdsNow(id);
    }));
    const matches = (id: ItemId) => vouched.has(id) || (!isAnswered(id) && evaluated(id));
    // Its count, less its rows not loaded now or edited out of the filter, plus the keyed rows made
    // here that match (a keyless row may be one of its own: never added). The exceptions are left
    // to `selectedCount`, which counts them against `matches` wherever `knows` says it is current:
    // a loaded or answered id, or any id once the answer holds every match.
    const lost = answeredIds.length - vouched.size;
    const keyed = new Set(state.items.flatMap((item) => ownKey(item) ?? []));
    const added = loaded.filter((id) => keyed.has(id) && !isAnswered(id) && evaluated(id)).length;
    const complete = answeredIds.length >= answer.total;
    const knows = (id: ItemId) => complete || byKey.has(id) || isAnswered(id);
    return { shown: keys, matches, knows, total: Math.max(0, answer.total - lost) + added };
  };
  /** The state with `rowSelection` re-derived from `selection` over the loaded items. */
  const derive = (state: CollectionState<T>): CollectionState<T> => ({ ...state, rowSelection: sel.toRowSelection(state, shownOf(state)) });

  // Build initial state from collection affordances
  const paginationConfig = collection.affordances.pagination;
  const defaultPageSize =
    paginationConfig && typeof paginationConfig === 'object'
      ? (paginationConfig as PaginationConfig).defaultPageSize ?? 25
      : 25;

  const defaultSort = (collection.affordances as any).defaultSort;

  const initialState: CollectionState<T> = {
    items: [],
    totalCount: 0,
    loading: false,
    loadStatus: 'idle',
    error: null,

    sorting: defaultSort
      ? [{ id: defaultSort.field, desc: defaultSort.direction === 'desc' }]
      : [],
    columnFilters: [],
    globalFilter: '',
    pagination: {
      pageIndex: 0,
      pageSize: defaultPageSize,
    },
    ...sel.initialSelectionState(),
    rowSelection: {},
    columnVisibility: buildInitialVisibility(collection),
    columnOrder: buildInitialOrder(collection),
    grouping: [],
    activeView: initialView(collection),
    contentLoading: {},
  };
  const offeredViews = availableViews(collection);

  // Pure action functions (state, args) → newState
  const actions: CollectionActions<T> = {
    setItems(state, items, total, source) {
      const totalCount = total ?? items.length;
      let itemsAnswer: ItemsAnswer<T> | undefined;
      if (source) {
        // The rows it returned, by key (a keyless row is never vouched for: its position key moves).
        const rows: Record<ItemId, T> = Object.create(null); // an id such as '__proto__' is a key like any
        for (const row of source.rows ?? items) {
          const key = ownKey(row);
          if (key !== undefined) rows[key] = row;
        }
        itemsAnswer = { query: source.query, rows, total: source.total ?? totalCount };
      }
      return derive({ ...state, items, totalCount, itemsAnswer });
    },
    replaceItems(state, items, total) {
      return derive({ ...state, items, totalCount: total ?? state.totalCount });
    },
    setSorting(state, sorting) {
      return { ...state, sorting };
    },
    setColumnFilters(state, filters) {
      return { ...state, columnFilters: filters, pagination: { ...state.pagination, pageIndex: 0 } };
    },
    setGlobalFilter(state, filter) {
      return { ...state, globalFilter: filter, pagination: { ...state.pagination, pageIndex: 0 } };
    },
    setPagination(state, pagination) {
      return { ...state, pagination };
    },
    setRowSelection(state, selection) {
      return derive(sel.fromRowSelection(state, selection, shownOf(state)));
    },
    setSelection(state, selection) {
      return derive(sel.setSelection(state, selection));
    },
    toggleSelected(state, id) {
      return derive(sel.toggleSelected(state, id, shownOf(state)));
    },
    selectRange(state, id, shown) {
      return derive(sel.selectRange(state, id, shownOf(state, shown)));
    },
    selectAllShown(state, shown) {
      return derive(sel.selectAllShown(state, shownOf(state, shown)));
    },
    unselectAllShown(state, shown) {
      return derive(sel.unselectAllShown(state, shownOf(state, shown)));
    },
    selectAllMatching(state, query, expectedCount) {
      const q = query ?? toQuery(state);
      // The provider's count, when the loaded items are its answer to this query; otherwise none.
      const count = answerFor(state, q) ? shownOf({ ...state, selection: { kind: 'query', query: q } }).total : undefined;
      return derive(sel.selectAllMatching(state, q, expectedCount ?? count));
    },
    setSelectMode(state, on) {
      return derive(sel.setSelectMode(state, on));
    },
    syncSelection(state, removedIds = []) {
      const selection = removedIds.length ? forgetSelected(state.selection, removedIds) : state.selection;
      return derive({ ...state, selection });
    },
    setColumnVisibility(state, visibility) {
      return { ...state, columnVisibility: visibility };
    },
    setColumnOrder(state, order) {
      return { ...state, columnOrder: order };
    },
    setGrouping(state, grouping) {
      return { ...state, grouping };
    },
    setActiveView(state, view) {
      return offeredViews.includes(view) ? { ...state, activeView: view } : state;
    },
    setLoading(state, loading) {
      if (loading) {
        // Something already shown (or a previous load settled with items) is a refresh.
        return { ...state, loading, loadStatus: state.items.length ? 'refreshing' : 'first-load' };
      }
      return { ...state, loading, loadStatus: settledStatus(state) };
    },
    setError(state, error) {
      const next = { ...state, error };
      return state.loading ? next : { ...next, loadStatus: settledStatus(next) };
    },
    clearSelection(state) {
      return { ...sel.clearSelection(state), rowSelection: {} };
    },
    selectAll(state) {
      return derive(sel.selectAllShown(state, shownOf(state)));
    },
    reset(state) {
      return {
        ...state,
        sorting: initialState.sorting,
        columnFilters: [],
        globalFilter: '',
        pagination: { pageIndex: 0, pageSize: state.pagination.pageSize },
        ...sel.initialSelectionState(),
        rowSelection: {},
        grouping: [],
        contentLoading: {},
      };
    },
    setContentLoading(state, itemId, field, loading) {
      const itemLoading = { ...state.contentLoading[itemId], [field]: loading };
      return {
        ...state,
        contentLoading: { ...state.contentLoading, [itemId]: itemLoading },
      };
    },
  };

  // Derived selectors
  const selectors = {
    getSelectedItems(state: CollectionState<T>): T[] {
      const { matches } = shownOf(state);
      const on = selectionPredicate(state.selection, matches ? { matches } : {});
      return state.items.filter((item, i) => on(keyAt(item, i)));
    },
    getSelectedCount(state: CollectionState<T>): number {
      return sel.selectedCount(state, shownOf(state));
    },
    getPageCount(state: CollectionState<T>): number {
      if (state.pagination.pageSize === 0) return 0;
      return Math.ceil(state.totalCount / state.pagination.pageSize);
    },
    isAllSelected(state: CollectionState<T>): boolean {
      return sel.selectionCheckState(state, shownOf(state)) === 'all';
    },
    hasSelection(state: CollectionState<T>): boolean {
      return sel.hasSelection(state);
    },
    getSelectionCheckState(state: CollectionState<T>, shown?: readonly ItemId[]) {
      return sel.selectionCheckState(state, shownOf(state, shown));
    },
    getHiddenSelectedCount(state: CollectionState<T>, shown?: readonly ItemId[]) {
      return sel.hiddenSelectedCount(state, shownOf(state, shown));
    },
    isAllMatching(state: CollectionState<T>) {
      return sel.isAllMatching(state);
    },
    getVisibleItems(state: CollectionState<T>): T[] {
      // For client-side pagination, slice the items array
      const { pageIndex, pageSize } = state.pagination;
      return state.items.slice(pageIndex * pageSize, (pageIndex + 1) * pageSize);
    },
  };

  return { initialState, actions, selectors, keyOf: keyAt };
}

// ============================================================================
// Helpers
// ============================================================================

/** Options of {@link createCollectionStore}. */
export interface CollectionStoreOptions<T> {
  /**
   * An item's key: what the selection holds and `rowSelection` is keyed by. Default: the
   * collection's resolved key (`collection.key.keyOf`, from `idField`). An item with no key is
   * selected by row position (with a warning).
   */
  key?: (item: T) => string | undefined;
  /**
   * The query the current search and filters stand for, for "select all matching". Default: the
   * search text, else the search the loaded items were fetched with, and the filter they were
   * fetched with (`itemsAnswer`): a view's rule, say; column filters have no portable meaning, so with any set the default throws
   * (pass a `toQuery` that knows them, or the query to `selectAllMatching`).
   */
  toQuery?: (state: CollectionState<T>) => Query;
  /**
   * How a query selection's query runs over the loaded items, to tell which rows it covers, when
   * they are not the provider's answer to that query (see `itemsAnswer`). Default: the core evaluator; pass
   * one for a ranked or custom query language.
   */
  evaluate?: (items: readonly T[], query: Query) => readonly T[];
}

/** Whether the core evaluator refuses a filter: an operator it does not know, or no field. No filter at all is fine. */
function usesUnknownOperator(filter: FilterExpression | undefined): boolean {
  return filter !== undefined && isUnreadable(filter);
}

/** The same for a part of a filter, where `undefined` is no filter condition either. */
function isUnreadable(filter: FilterExpression | undefined): boolean {
  if (!filter || typeof filter !== 'object') return true; // malformed: match nothing
  if ('and' in filter) return !Array.isArray(filter.and) || filter.and.some(isUnreadable);
  if ('or' in filter) return !Array.isArray(filter.or) || filter.or.some(isUnreadable);
  if ('not' in filter) return isUnreadable(filter.not);
  const { field, operator } = filter as FilterCondition;
  return typeof field !== 'string' || !(FILTER_OPERATORS as readonly string[]).includes(operator);
}

function defaultToQuery(state: CollectionState<unknown>): Query {
  if (state.columnFilters.length) {
    throw new Error(
      'selectAllMatching: column filters are set, and their meaning as a query is unknown; pass the query, ' +
        'or give createCollectionStore a toQuery option',
    );
  }
  // What the loaded items were fetched with (a view's rule, say) is part of what "all matching" means to who sees them.
  const { filter, search: fetched } = state.itemsAnswer?.query ?? {};
  const search = state.globalFilter || fetched;
  return { ...(filter ? { filter } : {}), ...(search ? { search } : {}) };
}

function buildInitialVisibility(collection: CollectionDefinition<any>): Record<string, boolean> {
  const visibility: Record<string, boolean> = {};
  for (const [key, fa] of Object.entries(collection.fieldAffordances)) {
    if (fa.visible === false || (fa as any).hidden) {
      visibility[key] = false;
    }
  }
  return visibility;
}

function buildInitialOrder(collection: CollectionDefinition<any>): string[] {
  return Object.entries(collection.fieldAffordances)
    .sort(([, a], [, b]) => ((a as any).order ?? 999) - ((b as any).order ?? 999))
    .map(([key]) => key);
}
