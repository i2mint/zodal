---
name: zodal-views
description: Views, selection, bulk actions, playlists and trash in a zodal app — which piece answers which request. Use when asked to "save this filter as a view", "quick tabs", "saved search", "select all", "select all matching", "shift-click to select", "do X to the selected items", "bulk / batch action", "add to playlist", "a smart playlist", "a smart folder", "move to trash", "undo delete", "a recycle bin", "share a view by link", "Back should undo the filter", or when building a list screen with selection or saved views on zodal.
---

# zodal-views

Views, selection, bulk actions, collections (playlists) and trash are **one model** in zodal: four serialisable types in `@zodal/core`, a few pure functions over them, a store in `@zodal/ui`, a resolver and a trash wrapper in `@zodal/store`, and renderers in `@zodal/ui-shadcn`. Bulk actions themselves run through `acture/selection`, and their Undo through `undo-toast`. This skill says which piece answers which request; the full design is [docs/views-selection.md](https://github.com/i2mint/zodal/blob/main/docs/views-selection.md).

Versions: the views, selection and trash pieces of `@zodal/core`, `@zodal/store` and `@zodal/ui` come with their next minor release, 0.3.0 (`matched` included); the renderers named here need `@zodal/ui-shadcn` 0.3.5 or later; acture reads `matched` from 1.4.2. Check what is installed (`npm ls`) before importing them; until a release has them, use the repository's build.

Do not write your own saved-view record, selection map, select-all logic or soft delete. Every app that did got the same things wrong: a selection keyed by row index, which breaks on sort; "select all" that only selects the page; a delete with no Undo; a saved view that drops a filter silently.

## Request → piece

| The request | The piece | Where |
|---|---|---|
| Save this filter and sort as a view; quick tabs; a saved search | `createViewStore(collection, provider)`: `edit`, `save`, `saveAs`, `revert`, `select`; system views from the collection's `filterPresets` (`systemViews`, `ALL_VIEW_ID`) | `@zodal/ui` |
| A saved filter only (no sort, no layout) | `saveAs(name, { kind: 'filter' })` | `@zodal/ui` |
| A personal tweak of a shared view | `saveAs(name)` while a shared view is active: stored as an overlay over it (`viewOverlay`, `applyViewOverlay`, `resolveViewLayers`); `provenance()` says which layer set each part | `@zodal/core`, `@zodal/ui` |
| Share a view by link; Back undoes a filter change | `toUrlState()` / `fromUrlState()`, `encodeViewUrlState` / `decodeViewUrlState`; push a history entry per change. `encodeViewUrlState` gives `null` past its length limit: offer Save instead of a link | `@zodal/ui` |
| Delete a view others may rest on | `remove(id)`: the views over it keep how they look and are named in `rebased`; `StaleViewError` when someone changed it since it was read (ask again to delete the new version) | `@zodal/ui` |
| Two people saved the same view | `StaleViewError`: the write is refused, the stored view read back, the person's changes kept on top | `@zodal/ui` |
| Move off `createViewStateStore`'s saved views | `migrateSavedViews(viewState, collection)` returns the stored views: once, before the first `hydrate()` (after it, `refresh()`), `create` each through the provider, then clear the old `savedViews` so the next start does not create them again | `@zodal/ui` |
| Select these; shift-click; select all on this page | `createCollectionStore`: `toggleSelected`, `selectRange`, `selectAllShown`; the zustand slice `createZustandStoreSlice` | `@zodal/ui` |
| Select all matching ("all 340, except these 3") | `selectAllMatching(query?)`: a `Selection` of kind `'query'` with `include` / `exclude`; the count is the provider's, live. With no query: the filter given to `fetchData` (a view's rule), and the store's search, else the one given to `fetchData` | `@zodal/ui`, core `selectMatching` |
| The header checkbox, the "All 340 selected" bar | selectors `getSelectionCheckState` (`'some'` = indeterminate), `getSelectedCount`, `getHiddenSelectedCount`, `isAllMatching`; renderers `SelectAllCheckbox`, `RowCheckbox`, `SelectionBanner`, `SelectionBar` | `@zodal/ui`, `@zodal/ui-shadcn` |
| Do X to the selection (a bulk action) | run it as a selection command (`liftToSelection`, `planSelection`, `createSelectionCommands`), whose `resolve` seam lets the provider run the query: `resolveSelectionItems(provider, selection, { idOf: store.keyOf })` gives `{ items, matched, missing }` (the selection's keys: with the default `item.id`, exceptions match nothing when the keys differ; see below). An item whose delete is still in its Undo window is selected and on the provider: skip it, or `flushMutations()` first | `@zodal/store`, `acture/selection` |
| Ask first or offer Undo? | `undo-toast`'s `advise` decides, through an adapter for `planSelection`'s `policy` (below); the provider's `getCapabilities().softDelete` says whether delete can be undone | `undo-toast`, `acture/selection` |
| A playlist (hand-picked, hand-ordered) | a view with `membership: { pinned: ids }` and `ordering: { kind: 'manual', ids }`; save a selection as one: for "all matching", take the ids from `resolveSelectionIds(provider, selection, { idOf: store.keyOf })` (the provider runs the query); `freezeSelection(selection, items)` only sees the items given, so use it only when every item is in memory | `@zodal/core` |
| A smart playlist ("the 25 most played jazz tracks") | `membership: { rule, limit: 25 }` and `ordering: { kind: 'sort', keys }`; extras and exceptions in `pinned` / `excluded`; `resolveMembership`, `resolveView` | `@zodal/core` |
| Delete (Move to Trash), Restore, Delete permanently, Empty Trash | `withTrash(provider)`: `moveToTrash`, `restore`, `purge`, `emptyTrash`, `trashed`; declare it with `affordances: { trash: true }` (`resolveTrashAffordance`); draw it with `TrashView` | `@zodal/store`, `@zodal/core`, `@zodal/ui-shadcn` |
| Switch between views (chips, menu, sidebar) | `ViewSwitcher` (`pickPresentation`: chips up to `CHIPS_MAX` = 5, a menu up to `MENU_MAX` = 15, a list beyond 15 or whenever views nest) | `@zodal/ui-shadcn` |
| A stored view asks for a mode the collection does not offer | draw `offeredView(collection, draft.presentation.mode)`; the stored mode stays as it is | `@zodal/ui` |
| A saved view rests on one that is gone | `unreadable[id].missingBase` names it: show what the view holds itself, ask, then `makeWhole(id)` | `@zodal/ui` |
| A view names a field the schema no longer has | `missingFieldClauses(view, fields)`: show them, never drop them (a dropped clause widens a view) | `@zodal/core` |
| Combine two views or mappings | not yet: zodal-dials `combine` (i2mint/zodal-dials#52). Until it ships, `applyViewOverlay(A, viewOverlay(defaultViewShape(collection), B))` layers B over A part by part: B's filter replaces A's, it does not narrow it. To intersect two filters, build one membership with `rule.filter: { and: [filterA, filterB] }` | `@zodal/core`, `@zodal/ui` |

## Wiring a bulk action

acture's `planSelection` takes two seams that connect it to zodal and to undo-toast:

- `resolve`: `(s) => resolveSelectionItems(provider, s, { idOf })` gives the items, `matched` (the count before the exceptions, which acture checks against `expectedCount`) and `missing` (chosen ids whose item is gone: the action's to report, not a reason to fail). A query's items come from its own walk, with no request per item; explicit ids are fetched with `getOne` (a concurrency cap), or with an `in` query per 100 ids when you pass `idField` (the field `idOf` reads: required when the store's keys are not the provider's ids). It takes acture's read-only `Selection` without a cast. Use the same `idOf` for acture's `key` seam (the store's key). acture does not read `missing`: wrap `resolve` to tell the person.
- `policy`: decide with undo-toast's `advise`, passing the count and `unseen` (the hidden targets), and ask when there is no Undo; the confirmation's button is acture's `verb`, which already holds the count. (The adapter in acture's doc repeats the count and can skip the question: i2mint/acture#145.) acture's [hand-written selection commands](https://github.com/i2mint/acture/blob/main/docs/hand-written-selection-commands.md) shows the rest (the Undo offer, one history entry per bulk action).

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
- **A filter in a view is data, not opaque JSON.** It validates against `FilterExpressionSchema` (`ViewSchema`, `SelectionSchema`, `MembershipSchema`, `OrderingSchema`): validate a view with them before storing it. The view store never shows a stored view whose filter it cannot read, or whose base is missing, as if unfiltered: `onInvalid` reports it, `ViewStoreState.unreadable` lists it with `showable: false`, `select` refuses it, a link to it opens All, and a refresh that makes the active view unreadable keeps what was shown, as changes over the view when they replace all it cannot read, else over All.
- **A destructive operation is never a bare icon beside the primary action**: it goes in a menu, last, after a separator, in the danger colour.

## More

- The design, every function and its options: [docs/views-selection.md](https://github.com/i2mint/zodal/blob/main/docs/views-selection.md).
- Moving to the 0.3 selection state: [docs/migration/v0.3-selection.md](https://github.com/i2mint/zodal/blob/main/docs/migration/v0.3-selection.md).
- Why it is shaped this way (the research and the issues behind it): [references/research-lookup.md](references/research-lookup.md).
