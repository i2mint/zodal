/**
 * Bifurcated Provider: Composes two DataProviders into one.
 *
 * Routes metadata fields (small/structured/queryable) to one provider
 * and content fields (large/opaque/non-queryable) to another.
 * Consumers see a single unified DataProvider<T>.
 *
 * The two stores share no transaction, and a failure of either is never passed over. `create` takes
 * back what it wrote. `update` and `delete` write the content side first, so a content store that
 * fails leaves the other fields as they were. When the metadata side then fails, the content is
 * already written (or deleted): repeat the call.
 *
 * What `getOne` gives for a content field is a `ContentRef`. Written back with the item, it means
 * "unchanged", and is not stored.
 */

import { isNotFound } from './not-found.js';
import { isContentRef, type ContentRef } from '@zodal/core';
import type { ContentWriteInit, DataProvider, GetListParams, GetListResult } from './data-provider.js';
import type { ProviderCapabilities } from './capabilities.js';
import { DEFAULT_CAPABILITIES } from './capabilities.js';
import { getManyByField } from './by-ids.js';

// ============================================================================
// Types
// ============================================================================

export interface BifurcatedProviderOptions<T> {
  /** Provider for metadata fields (queryable, small). */
  metadataProvider: DataProvider<Record<string, any>>;
  /** Provider for content fields (large, opaque). */
  contentProvider: DataProvider<Record<string, any>>;
  /** Field names classified as content. */
  contentFields: string[];
  /** Field used as unique identifier. Default: 'id'. */
  idField?: string;
  /** How content fields appear in getList. Default: 'reference'. */
  listStrategy?: 'reference' | 'omit';
  /** How content fields appear in getOne. Default: 'reference'. */
  detailStrategy?: 'eager' | 'reference';
  /**
   * Custom function to build a ContentRef for an item's content field.
   *
   * May be async — which is what makes pre-signed URLs possible, since signing
   * (e.g. S3's `getSignedUrl`) is inherently asynchronous. Use this to populate
   * `ContentRef.url` so consumers can point a `<video>`/`<img>` straight at the
   * bytes instead of downloading them through `getContent()`.
   *
   * @see createPresignedRefGenerator in zodal-store-s3
   */
  toContentRef?: (itemId: string, field: string) => ContentRef | Promise<ContentRef>;
}

// ============================================================================
// Utilities
// ============================================================================

/**
 * Split an object's properties into metadata and content portions.
 */
export function splitFields<T extends Record<string, any>>(
  data: Partial<T>,
  contentFields: string[],
): { metadata: Partial<T>; content: Partial<T> } {
  const contentSet = new Set(contentFields);
  const metadata: Record<string, any> = {};
  const content: Record<string, any> = {};

  for (const [key, value] of Object.entries(data)) {
    if (value === undefined) continue;
    if (contentSet.has(key)) {
      content[key] = value;
    } else {
      metadata[key] = value;
    }
  }

  return { metadata: metadata as Partial<T>, content: content as Partial<T> };
}

function defaultContentRef(itemId: string, field: string): ContentRef {
  return { _tag: 'ContentRef', field, itemId };
}

/** A reference carrying what the caller declared on write (when the generator did not say). */
function withInit(ref: ContentRef, init: ContentWriteInit): ContentRef {
  const out = { ...ref };
  if (init.mimeType !== undefined && out.mimeType === undefined) out.mimeType = init.mimeType;
  if (init.hash !== undefined && out.hash === undefined) out.hash = init.hash;
  return out;
}

function hasContentData(obj: Record<string, any>): boolean {
  return Object.keys(obj).length > 0;
}

/** Wait for all of `tasks`, then reject with the first failure, if any: nothing is still being written by then. */
async function allDone<R>(tasks: Promise<R>[]): Promise<R[]> {
  await Promise.allSettled(tasks);
  return Promise.all(tasks);
}

// ============================================================================
// Factory
// ============================================================================

/**
 * Create a bifurcated provider that routes metadata fields to one provider
 * and content fields to another, presenting a unified DataProvider<T>.
 *
 * @example
 * ```typescript
 * const provider = createBifurcatedProvider({
 *   metadataProvider: createSupabaseProvider({ client, table: 'docs' }),
 *   contentProvider: createS3Provider({ client: s3, bucket: 'content' }),
 *   contentFields: collection.getContentFields(),
 * });
 * ```
 */
export function createBifurcatedProvider<T extends Record<string, any>>(
  options: BifurcatedProviderOptions<T>,
): DataProvider<T> {
  const {
    metadataProvider,
    contentProvider,
    contentFields,
    idField = 'id',
    listStrategy = 'reference',
    detailStrategy = 'reference',
    toContentRef = defaultContentRef,
  } = options;

  const contentSet = new Set(contentFields);

  // Async because `toContentRef` may be (it must be, to pre-sign a URL).
  async function replaceContentWithRefs(
    item: Record<string, any>,
  ): Promise<Record<string, any>> {
    const result = { ...item };
    const id = String(item[idField]);
    // Refs for one item are independent — build them concurrently, so a signing
    // round-trip per field doesn't serialize.
    const refs = await Promise.all(
      contentFields.map((field) => toContentRef(id, field)),
    );
    contentFields.forEach((field, i) => {
      result[field] = refs[i];
    });
    return result;
  }

  function omitContentFields(item: Record<string, any>): Record<string, any> {
    const result = { ...item };
    for (const field of contentFields) {
      delete result[field];
    }
    return result;
  }

  /**
   * Which of `ids` exist, asked of the metadata side (chunked `in` queries, with
   * explicit pagination so a default page size cannot truncate the answer).
   * Ids compare as strings, and numeric-looking ids are also asked as numbers,
   * so stores with numeric keys answer too. A failing query propagates: only an
   * id the store does not hold is skipped, never one we could not check.
   */
  async function existingIds(ids: string[]): Promise<Set<string>> {
    return new Set((await getManyByField(metadataProvider, idField, ids)).keys());
  }

  /** The metadata and the content of `data`. A `ContentRef` stands for content already stored: nothing to write. */
  function split(data: Partial<T>): { metadata: Record<string, any>; content: Record<string, any> } {
    const { metadata, content } = splitFields(data as Record<string, any>, contentFields);
    return { metadata, content: Object.fromEntries(Object.entries(content).filter(([, value]) => !isContentRef(value))) };
  }

  /** Delete the content of an item, which may have none. */
  async function deleteContent(id: string): Promise<void> {
    try {
      await contentProvider.delete(id);
    } catch (err) {
      if (!isNotFound(err)) throw err;
    }
  }

  /**
   * Write content fields of an existing item (the caller has checked). A content store that keeps
   * records may have none for an item created without content: it is given one.
   */
  async function writeContent(id: string, content: Record<string, any>): Promise<void> {
    try {
      await contentProvider.update(id, content);
    } catch (err) {
      if (!isNotFound(err)) throw err;
      try {
        await contentProvider.create({ ...content, [idField]: id });
      } catch (createError) {
        // Another first write may have created the record since.
        await contentProvider.update(id, content).catch(() => {
          throw createError;
        });
      }
    }
  }

  /** Undo a create whose content failed. Returns the error to throw: `cause`, or what could not be undone too. */
  async function takeBack(id: string, cause: unknown): Promise<unknown> {
    // Every part is tried: content left behind would go to a later item with this id.
    const undone = await Promise.allSettled([deleteContent(id), metadataProvider.delete(id)]);
    const left = ['its content', 'the item'].filter((_, i) => undone[i]!.status === 'rejected');
    if (!left.length) return cause;
    const reason = cause instanceof Error ? cause.message : String(cause);
    return new Error(`Item ${id} was not created: ${reason}. What was already written could not be deleted again: ${left.join(' and ')}.`, { cause });
  }

  const provider: DataProvider<T> = {
    // ---- Reads ----

    async getList(params: GetListParams): Promise<GetListResult<T>> {
      // Queries go to metadata provider only — content is not queryable
      const result = await metadataProvider.getList(params);

      let data: Record<string, any>[];
      if (listStrategy === 'omit') {
        data = result.data.map(omitContentFields);
      } else {
        data = await Promise.all(result.data.map(replaceContentWithRefs));
      }

      return { data: data as T[], total: result.total };
    },

    async getOne(id: string): Promise<T> {
      const metaItem = await metadataProvider.getOne(id);

      if (detailStrategy === 'eager') {
        try {
          const contentItem = await contentProvider.getOne(id);
          // The metadata side's id: a content store may keep a number as a string.
          return { ...metaItem, ...contentItem, [idField]: (metaItem as Record<string, any>)[idField] } as T;
        } catch (err) {
          if (!isNotFound(err)) throw err;
          // No content yet; return metadata with refs
          return (await replaceContentWithRefs(metaItem as Record<string, any>)) as T;
        }
      }

      return (await replaceContentWithRefs(metaItem as Record<string, any>)) as T;
    },

    // ---- Writes ----

    async create(data: Partial<T>): Promise<T> {
      const { metadata, content } = split(data);

      // Metadata first — this is the "commit point"
      const created = await metadataProvider.create(metadata);
      const createdId = String((created as Record<string, any>)[idField]);

      // Then content (if any)
      if (hasContentData(content)) {
        try {
          const contentWithId = { ...content, [idField]: createdId };
          await contentProvider.create(contentWithId);
        } catch (err) {
          throw await takeBack(createdId, err);
        }
      }

      return created as T;
    },

    async update(id: string, data: Partial<T>): Promise<T> {
      const { metadata, content } = split(data);
      let item: Record<string, any> | undefined;
      if (hasContentData(content)) {
        item = await metadataProvider.getOne(id); // there must be an item to give content to
        await writeContent(id, content);
      }
      if (hasContentData(metadata)) item = await metadataProvider.update(id, metadata);
      return (item ?? (await metadataProvider.getOne(id))) as T;
    },

    async updateMany(ids: string[], data: Partial<T>): Promise<T[]> {
      // Ids with no item are skipped (the DataProvider contract): probe the
      // metadata side, which holds every item.
      const present = await existingIds(ids);
      const todo = [...new Set(ids.map(String))].filter((id) => present.has(id));
      return allDone(todo.map((id) => provider.update(id, data)));
    },

    async delete(id: string): Promise<void> {
      // Content first: when that fails the item stays, so the delete can be repeated. Content left
      // behind would go to a later item with this id.
      await deleteContent(id);
      await metadataProvider.delete(id);
    },

    async deleteMany(ids: string[]): Promise<void> {
      const present = await existingIds(ids);
      const todo = [...new Set(ids.map(String))].filter((id) => present.has(id));
      await allDone(todo.map((id) => provider.delete(id)));
    },

    // ---- Optional methods ----

    getCapabilities(): ProviderCapabilities {
      const metaCaps = metadataProvider.getCapabilities?.() ?? DEFAULT_CAPABILITIES;
      const contentCaps = contentProvider.getCapabilities?.() ?? DEFAULT_CAPABILITIES;

      return {
        // Query capabilities come from the metadata provider
        serverSort: metaCaps.serverSort,
        serverFilter: metaCaps.serverFilter,
        serverSearch: metaCaps.serverSearch,
        serverPagination: metaCaps.serverPagination,
        filterOperators: metaCaps.filterOperators,
        paginationStyle: metaCaps.paginationStyle,

        // CRUD: both must support them
        canCreate: metaCaps.canCreate && contentCaps.canCreate,
        canUpdate: metaCaps.canUpdate && contentCaps.canUpdate,
        canDelete: metaCaps.canDelete && contentCaps.canDelete,
        canBulkUpdate: metaCaps.canBulkUpdate && contentCaps.canBulkUpdate,
        canBulkDelete: metaCaps.canBulkDelete && contentCaps.canBulkDelete,
        canUpsert: false, // this composite implements no upsert (it used to claim the children's)

        // Bifurcation metadata
        bifurcated: true,
        contentFields,
        contentIfAbsent: 'best-effort',

        // Realtime: only if both support it
        realtime: (metaCaps.realtime ?? false) && (contentCaps.realtime ?? false),
      };
    },

    async getContent(id: string, field: string): Promise<unknown> {
      if (!contentSet.has(field)) {
        throw new Error(`Field '${field}' is not a content field. Content fields: ${contentFields.join(', ')}`);
      }
      const item = await contentProvider.getOne(id);
      return (item as Record<string, any>)[field];
    },

    async setContent(id: string, field: string, content: unknown, init: ContentWriteInit = {}): Promise<ContentRef> {
      if (!contentSet.has(field)) {
        throw new Error(`Field '${field}' is not a content field. Content fields: ${contentFields.join(', ')}`);
      }
      // ifAbsent: a read then a write (the content provider stores fields through
      // update), so it is not atomic across concurrent writers.
      if (init.ifAbsent) {
        const existing = await provider.headContent!(id, field);
        if (existing) return existing;
      }
      await metadataProvider.getOne(id); // no content for an item that does not exist
      await writeContent(id, { [field]: content });
      return withInit(await toContentRef(id, field), init);
    },

    async headContent(id: string, field: string): Promise<ContentRef | null> {
      if (!contentSet.has(field)) {
        throw new Error(`Field '${field}' is not a content field. Content fields: ${contentFields.join(', ')}`);
      }
      // A store of bytes may answer `getOne` without reading them, and with no word of a failure: its
      // `headContent` says whether they are there, or fails. `null` from it is not yet "absent", since
      // `setContent` here writes the field of the record, which it may not look at.
      if (contentProvider.headContent && (await contentProvider.headContent(id, field)) !== null) return await toContentRef(id, field);
      let item: Record<string, any>;
      try {
        item = (await contentProvider.getOne(id)) as Record<string, any>;
      } catch (err) {
        // Only "no such item" means "no content": a network error or a 500 must not
        // read as absent (ifAbsent would then overwrite).
        if (isNotFound(err)) return null;
        throw err;
      }
      if (item[field] === undefined || item[field] === null) return null;
      return await toContentRef(id, field);
    },

    async getUrl(id: string, field: string): Promise<string | null> {
      if (!contentSet.has(field)) {
        throw new Error(`Field '${field}' is not a content field. Content fields: ${contentFields.join(', ')}`);
      }
      // The content provider is the authority on where its bytes are reachable.
      if (contentProvider.getUrl) {
        return await contentProvider.getUrl(id, field);
      }
      // Otherwise a caller-supplied `toContentRef` may still know the URL (this is
      // how pre-signing is wired in). `null` means "no URL — fall back to getContent".
      const ref = await toContentRef(id, field);
      return ref.url ?? null;
    },
  };

  return provider;
}
