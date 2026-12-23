/**
 * Search only what a collection lets be read (i2mint/zodal#268): `withCollectionSearch(provider, collection)`.
 *
 * A provider that searches in memory and is given no `searchFields` looks in every text field but those with
 * a secret name. It knows nothing of the schema, so it also finds a row by a value that no screen shows: a
 * field marked `.meta({ sensitivity: 'secret' })`, or one that is `searchable: false`.
 */

import type { DataProvider } from './data-provider.js';
import { trashOf, type TrashProvider } from './trash.js';

/**
 * `provider`, whose text search looks in the searchable fields of `collection`. A provider that was given its own
 * `searchFields` keeps them, and one whose server searches decides by itself.
 *
 * Wrap a provider made of others (`createTieredProvider`, `createAuthAwareProvider`, `createBifurcatedProvider`), not
 * one of its parts: each part searches for itself, a cache when the network is down. `withTrash` goes around it; a Trash
 * that a provider only passes on (a tiered one, of the server's) is searched the same way. Use the
 * result everywhere: what "select all matching" acts on is then what the list shows. A collection with no searchable
 * field finds nothing. Of a class instance, only its own properties are taken, as `withTrash` does.
 *
 * @example
 * ```ts
 * const songs = withTrash(withCollectionSearch(createLocalStorageProvider({ storageKey: 'songs' }), songCollection));
 * ```
 */
export function withCollectionSearch<T>(
  provider: DataProvider<T>,
  collection: { getSearchableFields(): string[] },
): DataProvider<T> {
  const trash = trashOf(provider);
  if (trash && (provider as Partial<TrashProvider<T>>).purge) {
    // The operations of `withTrash` itself (`purge` of what a query finds) would go on searching every field.
    throw new TypeError('withCollectionSearch goes inside withTrash: withTrash(withCollectionSearch(provider, collection))');
  }
  const searching = (from: DataProvider<T>): DataProvider<T>['getList'] => (params) =>
    from.getList(params?.search && !params.searchFields ? { ...params, searchFields: collection.getSearchableFields() } : params);
  return {
    ...provider,
    getList: searching(provider),
    ...(trash && { trashed: { ...trash.trashed, getList: searching(trash.trashed) } }),
  };
}
