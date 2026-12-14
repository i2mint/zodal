/** A typed "no such item" (zodal#168). */
import { describe, it, expect } from 'vitest';
import { NotFound, isNotFound, createInMemoryProvider, withTrash, createTieredProvider } from '../src/index.js';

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

  it('a tiered provider never serves a stale copy of an item the remote no longer has', async () => {
    const cold = createInMemoryProvider([{ id: '1', name: 'a' }], { idField: 'id' });
    const hot = createInMemoryProvider<{ id: string; name: string }>([], { idField: 'id' });
    const tiered = createTieredProvider({ hot, cold, isFresh: () => false });
    await tiered.getOne('1'); // cached
    await cold.delete('1'); // deleted remotely
    await expect(tiered.getOne('1')).rejects.toSatisfy(isNotFound);
    await expect(hot.getOne('1')).rejects.toSatisfy(isNotFound); // the copy was dropped
  });
});
