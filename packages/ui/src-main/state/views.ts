/**
 * Saved views: one store with one lifecycle (i2mint/zodal#155).
 *
 * A view is the core `View` (membership + ordering + presentation; `docs/views-selection.md`).
 * This store keeps a collection's views and the one being shown, with the lifecycle every
 * surveyed product converges on:
 *
 * - **No autosave.** Changing the filter or sort over a view records *changes* over it; the view
 *   is then **Modified**, and the person chooses **Save**, **Save as new view** or **Revert**.
 *   Changes are an overlay over the active view, so when the view below moves (another person
 *   saved the shared view), the changes stay on top of the new version.
 * - **System views** are built in (the "All" tab, and one per `filterPresets` entry): never
 *   written or deleted. Personal and shared views are stored.
 * - **Versioned writes.** Each write checks that the stored view still has the version this store
 *   read (with `updateIfVersion` when the provider offers conditional writes); a stale write is
 *   refused with a {@link StaleViewError}, the stored view is read back, and the changes are kept.
 *   Writes to one view run one after another, so a double click never reads as a conflict.
 * - **Overlays.** A stored view is a sparse overlay (core `ViewOverlay`: whole parts set or
 *   cleared) over the view below it: the collection's default view, or the shared or system view
 *   a tweak was made over (`base`). {@link ViewStore.provenance} names the layer of each part.
 * - **URL.** {@link ViewStore.toUrlState} gives the view and its changes; a personal view is
 *   inlined over its nearest shared or system ancestor, so a link works for someone else.
 *   {@link encodeViewUrlState} makes it one value (put it in the URL fragment, which is never
 *   sent to a server), {@link ViewStore.fromUrlState} takes it back.
 *
 * Persisted through anything shaped like a `DataProvider` (declared here structurally, so
 * `@zodal/ui` does not depend on `@zodal/store`). Headless: `get` / `subscribe`.
 * `createViewStateStore` keeps the working state (view mode, collapsed groups); its own saved
 * views (which write through on every change) are deprecated, and {@link migrateSavedViews}
 * moves them here.
 */

import { z } from 'zod';
import {
  ViewOverlaySchema,
  applyViewOverlay,
  emptyViewOverlay,
  isEmptyViewOverlay,
  jsonEqual,
  resolveViewLayers,
  viewOverlay,
  viewParts,
  ViewShapeSchema,
  VIEW_PARTS,
  splitViewOverlay,
  withForeignParts,
  getZodBaseType,
} from '@zodal/core';
import { toContainsAllFilter } from '../tag-logic.js';
import type {
  CollectionDefinition,
  FilterCondition,
  FilterExpression,
  FilterPreset,
  Ordering,
  View,
  ViewLayer,
  ViewOverlay,
  ViewPart,
  ForeignViewParts,
  ViewShape,
} from '@zodal/core';
import { initialView } from '../generators/view-config.js';
import { isNotFound } from './not-found.js';
import type { SavedView, ViewState } from './view-state.js';

// -- the stored record ------------------------------------------------------------------------

/** A stored (personal or shared) view: its overlay over the view below it, not the whole view. */
export const StoredViewSchema = z.object({
  id: z.string().min(1),
  name: z.string(),
  scope: z.enum(['personal', 'shared']),
  /** Incremented on every write; a write against another version is refused. */
  version: z.number().int().nonnegative(),
  pinned: z.boolean().optional(),
  /**
   * The view this one overlays (a shared or system view's id). Absent or `null`: the
   * collection's default view (`null` is how a write clears it: providers drop `undefined`).
   */
  base: z.string().min(1).nullable().optional(),
  /** What this view changes over its base. */
  overlay: ViewOverlaySchema,
});
export type StoredView = z.infer<typeof StoredViewSchema>;

/** The slice of a `DataProvider` the views are stored through. */
export interface ViewStoreProvider {
  getList(params: Record<string, unknown>): Promise<{ data: unknown[] }>;
  /**
   * Must reject with `NotFound` (`isNotFound` of `@zodal/store` goes by the name), or give nothing,
   * for a view that is not there: any other failure reads as "cannot tell", and the view stays.
   */
  getOne(id: string): Promise<unknown>;
  create(item: StoredView): Promise<unknown>;
  update(id: string, patch: Partial<StoredView>): Promise<unknown>;
  delete(id: string): Promise<unknown>;
  /** Conditional writes (`capabilities.versioned`): used, when present, to make a write atomic. */
  getVersioned?(id: string): Promise<{ item: unknown; version: string | number }>;
  updateIfVersion?(id: string, patch: Partial<StoredView>, expected: string | number): Promise<unknown>;
  deleteIfVersion?(id: string, expected: string | number): Promise<unknown>;
}

/** A write or a delete refused because the stored view changed (or was deleted) since this store read it. */
export class StaleViewError extends Error {
  constructor(
    readonly viewId: string,
    readonly expected: number,
    /** The stored version now, or `undefined` when the view was deleted, or is one this version cannot read. */
    readonly actual: number | undefined,
    readonly unreadable = false,
    /** From `remove`: the views over the one to remove that were already re-based when it was refused. */
    readonly rebased: readonly string[] = [],
  ) {
    super(
      unreadable
        ? `view '${viewId}' was changed since it was read, into one this version cannot read`
        : actual === undefined
        ? `view '${viewId}' was deleted since it was read`
        : `view '${viewId}' changed since it was read (version ${expected}, now ${actual}): it is shown as it is now, with unsaved changes kept over it; try again`,
    );
    this.name = 'StaleViewError';
  }
}

const isWriteConflict = (e: unknown) => (e as { name?: unknown } | null)?.name === 'WriteConflict';

// -- the collection's built-in views ----------------------------------------------------------

/**
 * Refuse a key in an `edit` object that names no part of a view (`{ presentation: { bogus } }`),
 * so a typo is an error, not a change that silently does nothing.
 */
const VIEW_OWN_FIELDS = new Set(['id', 'name', 'scope', 'version', 'pinned', 'base']);
function checkPartNames(change: unknown): void {
  // Only the view's own fields (a rename, a pin): not an edit of how it looks, and not silently ignored.
  if (change && typeof change === 'object' && !Array.isArray(change)) {
    const keys = Object.keys(change);
    if (keys.length && keys.every((k) => VIEW_OWN_FIELDS.has(k))) {
      throw new Error(`edit: ${keys.map((k) => `'${k}'`).join(', ')} ${keys.length > 1 ? 'are' : 'is'} the view's own, not a part of how it looks: use rename, pin or saveAs`);
    }
  }
  const walk = (node: unknown, path: string) => {
    if (node === null || typeof node !== 'object' || Array.isArray(node)) return;
    for (const key of Object.keys(node)) {
      if (!path && VIEW_OWN_FIELDS.has(key)) continue; // a whole View passed in: its own fields are not parts
      const at = path ? `${path}.${key}` : key;
      const part = VIEW_PARTS.find((p) => p === at || p.startsWith(`${at}.`));
      if (!part) throw new Error(`edit: '${at}' is not a part of a view (parts: ${VIEW_PARTS.join(', ')})`);
      if (part !== at) walk((node as Record<string, unknown>)[key], at);
    }
  };
  walk(change, '');
}

/** The id of the built-in view that shows everything. */
export const ALL_VIEW_ID = 'all';

/**
 * The view a collection opens on: everything, in its declared default sort, in its default view
 * mode. Every stored view is an overlay over this (directly or through a shared view).
 */
export function defaultViewShape(collection: CollectionDefinition<any>): ViewShape {
  const sort = (collection.affordances as { defaultSort?: { field: string; direction?: 'asc' | 'desc' } }).defaultSort;
  const ordering: Ordering | undefined = sort ? { kind: 'sort', keys: [{ field: sort.field, ...(sort.direction === 'desc' ? { desc: true } : {}) }] } : undefined;
  return { membership: {}, ...(ordering ? { ordering } : {}), presentation: { mode: initialView(collection) } };
}

/** A preset's `filters` (`{ field: value }`) as a filter: a list means any of, `null` means unset. */
function presetFilter(filters: Record<string, unknown>): FilterExpression | undefined {
  const conditions: FilterCondition[] = Object.entries(filters).map(([field, value]) =>
    Array.isArray(value)
      ? { field, operator: 'in', value }
      : value === null
        ? { field, operator: 'isNull', value: null }
        : { field, operator: 'eq', value },
  );
  if (conditions.length === 0) return undefined;
  return conditions.length === 1 ? conditions[0] : { and: conditions };
}

/**
 * The built-in views: "All", then one per `filterPresets` entry (`preset:<name>`). They are
 * membership only, over the default view, pinned among the quick views, and never written.
 */
export function systemViews(collection: CollectionDefinition<any>, { allName = 'All' }: { allName?: string } = {}): View[] {
  const base = defaultViewShape(collection);
  const presets = (collection.affordances as { filterPresets?: FilterPreset[] }).filterPresets ?? [];
  return [
    { id: ALL_VIEW_ID, name: allName, scope: 'system', version: 0, pinned: true, ...base },
    ...presets.map((p): View => {
      const filter = presetFilter(p.filters);
      return { id: `preset:${p.name}`, name: p.label, scope: 'system', version: 0, pinned: true, ...base, membership: filter ? { rule: { filter } } : {} };
    }),
  ];
}

// -- the URL ----------------------------------------------------------------------------------

/** What the URL carries: a view, and changes over it (an overlay). */
const isMembershipPart = (part: string) => part === 'membership' || part.startsWith('membership.');

/**
 * Changes as a link carries them: refused when they change the membership in a way this version
 * cannot read (opening the view without them would show more than the link meant). Other
 * unreadable changes (a newer presentation option) are left out, as `ViewOverlaySchema` does.
 */
const LinkChangesSchema = z
  .unknown()
  .superRefine((raw, ctx) => {
    let unread: string[] = [];
    try {
      unread = Object.keys(splitViewOverlay(raw).foreign.values).filter(isMembershipPart);
    } catch {
      return; // not an overlay at all: ViewOverlaySchema says so
    }
    if (unread.length) ctx.addIssue({ code: 'custom', message: `this version cannot read the link's ${unread.join(', ')}` });
  })
  .pipe(ViewOverlaySchema);

export const ViewUrlStateSchema = z.object({ view: z.string().min(1), changes: LinkChangesSchema.optional() }).strict();
export type ViewUrlState = z.infer<typeof ViewUrlStateSchema>;

/** The URL value format's version (the `j1.` prefix): a later format gets a new one. */
const URL_FORMAT = 'j1.';

const toBase64Url = (text: string): string => {
  const bytes = new TextEncoder().encode(text);
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};
const fromBase64Url = (text: string): string => {
  const bin = atob(text.replace(/-/g, '+').replace(/_/g, '/'));
  return new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
};

/**
 * One URL value for a view state: `v.<percent-encoded id>` when nothing changed, else
 * `j1.<base64url JSON>`; either is safe to write into a URL as it is. Put
 * it in the fragment (`#view=…`), which is never sent to a server, through `URLSearchParams` (it
 * encodes the value once). `null` when the value would be longer than `maxLength` (default 2000):
 * offer to save the view instead of sharing a link that may be cut.
 */
export function encodeViewUrlState(state: ViewUrlState, { maxLength = 2000 }: { maxLength?: number } = {}): string | null {
  const s = ViewUrlStateSchema.parse(state);
  const text = !s.changes || isEmptyViewOverlay(s.changes) ? `v.${encodeURIComponent(s.view)}` : `${URL_FORMAT}${toBase64Url(JSON.stringify(s))}`;
  // Measured as it will travel in the URL (a percent-encoded id grows).
  return encodeURIComponent(text).length > maxLength ? null : text;
}

/**
 * The view state a URL value carries, or `null` for a damaged, foreign or newer-format value, and
 * for changes to the membership this version cannot read (opening the view without them would show
 * more than the link meant). Other unreadable changes (a newer presentation option) are left out.
 */
export function decodeViewUrlState(text: string | null | undefined): ViewUrlState | null {
  if (!text) return null;
  try {
    if (text.startsWith('v.')) return ViewUrlStateSchema.parse({ view: decodeURIComponent(text.slice(2)) });
    if (text.startsWith(URL_FORMAT)) return ViewUrlStateSchema.parse(JSON.parse(fromBase64Url(text.slice(URL_FORMAT.length))));
  } catch {
    return null;
  }
  return null;
}

// -- the store --------------------------------------------------------------------------------

export interface ViewStoreState {
  /** Every view, resolved: the system views first, then the stored ones in the provider's order. */
  views: View[];
  /** The view being shown. */
  activeId: string;
  /** The unsaved changes over the active view. */
  changes: ViewOverlay;
  /** What is shown: the active view with the changes applied. */
  draft: ViewShape;
  /** Whether there are unsaved changes (a structural comparison, not a string compare). */
  modified: boolean;
  /** Whether the stored views have been read. */
  hydrated: boolean;
  /**
   * Views with parts this version could not read (a filter operator or an ordering added by a newer
   * version, a malformed value), by view id: the parts set aside, from the view's own record or a
   * view it rests on that no layer above sets or clears. They are kept and written back, never
   * dropped. `showable: false` when the membership is among them: the view would show other items
   * than it holds, so `select` refuses it, a link to it opens "All", and a switcher should show it as
   * "This view's filter could not be read". A view with only an ordering or presentation part set
   * aside can be shown (in its base's order, its base's presentation). What a view inherits from a
   * record that cannot be read, or from one that is missing, counts as set aside too: of a missing
   * one, or one whose overlay cannot be read, every part the view does not set or clear itself.
   * Keyed by view id, with no
   * prototype (an id may be `__proto__`): test a key with `Object.hasOwn` or `in`.
   */
  unreadable: Record<string, UnreadableView>;
}

export interface SaveAsOptions {
  /** Default: `'personal'`. */
  scope?: 'personal' | 'shared';
  /** Default: an id made from the name, unique among the views. */
  id?: string;
  /**
   * The view the new one overlays. Default: the active view when it is shared or system and the
   * new one is personal (a personal tweak over it); otherwise none (the collection's default).
   * A shared view may only overlay a shared or system view (others cannot read a personal one).
   */
  base?: string;
  /** `'filter'`: save the membership only (a saved filter), leaving ordering and presentation to the base. */
  kind?: 'view' | 'filter';
}

/** What `ViewStore.remove` did. */
export interface RemovedView {
  /** The ids of the views that rested on the removed one, now stored over its base. */
  rebased: string[];
}

export interface ViewStore {
  get(): ViewStoreState;
  /** Called after every change. Returns the unsubscribe. */
  subscribe(listener: (state: ViewStoreState) => void): () => void;
  /**
   * Read the stored views again (another tab or person may have changed them). What is shown stays,
   * as changes over the active view's new version.
   */
  refresh(): Promise<ViewStoreState>;
  /**
   * Read the stored views (the same promise until it settles; a failed read can be retried).
   * Records that do not parse, and views whose base is missing or loops, go to `onInvalid`.
   */
  hydrate(): Promise<ViewStoreState>;
  /**
   * Show a view, discarding unsaved changes (ask first when `modified`). Throws for an unknown id, and
   * for a view whose membership cannot be read, its own or that of a view it rests on (`unreadable`).
   */
  select(id: string): void;
  /**
   * Change what is shown (no write). An object sets the parts it names (`{ presentation: { density } }`
   * keeps the mode, columns and grouping; `{ membership: { rule: { search } } }` keeps the filter);
   * a function returns the whole new view, which is how a part is cleared. Throws for a value no
   * view can hold; a `Date` becomes its ISO string.
   */
  edit(change: Partial<ViewShape> | ((draft: ViewShape) => ViewShape)): void;
  /** Drop the unsaved changes. */
  revert(): void;
  /**
   * Write the changes into the active view. Refused for a system view, and when the stored view is stale.
   * Each part that was changed is kept as shown, also when the view below was changed elsewhere since it
   * was read (that one is read again first); a part that was not changed goes on following the view below.
   */
  save(): Promise<View>;
  /**
   * Save the draft as a new view, and show it; unless the person went to another view meanwhile
   * (they stay there), or the view it rests on was rewritten meanwhile with a filter this version
   * cannot read: then what was shown stays, as changes over "All". The new view looks as what is
   * shown (with `kind: 'filter'`, only its membership does), also when the view it rests on changed
   * elsewhere since it was read; when that one is gone, or cannot be read, the new one is saved whole.
   */
  saveAs(name: string, options?: SaveAsOptions): Promise<View>;
  /**
   * Repair a view that rests on one that is gone (`missingBase` in `ViewStoreState.unreadable`): it is
   * stored over the default view, with what it holds itself and what the views between hold. What it had
   * from the missing one is lost, so it may show more items than before: show the person what is kept
   * (the view in `ViewStoreState.views`) and ask first. Reads the views again, and leaves one whose base
   * is there again as it is. Refused when a view between holds parts this version cannot read.
   */
  makeWhole(id: string): Promise<View>;
  rename(id: string, name: string): Promise<View>;
  setPinned(id: string, pinned: boolean): Promise<View>;
  /**
   * Delete a stored view; views made over it, also those made elsewhere since the last read, keep how
   * they look: re-based onto its base, and named in `rebased`. Reads the views again first, and is
   * refused (`StaleViewError`, the new version now shown) when this one changed since it was read;
   * one already deleted elsewhere is no error. Also refused when a view resting on it holds parts this version cannot read, in its own record or the removed one, or
   * when the removed one clears a part this version does not know: it could not keep how it looks.
   */
  remove(id: string): Promise<RemovedView>;
  /** Which layer set each part of the draft (`'default'`, a view id, `'changes'`). */
  provenance(): Partial<Record<ViewPart, string>>;
  /** The active view and its changes, for the URL; a personal view is inlined over a view others can read. */
  toUrlState(): ViewUrlState;
  /**
   * Show what a URL carries. Before `hydrate` has settled it is kept and applied then (and returns
   * true; if it then does not apply, `onInvalid` says so). An unknown view (another person's), one whose membership
   * cannot be read and the link's changes do not replace, or a link that does not parse (changes to
   * the membership this version cannot read), opens "All" and returns false.
   */
  fromUrlState(state: ViewUrlState | null): boolean;
}

/** A saved view with parts this version cannot read (`ViewStoreState.unreadable`). */
export interface UnreadableView {
  /** The parts set aside: kept in the record, left out of what is shown. */
  parts: string[];
  /** False when the membership is among them: the view would show other items than it holds. */
  showable: boolean;
  /** The view it rests on, itself or through others, that is gone: `ViewStore.makeWhole` can repair it. */
  missingBase?: string;
}

export interface ViewStoreOptions {
  /**
   * Turn a stored record of an older shape into this one, before it is parsed. It runs once on
   * every read of a record, and must return a new value rather than change `raw` (which may be
   * the provider's own object).
   */
  migrate?: (raw: unknown) => unknown;
  /**
   * A stored record that does not parse, a view whose base is missing or loops, or a view whose
   * membership or ordering this version cannot read (see `ViewStoreState.unreadable`), and a link
   * (`fromUrlState`, with the link as `raw`) that does not parse or does not apply. Default: `console.warn`.
   */
  onInvalid?: (raw: unknown, error: unknown) => void;
  /** The name of the "All" view. */
  allName?: string;
}

/**
 * Create the saved-view store of a collection.
 *
 * @example
 * ```typescript
 * const views = createViewStore(songs, createLocalStorageProvider({ storageKey: 'app.views' }));
 * await views.hydrate();
 * views.edit({ ordering: { kind: 'sort', keys: [{ field: 'plays', desc: true }] } });
 * views.get().modified;                 // true: Save, Save as new view, Revert
 * await views.saveAs('Most played');
 * const value = encodeViewUrlState(views.toUrlState());
 * if (value) history.pushState(null, '', `#${new URLSearchParams({ view: value })}`);
 * ```
 */
export function createViewStore(
  collection: CollectionDefinition<any>,
  provider: ViewStoreProvider,
  { migrate = (raw) => raw, onInvalid = (raw, e) => console.warn('[zodal] skipped a stored view', raw, e), allName }: ViewStoreOptions = {},
): ViewStore {
  const affordances = collection.affordances as { savedViews?: boolean; savedFilters?: boolean };
  const defaults = defaultViewShape(collection);
  const system = systemViews(collection, { allName });
  const systemById = new Map(system.map((v) => [v.id, v]));
  let stored = new Map<string, StoredView>();
  /** The overlay parts of each stored record this version could not read (`splitViewOverlay`'s foreign parts): those it sets, and those it clears. */
  let setAside = new Map<string, { set: string[]; cleared: string[] }>();
  const listeners = new Set<(s: ViewStoreState) => void>();
  let hydrating: Promise<ViewStoreState> | null = null;
  let hydrated = false;
  let pendingUrl: ViewUrlState | null | undefined;

  /** What a stored record this version cannot read still tells: the base it names, and the parts it sets or clears (none when its overlay cannot be read either). */
  type Unreadable = { base: unknown; aside?: { set: string[]; cleared: string[] } };
  /** Stored records this store could not read, by id (still taken). */
  let unreadableIds = new Map<string, Unreadable>();
  const asideIn = (id: string) => setAside.get(id) ?? unreadableIds.get(id)?.aside;
  const setAsideIn = (id: string): readonly string[] => asideIn(id)?.set ?? [];
  /**
   * The layers of a view, lowest first (a system view is one layer over the default). `unknownBase`:
   * something below it is missing or cannot be read, so it may hold any part. `without` ends
   * the layers at that view, as if nothing were stored there or below.
   */
  const layersOf = (id: string, without?: string): { layers: ViewLayer[]; broken?: string; unknownBase?: boolean; loops?: boolean; missing?: string } => {
    const layers: ViewLayer[] = [];
    const seen = new Set<string>();
    let broken: string | undefined;
    let cur: string | null | undefined = id;
    while (cur != null && cur !== without) {
      if (seen.has(cur)) return { layers, broken: broken ?? `its bases loop through '${cur}'`, loops: true };
      seen.add(cur);
      const sys = systemById.get(cur);
      if (sys) {
        layers.unshift({ source: sys.id, overlay: viewOverlay(defaults, sys) });
        break;
      }
      const rec = stored.get(cur);
      const blind = rec ? undefined : unreadableIds.get(cur);
      if (blind) {
        broken ??= `its base '${cur}' cannot be read`;
        const { base, aside } = blind;
        // When its overlay can be read, only the parts it holds are not known here, and what is below it counts.
        layers.unshift({ source: cur, overlay: emptyViewOverlay() });
        if (!aside || (base != null && typeof base !== 'string')) return { layers, broken, unknownBase: true };
        cur = base as string | null | undefined;
        continue;
      }
      if (!rec) return { layers, broken: broken ?? `its base '${cur}' does not exist`, unknownBase: true, missing: cur };
      layers.unshift({ source: rec.id, overlay: rec.overlay });
      cur = rec.base;
    }
    return { layers, ...(broken ? { broken } : {}) };
  };
  const resolve = (id: string, without?: string) => resolveViewLayers(defaults, layersOf(id, without).layers);

  let views: View[] = [];
  let byId = new Map<string, View>();
  let unreadable: ViewStoreState['unreadable'] = {};
  /** The parts set aside in a view's own record and in the views it rests on, unless a layer above sets or clears them. */
  const unreadableIn = (id: string, without?: string): string[] => {
    const parts = new Set<string>();
    const covered = new Set<string>();
    const { layers, unknownBase } = layersOf(id, without);
    for (const layer of [...layers].reverse()) {
      for (const part of setAsideIn(layer.source)) if (!covered.has(part)) parts.add(part);
      for (const part of [...Object.keys(layer.overlay.values), ...layer.overlay.unset, ...(asideIn(layer.source)?.cleared ?? [])]) covered.add(part);
    }
    if (unknownBase) for (const part of VIEW_PARTS) if (!covered.has(part)) parts.add(part);
    return [...parts];
  };
  const reindex = () => {
    views = [...system, ...[...stored.values()].map((rec): View => {
      const { overlay: _o, base: _b, ...meta } = rec;
      return { ...meta, ...resolve(rec.id).view };
    })];
    byId = new Map(views.map((v) => [v.id, v]));
    unreadable = Object.create(null) as typeof unreadable; // keyed by stored ids: `__proto__` must be an own key
    for (const rec of stored.values()) {
      const parts = unreadableIn(rec.id);
      const { missing } = layersOf(rec.id);
      if (parts.length) unreadable[rec.id] = { parts, showable: !parts.some(isMembershipPart), ...(missing === undefined ? {} : { missingBase: missing }) };
    }
  };
  const touches = (overlay: ViewOverlay | undefined, part: string) => !!overlay && (Object.prototype.hasOwnProperty.call(overlay.values, part) || (overlay.unset as string[]).includes(part));
  /** `part` written explicitly into `over`: the value `look` holds, or cleared when it holds none. */
  const writeExplicitly = (over: ViewOverlay, look: ViewShape, part: string) => {
    if (!(VIEW_PARTS as readonly string[]).includes(part)) return; // a part this version does not know: nothing to write
    const key = part as ViewPart;
    const held = (viewParts(look) as Record<string, unknown>)[part];
    const values = over.values as Record<string, unknown>;
    if (held !== undefined) {
      values[part] = held;
      over.unset = over.unset.filter((p) => p !== key);
    } else {
      delete values[part];
      if (!over.unset.includes(key)) over.unset.push(key);
    }
  };
  /**
   * The parts set aside under the view `source` (in its record or the views it rests on) that its
   * own layers, or `extra` over it, set or clear: what it shows for them was chosen, not this
   * version's fallback for a part it cannot read.
   */
  const chosenIn = (source: string | null | undefined, extra?: ViewOverlay): Set<string> => {
    const out = new Set<string>();
    if (source == null) return out;
    const uncovered = new Set(unreadableIn(source));
    const { layers, unknownBase } = layersOf(source);
    for (const part of [...layers.flatMap((layer) => setAsideIn(layer.source)), ...(unknownBase ? VIEW_PARTS : [])]) {
      if (!uncovered.has(part) || touches(extra, part)) out.add(part);
    }
    return out;
  };
  /**
   * `look` as an overlay over the view `base` (or the default view). A part set aside below `base`
   * (or in the record `own` being rewritten) that `chosen` holds is written explicitly, so the
   * record keeps what was chosen even when it equals this version's fallback (a filter equal to
   * what the base shows without its unreadable one, or a filter cleared over it). Any other such
   * part is left to the plain difference: unchanged, it stays inherited from the record that
   * holds it, which a version that can read it still shows. Where the bases lead back to `own`, it
   * is taken over them without `own`: what it holds itself is what is being written.
   */
  const overlayOver = (base: string | null | undefined, look: ViewShape, chosen: Set<string>, own?: string): ViewOverlay => {
    const over = viewOverlay(base != null ? resolve(base, own).view : defaults, look);
    const candidates = new Set([...(base != null ? unreadableIn(base, own) : []), ...(own ? setAsideIn(own) : [])]);
    for (const part of candidates) if (chosen.has(part)) writeExplicitly(over, look, part);
    return over;
  };
  /** `look` as the whole of the view `id`, over the default one. What its record holds and this version cannot read stays there. */
  const wholeOverlay = (id: string, look: ViewShape, chosen: Set<string>): ViewOverlay => {
    const over = overlayOver(undefined, look, chosen, id);
    for (const part of setAsideIn(id)) {
      if (chosen.has(part)) continue;
      delete (over.values as Record<string, unknown>)[part];
      over.unset = over.unset.filter((other) => other !== part);
    }
    return over;
  };
  /**
   * The changes that make `draft` over the view `id`. Its unreadable membership parts are written
   * explicitly (an active view's changes are what cover them), and so are its other unreadable
   * parts that `prior` changes set or cleared.
   */
  const changesFor = (id: string, draft: ViewShape, prior?: ViewOverlay): ViewOverlay => {
    const over = viewOverlay(viewOrThrow(id), draft);
    for (const part of unreadable[id]?.parts ?? []) if (isMembershipPart(part) || touches(prior, part)) writeExplicitly(over, draft, part);
    return over;
  };
  /** Whether a view would show other items than it holds: a part of its membership was set aside. */
  const membershipUnreadable = (id: string) => unreadable[id]?.showable === false;
  /** Whether `over` sets or clears every part of the view's membership that was set aside: with it on top, the items are right. */
  const coversMembership = (id: string, over: ViewOverlay | undefined) =>
    (unreadable[id]?.parts ?? []).filter(isMembershipPart).every((part) => touches(over, part));
  reindex();

  let activeId = ALL_VIEW_ID;
  /** What was put over the active view's unreadable membership (by a link, or before a newer version made it unreadable): what `revert` goes back to. */
  let cover: { id: string; overlay: ViewOverlay } | undefined;
  /** The parts the link that opened the active view set or cleared. */
  let fromLink: { id: string; changes: ViewOverlay } | undefined;
  let changes = emptyViewOverlay();
  /** How many times the person went to a view (`select`, a link): a `saveAs` that ends later leaves them there. */
  let moves = 0;
  /** What was edited since each running `saveAs` was called. */
  const editedSince = new Set<ViewOverlay>();
  /** The parts each running `save` writes, by view. */
  const beingSaved = new Set<{ id: string; parts: string[] }>();
  let state: ViewStoreState;
  const snapshot = (): ViewStoreState => {
    const active = byId.get(activeId) ?? system[0]!;
    return { views, activeId, changes, draft: applyViewOverlay(active, changes), modified: !isEmptyViewOverlay(changes), hydrated, unreadable };
  };
  state = snapshot();
  const emit = () => {
    // What a link set, and what covers an unreadable membership, count only while they still do.
    if (cover && (cover.id !== activeId || !membershipUnreadable(activeId))) cover = undefined;
    if (fromLink) {
      const kept = [...Object.keys(fromLink.changes.values), ...fromLink.changes.unset].filter((part) => touches(changes, part));
      fromLink = fromLink.id === activeId && kept.length ? { id: activeId, changes: { values: {}, unset: kept as ViewPart[] } } : undefined;
    }
    state = snapshot();
    for (const l of listeners) l(state);
  };

  const viewOrThrow = (id: string): View => {
    const v = byId.get(id);
    if (!v) throw new Error(`no view '${id}' (views: ${views.map((x) => x.id).join(', ')})`);
    return v;
  };
  const storedOrThrow = (id: string, action: string): StoredView => {
    if (systemById.has(id)) throw new Error(`${action}: '${id}' is a system view; save as a new view instead`);
    const rec = stored.get(id);
    if (!rec) throw new Error(`${action}: no stored view '${id}'`);
    return rec;
  };
  /** Whether an id is in use. A record this version could not read may be gone since: then its id is free. */
  const isTaken = async (id: string): Promise<boolean> => byId.has(id) || (unreadableIds.has(id) && (await storedVersion(id)).raw !== undefined);
  const uniqueId = async (name: string): Promise<string> => {
    const base = name.trim().toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '') || 'view';
    let id = base;
    for (let n = 2; await isTaken(id).catch(() => true); n++) id = `${base}-${n}`;
    return id;
  };
  /**
   * A stored record as read: as the provider gave it (`raw`, what reports carry) and through
   * `migrate`, once per read, so a `migrate` that mutates its input or is not idempotent never
   * runs twice on one read (the parse and the foreign parts both use `migrated`).
   */
  type ReadRecord = { raw: unknown; migrated: unknown };
  const readOf = (raw: unknown): ReadRecord => ({ raw, migrated: migrate(raw) });
  const parse = (read: ReadRecord) => StoredViewSchema.safeParse(read.migrated);
  const noteParts = (id: string, set: string[], cleared: string[]) => {
    if (set.length || cleared.length) setAside.set(id, { set, cleared });
    else setAside.delete(id);
  };
  /** Note which parts of a stored record were set aside, reporting those that change what it shows. */
  const noteSetAside = (rec: StoredView, read: ReadRecord) => {
    const raw = read.raw;
    const { values = {}, unset = [] } = foreignIn(read) ?? {};
    const parts = Object.keys(values);
    noteParts(rec.id, parts, unset);
    const shown = parts.filter((part) => part === 'ordering' || isMembershipPart(part));
    if (shown.length) {
      const what = shown.some(isMembershipPart) ? 'it cannot be shown (it would show other items than it holds)' : 'it shows in its base\'s order';
      let key: string | undefined;
      try {
        key = `set aside\u0000${rec.id}\u0000${JSON.stringify(shown.map((part) => [part, values[part]]))}`; // once per view and value, however often it is renamed
      } catch {
        key = undefined;
      }
      report(raw, new Error(`view '${rec.id}': this version cannot read its ${shown.join(', ')}; ${what}. The parts are kept as stored`), key);
    }
  };
  /** The overlay parts of a stored record this version cannot read, to write back with it. */
  const foreignIn = (read: ReadRecord): ForeignViewParts | undefined => {
    try {
      return splitViewOverlay((read.migrated as { overlay?: unknown } | null)?.overlay).foreign;
    } catch {
      return undefined;
    }
  };
  /**
   * Writes made here, in order (`seq`), by id: a read of all views that started before one of
   * them keeps what that write left (the record, or its absence), never an older copy.
   */
  let seq = 0;
  const touched = new Map<string, number>();
  const touch = (id: string) => touched.set(id, ++seq);
  /** Report a record once, however often the views are read again. */
  const reported = new Set<string>();
  const report = (raw: unknown, error: unknown, key?: string) => {
    let name: string;
    try {
      name = key ?? `${JSON.stringify(raw)}\u0000${(error as Error)?.message ?? String(error)}`;
    } catch {
      name = String(error);
    }
    if (reported.has(name)) return;
    reported.add(name);
    onInvalid(raw, error);
  };
  /** Changes made over the active view, kept relative to it. */
  const setDraft = (draft: ViewShape) => {
    const before = state.draft;
    const next = changesFor(activeId, draft, changes);
    // A part this version cannot read (an ordering), changed by hand and now set back to what the
    // view shows for it, is no change: saving it would put that fallback over the stored one.
    const [was, is, view] = [before, draft, viewOrThrow(activeId)].map((look) => viewParts(look) as Record<string, unknown>) as [Record<string, unknown>, Record<string, unknown>, Record<string, unknown>];
    for (const part of unreadable[activeId]?.parts ?? []) {
      if (isMembershipPart(part) || (fromLink?.id === activeId && touches(fromLink.changes, part))) continue;
      if (jsonEqual(was[part], is[part]) || !jsonEqual(is[part], view[part])) continue;
      delete (next.values as Record<string, unknown>)[part];
      next.unset = next.unset.filter((p) => p !== part);
    }
    changes = next;
  };

  /** Writes to one view run one after another. */
  const queues = new Map<string, Promise<unknown>>();
  const serial = <R>(id: string, job: () => Promise<R>): Promise<R> => {
    const run = (queues.get(id) ?? Promise.resolve()).then(job, job);
    const tail = run.catch(() => {});
    queues.set(id, tail);
    void tail.then(() => queues.get(id) === tail && queues.delete(id));
    return run;
  };

  /** A view as stored now: no `raw` when it was deleted. Other read failures are thrown as they are. */
  type StoredNow = { version: number | undefined; raw?: ReadRecord; rec?: StoredView; opaque?: string | number };
  const storedVersion = async (id: string): Promise<StoredNow> => {
    try {
      const versioned = provider.getVersioned && provider.updateIfVersion ? await provider.getVersioned(id) : undefined;
      const item = versioned ? versioned.item : await provider.getOne(id);
      if (item === null || item === undefined) return { version: undefined };
      const read = readOf(item);
      const rec = parse(read).data;
      return { version: rec?.version, raw: read, ...(rec ? { rec } : {}), ...(versioned ? { opaque: versioned.version } : {}) };
    } catch (e) {
      if (isNotFound(e)) return { version: undefined };
      throw e; // offline, forbidden...: not a conflict
    }
  };

  const staleNow = (id: string, expected: number, now: StoredNow, rebased?: readonly string[]) =>
    new StaleViewError(id, expected, now.version, now.raw !== undefined && now.version === undefined, rebased);
  /** The same record: an id deleted and used again can come back with the same version. A storage may write an absent field as `null` or as its default (`pinned`), or drop one. */
  const isSame = (a: StoredView | undefined, b: StoredView) => {
    const plain = (rec: StoredView) => JSON.parse(JSON.stringify(Object.fromEntries(Object.entries(rec).filter(([key, value]) => value != null && !(key === 'pinned' && value === false))))) as unknown;
    return !!a && jsonEqual(plain(a), plain(b));
  };
  /** The views asked to be removed, each as it was seen then, or as this store wrote it over that since. */
  type Removal = { seen: StoredView; aside: ReturnType<typeof setAside.get> };
  const asked = new Set<Removal>();
  /**
   * The view being removed, as it was seen. It is held so until its removal ends, whatever is read
   * meanwhile: the views over it are re-based from it, and are never shown without it.
   */
  let removing: { rec: StoredView; aside: ReturnType<typeof setAside.get>; /** What the last list had for it, if anything. */ listed?: ReadRecord } | undefined;
  /** Put a record that was read in `stored`; one read back unchanged stays the same object (`asked` goes by it). */
  const take = (rec: StoredView, before: StoredView | undefined) => {
    stored.set(rec.id, before && isSame(before, rec) ? before : rec);
  };

  /** The whole membership shown over the active view: the replaced parts and anything else the changes narrow. */
  const coverNow = (): { id: string; overlay: ViewOverlay } => {
    const overlay = emptyViewOverlay();
    const shown = applyViewOverlay(viewOrThrow(activeId), changes);
    const parts = new Set([...unreadable[activeId]!.parts, ...Object.keys(changes.values), ...changes.unset].filter(isMembershipPart));
    for (const part of parts) writeExplicitly(overlay, shown, part);
    return { id: activeId, overlay };
  };
  /**
   * When the active view's membership can no longer be read (another version wrote it), keep what
   * was shown, as changes over "All", rather than show the view with its filter left out. Changes
   * that replace all it cannot read (a link's, say) already keep it: the view stays.
   */
  const keepShownIfUnreadable = (shown: ViewShape) => {
    if (!membershipUnreadable(activeId)) return;
    if (coversMembership(activeId, changes)) {
      if (cover?.id !== activeId || !coversMembership(activeId, cover.overlay)) cover = coverNow();
      return;
    }
    activeId = ALL_VIEW_ID;
    changes = viewOverlay(viewOrThrow(ALL_VIEW_ID), shown);
  };
  /** Settle what is shown after a read, before anything is emitted: never one state with the view unfiltered. */
  const settleActive = (shown: ViewShape) => {
    if (byId.has(activeId)) return keepShownIfUnreadable(shown);
    // Deleted: its changes now apply over "All". Rewritten into a record this version cannot read: what was shown stays.
    if (unreadableIds.has(activeId)) changes = viewOverlay(viewOrThrow(ALL_VIEW_ID), shown);
    activeId = ALL_VIEW_ID;
  };
  const noteUnreadable = (id: string, read: ReadRecord) => {
    const { base, overlay } = (read.migrated ?? {}) as { base?: unknown; overlay?: unknown };
    let aside: Unreadable['aside'];
    try {
      const split = overlay === undefined ? undefined : splitViewOverlay(overlay);
      aside = split && { set: [...Object.keys(split.overlay.values), ...split.overlay.unset, ...Object.keys(split.foreign.values)], cleared: split.foreign.unset };
    } catch {
      aside = undefined;
    }
    unreadableIds.set(id, { base, ...(aside ? { aside } : {}) });
  };
  /** Read one stored view back after a conflict; the active view's changes stay on top of it. */
  const reload = (id: string, read: ReadRecord | undefined) => {
    const shown = state.draft;
    const p = read === undefined ? undefined : parse(read);
    if (read && p?.success) {
      take(p.data, stored.get(id));
      noteSetAside(p.data, read);
      unreadableIds.delete(id);
    } else {
      stored.delete(id);
      setAside.delete(id);
      if (read) noteUnreadable(id, read);
      else unreadableIds.delete(id);
    }
    touch(id);
    reindex();
    settleActive(shown);
    emit();
  };

  /** Write a changed record, refused when the stored one is no longer at the version read. */
  type Patch = Omit<Partial<StoredView>, 'id' | 'version'>;
  const write = (id: string, patch: (rec: StoredView) => Patch | Promise<Patch>): Promise<StoredView> =>
    serial(id, async () => {
      const rec = storedOrThrow(id, 'write');
      const patched = await patch(rec);
      const next = StoredViewSchema.parse({ ...rec, ...patched, version: rec.version + 1 });
      const { id: _id, ...parsed } = next;
      const now = await storedVersion(id);
      if (now.version !== rec.version) {
        reload(id, now.raw);
        throw staleNow(id, rec.version, now);
      }
      // What a newer version wrote in the record just read, and this one cannot read, goes back as it was.
      const foreign = now.raw ? foreignIn(now.raw) : undefined;
      const body = (foreign ? { ...parsed, overlay: withForeignParts(next.overlay, foreign) } : parsed) as Partial<StoredView>;
      try {
        if (now.opaque !== undefined) await provider.updateIfVersion!(id, body, now.opaque);
        else await provider.update(id, body);
      } catch (e) {
        if (!isWriteConflict(e) && !isNotFound(e)) throw e;
        const after = await storedVersion(id);
        reload(id, after.raw);
        throw staleNow(id, rec.version, after);
      }
      stored.set(id, next);
      for (const removal of asked) if (removal.seen === rec) removal.seen = next;
      // Only the parts written back as they were: one the new overlay sets or clears is no longer set aside.
      const kept = (parts: string[]) => parts.filter((part) => !touches(next.overlay, part));
      noteParts(id, kept(Object.keys(foreign?.values ?? {})), kept(foreign?.unset ?? []));
      touch(id);
      reindex();
      return next;
    });

  /** The nearest view others can read (shared or system), and the active draft as changes over it. */
  const sharable = (): ViewUrlState => {
    let id: string | null | undefined = activeId;
    const seen = new Set<string>();
    while (id != null && !seen.has(id) && stored.get(id)?.scope === 'personal') {
      seen.add(id);
      id = stored.get(id)!.base;
    }
    const anchor = id != null && byId.has(id) && stored.get(id)?.scope !== 'personal' ? id : ALL_VIEW_ID;
    const link = (view: string, over: ViewOverlay): ViewUrlState => (isEmptyViewOverlay(over) ? { view } : { view, changes: over });
    if (anchor !== ALL_VIEW_ID && !systemById.has(anchor)) {
      // Over a view with parts set aside, the link says what was shown for each of them (overlayOver).
      const over = overlayOver(anchor, state.draft, chosenIn(activeId, changes));
      // A part this version does not know cannot be cleared in a link: then it says all that is shown, over "All".
      return coversMembership(anchor, over) ? link(anchor, over) : link(ALL_VIEW_ID, viewOverlay(viewOrThrow(ALL_VIEW_ID), state.draft));
    }
    return link(anchor, viewOverlay(viewOrThrow(anchor), state.draft));
  };

  const applyUrl = (url: ViewUrlState | null): boolean => {
    const found = url ? byId.get(url.view) : undefined;
    // The link's changes are its top layer: they may set or clear the membership the view cannot read.
    const view = found && coversMembership(found.id, url?.changes) ? found : undefined;
    activeId = view ? view.id : ALL_VIEW_ID;
    moves++;
    changes = view && url?.changes ? changesFor(view.id, applyViewOverlay(view, url.changes), url.changes) : emptyViewOverlay();
    cover = view && membershipUnreadable(view.id) ? coverNow() : undefined;
    fromLink = view && url?.changes ? { id: view.id, changes: url.changes } : undefined;
    emit();
    return !url || !!view;
  };

  /** The base a stored view names, also one this version cannot read. */
  const baseOf = (id: string): string | null | undefined => {
    const base = stored.has(id) ? stored.get(id)!.base : unreadableIds.get(id)?.base;
    return typeof base === 'string' ? base : undefined;
  };
  const idOf = (read: ReadRecord): unknown => (read.migrated as { id?: unknown } | null)?.id ?? (read.raw as { id?: unknown } | null)?.id;
  /**
   * The records of a list. One that this store holds and the list leaves out, or gives in an older
   * version, is read by itself: a view is not taken for gone, nor put back as it was, because a list
   * lags. One that cannot be read by itself stays as it is here (`kept`). While a view is removed, one
   * below it fails the read instead: what is moved onto it is stored as the difference from it, and
   * would lose the rest.
   */
  const readList = async (data: readonly unknown[]): Promise<{ reads: ReadRecord[]; kept: string[] }> => {
    const reads = data.map(readOf);
    const kept: string[] = [];
    const isBelow = (id: string) => {
      const passed = new Set<string>();
      for (let cur = removing?.rec.base; cur != null && !passed.has(cur); cur = baseOf(cur)) {
        if (cur === id) return true;
        passed.add(cur);
      }
      return false;
    };
    for (const id of new Set([...stored.keys(), ...unreadableIds.keys()])) {
      if (id === removing?.rec.id) continue;
      const at = reads.findIndex((read) => idOf(read) === id);
      const version = at < 0 ? undefined : (reads[at]!.migrated as { version?: unknown } | null)?.version;
      if (at >= 0 && !(typeof version === 'number' && version < (stored.get(id)?.version ?? 0))) continue;
      const now = await storedVersion(id).catch((error: unknown) => {
        if (isBelow(id)) throw error;
        return undefined;
      });
      const fresh = now?.raw ? [now.raw] : [];
      if (at >= 0) reads.splice(at, 1, ...fresh); // where it was: the order is the list's
      else reads.push(...fresh);
      if (!now) kept.push(id);
    }
    // One written here and gone since (removed), which the list still has.
    for (const read of [...reads]) {
      const id = idOf(read);
      if (typeof id !== 'string' || !touched.has(id) || stored.has(id) || unreadableIds.has(id)) continue;
      const now = await storedVersion(id).catch(() => undefined);
      if (now) reads.splice(reads.indexOf(read), 1, ...(now.raw ? [now.raw] : []));
    }
    // A base that the list leaves out: without it, no view over it could be shown.
    const asked = new Set<unknown>([...reads.map(idOf), ...kept, removing?.rec.id]);
    for (const read of reads) { // also those added on the way
      const { base } = (read.migrated ?? {}) as { base?: unknown };
      if (typeof base !== 'string' || asked.has(base) || systemById.has(base)) continue;
      asked.add(base);
      const now = await storedVersion(base).catch(() => undefined);
      if (now?.raw) reads.push(now.raw);
    }
    return { reads, kept };
  };
  /** Reads of all views, numbered as they start: one that ends after a later one was used is dropped. */
  let started = 0;
  let used = 0;

  function hydrate(): Promise<ViewStoreState> {
    if (hydrating) return hydrating;
    const since = seq;
    const nth = ++started;
    hydrating = provider.getList({}).then(({ data }) => readList(data)).then(
      ({ reads, kept }) => {
        if (nth < used) return state;
        const shown = state.draft;
        const prior = stored;
        const priorSetAside = setAside;
        const priorUnreadable = unreadableIds;
        stored = new Map();
        setAside = new Map();
        unreadableIds = new Map();
        for (const read of reads) {
          const { raw } = read;
          const p = parse(read);
          if (!p.success) {
            const id = idOf(read);
            if (typeof id === 'string') noteUnreadable(id, read);
            report(raw, p.error);
          } else if (systemById.has(p.data.id)) report(raw, new Error(`'${p.data.id}' is a system view id`));
          else {
            take(p.data, prior.get(p.data.id));
            noteSetAside(p.data, read);
          }
        }
        for (const id of kept) {
          const mine = prior.get(id);
          const aside = priorSetAside.get(id);
          if (mine) stored.set(id, mine);
          else if (priorUnreadable.has(id)) unreadableIds.set(id, priorUnreadable.get(id)!);
          if (mine && aside) setAside.set(id, aside);
        }
        // A write made here since the read started stands, the read may predate it; unless it read a
        // later version, someone else's over mine.
        for (const [id, at] of touched) {
          if (at <= since) continue;
          const mine = prior.get(id);
          if (mine && (stored.get(id)?.version ?? 0) > mine.version) continue;
          if (mine) stored.set(id, mine);
          else stored.delete(id);
          if (mine) unreadableIds.delete(id);
          else if (priorUnreadable.has(id)) unreadableIds.set(id, priorUnreadable.get(id)!);
          const aside = priorSetAside.get(id);
          if (mine && aside) setAside.set(id, aside);
          else setAside.delete(id);
        }
        if (removing) {
          const { id } = removing.rec;
          removing.listed = reads.find((read) => idOf(read) === id);
          unreadableIds.delete(id);
          stored.set(id, removing.rec);
          if (removing.aside) setAside.set(id, removing.aside);
          else setAside.delete(id);
        }
        for (const rec of stored.values()) {
          const { broken, loops } = layersOf(rec.id);
          if (!broken) continue;
          const unknown = unreadableIn(rec.id);
          report(rec, new Error(`view '${rec.id}': ${broken}; ${unknown.length ? `its ${unknown.join(', ')} may not be what it shows` : loops ? 'it shows what the views of the loop set, over the default view' : 'what it shows does not come from there'}`));
        }
        hydrated = true;
        reindex();
        used = nth;
        settleActive(shown);
        if (pendingUrl !== undefined) {
          const url = pendingUrl;
          pendingUrl = undefined;
          // fromUrlState returned true before the views were read: say so if the link did not apply.
          if (!applyUrl(url) && url) report(url, new Error(`a link to the view '${url.view}' opens "All": the view is unknown here, or this version cannot read its membership`));
        } else emit();
        return state;
      },
      (error) => {
        hydrating = null; // a failed read can be retried
        throw error;
      },
    );
    return hydrating;
  }

  /** Store what the person set in a view: `parts` of it, as `set`. */
  const saveNow = (id: string, set: ViewOverlay, parts: readonly string[]): Promise<View> => {
    /** Whether all that a view shows over `base` is known, so that it can be stored without it. */
    const isKnown = (base: string | null | undefined, chosen: ReadonlySet<string>) => base != null && unreadableIn(base, id).every((part) => chosen.has(part));
    // What the view rested on when the save was asked for, where all of it was known.
    const askedBase = stored.get(id)?.base;
    const askedChosen = chosenIn(id, set);
    const askedUnder = askedBase != null && isKnown(askedBase, askedChosen) ? resolve(askedBase, id).view : undefined;
    // The saves of one view, in the order they were asked for: one may wait longer than the next for the views below.
    return serial(`\u0000save\u0000${id}`, async () => {
      // What is being written to the views below it counts as theirs.
      const below = layersOf(id).layers.flatMap(({ source }) => (source === id ? [] : queues.get(source) ?? []));
      if (below.length) await Promise.all(below);
      const next = await write(id, async ({ base }) => {
        // The changes over the views as they are now: what was not changed is not taken for a change.
        const look = applyViewOverlay(viewOrThrow(id), set);
        const chosen = chosenIn(id, set);
        const overlay = overlayOver(base, look, chosen, id);
        if (base == null || systemById.has(base)) return { overlay };
        const unsaid = parts.filter((part) => !touches(overlay, part));
        // A base that is gone: this store still has what it held, or had it when the save was asked for, and nobody else will.
        const own = stored.get(id)!.overlay;
        const whole = isKnown(base, chosen)
          ? wholeOverlay(id, look, chosen)
          : askedUnder && wholeOverlay(id, applyViewOverlay(applyViewOverlay(askedUnder, own), set), new Set([...askedChosen, ...chosen]));
        let read: Awaited<ReturnType<typeof readBelow>>;
        try {
          read = await readBelow(base);
          if (!read && whole && (await restsOnNothing(base))) return { base: null, overlay: whole };
        } catch (error) {
          if (unsaid.length) throw error;
          return { overlay }; // it changes nothing here
        }
        // A part that was set to what the view below was last known to hold, and holds no more (or in a form
        // only a newer version reads), is said outright. One that was not set stays the other view's.
        const [under, blind] = read ? asIfRead(read, () => [viewParts(resolve(base, id).view) as Record<string, unknown>, unreadableIn(base, id)] as const) : [undefined, []];
        const held = viewParts(look) as Record<string, unknown>;
        for (const part of unsaid) {
          if (!under || blind.includes(part) || !jsonEqual(under[part], held[part])) writeExplicitly(overlay, look, part);
        }
        return { overlay };
      });
      if (activeId === id) {
        const shown = state.draft;
        changes = changesFor(id, shown, changes); // edits made while saving stay unsaved
        keepShownIfUnreadable(shown);
      }
      emit();
      return viewOrThrow(next.id);
    });
  };
  /** An edit was made of what was shown as `before`. */
  const noteEdit = (before: ViewShape): void => {
    const { draft } = state;
    const edit = viewOverlay(before, draft);
    for (const since of editedSince) for (const part of [...Object.keys(edit.values), ...edit.unset]) writeExplicitly(since, draft, part);
  };
  /** Save the draft as a new view, and show it (see `ViewStore.saveAs`). */
  const saveAsNow = async (
    name: string,
    { scope = 'personal', id, base, kind = 'view' }: SaveAsOptions,
    shown: { draft: ViewShape; activeId: string; chosen: Set<string>; unread: readonly string[]; moves: number; since: ViewOverlay },
  ): Promise<View> => {
    if (!hydrated) throw new Error('saveAs: call hydrate() first, so a new id never collides with a stored view not yet read');
    if (kind === 'view' && affordances.savedViews === false) throw new Error('saveAs: this collection does not offer saved views (affordances.savedViews: false)');
    if (kind === 'filter' && affordances.savedFilters === false) throw new Error('saveAs: this collection does not offer saved filters (affordances.savedFilters: false)');
    const active = viewOrThrow(shown.activeId);
    const onto = base ?? (scope === 'personal' && active.scope !== 'personal' && active.id !== ALL_VIEW_ID ? active.id : undefined);
    if (onto !== undefined) {
      const below = viewOrThrow(onto);
      if (scope === 'shared' && below.scope === 'personal') throw new Error(`saveAs: a shared view cannot rest on the personal view '${onto}'`);
    }
    const viewId = id ?? (await uniqueId(name));
    if (id !== undefined && (await isTaken(id))) throw new Error(`saveAs: a view '${viewId}' already exists`);
    // What the shown view chose holds over any base; a filter carries only its membership.
    const chosen = new Set([...shown.chosen].filter((part) => kind !== 'filter' || isMembershipPart(part)));
    const overlayOn = (below: string | undefined) => {
      const under = below !== undefined ? resolve(below).view : defaults;
      const target: ViewShape = kind === 'filter' ? { ...under, membership: shown.draft.membership } : shown.draft;
      // A part shown here that the view below now holds in a form only a newer version reads: said outright, or it would show there.
      const newer = below === undefined || kind === 'filter' ? [] : unreadableIn(below).filter((part) => !isMembershipPart(part) && !shown.unread.includes(part));
      const overlay = overlayOver(below, target, new Set([...chosen, ...newer]));
      if (below !== undefined && !coversMembership(below, overlay)) {
        throw new Error(`saveAs: the membership of '${below}' cannot be read by this version, so a view over it could not be shown`);
      }
      return overlay;
    };
    overlayOn(onto);
    const create = async () => {
      // Taken over the view below as it is stored now, so that the new one looks as what is shown. When
      // that view is gone (removed while this waited, or elsewhere), or holds a filter this version
      // cannot read and what is shown does not replace, the new one is saved whole, over the default view.
      const isStored = onto !== undefined && stored.has(onto);
      const read = isStored ? await readBelow(onto) : undefined;
      let below = onto !== undefined && byId.has(onto) && (!isStored || read) ? onto : undefined;
      const overlayNow = () => {
        try {
          return overlayOn(below);
        } catch {
          return overlayOn((below = undefined));
        }
      };
      const overlay = read ? asIfRead(read, overlayNow) : overlayNow();
      const rec = StoredViewSchema.parse({ id: viewId, name, scope, version: 1, ...(below !== undefined ? { base: below } : {}), overlay });
      await provider.create(rec);
      const { draft } = state;
      if (read) adopt(read);
      stored.set(viewId, rec);
      setAside.delete(viewId);
      unreadableIds.delete(viewId);
      touch(viewId);
      reindex();
      if (moves === shown.moves) {
        activeId = viewId;
        // What was saved, with what was edited since: whatever became of the view it was made from.
        const shownNow = applyViewOverlay(shown.draft, shown.since);
        changes = changesFor(viewId, shownNow);
        keepShownIfUnreadable(shownNow);
      } else settleActive(draft); // the person went to another view meanwhile: they stay there, as it is stored now
      emit();
      return viewOrThrow(viewId);
    };
    // After what is being written to the view below it: one being removed must not get a new view over it.
    return onto !== undefined && stored.has(onto) ? serial(onto, create) : create();
  };

  const refresh = async (): Promise<ViewStoreState> => {
    if (hydrating && !hydrated) await hydrating.catch(() => undefined); // a first read in flight: let it apply a pending link
    hydrating = null;
    await hydrate();
    // The unsaved changes stay changes over the active view's new version: never what it looked
    // like before (a later Save would undo someone else's change without a conflict).
    if (!byId.has(activeId)) activeId = ALL_VIEW_ID; // deleted elsewhere: the changes apply over "All"
    changes = changesFor(activeId, applyViewOverlay(viewOrThrow(activeId), changes), changes);
    emit();
    return state;
  };

  /**
   * Delete a stored view (see `ViewStore.remove`). One removal at a time, in the view's write queue:
   * after this store's own writes to it. It takes the queues of the views over it one by one, and
   * nothing that holds one of those waits for a removal.
   */
  const remove = async (id: string): Promise<RemovedView> => {
    const removal: Removal = { seen: storedOrThrow(id, 'remove'), aside: setAside.get(id) };
    asked.add(removal);
    return serial('\u0000remove', () => serial(id, () => removeNow(id, removal))).finally(() => asked.delete(removal));
  };
  const removeNow = async (id: string, { seen, aside }: Removal): Promise<RemovedView> => {
    const rebased: string[] = [];
    const refuse = (now: StoredNow) => {
      removing = undefined;
      reload(id, now.raw);
      return staleNow(id, seen.version, now, rebased);
    };
    /** Whether the last list had a later version of it, or one that cannot be read. */
    const isOvertaken = () => {
      if (!removing?.listed) return false;
      const { data } = parse(removing.listed);
      return !data || (data.version >= seen.version && !isSame(data, seen));
    };
    const refuseLost = () => {
      const lost = [...unreadableIds].filter(([, { base }]) => base === id).map(([child]) => child);
      if (lost.length) throw new Error(`remove: the views ${lost.map((c) => `'${c}'`).join(', ')} rest on '${id}' and cannot be read by this version, so they could not keep how they look`);
    };
    const now = await storedVersion(id);
    if (now.raw) {
      if (!isSame(now.rec, seen)) throw refuse(now);
      noteSetAside(seen, now.raw);
    } else {
      // Already deleted. Whoever did it may not have known all the views over it: they are moved as below.
      if (activeId === id) {
        activeId = ALL_VIEW_ID;
        changes = emptyViewOverlay();
        emit();
      }
      if (!stored.has(id) && !childrenOf(id).length) return { rebased };
      if (stored.get(id) !== seen) noteParts(id, aside?.set ?? [], aside?.cleared ?? []);
    }

    stored.set(id, seen);
    unreadableIds.delete(id);
    reindex();
    removing = { rec: seen, aside: setAside.get(id) };
    try {
      await refresh(); // the views made over it elsewhere
      if (isOvertaken()) {
        const later = await storedVersion(id);
        if (later.raw && !isSame(later.rec, seen)) throw refuse(later);
      }
      refuseLost();
      refuseBlind(id, childrenOf(id));

      // Views made over it keep how they look: re-based onto its base, overlay recomputed. One may
      // come to rest on it while others are moved, so look again until none does.
      let last: StoredNow;
      do {
        for (let child = childrenOf(id)[0]; child; child = childrenOf(id)[0]) {
          try {
            if (await rebaseOff(seen, child.id)) rebased.push(child.id);
          } catch (e) {
            throw e instanceof StaleViewError ? new StaleViewError(e.viewId, e.expected, e.actual, e.unreadable, rebased) : e;
          }
        }
        last = await storedVersion(id);
        refuseLost();
      } while (childrenOf(id).length);

      if (last.raw) {
        if (!isSame(last.rec, seen)) throw refuse(last);
        try {
          if (last.opaque !== undefined && provider.deleteIfVersion) await provider.deleteIfVersion(id, last.opaque);
          else await provider.delete(id);
        } catch (e) {
          if (!isWriteConflict(e) && !isNotFound(e)) throw e;
          const after = await storedVersion(id);
          if (after.raw) throw refuse(after);
        }
      }
      removing = undefined;
      if (activeId === id) {
        activeId = ALL_VIEW_ID;
        changes = emptyViewOverlay();
      }
      forget(id);
      return { rebased };
    } finally {
      // It failed for another reason: a later version read meanwhile is shown now. One the list left
      // out stays until the next read, so that the removal can be asked for again.
      const later = isOvertaken() ? removing?.listed : undefined;
      removing = undefined;
      if (later) reload(id, later);
    }
  };
  /** A record read by itself, and what this store held for its id when the read started. */
  type ReadAlone = { rec: StoredView; raw: ReadRecord; held: StoredView | undefined };
  /** The views `id` rests on, itself first, as stored now. `undefined` when one is gone or cannot be read: nothing can rest on `id` then. */
  const readBelow = async (id: string): Promise<Map<string, ReadAlone> | undefined> => {
    const read = new Map<string, ReadAlone>();
    for (let cur: string | null | undefined = id; cur != null && !systemById.has(cur) && !read.has(cur); cur = read.get(cur)!.rec.base) {
      const held = stored.get(cur);
      const { rec, raw } = await storedVersion(cur);
      if (!rec || !raw) return undefined;
      read.set(cur, { rec, raw, held });
    }
    return read;
  };
  /** Whether `id`, or a view it rests on, is gone: not only unreadable. */
  const restsOnNothing = async (id: string): Promise<boolean> => {
    const seen = new Set<string>();
    for (let cur: string | null | undefined = id; cur != null && !systemById.has(cur) && !seen.has(cur); ) {
      seen.add(cur);
      const { rec, raw } = await storedVersion(cur);
      if (!raw) return true;
      cur = rec?.base;
    }
    return false;
  };
  /** Take records read by themselves, except where this store wrote or read another since. */
  const adopt = (read: ReadonlyMap<string, ReadAlone>, isTrial = false) => {
    for (const [id, { rec, raw, held }] of read) {
      if (stored.get(id) !== held) continue;
      take(rec, held);
      noteSetAside(rec, raw);
      unreadableIds.delete(id);
      if (!isTrial) touch(id); // a trial tells a read in flight nothing
    }
    reindex();
  };
  /** What `job` gives with those records taken, and nothing changed after it. */
  const asIfRead = <R>(read: ReadonlyMap<string, ReadAlone>, job: () => R): R => {
    const before = [stored, setAside, unreadableIds] as const;
    [stored, setAside, unreadableIds] = [new Map(stored), new Map(setAside), new Map(unreadableIds)];
    try {
      adopt(read, true);
      return job();
    } finally {
      [stored, setAside, unreadableIds] = before;
      reindex();
    }
  };
  /** The views made over `id` (not itself, which a damaged record may name). */
  const childrenOf = (id: string) => [...stored.values()].filter((s) => s.base === id && s.id !== id);
  const forget = (id: string) => {
    stored.delete(id);
    setAside.delete(id);
    touch(id);
    reindex();
    emit();
  };
  /**
   * A child's look includes what this version cannot read (in its record or the one it rests on):
   * re-basing it would lose that. So does what it does not show thanks to the view below, which
   * clears a part this version does not know and the base sets. Where the bases form a loop, the
   * child comes to rest on nothing, and all it cannot read further round would be lost.
   */
  const refuseBlind = (id: string, children: readonly StoredView[]) => {
    const removed = stored.get(id);
    const base = removed?.base;
    const below = new Set(base != null ? unreadableIn(base) : []);
    const clearedHere = (setAside.get(id)?.cleared ?? []).filter((part) => below.has(part));
    const blindParts = (c: StoredView): string[] => [
      ...(unreadable[c.id]?.parts ?? []).filter((part) => setAsideIn(id).includes(part) || setAsideIn(c.id).includes(part) || (removed && base != null && baseAfter(removed, c.id) === null)),
      ...clearedHere.filter((part) => !setAsideIn(c.id).includes(part) && !setAside.get(c.id)?.cleared.includes(part)),
    ];
    const blind = children.filter((c) => blindParts(c).length);
    if (blind.length) {
      throw new Error(`remove: the views ${blind.map((c) => `'${c.id}'`).join(', ')} rest on '${id}' and have parts this version cannot read (${blind.map((c) => blindParts(c).join(', ')).join('; ')}), so they could not keep how they look`);
    }
  };
  /** What a view over `removed` rests on after it: its base, or nothing where that leads back to one of the two. */
  const baseAfter = (removed: StoredView, childId: string): string | null => {
    const passed = new Set([removed.id, childId]);
    for (let cur = removed.base; cur != null; cur = baseOf(cur)) {
      if (passed.has(cur)) return null;
      passed.add(cur);
    }
    return removed.base ?? null;
  };
  /** Move one view off `removed`, onto its base. False when there is nothing left to move. */
  const rebaseOff = async (removed: StoredView, childId: string): Promise<boolean> => {
    for (let attempt = 1; ; attempt++) {
      const child = stored.get(childId);
      if (child?.base !== removed.id) return false;
      refuseBlind(removed.id, [child]);
      const below = baseAfter(removed, childId);
      try {
        // The look is taken when its turn comes: after a save of it that is still running.
        await write(childId, () => ({ base: below, overlay: overlayOver(below, resolve(childId).view, chosenIn(childId), childId) }));
        return true;
      } catch (e) {
        if (!stored.has(childId) && !unreadableIds.has(childId)) return false; // deleted elsewhere
        if (!(e instanceof StaleViewError) || e.unreadable || attempt > 1) throw e; // changed elsewhere, and again: ask the person
      }
    }
  };

  return {
    get: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    hydrate,
    select(id) {
      viewOrThrow(id);
      if (membershipUnreadable(id)) {
        const { broken } = layersOf(id);
        throw new Error(`select: this version cannot read the ${unreadable[id]!.parts.join(', ')} of view '${id}'${broken ? ` (${broken})` : ''}; showing it would show other items than it holds`);
      }
      activeId = id;
      moves++;
      changes = emptyViewOverlay();
      fromLink = undefined;
      emit();
    },
    edit(change) {
      const draft = state.draft;
      if (typeof change !== 'function') checkPartNames(change);
      const next = typeof change === 'function' ? change(draft) : applyViewOverlay(draft, { values: viewParts(change as ViewShape) as ViewOverlay['values'], unset: [] });
      // As stored: a Date becomes its ISO string (filters compare the two, zodal#171); a value JSON
      // would change or drop (NaN, Infinity, a BigInt, a function) fails here, as does any value no
      // stored view can hold, not at the next save.
      let plain: unknown;
      try {
        plain = JSON.parse(JSON.stringify(next, (_k, v) => {
          if (typeof v === 'number' && !Number.isFinite(v)) throw new Error(`${v} is not a number a view can store`);
          if (typeof v === 'bigint' || typeof v === 'function' || typeof v === 'symbol') throw new Error(`a ${typeof v} is not a value a view can store`);
          return v;
        }));
      } catch (e) {
        throw new Error(`edit: not a view: ${(e as Error).message}`);
      }
      const checked = ViewShapeSchema.safeParse(plain);
      if (!checked.success) throw new Error(`edit: not a view: ${checked.error.message}`);
      setDraft(checked.data as ViewShape);
      emit();
      noteEdit(draft);
    },
    /**
     * Drop the unsaved changes. A view whose membership cannot be read (entered through a link that
     * replaces it, or rewritten elsewhere) goes back to that replacement, not to nothing (the view would then show
     * other items than it holds): its changes stay that replacement, so `modified` stays true.
     */
    revert() {
      const { draft } = state;
      const kept = cover?.id === activeId && membershipUnreadable(activeId) ? cover.overlay : undefined;
      changes = kept ? { values: { ...kept.values }, unset: [...kept.unset] } : emptyViewOverlay();
      fromLink = undefined;
      emit();
      noteEdit(draft);
    },
    async save() {
      const id = activeId;
      storedOrThrow(id, 'save');
      const set = { values: { ...changes.values }, unset: [...changes.unset] } as ViewOverlay;
      // What an earlier save is writing, and is shown otherwise now, was changed too: also when it is back to what is stored.
      for (const { parts } of [...beingSaved].filter((saving) => saving.id === id)) {
        for (const part of parts) if (!touches(set, part)) writeExplicitly(set, state.draft, part);
      }
      const saving = { id, parts: [...Object.keys(set.values), ...set.unset] };
      beingSaved.add(saving);
      try {
        return await saveNow(id, set, saving.parts);
      } finally {
        beingSaved.delete(saving);
      }
    },
    saveAs(name, options = {}) {
      // What is shown now is what gets saved, even when an earlier saveAs is still running; a double
      // click makes two views, never a collision.
      const now = { draft: state.draft, activeId, chosen: chosenIn(activeId, changes), unread: unreadable[activeId]?.parts ?? [], moves, since: emptyViewOverlay() };
      editedSince.add(now.since);
      return serial('\u0000saveAs', () => saveAsNow(name, options, now)).finally(() => editedSince.delete(now.since));
    },
    refresh,
    async makeWhole(id) {
      storedOrThrow(id, 'makeWhole');
      await refresh();
      storedOrThrow(id, 'makeWhole');
      /** What it can be stored as; none when nothing it rests on is missing. */
      const repaired = () => {
        const { layers, missing, unknownBase } = layersOf(id);
        if (missing === undefined) {
          if (!unknownBase) return undefined;
          throw new Error(`makeWhole: '${id}' rests on no missing view; this version cannot read its ${unreadable[id]!.parts.join(', ')}`);
        }
        const blind = layers.filter(({ source }) => source !== id && setAsideIn(source).length);
        if (blind.length) throw new Error(`makeWhole: '${id}' rests on ${blind.map(({ source }) => `'${source}'`).join(', ')} too, with parts this version cannot read, which would be lost`);
        return { missing, overlay: wholeOverlay(id, resolve(id).view, new Set()) };
      };
      if (!repaired()) return viewOrThrow(id);
      await write(id, async () => {
        const { missing } = repaired() ?? {};
        // A failed read of it is not its absence.
        const isBack = missing === undefined || (await storedVersion(missing)).raw !== undefined;
        const now = isBack ? undefined : repaired(); // another view may have been read meanwhile
        if (!now || now.missing !== missing) throw new Error(`makeWhole: what '${id}' rests on is there, or changed meanwhile; refresh and try again`);
        return { base: null, overlay: now.overlay };
      });
      if (activeId === id) changes = changesFor(id, state.draft, changes);
      emit();
      return viewOrThrow(id);
    },
    async rename(id, name) {
      await write(id, () => ({ name }));
      emit();
      return viewOrThrow(id);
    },
    async setPinned(id, pinned) {
      await write(id, () => ({ pinned }));
      emit();
      return viewOrThrow(id);
    },
    remove,
    provenance() {
      const { provenance } = resolve(activeId);
      for (const part of changes.unset) delete provenance[part];
      for (const part of Object.keys(changes.values) as ViewPart[]) provenance[part] = 'changes';
      return provenance;
    },
    toUrlState: sharable,
    fromUrlState(given) {
      // A link given as an object is checked as a decoded one is: one that does not parse opens "All".
      const parsed = given === null ? null : ViewUrlStateSchema.safeParse(given);
      if (parsed && !parsed.success) report(given, new Error(`a link that does not parse: ${parsed.error.message}`));
      const url = parsed === null ? null : parsed.success ? parsed.data : { view: ALL_VIEW_ID };
      if (parsed && !parsed.success) {
        if (!hydrated) pendingUrl = url;
        else applyUrl(url);
        return false;
      }
      if (!hydrated) {
        pendingUrl = url;
        return true;
      }
      return applyUrl(url);
    },
  };
}

// -- moving the old saved views here ----------------------------------------------------------

/** How a column filter (`{ id, value }`) becomes a filter condition. */
export type ColumnFilterToCondition = (filter: { id: string; value: unknown }, collection: CollectionDefinition<any>) => FilterExpression;

/** Whether a field holds numbers or dates (a two-value filter on it is a range). */
function isRangeField(collection: CollectionDefinition<any>, field: string): boolean {
  const schema = (collection.schema as { shape?: Record<string, unknown> } | undefined)?.shape?.[field];
  if (!schema) return false;
  try {
    return ['number', 'int', 'bigint', 'date'].includes(getZodBaseType(schema as never));
  } catch {
    return false;
  }
}

/**
 * The default reads a column filter as the table applied it, from the field's `filterable` (the
 * filter function the column generator gave it): a text search (`search`, `fuzzy`, or `true` on a
 * string) is a substring match (`contains`); an array field's `contains` is any of
 * (`arrayContainsAny`), `containsAll` all of (`and` of `arrayContains`); on a number or date
 * field a two-value list is a range (`[min, max]`, either end open when `null` or absent); another
 * list is any of (`in`), a scalar is equal (`eq`). Anything else has no portable meaning and
 * throws, so no filter is dropped, narrowed or widened silently.
 */
export const defaultColumnFilterToCondition: ColumnFilterToCondition = ({ id, value }, collection) => {
  const open = (v: unknown) => v === null || v === undefined || v === '';
  const filterable = (collection.fieldAffordances as Record<string, { filterable?: unknown }> | undefined)?.[id]?.filterable;
  const portable = (v: unknown) => ['string', 'number', 'boolean'].includes(typeof v);
  if ((filterable === 'search' || filterable === 'fuzzy' || filterable === true) && typeof value === 'string') {
    return { field: id, operator: 'contains', value }; // what the table's substring filter did
  }
  if (filterable === 'contains' || filterable === 'containsAll') {
    const values = Array.isArray(value) ? value : [value];
    if (!values.length || !values.every(portable)) throw new Error(`migrateSavedViews: array filter '${id}' holds ${JSON.stringify(value)}; pass toCondition`);
    if (filterable === 'contains') return { field: id, operator: 'arrayContainsAny', value: values };
    return toContainsAllFilter(id, values)!;
  }
  if (Array.isArray(value) && (filterable === 'range' || isRangeField(collection, id))) {
    if (value.length !== 2) throw new Error(`migrateSavedViews: range filter '${id}' holds ${value.length} values, not [min, max]`);
    const [min, max] = value;
    const parts: FilterCondition[] = [
      ...(open(min) ? [] : [{ field: id, operator: 'gte' as const, value: min }]),
      ...(open(max) ? [] : [{ field: id, operator: 'lte' as const, value: max }]),
    ];
    if (parts.length === 0) throw new Error(`migrateSavedViews: range filter '${id}' has both ends open; drop it on purpose with toCondition`);
    return parts.length === 1 ? parts[0]! : { and: parts };
  }
  if (Array.isArray(value)) {
    if (value.some((v) => v === undefined || (typeof v === 'object' && v !== null))) {
      throw new Error(`migrateSavedViews: column filter '${id}' holds ${JSON.stringify(value)}, which has no portable meaning; pass toCondition`);
    }
    return { field: id, operator: 'in', value };
  }
  if (value === null) return { field: id, operator: 'isNull', value: null };
  if (['string', 'number', 'boolean'].includes(typeof value)) return { field: id, operator: 'eq', value };
  throw new Error(`migrateSavedViews: column filter '${id}' holds ${JSON.stringify(value)}, which has no portable meaning; pass toCondition`);
};

/**
 * The saved views of a `createViewStateStore` record, as stored views of this store: search and
 * column filters become the membership rule, sorting the ordering, view mode and group the
 * presentation (`groupBy: null`, "not grouped", stays explicit). Collapsed groups are working
 * state, not part of a view, and stay behind. An id taken by a system view gets a new one.
 * Never drops or widens a filter silently: one the converter cannot read throws.
 */
export function migrateSavedViews(
  viewState: Pick<ViewState, 'savedViews'>,
  collection: CollectionDefinition<any>,
  { toCondition = defaultColumnFilterToCondition, scope = 'personal' }: { toCondition?: ColumnFilterToCondition; scope?: 'personal' | 'shared' } = {},
): StoredView[] {
  const defaults = defaultViewShape(collection);
  const taken = new Set(systemViews(collection).map((v) => v.id));
  const freeId = (id: string) => {
    let out = id;
    for (let n = 2; taken.has(out); n++) out = `${id}-${n}`;
    taken.add(out);
    return out;
  };
  return viewState.savedViews.map((saved: SavedView) => {
    const conditions = saved.columnFilters.map((f) => toCondition(f, collection));
    const filter = conditions.length === 0 ? undefined : conditions.length === 1 ? conditions[0] : { and: conditions };
    const rule = { ...(filter ? { filter } : {}), ...(saved.globalFilter ? { search: saved.globalFilter } : {}) };
    const shape: ViewShape = {
      membership: Object.keys(rule).length ? { rule } : {},
      ...(saved.sorting.length
        ? { ordering: { kind: 'sort' as const, keys: saved.sorting.map((s) => ({ field: s.id, ...(s.desc ? { desc: true } : {}) })) } }
        : defaults.ordering ? { ordering: defaults.ordering } : {}),
      presentation: {
        ...defaults.presentation,
        ...(saved.viewMode !== undefined ? { mode: saved.viewMode } : {}),
        ...(saved.groupBy !== undefined ? { groupBy: saved.groupBy } : {}),
      },
    };
    return StoredViewSchema.parse({ id: freeId(saved.id), name: saved.name, scope, version: 1, overlay: viewOverlay(defaults, shape) });
  });
}
