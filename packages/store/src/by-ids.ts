/**
 * Reading items by id in a few requests: an `in` filter on the field that holds the ids, in
 * chunks. Shared by the bifurcated provider and `resolveSelectionItems`; internal to the package.
 */

import type { DataProvider } from './data-provider.js';

/** Ids asked for in one `in` query: short enough for a GET URL (PostgREST, HTTP backends). */
export const BY_IDS_CHUNK = 100;
/** Rows asked for per page: more than a chunk, so a provider that ignores the filter is read in few pages. */
const BY_IDS_PAGE = 500;

/**
 * Every row of a paged query, each once (by `keyOf`), in the provider's order. `read(page, pageSize)`
 * asks for one page. The walk ends when the distinct rows reach `total`, on an empty page, when
 * `done()` says so, or on pages with no row not seen before: at once with no total, at the second
 * in a row with one (an unstable order can repeat a page; a provider that ignores pagination, or
 * wraps around, repeats forever). A page shorter than asked before the end may mean the provider
 * caps its page size, possibly after taking the offset from the size asked (PostgREST's max rows):
 * the walk goes on at that size, from a page that starts at or before the position read, so none is
 * skipped; when that page is short too and brings nothing new, the short page had another cause
 * and the walk goes back. A provider that pages raw rows and filters each page itself can still
 * end the walk early on a window with no match (i2mint/zodal-store-http#17).
 */
export async function walkPages<R>(
  read: (page: number, pageSize: number) => Promise<{ data: R[]; total: number }>,
  keyOf: (row: R) => string,
  { pageSize, done = () => false }: { pageSize: number; done?: () => boolean },
): Promise<R[]> {
  const rows: R[] = [];
  const seen = new Set<string>();
  let size = pageSize;
  let stale = 0;
  // After a short page, the walk goes on at the short length (a capped page size). If the next
  // page is short too and brings nothing new, the pages were short for another reason (a provider
  // that filters each server page itself): back to the size asked, at the page after the short
  // one, and no more shrinking.
  let undo: { size: number; page: number } | undefined;
  let capped = true;
  for (let page = 1; ; page++) {
    const { data, total } = await read(page, size);
    let fresh = 0;
    for (const row of data) {
      const key = keyOf(row);
      if (seen.has(key)) continue;
      seen.add(key);
      rows.push(row);
      fresh++;
    }
    if (done() || seen.size >= total) break;
    if (undo) {
      const back = undo;
      undo = undefined;
      // A capped re-read comes back full, or brings new rows (a cap that varies by page); one short
      // again with nothing new was short for another reason.
      if (data.length < size && !fresh) {
        ({ size, page } = back);
        capped = false;
        continue;
      }
    }
    stale = fresh ? 0 : stale + 1;
    if (!data.length || stale >= (Number.isFinite(total) ? 2 : 1)) break;
    if (capped && data.length < size) {
      undo = { size, page };
      const at = (page - 1) * size + data.length; // the position read: exact for either offset style
      size = data.length;
      page = Math.floor(at / size); // the next page starts at or before it
    }
  }
  return rows;
}

/**
 * The items whose `field` holds one of `ids`, by id (as a string). An id stored as a number is
 * found too (an id that reads as a safe integer is also asked for as a number). Each chunk is read
 * with {@link walkPages} until every id in it is found, so a provider that caps its page size still
 * returns every match. An id absent from the result
 * has no item, provided the provider reports `total` truly. The provider must take `in` on `field`.
 */
export async function getManyByField<T>(
  provider: Pick<DataProvider<T>, 'getList'>,
  field: string,
  ids: readonly (string | number)[],
): Promise<Map<string, T>> {
  const unique = [...new Set(ids.map(String))];
  const found = new Map<string, T>();
  for (let at = 0; at < unique.length; at += BY_IDS_CHUNK) {
    const part = unique.slice(at, at + BY_IDS_CHUNK);
    const wanted = new Set(part);
    const asked: (string | number)[] = [...part];
    for (const id of part) if (/^-?\d+$/.test(id) && Number.isSafeInteger(Number(id))) asked.push(Number(id));
    const keyOf = (row: T) => String((row as Record<string, unknown>)[field]);
    await walkPages(
      (page, pageSize) => provider.getList({ filter: { field, operator: 'in', value: asked }, pagination: { page, pageSize } }),
      (row) => {
        const key = keyOf(row);
        if (wanted.has(key)) {
          wanted.delete(key);
          found.set(key, row);
        }
        return key;
      },
      { pageSize: BY_IDS_PAGE, done: () => !wanted.size },
    );
  }
  return found;
}
