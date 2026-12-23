/**
 * View State: the choices a person makes while looking at a collection, remembered.
 *
 * Which view they picked (list, grid...), which groups they collapsed, how they sorted, what
 * they searched and filtered: the *working* view state, one record per collection and key,
 * written through on every change so the next visit opens where they left off (last write
 * wins).
 *
 * For saved views with a Modified / Save / Revert lifecycle (no autosave), overlays and the URL,
 * use `createViewStore` (`./views.ts`); `migrateSavedViews` moves the saved views below there.
 *
 * Saved views (`affordances.savedViews`) are named records of those same fields, kept in the
 * record's `savedViews` list: each one has its own view mode, filter, sort and group, as every
 * surveyed product stores a view (`{type, filter, sort, group, config}`). `applySavedView(id)`
 * restores one and makes it active; while one is active, every change is written into it too, so
 * switching between saved views brings each one back as it was left. With none active (the
 * default), one working state is shared by every view mode, as before.
 *
 * Headless and framework-agnostic: a small store with `get` / `set` / `subscribe`, persisted
 * through anything shaped like a `DataProvider` (only `getOne`, `create`, `update` and an
 * optional `upsert` are used, declared here structurally so `@zodal/ui` does not depend on
 * `@zodal/store`). Mirror it into zustand, React state or anything else with `subscribe`.
 *
 * Reading the stored record is asynchronous; a choice made before it arrives wins over the
 * stored value of the same field, and nothing is written until the stored record has been
 * read (so a write never puts defaults over choices not yet read). A read that fails (offline, a
 * 403) is no first visit: `hydrate` rejects, nothing is written, and it can be called again. "No
 * record yet" is only the provider's `NotFound` (an error with that name).
 */

import { z } from 'zod';
import type { CollectionDefinition, GroupByConfig } from '@zodal/core';
import { initialView, offeredView } from '../generators/view-config.js';
import { isNotFound } from './not-found.js';

/** The fields of a view: what the working state holds, and what a saved view keeps. */
const viewFields = {
  /** The view the person last chose (one of the collection's `views`); absent: the default. */
  viewMode: z.string().optional(),
  /** Ids of the groups the person collapsed. */
  collapsedGroups: z.array(z.string()).default([]),
  /** Ids of the groups the person expanded where the collection opens groups collapsed
   *  (`groupBy.defaultState: 'collapsed'`): a group in neither list follows the default, so a
   *  group that first appears later still opens collapsed. Absent: none. */
  expandedGroups: z.array(z.string()).optional(),
  /** TanStack Table-compatible sorting. */
  sorting: z.array(z.object({ id: z.string(), desc: z.boolean() })).default([]),
  /** The search text. */
  globalFilter: z.string().default(''),
  /** TanStack Table-compatible column filters (facet selections). */
  columnFilters: z.array(z.object({ id: z.string(), value: z.unknown() })).default([]),
  /** The group field (`toViewConfig(..., { groupBy })`): `null` for none; absent: the
   *  collection's `groupBy`. */
  groupBy: z.string().nullable().optional(),
};

/** The view fields, in the order a saved view snapshots them. */
export const VIEW_FIELDS = Object.keys(viewFields) as (keyof typeof viewFields)[];

/** A saved view: a name and its own view mode, filter, sort and group. */
export const SavedViewSchema = z.object({
  /** Stable id (what `applySavedView` takes). */
  id: z.string(),
  /** The name a person gave it. */
  name: z.string(),
  ...viewFields,
});
export type SavedView = z.infer<typeof SavedViewSchema>;

/** The persisted record. Every field but `id` has a default, so a partial record parses. */
export const ViewStateSchema = z.object({
  /** The record's id: the store's `key`. */
  id: z.string(),
  ...viewFields,
  /** The saved views, in the order they were saved. */
  savedViews: z.array(SavedViewSchema).default([]),
  /** The saved view being shown: changes are written into it too. Absent: none. */
  activeSavedView: z.string().optional(),
});
export type ViewState = z.infer<typeof ViewStateSchema>;

/** The fields a person changes (everything but the id). */
export type ViewStateFields = Omit<ViewState, 'id'>;
/** The fields a saved view keeps. */
export type ViewFields = Pick<ViewState, (typeof VIEW_FIELDS)[number]>;
type FieldName = keyof ViewStateFields;

/** The slice of a `DataProvider` the view state is stored through. */
export interface ViewStateProvider {
  /** Rejects with an error named `NotFound` when there is no record; any other rejection is a failed read. */
  getOne(id: string): Promise<unknown>;
  create(item: ViewState): Promise<unknown>;
  update(id: string, patch: Partial<ViewState>): Promise<unknown>;
  upsert?(item: ViewState): Promise<unknown>;
}

export interface ViewStateStoreOptions {
  /** The record's id (one record per collection and key). Default: `'view-state'`. */
  key?: string;
  /** Turn a stored record of an older shape into this one, before it is parsed. */
  migrate?: (raw: unknown) => unknown;
  /** A failed write (the state in memory stays as chosen). Default: `console.warn`. */
  onError?: (error: unknown) => void;
}

export interface HydrateOptions {
  /** The ids of the collection's groups: on a first visit, all of them start collapsed when
   *  the collection declares `groupBy.defaultState: 'collapsed'`. */
  groups?: readonly string[];
}

export interface ViewStateStore {
  /** The state now (defaults until hydrated, plus any choice already made). */
  get(): ViewState;
  /** Whether the stored record has been read. */
  hydrated(): boolean;
  /**
   * Read the stored record (once: the same promise each time). No record, or one that does not
   * parse, gives the collection's defaults. Rejects when the read fails: the choices made meanwhile
   * stay in memory, unwritten, and the next `hydrate` reads again.
   */
  hydrate(options?: HydrateOptions): Promise<ViewState>;
  /** Change some fields, and write the record through (once hydrated). Pass only what changed: a `viewMode`
   *  given here replaces a stored one that this collection does not offer. */
  set(patch: Partial<ViewFields>): void;
  /** Collapse an expanded group, or expand a collapsed one (a group in neither list follows
   *  the collection's `groupBy.defaultState`). */
  toggleGroup(groupId: string): void;
  /** Called after every change, hydration included. Returns the unsubscribe. */
  subscribe(listener: (state: ViewState) => void): () => void;
  /**
   * @deprecated Saved views here write through on every change; use `createViewStore` (no
   * autosave, overlays, URL) and `migrateSavedViews`.
   * Save the current view fields under `name` and make it the active saved view. Needs the
   *  stored record read first (`hydrate()`), so a save never replaces saved views not yet read.
   *  A stored saved view that does not parse is dropped on its own, not with the others.
   *  `id` defaults to one made from the name, unique in the list. */
  saveView(name: string, options?: { id?: string }): SavedView;
  /**
   * @deprecated Saved views here write through on every change; use `createViewStore` (no
   * autosave, overlays, URL) and `migrateSavedViews`.
   * Restore a saved view's fields and make it active. Throws for an unknown id. */
  applySavedView(id: string): void;
  /**
   * @deprecated Saved views here write through on every change; use `createViewStore` (no
   * autosave, overlays, URL) and `migrateSavedViews`.
   * Stop showing a saved view: the fields stay as they are, and later changes are not written
   *  into it. */
  leaveSavedView(): void;
  /**
   * @deprecated Saved views here write through on every change; use `createViewStore` (no
   * autosave, overlays, URL) and `migrateSavedViews`.
   * Rename a saved view. Throws for an unknown id. */
  renameSavedView(id: string, name: string): void;
  /**
   * @deprecated Saved views here write through on every change; use `createViewStore` (no
   * autosave, overlays, URL) and `migrateSavedViews`.
   * Delete a saved view (and leave it, if it was active). Unknown ids are ignored. */
  deleteSavedView(id: string): void;
}

/**
 * The view state a first visit opens on: the collection's `defaultView` (or its first view when
 * it does not offer that one, the same rule as `CollectionState.activeView`), its groups collapsed
 * only when `groupBy.defaultState` is `'collapsed'`, no sort beyond the declared default, no
 * search, no filters.
 */
export function defaultViewState(
  collection: CollectionDefinition<any>,
  { key = 'view-state', groups = [] }: { key?: string; groups?: readonly string[] } = {},
): ViewState {
  const a = collection.affordances;
  const groupBy = a.groupBy as boolean | GroupByConfig | undefined;
  const collapsed = typeof groupBy === 'object' && groupBy.defaultState === 'collapsed';
  const defaultSort = (a as { defaultSort?: { field: string; direction?: 'asc' | 'desc' } }).defaultSort;
  return ViewStateSchema.parse({
    id: key,
    viewMode: initialView(collection),
    collapsedGroups: collapsed ? [...groups] : [],
    sorting: defaultSort ? [{ id: defaultSort.field, desc: defaultSort.direction === 'desc' }] : [],
  });
}

/**
 * Create a persisted view state store for a collection.
 *
 * @example
 * ```typescript
 * const view = createViewStateStore(products, createLocalStorageProvider({ storageKey: 'app.views', idField: 'id' }), { key: 'products' });
 * await view.hydrate({ groups: categoryIds });
 * view.set({ viewMode: 'grid' });
 * view.toggleGroup('archived');
 * ```
 */
export function createViewStateStore(
  collection: CollectionDefinition<any>,
  provider: ViewStateProvider,
  { key = 'view-state', migrate = (raw) => raw, onError = (e) => console.warn('[zodal] could not save the view state', e) }: ViewStateStoreOptions = {},
): ViewStateStore {
  let state: ViewState = defaultViewState(collection, { key });
  let isHydrated = false;
  let hydrating: Promise<ViewState> | null = null;
  /** Fields changed before the stored record was read: they keep their new value. */
  const touched = new Set<FieldName>();
  /** A change made before hydration is written once the stored record has been read. */
  let writeAfterHydrate = false;
  /** The stored view mode, when the collection does not offer it: kept in the record until another is chosen. */
  let unoffered: string | undefined;
  const listeners = new Set<(s: ViewState) => void>();
  const declaredGroupBy = collection.affordances.groupBy as boolean | GroupByConfig | undefined;
  const collapsedByDefault = typeof declaredGroupBy === 'object' && declaredGroupBy.defaultState === 'collapsed';

  const emit = () => {
    for (const l of listeners) l(state);
  };
  const write = () => {
    if (!isHydrated) {
      writeAfterHydrate = true;
      return;
    }
    const record = ViewStateSchema.parse({ ...state, ...(unoffered === undefined ? {} : { viewMode: unoffered }) });
    const done = provider.upsert
      ? provider.upsert(record)
      : provider.getOne(key).then(
          () => provider.update(key, record),
          (error) => {
            if (!isNotFound(error)) throw error; // a failed read: there may be a record
            return provider.create(record);
          },
        );
    done.catch(onError);
  };

  /** A stored view the collection no longer offers opens on its default instead. */
  const offered = <S extends { viewMode?: string }>(s: S): S => ({ ...s, viewMode: s.viewMode === undefined ? undefined : offeredView(collection, s.viewMode) });

  /** `stored`: the mode to keep in the record, where the one shown stands in for it. */
  const commit = (patch: Partial<ViewStateFields>, stored?: string): void => {
    for (const f of Object.keys(patch) as FieldName[]) touched.add(f);
    if ('viewMode' in patch) unoffered = stored;
    state = ViewStateSchema.parse({ ...state, ...patch, id: key });
    emit();
    write();
  };
  const set = (patch: Partial<ViewFields>): void => {
    // A change while a saved view is active is that saved view's change too: the changed fields
    // only (a cleared one included), so a mode substituted on apply is not written back.
    const active = state.activeSavedView;
    if (active === undefined) return commit(patch);
    commit({ ...patch, savedViews: state.savedViews.map((v) => (v.id === active ? { ...v, ...patch } : v)) });
  };
  const savedView = (id: string): SavedView => {
    const view = state.savedViews.find((v) => v.id === id);
    if (!view) {
      throw new Error(`no saved view '${id}' (saved views: ${state.savedViews.map((v) => v.id).join(', ') || 'none'})`);
    }
    return view;
  };
  const uniqueId = (name: string): string => {
    const base = name.trim().toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '') || 'view';
    const taken = new Set(state.savedViews.map((v) => v.id));
    let id = base;
    for (let n = 2; taken.has(id); n++) id = `${base}-${n}`;
    return id;
  };

  return {
    get: () => state,
    hydrated: () => isHydrated,
    hydrate({ groups = [] } = {}) {
      hydrating ??= provider
        .getOne(key)
        .then(
          (raw) => {
            try {
              const found = parseStored(migrate(raw), defaultViewState(collection, { key, groups }));
              const shown = offered(found);
              if (shown.viewMode !== found.viewMode && !touched.has('viewMode')) unoffered = found.viewMode;
              return shown;
            } catch {
              return defaultViewState(collection, { key, groups });
            }
          },
          (error) => {
            if (!isNotFound(error)) {
              hydrating = null; // the next call reads again
              throw error;
            }
            return defaultViewState(collection, { key, groups });
          },
        )
        .then((stored) => {
          const kept = Object.fromEntries([...touched].map((f) => [f, state[f]]));
          state = { ...stored, ...kept, id: key };
          // A choice made before the read wins, so the stored active saved view no longer shows
          // as it was saved: leave it rather than write that choice into it. Also drop a dangling id.
          const active = state.activeSavedView;
          if (active !== undefined && (VIEW_FIELDS.some((f) => touched.has(f)) || !state.savedViews.some((v) => v.id === active))) {
            state = { ...state, activeSavedView: undefined };
          }
          isHydrated = true;
          emit();
          if (writeAfterHydrate) write();
          return state;
        });
      return hydrating;
    },
    set,
    toggleGroup(groupId) {
      const collapsed = state.collapsedGroups;
      const expanded = state.expandedGroups ?? [];
      const isCollapsed = collapsed.includes(groupId) || (collapsedByDefault && !expanded.includes(groupId));
      if (isCollapsed) {
        set({
          collapsedGroups: collapsed.filter((g) => g !== groupId),
          ...(collapsedByDefault ? { expandedGroups: [...expanded.filter((g) => g !== groupId), groupId] } : {}),
        });
      } else {
        set({
          collapsedGroups: [...collapsed, groupId],
          ...(state.expandedGroups ? { expandedGroups: expanded.filter((g) => g !== groupId) } : {}),
        });
      }
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    saveView(name, { id } = {}) {
      if (!isHydrated) throw new Error('saveView: call hydrate() first, so the stored saved views are read before the list is written');
      const viewId = id ?? uniqueId(name);
      if (!viewId.trim()) throw new Error('saveView: the id must not be empty');
      if (state.savedViews.some((v) => v.id === viewId)) throw new Error(`saveView: a saved view '${viewId}' already exists`);
      const view = SavedViewSchema.parse({ ...pickViewFields(state), id: viewId, name });
      commit({ viewMode: state.viewMode, savedViews: [...state.savedViews, view], activeSavedView: viewId });
      return view;
    },
    applySavedView(id) {
      const saved = savedView(id);
      const { id: _id, name: _name, ...fields } = offered(saved);
      // Every view field: one the saved view leaves unset goes back to the collection's default.
      const defaults = pickViewFields(defaultViewState(collection, { key }));
      const reset = Object.fromEntries(VIEW_FIELDS.map((f) => [f, defaults[f]]));
      commit({ ...reset, ...pickViewFields(fields), activeSavedView: id }, fields.viewMode === saved.viewMode ? undefined : saved.viewMode);
    },
    leaveSavedView() {
      if (state.activeSavedView !== undefined) commit({ activeSavedView: undefined });
    },
    renameSavedView(id, name) {
      savedView(id);
      commit({ savedViews: state.savedViews.map((v) => (v.id === id ? { ...v, name } : v)) });
    },
    deleteSavedView(id) {
      if (!state.savedViews.some((v) => v.id === id)) return;
      commit({
        savedViews: state.savedViews.filter((v) => v.id !== id),
        ...(state.activeSavedView === id ? { activeSavedView: undefined } : {}),
      });
    },
  };
}

/** Parse a stored record, dropping only the saved views that do not parse (not the whole record). */
function parseStored(raw: unknown, defaults: ViewState): ViewState {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return defaults;
  const record = { ...raw, id: defaults.id } as { savedViews?: unknown };
  const savedViews = Array.isArray(record.savedViews)
    ? record.savedViews.filter((v) => SavedViewSchema.safeParse(v).success)
    : record.savedViews;
  const whole = ViewStateSchema.safeParse({ ...record, savedViews });
  if (whole.success) return whole.data;
  // One field that does not parse takes its default, not the others with it (the saved views above all).
  const fields = Object.entries(ViewStateSchema.shape).flatMap(([name, schema]) => {
    const field = schema.safeParse(({ ...record, savedViews } as Record<string, unknown>)[name]);
    return field.success && field.data !== undefined ? [[name, field.data]] : [];
  });
  const kept = Object.fromEntries(fields);
  // The active saved view no longer shows as it was saved, and one group cannot be both open and closed.
  delete kept.activeSavedView;
  const groups = ['collapsedGroups', 'expandedGroups'] as const;
  if (groups.some((f) => (record as Record<string, unknown>)[f] !== undefined && !(f in kept))) for (const f of groups) delete kept[f];
  return ViewStateSchema.parse({ ...defaults, ...kept });
}

/** The view fields of a state or a saved view: what a saved view snapshots. */
function pickViewFields(s: ViewFields): ViewFields {
  return Object.fromEntries(VIEW_FIELDS.filter((f) => s[f] !== undefined).map((f) => [f, s[f]])) as ViewFields;
}
