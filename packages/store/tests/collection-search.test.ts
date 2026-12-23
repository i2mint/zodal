import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { defineCollection, matchesSearch } from '@zodal/core';
import { applyQuery, createAuthAwareProvider, createBifurcatedProvider, createInMemoryProvider, createTieredProvider, resolveSelectionIds, withCollectionSearch, withTrash } from '../src/index.js';

const schema = z.object({
  id: z.string(),
  name: z.string(),
  note: z.string().meta({ sensitivity: 'secret' }),
  apiKey: z.string(),
  hash: z.string(),
  origin: z.string(),
});
const collection = defineCollection(schema, { fields: { origin: { searchable: false } } } as never);
const rows = [
  { id: '1', name: 'Alpha', note: 'zebra', apiKey: 'quagga', hash: 'okapi', origin: 'kudu' },
  { id: '2', name: 'Zebra', note: '', apiKey: '', hash: '', origin: '' },
];
const found = async (provider: { getList(params: any): Promise<{ data: any[] }> }, search: string) => (await provider.getList({ search })).data.map((row) => row.id);

describe('text search does not find a row by a secret (#268)', () => {
  it('without a schema: a field with a secret name is not searched, unless it is asked for', async () => {
    const provider = createInMemoryProvider(rows);
    expect([await found(provider, 'quagga'), await found(provider, 'okapi'), await found(provider, 'zebra'), await found(provider, 'kudu')]).toEqual([[], [], ['1', '2'], ['1']]);
    expect(await found(createInMemoryProvider(rows, { searchFields: ['apiKey'] }), 'quagga')).toEqual(['1']);
    expect(await found(createInMemoryProvider([{ id: '1', key: 'theme' }]), 'theme')).toEqual(['1']); // a record's `key` names it
    expect(rows.filter((row) => matchesSearch(row, 'quagga'))).toEqual([]); // what a view in memory uses
  });

  it('withCollectionSearch: only what the collection searches', async () => {
    const provider = withCollectionSearch(createInMemoryProvider(rows), collection);
    expect(await found(provider, 'zebra')).toEqual(['2']);
    expect(await found(provider, 'kudu')).toEqual([]);
    expect((await provider.getList({})).total).toBe(2);
    expect(applyQuery(rows, { search: 'kudu', searchFields: ['name'] }, { searchFields: ['origin'] }).total).toBe(1); // the provider's own win
    expect(await found(withCollectionSearch(createInMemoryProvider(rows, { searchFields: ['origin'] }), collection), 'kudu')).toEqual(['1']);
  });

  it('holds through the wrappers, and for "select all matching"', async () => {
    const store = () => withCollectionSearch(createInMemoryProvider(rows), collection);
    const selection = { kind: 'query', query: { search: 'zebra' } } as const;
    for (const provider of [
      store(),
      withTrash(store()),
      createBifurcatedProvider<any>({ metadataProvider: store(), contentProvider: createInMemoryProvider<any>([]), contentFields: ['body'] }),
    ]) {
      expect(await found(provider, 'zebra')).toEqual(['2']);
      expect((await resolveSelectionIds(provider as never, selection as never)).ids).toEqual(['2']);
    }
    let isOffline = false;
    const inner = createInMemoryProvider(rows);
    const cold = { ...inner, getList: async (params: any) => { if (isOffline) throw new Error('offline'); return inner.getList(params); } };
    const tiered = withCollectionSearch(createTieredProvider<any>({ hot: createInMemoryProvider<any>([]), cold, admit: () => true }), collection);
    await tiered.getList({});
    expect(await found(tiered, 'zebra')).toEqual(['2']);
    isOffline = true;
    expect(await found(tiered, 'zebra')).toEqual(['2']); // from the cache
    const songs = withTrash(store());
    await songs.moveToTrash(['1', '2']);
    expect(await songs.purge(selection as never)).toEqual(['2']);
    expect(() => withCollectionSearch(songs, collection)).toThrow(/inside withTrash/);
  });

  it('takes a provider whose own `purge` is not that of a Trash', async () => {
    const cached = { ...createInMemoryProvider(rows), purge: () => {} };
    expect(await found(withCollectionSearch(cached, collection), 'kudu')).toEqual([]);
  });

  it('around a bifurcated, an account and a tiered provider, also of a server with a Trash', async () => {
    const memory = () => createInMemoryProvider<any>(rows);
    const bifurcated = createBifurcatedProvider<any>({ metadataProvider: memory(), contentProvider: createInMemoryProvider<any>([]), contentFields: ['body'] });
    expect(await found(withCollectionSearch(bifurcated, collection), 'zebra')).toEqual(['2']);
    for (const account of [null, memory()]) {
      const provider = createAuthAwareProvider<any>({ local: memory(), remote: () => account });
      expect(await found(withCollectionSearch(provider, collection), 'zebra')).toEqual(['2']);
    }

    let isOffline = false;
    const server = withTrash(memory());
    const cold = { ...server, getList: async (params: any) => { if (isOffline) throw new Error('offline'); return server.getList(params); } };
    const tiered = withCollectionSearch(createTieredProvider<any>({ hot: createInMemoryProvider<any>([]), cold, admit: () => true }), collection);
    await tiered.getList({});
    expect(await found(tiered, 'zebra')).toEqual(['2']);
    isOffline = true;
    expect(await found(tiered, 'zebra')).toEqual(['2']);
    isOffline = false;
    await server.moveToTrash(['1', '2']);
    expect(await found((tiered as unknown as { trashed: typeof tiered }).trashed, 'zebra')).toEqual(['2']); // its Trash is searched the same way
  });
});
