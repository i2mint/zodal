/**
 * Content references in a write.
 *
 * A provider that keeps content apart from its items gives a `ContentRef` where the content was, so an
 * item that is read, changed and written back (what a form does) carries references. Stored as it is, a
 * reference replaces the very content it stands for. The rule, for every provider that stores content:
 * the item's own reference means "unchanged" and is left out of the write; any other is refused, before
 * anything is written. `contentContract` in `@zodal/store/testing` checks it.
 */

import { isContentRef, type ContentRef } from '@zodal/core';

/** Does `ref` stand for the content of this field of this item? Ids compare as strings. */
export const isRefTo = (ref: ContentRef, id: string, field: string): boolean =>
  String(ref.itemId) === String(id) && ref.field === field;

export interface ContentToWriteOptions {
  /**
   * Is `ref` what this provider gives for this field of this item? Default: it names both. For a provider
   * whose references may name them in another way (a `toContentRef` option).
   */
  isOwnRef?: (ref: ContentRef, id: string, field: string) => boolean | Promise<boolean>;
}

/**
 * The content fields to store out of those given in a write to item `id`: without those given as the
 * item's own reference. Rejects for any other reference, and for every reference when there is no `id`
 * (a new item has no content yet). Call it before anything is written; for a bulk write, for every item
 * before the first is written.
 */
export async function contentToWrite(
  content: Record<string, unknown>,
  id?: string,
  { isOwnRef = isRefTo }: ContentToWriteOptions = {},
): Promise<Record<string, any>> {
  const out: Record<string, any> = {};
  for (const [field, value] of Object.entries(content)) {
    if (!isContentRef(value)) out[field] = value;
    else if (id === undefined || !(await isOwnRef(value, id, field))) {
      throw new TypeError(`Field '${field}' was given a reference to the content of item ${value.itemId}, not content. Read it with getContent('${value.itemId}', '${value.field}') first, or leave the field out.`);
    }
  }
  return out;
}
