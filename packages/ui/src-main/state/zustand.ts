/**
 * Zustand Adapter: Convenience wrapper for createCollectionStore.
 *
 * Produces a store initializer compatible with Zustand's create().
 * Does NOT import zustand — users bring their own.
 *
 * @example
 * ```typescript
 * import { create } from 'zustand';
 * import { createZustandStoreSlice } from '@zodal/ui';
 *
 * const useProductStore = create(
 *   createZustandStoreSlice(productCollection, productProvider)
 * );
 * ```
 */

import { evaluateQuery, type CollectionDefinition } from '@zodal/core';
import type { DataProvider, GetListParams } from '@zodal/store';
import { createCollectionStore, type CollectionState, type CollectionStore, type CollectionStoreOptions, type ItemsSource } from './store.js';
import { namesItem, renameSelected, type RowSelectionUpdate } from './selection.js';
import { createMutations, type ItemKeys, type MutationCallOptions, type MutationOptions } from './mutations.js';

/** The bound actions interface — actions don't take state as first arg. */
export interface BoundCollectionActions<T> {
  /** The loaded items; `source`: what a provider answered for them (see `CollectionState.itemsAnswer`). */
  setItems(items: T[], total?: number, source?: ItemsSource<T>): void;
  /** Change the loaded items locally (see the store's `replaceItems`). */
  replaceItems(items: T[], total?: number): void;
  /** Re-derive the selection after changing `items` some other way; `removedIds` leave it. */
  syncSelection(removedIds?: readonly string[]): void;
  setSorting(sorting: CollectionState<T>['sorting']): void;
  setColumnFilters(filters: CollectionState<T>['columnFilters']): void;
  setGlobalFilter(filter: string): void;
  setPagination(pagination: CollectionState<T>['pagination']): void;
  /** Wire TanStack's `onRowSelectionChange` here directly (a record or an updater). */
  setRowSelection(selection: RowSelectionUpdate): void;
  setSelection(selection: CollectionState<T>['selection']): void;
  toggleSelected(id: string): void;
  selectRange(id: string, shown?: readonly string[]): void;
  selectAllShown(shown?: readonly string[]): void;
  unselectAllShown(shown?: readonly string[]): void;
  selectAllMatching(query?: import('@zodal/core').Query, expectedCount?: number): void;
  setSelectMode(on: boolean): void;
  setColumnVisibility(visibility: Record<string, boolean>): void;
  setColumnOrder(order: string[]): void;
  setGrouping(grouping: string[]): void;
  /** Switch the view (ignored when the collection does not offer it). */
  setActiveView(view: CollectionState<T>['activeView']): void;
  setLoading(loading: boolean): void;
  setError(error: string | null): void;
  clearSelection(): void;
  selectAll(): void;
  reset(): void;
  setContentLoading(itemId: string, field: string, loading: boolean): void;
  /** Fetch data from the provider with current state. Only available when provider is supplied. */
  fetchData?(params?: Partial<GetListParams>): Promise<void>;
  /**
   * Create, update or delete through the provider in the slice's mutation mode (zodal#110):
   * pessimistic by default, or optimistic / undoable (see `createMutations`). Only with a provider.
   */
  createItem?(data: Partial<T>, options?: MutationCallOptions): Promise<T | undefined>;
  updateItem?(id: string, data: Partial<T>, options?: MutationCallOptions): Promise<T | undefined>;
  deleteItem?(id: string, options?: MutationCallOptions): Promise<void>;
  /** Send mutations still waiting out their Undo window (call on `pagehide`). */
  flushMutations?(): Promise<void>;
  /** Forget a failed mutation once it was shown. */
  dismissMutation?(mutationId: string): void;
}

export type ZustandCollectionState<T> = CollectionState<T> &
  BoundCollectionActions<T> & {
    /**
     * The pure store the slice is built on, with its `selectors` (`getSelectedItems`,
     * `getSelectedCount`, `getSelectionCheckState`...): call them with the slice's state. A function,
     * like the actions, so persisting the state (JSON) leaves it out.
     */
    getCollectionStore(): CollectionStore<T>;
  };

/**
 * Create a Zustand-compatible store initializer.
 *
 * Pass the result to Zustand's `create()`:
 * ```typescript
 * const useStore = create(createZustandStoreSlice(collection, provider));
 * ```
 *
 * The returned function follows Zustand's StateCreator pattern:
 * `(set, get) => initialState + boundActions`
 */
export function createZustandStoreSlice<T>(
  collection: CollectionDefinition<any>,
  provider?: DataProvider<T>,
  /**
   * How mutations show before the provider answers (zodal#110; default: pessimistic), and the
   * store's options (`key`, `toQuery`, `evaluate`: see `createCollectionStore`).
   */
  options: Omit<MutationOptions, 'idField'> & CollectionStoreOptions<T> = {},
): (set: (fn: (state: any) => any) => void, get: () => any) => ZustandCollectionState<T> {
  const { key, toQuery, evaluate, ...mutations } = options;
  const store = createCollectionStore<T>(collection, { key, toQuery, evaluate });

  return (set, get) => {
  // The mutation overlays change `items` directly: re-derive the selection when they do.
  const setSynced = (fn: (state: any) => any) =>
    set((s: CollectionState<T>) => {
      const patch = fn(s);
      // A local change to the items: the rows it changes stop counting as the provider's answer.
      return patch && 'items' in patch ? store.actions.replaceItems({ ...s, ...patch, items: s.items }, patch.items as T[], patch.totalCount) : patch;
    });
  // An item leaves the selection when its delete is done, by a retry too, or its create undone or
  // failed (a retry of that create does not tick it again). One
  // whose delete is undone or failed keeps its place there, also when its page is no longer loaded.
  // The selection names items by the store's key, which may differ from the provider's id.
  const itemKeys: ItemKeys<T> = {
    keyOf: (item, index) => {
      const key = store.keyOf(item, index);
      return key === '#-1' ? undefined : key; // named by its row, and it has none
    },
    forget: (key) => set((s: CollectionState<T>) => store.actions.syncSelection(s, [key])),
    rename: (from, to) => set((s: CollectionState<T>) => store.actions.syncSelection(renameSelected(s, from, to))),
    remember: () => {
      const { selection } = get() as CollectionState<T>;
      return (key) => namesItem(selection, key);
    },
  };
  // Mutations in the slice's mode (zodal#110); their overlays survive a refetch.
  const m = provider ? createMutations<any>(provider as DataProvider<any>, get, setSynced, { ...mutations, idField: collection.idField }, itemKeys) : undefined;
  /** The number of the newest `fetchData`: an older one that answers later is not shown. */
  let lastFetch = 0;
  let reading: ReturnType<NonNullable<typeof m>['startRead']> | undefined;
  return {
    ...store.initialState,
    getCollectionStore: () => store,

    setItems(items: T[], total?: number, source?: ItemsSource<T>) {
      m?.given(items, false, total ?? items.length);
      set((s: CollectionState<T>) => store.actions.setItems(s, items, total, source));
    },
    replaceItems(items: T[], total?: number) {
      m?.given(items, true, total);
      set((s: CollectionState<T>) => store.actions.replaceItems(s, items, total));
    },
    syncSelection(removedIds?: readonly string[]) {
      set((s: CollectionState<T>) => store.actions.syncSelection(s, removedIds));
    },
    setSorting(sorting: CollectionState<T>['sorting']) {
      set((s: CollectionState<T>) => store.actions.setSorting(s, sorting));
    },
    setColumnFilters(filters: CollectionState<T>['columnFilters']) {
      set((s: CollectionState<T>) => store.actions.setColumnFilters(s, filters));
    },
    setGlobalFilter(filter: string) {
      set((s: CollectionState<T>) => store.actions.setGlobalFilter(s, filter));
    },
    setPagination(pagination: CollectionState<T>['pagination']) {
      set((s: CollectionState<T>) => store.actions.setPagination(s, pagination));
    },
    setRowSelection(selection: RowSelectionUpdate) {
      set((s: CollectionState<T>) => store.actions.setRowSelection(s, selection));
    },
    setSelection(selection: CollectionState<T>['selection']) {
      set((s: CollectionState<T>) => store.actions.setSelection(s, selection));
    },
    toggleSelected(id: string) {
      set((s: CollectionState<T>) => store.actions.toggleSelected(s, id));
    },
    selectRange(id: string, shown?: readonly string[]) {
      set((s: CollectionState<T>) => store.actions.selectRange(s, id, shown));
    },
    selectAllShown(shown?: readonly string[]) {
      set((s: CollectionState<T>) => store.actions.selectAllShown(s, shown));
    },
    unselectAllShown(shown?: readonly string[]) {
      set((s: CollectionState<T>) => store.actions.unselectAllShown(s, shown));
    },
    selectAllMatching(query?: import('@zodal/core').Query, expectedCount?: number) {
      set((s: CollectionState<T>) => store.actions.selectAllMatching(s, query, expectedCount));
    },
    setSelectMode(on: boolean) {
      set((s: CollectionState<T>) => store.actions.setSelectMode(s, on));
    },
    setColumnVisibility(visibility: Record<string, boolean>) {
      set((s: CollectionState<T>) => store.actions.setColumnVisibility(s, visibility));
    },
    setColumnOrder(order: string[]) {
      set((s: CollectionState<T>) => store.actions.setColumnOrder(s, order));
    },
    setGrouping(grouping: string[]) {
      set((s: CollectionState<T>) => store.actions.setGrouping(s, grouping));
    },
    setActiveView(view: CollectionState<T>['activeView']) {
      set((s: CollectionState<T>) => store.actions.setActiveView(s, view));
    },
    setLoading(loading: boolean) {
      set((s: CollectionState<T>) => store.actions.setLoading(s, loading));
    },
    setError(error: string | null) {
      set((s: CollectionState<T>) => store.actions.setError(s, error));
    },
    clearSelection() {
      set((s: CollectionState<T>) => store.actions.clearSelection(s));
    },
    selectAll() {
      set((s: CollectionState<T>) => store.actions.selectAll(s));
    },
    reset() {
      m?.cancelAll(); // scheduled (undoable) mutations are dropped, not sent after a reset
      set((s: CollectionState<T>) => store.actions.reset(s));
    },
    setContentLoading(itemId: string, field: string, loading: boolean) {
      set((s: CollectionState<T>) => store.actions.setContentLoading(s, itemId, field, loading));
    },

    // Mutations in the slice's mode (only when provider is supplied)
    ...(m ? {
      createItem: (data: Partial<T>, options?: MutationCallOptions) => m.create(data as any, options),
      updateItem: (id: string, data: Partial<T>, options?: MutationCallOptions) => m.update(id, data as any, options),
      deleteItem: (id: string, options?: MutationCallOptions) => m.delete(id, options),
      flushMutations: () => m.flush(),
      dismissMutation: (mutationId: string) => m.dismiss(mutationId),
    } : {}),

    // Data fetching (only when provider is supplied)
    ...(provider ? {
      async fetchData(params?: Partial<GetListParams>) {
        const state = get() as CollectionState<T>;
        const thisFetch = ++lastFetch;
        reading?.end(); // the answer to the fetch before this one is not shown
        const thisReading = (reading = m?.startRead());
        set((s: CollectionState<T>) => store.actions.setLoading(s, true));
        try {
          const request: GetListParams = {
            sort: state.sorting,
            search: state.globalFilter || undefined,
            pagination: {
              page: state.pagination.pageIndex + 1,
              pageSize: state.pagination.pageSize,
            },
            ...params,
          };
          const { data, total } = await provider.getList(request);
          if (thisFetch !== lastFetch) return; // a newer one was asked for: its answer is the one to show
          // The query the provider ran, read from the request sent.
          const ran = { ...(request.filter ? { filter: request.filter } : {}), ...(request.search ? { search: request.search } : {}) };
          // A page that starts at the same row is the same one, only longer ("load more").
          const firstRow = request.pagination && (request.pagination.page - 1) * request.pagination.pageSize;
          // A new item is added to a list that is whole and that it matches; on a page, its place is unknown.
          const matches = (item: T): boolean | undefined => {
            try {
              return (evaluate ?? evaluateQuery)([item], ran).length > 0;
            } catch {
              return undefined; // an operator only the provider knows
            }
          };
          const belongs = (item: T): boolean => data.length >= total && matches(item) === true;
          // A provider may search in its own way (whole words, no accents): then an edit moves nothing.
          const isSearched = ran.search !== undefined && !evaluate;
          set((s: CollectionState<T>) => {
            // Unsettled mutations stay visible over the fresh list, and so do those stored since it was asked for.
            const shown = thisReading ? (thisReading.overlay(data as any[], { belongs, ...(!isSearched && { matches }), view: nameOf([ran, firstRow]) }) as T[]) : data;
            // Record what the provider answered, and which rows it sent (not the local overlays).
            let next = store.actions.setItems(s, shown, total + (shown.length - data.length), { query: ran, rows: data, total });
            next = store.actions.setLoading(next, false);
            next = store.actions.setError(next, null);
            return next;
          });
        } catch (err) {
          if (thisFetch !== lastFetch) return;
          set((s: CollectionState<T>) => {
            let next = store.actions.setLoading(s, false);
            next = store.actions.setError(next, err instanceof Error ? err.message : String(err));
            return next;
          });
        } finally {
          thisReading?.end();
        }
      },
    } : {}),
  };
  };
}

/** The same text for the same request, whatever the order of its fields; none when it holds what cannot be written down. */
function nameOf(request: unknown): string | undefined {
  const plain = (value: unknown): unknown => {
    if (typeof value === 'bigint' || (typeof value === 'number' && !Number.isFinite(value))) return { [typeof value]: String(value) };
    if (typeof value !== 'object' || value === null) return value;
    if (value instanceof Date) return { date: value.getTime() };
    if (value instanceof Set) return { set: [...value].map((v) => JSON.stringify(plain(v))).sort() };
    if (Array.isArray(value)) return value.map(plain);
    const proto = Object.getPrototypeOf(value);
    if (proto !== null && Object.getPrototypeOf(proto) !== null) throw new TypeError('not plain data');
    return Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)).map(([key, v]) => [key, plain(v)]));
  };
  try {
    return JSON.stringify(plain(request));
  } catch {
    return undefined;
  }
}
