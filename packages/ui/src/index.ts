// @zodal/ui — Generators, state management, renderer registry, prompt, codegen

// Re-export the core types every UI consumer needs alongside the generators.
// Without these, app code that uses `toFormConfig`, `toColumnDefs`, or
// `RendererRegistry.resolve()` has to import from both `@zodal/core` and
// `@zodal/ui` just to type the values it's already passing in.
export type {
  CollectionDefinition,
  CollectionConfig,
  FieldAffordance,
  ResolvedFieldAffordance,
  FieldHistorySpec,
  ResolvedFieldHistory,
} from '@zodal/core';

// Column definition generator
export { toColumnDefs } from './generators/column-defs.js';
export type { ColumnConfig } from './generators/column-defs.js';

// Form configuration generator
export { toFormConfig, fieldOptions, isReadOnlyList } from './generators/form-config.js';
export type { FormFieldConfig, VocabularyOption } from './generators/form-config.js';
export { formFieldAffordance, selectedValue, optionKey } from './generators/form-bridge.js';
export { toOptionsFormConfig } from './generators/options-form-config.js';
export type { OptionsFormField, OptionsFormConfigOptions } from './generators/options-form-config.js';

// Field input history and sticky fields: what a form does when it is used and when it starts over
export { startNewItem, recordUse, pickHistoryEntry, historyLine, relativeTime, HISTORY_FILTER_THRESHOLD, HISTORY_UNDO_MS } from './field-history.js';
export type { FieldHistoryStore, HistoryEntry, HistoryReason, HistoryFieldConfig, NewItemValues, FormValuesSource } from './field-history.js';

// Filter configuration generator
export { toFilterConfig } from './generators/filter-config.js';
export { quantilesOf } from './stats.js';
export type { FilterFieldConfig, FilterConfigOptions } from './generators/filter-config.js';

// Collection view generator (list / grid / kanban / calendar, grouped and collapsible) and view ranking
export {
  toViewConfig,
  groupItems,
  moveToGroup,
  availableViews,
  initialView,
  offeredView,
  isItemViewMode,
  groupId,
  ITEM_VIEW_MODES,
  VIEW_MODE_LIMITS,
  rankViews,
  VIEW_MODES,
  VIEW_FIT,
  DEFAULT_VIEW_TESTERS,
} from './generators/view-config.js';
export type {
  ViewConfig,
  BaseViewConfig,
  ListViewConfig,
  GridViewConfig,
  KanbanViewConfig,
  CalendarViewConfig,
  ViewDateFields,
  ViewConfigOptions,
  ViewGap,
  ViewAssessment,
  ViewTester,
  ViewApplicability,
  RankViewsOptions,
  ViewFieldConfig,
  ViewFieldRoles,
  ViewGroupConfig,
  ViewOperationConfig,
  ViewModeLimits,
  ItemViewMode,
  MultiValueGrouping,
  ItemGroup,
  GroupItemsOptions,
} from './generators/view-config.js';

// Feedback: the response-time limits, and an action's pending / indicator / guard state
export { FEEDBACK_MS, feedbackFor, createActionFeedback, isCommandFailure, createOperationStatus, operationKey } from './logic/feedback.js';
export type {
  FeedbackLevel,
  ActionStatus,
  ActionFeedbackState,
  ActionFeedbackOptions,
  ActionFeedback,
  FeedbackClock,
  OperationStatusSource,
} from './logic/feedback.js';

// State management
export { createCollectionStore, getLoadFeedback } from './state/store.js';
export type {
  LoadStatus,
  LoadFeedback,
  CollectionState,
  CollectionActions,
  CollectionStore,
  CollectionStoreOptions,
  ItemsAnswer,
  ItemsSource,
} from './state/store.js';

// Selection state on the core Selection (zodal#155): pure (state, ...) → state functions that the
// store and the slice share. Namespaced (`selectionFns`), because the core's Selection functions have the same names.
export * as selectionFns from './state/selection.js';
export type { SelectionState, ShownContext, SelectionCheckState, RowSelectionUpdate } from './state/selection.js';

// Persisted view state (view mode, collapsed groups, sort, search, filters)
export { ViewStateSchema, SavedViewSchema, VIEW_FIELDS, createViewStateStore, defaultViewState } from './state/view-state.js';
export type {
  ViewState,
  ViewStateFields,
  ViewFields,
  SavedView,
  ViewStateProvider,
  ViewStateStore,
  ViewStateStoreOptions,
  HydrateOptions,
} from './state/view-state.js';

// Saved views: one store, no autosave, overlays, URL (zodal#155)
export {
  StoredViewSchema,
  ViewUrlStateSchema,
  StaleViewError,
  ALL_VIEW_ID,
  createViewStore,
  defaultViewShape,
  systemViews,
  encodeViewUrlState,
  decodeViewUrlState,
  migrateSavedViews,
  defaultColumnFilterToCondition,
} from './state/views.js';
export type {
  StoredView,
  ViewStoreProvider,
  ViewStoreState,
  ViewStore,
  ViewStoreOptions,
  UnreadableView,
  RemovedView,
  SaveAsOptions,
  ViewUrlState,
  ColumnFilterToCondition,
} from './state/views.js';

// Zustand adapter
export { createZustandStoreSlice } from './state/zustand.js';
export { createMutations, DEFAULT_UNDO_SECONDS } from './state/mutations.js';
export type {
  MutationMode,
  MutationKind,
  PendingMutation,
  MutationFeedback,
  MutationOptions,
  MutationCallOptions,
  Mutations,
} from './state/mutations.js';
export type { ReadList } from './state/local-changes.js';
export type { BoundCollectionActions, ZustandCollectionState } from './state/zustand.js';

// State slices
export {
  createSortingSlice,
  createFilterSlice,
  createPaginationSlice,
  createSelectionSlice,
  createColumnSlice,
} from './state/slices.js';
export type {
  SortingSlice, SortingSliceState, SortingSliceActions,
  FilterSlice, FilterSliceState, FilterSliceActions,
  PaginationSlice, PaginationSliceState, PaginationSliceActions,
  SelectionSlice, SelectionSliceState, SelectionSliceActions,
  ColumnSlice, ColumnSliceState, ColumnSliceActions,
} from './state/slices.js';

// Renderer registry
export { createRendererRegistry } from './registry/registry.js';
export type { RendererRegistry } from './registry/registry.js';
export { defineRendererSet } from './registry/renderer-set.js';
export type { RendererSet, RendererSetDefinition } from './registry/renderer-set.js';

// Renderer tester predicates
export {
  PRIORITY,
  zodTypeIs,
  hasRefinement,
  fieldNameMatches,
  metaMatches,
  editWidgetIs,
  filterWidgetIs,
  closedChoice,
  storageRoleIs,
  and,
  or,
  anyOperation,
  operationIs,
  operationScopeIs,
  operationVariantIs,
} from './registry/tester.js';
export type {
  RendererTester,
  RendererEntry,
  RendererContext,
  Suggestion,
  SuggestionSource,
  SuggestOptions,
  FieldRenderProps,
  FieldBinding,
  FilterFieldProps,
  OperationRenderProps,
  OperationTester,
} from './registry/tester.js';

// Tag widget logic (framework-free; renderers draw their tag input, chip filter and chip cell over it)
export {
  DEFAULT_TAG_MESSAGES,
  DEFAULT_TAG_SETTINGS,
  resolveTagSettings,
  tagKey,
  toValueList,
  optionRaw,
  findOption,
  labelOf,
  matchOptions,
  matchOptionGroups,
  resolveDraft,
  resolveChoice,
  splitTags,
  suggestionToOption,
  toContainsFilter,
  fromContainsFilter,
  toContainsAllFilter,
  fromContainsAllFilter,
  createSuggestionController,
} from './tag-logic.js';
export type {
  TagMessages,
  TagSettings,
  TagValue,
  TagOption,
  TagOptionGroup,
  MatchOrder,
  DraftResolution,
  SuggestionState,
  SuggestionController,
} from './tag-logic.js';

// AI prompt generator
export { toPrompt } from './prompt.js';

// Code generation (pure, no Node.js deps — for Node.js file I/O use '@zodal/ui/node')
export { toCode } from './codegen.js';
export type { CodegenOptions, WriteResult } from './codegen.js';

// Label families, the row swipe gesture and the calendar (grid, agenda, `.ics`) live on their own entry, '@zodal/ui/logic', and only there.
