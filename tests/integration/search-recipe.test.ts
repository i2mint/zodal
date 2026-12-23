/** The recipe of docs/migration/v0.3-search.md: the ticks of "select all matching" go by what the collection searches. */
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { defineCollection } from '@zodal/core';
import { applyQuery, createInMemoryProvider, withCollectionSearch } from '@zodal/store';
import { createZustandStoreSlice } from '@zodal/ui';

type Song = { id: string; title: string; remark: string };
const songs: Song[] = [
  { id: '1', title: 'Kudu', remark: '' },
  { id: '2', title: 'Heron', remark: 'kudu' },
];
const collection = defineCollection(z.object({ id: z.string(), title: z.string(), remark: z.string().meta({ sensitivity: 'secret' }) }));

describe('a search by what the collection says (docs/migration/v0.3-search.md)', () => {
  it('ticks the rows that the provider would answer with, not one that matches by a secret', async () => {
    const provider = withCollectionSearch(createInMemoryProvider<Song>(songs), collection);
    let state: any;
    state = createZustandStoreSlice<Song>(collection, provider, {
      evaluate: (items, query) => applyQuery([...items], query, { searchFields: collection.getSearchableFields() }).data,
    })((fn) => (state = { ...state, ...fn(state) }), () => state);
    await state.fetchData();
    state.selectAllMatching({ search: 'kudu' });
    expect(state.rowSelection).toEqual({ 1: true });
    expect((await provider.getList({ search: 'kudu' })).data.map((song) => song.id)).toEqual(['1']);
  });
});
