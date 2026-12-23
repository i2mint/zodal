import { describe, it, expect } from 'vitest';
import { isContentRef } from '@zodal/core';
import { contentToWrite, createBifurcatedProvider, createInMemoryBlobProvider, createInMemoryProvider, createTieredProvider, isRefTo } from '../src/index.js';
import { contentContract, ContractViolation, type ContractRow } from '../src/testing.js';
import type { DataProvider } from '../src/index.js';

const ref = (itemId: string, field = 'body') => ({ _tag: 'ContentRef' as const, field, itemId });

describe('contentToWrite', () => {
  it('leaves out the own references of the item, and keeps everything else', async () => {
    const given = { body: ref('1'), cover: 'new', note: null, gone: undefined };
    const kept = await contentToWrite(given, '1');
    expect(kept).toEqual({ cover: 'new', note: null });
    expect(Object.keys(kept)).toEqual(['cover', 'note']); // undefined is no content
  });
  it.each([
    ['another item', ref('2'), '1'],
    ['another field', ref('1', 'cover'), '1'],
    ['any item, for a new one', ref('1'), undefined],
  ])('refuses a reference to the content of %s', async (_, value, id) => {
    await expect(contentToWrite({ body: value }, id)).rejects.toThrow(TypeError);
  });
  it('compares ids as strings, and takes the rule of a provider that names items its own way', async () => {
    expect(isRefTo({ ...ref('1'), itemId: 1 as any }, '1', 'body')).toBe(true);
    const isOwnRef = async (r: { itemId: string }, id: string) => r.itemId === `docs/${id}`;
    expect(await contentToWrite({ body: ref('docs/1') }, '1', { isOwnRef })).toEqual({});
    expect(await contentToWrite({ body: ref('1') }, '1', { isOwnRef })).toEqual({}); // the plain form too
    await expect(contentToWrite({ body: ref('docs/2') }, '1', { isOwnRef })).rejects.toThrow(TypeError);
  });
});

const bifurcated = (seed: ContractRow[]) =>
  createBifurcatedProvider<ContractRow>({
    metadataProvider: createInMemoryProvider(seed),
    contentProvider: createInMemoryProvider<any>([]),
    contentFields: ['body'],
  });
const cases = await contentContract({ make: bifurcated });
describe('bifurcated provider: content contract', () => {
  it('runs every content case', () => expect(cases.filter((c) => c.skip)).toEqual([]));
  for (const c of cases) (c.skip ? it.skip : it)(c.name, c.run);
});

describe('a store of content alone, which holds no records', async () => {
  for (const c of await contentContract({ make: () => createInMemoryBlobProvider<ContractRow>([]) })) (c.skip ? it.skip : it)(c.name, c.run);
});

describe('a tiered cache whose hot tier keeps content apart', () => {
  it('caches an item that the cold tier gives with references, and serves it offline', async () => {
    const seed = [{ id: '1', name: 'One' }] as any[];
    const full = { ...ref('1'), url: 'https://cdn.example/1' };
    const cold = createBifurcatedProvider<any>({ metadataProvider: createInMemoryProvider(seed), contentProvider: createInMemoryProvider<any>([]), contentFields: ['body'], toContentRef: () => full as any });
    const hot = createBifurcatedProvider<any>({ metadataProvider: createInMemoryProvider<any>([]), contentProvider: createInMemoryProvider<any>([]), contentFields: ['body'] });
    const errors: unknown[] = [];
    let online = true;
    const p = createTieredProvider<any>({
      hot,
      cold: { ...cold, getOne: async (id) => (online ? cold.getOne(id) : Promise.reject(new Error('fetch failed'))) },
      onCacheError: (error) => errors.push(error),
    });
    await p.getOne('1');
    expect((await p.getOne('1')).body).toEqual(full); // online, a second read says as much as the first
    online = false;
    expect(await p.getOne('1')).toEqual({ id: '1', name: 'One', body: ref('1') });
    expect(errors).toEqual([]);
  });
});

describe('the content contract catches a provider that stores references', () => {
  /** What the older adapters did: whatever is given for the field is stored, a reference as its JSON. */
  function careless(seed: ContractRow[]): DataProvider<ContractRow> {
    const rows = createInMemoryProvider<any>(seed);
    const blobs = new Map<string, unknown>();
    const put = (id: string, content: unknown) => void blobs.set(id, content instanceof Uint8Array ? content : JSON.stringify(content));
    const split = ({ body, ...rest }: any) => ({ body, rest });
    return {
      ...rows,
      async getOne(id) {
        return { ...(await rows.getOne(id)), body: ref(id) };
      },
      async create(data) {
        const { body, rest } = split(data);
        const made = await rows.create(rest);
        if (body !== undefined) put(made.id, body);
        return made;
      },
      async update(id, data) {
        const { body, rest } = split(data);
        const row = await rows.update(id, rest);
        if (body !== undefined) put(id, body);
        return row;
      },
      async updateMany(ids, data) {
        return Promise.all(ids.map((id) => this.update(id, data)));
      },
      async setContent(id, _field, content) {
        put(id, content);
        return ref(id);
      },
      async getContent(id) {
        return blobs.get(id);
      },
    };
  }
  it('in every case about a reference', async () => {
    const failed: string[] = [];
    for (const c of await contentContract({ make: careless })) {
      if (c.skip) continue;
      await c.run().catch((err) => {
        expect(err).toBeInstanceOf(ContractViolation);
        failed.push(c.name);
      });
    }
    expect(failed).toEqual([
      'an item read, changed and written back keeps its content',
      'a reference to its own content, written back, leaves the content',
      'setContent with a reference leaves its own content and refuses other content',
      'update with a reference to other content keeps the content',
      'updateMany with the reference of one item keeps the content of each',
      'create does not store a reference as content',
    ]);
  });
  /** The bifurcated provider, but one that writes the other fields before it refuses the reference. */
  const hasty = (seed: ContractRow[]): DataProvider<ContractRow> => {
    const p = bifurcated(seed);
    const others = ({ body, ...rest }: any) => rest;
    return {
      ...p,
      create: async (data) => (await p.create(others(data)), p.create({ ...data, id: 'again' })),
      update: async (id, data) => (await p.update(id, others(data)), p.update(id, data)),
      updateMany: async (ids, data) => (await p.updateMany(ids, others(data)), p.updateMany(ids, data)),
    };
  };
  /** One that passes over, without a word, a write that holds a reference. */
  const silent = (seed: ContractRow[]): DataProvider<ContractRow> => {
    const p = bifurcated(seed);
    return { ...p, update: async (id, data) => (Object.values(data).some(isContentRef) ? p.getOne(id) : p.update(id, data)) };
  };
  /** One that gives ids itself, and stores references. */
  const numbering = (seed: ContractRow[]): DataProvider<ContractRow> => {
    const p = careless(seed);
    return { ...p, create: (data) => p.create({ ...data, id: 'srv0' }) };
  };
  it.each([
    ['writes before it refuses', hasty, ['update with a reference to other content keeps the content', 'updateMany with the reference of one item keeps the content of each', 'create does not store a reference as content']],
    ['ignores a write with a reference', silent, ['an item read, changed and written back keeps its content', 'a reference to its own content, written back, leaves the content']],
    ['gives ids itself', numbering, ['create does not store a reference as content']],
  ] as const)('a provider that %s', async (_, make, expected) => {
    const failed: string[] = [];
    for (const c of await contentContract({ make })) if (!c.skip) await c.run().catch(() => failed.push(c.name));
    expect(failed).toEqual(expect.arrayContaining([...expected]));
  });
  it('skips the cases of a write the provider refuses', async () => {
    const readOnly = await contentContract({
      make: (seed) => {
        const p = createInMemoryBlobProvider(seed);
        return { ...p, getCapabilities: () => ({ ...p.getCapabilities!(), canCreate: false, canUpdate: false, canBulkUpdate: false }) };
      },
    });
    expect(readOnly.filter((c) => c.skip).map((c) => c.skip)).toEqual([
      'provider declares canUpdate: false',
      'provider declares canUpdate: false',
      'provider declares canUpdate: false',
      'provider declares canBulkUpdate: false',
      'provider declares canCreate: false',
    ]);
  });
});
