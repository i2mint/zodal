/**
 * Tests for createBifurcatedProvider.
 *
 * Uses two in-memory providers (metadata + content) to test
 * field splitting, content references, CRUD routing, getContent/setContent,
 * and capability reporting.
 */

import { describe, it, expect } from 'vitest';
import { isContentRef } from '@zodal/core';
import { createInMemoryProvider } from '../src/in-memory.js';
import { createBifurcatedProvider, splitFields } from '../src/bifurcated-provider.js';
import type { DataProvider } from '../src/data-provider.js';
import { NotFound } from '../src/not-found.js';
import { createTieredProvider } from '../src/tiered-provider.js';

// ============================================================================
// Test Data
// ============================================================================

interface Doc {
  id: string;
  title: string;
  tags: string[];
  attachment: string;  // content field
}

const contentFields = ['attachment'];

function createProviders(initialMeta: any[] = [], initialContent: any[] = []) {
  return {
    metadataProvider: createInMemoryProvider<Record<string, any>>(initialMeta),
    contentProvider: createInMemoryProvider<Record<string, any>>(initialContent),
  };
}

// ============================================================================
// splitFields Tests
// ============================================================================

describe('splitFields', () => {
  it('splits object into metadata and content portions', () => {
    const data = { id: '1', title: 'Doc', attachment: 'binary-data' };
    const { metadata, content } = splitFields(data, ['attachment']);
    expect(metadata).toEqual({ id: '1', title: 'Doc' });
    expect(content).toEqual({ attachment: 'binary-data' });
  });

  it('handles empty content portion', () => {
    const data = { id: '1', title: 'Doc' };
    const { metadata, content } = splitFields(data, ['attachment']);
    expect(metadata).toEqual({ id: '1', title: 'Doc' });
    expect(content).toEqual({});
  });

  it('handles empty metadata portion', () => {
    const data = { attachment: 'binary-data' };
    const { metadata, content } = splitFields(data, ['attachment']);
    expect(metadata).toEqual({});
    expect(content).toEqual({ attachment: 'binary-data' });
  });

  it('skips undefined values', () => {
    const data = { id: '1', title: undefined, attachment: 'data' };
    const { metadata, content } = splitFields(data, ['attachment']);
    expect(metadata).toEqual({ id: '1' });
    expect(content).toEqual({ attachment: 'data' });
  });
});

// ============================================================================
// getList Tests
// ============================================================================

describe('BifurcatedProvider — getList', () => {
  it('returns items with ContentRef for content fields (reference strategy)', async () => {
    const { metadataProvider, contentProvider } = createProviders(
      [{ id: '1', title: 'Doc A' }, { id: '2', title: 'Doc B' }],
      [{ id: '1', attachment: 'binary-1' }, { id: '2', attachment: 'binary-2' }],
    );
    const provider = createBifurcatedProvider<Doc>({
      metadataProvider,
      contentProvider,
      contentFields,
    });

    const result = await provider.getList({});
    expect(result.data).toHaveLength(2);
    expect(result.total).toBe(2);

    // Content fields should be ContentRef, not actual content
    expect(isContentRef(result.data[0].attachment)).toBe(true);
    expect((result.data[0].attachment as any).field).toBe('attachment');
    expect((result.data[0].attachment as any).itemId).toBe('1');

    // Metadata fields are preserved
    expect(result.data[0].title).toBe('Doc A');
  });

  it('omits content fields with omit strategy', async () => {
    const { metadataProvider, contentProvider } = createProviders(
      [{ id: '1', title: 'Doc A' }],
      [{ id: '1', attachment: 'binary-1' }],
    );
    const provider = createBifurcatedProvider<Doc>({
      metadataProvider,
      contentProvider,
      contentFields,
      listStrategy: 'omit',
    });

    const result = await provider.getList({});
    expect(result.data[0]).not.toHaveProperty('attachment');
    expect(result.data[0].title).toBe('Doc A');
  });

  it('passes query params to metadata provider only', async () => {
    const { metadataProvider, contentProvider } = createProviders(
      [
        { id: '1', title: 'Alpha' },
        { id: '2', title: 'Beta' },
        { id: '3', title: 'Gamma' },
      ],
      [],
    );
    const provider = createBifurcatedProvider<Doc>({
      metadataProvider,
      contentProvider,
      contentFields,
    });

    const result = await provider.getList({
      pagination: { page: 1, pageSize: 2 },
    });
    expect(result.data).toHaveLength(2);
    expect(result.total).toBe(3);
  });
});

// ============================================================================
// create Tests
// ============================================================================

describe('BifurcatedProvider — create', () => {
  it('splits data across metadata and content providers', async () => {
    const { metadataProvider, contentProvider } = createProviders();
    const provider = createBifurcatedProvider<Doc>({
      metadataProvider,
      contentProvider,
      contentFields,
    });

    const created = await provider.create({
      id: '1',
      title: 'New Doc',
      tags: ['a'],
      attachment: 'file-bytes',
    });

    expect(created.id).toBe('1');
    expect(created.title).toBe('New Doc');

    // Verify metadata provider got metadata
    const metaItem = await metadataProvider.getOne('1');
    expect(metaItem.title).toBe('New Doc');
    expect(metaItem).not.toHaveProperty('attachment');

    // Verify content provider got content
    const contentItem = await contentProvider.getOne('1');
    expect(contentItem.attachment).toBe('file-bytes');
  });

  it('creates metadata only when no content provided', async () => {
    const { metadataProvider, contentProvider } = createProviders();
    const provider = createBifurcatedProvider<Doc>({
      metadataProvider,
      contentProvider,
      contentFields,
    });

    await provider.create({ id: '1', title: 'No attachment' });

    const metaItem = await metadataProvider.getOne('1');
    expect(metaItem.title).toBe('No attachment');

    // Content provider should have nothing
    const contentList = await contentProvider.getList({});
    expect(contentList.data).toHaveLength(0);
  });
});

// ============================================================================
// update Tests
// ============================================================================

describe('BifurcatedProvider — update', () => {
  it('updates only metadata when content fields not included', async () => {
    const { metadataProvider, contentProvider } = createProviders(
      [{ id: '1', title: 'Old Title' }],
      [{ id: '1', attachment: 'old-content' }],
    );
    const provider = createBifurcatedProvider<Doc>({
      metadataProvider,
      contentProvider,
      contentFields,
    });

    await provider.update('1', { title: 'New Title' });

    const metaItem = await metadataProvider.getOne('1');
    expect(metaItem.title).toBe('New Title');

    // Content should be unchanged
    const contentItem = await contentProvider.getOne('1');
    expect(contentItem.attachment).toBe('old-content');
  });

  it('updates only content when metadata fields not included', async () => {
    const { metadataProvider, contentProvider } = createProviders(
      [{ id: '1', title: 'Title' }],
      [{ id: '1', attachment: 'old-content' }],
    );
    const provider = createBifurcatedProvider<Doc>({
      metadataProvider,
      contentProvider,
      contentFields,
    });

    await provider.update('1', { attachment: 'new-content' } as Partial<Doc>);

    // Metadata unchanged
    const metaItem = await metadataProvider.getOne('1');
    expect(metaItem.title).toBe('Title');

    // Content updated
    const contentItem = await contentProvider.getOne('1');
    expect(contentItem.attachment).toBe('new-content');
  });
});

// ============================================================================
// delete Tests
// ============================================================================

describe('BifurcatedProvider — delete', () => {
  it('removes from both providers', async () => {
    const { metadataProvider, contentProvider } = createProviders(
      [{ id: '1', title: 'Doc' }],
      [{ id: '1', attachment: 'data' }],
    );
    const provider = createBifurcatedProvider<Doc>({
      metadataProvider,
      contentProvider,
      contentFields,
    });

    await provider.delete('1');

    const metaList = await metadataProvider.getList({});
    expect(metaList.data).toHaveLength(0);

    const contentList = await contentProvider.getList({});
    expect(contentList.data).toHaveLength(0);
  });

  it('succeeds even if content provider has no record (graceful)', async () => {
    const { metadataProvider, contentProvider } = createProviders(
      [{ id: '1', title: 'Doc' }],
      [], // No content record
    );
    const provider = createBifurcatedProvider<Doc>({
      metadataProvider,
      contentProvider,
      contentFields,
    });

    // Should not throw
    await provider.delete('1');

    const metaList = await metadataProvider.getList({});
    expect(metaList.data).toHaveLength(0);
  });
});

// ============================================================================
// getContent / setContent Tests
// ============================================================================

describe('BifurcatedProvider — getContent / setContent', () => {
  it('getContent retrieves content for a specific field', async () => {
    const { metadataProvider, contentProvider } = createProviders(
      [{ id: '1', title: 'Doc' }],
      [{ id: '1', attachment: 'file-bytes-here' }],
    );
    const provider = createBifurcatedProvider<Doc>({
      metadataProvider,
      contentProvider,
      contentFields,
    });

    const content = await provider.getContent!('1', 'attachment');
    expect(content).toBe('file-bytes-here');
  });

  it('getContent throws for non-content field', async () => {
    const { metadataProvider, contentProvider } = createProviders();
    const provider = createBifurcatedProvider<Doc>({
      metadataProvider,
      contentProvider,
      contentFields,
    });

    await expect(provider.getContent!('1', 'title')).rejects.toThrow('not a content field');
  });

  it('setContent updates content and returns ContentRef', async () => {
    const { metadataProvider, contentProvider } = createProviders(
      [{ id: '1', title: 'Doc' }],
      [{ id: '1', attachment: 'old' }],
    );
    const provider = createBifurcatedProvider<Doc>({
      metadataProvider,
      contentProvider,
      contentFields,
    });

    const ref = await provider.setContent!('1', 'attachment', 'new-content');
    expect(isContentRef(ref)).toBe(true);
    expect(ref.field).toBe('attachment');
    expect(ref.itemId).toBe('1');

    // Verify content was actually updated
    const updated = await contentProvider.getOne('1');
    expect(updated.attachment).toBe('new-content');
  });
});

// ============================================================================
// getCapabilities Tests
// ============================================================================

describe('BifurcatedProvider — getCapabilities', () => {
  it('reports bifurcated: true with contentFields', () => {
    const { metadataProvider, contentProvider } = createProviders();
    const provider = createBifurcatedProvider<Doc>({
      metadataProvider,
      contentProvider,
      contentFields,
    });

    const caps = provider.getCapabilities!();
    expect(caps.bifurcated).toBe(true);
    expect(caps.contentFields).toEqual(['attachment']);
  });

  it('merges capabilities from both providers', () => {
    const { metadataProvider, contentProvider } = createProviders();
    const provider = createBifurcatedProvider<Doc>({
      metadataProvider,
      contentProvider,
      contentFields,
    });

    const caps = provider.getCapabilities!();
    expect(caps.canCreate).toBe(true);
    expect(caps.canUpdate).toBe(true);
    expect(caps.canDelete).toBe(true);
  });
});

// ============================================================================
// getOne with eager strategy Tests
// ============================================================================

describe('BifurcatedProvider — getOne eager', () => {
  it('merges metadata and content when detailStrategy is eager', async () => {
    const { metadataProvider, contentProvider } = createProviders(
      [{ id: '1', title: 'Doc' }],
      [{ id: '1', attachment: 'actual-bytes' }],
    );
    const provider = createBifurcatedProvider<Doc>({
      metadataProvider,
      contentProvider,
      contentFields,
      detailStrategy: 'eager',
    });

    const item = await provider.getOne('1');
    expect(item.title).toBe('Doc');
    expect(item.attachment).toBe('actual-bytes');
    // NOT a ContentRef — actual content
    expect(isContentRef(item.attachment)).toBe(false);
  });

  it('falls back to reference when content not found in eager mode', async () => {
    const { metadataProvider, contentProvider } = createProviders(
      [{ id: '1', title: 'Doc' }],
      [], // No content
    );
    const provider = createBifurcatedProvider<Doc>({
      metadataProvider,
      contentProvider,
      contentFields,
      detailStrategy: 'eager',
    });

    const item = await provider.getOne('1');
    expect(item.title).toBe('Doc');
    // Falls back to ContentRef
    expect(isContentRef(item.attachment)).toBe(true);
  });
});

// ============================================================================
// URL seam: async toContentRef + getUrl
//
// The reason this exists: a browser consuming media (<video src>, <img src>)
// needs a URL, not bytes. getContent() returns bytes, which defeats HTTP range
// requests (so: no streaming, no seeking) and holds the whole file in memory.
// A ContentRef carrying a `url` is the seam that stays the same whether the
// bytes sit behind our own backend today or in S3 tomorrow.
// ============================================================================

describe('URL seam', () => {
  // Presigning is inherently async — this is exactly the shape toContentRef
  // must support, and could not before.
  const signingRef = async (itemId: string, field: string) => {
    await Promise.resolve(); // stand in for a signing round-trip
    return {
      _tag: 'ContentRef' as const,
      field,
      itemId,
      url: `https://bucket.s3.example/${itemId}/${field}?sig=abc`,
    };
  };

  it('awaits an async toContentRef in getList', async () => {
    const { metadataProvider, contentProvider } = createProviders([
      { id: '1', title: 'A' },
      { id: '2', title: 'B' },
    ]);
    const provider = createBifurcatedProvider<Doc>({
      metadataProvider, contentProvider, contentFields,
      toContentRef: signingRef,
    });

    const { data } = await provider.getList({});
    // The regression this guards: without the await, every ref would be a
    // pending Promise and `.url` would read as undefined.
    for (const item of data) {
      expect(isContentRef(item.attachment)).toBe(true);
      expect((item.attachment as any).url).toContain('s3.example');
    }
    expect((data[0].attachment as any).url).toContain('/1/attachment');
  });

  it('awaits an async toContentRef in getOne', async () => {
    const { metadataProvider, contentProvider } = createProviders([{ id: '1', title: 'A' }]);
    const provider = createBifurcatedProvider<Doc>({
      metadataProvider, contentProvider, contentFields,
      toContentRef: signingRef,
    });

    const item = await provider.getOne('1');
    expect((item.attachment as any).url).toBe(
      'https://bucket.s3.example/1/attachment?sig=abc',
    );
  });

  it('getUrl resolves the URL from toContentRef', async () => {
    const { metadataProvider, contentProvider } = createProviders([{ id: '1', title: 'A' }]);
    const provider = createBifurcatedProvider<Doc>({
      metadataProvider, contentProvider, contentFields,
      toContentRef: signingRef,
    });

    expect(await provider.getUrl!('1', 'attachment')).toBe(
      'https://bucket.s3.example/1/attachment?sig=abc',
    );
  });

  it('getUrl prefers the content provider when it can answer', async () => {
    const { metadataProvider, contentProvider } = createProviders([{ id: '1', title: 'A' }]);
    // A content provider that knows where its own bytes live is authoritative.
    (contentProvider as any).getUrl = async (id: string, field: string) =>
      `https://cdn.example/${id}/${field}`;

    const provider = createBifurcatedProvider<Doc>({
      metadataProvider, contentProvider, contentFields,
      toContentRef: signingRef, // should NOT win
    });

    expect(await provider.getUrl!('1', 'attachment')).toBe('https://cdn.example/1/attachment');
  });

  it('getUrl returns null when no URL is obtainable (caller falls back to getContent)', async () => {
    const { metadataProvider, contentProvider } = createProviders([{ id: '1', title: 'A' }]);
    // Default toContentRef builds a bare ref with no `url`.
    const provider = createBifurcatedProvider<Doc>({
      metadataProvider, contentProvider, contentFields,
    });

    expect(await provider.getUrl!('1', 'attachment')).toBeNull();
  });

  it('getUrl rejects a non-content field', async () => {
    const { metadataProvider, contentProvider } = createProviders([{ id: '1', title: 'A' }]);
    const provider = createBifurcatedProvider<Doc>({
      metadataProvider, contentProvider, contentFields,
    });

    await expect(provider.getUrl!('1', 'title')).rejects.toThrow(/not a content field/);
  });

  it('setContent returns a resolved ref, not a pending promise', async () => {
    const { metadataProvider, contentProvider } = createProviders(
      [{ id: '1', title: 'A' }], [{ id: '1' }],
    );
    const provider = createBifurcatedProvider<Doc>({
      metadataProvider, contentProvider, contentFields,
      toContentRef: signingRef,
    });

    const ref = await provider.setContent!('1', 'attachment', 'bytes');
    expect(isContentRef(ref)).toBe(true);
    expect(ref.url).toContain('s3.example');
  });
});

describe('bulk operations: missing ids skipped, failures propagate', () => {
  it('a transient metadata error rejects updateMany/deleteMany instead of skipping silently', async () => {
    const { createInMemoryProvider } = await import('../src/in-memory.js');
    const { createBifurcatedProvider } = await import('../src/bifurcated-provider.js');
    const meta = createInMemoryProvider<any>([{ id: 'a', title: 'A' }]);
    const flaky = { ...meta, getList: () => Promise.reject(Object.assign(new Error('ECONNRESET'), { code: 'ECONNRESET' })) };
    const p = createBifurcatedProvider<any>({ metadataProvider: flaky as any, contentProvider: createInMemoryProvider<any>([]), contentFields: ['body'] });
    await expect(p.updateMany(['a'], { title: 'B' })).rejects.toThrow(/ECONNRESET/);
    await expect(p.deleteMany(['a'])).rejects.toThrow(/ECONNRESET/);
  });
});

describe('bulk operations against a metadata provider that caps its page size', () => {
  it('updateMany and deleteMany reach every existing id (the id lookup pages)', async () => {
    const rows = Array.from({ length: 7 }, (_, i) => ({ id: `m${i}`, title: `T${i}` }));
    const inner = createInMemoryProvider<any>(rows);
    const capped = {
      ...inner,
      getList: (params: any) => inner.getList({ ...params, pagination: params.pagination && { ...params.pagination, pageSize: Math.min(2, params.pagination.pageSize) } }),
    };
    const p = createBifurcatedProvider<any>({ metadataProvider: capped as any, contentProvider: createInMemoryProvider<any>([]), contentFields: ['body'] });
    const updated = await p.updateMany(rows.map((r) => r.id), { title: 'same' });
    expect(updated).toHaveLength(7);
    await p.deleteMany(rows.map((r) => r.id));
    expect((await inner.getList({})).total).toBe(0);
  });
});

// ============================================================================
// A content store that fails (#223, #183)
// ============================================================================

describe('BifurcatedProvider — a failure of the content store is never passed over', () => {
  const down = () => Object.assign(new Error('503 slow down'), { status: 503 });

  /** An item with content, over a content store whose `method` fails for `ids` (all by default). */
  function failing(method: 'getOne' | 'update' | 'delete' | 'create', ids?: string[], contents: any[] = [{ id: '1', attachment: 'old' }, { id: '2', attachment: 'old' }]) {
    const { metadataProvider, contentProvider } = createProviders([{ id: '1', title: 'A' }, { id: '2', title: 'B' }], contents);
    const state = { broken: true };
    const inner = contentProvider[method] as (...args: any[]) => Promise<any>;
    const broken = {
      ...contentProvider,
      [method]: (...args: any[]) => (state.broken && (!ids || ids.includes(String(args[0]))) ? Promise.reject(down()) : inner(...args)),
    };
    const make = (more = {}) => createBifurcatedProvider<Doc>({ metadataProvider, contentProvider: broken, contentFields, ...more });
    return { metadataProvider, contentProvider, state, make };
  }

  it('update of content alone rejects with the store\'s own error', async () => {
    const { contentProvider, make } = failing('update');
    await expect(make().update('1', { attachment: 'new' })).rejects.toMatchObject({ message: '503 slow down', status: 503 });
    expect((await contentProvider.getOne('1')).attachment).toBe('old');
  });

  it('update of both says which half was written, and can be repeated', async () => {
    const { metadataProvider, contentProvider, state, make } = failing('update');
    const provider = make();
    const error = await provider.update('1', { title: 'A2', attachment: 'new' }).then(() => undefined, (e: Error) => e);
    expect(error).toMatchObject({ message: 'Item 1: the content (attachment) was not updated, the other fields were: 503 slow down', status: 503, cause: { status: 503 } });
    expect((await metadataProvider.getOne('1')).title).toBe('A2');
    state.broken = false;
    expect(await provider.update('1', { title: 'A2', attachment: 'new' })).toMatchObject({ id: '1', title: 'A2' });
    expect((await contentProvider.getOne('1')).attachment).toBe('new');
  });

  it('update keeps the old content when the metadata store refuses', async () => {
    const { metadataProvider, contentProvider } = createProviders([{ id: '1', title: 'A' }], [{ id: '1', attachment: 'old' }]);
    const refusing = { ...metadataProvider, update: () => Promise.reject(Object.assign(new Error('no title'), { status: 422 })) };
    const provider = createBifurcatedProvider<Doc>({ metadataProvider: refusing, contentProvider, contentFields });
    await expect(provider.update('1', { title: '', attachment: 'new' })).rejects.toMatchObject({ message: 'no title', status: 422 });
    expect((await contentProvider.getOne('1')).attachment).toBe('old');
  });

  it('a first write that fails everywhere rejects', async () => {
    const { make } = failing('create', undefined, []);
    await expect(make().update('1', { attachment: 'new' })).rejects.toMatchObject({ status: 503 });
    await expect(make().setContent!('1', 'attachment', 'new')).rejects.toMatchObject({ status: 503 });
  });

  it('delete rejects and keeps the item, so it can be repeated', async () => {
    const { metadataProvider, contentProvider, state, make } = failing('delete');
    const provider = make();
    await expect(provider.delete('1')).rejects.toMatchObject({ status: 503 });
    expect((await metadataProvider.getOne('1')).title).toBe('A');
    state.broken = false;
    await provider.delete('1');
    await expect(metadataProvider.getOne('1')).rejects.toMatchObject({ name: 'NotFound' });
    await expect(contentProvider.getOne('1')).rejects.toMatchObject({ name: 'NotFound' });
  });

  it('updateMany and deleteMany reject once every item was tried', async () => {
    const u = failing('update', ['1']);
    await expect(u.make().updateMany(['1', '2'], { attachment: 'new' })).rejects.toMatchObject({ status: 503 });
    expect((await u.contentProvider.getOne('2')).attachment).toBe('new');
    const d = failing('delete', ['1']);
    await expect(d.make().deleteMany(['1', '2'])).rejects.toMatchObject({ status: 503 });
    expect((await d.metadataProvider.getList({})).data.map((r) => r.id)).toEqual(['1']);
  });

  it('an eager getOne rejects when the content cannot be read', async () => {
    const { make } = failing('getOne');
    await expect(make({ detailStrategy: 'eager' }).getOne('1')).rejects.toMatchObject({ status: 503 });
  });

  it('update and setContent give content to an item that had none', async () => {
    const { metadataProvider, contentProvider } = createProviders([{ id: '1', title: 'A' }, { id: '2', title: 'B' }]);
    const provider = createBifurcatedProvider<Doc>({ metadataProvider, contentProvider, contentFields });
    await provider.update('1', { attachment: 'one' });
    await provider.setContent!('2', 'attachment', 'two', { ifAbsent: true });
    expect(await provider.getContent!('1', 'attachment')).toBe('one');
    expect(await provider.getContent!('2', 'attachment')).toBe('two');
  });

  it('gives no content to an item that does not exist', async () => {
    const { metadataProvider, contentProvider } = createProviders();
    const provider = createBifurcatedProvider<Doc>({ metadataProvider, contentProvider, contentFields });
    await expect(provider.update('9', { attachment: 'x' })).rejects.toMatchObject({ name: 'NotFound' });
    await expect(provider.setContent!('9', 'attachment', 'x')).rejects.toMatchObject({ name: 'NotFound' });
    expect((await contentProvider.getList({})).total).toBe(0);
  });

  it('update writes no content when the item is gone, also to a store that takes content of any id', async () => {
    const { metadataProvider } = createProviders();
    const written: string[] = [];
    const blobs = { ...createInMemoryProvider<Record<string, any>>([]), update: async (id: string) => (written.push(id), { id }) };
    const provider = createBifurcatedProvider<Doc>({ metadataProvider, contentProvider: blobs, contentFields });
    await expect(provider.update('9', { attachment: 'x' })).rejects.toMatchObject({ name: 'NotFound' });
    expect(written).toEqual([]);
  });

  /** A store of bytes per item and field: it takes any id, and writes one field after the other. */
  function blobStore(failOn?: string) {
    const blobs = new Map<string, any>();
    const put = async (id: string, data: Record<string, any>) => {
      for (const [field, value] of Object.entries(data)) {
        if (field === 'id') continue;
        if (field === failOn) throw down();
        blobs.set(`${id}/${field}`, value);
      }
      return { id, ...data };
    };
    const drop = async (id: string) => [...blobs.keys()].filter((k) => k.startsWith(`${id}/`)).forEach((k) => blobs.delete(k));
    const store = { ...createInMemoryProvider<Record<string, any>>([]), create: (d: any) => put(d.id, d), update: put, delete: drop };
    return { blobs, store: store as unknown as DataProvider<Record<string, any>> };
  }

  it('setContent writes nothing for a missing item, also to a store that takes content of any id', async () => {
    const { metadataProvider } = createProviders();
    const { blobs, store } = blobStore();
    const provider = createBifurcatedProvider<Doc>({ metadataProvider, contentProvider: store, contentFields });
    await expect(provider.setContent!('9', 'attachment', 'ghost')).rejects.toMatchObject({ name: 'NotFound' });
    expect([...blobs]).toEqual([]);
    blobs.set('9/attachment', 'left over');
    await expect(provider.setContent!('9', 'attachment', 'ghost', { ifAbsent: true })).rejects.toMatchObject({ name: 'NotFound' });
  });

  it('a create that fails halfway through its content leaves none of it', async () => {
    const { metadataProvider } = createProviders();
    const { blobs, store } = blobStore('b');
    const provider = createBifurcatedProvider<any>({ metadataProvider, contentProvider: store, contentFields: ['a', 'b'] });
    await expect(provider.create({ id: 'x', a: '1', b: '2' })).rejects.toMatchObject({ status: 503 });
    expect([...blobs]).toEqual([]);
    expect((await metadataProvider.getList({})).total).toBe(0);
  });

  it('a create replaces the content that a failed one left, and none of it is kept (#258)', async () => {
    const { metadataProvider, contentProvider } = createProviders();
    const { create, delete: remove } = contentProvider;
    const provider = createBifurcatedProvider<any>({ metadataProvider, contentProvider, contentFields: ['attachment', 'cover'] });
    // The write is done, its answer is lost, and the store is down for the undo.
    contentProvider.create = async (data) => { await create(data); throw down(); };
    contentProvider.delete = () => Promise.reject(down());
    await expect(provider.create({ id: 'x', attachment: 'old', cover: 'old' })).rejects.toThrow(/could not be deleted again: its content/);
    expect((await metadataProvider.getList({})).total).toBe(0);
    expect(await contentProvider.getOne('x')).toMatchObject({ attachment: 'old' });
    Object.assign(contentProvider, { create, delete: remove });
    await provider.create({ id: 'x', attachment: 'new' });
    expect(await contentProvider.getOne('x')).toEqual({ id: 'x', attachment: 'new' });
  });

  it('a create that the content store refuses is sent once (#258)', async () => {
    const { metadataProvider } = createProviders();
    const { blobs, store } = blobStore();
    let sent = 0;
    const refusing = { ...store, create: async () => { sent += 1; throw Object.assign(new Error('413 too large'), { status: 413 }); } };
    const provider = createBifurcatedProvider<any>({ metadataProvider, contentProvider: refusing, contentFields });
    await expect(provider.create({ id: 'x', attachment: 'big' })).rejects.toMatchObject({ status: 413 });
    expect([sent, blobs.size, (await metadataProvider.getList({})).total]).toEqual([1, 0, 0]);
  });

  it('a create that cannot be taken back says so', async () => {
    const { metadataProvider } = createProviders();
    const { store } = blobStore('attachment');
    const stuck = { ...metadataProvider, delete: () => Promise.reject(new Error('read-only now')) };
    const provider = createBifurcatedProvider<Doc>({ metadataProvider: stuck, contentProvider: store, contentFields });
    const error = await provider.create({ id: 'x', title: 'X', attachment: '1' }).then(() => undefined, (e: Error) => e);
    expect(error?.message).toBe('Item x was not created: 503 slow down. What was already written could not be deleted again: the item.');
    expect(error?.cause).toMatchObject({ status: 503 });
  });

  it('an item written back as it was read keeps its content, and gets none if it had none', async () => {
    const { metadataProvider, contentProvider } = createProviders([{ id: '1', title: 'A' }, { id: '2', title: 'B' }], [{ id: '1', attachment: 'old' }]);
    const provider = createBifurcatedProvider<any>({ metadataProvider, contentProvider, contentFields });
    for (const id of ['1', '2']) await provider.update(id, { ...(await provider.getOne(id)), title: 'New' });
    expect(await provider.getContent!('1', 'attachment')).toBe('old');
    expect(await provider.headContent!('2', 'attachment')).toBeNull();
    await provider.setContent!('1', 'attachment', (await provider.getOne('1')).attachment);
    expect(await provider.getContent!('1', 'attachment')).toBe('old');
    expect((await metadataProvider.getOne('1')).title).toBe('New');
  });

  it('knows its own reference from a generator that names items in its own way', async () => {
    const { metadataProvider, contentProvider } = createProviders([{ id: '1', title: 'A' }], [{ id: '1', attachment: 'old' }]);
    const toContentRef = async (id: string, field: string) => ({ _tag: 'ContentRef' as const, field, itemId: `docs/${id}` });
    const provider = createBifurcatedProvider<any>({ metadataProvider, contentProvider, contentFields, toContentRef });
    await provider.update('1', { ...(await provider.getOne('1')), title: 'New' });
    expect(await provider.getContent!('1', 'attachment')).toBe('old');
  });

  it('refuses a reference that is not the item\'s own, before writing anything', async () => {
    const { metadataProvider, contentProvider } = createProviders([{ id: '1', title: 'A' }, { id: '2', title: 'B' }], [{ id: '1', attachment: 'old' }]);
    const provider = createBifurcatedProvider<any>({ metadataProvider, contentProvider, contentFields });
    const one = await provider.getOne('1');
    await expect(provider.create({ ...one, id: '3' })).rejects.toThrow("Read it with getContent('1', 'attachment') first");
    await expect(provider.update('2', { title: 'New', attachment: one.attachment })).rejects.toThrow(TypeError);
    await expect(provider.setContent!('2', 'attachment', one.attachment)).rejects.toThrow(TypeError);
    expect((await metadataProvider.getList({})).data.map((d) => d.title)).toEqual(['A', 'B']);
    expect((await contentProvider.getList({})).total).toBe(1);
  });

  it('two first writes at once both land', async () => {
    const { metadataProvider, contentProvider } = createProviders([{ id: '1', title: 'A' }]);
    const provider = createBifurcatedProvider<any>({ metadataProvider, contentProvider, contentFields: ['a', 'b'] });
    await Promise.all([provider.setContent!('1', 'a', 'x'), provider.setContent!('1', 'b', 'y')]);
    expect(await contentProvider.getOne('1')).toMatchObject({ a: 'x', b: 'y' });
  });

  it('an eager getOne keeps a numeric id', async () => {
    const metadataProvider = createInMemoryProvider<Record<string, any>>([{ id: 1, title: 'A' }]);
    const provider = createBifurcatedProvider<any>({ metadataProvider, contentProvider: createInMemoryProvider<Record<string, any>>([]), contentFields, detailStrategy: 'eager' });
    await provider.update('1', { attachment: 'x' });
    expect(await provider.getOne('1')).toMatchObject({ id: 1, attachment: 'x' });
  });

  it('a cache over it serves nothing out of date after a write that failed in part', async () => {
    const writes: Record<string, (tier: DataProvider<any>) => Promise<unknown>> = {
      update: (tier) => tier.update('1', { title: 'New', attachment: 'new' }),
      updateMany: (tier) => tier.updateMany(['1', '2'], { title: 'New', attachment: 'new' }),
      deleteMany: (tier) => tier.deleteMany(['1', '2']),
    };
    for (const [name, write] of Object.entries(writes)) {
      const { metadataProvider, make } = failing(name === 'deleteMany' ? 'delete' : 'update', ['1']);
      let offline = false;
      const reads = make();
      const cold = { ...reads, getOne: (id: string) => (offline ? Promise.reject(down()) : reads.getOne(id)), getList: (p: any) => (offline ? Promise.reject(down()) : reads.getList(p)) };
      const tier = createTieredProvider<any>({ hot: createInMemoryProvider<any>([]), cold, residency: createInMemoryProvider<any>([]) } as any);
      for (const id of ['1', '2']) await tier.getOne(id);
      offline = true;
      await expect(write(tier)).rejects.toMatchObject({ status: 503 });
      expect((await tier.cached()).length, name).toBe(2); // no answer: kept, to be read offline
      offline = false;
      await expect(write(tier)).rejects.toMatchObject({ status: 503 });
      const stored = new Map((await metadataProvider.getList({})).data.map((d) => [d.id, d.title]));
      for (const id of ['1', '2']) {
        const shown = await tier.getOne(id).then((d) => d.title, () => undefined);
        expect(shown, `${name} ${id}`).toBe(stored.get(id));
      }
    }
  });
});

describe('a delete the metadata store refuses', () => {
  it('says that the content is gone, with the status of the refusal; a missing item stays NotFound', async () => {
    const metadataProvider = createInMemoryProvider<any>([{ id: '1', title: 'A' }]);
    const contentProvider = createInMemoryProvider<any>([{ id: '1', body: 'text' }]);
    const docs = createBifurcatedProvider<any>({ metadataProvider, contentProvider, contentFields: ['body'] });
    await expect(docs.delete('nope')).rejects.toMatchObject({ name: 'NotFound' });
    metadataProvider.delete = async () => { throw Object.assign(new Error('forbidden'), { status: 403 }); };
    await expect(docs.delete('1')).rejects.toMatchObject({ message: 'Item 1 was not deleted, but any content it had was: forbidden', status: 403 });
  });

  it.each([
    ['holds no such item', (id: string) => Promise.reject(new NotFound(id)), { name: 'NotFound' }],
    ['answers null for it', () => Promise.resolve(null), { name: 'NotFound' }],
    ['cannot be read', () => Promise.reject(Object.assign(new Error('503 slow down'), { status: 503 })), { message: '503 slow down', status: 503 }],
  ])('leaves the content when the metadata store %s (#265)', async (_when, answer, error) => {
    const metadataProvider = { ...createInMemoryProvider<any>([]), getOne: answer as any, delete: answer as any };
    // The content store is shared: what it holds under this id is another provider's.
    const contentProvider = createInMemoryProvider<any>([{ id: '1', body: 'text' }]);
    const docs = createBifurcatedProvider<any>({ metadataProvider, contentProvider, contentFields: ['body'] });
    await expect(docs.delete('1')).rejects.toMatchObject(error);
    expect(await contentProvider.getOne('1')).toEqual({ id: '1', body: 'text' });
  });

  it('leaves the content when a cache outside still has an item that the store no longer has, or cannot read (#265)', async () => {
    const rows = createInMemoryProvider<any>([{ id: '1', title: 'A' }]);
    const contentProvider = createInMemoryProvider<any>([{ id: '1', body: 'text' }]);
    const { getOne } = rows;
    const cold = createBifurcatedProvider<any>({ metadataProvider: rows, contentProvider, contentFields: ['body'] });
    const docs = createTieredProvider<any>({ hot: createInMemoryProvider<any>([]), cold });
    await docs.getOne('1'); // now cached
    for (const error of [Object.assign(new Error('503 slow down'), { status: 503 }), new NotFound('1')]) {
      rows.getOne = () => Promise.reject(error);
      await expect(docs.delete('1')).rejects.toBe(error);
      expect(await contentProvider.getOne('1')).toEqual({ id: '1', body: 'text' });
    }
    rows.getOne = getOne;
    await docs.delete('1');
    expect([(await rows.getList({})).total, (await contentProvider.getList({})).total]).toEqual([0, 0]);
  });

  it('is not begun when the metadata store keeps its items: a Trash that came with a sign-in, a read-only store', async () => {
    const make = () => ({
      metadataProvider: createInMemoryProvider<any>([{ id: '1', title: 'A' }]),
      contentProvider: createInMemoryProvider<any>([{ id: '1', body: 'text' }]),
      contentFields: ['body'],
    });
    for (const [change, says] of [[{ softDelete: true }, /Put the Trash outside/], [{ canDelete: false }, /content is kept/]] as const) {
      const parts = make();
      const { getCapabilities } = parts.metadataProvider;
      const docs = createBifurcatedProvider<any>(parts);
      parts.metadataProvider.getCapabilities = () => ({ ...getCapabilities!(), ...change });
      await expect(docs.delete('1')).rejects.toThrow(says);
      await expect(docs.deleteMany(['1'])).rejects.toThrow(says);
      expect(await docs.getContent!('1', 'body')).toBe('text');
    }
  });

  it('a metadata store that cannot say yet what it does can be wrapped, and deletes once it can say', async () => {
    const metadataProvider = createInMemoryProvider<any>([{ id: '1', title: 'A' }]);
    const contentProvider = createInMemoryProvider<any>([{ id: '1', body: 'text' }]);
    const { getCapabilities } = metadataProvider;
    metadataProvider.getCapabilities = () => { throw new Error('not connected'); };
    const docs = createBifurcatedProvider<any>({ metadataProvider, contentProvider, contentFields: ['body'] });
    await expect(docs.delete('1')).rejects.toThrow('not connected');
    expect(await docs.getContent!('1', 'body')).toBe('text');
    metadataProvider.getCapabilities = getCapabilities;
    await docs.delete('1');
    expect((await metadataProvider.getList({})).total).toBe(0);
  });
});

// ============================================================================
// What a write answers, and references written back (#243, #227)
// ============================================================================

describe('the answer to a write is the item as getOne gives it (#243)', () => {
  for (const detailStrategy of ['reference', 'eager'] as const) {
    it(`create, update and updateMany, with the ${detailStrategy} strategy`, async () => {
      const provider = createBifurcatedProvider<any>({ ...createProviders(), contentFields: ['attachment', 'cover'], detailStrategy });
      const writes: Record<string, () => Promise<any>> = {
        'create without content': () => provider.create({ id: '1', title: 'A' }),
        'update of the title, no content': () => provider.update('1', { title: 'B' }),
        'a first content': () => provider.update('1', { attachment: 'x' }),
        'create with some content': () => provider.create({ id: '2', title: 'A', attachment: 'x' }),
        'create with all content': () => provider.create({ id: '3', title: 'A', attachment: 'x', cover: 'y' }),
        'update of the title': () => provider.update('3', { title: 'B' }),
        'update of all content': () => provider.update('3', { attachment: 'x2', cover: 'y2' }),
        updateMany: () => provider.updateMany(['3'], { title: 'C' }).then(([item]) => item),
      };
      for (const [name, write] of Object.entries(writes)) {
        const answer = await write();
        expect(answer, name).toEqual(await provider.getOne(answer.id));
        expect(answer.attachment, name).toBeDefined();
      }
    });
  }

  it('a cache that keeps the answer has the reference', async () => {
    const cold = createBifurcatedProvider<any>({ ...createProviders(), contentFields });
    const tier = createTieredProvider<any>({ hot: createInMemoryProvider<any>([]), cold, residency: createInMemoryProvider<any>([]) } as any);
    await tier.create({ id: '1', title: 'A', attachment: 'x' });
    expect(isContentRef((await tier.getOne('1')).attachment)).toBe(true);
    await tier.update('1', { title: 'B' });
    expect(isContentRef((await tier.getOne('1')).attachment)).toBe(true);
  });

  it('a done write is not rejected because its reference or its content cannot be had', async () => {
    const providers = createProviders([{ id: '1', title: 'A' }], [{ id: '1', attachment: 'old' }]);
    const signer = async () => { throw new Error('signer is down'); };
    const signed = createBifurcatedProvider<any>({ ...providers, contentFields, toContentRef: signer });
    const made = await signed.create({ id: '2', title: 'B', attachment: 'x' });
    expect(made).toMatchObject({ id: '2', title: 'B', attachment: { _tag: 'ContentRef', itemId: '2', field: 'attachment' } });
    expect(await signed.update('1', { title: 'New' })).toMatchObject({ title: 'New' });

    const unreadable = { ...providers.contentProvider, getOne: async () => { throw Object.assign(new Error('503'), { status: 503 }); } };
    const eager = createBifurcatedProvider<any>({ ...providers, contentProvider: unreadable, contentFields, detailStrategy: 'eager' });
    const answer = await eager.update('1', { title: 'Newer' });
    expect(answer.title).toBe('Newer');
    expect(isContentRef(answer.attachment)).toBe(true);
  });
});

describe('what the metadata store answers to a write', () => {
  for (const detailStrategy of ['reference', 'eager'] as const) {
    it(`may be part of the row, or nothing: the id is the one that was asked for (${detailStrategy})`, async () => {
      const base = createProviders([{ id: '1', title: 'A' }], [{ id: '1', attachment: 'x' }, { id: 'undefined', attachment: 'not mine' }]);
      const answering = (reply: unknown) => createBifurcatedProvider<any>({
        ...base,
        metadataProvider: { ...base.metadataProvider, update: async (id: string, data: any) => { await base.metadataProvider.update(id, data); return reply as any; } },
        contentFields,
        detailStrategy,
      });
      const part = await answering({ title: 'B' }).update('1', { title: 'B' });
      if (detailStrategy === 'eager') expect(part.attachment).toBe('x');
      else expect(part.attachment).toMatchObject({ itemId: '1', field: 'attachment' });
      expect(await answering(undefined).update('1', { title: 'C' })).toBeUndefined();
      expect((await base.metadataProvider.getOne('1')).title).toBe('C');
    });
  }

  it('a create that does not repeat the id stores the content under the one given, or says that it cannot', async () => {
    const base = createProviders([], []);
    const metadataProvider = { ...base.metadataProvider, create: async (data: any) => { const { id: _, ...row } = await base.metadataProvider.create(data); return row; } };
    const provider = createBifurcatedProvider<any>({ ...base, metadataProvider, contentFields });
    expect((await provider.create({ id: '7', title: 'A', attachment: 'x' })).attachment).toMatchObject({ itemId: '7' });
    expect(await provider.getContent!('7', 'attachment')).toBe('x');
    await expect(provider.create({ title: 'B', attachment: 'x' })).rejects.toThrow(/did not say its id/);
  });

  it('a read answered with nothing is a missing item, and a numeric id reaches the generator as text', async () => {
    const base = createProviders([{ id: 1, title: 'A' }]);
    const asked: unknown[] = [];
    const toContentRef = (itemId: string, field: string) => { asked.push(itemId); return { _tag: 'ContentRef' as const, itemId, field }; };
    for (const detailStrategy of ['reference', 'eager'] as const) {
      const metadataProvider = { ...base.metadataProvider, getOne: async (id: any) => (await base.metadataProvider.getList({})).data.find((row) => row.id === id) as any };
      const provider = createBifurcatedProvider<any>({ ...base, metadataProvider, contentFields, detailStrategy, toContentRef });
      await expect(provider.getOne('gone')).rejects.toMatchObject({ name: 'NotFound' });
      await provider.getOne(1 as any);
    }
    expect(new Set(asked)).toEqual(new Set(['1']));
  });

  it('an item asked for by another form of its id has references that name its own', async () => {
    const base = createProviders([{ id: '42', title: 'A' }], [{ id: '42', attachment: 'x' }]);
    const metadataProvider = { ...base.metadataProvider, getOne: (id: string) => base.metadataProvider.getOne(id === 'me' ? '42' : id) };
    const provider = createBifurcatedProvider<any>({ ...base, metadataProvider, contentFields });
    const mine = await provider.getOne('me');
    expect(mine.attachment.itemId).toBe('42');
    expect(await provider.update(mine.id, { ...mine, title: 'B' })).toMatchObject({ title: 'B' });
  });

  it('a create that says no id at all answers without references', async () => {
    const base = createProviders([], []);
    const provider = createBifurcatedProvider<any>({ ...base, metadataProvider: { ...base.metadataProvider, create: async () => ({ title: 'A' }) }, contentFields });
    expect(await provider.create({ title: 'A' })).toEqual({ title: 'A' });
  });

  it('an eager read of a row that does not repeat its id gives its content', async () => {
    const base = createProviders([{ id: '1', title: 'A' }], [{ id: '1', attachment: 'x' }]);
    const metadataProvider = { ...base.metadataProvider, getOne: async (id: string) => { const { id: _, ...row } = await base.metadataProvider.getOne(id); return row; } };
    const provider = createBifurcatedProvider<any>({ ...base, metadataProvider, contentFields, detailStrategy: 'eager' });
    expect((await provider.getOne('1')).attachment).toBe('x');
  });

  it('an eager answer holds what the content store gives, not what was written', async () => {
    const base = createProviders([{ id: '1', title: 'A' }], [{ id: '1', attachment: 'x' }]);
    const bytes = { ...base.contentProvider, getOne: async (id: string) => ({ ...(await base.contentProvider.getOne(id)), attachment: new Uint8Array([120]) }) };
    const provider = createBifurcatedProvider<any>({ ...base, contentProvider: bytes, contentFields, detailStrategy: 'eager' });
    expect((await provider.update('1', { attachment: 'x' })).attachment).toEqual(new Uint8Array([120]));
  });
});

describe('references written back (#227)', () => {
  it('a name the generator has since given to another item is refused', async () => {
    const providers = createProviders([{ id: '1', title: 'A' }, { id: '2', title: 'B' }], [{ id: '1', attachment: 'one' }]);
    let holder = '1';
    const toContentRef = (id: string, field: string) => ({ _tag: 'ContentRef' as const, field, itemId: id === holder ? 'slot' : `free-${id}` });
    const provider = createBifurcatedProvider<any>({ ...providers, contentFields, toContentRef });
    await provider.getOne('1');
    holder = '2';
    const two = await provider.getOne('2');
    await expect(provider.update('1', { title: 'New', attachment: two.attachment })).rejects.toThrow(TypeError);
    expect((await providers.metadataProvider.getOne('1')).title).toBe('A');
  });

  it('updateMany refuses a reference of one of the items before it writes any', async () => {
    const providers = createProviders([{ id: '1', title: 'A' }, { id: '2', title: 'B' }], [{ id: '1', attachment: 'old' }]);
    const provider = createBifurcatedProvider<any>({ ...providers, contentFields });
    const one = await provider.getOne('1');
    await expect(provider.updateMany(['1', '2'], { title: 'New', attachment: one.attachment })).rejects.toThrow(TypeError);
    expect((await providers.metadataProvider.getList({})).data.map((d) => d.title)).toEqual(['A', 'B']);
    // Missing items do not count: they are skipped.
    await provider.updateMany(['1', 'gone'], { title: 'New', attachment: one.attachment });
    expect((await provider.getOne('1')).title).toBe('New');
  });

  it('a save that sends an item back needs no reference to be made, also from a generator with its own names', async () => {
    const providers = createProviders([{ id: '1', title: 'A' }, { id: '2', title: 'B' }], [{ id: '1', attachment: 'old' }]);
    let isDown = false;
    const toContentRef = async (id: string, field: string) => {
      if (isDown) throw new Error('signer is down');
      return { _tag: 'ContentRef' as const, field, itemId: `docs/${id}` };
    };
    const provider = createBifurcatedProvider<any>({ ...providers, contentFields, toContentRef });
    const [one, two] = await Promise.all([provider.getOne('1'), provider.getOne('2')]);
    isDown = true;
    await provider.update('1', { ...one, title: 'New' });
    expect((await providers.metadataProvider.getOne('1')).title).toBe('New');
    expect(await provider.getContent!('1', 'attachment')).toBe('old');
    // One it does not know is still asked for, and another item's is not taken for its own.
    await expect(provider.update('1', { attachment: two.attachment })).rejects.toThrow('signer is down');
    isDown = false;
    await expect(provider.update('1', { attachment: two.attachment })).rejects.toThrow(TypeError);
  });
});
