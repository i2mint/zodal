---
name: zodal-views
description: Views, selection, bulk actions, playlists and trash in a zodal app — which piece answers which request. Use when asked to "save this filter as a view", "quick tabs", "saved search", "select all", "select all matching", "shift-click to select", "do X to the selected items", "bulk / batch action", "add to playlist", "a smart playlist", "a smart folder", "move to trash", "undo delete", "a recycle bin", "share a view by link", "Back should undo the filter", or when building a list screen with selection or saved views on zodal.
---

# zodal-views

Views, selection, bulk actions, collections (playlists) and trash are **one model** in zodal: four serialisable types in `@zodal/core`, a few pure functions over them, a store in `@zodal/ui`, a resolver and a trash wrapper in `@zodal/store`, and renderers in `@zodal/ui-shadcn`. Bulk actions themselves run through `acture/selection`, and their Undo through `undo-toast`. This skill says which piece answers which request; the full design is [docs/views-selection.md](https://github.com/i2mint/zodal/blob/main/docs/views-selection.md).

Versions: the views, selection and trash pieces of `@zodal/core`, `@zodal/store` and `@zodal/ui` ship in 0.3.0; the renderers named here need `@zodal/ui-shadcn` 0.3.5 or later. Check what is installed (`npm ls @zodal/ui-shadcn`) before importing them; until a release has them, use the repository's build.

Do not write your own saved-view record, selection map, select-all logic or soft delete. Every app that did got the same things wrong: a selection keyed by row index, which breaks on sort; "select all" that only selects the page; a delete with no Undo; a saved view that drops a filter silently.

## Request → piece

| The request | The piece | Where |
|---|---|---|
| Save this filter and sort as a view; quick tabs; a saved search | `createViewStore(collection, provider)`: `edit`, `save`, `saveAs`, `revert`, `select`; system views from the collection's `filterPresets` (`systemViews`, `ALL_VIEW_ID`) | `@zodal/ui` |
| A saved filter only (no sort, no layout) | `saveAs(name, { kind: 'filter' })` | `@zodal/ui` |
| A personal tweak of a shared view | `saveAs(name)` while a shared view is active: stored as an overlay over it (`viewOverlay`, `applyViewOverlay`, `resolveViewLayers`); `provenance()` says which layer set each part | `@zodal/core`, `@zodal/ui` |
| Share a view by link; Back undoes a filter change | `toUrlState()` / `fromUrlState()`, `encodeViewUrlState` / `decodeViewUrlState`; push a history entry per change. `encodeViewUrlState` gives `null` past its length limit: offer Save instead of a link | `@zodal/ui` |
| Two people saved the same view | `StaleViewError`: the write is refused, the stored view read back, the person's changes kept on top | `@zodal/ui` |
| Move off `createViewStateStore`'s saved views | `migrateSavedViews(viewState, collection)` returns the stored views: `create` each through the provider, then `hydrate()` | `@zodal/ui` |
| Select these; shift-click; select all on this page | `createCollectionStore`: `toggleSelected`, `selectRange`, `selectAllShown`; the zustand slice `createZustandStoreSlice` | `@zodal/ui` |
| Select all matching ("all 340, except these 3") | `selectAllMatching(query?)`: a `Selection` of kind `'query'` with `include` / `exclude`; the count is the provider's, live | `@zodal/ui`, core `selectMatching` |
| The header checkbox, the "All 340 selected" bar | selectors `getSelectionCheckState` (`'some'` = indeterminate), `getSelectedCount`, `getHiddenSelectedCount`, `isAllMatching`; renderers `SelectAllCheckbox`, `RowCheckbox`, `SelectionBanner`, `ActionBar`, `SelectionBar` | `@zodal/ui`, `@zodal/ui-shadcn` |
| Do X to the selection (a bulk action) | run it as a selection command (`liftToSelection`, `planSelection`, `createSelectionCommands`), whose `resolve` seam lets the provider run the query: `resolveSelectionIds(provider, selection, { idOf })`, then the items, then `{ items, matched }` (see below) | `@zodal/store`, `acture/selection` |
| Ask first or offer Undo? | `undo-toast`'s `advise` decides, through an adapter for `planSelection`'s `policy` (below); the provider's `getCapabilities().softDelete` says whether delete can be undone | `undo-toast`, `acture/selection` |
| A playlist (hand-picked, hand-ordered) | a view with `membership: { pinned: ids }` and `ordering: { kind: 'manual', ids }`; save a selection as one with `freezeSelection` | `@zodal/core` |
| A smart playlist ("the 25 most played jazz tracks") | `membership: { rule, limit: 25 }` and `ordering: { kind: 'sort', keys }`; extras and exceptions in `pinned` / `excluded`; `resolveMembership`, `resolveView` | `@zodal/core` |
| Delete (Move to Trash), Restore, Delete permanently, Empty Trash | `withTrash(provider)`: `moveToTrash`, `restore`, `purge`, `emptyTrash`, `trashed`; declare it with `affordances: { trash: true }` (`resolveTrashAffordance`); draw it with `TrashView` | `@zodal/store`, `@zodal/core`, `@zodal/ui-shadcn` |
| Switch between views (chips, menu, sidebar) | `ViewSwitcher` (`pickPresentation`: chips up to `CHIPS_MAX` = 5, a menu up to `MENU_MAX` = 15, a list beyond 15 or whenever views nest) | `@zodal/ui-shadcn` |
| A view names a field the schema no longer has | `missingFieldClauses(view, fields)`: show them, never drop them (a dropped clause widens a view) | `@zodal/core` |
| Combine two views or mappings | not yet: zodal-dials `combine` (i2mint/zodal-dials#52). Until it ships, layer view B over view A with `applyViewOverlay(A, viewOverlay(defaultViewShape(collection), B))` (it takes an overlay, not a view) | `@zodal/core`, `@zodal/ui` |

## Wiring a bulk action

The two seams of acture's `planSelection` that connect it to zodal and to undo-toast:

```ts
import { resolveSelectionIds } from '@zodal/store';
import { advise } from 'undo-toast';

const seams = {
  // The provider runs the query; `matched` (before the exceptions) lets acture check expectedCount.
  resolve: async (selection) => {
    // idOf names items as the selection does (the store's key; default: the item's `id`).
    const { ids, matched } = await resolveSelectionIds(provider, selection, { idOf: (item) => store.keyOf(item, -1) });
    return { items: await Promise.all(ids.map((id) => provider.getOne(String(id)))), matched };
  },
  // undo-toast's advice says whether to ask; acture wants a confirmation or null.
  policy: ({ reversal, count, verb, context }) => {
    const a = advise(context ?? {}, { reversal, count, verb });
    return a.surface === 'confirm' ? { question: `${verb}?`, confirmLabel: a.confirmLabel ?? verb, typeToConfirm: a.typeToConfirm, thenOffer: false } : null;
  },
};
```

acture's [hand-written selection commands](https://github.com/i2mint/acture/blob/main/docs/hand-written-selection-commands.md) shows the rest (the Undo offer through `offerUndo`, one history entry per bulk action).

## Words

The same thing goes by several names. Recognise the request whatever the words; write the first word in code and UI.

- **view**: saved view, perspective, smart view. Built-in quick tabs are **system views**.
- **saved filter**: saved search, filter preset (a rule only).
- **selection**: explicit (ids), implicit (a query), composite (a query plus included and excluded ids).
- **bulk action**: batch action, mass action, selection action.
- **collection**: playlist, folder, list; a **smart** collection (smart playlist, smart folder) has a rule.
- **Move to Trash / Restore / Delete permanently / Empty Trash**: Move to Bin, recycle bin. **Remove** is for membership (leave a playlist, untag), never for deletion.

## The two defaults

1. **Delete means Move to Trash.** Any app that deletes user data offers a Trash view with Restore and Delete permanently (`withTrash`). Hard delete only for what has no value to recover (an unsaved draft, a cache), and then with a confirmation.
2. **A bulk action asks, with the count, unless one Undo takes the whole of it back in place.** "Recoverable by hand" does not count. It always asks when the query now matches a different number than the person saw (`countChanged`), or when targets are not shown. Delete permanently and Empty Trash always confirm.

## Rules that are easy to break

- **Key items, never index them.** A selection names items by key (`collection.key.keyOf`, or the store's `key` option), and `rowSelection` is keyed the same way: give TanStack Table `getRowId`. A row index breaks on the first sort.
- **Pass what the provider answered.** `setItems(state, items, total, { query, rows, total })` (the zustand slice's `fetchData` does it) lets "all matching" count with the provider's total and trust its rows (a fuzzy search the browser cannot redo).
- **No autosave on views.** Editing a view changes it on screen and marks it modified; the person chooses Save, Save as or Revert. `select()` discards unsaved changes, so ask first when `modified`.
- **A filter in a view is data, not opaque JSON.** It validates against `FilterExpressionSchema` (`ViewSchema`, `SelectionSchema`, `MembershipSchema`, `OrderingSchema`), so a stored view with a bad filter is reported, not silently run.
- **A destructive operation is never a bare icon beside the primary action**: it goes in a menu, last, after a separator, in the danger colour.

## More

- The design, every function and its options: [docs/views-selection.md](https://github.com/i2mint/zodal/blob/main/docs/views-selection.md).
- Moving to the 0.3 selection state: [docs/migration/v0.3-selection.md](https://github.com/i2mint/zodal/blob/main/docs/migration/v0.3-selection.md).
- Why it is shaped this way (the research and the issues behind it): [references/research-lookup.md](references/research-lookup.md).
