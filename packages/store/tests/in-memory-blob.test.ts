import { describe, it, expect } from 'vitest';
import { createInMemoryBlobProvider, createBifurcatedProvider, createInMemoryProvider, wrapProvider } from '../src/index.js';
import { providerContract, contentContract } from '../src/testing.js';

const contract = await providerContract({ make: (seed) => createInMemoryBlobProvider(seed) });
const content = await contentContract({ make: (seed) => createInMemoryBlobProvider(seed) });

describe('in-memory blob provider: DataProvider contract', () => {
  for (const c of contract) (c.skip ? it.skip : it)(c.name, c.run);
});

describe('in-memory blob provider: content contract', () => {
  it('runs every content case', () => expect(content.filter((c) => c.skip)).toEqual([]));
  for (const c of content) (c.skip ? it.skip : it)(c.name, c.run);
});

describe('createInMemoryBlobProvider', () => {
  it('serves data URLs carrying the MIME type', async () => {
    const p = createInMemoryBlobProvider([{ id: 'a' }]);
    const ref = await p.setContent('a', 'img', '<svg/>', { mimeType: 'image/svg+xml', cacheControl: 'immutable', hash: 'h1' });
    expect(ref).toMatchObject({ mimeType: 'image/svg+xml', size: 6, hash: 'h1' });
    expect(ref.url).toBeUndefined(); // built lazily
    expect(await p.getUrl('a', 'img')).toBe('data:image/svg+xml;base64,PHN2Zy8+');
    expect((await p.headContent('a', 'img'))?.url).toBe('data:image/svg+xml;base64,PHN2Zy8+');
    expect((await p.getContent('a', 'img')).type).toBe('image/svg+xml');
  });
  it('honours ifAbsent atomically under concurrency', async () => {
    const p = createInMemoryBlobProvider([]);
    const writes = await Promise.all(['a', 'b', 'c'].map((v) => p.setContent('x', 'f', v, { ifAbsent: true })));
    const body = await (await p.getContent('x', 'f')).text();
    expect(['a', 'b', 'c']).toContain(body);
    expect(p.contentCount()).toBe(1);
    expect(p.getCapabilities!().contentIfAbsent).toBe('atomic');
    expect(new Set(writes.map((w) => w.size)).size).toBe(1);
  });
  it('drops content with its item, and supports url strategies', async () => {
    const p = createInMemoryBlobProvider([{ id: 'a' }, { id: 'b' }], { url: (id, f) => `/blobs/${id}/${f}` });
    await p.setContent('a', 'f', 'x');
    await p.setContent('b', 'f', 'y');
    expect(await p.getUrl('a', 'f')).toBe('/blobs/a/f');
    await p.delete('a');
    expect(await p.headContent('a', 'f')).toBeNull();
    await p.deleteMany(['b']);
    expect(p.contentCount()).toBe(0);
    const none = createInMemoryBlobProvider([], { url: 'none' });
    await none.setContent('z', 'f', 'q');
    expect(await none.getUrl('z', 'f')).toBeNull();
  });
});

describe('content write options through composites', () => {
  it('bifurcated provider: headContent and ifAbsent', async () => {
    const p = createBifurcatedProvider<any>({
      metadataProvider: createInMemoryProvider([{ id: '1', name: 'n' }]),
      contentProvider: createInMemoryProvider([{ id: '1' }]),
      contentFields: ['body'],
    });
    expect(await p.headContent!('1', 'body')).toBeNull();
    const ref = await p.setContent!('1', 'body', 'first', { mimeType: 'text/plain', ifAbsent: true });
    expect(ref.mimeType).toBe('text/plain');
    await p.setContent!('1', 'body', 'second', { ifAbsent: true });
    expect(await p.getContent!('1', 'body')).toBe('first');
    expect(await p.headContent!('1', 'body')).toMatchObject({ itemId: '1', field: 'body' });
  });
  it('bifurcated headContent rethrows errors that are not "not found"', async () => {
    const content = createInMemoryProvider<any>([{ id: '1', body: 'x' }]);
    const flaky = { ...content, getOne: () => Promise.reject(new Error('503')) };
    const p = createBifurcatedProvider<any>({
      metadataProvider: createInMemoryProvider([{ id: '1' }]),
      contentProvider: flaky,
      contentFields: ['body'],
    });
    await expect(p.headContent!('1', 'body')).rejects.toThrow('503');
    await expect(p.setContent!('1', 'body', 'y', { ifAbsent: true })).rejects.toThrow('503');
    await expect(p.headContent!('2', 'body')).rejects.toThrow('503'); // nor does it say that '2' is not there
    const working = createBifurcatedProvider<any>({ metadataProvider: createInMemoryProvider([{ id: '1' }]), contentProvider: content, contentFields: ['body'] });
    expect(await working.headContent!('2', 'body')).toBeNull();
  });
  it('bifurcated headContent asks a store of bytes itself: its getOne may hide a failed read', async () => {
    const setContent = { calls: 0 };
    const blobs = {
      ...createInMemoryBlobProvider([]),
      getOne: async (id: string) => ({ id }), // as the http, fs, s3 and supabase ones answer whatever went wrong
      headContent: () => Promise.reject(new Error('503')),
      update: async () => (setContent.calls++, {}),
    };
    const p = createBifurcatedProvider<any>({ metadataProvider: createInMemoryProvider([{ id: '1' }]), contentProvider: blobs as never, contentFields: ['body'] });
    await expect(p.setContent!('1', 'body', 'new', { ifAbsent: true })).rejects.toThrow('503');
    expect(setContent.calls).toBe(0);

    // `setContent` writes the field of the record, which such a store's `headContent` does not look at.
    const real = createBifurcatedProvider<any>({ metadataProvider: createInMemoryProvider([{ id: '1' }]), contentProvider: createInMemoryBlobProvider([{ id: '1' }] as never), contentFields: ['body'] });
    expect(await real.headContent!('1', 'body')).toBeNull();
    await real.setContent!('1', 'body', 'first', { ifAbsent: true });
    await real.setContent!('1', 'body', 'second', { ifAbsent: true });
    expect(await real.getContent!('1', 'body')).toBe('first');
  });
  it('content-only deletes and dispose drop content', async () => {
    const p = createInMemoryBlobProvider([]);
    await p.setContent('orphan', 'f', 'x');
    await expect(p.delete('orphan')).rejects.toThrow();
    expect(p.contentCount()).toBe(0);
    await p.setContent('o2', 'f', 'x');
    p.dispose();
    expect(p.contentCount()).toBe(0);
  });
  it('wrapProvider passes content methods through', async () => {
    const inner = createInMemoryBlobProvider([{ id: '1' }]);
    const w = wrapProvider(inner as any, { encode: (x: any) => x, decode: (x: any) => x });
    await w.setContent!('1', 'f', 'v', { mimeType: 'text/plain' });
    expect(await w.headContent!('1', 'f')).toMatchObject({ mimeType: 'text/plain' });
  });
});
