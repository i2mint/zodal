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
} from '@zodal/core';
import { forgetSelected, jsonEqual, queryMatcher, selectionPredicate } from '@zodal/core';
import { availableViews, initialView } from '../generators/view-config.js';
import { FEEDBACK_MS } from '../feedback.js';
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
   * The query the loaded `items` are the result of, when a provider ran it (`setItems`' fourth
   * argument; the zustand slice's `fetchData` sets it). While "all matching" selects this same
   * query, the rows the provider returned for it count as matching, whatever the browser's
   * evaluator would say (a row changed or added locally since is evaluated), and `totalCount` is
   * its count.
   */
  itemsQuery?: Query;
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
   * The loaded items. `source`: the query a provider ran to get them, and the rows it returned
   * (default: `items`; pass the provider's own rows when `items` also holds local ones, such as
   * unconfirmed mutations). See `itemsQuery`.
   */
  setItems(state: CollectionState<T>, items: T[], total?: number, source?: { query: Query; rows?: readonly T[] }): CollectionState<T>;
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
   * Select every item matching `query`. With no query: the store's `toQuery` of the current
   * search and filters, and `expectedCount` defaults to `totalCount` (the count the person saw).
   * A query passed in has no count unless one is given.
   */
  selectAllMatching(state: CollectionState<T>, query?: Query, expectedCount?: number): CollectionState<T>;
  /** Enter or leave touch select mode; leaving clears the selection. */
  setSelectMode(state: CollectionState<T>, on: boolean): CollectionState<T>;
  /**
   * Re-derive `rowSelection` and drop selected ids that are gone: for code that changes `items`
   * without `setItems` (the mutation overlays do this through the zustand slice).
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
  const keyAt = (item: T, index: number): ItemId => {
    const key = userKey ? userKey(item) : (collection.key?.keyOf(item) ?? (item as { id?: unknown })?.id);
    if (key !== undefined && key !== null && key !== '') return String(key);
    if (!warnedKeyless) {
      warnedKeyless = true;
      console.warn('[zodal] an item has no key, so its selection follows its row position; set idField or the key option');
    }
    return `#${index}`;
  };
  const keysOf = (items: readonly T[]): ItemId[] => items.map(keyAt);
  /** The query a provider returned each row for (rows by identity: a changed row is a new object). */
  const returnedFor = new WeakMap<object, Query>();
  /** Whether the loaded items are the provider's answer to this query. */
  const answers = (state: CollectionState<T>, query: Query) => state.itemsQuery !== undefined && jsonEqual(query, state.itemsQuery);
  /** The last query matcher built, reused while the items and the query are the same objects. */
  let memo: { items: readonly T[]; query: Query; matches: (id: ItemId) => boolean } | undefined;
  const matcher = (query: Query, items: readonly T[]) => {
    if (memo?.items !== items || memo.query !== query) {
      const keys = new Map(items.map((item, i) => [item, keyAt(item, i)]));
      memo = { items, query, matches: queryMatcher(query, items, { idOf: (item) => keys.get(item) ?? keyAt(item, -1), ...(options.evaluate ? { evaluate: options.evaluate } : {}) }) };
    }
    return memo.matches;
  };
  /** What the person sees, for the selection functions. */
  const shownOf = (state: CollectionState<T>, shown?: readonly ItemId[]): ShownContext & { total?: number } => {
    const s = state.selection;
    const keys = shown ?? keysOf(state.items);
    if (s.kind !== 'query') return { shown: keys };
    const evaluated = matcher(s.query, state.items);
    if (!answers(state, s.query)) return { shown: keys, matches: evaluated };
    // The provider ran this very query: the rows it returned for it are matches, as it said; a row
    // made or changed here since is a new object, and the evaluator decides.
    const vouched = new Set<ItemId>();
    state.items.forEach((item, i) => {
      if (item && typeof item === 'object' && jsonEqual(returnedFor.get(item as object), s.query)) vouched.add(keyAt(item, i));
    });
    return { shown: keys, matches: (id) => vouched.has(id) || evaluated(id), total: state.totalCount };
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
      if (source) for (const row of source.rows ?? items) if (row && typeof row === 'object') returnedFor.set(row as object, source.query);
      return derive({ ...state, items, totalCount: total ?? items.length, itemsQuery: source?.query });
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
      // `totalCount` is this query's count only when the loaded items are its answer.
      return derive(sel.selectAllMatching(state, q, expectedCount ?? (answers(state, q) ? state.totalCount : undefined)));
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
   * search text; column filters have no portable meaning, so with any set the default throws
   * (pass a `toQuery` that knows them, or the query to `selectAllMatching`).
   */
  toQuery?: (state: CollectionState<T>) => Query;
  /**
   * How a query selection's query runs over the loaded items, to tell which rows it covers, when
   * they are not the result of that query (see `itemsQuery`). Default: the core evaluator; pass
   * one for a ranked or custom query language.
   */
  evaluate?: (items: readonly T[], query: Query) => readonly T[];
}

function defaultToQuery(state: CollectionState<unknown>): Query {
  if (state.columnFilters.length) {
    throw new Error(
      'selectAllMatching: column filters are set, and their meaning as a query is unknown; pass the query, ' +
        'or give createCollectionStore a toQuery option',
    );
  }
  return state.globalFilter ? { search: state.globalFilter } : {};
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
