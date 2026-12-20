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
 * The items whose `field` holds one of `ids`, by id (as a string). An id stored as a number is
 * found too (an id that reads as a safe integer is also asked for as a number). Each chunk is read
 * until every id in it is found, the provider's `total` is reached, or a page brings no row not
 * seen before, so a provider that caps its page size still returns every match. An id absent from the result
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
    const seen = new Set<string>();
    let stale = 0;
    for (let page = 1; ; page++) {
      const { data, total } = await provider.getList({ filter: { field, operator: 'in', value: asked }, pagination: { page, pageSize: BY_IDS_PAGE } });
      let fresh = 0;
      for (const row of data) {
        const key = String((row as Record<string, unknown>)[field]);
        if (seen.has(key)) continue;
        seen.add(key);
        fresh++;
        if (wanted.delete(key)) found.set(key, row);
      }
      // Every asked id found, every match read, or pages with no row not seen before: at once
      // with no total, at the second in a row with one (an unstable order can repeat a page; a
      // provider that ignores pagination, or pages that wrap around, repeat forever).
      stale = fresh ? 0 : stale + 1;
      if (!wanted.size || seen.size >= total || !data.length || stale >= (Number.isFinite(total) ? 2 : 1)) break;
    }
  }
  return found;
}
