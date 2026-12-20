/**
 * Resolving a selection against a {@link DataProvider} (i2mint/zodal#154).
 *
 * The types (`Selection`, `Membership`, `Ordering`, `Query`, `View`) and the in-memory resolvers
 * (`resolveSelection`, `resolveView`, ...) live in `@zodal/core` (`views.ts`). This module adds the
 * ones that need a provider: {@link resolveSelectionIds} and {@link resolveSelectionItems}, which
 * let the provider run the query (server side when it can), so "all matching" never has to be held
 * as ids in the browser.
 */

import { defaultIdOf } from '@zodal/core';
import type { FilterExpression, IdOf, ItemId } from '@zodal/core';
import type { DataProvider } from './data-provider.js';
import { isNotFound } from './not-found.js';

/**
 * A selection as these resolvers read it: zodal's `Selection`, or any read-only value of the same
 * shape, such as acture's `Selection` (whose query types its filter as `unknown`). The filter must
 * be a zodal {@link FilterExpression}: it is handed to the provider as it is.
 */
export type SelectionLike =
  | { readonly kind: 'ids'; readonly ids: readonly ItemId[] }
  | {
      readonly kind: 'query';
      readonly query: { readonly filter?: unknown; readonly search?: string };
      readonly include?: readonly ItemId[];
      readonly exclude?: readonly ItemId[];
      readonly expectedCount?: number;
    };

export interface ResolveIdsOptions<T> {
  /** An item's id. Default: its `id` field. */
  idOf?: IdOf<T>;
  /** Page size for walking a query's matches. Default: {@link RESOLVE_PAGE_SIZE}. */
  pageSize?: number;
}

/** The default page size of {@link resolveSelectionIds}. */
export const RESOLVE_PAGE_SIZE = 500;

/** The result of resolving a selection against a provider. */
export interface ResolvedSelectionIds {
  ids: ItemId[];
  /**
   * For a query selection with an `expectedCount`: whether the count now differs from what the
   * user saw when choosing (the data moved). An action should say so before it runs.
   */
  countChanged: boolean;
  /**
   * For a query selection: how many items the query matches now, before the exceptions (what
   * `expectedCount` is compared with). acture's `planSelection` takes it as `matched` from its
   * `resolve` seam to make the same check; `undefined` for an explicit selection.
   */
  matched?: number;
}

/**
 * The ids a selection covers, asking the provider to run the query: every page of the matches,
 * then the included ids, minus the excluded ones. An explicit selection is returned as is (ids
 * that no longer exist are the action's to report).
 */
export async function resolveSelectionIds<T>(
  provider: DataProvider<T>,
  selection: SelectionLike,
  options: ResolveIdsOptions<T> = {},
): Promise<ResolvedSelectionIds> {
  if (selection.kind === 'ids') return { ids: [...selection.ids], countChanged: false };
  const { idOf = defaultIdOf } = options;
  const { matches, countChanged } = await walkQuery(provider, selection, options);
  const exclude = new Set(selection.exclude ?? []);
  const out = new Set<ItemId>();
  for (const item of matches) {
    const id = idOf(item);
    if (!exclude.has(id)) out.add(id);
  }
  for (const id of selection.include ?? []) if (!exclude.has(id)) out.add(id);
  return { ids: [...out], countChanged, matched: matches.length };
}

/** Every page of a query selection's matches, in the provider's order, and whether their count moved. */
async function walkQuery<T>(
  provider: DataProvider<T>,
  selection: Extract<SelectionLike, { kind: 'query' }>,
  { idOf = defaultIdOf, pageSize = RESOLVE_PAGE_SIZE }: ResolveIdsOptions<T>,
): Promise<{ matches: T[]; countChanged: boolean }> {
  const { filter, search } = selection.query;
  const matches: T[] = [];
  const seen = new Set<ItemId>();
  for (let page = 1; ; page++) {
    const { data, total } = await provider.getList({ filter: filter as FilterExpression | undefined, search: search || undefined, pagination: { page, pageSize } });
    for (const item of data) {
      const id = idOf(item);
      if (seen.has(id)) continue; // a page boundary that moved under the walk
      seen.add(id);
      matches.push(item);
    }
    if (data.length < pageSize || page * pageSize >= total) break;
  }
  // `expectedCount` is the count of matches the person saw, before their exceptions.
  return { matches, countChanged: selection.expectedCount !== undefined && matches.length !== selection.expectedCount };
}

export interface ResolveItemsOptions<T> extends ResolveIdsOptions<T> {
  /**
   * The field holding the provider's ids, so explicit ids (an `ids` selection, `include`) are
   * fetched with one `in` query per page instead of a `getOne` each. Default: `'id'` when `idOf`
   * is not given (the default `idOf` reads `id`); with a custom `idOf`, give it, or ids are
   * fetched with `getOne`.
   */
  idField?: string;
  /** At most this many `getOne` calls at once, when ids are fetched one by one. Default: 8. */
  concurrency?: number;
}

/** The items a selection covers (see {@link resolveSelectionItems}). */
export interface ResolvedSelectionItems<T> {
  /** The items, in the order chosen (explicit ids) or matched (a query), then `include`; never repeated. */
  items: T[];
  /** Ids chosen (explicitly or in `include`) whose item no longer exists: the action's to report. */
  missing: ItemId[];
  /** As {@link ResolvedSelectionIds.countChanged}. */
  countChanged: boolean;
  /** As {@link ResolvedSelectionIds.matched}: the query's matches before the exceptions; `undefined` for explicit ids. */
  matched?: number;
}

/**
 * The items a selection covers, with the provider running the query, shaped for acture's
 * `resolve` seam (`{ items, matched }`):
 *
 * ```ts
 * createSelectionCommands(actions, { resolve: (s) => resolveSelectionItems(provider, s, { idOf }), key: idOf, ... });
 * ```
 *
 * A query's items are the ones its walk returned (no second read per item); explicit ids and
 * `include` ids not already matched are fetched with an `in` query on `idField`, or with `getOne`
 * (at most `concurrency` at once) when there is no `idField`. An id with no item goes to
 * `missing` rather than failing the whole action; any other read failure rejects. `idOf` must name
 * items as the selection does (the collection store's key), and acture's `key` must be the same.
 */
export async function resolveSelectionItems<T>(
  provider: DataProvider<T>,
  selection: SelectionLike,
  options: ResolveItemsOptions<T> = {},
): Promise<ResolvedSelectionItems<T>> {
  const { idOf = defaultIdOf } = options;
  const exclude = new Set(selection.kind === 'query' ? (selection.exclude ?? []) : []);
  const items: T[] = [];
  const have = new Set<ItemId>();
  let walked: { matches: T[]; countChanged: boolean } | undefined;
  if (selection.kind === 'query') {
    walked = await walkQuery(provider, selection, options);
    for (const item of walked.matches) {
      const id = idOf(item);
      have.add(id);
      if (!exclude.has(id)) items.push(item);
    }
  }
  const wanted = [...new Set(selection.kind === 'ids' ? selection.ids : (selection.include ?? []))].filter((id) => !have.has(id) && !exclude.has(id));
  const found = await fetchByIds(provider, wanted, options);
  const missing: ItemId[] = [];
  for (const id of wanted) {
    const item = found.get(id);
    if (item === undefined) missing.push(id);
    else items.push(item);
  }
  return walked
    ? { items, missing, countChanged: walked.countChanged, matched: walked.matches.length }
    : { items, missing, countChanged: false };
}

/** The items of `ids` that exist, by id: one `in` query per page on `idField`, or `getOne` with a cap. */
async function fetchByIds<T>(
  provider: DataProvider<T>,
  ids: readonly ItemId[],
  { idOf = defaultIdOf, idField = idOf === defaultIdOf ? 'id' : undefined, pageSize = RESOLVE_PAGE_SIZE, concurrency = 8 }: ResolveItemsOptions<T>,
): Promise<Map<ItemId, T>> {
  const found = new Map<ItemId, T>();
  if (!ids.length) return found;
  if (idField !== undefined) {
    for (let at = 0; at < ids.length; at += pageSize) {
      const chunk = ids.slice(at, at + pageSize);
      const { data } = await provider.getList({ filter: { field: idField, operator: 'in', value: chunk }, pagination: { page: 1, pageSize: chunk.length } });
      for (const item of data) found.set(idOf(item), item);
    }
    return found;
  }
  if (!(Number.isInteger(concurrency) && concurrency > 0)) throw new RangeError(`resolveSelectionItems: concurrency must be a positive integer, not ${concurrency}`);
  let next = 0;
  const worker = async () => {
    while (next < ids.length) {
      const id = ids[next++]!;
      try {
        found.set(id, await provider.getOne(id));
      } catch (e) {
        if (!isNotFound(e)) throw e;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, ids.length) }, worker));
  return found;
}
