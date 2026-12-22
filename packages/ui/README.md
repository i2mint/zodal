# @zodal/ui

Generators, state management, and renderer registry for zodal.

## Install

```bash
npm install @zodal/ui @zodal/core zod@^4
```

## Quick Start

```typescript
import { defineCollection } from '@zodal/core';
import { toColumnDefs, toFormConfig, toFilterConfig, createCollectionStore, toPrompt } from '@zodal/ui';

const collection = defineCollection(schema, config);

// TanStack Table-compatible column definitions
const columns = toColumnDefs(collection);

// Form field configs for create/edit
const createFields = toFormConfig(collection, 'create');
const editFields = toFormConfig(collection, 'edit');

// Filter panel configs (with rows in memory, range filters also get the data's percentiles)
const filters = toFilterConfig(collection);
const sliderFilters = toFilterConfig(collection, { data: rows });

// Pure-function state management
const store = createCollectionStore(collection);
let state = store.initialState;
state = store.actions.setItems(state, items, total, { query }); // what the provider answered (see itemsAnswer)

// AI-consumable description
const prompt = toPrompt(collection);
```

## Labelled rows: `@zodal/ui/logic`

Label families and the row swipe gesture, with no dependency at all (no Zod, no `@zodal/core`), so a page without a bundler can inline them. Also exported from `@zodal/ui`.

```typescript
import { TRIAGE_LABEL_SCHEME as scheme, applyLabel, hasLabel, inLabelView, swipeActions } from '@zodal/ui/logic';

// A label is a path; its family is the first segment.
const change = applyLabel(scheme, ['saved/pinned', 'copied'], 'archive/done');
change.after;                       // ['copied', 'archive/done']  (archive and saved share a slot)
hasLabel(change.after, 'archive');  // true, by prefix
inLabelView(scheme, change.after, 'main');  // false: the archive family hides its items, and keeps them
change.before;                      // what to restore on undo

// The buttons a partial swipe reveals on one side; the last one is what a full swipe runs.
swipeActions(scheme, [], 'trailing').map(a => a.name);  // ['More', 'Done', 'Archive']
```

`createLabelController({ labels, save, offerUndo, onChange })` is the headless half of a labelled list: `apply`, `remove` and `toggle` take one id or several (one change, one message, one undo), each change can be taken back by itself (`changed.undo()`), saves of one item never overlap, and a failed save returns the item to what the store holds. `labelViewFilter(scheme, viewId)` gives a view as a `FilterExpression`-shaped filter for a store. These are exported from `@zodal/ui/logic` only.

The gesture is a pure state machine (`swipeStart`, `swipeMove`, `swipeEnd`, `DEFAULT_SWIPE_SETTINGS`): a renderer feeds it pointer positions and draws the offset it returns. `@zodal/ui-vanilla` has the DOM renderer. Swipe is a shortcut: a renderer must also give every row a visible menu. Decision and research: [ADR 0003](https://github.com/i2mint/zodal/blob/main/docs/adr/0003-labelled-rows-and-swipe-actions.md).

## A month of dated items: `monthGrid` in `@zodal/ui/logic`

Lays out items with a start and an optional end in the week rows of a month, as plain data for any renderer. No date library: a day is a `YYYY-MM-DD` string, ends are inclusive.

```typescript
import { dayOf, monthGrid, monthLabel, weekdayLabels } from '@zodal/ui/logic';

const grid = monthGrid(events, {
  month: '2026-12',
  datesOf: (e) => ({ start: e.from, end: e.to, approximate: e.tentative }),
  maxDays: 60, // leave out what lasts longer
});
monthLabel(grid.month, 'en-US');  // 'December 2026'
weekdayLabels('en-US');           // ['Mon', 'Tue', ...]
grid.weeks[0].bars;               // { item, start, end, approximate, lane, column, span, continuesBefore, continuesAfter }
grid.weeks[0].days[2].hidden;     // { item, start, end, approximate } of each item behind that day's "+n" (more than maxLanes, 3 by default)
grid.leftOut;                     // of all items, those `undated` or `invalid`; of these weeks', those too `long`: say so beside the grid
```

For a timestamp or a `Date`, `dayOf(value, timeZone)` gives its day, and `undefined` for what is no date (such an item is then `undated`; pass a text as it is to have it reported as `invalid`). Draw an `approximate` bar so that it differs by more than its colour.

A collection that declares its date fields gives them to the calendar, with the fields each item shows:

```typescript
import { toViewConfig } from '@zodal/ui';
import { datesFrom, monthGrid } from '@zodal/ui/logic';

const events = defineCollection(EventSchema, { affordances: { views: ['list', 'calendar'], calendar: { start: 'from', end: 'to' } } });
const view = toViewConfig(events, 'calendar'); // { kind: 'calendar', dates: { start: 'from', end: 'to', approximate: null }, fields, operations, movable, ... }
monthGrid(items, { month: '2026-12', datesOf: datesFrom(view.dates) }); // a `Date` made from a day alone: datesFrom(view.dates, { timeZone: 'UTC' })
```

The same items as a list to read from today on, and as a file for a calendar app:

```typescript
import { agenda, toICalendar } from '@zodal/ui/logic';

const list = agenda(events, { datesOf: (e) => ({ start: e.from, end: e.to }), maxDays: 60 });
list.now;       // on today, the first to end first; those longer than maxDays are in list.longNow
list.months;    // [{ month: '2027-01', items }, ...]: still to come, by the month each begins in
list.earlier;   // over, the latest first
list.leftOut;   // `undated` and `invalid` items

const { text, leftOut } = toICalendar(events, {
  eventOf: (e) => ({ uid: `${e.id}@example.org`, summary: e.title, start: e.from, end: e.to, url: e.link }),
});
```

`text` is the content of the `.ics` file (all-day events). Keep each `uid` the same from one export to the next, so that a calendar app can update the events rather than add them again.

## What's Inside

- **Generators** -- `toColumnDefs()`, `toFormConfig()`, `toFilterConfig()` (headless, framework-agnostic)
- **Collection views** -- `toViewConfig(collection, 'list' | 'grid' | 'kanban' | 'calendar')`: the collection as a list, a grid (gallery), a calendar (which needs a date field: `affordances.calendar`) or a kanban board (which needs a group field: its columns; `groupItems(..., { includeEmpty: true })` draws empty columns and `moveToGroup()` turns a drop into an update): the fields each item shows by role (label, image, badges, secondary text), the group field with its collapse policy (`groupBy.collapsible`, `defaultState`) and the policy for a multi-valued group field, and the item / selection / collection operations; `groupItems()` buckets items into the ordered groups to draw. The view showing is `CollectionState.activeView`, one field, so selection, sort and filters survive a list/grid switch
- **Which views fit** -- `rankViews(collection)`: the views the schema can offer, ranked by fit, each with `reasons`, `gaps` (`{ code, reason, blocking }`: a kanban with no enum or boolean group field is blocked, and so is a calendar with no date field, a grid with no picture field is text only) and the `toViewConfig` options it needs; testers are injectable per view
- **Options forms** -- `toOptionsFormConfig(schema, { secretPaths })`: a form for a settings-like object that is not a collection record (provider options, connection settings): no record name heuristics, secrets as password fields, nested objects as fieldsets, functions and `z.custom` values marked "supplied in code"
- **Field input history and sticky fields** -- `FormFieldConfig.sticky` (keeps its value into the next item: inferred false for free text, true otherwise) and `FormFieldConfig.history` (`{ max, scope }`, from the opt-in `history` affordance); `recordUse(fields, values, { history })` when the form is used, `startNewItem(fields, () => form.getValues(), { history })` when it starts over (records cleared text first, then reads the values again; returns the next `values` with the form's fields only, the `reset` patch, and `previous` for an Undo); `RendererContext.history` is where a renderer finds the store (`createFieldHistory` from `@zodal/store`; the types live in `@zodal/core`). For renderer packages: `pickHistoryEntry`, `historyLine`, `relativeTime`, `HISTORY_FILTER_THRESHOLD`, `HISTORY_UNDO_MS`. See `docs/research/field-input-history.md`
- **State** -- `createCollectionStore()` (pure functions) + 5 composable slices
- **Zustand adapter** -- `createZustandStoreSlice()` for Zustand `create()` integration
- **Persisted view state** -- `createViewStateStore()`: the view mode, collapsed groups, sort, search and filters a person chose, written through a `DataProvider` and read back on the next visit (a choice made before the stored record arrives wins). For named views use `createViewStore(collection, provider)` (a draft, then save, save as or discard; see [docs/views-selection.md](https://github.com/i2mint/zodal/blob/main/docs/views-selection.md)). The saved views of this store are deprecated: they write every change through. **Saved views** (`affordances.savedViews`): `saveView(name)`, `applySavedView(id)`, `leaveSavedView()`, `renameSavedView()`, `deleteSavedView()`; each saved view keeps its own view mode, filter, sort, group (`groupBy`) and collapsed groups, and while one is active every change is written into it; with none active the working state is shared by every view mode. A choice made before the stored record arrives leaves the stored active saved view rather than overwrite it
- **Renderer registry** -- ranked testers with priority bands and `explain()` debugging
- **AI tools** -- `toPrompt()` for LLM consumption, `toCode()` for TypeScript codegen

## A collection as a list or a grid

```typescript
import { toViewConfig, groupItems } from '@zodal/ui';

const view = toViewConfig(instruments, 'grid');   // view.kind === 'grid'; or 'list'; a table is toColumnDefs()
view.fields.label?.name;                          // 'name' (the collection's labelField)
view.fields.image?.name;                          // 'thumbnail' (displayFormat 'image', or the name)
view.group;                                       // { field: 'class', collapsible: true, defaultState: 'expanded', ... }
const { collapsedGroups, expandedGroups } = viewState.get();
for (const group of groupItems(items, view.group, { collapsedGroups, expandedGroups })) {
  // group.kind 'all' (ungrouped view): no header. Else draw group.label, then group.items
  // unless group.collapsed; a header click is viewState.toggleGroup(group.id).
}
```

`ViewConfig` is a union discriminated on `kind`; `isItemViewMode(state.activeView)` narrows the active view before calling `toViewConfig`. Group ids are `groupId(field, value)` (`'class:strings'`), so collapse state does not leak when the group field changes. Inferred roles can be replaced (`toViewConfig(c, 'list', { fields: { image: null, badges: ['status'] }, groupBy: 'owner' })`). Grouping by an array field needs a policy: `multiValue: 'duplicate'` (default: the item shows in each of its groups), `'primary'` (its first value only) or `'forbid'` (throws). Renderers: `@zodal/ui-vanilla`, `@zodal/ui-shadcn`.

## Remembering a person's view

```typescript
import { createViewStateStore } from '@zodal/ui';
import { createLocalStorageProvider } from '@zodal/store-localstorage';

const view = createViewStateStore(products, createLocalStorageProvider({ storageKey: 'app.views', idField: 'id' }), { key: 'products' });
await view.hydrate({ groups: categoryIds }); // the stored choices, or the collection's defaults; rejects when the store cannot be read (call it again)
view.set({ viewMode: 'grid' });              // written through
view.toggleGroup('archived');
const off = view.subscribe((state) => render(state));
```

This is the working view state (one record per collection and key, last write wins), not named saved views. A record of an older shape is mapped by `migrate`; a stored view the collection no longer offers opens on its `defaultView`.
