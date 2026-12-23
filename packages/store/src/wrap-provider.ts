/**
 * Provider Wrapping: Apply codecs to a DataProvider.
 *
 * Inspired by dol's wrap_kvs pattern — composable transform layers
 * that wrap a DataProvider with encoding/decoding.
 */

import type { DataProvider, GetListParams, GetListResult } from './data-provider.js';
import type { Codec } from '@zodal/core';
import { trashOf, type WithTrashOf } from './trash.js';

/**
 * Wrap a DataProvider with a value codec.
 *
 * The codec transforms items between the provider's storage format (TStored)
 * and the application format (TApp).
 *
 * A codec that changes a content field must pass a `ContentRef` through as it is, both ways: encoded, an
 * item's own reference is no longer seen as "unchanged" and is stored over the content.
 *
 * @example
 * ```typescript
 * // Provider stores dates as ISO strings, app uses Date objects
 * const rawProvider = createInMemoryProvider(rawData);
 * const typedProvider = wrapProvider(rawProvider, {
 *   decode: (raw) => ({ ...raw, createdAt: new Date(raw.createdAt) }),
 *   encode: (typed) => ({ ...typed, createdAt: typed.createdAt.toISOString() }),
 * });
 * ```
 */
export function wrapProvider<TStored extends Record<string, any>, TApp extends Record<string, any>>(
  provider: DataProvider<TStored>,
  codec: Codec<TStored, TApp>,
): DataProvider<TApp> & WithTrashOf<TApp> {
  const trash = trashOf(provider);
  return {
    // The Trash of `withTrash`, decoded as the items are: a sign-in merge must see what is in it.
    ...(trash ? { trashed: wrapProvider(trash.trashed, codec), trashField: trash.trashField } : {}),

    async getList(params: GetListParams): Promise<GetListResult<TApp>> {
      const result = await provider.getList(params);
      return {
        data: result.data.map(codec.decode),
        total: result.total,
      };
    },

    async getOne(id: string): Promise<TApp> {
      const item = await provider.getOne(id);
      return codec.decode(item);
    },

    async create(data: Partial<TApp>): Promise<TApp> {
      const stored = codec.encode(data as TApp);
      const created = await provider.create(stored);
      return codec.decode(created);
    },

    async update(id: string, data: Partial<TApp>): Promise<TApp> {
      // For partial updates, we encode the full partial
      const stored = codec.encode(data as TApp);
      const updated = await provider.update(id, stored);
      return codec.decode(updated);
    },

    async updateMany(ids: string[], data: Partial<TApp>): Promise<TApp[]> {
      const stored = codec.encode(data as TApp);
      const updated = await provider.updateMany(ids, stored);
      return updated.map(codec.decode);
    },

    async delete(id: string): Promise<void> {
      return provider.delete(id);
    },

    async deleteMany(ids: string[]): Promise<void> {
      return provider.deleteMany(ids);
    },

    // Pass through optional methods
    ...(provider.upsert ? {
      async upsert(data: TApp): Promise<TApp> {
        const stored = codec.encode(data);
        const result = await provider.upsert!(stored);
        return codec.decode(result);
      },
    } : {}),

    ...(provider.upsertMany ? {
      async upsertMany(data: TApp[]): Promise<TApp[]> {
        const result = await provider.upsertMany!(data.map(codec.encode));
        return result.map(codec.decode);
      },
    } : {}),

    ...(provider.getVersioned && provider.updateIfVersion && provider.deleteIfVersion ? {
      async getVersioned(id: string) {
        const { item, version } = await provider.getVersioned!(id);
        return { item: codec.decode(item), version };
      },
      async updateIfVersion(id: string, data: Partial<TApp>, expected: string | number) {
        const { item, version } = await provider.updateIfVersion!(id, codec.encode(data as TApp), expected);
        return { item: codec.decode(item), version };
      },
      deleteIfVersion: (id: string, expected: string | number) => provider.deleteIfVersion!(id, expected),
    } : {}),

    ...(provider.getCapabilities ? {
      getCapabilities: () => provider.getCapabilities!(),
    } : {}),

    ...(provider.subscribe ? {
      subscribe: (callback: any) => provider.subscribe!(callback),
    } : {}),

    // Content methods address bytes, not items, so the item codec does not apply.
    ...(provider.getContent ? { getContent: provider.getContent.bind(provider) } : {}),
    ...(provider.setContent ? { setContent: provider.setContent.bind(provider) } : {}),
    ...(provider.getUrl ? { getUrl: provider.getUrl.bind(provider) } : {}),
    ...(provider.headContent ? { headContent: provider.headContent.bind(provider) } : {}),
  };
}
