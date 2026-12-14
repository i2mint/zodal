/** A typed "no such item" (zodal#168). */
import { describe, it, expect } from 'vitest';
import { NotFound, isNotFound, createInMemoryProvider, withTrash, createTieredProvider, createAuthAwareProvider } from '../src/index.js';
import type { DataProvider } from '../src/index.js';
import { isMissingItem } from '../src/not-found.js';

describe('NotFound', () => {
  it('names the id, and is recognised across package copies by name', () => {
    const e = new NotFound('a/b', 'it is in the Trash');
    expect(e.id).toBe('a/b');
    expect(e.message).toBe('Item not found: a/b (it is in the Trash)');
    expect(isNotFound(e)).toBe(true);
    expect(isNotFound(Object.assign(new Error('x'), { name: 'NotFound' }))).toBe(true);
    expect(isNotFound(new Error('Item not found: a'))).toBe(false);
    expect(isNotFound(null)).toBe(false);
  });

  it('the in-memory provider rejects getOne, getVersioned, update and delete of a missing id with it', async () => {
    const p = createInMemoryProvider([{ id: '1' }], { idField: 'id' });
    for (const call of [() => p.getOne('x'), () => p.getVersioned!('x'), () => p.update('x', {}), () => p.delete('x')]) {
      await expect(call()).rejects.toSatisfy(isNotFound);
    }
  });

  it('a trashed item reads as NotFound through withTrash', async () => {
    const t = withTrash(createInMemoryProvider([{ id: '1' } as { id: string; deletedAt?: string | null }], { idField: 'id' }));
    await t.delete('1');
    await expect(t.getOne('1')).rejects.toSatisfy(isNotFound);
  });

  it('a tiered provider that re-reads (isFresh: false) never serves a copy of an item the remote no longer has', async () => {
    const cold = createInMemoryProvider([{ id: '1', name: 'a' }], { idField: 'id' });
    const hot = createInMemoryProvider<{ id: string; name: string }>([], { idField: 'id' });
    const tiered = createTieredProvider({ hot, cold, isFresh: () => false });
    await tiered.getOne('1'); // cached
    await cold.delete('1'); // deleted remotely
    await expect(tiered.getOne('1')).rejects.toSatisfy(isNotFound);
    await expect(hot.getOne('1')).rejects.toSatisfy(isNotFound); // the copy was dropped
  });

  it('withTrash: a trashed item is absent through getVersioned and update too', async () => {
    const t = withTrash(createInMemoryProvider([{ id: '1' } as { id: string; deletedAt?: string | null }], { idField: 'id' }));
    await t.delete('1');
    await expect(t.getVersioned!('1')).rejects.toSatisfy(isNotFound);
    await expect(t.update('1', {})).rejects.toSatisfy(isNotFound);
  });

  it('withTrash: a failed read is not "absent" (deleteMany and moveToTrash reject, nothing is reported trashed)', async () => {
    type Row = { id: string; deletedAt?: string | null };
    const inner = createInMemoryProvider<Row>([{ id: '1' }, { id: '2' }], { idField: 'id' });
    const flaky: DataProvider<Row> = { ...inner, getOne: (id) => (id === '2' ? Promise.reject(Object.assign(new Error('unavailable'), { status: 503 })) : inner.getOne(id)) };
    const t = withTrash(flaky);
    await expect(t.deleteMany(['1', '2'])).rejects.toThrow('unavailable');
    await expect(t.moveToTrash(['2'])).rejects.toThrow('unavailable');
  });

  it('a tiered provider (default freshness) drops its copy when the remote says an update or delete target is gone', async () => {
    for (const write of ['update', 'delete'] as const) {
      const cold = createInMemoryProvider([{ id: '1', name: 'a' }], { idField: 'id' });
      const hot = createInMemoryProvider<{ id: string; name: string }>([], { idField: 'id' });
      const tiered = createTieredProvider({ hot, cold });
      await tiered.getOne('1'); // cached
      await cold.delete('1'); // deleted remotely
      const call = write === 'update' ? tiered.update('1', { name: 'b' }) : tiered.delete('1');
      await expect(call).rejects.toSatisfy(isNotFound);
      await expect(tiered.getOne('1')).rejects.toSatisfy(isNotFound);
    }
  });

  it('auth-aware upsert creates only when the read said "missing", never after a failed read', async () => {
    const inner = createInMemoryProvider<{ id: string; name: string }>([], { idField: 'id' });
    let created = 0;
    const offline: DataProvider<{ id: string; name: string }> = {
      ...inner,
      upsert: undefined,
      getOne: () => Promise.reject(new TypeError('fetch failed')),
      create: (d) => { created++; return inner.create(d); },
    };
    const p = createAuthAwareProvider({ local: offline, remote: () => null });
    await expect(p.upsert!({ id: '1', name: 'a' })).rejects.toThrow('fetch failed');
    expect(created).toBe(0);
    const missing = createAuthAwareProvider({ local: { ...inner, upsert: undefined }, remote: () => null });
    await expect(missing.upsert!({ id: '2', name: 'b' })).resolves.toMatchObject({ id: '2' });
  });

  it('over an adapter not on NotFound yet, withTrash still skips a missing id, and upsert still creates', async () => {
    type Row = { id: string; name?: string; deletedAt?: string | null };
    const inner = createInMemoryProvider<Row>([{ id: '1' }], { idField: 'id' });
    const untyped: DataProvider<Row> = { ...inner, upsert: undefined, getOne: (id) => inner.getOne(id).catch(() => Promise.reject(new Error(`Item not found: ${id}`))) };
    const t = withTrash(untyped);
    await t.deleteMany(['1', 'gone']);
    await expect(t.getOne('1')).rejects.toThrow();
    const enoent: DataProvider<Row> = { ...inner, upsert: undefined, getOne: () => Promise.reject(Object.assign(new Error('ENOENT: no such file'), { code: 'ENOENT' })) };
    await expect(createAuthAwareProvider({ local: enoent, remote: () => null }).upsert!({ id: '7' })).resolves.toMatchObject({ id: '7' });
    let created = 0;
    const bucket: DataProvider<Row> = { ...inner, upsert: undefined, getOne: () => Promise.reject(new Error('Bucket not found: b')), create: (d) => { created++; return inner.create(d); } };
    await expect(createAuthAwareProvider({ local: bucket, remote: () => null }).upsert!({ id: '8' })).rejects.toThrow('Bucket');
    expect(created).toBe(0);
  });

  it('withTrash: updateMany skips a trashed id, as a missing one', async () => {
    const t = withTrash(createInMemoryProvider([{ id: '1', name: 'a' }, { id: '2', name: 'b' }] as { id: string; name: string; deletedAt?: string | null }[], { idField: 'id' }));
    await t.delete('1');
    await t.updateMany(['1', '2'], { name: 'z' });
    expect((await t.trashed.getOne('1')).name).toBe('a');
    expect((await t.getOne('2')).name).toBe('z');
  });

  it('isMissingItem: a missing item, never a failed read', () => {
    const cases: [unknown, boolean][] = [
      [new NotFound('1'), true],
      [Object.assign(new Error('x'), { status: 404 }), true],
      [Object.assign(new Error('ENOENT: no such file'), { code: 'ENOENT' }), true],
      [Object.assign(new Error('The specified key does not exist.'), { name: 'NoSuchKey' }), true],
      [new Error('Item not found: 1'), true],
      [Object.assign(new Error('The bucket does not exist'), { name: 'NoSuchBucket', $metadata: { httpStatusCode: 404 } }), false],
      [Object.assign(new Error('Item not found: 1'), { status: 500 }), false],
      [new Error('Bucket not found: b'), false],
      [new TypeError('fetch failed'), false],
      [null, false],
    ];
    for (const [error, missing] of cases) expect([error, isMissingItem(error)]).toEqual([error, missing]);
  });
});

