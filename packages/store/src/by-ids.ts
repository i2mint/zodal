/**
 * Reading items by id in a few requests: an `in` filter on the field that holds the ids, in
 * chunks, each paged until the provider's `total` is reached. Shared by the bifurcated provider
 * and {@link resolveSelectionItems}.
 */

import type { DataProvider } from './data-provider.js';

/** Ids asked for in one `in` query: short enough for a GET URL (PostgREST, HTTP backends). */
export const BY_IDS_CHUNK = 100;

/**
 * The items whose `field` holds one of `ids`, by id (as a string). An id stored as a number is
 * found too (an id that reads as a safe integer is also asked for as a number). Each chunk is
 * paged until the provider's `total` is reached, so a provider that caps its page size still
 * returns every match. An id absent from the result has no item.
 */
export async function getManyByField<T>(
  provider: Pick<DataProvider<T>, 'getList'>,
  field: string,
  ids: readonly (string | number)[],
  { chunk = BY_IDS_CHUNK }: { chunk?: number } = {},
): Promise<Map<string, T>> {
  if (!(Number.isInteger(chunk) && chunk > 0)) throw new RangeError(`getManyByField: chunk must be a positive integer, not ${chunk}`);
  const unique = [...new Set(ids.map(String))];
  const found = new Map<string, T>();
  for (let at = 0; at < unique.length; at += chunk) {
    const part = unique.slice(at, at + chunk);
    const asked: (string | number)[] = [...part];
    for (const id of part) if (/^-?\d+$/.test(id) && Number.isSafeInteger(Number(id))) asked.push(Number(id));
    let seen = 0;
    for (let page = 1; ; page++) {
      const { data, total } = await provider.getList({ filter: { field, operator: 'in', value: asked }, pagination: { page, pageSize: part.length } });
      let added = 0;
      for (const row of data) {
        const key = String((row as Record<string, unknown>)[field]);
        if (!found.has(key)) {
          found.set(key, row);
          added++;
        }
      }
      seen += data.length;
      // Done when every match is read, or a page brings nothing new (a provider that ignores pagination).
      if (!data.length || !added || seen >= total) break;
    }
  }
  return found;
}
