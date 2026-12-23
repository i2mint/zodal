# Views, selection and collections: one model

Apps keep rebuilding the same things: "save this filter and sort as a view", "select these" or "select all matching", "do X to the selection", "a playlist" versus "a smart playlist", "a trash". zodal answers all of them with four serialisable types and a few pure functions. This page is the map; the code is `packages/core/src/views.ts` (types, schemas, resolvers, selection changes, ordering) and `packages/store/src/views.ts` (resolving a selection against a `DataProvider`). Tracking issue: i2mint/zodal#154; siblings #155 (view store and selection slice), #156 (`withTrash`), #157 (the `zodal-views` skill).

## Terminology

Use these words in code, UI and docs. The aliases are what people (and LLMs) also say; treat them as the same thing.

| Term | Aliases | Meaning |
|---|---|---|
| **view** | saved view, perspective, smart view | A named, saved membership + ordering + presentation over one collection. Built-in quick tabs ("All", "Audio") are **system views**. |
| **saved filter** | saved search, filter preset | A named membership rule only (no ordering, no presentation). |
| **selection** | | The items an action will apply to. **Explicit**: ids. **Implicit**: a query, evaluated when used. **Composite**: a query plus included and excluded ids ("all 340 matching, except these 3"). |
| **ordering** | sort, order | A separate layer: **manual** (an id list), **sort** keys, or **score** (relevance, coupled to a ranked query). |
| **bulk action** | batch action, mass action, selection action | An action applied to a selection. In code: an operation with `scope: 'selection'`. |
| **collection** | playlist, folder, list | A named membership (+ ordering). **Smart collection** (smart playlist, smart folder) when the membership has a rule. |
| **Move to Trash / Restore / Delete permanently / Empty Trash** | Move to Bin, recycle bin | Soft delete is the default meaning of "delete"; the Trash is a system view over `deletedAt isNotNull`. **Remove** is for membership (leave a playlist, untag), not deletion. |

## The types (`@zodal/core`)

```ts
type Query = { filter?: FilterExpression; search?: string };
type Selection =
  | { kind: 'ids'; ids: ItemId[] }
  | { kind: 'query'; query: Query; include?: ItemId[]; exclude?: ItemId[]; expectedCount?: number };
type Ordering =
  | { kind: 'manual'; ids: ItemId[] }
  | { kind: 'sort'; keys: { field: string; desc?: boolean }[] }
  | { kind: 'score'; by: string; threshold?: number };
type Membership = { rule?: Query; pinned?: ItemId[]; excluded?: ItemId[]; limit?: number };
// extent = (rule ∪ pinned) − excluded, then ordering, then limit
```

Each has a Zod schema (`QuerySchema`, `SelectionSchema`, `OrderingSchema`, `MembershipSchema`, and `FilterExpressionSchema` for the filter language itself), so a stored view validates its filter instead of holding opaque JSON. The types are inferred from the schemas.

## One model, many requests

| Request | Expressed as |
|---|---|
| Save this filter and sort | a view: `{ membership: { rule }, ordering: { kind: 'sort', keys } }` |
| A saved filter / filter preset | `{ membership: { rule } }` |
| A playlist | `{ membership: { pinned: ids }, ordering: { kind: 'manual', ids } }` |
| A smart playlist ("25 most played jazz") | `{ membership: { rule, limit: 25 }, ordering: { kind: 'sort', keys } }` |
| A smart playlist with hand-picked extras and exceptions | `{ membership: { rule, pinned, excluded } }` |
| The Trash | a system view, `{ membership: { rule: { filter: { field: 'deletedAt', operator: 'isNotNull', value: null } } } }` |
| Select these | `selectIds(ids)` |
| Select all matching | `selectMatching(query, count)`, then `toggleSelected` records exceptions |
| Shift-click | `selectRange(selection, { anchor, id, shown }, { matches })` |
| Save the selection as a playlist | `freezeSelection(selection, items)` gives the ids of the items given; for "all matching" with only a page loaded, take them from `resolveSelectionIds(provider, selection, { idOf })` |
| Do X to the selection | `resolveSelectionItems(provider, selection, { idOf })` for the items (acture's `resolve` seam: `{ items, matched, missing }`), or `resolveSelectionIds` for the ids (the provider runs the query; `countChanged` says if the matches moved since the user chose; `missing` lists chosen ids whose item is gone; `idOf` must name items as the selection does: `store.keyOf` when the store has its own `key`). An item whose delete waits out its Undo window stays selected, so that Undo gives it back as it was, and the provider still has it: leave out the items of the deletes in `pending` whose `status` is `scheduled` or `pending` (`itemId` is the provider's id; a `failed` one is still there), or call `flushMutations()` first |

## Functions

`@zodal/core`, all in memory with the core evaluator (`filterToFunction` + `matchesSearch`, which moved here from `@zodal/store`; store re-exports them):

- Resolving: `resolveSelection`, `resolveMembership`, `resolveView`, `freezeSelection`, `evaluateQuery`. Seams (options): `idOf` (an item's id, `item.id` by default; media apps key files by path; the same name as the hand-order functions), `evaluate` (how a query runs; a ranked search passes its own and the ranking survives), `compare` (the sort-key order).
- Changing a selection: `selectIds`, `selectMatching`, `EMPTY_SELECTION`, `isSelectionEmpty`, `isSelected`, `toggleSelected`, `setSelected`, `selectRange(selection, { anchor, id, shown })`, `forgetSelected`, `renameSelected`. A query selection needs `{ matches }` to know which items its query covers; `queryMatcher(query, items)` builds one.
- Filtering: `gt` / `gte` / `lt` / `lte` never match a `null` or missing field (nor a `null` filter value); ask for those items with `isNull`. `not` is plain negation, so `not gt 30` keeps them (unlike SQL, and unlike a server that pushes it down as `lte 30`).
- Ordering: `applyOrdering(items, ordering, { idOf, compare })` and `compareSortKeys`, the portable order of sort keys: null first, numbers, strings lower-cased by code point (no locale, so a Python or SQL evaluator can match it), booleans, dates. `toSortingState(ordering)` gives a provider's `GetListParams.sort`; providers sort with their own comparator (`compareValues`, locale-aware), so pass `{ compare: compareSortKeys }` to `applyQuery` where the portable order matters.
- Checking: `missingFieldClauses(view, fields)`, the clauses of a saved view that name a field the collection no longer has. On a schema change, show these to the user; never drop them silently (a dropped clause widens a view).
- Schemas: `FilterExpressionSchema` (built from `FILTER_OPERATORS`, the one list the `FilterOperator` type is derived from), `QuerySchema`, `SelectionSchema`, `OrderingSchema`, `MembershipSchema`, `PresentationSchema`, `ViewSchema`.

`@zodal/store`:

- `resolveSelectionIds(provider, selection, { idOf, pageSize })` against any `DataProvider`: the provider runs the query, server side when it can, so "all matching" never has to be held as ids in the browser. `countChanged` says whether the count moved since the user chose (`expectedCount`), and `matched` is the count of matches before the exceptions (what acture's `planSelection` takes from its `resolve` seam to make the same check).

- `withTrash(provider, { field, retentionDays, stamp, idOf, idField, concurrency })` (i2mint/zodal#156; many ids are read with one query where the provider filters on `idField` and on the mark, else with `getOne`, `concurrency` at once): delete becomes Move to Trash (a `deletedAt` mark in the provider's own storage). The live provider hides trashed items from `getList` and `getOne` (the DataProvider contract still holds); `moveToTrash`, `restore` and `purge` take ids or a `Selection`, so a bulk move and its Undo are one call each; `trashed` is the Trash as a provider (its delete purges); `trashView` is the system view; `emptyTrash` and `purgeExpired` delete for real. Capabilities report `softDelete: true`, so a UI knows Undo is available instead of a confirmation.

### Selection state in a list (`@zodal/ui`, i2mint/zodal#155)

`createCollectionStore` holds a core `Selection`, not a row-index map: `state.selection`, the shift-click `selectionAnchor`, and touch `selectMode`. Items are named by key (`collection.key.keyOf`, or the store's `key` option), so a selection survives a sort, a filter change, a new page and Back, and serialises into a URL.

- Actions: `toggleSelected(id)` (sets the anchor), `selectRange(id, shown?)` (shift-click from the anchor; a second shift-click re-draws from the same anchor), `selectAllShown(shown?)`, `unselectAllShown(shown?)`, `selectAllMatching(query?, expectedCount?)` (with no query: the store's `toQuery`, by default the filter the loaded items were fetched with, and the store's search or, without one, the search they were fetched with, so a view's rule counts; it throws when column filters are set and no `toQuery` says what they mean; `expectedCount`, checked when an action runs, defaults to the provider's count when the loaded items answer that query, while the count shown stays live), `setSelectMode(on)` (leaving clears), `setSelection(selection)`, `clearSelection`, and `setRowSelection(recordOrUpdater)`, which TanStack's `onRowSelectionChange` can call directly (a one-row change sets the anchor).
- Options: `key` (an item's key), `toQuery`, and `evaluate` (a custom or ranked query language). The zustand slice takes them in its options bag beside the mutation mode, and re-derives the selection after mutation overlays (a deleted item leaves the selection when its delete is done, and so does one whose create was undone or failed; a created item stays selected when the provider gives it another id). Tick a new item after `createItem`, not before: a key that was selected already is taken for another item's, and left as it is.
- `setItems(items, total, { query, rows, total })` records `itemsAnswer`: the query a provider ran, the keys of the rows it returned and its count (the zustand slice's `fetchData` records the search and filter it sent). While "all matching" selects that same query, a row it returned counts as matching while it is loaded, even when the browser would judge it otherwise (a fuzzy or ranked search, a field the list does not carry, a looser comparison). A row edited here since is judged again by the query's filter only where the browser could reproduce the provider's verdict on that row as returned; a row made here is judged by the browser's evaluator. The count is the provider's, less its rows removed or edited out here, plus new rows that match; an exception counts only while it is one (an unticked row edited out of the query is not subtracted, a ticked row edited into it is not added twice), except on pages not loaded, which count as the selection holds them. Persisting the state persists these rows too (`itemsAnswer.rows`). `replaceItems` changes the items locally and keeps the answer. A filter operator the evaluator does not know matches nothing locally. Keyless rows are never vouched for. `rows` must cover every loaded row returned for the query (an infinite list passes all its pages). The answer is plain state, so another store over the same state (the slice gives its own through `getCollectionStore()`) reads it too.
- Selectors: `getSelectedItems`, `getSelectedCount` ("all matching" counts the result set the person saw, plus and minus its exceptions), `getSelectionCheckState(shown?)` (`'none' | 'some' | 'all'`: `'some'` is the indeterminate header box), `getHiddenSelectedCount(shown?)` (the selected items not in `shown`: pass everything the filter lets through for "3 selected items are hidden by the filter"), `isAllMatching` (for the "All 340 matching selected, Clear" bar).
- `rowSelection` stays in the state as a derived projection for TanStack Table, keyed by item key: give the table `getRowId` with the same key and write changes back with `setRowSelection`.
- The pure functions behind both the store and `createSelectionSlice` are exported as `selectionFns` (namespaced, since the core functions share their names).

### Saved views (`@zodal/ui`, i2mint/zodal#155)

`createViewStore(collection, provider)` keeps a collection's views and the one shown. One lifecycle, the one every surveyed product converges on:

- **No autosave.** `edit(...)` records `changes` over the active view (an overlay); the view is then `modified`, and the person picks `save()`, `saveAs(name)` or `revert()`. An object sets the parts it names (`edit({ presentation: { density: 'compact' } })` keeps the mode and columns), a function returns the whole view (the way to clear a part); a value no view can hold throws at once, and a `Date` becomes its ISO string. `select(id)` discards unsaved changes, so ask first when `modified`. `refresh()` reads views changed elsewhere; unsaved changes stay changes over the active view's new version.
- **System views** come from the collection: "All" (`ALL_VIEW_ID`) and one per `filterPresets` entry (`preset:<name>`); never written, renamed or deleted. `savedViews: false` / `savedFilters: false` refuse `saveAs` of that kind; `saveAs(name, { kind: 'filter' })` keeps the membership only.
- **Versioned writes.** A write is refused with `StaleViewError` when the stored view moved on (atomic with a provider's `getVersioned` / `updateIfVersion`, read-then-write otherwise); the stored view is read back and the changes stay on top of the new version, so a second save keeps both. Only a version mismatch, a `WriteConflict` or a missing view (`NotFound`) count as stale: an offline read fails as it is and never drops a view. Writes to one view run one after another, and so do `saveAs` calls (a double click makes two views).
- **What `save()` writes.** The parts the person changed, as shown, also when a view below was changed elsewhere since it was read: `save()` first reads the stored views below again. A part they did not change goes on following them.
- **Overlays.** A stored view (`StoredViewSchema`) holds a core `ViewOverlay` over the view below it: the parts it sets, each whole (`membership.rule.filter`, `membership.rule.search`, `ordering`, `presentation.mode`...; a filter or an ordering is never patched inside, and the filter and the search are separate, so a search typed over a shared view keeps following its filter), and the parts it clears. This is the lossless layer form zodal-dials uses (`{ values, unset }`), so a `null` inside a filter stays a `null`. A record is read part by part (`splitViewOverlay`): a part this version cannot read (a newer part, or a newer value such as a filter operator added later) is set aside and written back unchanged with the record, so an older client never erases what a newer one wrote. `ViewStoreState.unreadable` lists each view's set-aside parts (inherited from its bases unless a layer above sets or clears them). A view with only an ordering or presentation part set aside opens without it (an ordering is reported to `onInvalid`). A view over a record that is missing or whose overlay cannot be read counts as one with every part set aside that it does not set or clear itself. When the record is gone, `unreadable[id].missingBase` names it and `makeWhole(id)` repairs the view: it is stored over the default view with what it holds itself. That may show more items than before, so show the person what is kept and ask first. A view whose membership is set aside is reported and never shown as if unfiltered (`showable: false`): `select` refuses it, a link to it (or a link whose changes hold an unreadable filter) opens All, `saveAs` builds over it only when what is shown replaces all it cannot read, `remove` will not re-base views that hold unreadable parts, and a refresh or conflict reload that makes the active view unreadable keeps what was shown: over the view itself when the changes replace all it cannot read (`revert` then goes back to that replacement), else as changes over All. A record that cannot be read at all goes to `onInvalid` once and keeps its id taken. The view below is the collection's default (`defaultViewShape`) or the shared or system view a tweak was made over (`base`); a change below shows through wherever the view does not override it. `provenance()` names the layer of each part; `remove(id)` reads the views again, re-bases those made over the removed one (also by someone else) and names them in `rebased`; it is refused with `StaleViewError` when the view changed since it was read here (its `rebased` names the views already moved), and one deleted elsewhere is no error. A `saveAs` over a view being removed saves what is shown, over the default view. A missing or looping base is reported to `onInvalid`, and a view over a base that cannot be read at all is not showable unless it sets every membership part itself. Core functions: `viewOverlay`, `applyViewOverlay`, `resolveViewLayers`, `viewParts`, `jsonEqual`.
- **The view mode** is kept as stored, also one this collection does not offer (another version may): draw `offeredView(collection, draft.presentation.mode)`, which is that mode or the one the collection opens on. `setActiveView` ignores a mode that is not offered: call `setActiveView(offeredView(collection, mode))`. The answer may be `'table'` (or a custom mode), for which `toViewConfig` throws: ask `isItemViewMode` first. `createViewStateStore` does this itself: it shows the offered mode, and keeps the stored one until the person picks another.
- **URL.** `toUrlState()` is `{ view, changes? }`; a personal view is inlined over its nearest shared or system ancestor, so a link works for someone else. `encodeViewUrlState` makes one value (`v.<percent-encoded id>`, or `j1.<base64url JSON>`; `null` past `maxLength`, measured encoded), to put in the fragment through `URLSearchParams`; `decodeViewUrlState` reads it back strictly; `fromUrlState` shows it (kept until `hydrate` settles). Push a history entry per change and Back undoes a filter change.
- **Moving from `createViewStateStore`'s saved views** (deprecated: they write through on every change): `migrateSavedViews(viewState, collection)`. Search and column filters become the rule, read as the table applied them from the field's `filterable` (text search: `contains`; an array field's `contains`: `arrayContainsAny`, `containsAll`: all of; a two-value list on a number or date field: a range; another list: `in`; a scalar: `eq`; anything else throws unless you pass `toCondition`, so no filter is dropped, narrowed or widened silently), sorting the ordering, view mode and group the presentation (`groupBy: null` stays "not grouped"); an id taken by a system view gets a new one. The view state store keeps the working state (view mode, collapsed groups).

### Declaring it: the `trash` affordance

`affordances: { trash: true }` (or `{ field, retentionDays }`) on `defineCollection` says delete means Move to Trash. `resolveTrashAffordance(collection.affordances)` from `@zodal/core` returns `{ field, retentionDays? }` (or `null`), which is exactly what `withTrash` takes, so the schema and the data wrapper share one declaration; renderers use it to label the action Move to Trash, show the Trash view, and keep Remove for membership.

### Confirm or undo: ask the provider

Whether a delete asks first or offers Undo is decided by what the backend can do, not by the app. Read `getCapabilities().softDelete`:

```ts
const hasTrash = provider.getCapabilities?.().softDelete === true;
// hasTrash  -> do it at once, then show an Undo toast whose action is `provider.restore(movedIds)`
// !hasTrash -> a hard delete: confirm first, with the count ("Delete 340 songs?")
```

- **With a trash**, Move to Trash needs no confirmation, even for a bulk selection: `moveToTrash(selection)` returns the ids it moved, and the Undo is `restore(thoseIds)`, one call. Undo toasts (for example acture's undo) take that flag as `hasTrash`.
- **Without one** (a plain provider, or a backend that cannot keep a mark), delete is final, so confirm first and say how many.
- **Delete permanently and Empty Trash** (`purge`, `emptyTrash`) always confirm, trash or not: nothing takes them back.
- `withTrash` over a provider reports `softDelete: true`; its `trashed` sub-provider reports `false`, because deleting there purges.
- A wrapper around `withTrash` passes `trashed` and `trashField` on (`trashOf(provider)` reads them), as `wrapProvider` and `createTieredProvider` do. The sign-in merge of `createAuthAwareProvider` then leaves what is in the account's Trash there. Of an account that reports `softDelete` without them, the merge only creates what is not in its list, and reports what the account refuses.
- `withTrash` around `createAuthAwareProvider`: an item trashed in the account comes back only when the device's copy has the mark's field (it was restored there) and was changed after the mark was set. The two options `field` and `trashField` must be the same name.

## The two defaults

1. **Delete means Move to Trash.** Any app that deletes user data gets a Trash view with Restore and Delete permanently. Hard delete only for things with no value to recover (a draft just made, a cache), or where the backend cannot keep it, and then with a confirmation.
2. **A bulk action asks for confirmation, with the count, unless one Undo takes the whole operation back in place.** "Recoverable by hand" does not count. Delete permanently and Empty Trash always confirm.

## Operation placement, icons and theme tokens

An operation may declare `placement: 'bar' | 'menu'` (`OperationDefinition`, passed through to `ViewOperationConfig`). `'bar'` draws it directly on the toolbar or row, `'menu'` sends it to an overflow menu; unset keeps each renderer's current behaviour. It is a hint: renderers decide how to draw it, and a destructive operation is never an icon alone on a bar.

`icon` stays a plain name. Drawing it is a renderer option (an icon resolver, `name => node | undefined`, default: no icon), implemented in the renderer packages. The renderer theme-token contract (shadcn/ui variable names: `--background`, `--foreground`, `--muted`, `--border`, `--primary`, `--radius`, `--font-sans`) is documented in each renderer's README.
