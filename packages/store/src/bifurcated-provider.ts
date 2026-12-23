/**
 * Bifurcated Provider: Composes two DataProviders into one.
 *
 * Routes metadata fields (small/structured/queryable) to one provider
 * and content fields (large/opaque/non-queryable) to another.
 * Consumers see a single unified DataProvider<T>.
 *
 * The two stores share no transaction, and a failure of either is never passed over. `create` takes
 * back what it wrote. `update` writes the metadata first, since content that was replaced is gone:
 * when the content then fails, the error says that the other fields are written, and repeating the
 * call completes it. `delete` reads the item (none, or a failed read: nothing is deleted), then deletes the
 * content before the item: when that fails the item stays. So a cache goes outside, as a Trash does,
 * `createTieredProvider({ cold: createBifurcatedProvider(...), ... })`: under it, a cached row answers for a
 * store that is down, or no longer has the item, and the content is deleted.
 *
 * What `getOne` gives for a content field is a `ContentRef`. Written back to the same item, it means
 * "unchanged". Any other `ContentRef` in a write is refused: a reference is not content. The answer to
 * a write is the item as `getOne` gives it, so a cache may keep it. Only when its content cannot be read,
 * or no reference be made, does it hold plain references: the write is done.
 */

import { isNotFound, NotFound } from './not-found.js';
import type { ContentRef } from '@zodal/core';
import type { ContentWriteInit, DataProvider, GetListParams, GetListResult } from './data-provider.js';
import type { ProviderCapabilities } from './capabilities.js';
import { DEFAULT_CAPABILITIES } from './capabilities.js';
import { getManyByField } from './by-ids.js';
import { contentToWrite as contentWithoutRefs, isRefTo } from './content-refs.js';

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
  /**
   * How content fields appear in getOne, and in the answer to a write. Default: 'reference'. With 'eager'
   * each written item's content is read, also by a bulk write such as a move to a Trash: for small content.
   */
  detailStrategy?: 'eager' | 'reference';
  /**
   * Custom function to build a ContentRef for an item's content field.
   *
   * May be async — which is what makes pre-signed URLs possible, since signing
   * (e.g. S3's `getSignedUrl`) is inherently asynchronous. Use this to populate
   * `ContentRef.url` so consumers can point a `<video>`/`<img>` straight at the
   * bytes instead of downloading them through `getContent()`.
   *
   * It is awaited for every item that is read, listed or written (a write that is done does not fail
   * with it), so let it give up by itself rather than hang.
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

  /**
   * Refuse to delete content for good beside a metadata store that keeps its items: one with a Trash,
   * or one that deletes nothing. Asked when the provider is made, to say so early, and at each
   * delete, since the answer may change (a sign-in).
   */
  function checkDeletes(when: 'made' | 'delete'): void {
    let caps: ProviderCapabilities | undefined;
    try {
      caps = metadataProvider.getCapabilities?.();
    } catch (error) {
      if (when === 'made') return; // it cannot say yet (not connected): the first delete asks again
      throw error; // unknown is not a yes: the content would be gone if the item then stays
    }
    if (caps?.softDelete) {
      throw new Error(
        'createBifurcatedProvider: the metadata provider moves deleted items to a Trash, but their content would be deleted for good. ' +
          'Put the Trash outside: withTrash(createBifurcatedProvider({ ... })).',
      );
    }
    if (when === 'delete' && caps?.canDelete === false) throw new Error('The metadata provider deletes no items, so their content is kept too.');
  }
  checkDeletes('made');

  const contentSet = new Set(contentFields);

  // Async because `toContentRef` may be (it must be, to pre-sign a URL).
  async function replaceContentWithRefs(item: Record<string, any>, asked?: string): Promise<Record<string, any>> {
    const result = { ...item };
    const id = String(item[idField] ?? asked); // the row's own: it may have been asked for by another form of it
    // Refs for one item are independent — build them concurrently, so a signing
    // round-trip per field doesn't serialize.
    const refs = await Promise.all(
      contentFields.map((field) => refTo(id, field)),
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

  /**
   * The last reference given out for a field of an item, where it names them in the generator's own way: one
   * that is written back is then known although the generator fails.
   */
  const lastGiven = new Map<string, ContentRef>();
  const givenKey = (id: string, field: string) => JSON.stringify([id, field]);

  /** The reference to give out for this field of this item. */
  async function refTo(id: string, field: string): Promise<ContentRef> {
    const ref = await toContentRef(id, field);
    if (ref && !isRefTo(ref, id, field)) lastGiven.set(givenKey(id, field), ref);
    else lastGiven.delete(givenKey(id, field));
    return ref;
  }

  /** Is `ref`, which names the content in the generator's own way, what a read of this field of this item gives? */
  async function isOwnRef(ref: ContentRef, id: string, field: string): Promise<boolean> {
    try {
      const given = await refTo(id, field);
      return isRefTo(ref, given.itemId, given.field);
    } catch (err) {
      const last = lastGiven.get(givenKey(id, field));
      if (last && isRefTo(ref, last.itemId, last.field)) return true;
      throw err;
    }
  }

  /** The row `id` of the metadata store as `getOne` gives it. */
  async function detail(id: string, metaItem: Record<string, any>): Promise<T> {
    if (detailStrategy === 'eager') {
      try {
        const contentItem = await contentProvider.getOne(id);
        // The metadata side's id: a content store may keep a number as a string.
        return { ...metaItem, ...contentItem, [idField]: metaItem[idField] } as T;
      } catch (err) {
        if (!isNotFound(err)) throw err;
        // No content yet: metadata with refs
      }
    }
    return (await replaceContentWithRefs(metaItem, id)) as T;
  }

  /**
   * The answer to a write of `asked` that is done, from what the metadata store answered: the row, part of
   * it, or nothing (which is passed on). A failure to read its content, or to make a reference, must not
   * reject the write: plain references then, which `getContent` takes as well.
   */
  async function answer(asked: string, metaItem: Record<string, any> | null | undefined): Promise<T> {
    if (typeof metaItem !== 'object' || metaItem === null) return metaItem as unknown as T;
    // The row's own id when it has one: the write may have changed it.
    const id = String(metaItem[idField] ?? asked);
    return detail(id, metaItem).catch(
      () => ({ ...metaItem, ...Object.fromEntries(contentFields.map((field) => [field, defaultContentRef(id, field)])) }) as T,
    );
  }

  /** The content to write, without the fields given as the item's own reference (`id`: none for a new item). */
  const contentToWrite = (content: Record<string, any>, id?: string) => contentWithoutRefs(content, id, { isOwnRef });

  /** Delete the content of an item, which may have none. */
  async function deleteContent(id: string): Promise<void> {
    try {
      await contentProvider.delete(id);
    } catch (err) {
      if (!isNotFound(err)) throw err;
    }
  }

  /**
   * Delete an existing item (the caller has checked). Content first: when that fails the item stays, so
   * the delete can be repeated. Content left behind would go to a later item with this id.
   */
  async function deleteItem(id: string): Promise<void> {
    await deleteContent(id);
    for (const field of contentFields) lastGiven.delete(givenKey(id, field));
    try {
      await metadataProvider.delete(id);
    } catch (err) {
      throw isNotFound(err) ? err : halfDone(`Item ${id} was not deleted, but any content it had was`, err);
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

  /**
   * Store the content of a new item. The metadata store had none with this id (it took the create), so content
   * that is there was left by a create that failed, as was its undo: it is replaced. (Another collection's, when
   * two share a content store and an id: give each its own store or prefix.)
   */
  async function createContent(id: string, content: Record<string, any>): Promise<void> {
    const record = { ...content, [idField]: id };
    try {
      await contentProvider.create(record);
    } catch (error) {
      const found = await Promise.all(contentFields.map((field) => provider.headContent!(id, field))).catch(() => []);
      if (!found.some((ref) => ref !== null)) throw error;
      await deleteContent(id).catch(() => { throw error; });
      await contentProvider.create(record);
    }
  }

  /**
   * Undo a create whose content failed. Returns the error to throw: `cause`, or what could not be
   * undone too. The metadata store had no item with this id (it took the create), so any content
   * stored under it belongs to none.
   */
  async function takeBack(id: string, cause: unknown): Promise<unknown> {
    // Every part is tried: content left behind would go to a later item with this id.
    const undone = await Promise.allSettled([deleteContent(id), metadataProvider.delete(id)]);
    const left = ['its content', 'the item'].filter((_, i) => undone[i]!.status === 'rejected');
    if (!left.length) return cause;
    const reason = cause instanceof Error ? cause.message : String(cause);
    return new Error(`Item ${id} was not created: ${reason}. What was already written could not be deleted again: ${left.join(' and ')}.`, { cause });
  }

  /** The error of a write that was done in part: `message` says what, then why. It keeps the `status` and `code` of its cause. */
  function halfDone(message: string, cause: unknown): Error {
    const { status, code } = (cause ?? {}) as { status?: unknown; code?: unknown };
    const reason = cause instanceof Error ? cause.message : String(cause);
    return Object.assign(new Error(`${message}: ${reason}`, { cause }), {
      ...(status === undefined ? {} : { status }),
      ...(code === undefined ? {} : { code }),
    });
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
        data = await Promise.all(result.data.map((item) => replaceContentWithRefs(item)));
      }

      return { data: data as T[], total: result.total };
    },

    async getOne(id: string): Promise<T> {
      const row = await metadataProvider.getOne(id);
      if (row == null) throw new NotFound(id);
      return detail(String(id), row);
    },

    // ---- Writes ----

    async create(data: Partial<T>): Promise<T> {
      const { metadata, content: given } = splitFields(data as Record<string, any>, contentFields);
      const content = await contentToWrite(given);

      // Metadata first — this is the "commit point"
      const created = await metadataProvider.create(metadata);
      const newId = created?.[idField] ?? (metadata as Record<string, any>)[idField];
      if (newId === undefined && hasContentData(content)) {
        throw new Error(`An item was created, but the metadata provider did not say its ${idField}, so its content (${Object.keys(content).join(', ')}) was not stored.`);
      }
      if (newId === undefined) return created as T;
      const createdId = String(newId);

      // Then content (if any)
      if (hasContentData(content)) {
        try {
          await createContent(createdId, content);
        } catch (err) {
          throw await takeBack(createdId, err);
        }
      }

      return answer(createdId, created);
    },

    async update(id: string, data: Partial<T>): Promise<T> {
      const { metadata, content: given } = splitFields(data as Record<string, any>, contentFields);
      const content = await contentToWrite(given, id);

      // Metadata first (or a read of it): it says whether there is such an item to give content to.
      const changesMetadata = hasContentData(metadata);
      const item = changesMetadata ? await metadataProvider.update(id, metadata) : await metadataProvider.getOne(id);
      if (hasContentData(content)) {
        try {
          await writeContent(id, content);
        } catch (err) {
          throw changesMetadata ? halfDone(`Item ${id}: the content (${Object.keys(content).join(', ')}) was not updated, the other fields were`, err) : err;
        }
      }
      return answer(id, item);
    },

    async updateMany(ids: string[], data: Partial<T>): Promise<T[]> {
      // Ids with no item are skipped (the DataProvider contract): probe the
      // metadata side, which holds every item.
      const present = await existingIds(ids);
      const todo = [...new Set(ids.map(String))].filter((id) => present.has(id));
      // Before any is written: a reference that belongs to one of the items is refused for the others.
      const { content } = splitFields(data as Record<string, any>, contentFields);
      await Promise.all(todo.map((id) => contentToWrite(content, id)));
      return allDone(todo.map((id) => provider.update(id, data)));
    },

    async delete(id: string): Promise<void> {
      checkDeletes('delete');
      // Content under an id that has no item here may belong to another provider over the same store.
      if ((await metadataProvider.getOne(id)) == null) throw new NotFound(id);
      await deleteItem(id);
    },

    async deleteMany(ids: string[]): Promise<void> {
      const present = await existingIds(ids);
      const todo = [...new Set(ids.map(String))].filter((id) => present.has(id));
      if (todo.length) checkDeletes('delete');
      await allDone(todo.map(deleteItem));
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
      await metadataProvider.getOne(id); // no content for an item that does not exist
      const toWrite = await contentToWrite({ [field]: content }, id);
      // ifAbsent: a read then a write (the content provider stores fields through
      // update), so it is not atomic across concurrent writers.
      if (init.ifAbsent) {
        const existing = await provider.headContent!(id, field);
        if (existing) return existing;
      }
      if (hasContentData(toWrite)) await writeContent(id, toWrite);
      return withInit(await refTo(id, field), init);
    },

    async headContent(id: string, field: string): Promise<ContentRef | null> {
      if (!contentSet.has(field)) {
        throw new Error(`Field '${field}' is not a content field. Content fields: ${contentFields.join(', ')}`);
      }
      // A store of bytes may answer `getOne` without reading them, and with no word of a failure: its
      // `headContent` says whether they are there, or fails. `null` from it is not yet "absent", since
      // `setContent` here writes the field of the record, which it may not look at.
      if (contentProvider.headContent && (await contentProvider.headContent(id, field)) !== null) return await refTo(id, field);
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
      return await refTo(id, field);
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
      const ref = await refTo(id, field);
      return ref.url ?? null;
    },
  };

  return provider;
}
