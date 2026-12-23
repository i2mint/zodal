/**
 * The saved-view store (i2mint/zodal#155): lifecycle (Modified, Save, Save as, Revert, a stale
 * shared write refused), overlays and provenance, system views from presets, the URL round trip,
 * and the migration from `createViewStateStore`'s saved views.
 */
import { describe, it, expect } from 'vitest';
import { z } from 'zod';
import { defineCollection, resolveView, splitViewOverlay } from '@zodal/core';
import type { View } from '@zodal/core';
import { createInMemoryProvider } from '@zodal/store';
import {
  ALL_VIEW_ID,
  StaleViewError,
  ViewUrlStateSchema,
  createViewStore,
  decodeViewUrlState,
  encodeViewUrlState,
  migrateSavedViews,
  systemViews,
} from '../src/state/views.js';
import type { StoredView, ViewStoreProvider } from '../src/state/views.js';

const Song = z.object({ id: z.string(), title: z.string(), genre: z.string(), plays: z.number() });
const songs = defineCollection(Song, {
  affordances: {
    defaultSort: { field: 'title', direction: 'asc' },
    filterPresets: [{ name: 'jazz', label: 'Jazz', filters: { genre: 'jazz' } }],
    views: ['table', 'grid'],
  },
} as never);
const byPlays = { kind: 'sort' as const, keys: [{ field: 'plays', desc: true }] };
const jazzRule = { rule: { filter: { field: 'genre', operator: 'eq' as const, value: 'jazz' } } };

const memory = (records: StoredView[] = []) => createInMemoryProvider<StoredView>(records.map((r) => ({ ...r })), { idField: 'id' });
/** The same storage without conditional writes: the store falls back to read-then-write. */
const plain = (p: ReturnType<typeof memory>): ViewStoreProvider => ({
  getList: (params) => p.getList(params),
  getOne: (id) => p.getOne(id),
  create: (item) => p.create(item),
  update: (id, patch) => p.update(id, patch),
  delete: (id) => p.delete(id),
});

describe('system views', () => {
  it('"All" then one per filter preset, membership only, over the default view', () => {
    const [all, jazz] = systemViews(songs);
    expect(all).toMatchObject({ id: ALL_VIEW_ID, scope: 'system', membership: {}, ordering: { kind: 'sort', keys: [{ field: 'title' }] } });
    expect(jazz).toMatchObject({ id: 'preset:jazz', name: 'Jazz', membership: jazzRule });
    expect(jazz!.ordering).toEqual(all!.ordering);
  });

  it('cannot be saved over, renamed or removed', async () => {
    const views = createViewStore(songs, memory());
    await views.hydrate();
    views.select('preset:jazz');
    views.edit({ ordering: byPlays });
    await expect(views.save()).rejects.toThrow(/system view/);
    await expect(views.remove('all')).rejects.toThrow(/system view/);
  });
});

describe('lifecycle: no autosave', () => {
  it('an edit marks Modified and writes nothing; Revert drops it', async () => {
    const provider = memory();
    const views = createViewStore(songs, provider);
    await views.hydrate();
    views.edit({ ordering: byPlays });
    expect(views.get().modified).toBe(true);
    expect((await provider.getList({})).data).toEqual([]);
    views.revert();
    expect(views.get().modified).toBe(false);
  });

  it('Modified is structural: the same view built another way is not modified', async () => {
    const views = createViewStore(songs, memory());
    await views.hydrate();
    views.edit((d) => ({ presentation: { ...d.presentation }, membership: { ...d.membership }, ...(d.ordering ? { ordering: { ...d.ordering } } : {}) }));
    expect(views.get().modified).toBe(false);
  });

  it('Save as stores a sparse overlay, shows the new view, and Save writes the next change', async () => {
    const provider = memory();
    const views = createViewStore(songs, provider);
    await views.hydrate();
    views.edit({ ordering: byPlays });
    const saved = await views.saveAs('Most played');
    expect(saved).toMatchObject({ id: 'most-played', scope: 'personal', version: 1, ordering: byPlays });
    expect(views.get()).toMatchObject({ activeId: 'most-played', modified: false });
    const stored = (await provider.getOne('most-played')) as StoredView;
    expect(stored.overlay).toEqual({ values: { ordering: byPlays }, unset: [] }); // only what differs from the default, whole

    views.edit({ membership: jazzRule.rule ? jazzRule : {} });
    expect(views.get().modified).toBe(true);
    const again = await views.save();
    expect(again.version).toBe(2);
    expect(views.get().modified).toBe(false);
    expect(((await provider.getOne('most-played')) as StoredView).version).toBe(2);
  });

  it('a saved filter keeps only the membership', async () => {
    const views = createViewStore(songs, memory());
    await views.hydrate();
    views.edit({ membership: jazzRule, ordering: byPlays });
    const filter = await views.saveAs('Jazz only', { kind: 'filter' });
    expect(filter.membership).toEqual(jazzRule);
    expect(filter.ordering).toEqual(systemViews(songs)[0]!.ordering);
  });

  for (const [name, wrap] of [['conditional writes', (p: ReturnType<typeof memory>) => p], ['read then write', plain]] as const) {
    it(`a stale shared write is refused, the draft kept and the stored view read back (${name})`, async () => {
      const shared: StoredView = { id: 'team', name: 'Team', scope: 'shared', version: 3, overlay: { values: { ordering: byPlays }, unset: [] } };
      const storage = memory([shared]);
      const views = createViewStore(songs, wrap(storage));
      await views.hydrate();
      views.select('team');
      views.edit({ membership: jazzRule });
      // Someone else saves the shared view meanwhile: a new name and a new order.
      const theirs = { kind: 'sort' as const, keys: [{ field: 'title', desc: true }] };
      await storage.update('team', { version: 4, name: 'Team (theirs)', overlay: { values: { ordering: theirs }, unset: [] } });
      const error = await views.save().catch((e) => e);
      expect(error).toBeInstanceOf(StaleViewError);
      expect(error).toMatchObject({ viewId: 'team', expected: 3, actual: 4 });
      // My change is kept, on top of their version (their order is not lost).
      expect(views.get().draft).toMatchObject({ membership: jazzRule, ordering: theirs });
      expect(views.get().views.find((v) => v.id === 'team')).toMatchObject({ name: 'Team (theirs)', version: 4 });
      // Saved again over the version now read, it goes through, with both changes.
      await expect(views.save()).resolves.toMatchObject({ version: 5, membership: jazzRule, ordering: theirs });
    });
  }

  it('remove keeps the views made over it looking the same', async () => {
    const shared: StoredView = { id: 'team', name: 'Team', scope: 'shared', version: 1, overlay: { values: { ordering: byPlays }, unset: [] } };
    const storage = memory([shared]);
    const views = createViewStore(songs, storage);
    await views.hydrate();
    views.select('team');
    views.edit({ membership: jazzRule });
    const mine = await views.saveAs('Mine'); // a personal tweak over the shared view
    await views.remove('team');
    const after = views.get().views.find((v) => v.id === 'mine')!;
    expect({ membership: after.membership, ordering: after.ordering }).toEqual({ membership: mine.membership, ordering: mine.ordering });
    expect(((await storage.getOne('mine')) as StoredView).base).toBeNull(); // cleared in storage, not left dangling
  });

  const team = (): StoredView => ({ id: 'team', name: 'Team', scope: 'shared', version: 1, overlay: { values: { ordering: byPlays }, unset: [] } });
  for (const [name, wrap] of [['conditional writes', (p: ReturnType<typeof memory>) => p], ['read then write', plain]] as const) {
    it(`remove refuses a view someone else changed since it was read, shows it, and goes through when asked again (${name})`, async () => {
      const storage = memory([team()]);
      const { remove, ...views } = createViewStore(songs, wrap(storage));
      await views.hydrate();
      await storage.update('team', { version: 2, name: 'Team (theirs)' });
      await expect(remove('team')).rejects.toMatchObject({ name: 'StaleViewError', expected: 1, actual: 2 });
      expect(views.get().views.find((v) => v.id === 'team')).toMatchObject({ name: 'Team (theirs)', version: 2 });
      expect(await remove('team')).toEqual({ rebased: [] });
      await expect(storage.getOne('team')).rejects.toThrow();
    });

    it(`a change that lands between the last check and the delete (${name})`, async () => {
      const storage = memory([team()]);
      const views = createViewStore(songs, wrap(storage));
      await views.hydrate();
      const list = storage.getList;
      storage.getList = async (params) => {
        const answer = await list(params);
        await storage.update('team', { version: 2 });
        return answer;
      };
      await expect(views.remove('team')).rejects.toMatchObject({ name: 'StaleViewError', actual: 2 });
      expect(await storage.getOne('team')).toMatchObject({ version: 2 });
    });

    it(`one already deleted elsewhere is removed without an error (${name})`, async () => {
      const storage = memory([team()]);
      const views = createViewStore(songs, wrap(storage));
      await views.hydrate();
      views.select('team');
      views.edit({ membership: jazzRule });
      await storage.delete('team');
      expect(await views.remove('team')).toEqual({ rebased: [] });
      expect(views.get()).toMatchObject({ activeId: ALL_VIEW_ID, modified: false });
    });
  }

  it('remove re-bases, and names, a view someone else made over it since the last read', async () => {
    const storage = memory([team()]);
    const views = createViewStore(songs, storage);
    await views.hydrate();
    await storage.create({ id: 'theirs', name: 'Theirs', scope: 'personal', version: 1, base: 'team', overlay: { values: { 'presentation.mode': 'grid' }, unset: [] } });
    expect(await views.remove('team')).toEqual({ rebased: ['theirs'] });
    expect(await storage.getOne('theirs')).toMatchObject({ base: null, overlay: { values: { ordering: byPlays, 'presentation.mode': 'grid' } } });
  });

  it('with conditional writes, a change that lands during the delete itself is kept', async () => {
    const storage = memory([team()]);
    const views = createViewStore(songs, storage);
    await views.hydrate();
    const remove = storage.deleteIfVersion!;
    storage.deleteIfVersion = async (id, expected) => {
      await storage.update('team', { version: 2 });
      return remove(id, expected);
    };
    await expect(views.remove('team')).rejects.toMatchObject({ name: 'StaleViewError', expected: 1, actual: 2 });
    expect(views.get().views.find((v) => v.id === 'team')).toMatchObject({ version: 2 });
  });

  it('remove right after a rename of the same view is not a conflict with itself', async () => {
    const storage = memory([team()]);
    const views = createViewStore(songs, storage);
    await views.hydrate();
    const renamed = views.rename('team', 'Ours');
    await expect(views.remove('team')).resolves.toEqual({ rebased: [] });
    await renamed;
  });

  it('remove refuses one a newer version rewrote into what this one cannot read, and says so', async () => {
    const storage = memory([team()]);
    const views = createViewStore(songs, storage);
    await views.hydrate();
    await storage.update('team', { version: 2, scope: 'everyone' as never });
    await expect(views.remove('team')).rejects.toThrow(/cannot read/);
    expect(await storage.getOne('team')).toMatchObject({ version: 2 });
  });

  describe('remove, with other writes around it', () => {
    const rock = { rule: { filter: { field: 'genre', operator: 'eq' as const, value: 'rock' } } };
    const shared = (id: string, genre?: string, more: Partial<StoredView> = {}): StoredView => ({
      id, name: id, scope: 'shared', version: 1,
      overlay: { values: genre ? { 'membership.rule.filter': { field: 'genre', operator: 'eq', value: genre } } : {}, unset: [] }, ...more,
    });
    const later = (ms = 15) => new Promise((done) => setTimeout(done, ms));
    const opened = async (records: StoredView[], onInvalid: (raw: unknown, error: unknown) => void = () => {}) => {
      const storage = memory(records);
      const views = createViewStore(songs, storage, { onInvalid });
      await views.hydrate();
      return { storage, views };
    };
    const genreShown = (views: { get(): { draft: { membership?: { rule?: { filter?: unknown } } } } }) => (views.get().draft.membership?.rule?.filter as { value?: string } | undefined)?.value;

    it('a version read back by a rename that failed was never shown to whoever asked: not deleted', async () => {
      const { storage, views } = await opened([shared('team', 'jazz')]);
      await storage.update('team', { version: 2, name: 'Theirs' });
      const renamed = views.rename('team', 'Mine').catch((e) => e);
      const removed = views.remove('team').catch((e) => e);
      expect([await renamed, await removed].map((e) => e.name)).toEqual(['StaleViewError', 'StaleViewError']);
      expect(await storage.getOne('team')).toMatchObject({ name: 'Theirs' });
    });

    it('an id deleted elsewhere and used again at the same version is another view', async () => {
      const { storage, views } = await opened([shared('team', 'jazz')]);
      await storage.delete('team');
      await storage.create(shared('team', 'rock', { name: 'Someone else' }));
      await expect(views.remove('team')).rejects.toMatchObject({ name: 'StaleViewError' });
      expect(await storage.getOne('team')).toMatchObject({ name: 'Someone else' });
    });

    it('a save of a view over it, still running, is kept', async () => {
      const { storage, views } = await opened([shared('team', 'jazz'), shared('mine', undefined, { scope: 'personal', base: 'team' })]);
      const update = storage.updateIfVersion!;
      storage.updateIfVersion = async (...args) => {
        await later();
        return update(...args);
      };
      views.select('mine');
      views.edit({ membership: rock });
      const saved = views.save();
      expect(await views.remove('team')).toEqual({ rebased: ['mine'] });
      await saved;
      expect(await storage.getOne('mine')).toMatchObject({ base: null, overlay: { values: { 'membership.rule.filter': { value: 'rock' } } } });
    });

    it('`saveAs` over it, asked for while it is being removed, saves what is shown, over the default view', async () => {
      const { storage, views } = await opened([shared('team', 'jazz')]);
      const remove = storage.deleteIfVersion!;
      storage.deleteIfVersion = async (...args) => {
        await later();
        return remove(...args);
      };
      views.select('team');
      views.edit({ presentation: { mode: 'grid' } });
      const removed = views.remove('team');
      await later(5);
      await views.saveAs('Tweak');
      expect(await removed).toEqual({ rebased: [] });
      expect((await storage.getList({})).data).toMatchObject([{ id: 'tweak', overlay: { values: { 'membership.rule.filter': { value: 'jazz' }, 'presentation.mode': 'grid' } } }]);
      expect((await storage.getOne('tweak')).base ?? null).toBeNull();
      expect(views.get()).toMatchObject({ activeId: 'tweak', modified: false });
      expect(genreShown(views)).toBe('jazz');
    });

    it('views that rest on themselves, or on each other, can be removed', async () => {
      const looped = () => [shared('a', 'jazz', { base: 'b' }), shared('b', undefined, { base: 'a' }), shared('self', undefined, { base: 'self' })];
      const one = await opened(looped());
      expect(await one.views.remove('self')).toEqual({ rebased: [] });
      expect(await one.views.remove('a')).toEqual({ rebased: ['b'] });
      expect(await one.storage.getOne('b')).toMatchObject({ base: null });
      expect(await one.views.remove('b')).toEqual({ rebased: [] });
      const both = await opened(looped());
      await Promise.all([both.views.remove('a'), both.views.remove('b'), both.views.remove('self')]);
      expect((await both.storage.getList({})).data).toEqual([]);
    });

    it('a view and one over it removed together: both go, and what rests on them is moved', async () => {
      for (const order of [['a', 'b'], ['b', 'a']]) {
        const { storage, views } = await opened([shared('a', 'jazz'), shared('b', undefined, { base: 'a' }), shared('c', undefined, { base: 'b' })]);
        await Promise.all(order.map((id) => views.remove(id)));
        expect((await storage.getList({})).data).toMatchObject([{ id: 'c', base: null, overlay: { values: { 'membership.rule.filter': { value: 'jazz' } } } }]);
      }
    });

    it('rewritten or deleted elsewhere while a view over it waits its turn: that one keeps its look', async () => {
      for (const how of ['rewritten', 'deleted']) {
        const { storage, views } = await opened([shared('team', 'jazz'), shared('c1', undefined, { base: 'team' })]);
        const update = storage.updateIfVersion!;
        storage.updateIfVersion = async (...args) => {
          await later();
          return update(...args);
        };
        const renamed = views.rename('c1', 'Renamed');
        const removed = views.remove('team').catch((e) => e);
        await later(5);
        if (how === 'deleted') await storage.delete('team');
        else await storage.update('team', { version: 2, scope: 'everyone' as never });
        await views.refresh();
        await renamed;
        const answer = await removed;
        if (how === 'deleted') expect(answer).toEqual({ rebased: ['c1'] });
        else expect(answer).toMatchObject({ name: 'StaleViewError', unreadable: true, rebased: ['c1'] });
        expect(await storage.getOne('c1'), how).toMatchObject({ name: 'Renamed', base: null, overlay: { values: { 'membership.rule.filter': { value: 'jazz' } } } });
      }
    });

    it('a list that lags behind does not change what the views over it look like, not even for a moment', async () => {
      for (const lag of ['an older version', 'left out']) {
        const { storage, views } = await opened([shared('team', 'jazz'), shared('mine', undefined, { base: 'team' })]);
        const old = structuredClone((await storage.getList({})).data);
        views.select('team');
        views.edit({ membership: rock });
        await views.save();
        views.select('mine');
        storage.getList = async () => ({ data: lag === 'left out' ? old.filter((r) => r.id !== 'team') : old, total: old.length });
        const seen: unknown[] = [];
        views.subscribe(() => seen.push(genreShown(views)));
        expect(await views.remove('team')).toEqual({ rebased: ['mine'] });
        expect(new Set(seen), lag).toEqual(new Set(['rock']));
        expect(await storage.getOne('mine')).toMatchObject({ overlay: { values: { 'membership.rule.filter': { value: 'rock' } } } });
      }
    });

    it('an older list that lands after the base was found unreadable does not show the view over it as unfiltered', async () => {
      const { storage, views } = await opened([shared('team', 'jazz'), shared('mine', undefined, { base: 'team' })]);
      const list = storage.getList;
      storage.getList = async (params) => {
        const answer = structuredClone(await list(params));
        await later();
        return answer;
      };
      const refreshed = views.refresh();
      await later(5);
      await storage.update('team', { version: 2, scope: 'everyone' as never });
      await expect(views.rename('team', 'x')).rejects.toMatchObject({ unreadable: true });
      await refreshed;
      expect(views.get().unreadable.mine).toMatchObject({ showable: false });
      expect(() => views.select('mine')).toThrow();
    });

    it('a storage that writes absent fields as null, or drops null ones, is not a change', async () => {
      const storage = memory([shared('team', 'jazz')]);
      const asRows = (r: StoredView): StoredView => ({ ...r, base: r.base ?? null, pinned: r.pinned ?? null }) as never;
      const rows: ViewStoreProvider = {
        ...plain(storage),
        getOne: async (id) => asRows(await storage.getOne(id)),
        getList: async (params) => { const answer = await storage.getList(params); return { ...answer, data: answer.data.map(asRows) }; },
      };
      const views = createViewStore(songs, rows, { migrate: (raw) => { const { pinned, ...rest } = raw as { pinned?: unknown }; return pinned === null ? rest : raw; } });
      await views.hydrate();
      const { id } = await views.saveAs('New');
      expect(await views.remove(id)).toEqual({ rebased: [] });
    });

    it('a list that leaves it out does not make it deleted', async () => {
      const { storage, views } = await opened([shared('team', 'jazz')]);
      const list = storage.getList;
      storage.getList = async (params) => ({ ...(await list(params)), data: [] });
      expect(await views.remove('team')).toEqual({ rebased: [] });
      expect((await list({})).data).toEqual([]);
    });

    it('what is done on "All" while one already deleted elsewhere is removed stays', async () => {
      const { storage, views } = await opened([shared('team', 'jazz')]);
      const list = storage.getList;
      storage.getList = async (params) => {
        await later();
        return list(params);
      };
      views.select('team');
      await storage.delete('team');
      const removed = views.remove('team');
      await later(5);
      views.edit({ membership: rock });
      expect(await removed).toEqual({ rebased: [] });
      expect(views.get()).toMatchObject({ activeId: ALL_VIEW_ID, modified: true });
      expect(genreShown(views)).toBe('rock');
    });

    it('refused after some views were re-based: the error names them', async () => {
      const { storage, views } = await opened([shared('team', 'jazz'), shared('c1', undefined, { base: 'team' })]);
      const update = storage.updateIfVersion!;
      storage.updateIfVersion = async (...args) => {
        const answer = await update(...args);
        await storage.update('team', { version: 2 });
        return answer;
      };
      await expect(views.remove('team')).rejects.toMatchObject({ name: 'StaleViewError', actual: 2, rebased: ['c1'] });
      expect(await storage.getOne('c1')).toMatchObject({ base: null, overlay: { values: { 'membership.rule.filter': { value: 'jazz' } } } });
    });

    it('a view over it deleted meanwhile is left out, one changed meanwhile is moved as it is now', async () => {
      const { storage, views } = await opened([shared('team', 'jazz'), shared('gone', undefined, { base: 'team' }), shared('changed', undefined, { base: 'team' })]);
      const list = storage.getList;
      storage.getList = async (params) => {
        const answer = structuredClone(await list(params));
        await storage.delete('gone').catch(() => {});
        await storage.update('changed', { version: 2, name: 'Renamed' });
        return answer;
      };
      expect(await views.remove('team')).toEqual({ rebased: ['changed'] });
      expect(await storage.getOne('changed')).toMatchObject({ name: 'Renamed', base: null, version: 3 });
    });

    it('refused when a view over it cannot be read at all', async () => {
      const { storage, views } = await opened([shared('team', 'jazz'), shared('odd', undefined, { base: 'team', scope: 'everyone' as never })]);
      await expect(views.remove('team')).rejects.toThrow(/'odd' rest on 'team' and cannot be read/);
      expect(await storage.getOne('team')).toMatchObject({ version: 1 });
    });

    it('a view over one that cannot be read at all is not shown as if unfiltered', async () => {
      const reports: string[] = [];
      const { views } = await opened(
        [shared('team', 'jazz', { overlay: { values: 'jazz', unset: [] } as never }), shared('sorted', undefined, { base: 'team' }), shared('own', 'rock', { base: 'team' })],
        (_raw, error) => reports.push(String(error)),
      );
      expect(views.get().unreadable.sorted).toMatchObject({ showable: false });
      expect(views.get().unreadable.sorted!.parts).toContain('ordering');
      expect(() => views.select('sorted')).toThrow();
      expect(reports.some((r) => r.includes("its base 'team' cannot be read"))).toBe(true);
      expect(views.get().unreadable.own!.parts).not.toContain('membership.rule.filter');
    });

    it('the view shown, or the one under it, rewritten into what cannot be read: what was shown stays', async () => {
      for (const active of ['team', 'over']) {
        const { storage, views } = await opened([shared('team', 'jazz'), shared('over', undefined, { base: 'team' })]);
        views.select(active);
        await storage.update('team', { version: 2, scope: 'everyone' as never });
        const shown: unknown[] = [];
        views.subscribe(() => shown.push(genreShown(views)));
        await views.refresh();
        expect(new Set(shown)).toEqual(new Set(['jazz']));
        expect(views.get()).toMatchObject({ activeId: ALL_VIEW_ID, modified: true });
      }
    });

    it('a provider that answers null for a missing record', async () => {
      const storage = memory([shared('team', 'jazz')]);
      const views = createViewStore(songs, { ...plain(storage), getOne: async (id) => storage.getOne(id).catch(() => null as never) });
      await views.hydrate();
      await storage.delete('team');
      expect(await views.remove('team')).toEqual({ rebased: [] });
    });
  });

  it('refresh takes a later version than the one written here while it was reading', async () => {
    const storage = memory([team()]);
    const views = createViewStore(songs, storage);
    await views.hydrate();
    const list = storage.getList;
    storage.getList = async (params) => {
      await views.rename('team', 'Ours'); // version 2, since the read started
      await storage.update('team', { name: 'Theirs', version: 3 });
      return list(params);
    };
    await views.refresh();
    expect(views.get().views.find((v) => v.id === 'team')).toMatchObject({ name: 'Theirs', version: 3 });
  });
});

describe('overlays and provenance', () => {
  it('a personal tweak over a shared view follows the shared view where it does not override it', async () => {
    const storage = memory([{ id: 'team', name: 'Team', scope: 'shared', version: 1, overlay: { values: { ordering: byPlays }, unset: [] } }]);
    const views = createViewStore(songs, storage);
    await views.hydrate();
    views.select('team');
    views.edit({ membership: jazzRule });
    expect(views.provenance()).toMatchObject({ 'membership.rule.filter': 'changes', ordering: 'team' });
    await views.saveAs('Mine');
    expect(views.provenance()).toEqual({ 'membership.rule.filter': 'mine', ordering: 'team', 'presentation.mode': 'default' });

    // The team changes its order: my view follows, a new store reading the storage sees it.
    await storage.update('team', { version: 2, overlay: { values: { ordering: { kind: 'sort', keys: [{ field: 'title', desc: true }] } }, unset: [] } });
    const fresh = createViewStore(songs, storage);
    await fresh.hydrate();
    const mine = fresh.get().views.find((v) => v.id === 'mine')!;
    expect(mine.ordering).toEqual({ kind: 'sort', keys: [{ field: 'title', desc: true }] });
    expect(mine.membership).toEqual(jazzRule);
  });

  it('the resolved views resolve items (core resolveView)', async () => {
    const views = createViewStore(songs, memory());
    await views.hydrate();
    const items = [
      { id: '1', title: 'B', genre: 'jazz', plays: 1 },
      { id: '2', title: 'A', genre: 'rock', plays: 9 },
      { id: '3', title: 'C', genre: 'jazz', plays: 5 },
    ];
    const jazz = views.get().views.find((v) => v.id === 'preset:jazz') as View;
    expect(resolveView(jazz, items).map((x) => x.id)).toEqual(['1', '3']);
  });

  it('a stored record that does not parse is skipped, not the others', async () => {
    const seen: unknown[] = [];
    const storage = memory([
      { id: 'ok', name: 'OK', scope: 'personal', version: 1, overlay: { values: {}, unset: [] } },
      { id: 'bad', name: 'Bad', scope: 'nope', version: 1, overlay: { values: {}, unset: [] } } as unknown as StoredView,
    ]);
    const views = createViewStore(songs, storage, { onInvalid: (raw) => seen.push(raw) });
    await views.hydrate();
    expect(views.get().views.map((v) => v.id)).toEqual(['all', 'preset:jazz', 'ok']);
    expect(seen).toHaveLength(1);
  });
});

describe('the URL', () => {
  it('round-trips the active view and its unsaved changes; Back restores the earlier state', async () => {
    const storage = memory([{ id: 'team', name: 'Team', scope: 'shared', version: 1, overlay: { values: { ordering: byPlays }, unset: [] } }]);
    const views = createViewStore(songs, storage);
    await views.hydrate();
    views.select('team');
    const before = encodeViewUrlState(views.toUrlState());
    expect(before).toBe('v.team');
    views.edit({ membership: jazzRule });
    const after = encodeViewUrlState(views.toUrlState())!;
    expect(after.startsWith('j1.')).toBe(true);

    // A link opened elsewhere shows the same thing, Modified.
    const other = createViewStore(songs, storage);
    await other.hydrate();
    expect(other.fromUrlState(decodeViewUrlState(after))).toBe(true);
    expect(other.get()).toMatchObject({ activeId: 'team', modified: true });
    expect(other.get().draft).toEqual(views.get().draft);

    // Back: the earlier URL brings the earlier state.
    views.fromUrlState(decodeViewUrlState(before));
    expect(views.get()).toMatchObject({ activeId: 'team', modified: false });
  });

  it('a damaged or foreign value reads as null; an unknown view opens "All"', async () => {
    expect(decodeViewUrlState('j1.not-base64-json')).toBeNull();
    expect(decodeViewUrlState('j9.e30')).toBeNull(); // a newer format
    expect(decodeViewUrlState('x.team')).toBeNull();
    expect(decodeViewUrlState(`j1.${btoa(JSON.stringify({ view: 'a', token: 'secret' }))}`)).toBeNull(); // strict: nothing beyond the view
    const views = createViewStore(songs, memory());
    await views.hydrate();
    expect(views.fromUrlState({ view: 'someone-elses' })).toBe(false);
    expect(views.get().activeId).toBe('all');
  });

  it('a change this version cannot read is dropped from a link, and the rest applies', async () => {
    const views = createViewStore(songs, memory());
    await views.hydrate();
    const url = decodeViewUrlState(`j1.${btoa(JSON.stringify({ view: 'all', changes: { values: { ordering: { kind: 'bogus' }, 'membership.rule.search': 'blue' } } }))}`)!;
    expect(url.changes).toEqual({ values: { 'membership.rule.search': 'blue' }, unset: [] });
    expect(views.fromUrlState(url)).toBe(true);
    expect(views.get().draft.membership.rule).toEqual({ search: 'blue' });
  });
});

describe('migrating createViewStateStore saved views', () => {
  it('search, filters, sort, mode and group become the view; collapsed groups stay behind', async () => {
    const records = migrateSavedViews(
      {
        savedViews: [
          { id: 'mine', name: 'Mine', viewMode: 'grid', collapsedGroups: ['x'], sorting: [{ id: 'plays', desc: true }], globalFilter: 'blue', columnFilters: [{ id: 'genre', value: ['jazz', 'soul'] }], groupBy: 'genre' },
        ],
      },
      songs,
    );
    const views = createViewStore(songs, memory(records));
    await views.hydrate();
    views.select('mine');
    expect(views.get().draft).toEqual({
      membership: { rule: { filter: { field: 'genre', operator: 'in', value: ['jazz', 'soul'] }, search: 'blue' } },
      ordering: byPlays,
      presentation: { mode: 'grid', groupBy: 'genre' },
    });
  });

  it('never drops a filter it cannot read', () => {
    const saved = { id: 'r', name: 'R', collapsedGroups: [], sorting: [], globalFilter: '', columnFilters: [{ id: 'plays', value: { min: 3 } }] };
    expect(() => migrateSavedViews({ savedViews: [saved] }, songs)).toThrow(/toCondition/);
  });
});

describe('review findings', () => {
  const team: StoredView = { id: 'team', name: 'Team', scope: 'shared', version: 1, overlay: { values: { ordering: byPlays }, unset: [] } };

  it('a save while offline fails as it is, and the view stays', async () => {
    const storage = memory([team]);
    const views = createViewStore(songs, { ...plain(storage), getOne: async () => { throw Object.assign(new Error('ECONNRESET'), { name: 'TypeError' }); } });
    await views.hydrate();
    views.select('team');
    views.edit({ membership: jazzRule });
    const error = await views.save().catch((e) => e);
    expect(error).not.toBeInstanceOf(StaleViewError);
    expect(error.message).toBe('ECONNRESET');
    expect(views.get()).toMatchObject({ activeId: 'team', modified: true });
  });

  it('a view deleted elsewhere (NotFound) is a stale write, and the changes stay over "All"', async () => {
    const storage = memory([team]);
    const notFound = Object.assign(new Error('gone'), { name: 'NotFound' });
    const views = createViewStore(songs, { ...plain(storage), getOne: async () => { throw notFound; } });
    await views.hydrate();
    views.select('team');
    views.edit({ membership: jazzRule });
    await expect(views.save()).rejects.toMatchObject({ name: 'StaleViewError', actual: undefined });
    expect(views.get()).toMatchObject({ activeId: 'all', modified: true });
    expect(views.get().draft.membership).toEqual(jazzRule);
  });

  it('a double click on Save writes twice in order, never a false conflict', async () => {
    const views = createViewStore(songs, memory([team]));
    await views.hydrate();
    views.select('team');
    views.edit({ membership: jazzRule });
    const [a, b] = await Promise.allSettled([views.save(), views.save()]);
    expect([a.status, b.status]).toEqual(['fulfilled', 'fulfilled']);
  });

  it('a conflict between the read and the conditional write reports the version now', async () => {
    const storage = memory([team]);
    const views = createViewStore(songs, {
      ...storage,
      getList: (p) => storage.getList(p),
      updateIfVersion: async (id, patch, expected) => {
        await storage.update(id, { version: 7 }); // someone wins the race
        return storage.updateIfVersion!(id, patch, expected);
      },
    } as ViewStoreProvider);
    await views.hydrate();
    views.select('team');
    views.edit({ membership: jazzRule });
    await expect(views.save()).rejects.toMatchObject({ name: 'StaleViewError', actual: 7 });
  });

  it('a link to a personal view is inlined over a view the recipient can read', async () => {
    const storage = memory([team]);
    const views = createViewStore(songs, storage);
    await views.hydrate();
    views.select('team');
    views.edit({ membership: jazzRule });
    await views.saveAs('Mine'); // personal, over the team view
    const url = views.toUrlState();
    expect(url.view).toBe('team');
    const someoneElse = createViewStore(songs, memory([team]));
    await someoneElse.hydrate();
    expect(someoneElse.fromUrlState(url)).toBe(true);
    expect(someoneElse.get().draft).toEqual(views.get().draft);
  });

  it('a URL value too long to share safely is refused (null)', () => {
    const ids = Array.from({ length: 2000 }, (_, i) => `item-${i}`);
    expect(encodeViewUrlState({ view: 'all', changes: { values: { ordering: { kind: 'manual', ids } }, unset: [] } })).toBeNull();
  });

  it('a link opened before hydrate is applied once the views are read', async () => {
    const views = createViewStore(songs, memory([team]));
    expect(views.fromUrlState({ view: 'team', changes: { values: { 'membership.rule.filter': jazzRule.rule.filter }, unset: [] } })).toBe(true);
    await views.hydrate();
    expect(views.get()).toMatchObject({ activeId: 'team', modified: true });
  });

  it('a failed hydrate can be retried', async () => {
    const storage = memory([team]);
    let fail = true;
    const views = createViewStore(songs, { ...plain(storage), getList: async (p) => { if (fail) throw new Error('offline'); return storage.getList(p); } });
    await expect(views.hydrate()).rejects.toThrow('offline');
    fail = false;
    await expect(views.hydrate()).resolves.toMatchObject({ hydrated: true });
  });

  it('a shared view cannot rest on a personal one', async () => {
    const views = createViewStore(songs, memory());
    await views.hydrate();
    views.edit({ membership: jazzRule });
    await views.saveAs('Mine');
    await expect(views.saveAs('Ours', { scope: 'shared', base: 'mine' })).rejects.toThrow(/personal/);
  });

  it('a dangling or looping base is reported while hydrating', async () => {
    const seen: string[] = [];
    const views = createViewStore(
      songs,
      memory([
        { id: 'c', name: 'C', scope: 'personal', version: 1, base: 'gone', overlay: { values: {}, unset: [] } },
        { id: 'a', name: 'A', scope: 'shared', version: 1, base: 'b', overlay: { values: {}, unset: [] } },
        { id: 'b', name: 'B', scope: 'shared', version: 1, base: 'a', overlay: { values: {}, unset: [] } },
      ]),
      { onInvalid: (_raw, e) => seen.push((e as Error).message) },
    );
    await views.hydrate();
    expect(seen.join('\n')).toMatch(/'gone' does not exist/);
    expect(seen.join('\n')).toMatch(/loop/);
    expect(views.get().views.map((v) => v.id)).toEqual(['all', 'preset:jazz', 'c', 'a', 'b']);
  });

  it('savedViews: false refuses saving views; savedFilters: false refuses saved filters', async () => {
    const locked = defineCollection(Song, { affordances: { savedViews: false, savedFilters: false } } as never);
    const views = createViewStore(locked, memory());
    await views.hydrate();
    await expect(views.saveAs('x')).rejects.toThrow(/savedViews/);
    await expect(views.saveAs('y', { kind: 'filter' })).rejects.toThrow(/savedFilters/);
  });

  it('migration: ranges on number fields, an explicit "no grouping", and ids that collide with system views', () => {
    const [rec, all] = migrateSavedViews(
      {
        savedViews: [
          { id: 'r', name: 'R', collapsedGroups: [], sorting: [], globalFilter: '', columnFilters: [{ id: 'plays', value: [10, null] }], groupBy: null },
          { id: 'all', name: 'All mine', collapsedGroups: [], sorting: [], globalFilter: '', columnFilters: [] },
        ],
      },
      songs,
    );
    expect(rec!.overlay.values).toMatchObject({ 'membership.rule.filter': { field: 'plays', operator: 'gte', value: 10 }, 'presentation.groupBy': null });
    expect(all!.id).toBe('all-2');
  });
});

describe('review round 2', () => {
  const team: StoredView = { id: 'team', name: 'Team', scope: 'shared', version: 1, overlay: { values: { 'membership.rule.filter': { field: 'genre', operator: 'eq', value: 'jazz' } }, unset: [] } };
  const rock = { field: 'genre', operator: 'eq' as const, value: 'rock' };

  it('one person changes the filter, another the search: after the conflict, a second save keeps both', async () => {
    const storage = memory([team]);
    const a = createViewStore(songs, storage);
    const b = createViewStore(songs, storage);
    await Promise.all([a.hydrate(), b.hydrate()]);
    a.select('team');
    b.select('team');
    b.edit({ membership: { rule: { filter: rock } } });
    await b.save();
    a.edit({ membership: { rule: { search: 'blue' } } }); // keeps the filter it shows
    await expect(a.save()).rejects.toBeInstanceOf(StaleViewError);
    const saved = await a.save();
    expect(saved.membership.rule).toEqual({ filter: rock, search: 'blue' });
  });

  it('a view deleted elsewhere is a stale write with the real in-memory provider (`NotFound`)', async () => {
    const storage = memory([team]);
    const views = createViewStore(songs, storage);
    await views.hydrate();
    views.select('team');
    views.edit({ membership: { rule: { search: 'x' } } });
    await storage.delete('team');
    await expect(views.save()).rejects.toMatchObject({ name: 'StaleViewError', actual: undefined });
    expect(views.get().activeId).toBe('all');
  });

  it('edit sets the parts it names and keeps the others', async () => {
    const views = createViewStore(songs, memory());
    await views.hydrate();
    views.select('preset:jazz');
    views.edit({ presentation: { density: 'compact' } });
    views.edit({ membership: { pinned: ['s1'] } });
    const { draft, changes } = views.get();
    expect(draft.presentation).toMatchObject({ density: 'compact' });
    expect(draft.presentation?.mode).toBeDefined();
    expect(draft.membership.rule?.filter).toBeDefined();
    expect(changes.unset).toEqual([]);
  });

  it('a Date in a filter is kept as its ISO string; a value no view can hold fails at edit', async () => {
    const views = createViewStore(songs, memory());
    await views.hydrate();
    views.edit({ membership: { rule: { filter: { field: 'plays', operator: 'gte', value: new Date('2026-01-01T00:00:00Z') as never } } } });
    expect(views.get().draft.membership.rule?.filter).toEqual({ field: 'plays', operator: 'gte', value: '2026-01-01T00:00:00.000Z' });
    expect(() => views.edit({ ordering: { kind: 'nope' } as never })).toThrow(/not a view/);
    await expect(views.saveAs('Since 2026')).resolves.toMatchObject({ id: 'since-2026' });
  });

  it('migration reads a column filter as the table applied it', () => {
    const Tagged = z.object({ id: z.string(), title: z.string(), tags: z.array(z.string()) });
    const tagged = defineCollection(Tagged, { fields: { tags: { filterable: 'contains' } } });
    const [rec] = migrateSavedViews(
      { savedViews: [{ id: 'x', name: 'X', collapsedGroups: [], sorting: [], globalFilter: '', columnFilters: [{ id: 'title', value: 'beat' }, { id: 'tags', value: ['a', 'b'] }] }] },
      tagged,
    );
    expect(rec!.overlay.values['membership.rule.filter']).toEqual({
      and: [
        { field: 'title', operator: 'contains', value: 'beat' },
        { field: 'tags', operator: 'arrayContainsAny', value: ['a', 'b'] },
      ],
    });
  });

  it('a double click on Save as makes two views, never a collision', async () => {
    const views = createViewStore(songs, memory());
    await views.hydrate();
    views.edit({ membership: { rule: { search: 'x' } } });
    const [a, b] = await Promise.all([views.saveAs('Dup'), views.saveAs('Dup')]);
    expect([a.id, b.id]).toEqual(['dup', 'dup-2']);
  });

  it('refresh reads views made elsewhere and keeps what is shown', async () => {
    const storage = memory([team]);
    const views = createViewStore(songs, storage);
    await views.hydrate();
    views.select('team');
    views.edit({ membership: { rule: { search: 'blue' } } });
    await storage.create({ ...team, id: 'other', name: 'Other' });
    await views.refresh();
    expect(views.get().views.map((v) => v.id)).toContain('other');
    expect(views.get()).toMatchObject({ activeId: 'team', modified: true });
  });

  it('a view id with URL characters survives the URL', () => {
    const value = encodeViewUrlState({ view: 'a+b&c#d %e' })!;
    expect(value).toBe(`v.${encodeURIComponent('a+b&c#d %e')}`);
    expect(decodeViewUrlState(value)).toEqual({ view: 'a+b&c#d %e' });
  });
});

describe('review round 3', () => {
  const team: StoredView = { id: 'team', name: 'Team', scope: 'shared', version: 1, overlay: { values: { 'membership.rule.filter': { field: 'genre', operator: 'eq', value: 'jazz' } }, unset: [] } };
  const rock = { field: 'genre', operator: 'eq' as const, value: 'rock' };

  it('refresh after someone else saved the active view shows their version, unmodified, and keeps my own changes', async () => {
    const storage = memory([team]);
    const alice = createViewStore(songs, storage);
    const bob = createViewStore(songs, storage);
    await Promise.all([alice.hydrate(), bob.hydrate()]);
    alice.select('team');
    bob.select('team');
    alice.edit({ membership: { rule: { filter: rock } } });
    await alice.save();
    await bob.refresh();
    expect(bob.get()).toMatchObject({ modified: false });
    expect(bob.get().draft.membership.rule?.filter).toEqual(rock);
    bob.edit({ membership: { rule: { search: 'blue' } } });
    await alice.save().catch(() => undefined);
    await bob.refresh();
    expect(bob.get().changes).toEqual({ values: { 'membership.rule.search': 'blue' }, unset: [] });
  });

  it('parts written by a newer version survive a write from this one; a view with an unreadable value still opens', async () => {
    const newer = { id: 'n', name: 'N', scope: 'personal', version: 1, overlay: { values: { 'presentation.zoom': 3, ordering: { kind: 'random' }, 'presentation.mode': 'grid' }, unset: [] } };
    const storage = memory([newer as unknown as StoredView]);
    const views = createViewStore(songs, storage);
    await views.hydrate();
    expect(views.get().views.map((v) => v.id)).toContain('n');
    await views.rename('n', 'Renamed');
    const raw = (await storage.getOne('n')) as { name: string; overlay: { values: Record<string, unknown> } };
    expect(raw.name).toBe('Renamed');
    expect(raw.overlay.values).toMatchObject({ 'presentation.zoom': 3, ordering: { kind: 'random' }, 'presentation.mode': 'grid' });
  });

  it('a record it cannot read still takes its id, and is reported once however often it is read', async () => {
    const seen: unknown[] = [];
    const storage = memory([{ id: 'fav', name: 'Fav', scope: 'nope', version: 1, overlay: {} } as unknown as StoredView]);
    const views = createViewStore(songs, storage, { onInvalid: (raw) => seen.push(raw) });
    await views.hydrate();
    await views.refresh();
    await views.refresh();
    expect(seen).toHaveLength(1);
    await expect(views.saveAs('Fav')).resolves.toMatchObject({ id: 'fav-2' });
  });

  it('edit refuses what a view cannot store, and a key that names no part', async () => {
    const views = createViewStore(songs, memory());
    await views.hydrate();
    expect(() => views.edit({ membership: { rule: { filter: { field: 'plays', operator: 'gte', value: Number.NaN } } } })).toThrow(/not a number/);
    expect(() => views.edit({ presentation: { bogus: 1 } } as never)).toThrow(/'presentation.bogus' is not a part/);
    expect(views.get().modified).toBe(false);
  });

  it('save as saves what was shown when it was asked, even behind another save as', async () => {
    const views = createViewStore(songs, memory([team]));
    await views.hydrate();
    views.select('team');
    views.edit({ membership: { rule: { search: 'a' } } });
    const first = views.saveAs('First');
    views.edit({ membership: { rule: { search: 'b' } } });
    const second = views.saveAs('Second');
    expect((await first).membership.rule?.search).toBe('a');
    expect((await second).membership.rule?.search).toBe('b');
  });
});

describe('fix review of round 3', () => {
  it("a removed view's unreadable parts never reach a new view that takes its id", async () => {
    const old = { id: 'jazz', name: 'Jazz', scope: 'shared', version: 1, overlay: { values: { 'presentation.widths': [1, 2] }, unset: [] } };
    const storage = memory([old as unknown as StoredView]);
    const views = createViewStore(songs, storage);
    await views.hydrate();
    await views.remove('jazz');
    await views.saveAs('Jazz', { scope: 'shared' });
    views.edit({ presentation: { mode: 'grid' } });
    await views.save();
    const raw = (await storage.getOne('jazz')) as { overlay: { values: Record<string, unknown> } };
    expect(raw.overlay.values['presentation.widths']).toBeUndefined();
  });

  it('a read that started before a save never puts the older version back', async () => {
    const team: StoredView = { id: 'team', name: 'Team', scope: 'shared', version: 1, overlay: { values: {}, unset: [] } };
    const storage = memory([team]);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const slow: ViewStoreProvider = { ...plain(storage), getList: async (params) => { const answer = await storage.getList(params); await gate; return answer; } };
    // The store under test: its refresh read is held back while it saves.
    const store = createViewStore(songs, { ...plain(storage), getList: (p) => (refreshing ? slow.getList(p) : storage.getList(p)) });
    let refreshing = false;
    await store.hydrate();
    store.select('team');
    store.edit({ presentation: { mode: 'grid' } });
    refreshing = true;
    const read = store.refresh();
    refreshing = false;
    await store.save();
    release();
    await read;
    expect(store.get()).toMatchObject({ modified: false });
    expect(store.get().draft.presentation?.mode).toBe('grid');
    store.edit({ presentation: { mode: 'list' } });
    await expect(store.save()).resolves.toBeTruthy();
  });

  it('reads an overlay part by part whatever its keys, and writes back what it read with something left out', async () => {
    expect(() => splitViewOverlay({ values: { constructor: 1, __proto__: 2, toString: 3 }, unset: ['constructor'] })).not.toThrow();
    const newer = { id: 'n', name: 'N', scope: 'personal', version: 1, overlay: { values: { ordering: { kind: 'sort', keys: [{ field: 'plays', desc: true, nulls: 'last' }], stable: true } }, unset: [] } };
    const storage = memory([newer as unknown as StoredView]);
    const views = createViewStore(songs, storage);
    await views.hydrate();
    await views.rename('n', 'Renamed');
    const raw = (await storage.getOne('n')) as { overlay: { values: Record<string, unknown> } };
    expect(raw.overlay.values.ordering).toEqual(newer.overlay.values.ordering);
  });

  it('a record without an overlay is not a view; edit ignores a View’s own fields', async () => {
    const seen: unknown[] = [];
    const views = createViewStore(songs, memory([{ id: 'x', name: 'X', scope: 'personal', version: 1 } as unknown as StoredView]), { onInvalid: (raw) => seen.push(raw) });
    await views.hydrate();
    expect(seen).toHaveLength(1);
    const all = views.get().views.find((v) => v.id === 'all')!;
    expect(() => views.edit({ ...all, presentation: { mode: 'grid' } } as never)).not.toThrow();
    expect(views.get().draft.presentation?.mode).toBe('grid');
  });

  it('refresh reads again when the first read failed', async () => {
    const storage = memory();
    let fail = true;
    const flaky: ViewStoreProvider = { ...plain(storage), getList: (p) => (fail ? Promise.reject(new Error('offline')) : storage.getList(p)) };
    const views = createViewStore(songs, flaky);
    const first = views.hydrate().catch(() => undefined);
    fail = false;
    await expect(views.refresh()).resolves.toBeTruthy();
    await first;
  });
});

describe('a view whose filter this version cannot read (#190)', () => {
  const badFilter = { field: 'stars', operator: 'fuzzyNear', value: 4 };
  const unreadableJazz = {
    id: 'j4',
    name: 'Jazz, 4 stars and up',
    scope: 'shared',
    version: 1,
    overlay: { values: { 'membership.rule.filter': badFilter }, unset: [] },
  } as unknown as StoredView;
  const tweak = { id: 'mine', name: 'Mine', scope: 'personal', version: 1, base: 'j4', overlay: { values: { ordering: byPlays }, unset: [] } } as StoredView;
  const readable = (id: string) => ({ id, name: id, scope: 'shared', version: 1, overlay: { values: { 'membership.rule.filter': jazzRule.rule.filter }, unset: [] } }) as StoredView;

  it('is reported, listed as not showable, and never shown as unfiltered', async () => {
    const seen: string[] = [];
    const views = createViewStore(songs, memory([unreadableJazz, tweak, readable('ok')]), { onInvalid: (_raw, e) => seen.push((e as Error).message) });
    await views.hydrate();
    expect(seen).toEqual([expect.stringMatching(/'j4'.*membership\.rule\.filter.*cannot be shown/)]);
    const gone = { parts: ['membership.rule.filter'], showable: false };
    expect(views.get().unreadable).toEqual({ j4: gone, mine: gone });
    // a refused select leaves what is shown as it was
    views.select('ok');
    const before = views.get();
    expect(() => views.select('j4')).toThrow(/cannot read the membership\.rule\.filter of view 'j4'/);
    expect(() => views.select('mine')).toThrow(/view 'mine'/);
    expect(views.get()).toBe(before);
    // a link to it opens "All" and says so
    expect(views.fromUrlState({ view: 'j4' })).toBe(false);
    expect(views.get()).toMatchObject({ activeId: ALL_VIEW_ID, modified: false });
    // nothing can be built over it, and removing it would lose what the tweak over it holds
    await expect(views.saveAs('Over', { base: 'j4' })).rejects.toThrow(/membership of 'j4' cannot be read/);
    await expect(views.remove('j4')).rejects.toThrow(/'mine' rest on 'j4'/);
  });

  it('a view over it that sets or clears the filter itself can be shown', async () => {
    const own = { id: 'own', name: 'Own', scope: 'personal', version: 1, base: 'j4', overlay: { values: { 'membership.rule.filter': jazzRule.rule.filter }, unset: [] } } as StoredView;
    const cleared = { id: 'cleared', name: 'Cleared', scope: 'personal', version: 1, base: 'j4', overlay: { values: {}, unset: ['membership.rule.filter'] } } as StoredView;
    const views = createViewStore(songs, memory([unreadableJazz, own, cleared]), { onInvalid: () => {} });
    await views.hydrate();
    expect(Object.keys(views.get().unreadable)).toEqual(['j4']);
    views.select('own');
    expect(views.get().draft.membership).toEqual(jazzRule);
    views.select('cleared');
    expect(views.get().draft.membership).toEqual({});
  });

  it('a newer ordering is reported but shown; the view is listed as showable', async () => {
    const seen: string[] = [];
    const newer = { id: 'r', name: 'R', scope: 'personal', version: 1, overlay: { values: { ordering: { kind: 'random' }, 'presentation.zoom': 2 }, unset: [] } } as unknown as StoredView;
    const views = createViewStore(songs, memory([newer, readable('ok')]), { onInvalid: (_raw, e) => seen.push((e as Error).message) });
    await views.hydrate();
    expect(views.get().unreadable).toEqual({ r: { parts: ['ordering', 'presentation.zoom'], showable: true } });
    expect(seen).toEqual([expect.stringMatching(/'r'.*ordering; it shows in its base's order/)]);
    views.select('r');
    expect(views.get().activeId).toBe('r');
  });

  it('a refresh that brings an unreadable filter to the active view keeps what was shown, in every state it emits', async () => {
    const storage = memory([readable('j')]);
    const views = createViewStore(songs, storage, { onInvalid: () => {} });
    await views.hydrate();
    views.select('j');
    const emitted: unknown[] = [];
    views.subscribe((st) => emitted.push(st.draft.membership));
    // a newer version rewrites the view with an operator this one does not know
    await storage.update('j', { version: 2, overlay: { values: { 'membership.rule.filter': badFilter }, unset: [] } } as never);
    await views.refresh();
    expect(emitted.length).toBeGreaterThan(0);
    for (const membership of emitted) expect(membership).toEqual(jazzRule); // never one state showing every song
    const st = views.get();
    expect(st).toMatchObject({ activeId: ALL_VIEW_ID, modified: true });
    expect(st.unreadable.j).toEqual({ parts: ['membership.rule.filter'], showable: false });
  });

  it('a save that meets an unreadable newer version keeps what was shown, over "All"', async () => {
    const storage = memory([readable('j')]);
    const views = createViewStore(songs, storage, { onInvalid: () => {} });
    await views.hydrate();
    views.select('j');
    views.edit({ membership: { rule: { search: 'blue' } } });
    await storage.update('j', { version: 2, overlay: { values: { 'membership.rule.filter': badFilter }, unset: [] } } as never);
    await expect(views.save()).rejects.toBeInstanceOf(StaleViewError);
    const st = views.get();
    expect(st.activeId).toBe(ALL_VIEW_ID);
    expect(st.draft.membership).toEqual({ rule: { ...jazzRule.rule, search: 'blue' } });
  });

  it('a link whose changes hold a filter this version cannot read reads as null', () => {
    const link = `j1.${btoa(JSON.stringify({ view: 'all', changes: { values: { 'membership.rule.filter': badFilter }, unset: [] } })).replace(/=+$/, '')}`;
    expect(decodeViewUrlState(link)).toBeNull();
    const zoom = `j1.${btoa(JSON.stringify({ view: 'all', changes: { values: { 'presentation.zoom': 2 }, unset: [] } })).replace(/=+$/, '')}`;
    expect(decodeViewUrlState(zoom)).toEqual({ view: 'all', changes: { values: {}, unset: [] } });
  });

  it('clearing a filter over an unreadable one and saving keeps it cleared (the record means what was shown)', async () => {
    const own = { id: 'own', name: 'Own', scope: 'personal', version: 1, base: 'j4', overlay: { values: { 'membership.rule.filter': jazzRule.rule.filter }, unset: [] } } as StoredView;
    const storage = memory([unreadableJazz, own]);
    const views = createViewStore(songs, storage, { onInvalid: () => {} });
    await views.hydrate();
    views.select('own');
    views.edit((d) => ({ ...d, membership: {} }));
    await views.save();
    const raw = (await storage.getOne('own')) as { overlay: { unset: string[] } };
    expect(raw.overlay.unset).toContain('membership.rule.filter');
    expect(views.get().unreadable.own).toBeUndefined();
    expect(views.get()).toMatchObject({ activeId: 'own', modified: false });
  });

  it('a link object whose changes hold an unreadable filter opens "All" and says so', async () => {
    const seen: unknown[] = [];
    const views = createViewStore(songs, memory(), { onInvalid: (raw) => seen.push(raw) });
    await views.hydrate();
    const link = { view: 'all', changes: { values: { 'membership.rule.filter': badFilter }, unset: [] } };
    expect(views.fromUrlState(link as never)).toBe(false);
    expect(views.get()).toMatchObject({ activeId: ALL_VIEW_ID, modified: false });
    expect(seen).toHaveLength(1);
    expect(ViewUrlStateSchema.safeParse(link).success).toBe(false);
  });

  it('the link to a view over an unreadable base that replaces its filter opens again', async () => {
    const own = { id: 'own', name: 'Own', scope: 'personal', version: 1, base: 'j4', overlay: { values: { 'membership.rule.filter': jazzRule.rule.filter }, unset: [] } } as StoredView;
    const views = createViewStore(songs, memory([unreadableJazz, own]), { onInvalid: () => {} });
    await views.hydrate();
    views.select('own');
    const url = views.toUrlState();
    expect(url.view).toBe('j4'); // a personal view is shared over its nearest shared ancestor
    views.select(ALL_VIEW_ID);
    expect(views.fromUrlState(decodeViewUrlState(encodeViewUrlState(url))!)).toBe(true);
    expect(views.get().draft.membership).toEqual(jazzRule);
  });

  it('a save that sets the part a view had set aside clears it from unreadable at once', async () => {
    const newer = { id: 'r', name: 'R', scope: 'personal', version: 1, overlay: { values: { ordering: { kind: 'random' } }, unset: [] } } as unknown as StoredView;
    const views = createViewStore(songs, memory([newer]), { onInvalid: () => {} });
    await views.hydrate();
    views.select('r');
    views.edit({ ordering: byPlays });
    await views.save();
    expect(views.get().unreadable.r).toBeUndefined();
  });

  it('a filter equal to what the base shows without its unreadable one is saved, and a new store reads it back', async () => {
    // S rests on the jazz preset and adds a filter this version cannot read; P over S filters on
    // jazz, which is also what S resolves to with its filter set aside.
    const S = { id: 'S', name: 'S', scope: 'shared', version: 1, base: 'preset:jazz', overlay: { values: { 'membership.rule.filter': badFilter }, unset: [] } } as unknown as StoredView;
    const P = { id: 'P', name: 'P', scope: 'personal', version: 1, base: 'S', overlay: { values: { 'membership.rule.filter': jazzRule.rule.filter, ordering: byPlays }, unset: [] } } as StoredView;
    const storage = memory([S, P]);
    const views = createViewStore(songs, storage, { onInvalid: () => {} });
    await views.hydrate();
    views.select('P');
    views.edit({ ordering: { kind: 'sort', keys: [{ field: 'title', desc: false }] } });
    await views.save();
    expect(views.get()).toMatchObject({ activeId: 'P', modified: false });
    const again = createViewStore(songs, storage, { onInvalid: () => {} });
    await again.hydrate();
    again.select('P');
    expect(again.get().draft.membership).toEqual(jazzRule);

    // A link from P says so too: it opens P's look over S.
    const url = views.toUrlState();
    again.select(ALL_VIEW_ID);
    expect(again.fromUrlState(decodeViewUrlState(encodeViewUrlState(url))!)).toBe(true);
    expect(again.get().draft.membership).toEqual(jazzRule);
  });

  it('removing a view between a view and an unreadable base keeps the view filtered', async () => {
    const S1 = { id: 'S1', name: 'S1', scope: 'shared', version: 1, base: 'preset:jazz', overlay: { values: { 'membership.rule.filter': badFilter }, unset: [] } } as unknown as StoredView;
    const S2 = { id: 'S2', name: 'S2', scope: 'shared', version: 1, base: 'S1', overlay: { values: { 'membership.rule.filter': jazzRule.rule.filter }, unset: [] } } as StoredView;
    const P = { id: 'P', name: 'P', scope: 'personal', version: 1, base: 'S2', overlay: { values: { ordering: byPlays }, unset: [] } } as StoredView;
    const storage = memory([S1, S2, P]);
    const views = createViewStore(songs, storage, { onInvalid: () => {} });
    await views.hydrate();
    await views.remove('S2');
    const again = createViewStore(songs, storage, { onInvalid: () => {} });
    await again.hydrate();
    again.select('P');
    expect(again.get().draft.membership).toEqual(jazzRule);
  });

  it('a link from a view that clears the unreadable filter opens it', async () => {
    const own = { id: 'own', name: 'Own', scope: 'personal', version: 1, base: 'j4', overlay: { values: { ordering: byPlays }, unset: ['membership.rule.filter'] } } as StoredView;
    const views = createViewStore(songs, memory([unreadableJazz, own]), { onInvalid: () => {} });
    await views.hydrate();
    views.select('own');
    const url = views.toUrlState();
    views.select(ALL_VIEW_ID);
    expect(views.fromUrlState(decodeViewUrlState(encodeViewUrlState(url))!)).toBe(true);
    expect(views.get().draft).toMatchObject({ membership: {}, ordering: byPlays });
  });

  it('removing a view over an unreadable base leaves its children inheriting it, not cleared', async () => {
    const G = { id: 'G', name: 'G', scope: 'shared', version: 1, overlay: { values: { 'membership.rule.filter': badFilter }, unset: [] } } as unknown as StoredView;
    const P = { id: 'P', name: 'P', scope: 'shared', version: 1, base: 'G', overlay: { values: { ordering: byPlays }, unset: [] } } as StoredView;
    const C = { id: 'C', name: 'C', scope: 'personal', version: 1, base: 'P', overlay: { values: { 'presentation.density': 'compact' }, unset: [] } } as unknown as StoredView;
    const storage = memory([G, P, C]);
    const views = createViewStore(songs, storage, { onInvalid: () => {} });
    await views.hydrate();
    await views.remove('P');
    const raw = (await storage.getOne('C')) as { base: string; overlay: { unset: string[] } };
    expect(raw.base).toBe('G');
    expect(raw.overlay.unset).not.toContain('membership.rule.filter');
    const again = createViewStore(songs, storage, { onInvalid: () => {} });
    await again.hydrate();
    expect(again.get().unreadable.C).toMatchObject({ showable: false });
  });

  it('a link that replaces a view\'s own unreadable filter, even with the value its base gives, is saved as chosen', async () => {
    const C = { id: 'C', name: 'C', scope: 'personal', version: 1, base: 'preset:jazz', overlay: { values: { 'membership.rule.filter': badFilter, ordering: byPlays }, unset: [] } } as unknown as StoredView;
    const storage = memory([C]);
    const views = createViewStore(songs, storage, { onInvalid: () => {} });
    await views.hydrate();
    expect(views.fromUrlState({ view: 'C', changes: { values: { 'membership.rule.filter': jazzRule.rule.filter }, unset: [] } })).toBe(true);
    expect(views.get()).toMatchObject({ activeId: 'C', modified: true });
    views.edit({ ordering: { kind: 'sort', keys: [{ field: 'title', desc: false }] } });
    expect(views.get().changes.values).toHaveProperty(['membership.rule.filter']); // an edit keeps the cover
    await views.save();
    const raw = (await storage.getOne('C')) as { overlay: { values: Record<string, unknown> } };
    expect(raw.overlay.values['membership.rule.filter']).toEqual(jazzRule.rule.filter);
    expect(views.get()).toMatchObject({ activeId: 'C', modified: false });
    expect(views.get().unreadable.C).toBeUndefined();

    // Cleared by the link over a base with no filter: saved as cleared.
    const D = { id: 'D', name: 'D', scope: 'shared', version: 1, overlay: { values: { 'membership.rule.filter': badFilter }, unset: [] } } as unknown as StoredView;
    const storage2 = memory([D]);
    const v2 = createViewStore(songs, storage2, { onInvalid: () => {} });
    await v2.hydrate();
    expect(v2.fromUrlState({ view: 'D', changes: { values: {}, unset: ['membership.rule.filter'] } })).toBe(true);
    v2.edit({ ordering: byPlays });
    await v2.save();
    const raw2 = (await storage2.getOne('D')) as { overlay: { values: Record<string, unknown>; unset: string[] } };
    expect(raw2.overlay.values['membership.rule.filter']).toBeUndefined();
    expect(raw2.overlay.unset).toContain('membership.rule.filter');
  });

  it('an unreadable ordering nobody changed stays inherited: in a link and in a tweak saved over it', async () => {
    const S = { id: 'S', name: 'S', scope: 'shared', version: 1, overlay: { values: { 'membership.rule.filter': jazzRule.rule.filter, ordering: { kind: 'shuffle', seed: 3 } }, unset: [] } } as unknown as StoredView;
    const storage = memory([S]);
    const views = createViewStore(songs, storage, { onInvalid: () => {} });
    await views.hydrate();
    views.select('S');
    expect(views.toUrlState()).toEqual({ view: 'S' });
    views.edit({ presentation: { ...views.get().draft.presentation, density: 'compact' } } as never);
    const mine = await views.saveAs('mine');
    const raw = (await storage.getOne(mine.id)) as { overlay: { values: Record<string, unknown>; unset: string[] } };
    expect(raw.overlay.values.ordering).toBeUndefined();
    expect(raw.overlay.unset).not.toContain('ordering');
  });

  it('revert after a link that replaces an unreadable filter keeps the replacement', async () => {
    const D = { id: 'D', name: 'D', scope: 'shared', version: 1, overlay: { values: { 'membership.rule.filter': badFilter, ordering: byPlays }, unset: [] } } as unknown as StoredView;
    const views = createViewStore(songs, memory([D]), { onInvalid: () => {} });
    await views.hydrate();
    expect(views.fromUrlState({ view: 'D', changes: { values: { 'membership.rule.filter': jazzRule.rule.filter, 'presentation.density': 'compact' }, unset: [] } } as never)).toBe(true);
    views.revert();
    expect(views.get().activeId).toBe('D');
    expect(views.get().draft.membership).toEqual(jazzRule);
    expect(views.get().changes.values).not.toHaveProperty(['presentation.density']);
    // an edited or cleared filter reverts to the link's, never to nothing
    views.edit({ membership: {} });
    views.revert();
    expect(views.get().draft.membership).toEqual(jazzRule);
    expect(views.get().modified).toBe(true);

    // a link that clears the unreadable filter and narrows another way reverts to all of it
    expect(views.fromUrlState({ view: 'D', changes: { values: { 'membership.rule.search': 'blue' }, unset: ['membership.rule.filter'] } } as never)).toBe(true);
    views.edit({ membership: {} });
    views.revert();
    expect(views.get().draft.membership).toEqual({ rule: { search: 'blue' } });
  });

  describe('follow-ups (#198)', () => {
    const vector = 'membership.rule.vector';
    const rec = (id: string, over: { base?: string; scope?: string; values?: Record<string, unknown>; unset?: string[] }) =>
      ({ id, name: id, scope: over.scope ?? 'shared', version: 1, ...(over.base ? { base: over.base } : {}), overlay: { values: over.values ?? {}, unset: over.unset ?? [] } }) as unknown as StoredView;
    const open = async (...records: StoredView[]) => {
      const storage = memory(records);
      const views = createViewStore(songs, storage, { onInvalid: () => {} });
      await views.hydrate();
      const overlayOf = async (id: string) => ((await storage.getOne(id)) as unknown as { overlay: { values: Record<string, unknown>; unset: string[] } }).overlay;
      return { storage, views, overlayOf };
    };

    it('a clear of a part this version does not know counts: the view is shown, and is not removed from under another', async () => {
      const { views, overlayOf } = await open(
        rec('B', { values: { [vector]: [1] } }),
        rec('V', { base: 'B', unset: [vector] }),
        rec('child', { base: 'V', scope: 'personal', values: { ordering: byPlays } }),
        rec('own', { base: 'V', scope: 'personal', unset: [vector] }),
      );
      expect(Object.keys(views.get().unreadable)).toEqual(['B']);
      views.select('V');
      expect(views.get().activeId).toBe('V');
      await expect(views.remove('V')).rejects.toThrow(/'child' rest on 'V'.*membership\.rule\.vector/);
      await views.remove('child');
      await views.remove('V'); // 'own' clears it itself
      expect((await overlayOf('own')).unset).toContain(vector);
      expect(views.get().unreadable.own).toBeUndefined();
    });

    it('the clear stays noted through a rename, a save and a refresh', async () => {
      const { views, overlayOf } = await open(rec('B', { values: { [vector]: [1] } }), rec('V', { base: 'B', unset: [vector] }));
      await views.rename('V', 'Renamed');
      views.select('V');
      views.edit({ ordering: byPlays });
      await views.save();
      expect(views.get().unreadable.V).toBeUndefined();
      await views.refresh();
      expect(views.get()).toMatchObject({ activeId: 'V', modified: false });
      expect((await overlayOf('V')).unset).toContain(vector);
    });

    it('what rests on a clear this version cannot write is not linked to, nor saved over, the view below it', async () => {
      const { views } = await open(rec('B', { values: { [vector]: [1] } }), rec('mine', { base: 'B', scope: 'personal', values: { 'membership.rule.filter': jazzRule.rule.filter }, unset: [vector] }));
      views.select('mine');
      const link = decodeViewUrlState(encodeViewUrlState(views.toUrlState()));
      expect(link!.view).toBe(ALL_VIEW_ID);
      expect(views.fromUrlState(link)).toBe(true);
      expect(views.get().draft.membership).toEqual(jazzRule);
      views.select('mine');
      await expect(views.saveAs('Over', { base: 'B' })).rejects.toThrow(/membership of 'B' cannot be read/);
    });

    it('refresh stays on a view whose unreadable filter a link replaced, and it can be saved as a personal view', async () => {
      const { views, overlayOf } = await open(unreadableJazz);
      expect(views.fromUrlState({ view: 'j4', changes: { values: { 'membership.rule.filter': jazzRule.rule.filter }, unset: [] } } as never)).toBe(true);
      await views.refresh();
      expect(views.get()).toMatchObject({ activeId: 'j4', modified: true });
      expect(views.get().draft.membership).toEqual(jazzRule);
      views.edit({ ordering: byPlays });
      views.revert();
      expect(views.get().draft.membership).toEqual(jazzRule);
      const mine = await views.saveAs('Mine');
      expect((await overlayOf(mine.id)).values['membership.rule.filter']).toEqual(jazzRule.rule.filter);
      expect(views.get()).toMatchObject({ activeId: mine.id, modified: false });
      expect(views.get().unreadable[mine.id]).toBeUndefined();
    });

    it('refresh goes to "All" when the changes replace only some of what cannot be read', async () => {
      const { storage, views } = await open(unreadableJazz);
      views.fromUrlState({ view: 'j4', changes: { values: { 'membership.rule.filter': jazzRule.rule.filter }, unset: [] } } as never);
      await storage.update('j4', { version: 2, overlay: { values: { 'membership.rule.filter': badFilter, [vector]: [1] }, unset: [] } } as never);
      await views.refresh();
      expect(views.get().activeId).toBe(ALL_VIEW_ID);
      expect(views.get().draft.membership).toEqual(jazzRule);
    });

    it('an unreadable ordering changed by hand and set back is no change; one a link set stays', async () => {
      const { views, overlayOf } = await open(rec('S', { values: { ordering: { kind: 'shuffle' } } }));
      views.select('S');
      const shown = views.get().draft.ordering;
      views.edit({ ordering: byPlays });
      expect(views.get().modified).toBe(true);
      views.edit({ presentation: { ...views.get().draft.presentation, density: 'compact' } } as never);
      views.edit({ ordering: shown });
      expect(Object.keys(views.get().changes.values)).toEqual(['presentation.density']);
      await views.save();
      expect((await overlayOf('S')).values.ordering).toEqual({ kind: 'shuffle' });

      expect(views.fromUrlState({ view: 'S', changes: { values: { ordering: shown }, unset: [] } } as never)).toBe(true);
      views.edit({ ordering: byPlays });
      views.edit({ ordering: shown });
      expect(views.get().changes.values.ordering).toEqual(shown);
      views.revert();
      views.edit({ ordering: byPlays });
      views.edit({ ordering: shown });
      expect(views.get().modified).toBe(false);
    });
  });

  it('is reported once, however often it is renamed and read again', async () => {
    const seen: unknown[] = [];
    const storage = memory([unreadableJazz]);
    const views = createViewStore(songs, storage, { onInvalid: (raw) => seen.push(raw) });
    await views.hydrate();
    await views.rename('j4', 'Renamed');
    await views.refresh();
    await views.setPinned('j4', true);
    await views.refresh();
    expect(seen).toHaveLength(1);
    const raw = (await storage.getOne('j4')) as { overlay: { values: Record<string, unknown> } };
    expect(raw.overlay.values['membership.rule.filter']).toEqual(badFilter); // kept as stored
    expect(views.get().unreadable.j4).toEqual({ parts: ['membership.rule.filter'], showable: false });
  });
});

describe('saved-view store follow-ups (#187)', () => {
  it('migrates each stored record once', async () => {
    let calls = 0;
    const rec = { id: 'm', name: 'M', scope: 'personal', version: 1, overlay: { values: { 'membership.rule.vector': [1] }, unset: [] } } as unknown as StoredView;
    const views = createViewStore(songs, memory([rec]), { migrate: (raw) => (calls++, raw), onInvalid: () => {} });
    await views.hydrate();
    expect(calls).toBe(1);
  });

  it('a link given before hydrate that turns out not to apply is reported', async () => {
    const seen: string[] = [];
    const views = createViewStore(songs, memory(), { onInvalid: (_raw, e) => seen.push((e as Error).message) });
    expect(views.fromUrlState({ view: 'someone-elses' })).toBe(true);
    await views.hydrate();
    expect(views.get().activeId).toBe(ALL_VIEW_ID);
    expect(seen).toEqual([expect.stringMatching(/'someone-elses' opens "All"/)]);
  });

  it('edit refuses a change that holds only the view\'s own fields', async () => {
    const views = createViewStore(songs, memory());
    await views.hydrate();
    expect(() => views.edit({ name: 'x' } as never)).toThrow(/'name' is the view's own/);
    expect(() => views.edit({ pinned: true, scope: 'shared' } as never)).toThrow(/are the view's own/);
    // a whole View passed in still edits its parts
    views.edit({ ...views.get().views[0]!, ordering: { kind: 'sort', keys: [{ field: 'plays', desc: true }] } } as never);
    expect(views.get().modified).toBe(true);
  });
});

describe('saved-view store follow-ups, review round 1 (#187)', () => {
  it('a provider that updates its records in place is read afresh each time', async () => {
    // It hands out its own objects and mutates them on update; a migrate that copies must not be memoised by identity.
    const m = new Map<string, any>([['a', { id: 'a', name: 'A', scope: 'personal', version: 1, overlay: { values: {}, unset: [] } }]]);
    const provider = {
      getList: async () => ({ data: [...m.values()], total: m.size }),
      getOne: async (id: string) => m.get(id),
      create: async (item: any) => (m.set(item.id, item), item),
      update: async (id: string, patch: object) => Object.assign(m.get(id), patch),
      delete: async (id: string) => void m.delete(id),
    } as unknown as ViewStoreProvider;
    const views = createViewStore(songs, provider, { migrate: (raw) => ({ ...(raw as object) }), onInvalid: () => {} });
    await views.hydrate();
    views.select('a');
    views.edit({ ordering: { kind: 'sort', keys: [{ field: 'plays', desc: true }] } } as never);
    await views.save();
    views.edit({ presentation: { mode: 'grid' } } as never);
    await views.save(); // threw StaleViewError (version 2, now 1) with a store-wide memo
    expect(m.get('a').version).toBe(3);
  });

  it('a view whose id is __proto__ and that holds an unreadable part is listed as unreadable', async () => {
    const rec = JSON.parse('{"id":"__proto__","name":"P","scope":"personal","version":1,"overlay":{"values":{"membership.rule.vector":[1]},"unset":[]}}');
    const views = createViewStore(songs, memory([rec]), { onInvalid: () => {} });
    await views.hydrate();
    expect(Object.keys(views.get().unreadable)).toContain('__proto__');
  });
});

describe('saved-view store: what a link or a refresh left does not outlive it (#198)', () => {
  const F = 'membership.rule.filter';
  const badFilter = { field: 'stars', operator: 'fuzzyNear', value: 4 };
  const f = (value: string) => ({ field: 'genre', operator: 'eq', value });
  const sort = (field: string) => ({ kind: 'sort', keys: [{ field }] });
  const over = (id: string, values: Record<string, unknown> = {}) => ({ id, name: id, scope: 'shared', version: 1, overlay: { values, unset: [] } }) as unknown as StoredView;
  const open = async (...records: StoredView[]) => {
    const storage = memory(records);
    const views = createViewStore(songs, storage, { onInvalid: () => {} });
    await views.hydrate();
    const remote = async (id: string, values: Record<string, unknown>) => {
      const { version } = (await storage.getOne(id)) as StoredView;
      await storage.update(id, { version: version + 1, overlay: { values, unset: [] } } as never);
      await views.refresh();
    };
    return { storage, views, remote };
  };

  it('revert goes back to what covered the view when it became unreadable, not to an older link', async () => {
    const { views, remote } = await open(over('j', { [F]: badFilter }));
    views.fromUrlState({ view: 'j', changes: { values: { [F]: f('LINK') }, unset: [] } } as never);
    await remote('j', { [F]: f('readable') });
    views.select('j');
    views.edit({ membership: { rule: { filter: f('EDIT') } } } as never);
    await remote('j', { [F]: badFilter });
    views.revert();
    expect(views.get().activeId).toBe('j');
    expect(views.get().draft.membership.rule?.filter).toEqual(f('EDIT'));

    const saved = await open(over('j', { [F]: badFilter }));
    saved.views.fromUrlState({ view: 'j', changes: { values: { [F]: f('LINK') }, unset: [] } } as never);
    await saved.views.save();
    saved.views.edit({ membership: { rule: { filter: f('EDIT') } } } as never);
    await saved.remote('j', { [F]: badFilter });
    saved.views.revert();
    expect(saved.views.get().draft.membership.rule?.filter).toEqual(f('EDIT'));
  });

  it('an ordering a link set is the link\'s until it is saved, or the view selected again', async () => {
    const later = { kind: 'shuffle' };
    for (const leave of ['save', 'select'] as const) {
      const { storage, views, remote } = await open(over('S', leave === 'select' ? { ordering: later } : {}));
      views.fromUrlState({ view: 'S', changes: { values: { ordering: sort('plays') }, unset: [] } } as never);
      if (leave === 'save') {
        await views.save();
        await remote('S', { ordering: later });
      } else views.select('S');
      const shown = views.get().draft.ordering;
      views.edit({ ordering: sort('genre') } as never);
      views.edit({ ordering: shown } as never);
      expect(views.get().modified, leave).toBe(false);
      expect(((await storage.getOne('S')) as StoredView).overlay.values.ordering).toEqual(later);
    }
  });

  it('an ordering chosen while the view was readable survives an edit of another part', async () => {
    const { views, remote } = await open(over('S', { ordering: sort('genre') }));
    views.select('S');
    const fallback = views.get().views.find((v) => v.id === ALL_VIEW_ID)!.ordering;
    views.edit({ ordering: fallback } as never);
    await remote('S', { ordering: { kind: 'shuffle' } });
    views.edit({ presentation: { density: 'compact' } } as never);
    expect(views.get().changes.values.ordering).toEqual(fallback);
  });

  it('a base rewritten while saveAs runs does not leave the new view shown without its filter', async () => {
    const { storage, views, remote } = await open(over('j'));
    views.select('j');
    views.edit({ ordering: sort('plays') } as never);
    const create = storage.create.bind(storage);
    let go!: () => void;
    const gate = new Promise<void>((done) => (go = done));
    let asked!: () => void;
    const creating = new Promise<void>((done) => (asked = done));
    storage.create = async (x: never) => (asked(), await gate, create(x));
    const saving = views.saveAs('Mine');
    await creating; // after the last read of the base
    await remote('j', { [F]: badFilter });
    go();
    await saving;
    const { activeId, unreadable, changes, modified } = views.get();
    expect([activeId, unreadable.mine?.showable]).toEqual(['mine', false]);
    expect(modified).toBe(true); // what is shown is said to be a change over it, so not taken for what it holds
    expect([...Object.keys(changes.values), ...changes.unset]).toContain(F);
  });
});

describe('remove, when what it reads is late, gone or cannot be read (#187)', () => {
  const FILTER = 'membership.rule.filter';
  const jazz = { field: 'genre', operator: 'eq', value: 'jazz' };
  const stored = (id: string, base?: string, values: object = {}, unset: string[] = []) =>
    ({ id, name: id, scope: 'shared', version: 1, ...(base ? { base } : {}), overlay: { values, unset } }) as unknown as StoredView;
  const open = async (rows: StoredView[]) => {
    const storage = memory(rows);
    const views = createViewStore(songs, storage, { onInvalid: () => {} });
    await views.hydrate();
    return { storage, views };
  };
  /** The filter a new store shows for a view: what was really stored. */
  const filterOf = async (storage: ReturnType<typeof memory>, id: string) => {
    const views = createViewStore(songs, storage, { onInvalid: () => {} });
    await views.hydrate();
    return views.get().views.find((v) => v.id === id)?.membership.rule?.filter;
  };

  it('a view already deleted elsewhere: the ones left over it keep their filter', async () => {
    const { storage, views } = await open([stored('a', undefined, { [FILTER]: jazz }), stored('mine', 'a')]);
    await storage.delete('a');
    expect(await views.remove('a')).toEqual({ rebased: ['mine'] });
    expect(await filterOf(storage, 'mine')).toEqual(jazz);
  });

  it('a list that lags hides neither a view just saved over it, nor where one was moved to', async () => {
    const { storage, views } = await open([stored('a', undefined, { [FILTER]: jazz }), stored('b', 'a'), stored('c', 'b')]);
    const old = structuredClone(await storage.getList({}));
    views.select('a');
    await views.saveAs('mine', { id: 'mine', base: 'a' });
    storage.getList = async () => structuredClone(old);
    expect(await views.remove('b')).toEqual({ rebased: ['c'] });
    expect((await views.remove('a')).rebased.sort()).toEqual(['c', 'mine']);
    expect(views.get()).toMatchObject({ activeId: 'mine', modified: false });
    storage.getList = memory([(await storage.getOne('c')) as StoredView, (await storage.getOne('mine')) as StoredView]).getList;
    expect([await filterOf(storage, 'c'), await filterOf(storage, 'mine')]).toEqual([jazz, jazz]);
  });

  it('a list that leaves out the view below: a filter cleared over it stays cleared', async () => {
    const { storage, views } = await open([stored('a', undefined, { [FILTER]: jazz }), stored('b', 'a'), stored('c', 'b', {}, [FILTER])]);
    const list = storage.getList;
    storage.getList = async (params) => {
      const answer = await list(params);
      return { ...answer, data: answer.data.filter((v) => v.id !== 'a') };
    };
    await views.remove('b');
    expect(await storage.getOne('c')).toMatchObject({ base: 'a', overlay: { unset: [FILTER] } });
  });

  it('bases that form a loop, with a filter this version cannot read further round: refused', async () => {
    const newer = { field: 'genre', operator: 'fromANewerVersion', value: 1 };
    const { storage, views } = await open([stored('b', 'd'), stored('d', 'e'), stored('e', 'b', { [FILTER]: newer })]);
    await expect(views.remove('d')).rejects.toThrow("have parts this version cannot read");
    expect(await storage.getOne('b')).toMatchObject({ base: 'd', version: 1 });
  });

  it('a view over it that becomes unreadable while another is moved: refused, and it stays', async () => {
    const { storage, views } = await open([stored('a', undefined, { [FILTER]: jazz }), stored('c1', 'a'), stored('c2', 'a')]);
    const update = storage.updateIfVersion!;
    storage.updateIfVersion = async (id, body, expected) => {
      if (id === 'c1') {
        await storage.update('c2', { scope: 'someNewScope', version: 2 } as never);
        await views.refresh();
      }
      return update(id, body, expected);
    };
    await expect(views.remove('a')).rejects.toThrow("'c2' rest on 'a' and cannot be read");
    expect(await storage.getOne('a')).toMatchObject({ id: 'a' });
  });

  it('two renames asked for before it, the first refused: a version nobody saw is not deleted', async () => {
    const { storage, views } = await open([stored('a')]);
    await storage.update('a', { version: 2, overlay: { values: { [FILTER]: jazz }, unset: [] } } as never);
    const [first, second, removed] = await Promise.allSettled([views.rename('a', 'x'), views.rename('a', 'y'), views.remove('a')]);
    expect([first.status, second.status, removed.status]).toEqual(['rejected', 'fulfilled', 'rejected']);
    expect(await storage.getOne('a')).toMatchObject({ version: 3, overlay: { values: { [FILTER]: jazz } } });
  });

  it('a storage that fills in `pinned: false` is no change by someone else', async () => {
    const { storage, views } = await open([]);
    await views.saveAs('n', { id: 'n' });
    await storage.update('n', { pinned: false });
    expect(await views.remove('n')).toEqual({ rebased: [] });
  });

  it('when it fails, a version read meanwhile is shown; one gone meanwhile can be removed again', async () => {
    const { storage, views } = await open([stored('a'), stored('c', 'a')]);
    const update = storage.updateIfVersion!;
    const failAfter = (change: () => Promise<unknown>) => {
      storage.updateIfVersion = async () => {
        await change();
        await views.refresh();
        throw new Error('offline');
      };
    };
    failAfter(() => storage.update('a', { version: 2, name: 'theirs' }));
    await expect(views.remove('a')).rejects.toThrow('offline');
    expect(views.get().views.find((v) => v.id === 'a')).toMatchObject({ name: 'theirs' });
    failAfter(() => storage.delete('a'));
    await expect(views.remove('a')).rejects.toThrow('offline');
    storage.updateIfVersion = update;
    expect(await views.remove('a')).toEqual({ rebased: ['c'] });
    expect(await storage.getOne('c')).toMatchObject({ base: null });
  });

  /** Lists that leave some views out. */
  const leaveOut = (storage: ReturnType<typeof memory>, ...ids: string[]) => {
    const list = storage.getList;
    storage.getList = async (params) => {
      const answer = await list(params);
      return { ...answer, data: answer.data.filter((v) => !ids.includes(v.id)) };
    };
    return () => (storage.getList = list);
  };

  it('a view a list leaves out and that cannot be read by itself does not block the removal of another', async () => {
    const { storage, views } = await open([stored('a'), stored('x')]);
    leaveOut(storage, 'x');
    const read = storage.getVersioned!;
    storage.getVersioned = async (id) => {
      if (id === 'x') throw Object.assign(new Error('Forbidden'), { status: 403 });
      return read(id);
    };
    expect(await views.remove('a')).toEqual({ rebased: [] });
    expect(views.get().views.map((v) => v.id)).toContain('x');
  });

  it('a view below the removed one that cannot be read: refused, and what rests on the removed one keeps its filter', async () => {
    const { storage, views } = await open([stored('b', undefined, { [FILTER]: jazz }), stored('a', 'b', { [FILTER]: jazz }), stored('c', 'a')]);
    await storage.delete('b');
    const read = storage.getVersioned!;
    storage.getVersioned = async (id) => {
      if (id === 'b') throw Object.assign(new Error('Service unavailable'), { status: 503 });
      return read(id);
    };
    await expect(views.remove('a')).rejects.toThrow('Service unavailable');
    expect(await filterOf(storage, 'c')).toEqual(jazz);
    storage.getVersioned = read;
    expect(await views.remove('a')).toEqual({ rebased: ['c'] });
    expect(await filterOf(storage, 'c')).toEqual(jazz);
  });

  it('an unreadable view a list leaves out still counts: over the removed one, or below it', async () => {
    const team = (id: string, base?: string, values: object = {}) => ({ ...stored(id, base, values), scope: 'someNewScope' }) as unknown as StoredView;
    const over = await open([stored('a', undefined, { [FILTER]: jazz }), team('c', 'a')]);
    leaveOut(over.storage, 'c');
    await expect(over.views.remove('a')).rejects.toThrow('cannot be read by this version');
    const below = await open([team('u', undefined, { [FILTER]: jazz }), stored('b', 'u'), stored('c', 'b', {}, [FILTER])]);
    leaveOut(below.storage, 'u');
    await below.views.remove('b');
    expect(await below.storage.getOne('c')).toMatchObject({ base: 'u', overlay: { unset: [FILTER] } });
  });

  it('a read of all views that ends after a later one does not undo it', async () => {
    const { storage, views } = await open([stored('a')]);
    const list = storage.getList;
    let answer = () => {};
    storage.getList = async (params) => {
      const old = await list(params);
      await new Promise<void>((resolve) => (answer = resolve));
      return old;
    };
    const slow = views.refresh();
    await new Promise((resolve) => setTimeout(resolve));
    storage.getList = list;
    await storage.create(stored('theirs', 'a'));
    await views.refresh();
    answer();
    await slow;
    expect(views.get().views.map((v) => v.id)).toContain('theirs');
  });

  it('deleted elsewhere, and a refresh that lands first: the view left over it is still moved', async () => {
    const { storage, views } = await open([stored('a', undefined, { [FILTER]: jazz }), stored('c', 'a')]);
    await storage.delete('a');
    const read = storage.getVersioned!;
    storage.getVersioned = async (id) => {
      storage.getVersioned = read;
      await views.refresh();
      return read(id);
    };
    expect(await views.remove('a')).toEqual({ rebased: ['c'] });
    expect(await filterOf(storage, 'c')).toEqual(jazz);
  });

  it('removed twice at once over a list that lags: a view just saved is not forgotten', async () => {
    const { storage, views } = await open([stored('b', undefined, { [FILTER]: jazz }), stored('x')]);
    await views.saveAs('mine', { id: 'mine', base: 'b' });
    const back = leaveOut(storage, 'mine');
    await Promise.all([views.remove('x'), views.remove('x')]);
    expect((await views.remove('b')).rebased).toEqual(['mine']);
    back();
    expect(await storage.getOne('mine')).toMatchObject({ base: null });
  });
});

describe('saved-view store: edge cases (#221)', () => {
  const rockRule = { rule: { filter: { field: 'genre', operator: 'eq' as const, value: 'rock' } } };
  const over = (id: string, genre: string | undefined, more: Partial<StoredView> = {}): StoredView => ({
    id, name: id, scope: 'shared', version: 1,
    overlay: { values: genre ? { 'membership.rule.filter': { field: 'genre', operator: 'eq', value: genre } } : {}, unset: [] } as StoredView['overlay'],
    ...more,
  });
  const opened = async (records: StoredView[], wrap: (p: ReturnType<typeof memory>) => ViewStoreProvider = (p) => p) => {
    const storage = memory(records);
    const reports: string[] = [];
    const views = createViewStore(songs, wrap(storage), { onInvalid: (_raw, e) => reports.push((e as Error).message) });
    await views.hydrate();
    return { storage, views, reports };
  };

  it('another view picked while saveAs runs stays the one shown, as it is', async () => {
    for (const go of ['select', 'link'] as const) {
      const { views } = await opened([over('team', 'jazz')]);
      views.edit({ ordering: byPlays });
      const saving = views.saveAs('Most played');
      if (go === 'select') views.select('team');
      else views.fromUrlState({ view: 'team' });
      expect(await saving).toMatchObject({ id: 'most-played', ordering: byPlays });
      expect(views.get()).toMatchObject({ activeId: 'team', modified: false, draft: { membership: jazzRule } });
    }
  });

  it('an edit of the same view while saveAs runs is an unsaved change over the new view', async () => {
    const { views } = await opened([]);
    const saving = views.saveAs('Mine');
    views.edit({ ordering: byPlays });
    await saving;
    expect(views.get()).toMatchObject({ activeId: 'mine', modified: true, draft: { ordering: byPlays } });
  });

  it('saveAs over a view deleted elsewhere saves all that is shown', async () => {
    const { storage, views } = await opened([over('team', 'jazz')]);
    views.select('team');
    await storage.delete('team');
    views.edit({ ordering: byPlays });
    expect(await views.saveAs('Mine')).toMatchObject({ membership: jazzRule, ordering: byPlays });
    expect(((await storage.getOne('mine')) as StoredView).base ?? null).toBeNull();
    expect(views.get()).toMatchObject({ activeId: 'mine', modified: false });
    await views.refresh();
    expect(views.get()).toMatchObject({ activeId: 'mine', modified: false, draft: { membership: jazzRule, ordering: byPlays } });
  });

  it('saveAs over a view changed elsewhere looks as what was shown, also after the next read', async () => {
    const rewrite = (filter: unknown) => (storage: ReturnType<typeof memory>) => storage.update('team', { version: 2, overlay: { values: { 'membership.rule.filter': filter }, unset: [] } } as never);
    const cases = {
      'another filter': ['team', rewrite(rockRule.rule.filter)],
      'a filter this version cannot read': ['team', rewrite({ field: 'genre', operator: 'soundsLike', value: 'jazz' })],
      'the one below it changed': ['mid', rewrite(rockRule.rule.filter)],
      'the one below it deleted': ['mid', (storage: ReturnType<typeof memory>) => storage.delete('team')],
    } as const;
    for (const [what, [from, change]] of Object.entries(cases)) {
      const { storage, views } = await opened([over('team', 'jazz'), over('mid', undefined, { base: 'team' })]);
      views.select(from);
      views.edit({ ordering: byPlays });
      await change(storage);
      await views.saveAs('Mine');
      for (const _ of ['saved', 'read again']) {
        expect(views.get(), what).toMatchObject({ activeId: 'mine', modified: false, draft: { membership: jazzRule, ordering: byPlays } });
        expect(views.get().unreadable.mine?.showable ?? true, what).toBe(true);
        await views.refresh();
      }
    }
  });

  it('a view picked while saveAs runs keeps what is shown when the base turned unreadable', async () => {
    for (const to of ['team', 'other']) {
      const { storage, views } = await opened([over('team', 'jazz'), over('other', undefined, { base: 'team' })]);
      views.select('team');
      views.edit({ ordering: byPlays });
      await storage.update('team', { version: 2, overlay: { values: { 'membership.rule.filter': { field: 'genre', operator: 'soundsLike', value: 'jazz' } }, unset: [] } } as never);
      const create = storage.create;
      let go!: () => void;
      const gate = new Promise<void>((done) => (go = done));
      storage.create = async (x: never) => (await gate, create(x));
      const saving = views.saveAs('Mine');
      views.select(to);
      go();
      await saving;
      expect(views.get().draft.membership, to).toEqual(jazzRule);
    }
  });

  it('a refused saveAs leaves nothing behind, also for a refresh in flight', async () => {
    const { storage, views } = await opened([over('team', 'jazz')]);
    views.select('team');
    views.edit({ ordering: byPlays });
    await storage.create(over('below', 'rock') as never);
    await storage.update('team', { version: 2, base: 'below', overlay: { values: {}, unset: [] } } as never);
    const { create, getList } = storage;
    let list!: () => void;
    const listed = new Promise<void>((done) => (list = done));
    storage.getList = async (q) => { const got = structuredClone(await getList(q)); await listed; return got; };
    let refuse!: () => void;
    const refused = new Promise<void>((done) => (refuse = done));
    let asked!: () => void;
    const creating = new Promise<void>((done) => (asked = done));
    storage.create = async () => { asked(); await refused; throw new Error('refused'); };
    const refreshing = views.refresh();
    const saving = views.saveAs('Mine').catch((e: Error) => e.message);
    await creating;
    list();
    await refreshing;
    refuse();
    expect(await saving).toBe('refused');
    storage.create = create;
    expect(views.get().views.map((v) => v.id)).toEqual(expect.arrayContaining(['team', 'below']));
    expect(views.get()).toMatchObject({ activeId: 'team', unreadable: {} });
  });

  it('saveAs says a default ordering outright over a base whose ordering only a newer version reads', async () => {
    const { storage, views } = await opened([over('team', 'jazz')]);
    views.select('team');
    views.edit({ presentation: { mode: 'grid' } } as never);
    await storage.update('team', { version: 2, overlay: { values: { 'membership.rule.filter': jazzRule.rule.filter, ordering: { kind: 'random' } }, unset: [] } } as never);
    await views.saveAs('Mine');
    const mine = (await storage.getOne('mine')) as StoredView;
    expect(mine.base).toBe('team');
    expect('ordering' in mine.overlay.values || mine.overlay.unset.includes('ordering' as never)).toBe(true);
  });

  it('saveAs over a view whose new filter cannot be read, with none shown, rests on nothing', async () => {
    const { storage, views } = await opened([over('team', undefined)]);
    views.select('team');
    await storage.update('team', { version: 2, overlay: { values: { 'membership.rule.filter': { field: 'genre', operator: 'soundsLike', value: 'x' } }, unset: [] } } as never);
    views.edit({ ordering: byPlays });
    await views.saveAs('Mine');
    expect(((await storage.getOne('mine')) as StoredView).base ?? null).toBeNull();
    await views.refresh();
    expect(views.get()).toMatchObject({ activeId: 'mine', modified: false, draft: { membership: {}, ordering: byPlays } });
  });

  it('over a view that cannot be read, only what that one holds is unknown', async () => {
    const odd = { scope: 'everyone' as never };
    const { views } = await opened([
      over('grid', undefined, { ...odd, overlay: { values: { 'presentation.mode': 'grid' }, unset: [] } as never }),
      over('overGrid', undefined, { base: 'grid' }),
      over('jazz', 'jazz', odd),
      over('own', 'rock', { base: 'jazz' }),
      over('inherits', undefined, { base: 'jazz' }),
      over('between', undefined, { ...odd, base: 'jazz' }),
      over('far', undefined, { base: 'between' }),
      over('noBase', undefined, { ...odd, base: 3 as never }),
      over('overNoBase', 'rock', { base: 'noBase' }),
    ]);
    const { unreadable } = views.get();
    expect(unreadable.overGrid).toEqual({ parts: ['presentation.mode'], showable: true });
    expect(unreadable.own).toBeUndefined();
    expect(unreadable.overNoBase!.parts).toContain('presentation.density'); // it may hold any part
    for (const id of ['inherits', 'far', 'overNoBase']) expect(unreadable[id]).toMatchObject({ showable: false });
    views.select('own');
    expect(views.get().draft.membership).toEqual(rockRule);
  });

  it('a view whose base is missing is not shown as if unfiltered, and says why', async () => {
    const { views, reports } = await opened([over('mine', undefined, { base: 'gone' })]);
    expect(views.get().unreadable.mine).toMatchObject({ showable: false });
    expect(() => views.select('mine')).toThrow(/its base 'gone' does not exist/);
    expect(reports.join()).toMatch(/view 'mine': its base 'gone' does not exist/);
    // A link that says the whole membership opens it, and a save then makes it whole again.
    const all = ['membership.rule.filter', 'membership.rule.search', 'membership.pinned', 'membership.excluded', 'membership.limit'];
    const link = { view: 'mine', changes: { values: { 'membership.rule.filter': jazzRule.rule.filter }, unset: all.slice(1) } };
    expect(views.fromUrlState(link as never)).toBe(true);
    await views.save();
    expect(views.get().unreadable.mine?.showable ?? true).toBe(true);
    expect(views.get().draft.membership).toEqual(jazzRule);
  });

  it('a save of a view whose bases loop keeps its filter', async () => {
    const { storage, views } = await opened([over('a', 'jazz', { base: 'b' }), over('b', undefined, { base: 'a' })]);
    views.select('a');
    views.edit({ ordering: byPlays });
    await views.save();
    expect(views.get()).toMatchObject({ modified: false, draft: { membership: jazzRule, ordering: byPlays } });
    const again = createViewStore(songs, storage, { onInvalid: () => {} });
    await again.hydrate();
    expect(again.get().views.find((v) => v.id === 'a')).toMatchObject({ membership: jazzRule, ordering: byPlays });
  });

  it('a list that lags neither puts an older version back, nor drops a view just saved', async () => {
    let late: { data: unknown[]; total: number } | undefined;
    const { storage, views } = await opened([over('team', 'jazz')], (p) => ({ ...plain(p), getList: async (q) => late ?? p.getList(q) }));
    late = await storage.getList({});
    late = { ...late, data: structuredClone(late.data) };
    await views.rename('team', 'Team jazz');
    await views.saveAs('Mine', { scope: 'shared' });
    await views.refresh();
    expect(views.get()).toMatchObject({ activeId: 'mine' });
    expect(views.get().views.map((v) => v.name).slice(2)).toEqual(['Team jazz', 'Mine']);
    await storage.delete('team');
    late = undefined;
    await views.refresh();
    expect(views.get().views.map((v) => v.id).slice(2)).toEqual(['mine']);
  });

  it('a list that lags keeps the order, does not bring back a removed view, and a base it leaves out is read', async () => {
    let late: ((data: any[]) => any[]) | undefined;
    const { storage, views } = await opened([over('a', 'jazz'), over('b', undefined, { base: 'a' }), over('c', 'rock')], (p) => ({
      ...plain(p),
      getList: async (q) => { const got = await p.getList(q); return late ? { ...got, data: late(structuredClone(got.data)) } : got; },
    }));
    const names = () => views.get().views.slice(2).map((v) => v.name);
    const old = structuredClone((await storage.getList({})).data);
    await views.rename('a', 'A');
    late = () => old;
    await views.refresh();
    expect(names()).toEqual(['A', 'b', 'c']);
    late = undefined;
    await views.remove('c');
    late = () => old;
    await views.refresh();
    expect(names()).toEqual(['A', 'b']);
    late = (data) => data.filter((v) => v.id !== 'a');
    const fresh = createViewStore(songs, { ...plain(storage), getList: async (q) => { const got = await storage.getList(q); return { ...got, data: late!(got.data) }; } });
    await fresh.hydrate();
    fresh.select('b');
    expect(fresh.get().draft.membership).toEqual(jazzRule);
  });

  it('an explicit part equal to the default stays in the record over a base that cannot be read', async () => {
    const { storage, views } = await opened([
      over('odd', undefined, { overlay: 'broken' as never }),
      over('mine', 'jazz', { base: 'odd', overlay: { values: { 'presentation.mode': 'table' }, unset: [] } as never }),
    ]);
    const parts = ['membership.rule.filter', 'membership.rule.search', 'membership.pinned', 'membership.excluded', 'membership.limit'];
    expect(views.fromUrlState({ view: 'mine', changes: { values: {}, unset: parts } } as never)).toBe(true);
    await views.save();
    expect(((await storage.getOne('mine')) as StoredView).overlay.values).toMatchObject({ 'presentation.mode': 'table' });
  });

  it('the id of an unreadable record that is gone is free; one still there is not', async () => {
    const { storage, views } = await opened([over('jazz', 'jazz', { scope: 'everyone' as never }), over('rock', 'rock', { scope: 'everyone' as never })]);
    await storage.delete('jazz');
    expect((await views.saveAs('Jazz')).id).toBe('jazz');
    expect((await views.saveAs('Rock')).id).toBe('rock-2');
    await expect(views.saveAs('Rock', { id: 'rock' })).rejects.toThrow(/already exists/);
  });

  /** A repeatable random number source. */
  const randomOf = (seed: number) => () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
  /** Random calls on `stores` stores over one storage; with `overlap`, not waiting for each other. Then a new store reads what is left. */
  const play = async (seed: number, { stores, overlap }: { stores: number; overlap: boolean }) => {
    const random = randomOf(seed);
    const pick = <X,>(of: readonly X[]): X => of[Math.floor(random() * of.length)]!;
    const storage = memory([]);
    const slow = async () => { for (let n = Math.floor(random() * 6); n > 0; n--) await null; };
    const provider = Object.fromEntries(
      Object.entries(overlap ? storage : plain(storage)).map(([name, f]) => [name, name === 'getCapabilities' ? f : async (...args: unknown[]) => { await slow(); const out = await (f as any)(...args); await slow(); return out; }]),
    ) as unknown as ViewStoreProvider;
    const all = await Promise.all(Array.from({ length: stores }, async () => { const v = createViewStore(songs, provider, { onInvalid: () => {} }); await v.hydrate(); return v; }));
    const look = ({ membership, ordering, presentation }: Pick<View, 'membership' | 'ordering' | 'presentation'>) => JSON.parse(JSON.stringify({ membership, ordering, presentation }));
    const looks = new Map<string, unknown>();
    const running: Promise<unknown>[] = [];
    for (let step = 0; step < 14; step++) {
      const views = pick(all);
      const { views: list } = views.get();
      const mine = list.filter((v) => v.scope !== 'system');
      const run = async () => {
        const what = random();
        if (what < 0.3) {
          const shown = look(views.get().draft);
          const saved = await views.saveAs(`V${step}`, { scope: pick(['shared', 'personal']) });
          looks.set(saved.id, shown);
        } else if (what < 0.5) views.select(pick(list).id);
        else if (what < 0.75) views.edit(pick([{ ordering: byPlays }, { membership: rockRule }, { membership: jazzRule }, { presentation: { mode: 'grid' } }]) as never);
        else if (what < 0.85 && mine.length) await views.remove(pick(mine).id);
        else if (what < 0.92 && mine.length) await views.rename(pick(mine).id, `N${step}`);
        else await views.refresh();
      };
      const done = run().catch(() => undefined); // a stale write, or a view gone meanwhile
      if (overlap) running.push(done);
      else await done;
      if (random() < 0.5) await slow();
    }
    await Promise.all(running);
    const after = createViewStore(songs, storage, { onInvalid: () => {} });
    await after.hydrate();
    const { data } = await storage.getList({});
    for (const rec of data as StoredView[]) {
      if (rec.base != null && !after.get().views.some((v) => v.id === rec.base)) throw new Error(`seed ${seed}: '${rec.id}' rests on '${rec.base}', which is gone`);
      const now = look(after.get().views.find((v) => v.id === rec.id)!);
      if (looks.has(rec.id)) expect(now, `seed ${seed}: the look of '${rec.id}'`).toEqual(looks.get(rec.id));
    }
    for (const views of all) if (!views.get().views.some((v) => v.id === views.get().activeId)) throw new Error(`seed ${seed}: shows a view it does not have`);
  };
  const SEEDS = Number(process.env.VIEW_SEEDS ?? 150);
  it.each([
    ['one store, calls that overlap', { stores: 1, overlap: true }],
    ['two stores, one call after another', { stores: 2, overlap: false }],
  ])('random calls never change the look of a view, nor leave one over nothing: %s', async (_name, how) => {
    for (let seed = 1; seed <= SEEDS; seed++) await play(seed, how);
  });
});

describe('a base that changes, or goes, elsewhere (#233, #234, #238)', () => {
  const genre = (value: string) => ({ rule: { filter: { field: 'genre', operator: 'eq' as const, value } } });
  const over = (value: string) => ({ values: { 'membership.rule.filter': genre(value).rule.filter }, unset: [] });
  const team = { id: 'team', name: 'Team', scope: 'shared', version: 1, overlay: over('jazz') } as unknown as StoredView;
  const mine = { id: 'mine', name: 'Mine', scope: 'personal', version: 1, base: 'team', overlay: over('rock') } as unknown as StoredView;
  /** A filter from a version of zodal that is newer than this one. */
  const newer = { field: 'genre', operator: 'soundsLike', value: 'x' };
  const open = async (records: StoredView[], id = 'mine') => {
    const p = memory(records);
    const invalid: string[] = [];
    const views = createViewStore(songs, plain(p), { onInvalid: (_raw, e) => invalid.push((e as Error).message) });
    await views.hydrate();
    if (id) views.select(id);
    /** What someone else's app shows of it. */
    const elsewhere = async (view = 'mine') => { const other = createViewStore(songs, plain(p), { onInvalid: () => {} }); await other.hydrate(); return other.get().views.find((v) => v.id === view); };
    return { p, views, elsewhere, invalid };
  };

  describe('save (#234)', () => {
    it('keeps a part set to what the base held when it was read', async () => {
      const { p, views, elsewhere } = await open([team, mine]);
      await p.update('team', { overlay: over('pop') as never, version: 2 });
      views.edit({ membership: genre('jazz') });
      const saved = await views.save();
      expect(saved.membership).toEqual(genre('jazz'));
      expect(views.get().modified).toBe(false);
      await views.refresh();
      expect(views.get().draft.membership).toEqual(genre('jazz'));
      expect((await elsewhere())!.membership).toEqual(genre('jazz'));
    });

    it('leaves what was not changed to the base, and what still equals it', async () => {
      const { p, views, elsewhere } = await open([team, { ...mine, overlay: { values: {}, unset: [] } }]);
      await p.update('team', { overlay: over('pop') as never, version: 2 });
      views.edit({ ordering: byPlays });
      await views.save();
      expect(Object.keys((await p.getOne('mine')).overlay.values)).toEqual(['ordering']);
      expect((await elsewhere())!.membership).toEqual(genre('pop'));
      await views.refresh();
      views.edit({ membership: genre('rock') });
      await views.save();
      views.edit({ membership: genre('pop') });
      await views.save();
      expect(Object.keys((await p.getOne('mine')).overlay.values)).toEqual(['ordering']);
    });

    it('a filter cleared where the base held none, which it does now', async () => {
      const { p, views, elsewhere } = await open([{ ...team, overlay: { values: {}, unset: [] } }, mine]);
      await p.update('team', { overlay: over('pop') as never, version: 2 });
      views.edit((draft) => ({ ...draft, membership: {} }));
      await views.save();
      expect((await elsewhere())!.membership).toEqual({});
    });

    it('while the base is being saved here, and over a base of the base', async () => {
      const top = { ...team, id: 'top', name: 'Top' };
      const { p, views, elsewhere } = await open([top, { ...team, base: 'top', overlay: { values: {}, unset: [] } } as StoredView, mine], 'top');
      const { update } = p;
      let go = () => {};
      const held = new Promise<void>((resolve) => { go = resolve; });
      p.update = (async (id: string, patch: never) => { if (id === 'top') await held; return update(id, patch); }) as never;
      views.edit({ membership: genre('pop') });
      const first = views.save();
      views.select('mine');
      views.edit({ membership: genre('jazz') });
      const second = views.save();
      go();
      await Promise.all([first, second]);
      expect((await elsewhere('top'))!.membership).toEqual(genre('pop'));
      expect((await elsewhere())!.membership).toEqual(genre('jazz'));
    });

    it('a part that was not changed follows a base that is still being saved here', async () => {
      const { p, views, elsewhere } = await open([team, { ...mine, overlay: { values: {}, unset: [] } } as StoredView], 'team');
      views.edit({ membership: genre('pop') });
      const first = views.save();
      views.select('mine');
      views.edit({ ordering: byPlays });
      await Promise.all([first, views.save()]);
      expect(Object.keys((await p.getOne('mine')).overlay.values)).toEqual(['ordering']);
      expect((await elsewhere())!.membership).toEqual(genre('pop'));
    });

    it('waiting for the base does not undo what someone else saved meanwhile', async () => {
      const { p, views, elsewhere } = await open([{ ...team, base: undefined } as StoredView, mine], 'team');
      const { update } = p;
      let go = () => {};
      const held = new Promise<void>((resolve) => { go = resolve; });
      p.update = (async (id: string, patch: never) => { if (id === 'team') await held; return update(id, patch); }) as never;
      views.edit({ presentation: { density: 'compact' } });
      const first = views.save();
      views.select('mine');
      views.edit({ ordering: byPlays });
      const second = views.save();
      await update('mine', { overlay: over('blues') as never, version: 2 });
      await views.refresh();
      go();
      await Promise.all([first, second]);
      expect(await elsewhere()).toMatchObject({ membership: genre('blues'), ordering: byPlays });
    });

    it('over a base that is gone, itself or below, stores all that is shown', async () => {
      for (const chain of [[{ ...mine, overlay: { values: {}, unset: [] } }], [{ ...mine, id: 'between' }, { ...mine, base: 'between', overlay: { values: {}, unset: [] } }]] as StoredView[][]) {
        const { p, views, elsewhere } = await open([team, ...chain]);
        const shown = views.get().draft.membership;
        await p.delete('team');
        views.edit({ ordering: byPlays });
        expect(await views.save()).toMatchObject({ membership: shown, ordering: byPlays });
        expect(await elsewhere()).toMatchObject({ membership: shown, ordering: byPlays });
        await views.refresh();
        expect(views.get().unreadable.mine).toBeUndefined();
      }
    });

    it('a part set back while the save that changed it runs is stored as set back', async () => {
      const { views, elsewhere } = await open([{ ...mine, base: null, overlay: over('jazz') } as unknown as StoredView]);
      views.edit({ membership: genre('pop') });
      const first = views.save();
      views.edit({ membership: genre('jazz') });
      views.edit({ ordering: byPlays });
      await Promise.all([first, views.save()]);
      expect(await elsewhere()).toMatchObject({ membership: genre('jazz'), ordering: byPlays });
      expect(views.get()).toMatchObject({ modified: false, draft: { membership: genre('jazz') } });
    });

    it('a base that goes, and is known to be gone, while the save waits its turn, or reads it', async () => {
      for (const when of ['waits', 'reads']) {
        const { p, views, elsewhere } = await open([team, { ...mine, overlay: { values: {}, unset: [] } } as StoredView]);
        const { update, getOne } = p;
        let go = () => {};
        const held = new Promise<void>((resolve) => { go = resolve; });
        let isHeld = true;
        if (when === 'waits') p.update = (async (id: string, patch: never) => { if (isHeld) await held; return update(id, patch); }) as never;
        else p.getOne = (async (id: string) => { if (id === 'team' && isHeld) { isHeld = false; await held; } return getOne(id); }) as never;
        const renamed = when === 'waits' ? views.rename('mine', 'My own') : undefined;
        views.edit({ ordering: byPlays });
        const saved = views.save();
        await new Promise((r) => setTimeout(r, 0));
        await p.delete('team');
        await views.refresh();
        isHeld = false;
        go();
        await Promise.all([renamed, saved]);
        expect(await elsewhere(), when).toMatchObject({ membership: genre('jazz'), ordering: byPlays });
      }
    });

    /** Holds the calls of `method` for `id` until `go`. */
    const hold = (p: any, method: 'update' | 'delete', id: string) => {
      const run = p[method];
      let go = () => {};
      const held = new Promise<void>((resolve) => { go = resolve; });
      p[method] = async (of: string, ...rest: unknown[]) => { if (of === id) await held; return run(of, ...rest); };
      return () => go();
    };
    const tick = () => new Promise((r) => setTimeout(r, 0));

    it('two saves of one view are written in the order they were asked for', async () => {
      const { p, views, elsewhere } = await open([team, { ...mine, id: 'between', name: 'Between', overlay: { values: {}, unset: [] } } as StoredView, { ...mine, base: 'between', overlay: { values: {}, unset: [] } } as StoredView]);
      const go = hold(p, 'delete', 'team');
      const removed = views.remove('team');
      for (let n = 0; n < 4; n++) await Promise.resolve(); // under way
      views.edit({ membership: genre('pop') });
      const first = views.save(); // waits for the removal
      await tick();
      views.edit({ membership: genre('rock') });
      const second = views.save(); // what it waits for may be done sooner
      await tick();
      go();
      await Promise.all([removed, first, second]);
      expect((await elsewhere())!.membership).toEqual(genre('rock'));
      expect(views.get()).toMatchObject({ modified: false, draft: { membership: genre('rock') } });
    });

    it.each([
      ['is kept', { ordering: byPlays }, { membership: genre('pop'), ordering: byPlays }],
      ['gives way to what was set here, also in a form only a newer version reads', { 'membership.rule.filter': newer }, { membership: genre('pop') }],
    ])('a base that goes while the save waits: what changed elsewhere in the view itself %s', async (_what, rewrite, expected) => {
      const { p, views, elsewhere } = await open([team, { ...mine, overlay: { values: {}, unset: [] } } as StoredView]);
      const { update } = p;
      const go = hold(p, 'update', 'team');
      const renamed = views.rename('team', 'Our team');
      views.edit({ membership: genre('pop') });
      const saved = views.save(); // waits for the rename
      await tick();
      await update('mine', { version: 2, overlay: { values: rewrite, unset: [] } } as never);
      await p.delete('team');
      await views.refresh();
      go();
      await renamed.catch(() => undefined);
      await saved;
      expect(await elsewhere()).toMatchObject(expected);
    });

    it('a filter cleared where the base now holds one this version cannot read stays cleared', async () => {
      const { p, views } = await open([{ ...team, overlay: { values: {}, unset: [] } }, mine]);
      await p.update('team', { overlay: { values: { 'membership.rule.filter': newer }, unset: [] } as never, version: 2 });
      views.edit((draft) => ({ ...draft, membership: {} }));
      await views.save();
      await views.refresh();
      expect(views.get().unreadable.mine).toBeUndefined();
      expect(views.get().draft.membership).toEqual({});
    });

    it('a base that cannot be read stops only a save that depends on it', async () => {
      const { p, views } = await open([team, mine]);
      const { getOne } = p;
      p.getOne = (async (id: string) => { if (id === 'team') throw new Error('forbidden'); return getOne(id); }) as never;
      views.edit({ ordering: byPlays });
      expect((await views.save()).ordering).toEqual(byPlays);
      views.edit({ membership: genre('jazz') });
      await expect(views.save()).rejects.toThrow('forbidden');
      expect(views.get()).toMatchObject({ modified: true, draft: { membership: genre('jazz') } });
    });

    it('two saves of one view are written in the order they were asked, and a base that is gone holds nothing', async () => {
      const { p, views } = await open([team, mine]);
      await p.delete('team');
      views.edit({ membership: genre('jazz') });
      const first = views.save();
      views.edit({ membership: genre('blues') });
      await Promise.all([first, views.save()]);
      expect((await p.getOne('mine')).overlay.values).toEqual(over('blues').values);
      views.edit({ membership: genre('jazz') });
      await views.save();
      expect((await p.getOne('mine')).overlay.values).toEqual(over('jazz').values);
    });

    it('a base that cannot be read refuses the save, and keeps the changes', async () => {
      const { p, views } = await open([team, mine]);
      const { getOne } = p;
      p.getOne = (async (id: string) => { if (id === 'team') throw new Error('offline'); return getOne(id); }) as never;
      views.edit({ membership: genre('jazz') });
      await expect(views.save()).rejects.toThrow('offline');
      expect([views.get().modified, views.get().draft.membership]).toEqual([true, genre('jazz')]);
    });
  });

  describe('saveAs (#238)', () => {
    /** `saveAs('Copy')` of `mine`, with an ordering not saved, while `mine` is deleted elsewhere. */
    const copyWhileDeleted = async (meanwhile: (views: Awaited<ReturnType<typeof open>>['views']) => void = () => {}, change: Parameters<Awaited<ReturnType<typeof open>>['views']['edit']>[0] = { ordering: byPlays }, before: typeof meanwhile = () => {}) => {
      const { p, views, elsewhere } = await open([{ ...mine, base: null }]);
      const { create } = p;
      let go = () => {};
      const held = new Promise<void>((resolve) => { go = resolve; });
      p.create = (async (item: never) => { await held; return create(item); }) as never;
      views.edit(change);
      const copy = views.saveAs('Copy');
      before(views);
      await p.delete('mine');
      await views.refresh();
      expect(views.get().activeId).toBe(ALL_VIEW_ID);
      meanwhile(views);
      go();
      return { made: await copy, views, elsewhere };
    };

    it('shows the new view as it was saved when its origin was deleted meanwhile', async () => {
      const { views, elsewhere } = await copyWhileDeleted();
      expect(views.get()).toMatchObject({ activeId: 'copy', modified: false });
      expect(views.get().draft).toMatchObject({ membership: genre('rock'), ordering: byPlays });
      expect((await elsewhere('copy'))!.membership).toEqual(genre('rock'));
    });

    it('also when what was changed is what "All" shows', async () => {
      const { views } = await copyWhileDeleted(undefined, { presentation: { mode: 'table' } as never });
      expect(views.get()).toMatchObject({ activeId: 'copy', modified: false });
      expect(views.get().draft.membership).toEqual(genre('rock'));
    });

    it('also when something was changed before the deletion: only that is unsaved', async () => {
      const { views } = await copyWhileDeleted(undefined, undefined, (v) => v.edit({ presentation: { density: 'compact' } }));
      expect(views.get()).toMatchObject({ activeId: 'copy', modified: true, draft: { membership: genre('rock'), ordering: byPlays, presentation: { density: 'compact' } } });
      await views.save();
      expect(views.get().draft.membership).toEqual(genre('rock'));
    });

    it('also when a part was cleared, or set back, before the deletion', async () => {
      const cleared = await copyWhileDeleted(undefined, undefined, (v) => v.edit((draft) => ({ ...draft, membership: {} })));
      expect(cleared.views.get()).toMatchObject({ activeId: 'copy', modified: true, draft: { ordering: byPlays } });
      expect(cleared.views.get().draft.membership).toEqual({});
      const reverted = await copyWhileDeleted(undefined, undefined, (v) => v.revert());
      expect(reverted.views.get()).toMatchObject({ activeId: 'copy', modified: true, draft: { membership: genre('rock') } });
      expect(reverted.views.get().draft.ordering).not.toEqual(byPlays);
      expect((await cleared.elsewhere('copy'))!.membership).toEqual(genre('rock'));
    });

    it('also when its origin is there again by then', async () => {
      const { p, views } = await open([{ ...mine, base: null }]);
      const { create } = p;
      let go = () => {};
      const held = new Promise<void>((resolve) => { go = resolve; });
      p.create = (async (item: never) => { await held; return create(item); }) as never;
      const copy = views.saveAs('Copy');
      await p.delete('mine');
      await views.refresh();
      await create({ ...mine, base: null } as never);
      await views.refresh();
      go();
      await copy;
      expect(views.get()).toMatchObject({ activeId: 'copy', modified: false, draft: { membership: genre('rock') } });
    });

    it('what the person changed after the deletion stays theirs, unsaved', async () => {
      const { views } = await copyWhileDeleted((v) => v.edit({ membership: genre('blues') }));
      expect(views.get()).toMatchObject({ activeId: 'copy', modified: true });
      expect(views.get().draft.membership).toEqual(genre('blues'));
    });
  });

  describe('makeWhole (#233)', () => {
    const tweak = { ...mine, overlay: { values: { ordering: byPlays }, unset: [] } } as unknown as StoredView;

    it('stores the view over the default one, with what it holds itself', async () => {
      const { p, views, elsewhere } = await open([tweak], '');
      expect(views.get().unreadable.mine).toMatchObject({ showable: false, missingBase: 'team' });
      expect(() => views.select('mine')).toThrow();
      expect(await views.makeWhole('mine')).toMatchObject({ id: 'mine', name: 'Mine', membership: {}, ordering: byPlays });
      expect(views.get().unreadable.mine).toBeUndefined();
      views.select('mine');
      expect((await p.getOne('mine')).base ?? null).toBe(null);
      expect((await elsewhere())!.ordering).toEqual(byPlays);
    });

    it('takes along what the views between hold, and leaves those as they are', async () => {
      const between = { ...mine, id: 'between', name: 'Between' } as StoredView;
      const { p, views } = await open([between, { ...tweak, base: 'between' }], '');
      expect(views.get().unreadable.mine).toMatchObject({ missingBase: 'team' });
      expect(await views.makeWhole('mine')).toMatchObject({ membership: genre('rock'), ordering: byPlays });
      expect((await p.getOne('between')).base).toBe('team');
    });

    it('leaves a view whose base is there, or is there again', async () => {
      const { p, views } = await open([tweak], '');
      await p.create(team);
      expect((await views.makeWhole('mine')).membership).toEqual(genre('jazz'));
      expect(await p.getOne('mine')).toMatchObject({ base: 'team', version: 1 });
    });

    it('keeps what the view itself holds in a form only a newer version reads, and can be asked again', async () => {
      const between = { ...mine, id: 'between', name: 'Between' } as StoredView;
      const own = { ...mine, base: 'between', overlay: { values: { 'membership.rule.filter': newer, ordering: byPlays }, unset: [] } } as never;
      const { p, views } = await open([between, own], '');
      for (let i = 0; i < 2; i++) {
        await views.makeWhole('mine');
        expect(await p.getOne('mine')).toMatchObject({ base: null, version: 2, overlay: { values: { 'membership.rule.filter': newer, ordering: byPlays } } });
      }
      expect(views.get().unreadable.mine).toMatchObject({ showable: false });
    });

    it('is refused when the base is made again, in a form only a newer version reads, while it waits its turn', async () => {
      const { p, views } = await open([tweak], '');
      const { update } = p;
      let go = () => {};
      const held = new Promise<void>((resolve) => { go = resolve; });
      p.update = (async (id: string, patch: never) => { await held; return update(id, patch); }) as never;
      const renamed = views.rename('mine', 'My own');
      const whole = views.makeWhole('mine').catch((e: Error) => e.message);
      await new Promise((r) => setTimeout(r, 0));
      await p.create({ ...team, overlay: { values: { 'membership.rule.filter': newer }, unset: [] } } as never);
      await views.refresh();
      go();
      await renamed;
      expect(await whole).toMatch(/'mine'/);
      expect((await p.getOne('mine')).base).toBe('team');
    });

    it('is refused when it cannot tell that the base is gone, or would lose what a view between holds', async () => {
      const { p, views } = await open([tweak], '');
      const { getOne } = p;
      p.getOne = (async (id: string) => { if (id === 'team') throw new Error('offline'); return getOne(id); }) as never;
      await expect(views.makeWhole('mine')).rejects.toThrow('offline');
      await expect(views.makeWhole('all')).rejects.toThrow(/system view/);
      const between = { ...mine, id: 'between', overlay: { values: { 'membership.rule.filter': { field: 'genre', operator: 'soundsLike', value: 'x' } }, unset: [] } } as never;
      const other = await open([between, { ...tweak, base: 'between' }], '');
      await expect(other.views.makeWhole('mine')).rejects.toThrow(/'between' too, with parts this version cannot read/);
      expect(await other.p.getOne('mine')).toMatchObject({ base: 'between', version: 1 });
    });
  });
});
