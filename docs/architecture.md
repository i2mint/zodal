# zodal Architecture

## Package Structure

```
zodal/
  packages/
    core/       @zodal/core     — types, inference, defineCollection, explain, codecs
    store/      @zodal/store    — DataProvider, capabilities, filters, adapters
    ui/         @zodal/ui       — generators, state, renderer registry, AI tools
    ui-shadcn/  @zodal/ui-shadcn — concrete shadcn/ui renderers (future)
  apps/
    demo/       Vite + React 19 demo (future)
  tests/
    stories/    BDD story specs
    integration/ Cross-package integration tests
    heavy/      Long-running tests (not in CI)
    executors/  BDD executor backends
```

## Dependency Graph

```
@zodal/ui-shadcn  -->  @zodal/ui  -->  @zodal/core  <--  @zodal/store
```

**Rule**: `@zodal/ui` and `@zodal/store` never depend on each other.

## @zodal/core

**Purpose**: Schema types, inference engine, and the `defineCollection()` entry point.

**Key exports**:
- `defineCollection(schema, config?)` → `CollectionDefinition` with resolved affordances
- `inferFieldAffordances(key, schema)` → inferred `FieldAffordance` from Zod type
- `explain()` on `CollectionDefinition` → layer-by-layer inference trace
- `affordanceRegistry` — external metadata that survives Zod schema transforms
- `Codec<TEncoded, TDecoded>` + pre-built codecs (`dateIsoCodec`, `jsonCodec()`, etc.)
- Type vocabulary: `FieldAffordance`, `CollectionConfig`, `FilterExpression`, `SortingState`, etc.

**6-layer inference** (lowest to highest precedence):
1. Type defaults — `z.string()` → sortable, searchable
2. Validation refinements — `.email()` → email widget
3. Name heuristics — `password`, `accessToken`, `clientSecret` → hidden (`isSecretName`, or `.meta({ sensitivity: 'secret' })`; `'public'` shows it), `createdAt` → not editable
4. `.meta()` annotations — explicit Zod metadata
5. `affordanceRegistry` — external registry, survives `.optional()` wrapping
6. `CollectionConfig.fields` — explicit config overrides, always wins

## @zodal/store

**Purpose**: DataProvider interface, capability discovery, and concrete adapters.

**Key exports**:
- `DataProvider<T>` — 7 required + 1 optional CRUD method + `getCapabilities()` + `subscribe?()`
- `createInMemoryProvider(data, options)` — client-side adapter for prototyping/testing
- `filterToFunction(filter)` — compile `FilterExpression` to a JS predicate
- `wrapProvider(provider, codec)` — apply encode/decode transforms to any DataProvider
- `ProviderCapabilities` — runtime capability discovery (zodal's novel contribution)

**FilterExpression** (replaces untyped `ColumnFilter[]`):
```typescript
type FilterExpression =
  | { field: string; operator: FilterOperator; value: unknown }
  | { and: FilterExpression[] }
  | { or: FilterExpression[] }
  | { not: FilterExpression };
```

## @zodal/ui

**Purpose**: Generators, state management, renderer registry, and AI tools.

**Key exports**:
- `toColumnDefs(collection)` — TanStack Table-compatible column definitions
- `toFormConfig(collection, mode)` — form field configs for create/edit
- `toOptionsFormConfig(schema, { secretPaths })` — form for a non-record settings object (provider options)
- `toFilterConfig(collection)` — filter panel configs
- `toViewConfig(collection, 'list' | 'grid' | 'kanban' | 'calendar', options?)` — a collection view: fields by role (label, image, badges, secondary), the group field with its collapse and multi-value policy, operations by scope; `ViewConfig` is discriminated on `kind`; a calendar's `dates` name its date fields (`affordances.calendar`, or `options.dates`), which `datesFrom` of `@zodal/ui/logic` reads; `groupItems(items, config.group, { collapsedGroups, expandedGroups })` buckets items for it. Which view shows is `CollectionState.activeView` (one field, selection/filters shared across views; `availableViews`, `initialView`, `setActiveView`)
- `rankViews(collection, { testers? })` — which views the schema can offer, ranked by fit (a heuristic; a table always fits as the fallback): each row has `applicable`, `score` (`VIEW_FIT`), `reasons`, `gaps` (`{ code, reason, blocking }`), `declared`, and the `options` to pass to `toViewConfig` (a kanban's inferred `groupBy`, a calendar's `dates`). A kanban needs a group field (a groupable enum, or a boolean, degraded); a calendar needs a date field; a grid prefers a picture field. Testers are merged over `DEFAULT_VIEW_TESTERS` (`undefined` drops a view).
- `createCollectionStore(collection)` — pure-function state management
- 5 composable slices: `createSortingSlice`, `createFilterSlice`, `createPaginationSlice`, `createSelectionSlice`, `createColumnSlice`
- `createZustandStoreSlice(collection, provider?)` — Zustand `create()` compatible
- `createRendererRegistry()` — ranked tester registry with `PRIORITY` bands
- `FEEDBACK_MS`, `feedbackFor(expectedMs)`, `createActionFeedback(action, options)` — the response-time limits and one action's pressed-to-settled state (pending at once, delayed indicator, double-tap guard); see design principle 6
- `@zodal/ui/logic` (its own entry; the root repeats only the action feedback) — framework-free logic that imports no package, so a page without a bundler or Zod can inline it: **label families** (`TRIAGE_LABEL_SCHEME`, `applyLabel`, `toggleLabel`, `hasLabel`, `isHidden`, `labelViews`, `inLabelView`, `swipeActions`, `resolveCustomLabel`, `withLabelName`, `labelViewFilter`; a label is a path, `archive/done`, and its family is the first segment; a scheme's `names` keep what people typed for the labels they made), the **headless controller** of a labelled list (`createLabelController`: change one item or many, save, take a failed save back, undo each change by itself, `nameLabel` with `saveNames`), the **row swipe gesture** as a pure state machine (`swipeStart` / `swipeMove` / `swipeEnd`, `DEFAULT_SWIPE_SETTINGS`), the **month grid** of a calendar (`monthGrid`: items with a start and an end in week rows and lanes, with day arithmetic on `YYYY-MM-DD` strings and no date library), its **agenda** (`agenda`: earlier, on now, then by month) and **`.ics` export** (`toICalendar`), and the **action feedback** a button shows (`FEEDBACK_MS`, `createActionFeedback`, `isCommandFailure`, also on the root entry). Decision: [adr/0003-labelled-rows-and-swipe-actions.md](adr/0003-labelled-rows-and-swipe-actions.md)
- `toPrompt(collection)` — AI/LLM-consumable description
- `toCode(collection, options?)` — TypeScript code generation

## Build & Tools

- **Monorepo**: pnpm workspaces + Turborepo
- **Build**: tsup (dual CJS/ESM + .d.ts)
- **Test**: vitest (unit per-package + integration at root)
- **Schema**: Zod v4 (peer dependency)

## Design Principles

1. **Headless first** — produce configuration objects, never DOM/React
2. **Convention over configuration** — zero annotations = working defaults
3. **Escape hatches everywhere** — any inferred default can be overridden
4. **Zod v4 as schema substrate** — not schema-agnostic
5. **Thin glue, not a framework** — configure existing tools, don't replace them
6. **Feedback by default** — every pressable a renderer draws acknowledges a press on itself within 0.1 s (`data-pressed` from `pointerdown`), is pending while the work it started runs (`data-pending`, `aria-busy`, `aria-disabled`, repeat presses ignored), and shows an indicator only once the wait passes `FEEDBACK_MS.indicator`. The machine is `createActionFeedback` in `@zodal/ui`; renderers apply it without host code, and each renderer package carries the conformance test. Callbacks (`onOperation`, `onOpen`, `dispatch`) return the work's promise. Decision: [adr/0001-feedback-principle.md](adr/0001-feedback-principle.md)
