/**
 * Collection Affordance Schema — Core Types
 *
 * Defines the vocabulary for declaring what operations a collection of typed items
 * supports, both at the collection level and per-field level.
 *
 * Terminology (following Gibson/Norman affordance theory):
 * - Affordance: a declared capability (what the system CAN do)
 * - Signifier: a UI element that communicates an affordance (what the user SEES)
 * - Collection: a typed, queryable set of items
 * - Item: a single member of a collection
 * - Field: a named property of an item's type
 * - Operation: a concrete action invokable on items/selection/collection
 */


// ============================================================================
// Field-Level Affordances
// ============================================================================

/** How a field can be sorted */
export type SortDirection = 'asc' | 'desc' | 'both' | 'none';

/** What kind of filter UI is appropriate for a field */
export type FilterType =
  | 'exact'        // Dropdown or exact-match text field (OData SingleValue)
  | 'search'       // Text search with contains/startsWith (OData SearchExpression)
  | 'select'       // Single-select from enumerated values (OData SingleValue with enum)
  | 'multiSelect'  // Multi-select from enumerated values (OData MultiValue)
  | 'range'        // Numeric/date range slider or min/max (OData SingleRange)
  | 'contains'     // Array containment, OR within the field: "tags contain any of X, Y" (arrayContainsAny)
  | 'containsAll'  // Array containment, AND: "tags contain all of X, Y" (client-side; no store operator)
  | 'boolean'      // True/false toggle
  | 'fuzzy';       // Fuzzy text matching

/** Aggregation functions applicable to a field */
export type AggregationFn = 'sum' | 'avg' | 'min' | 'max' | 'count' | 'median' | 'uniqueCount';

/**
 * One curated choice for a field (see `FieldAffordance.choices`): a value the schema accepts,
 * with what a widget shows for it.
 */
export interface ChoiceOption {
  /**
   * The value written to the field (for an array or set field: one element), as the app
   * holds it: for a codec field, its output side. Unique by its text (`String(value)`), the
   * key a widget uses, so `1` and `'1'` cannot both be listed.
   */
  value: string | number | boolean | bigint;
  /** What the widget shows, as given. Default: the value as text, capitalised. */
  label?: string;
  /** A line of explanation under the label. */
  hint?: string;
  /** Anything else the widget reads for this choice (see {@link ChoiceData}). Plain data. */
  data?: Readonly<ChoiceData>;
}

/**
 * A curated choice's own data (`ChoiceOption.data`): a tone, an icon, whatever a widget reads.
 * Untyped by default; an app or a renderer package types its keys by declaration merging:
 * `declare module '@zodal/core' { interface ChoiceData { tone?: 'calm' | 'loud' } }`.
 */
export interface ChoiceData {
  [key: string]: unknown;
}

/**
 * A widget's own options: plain data a renderer reads (see `FieldAffordance.editWidgetOptions`).
 * Untyped by default; an app or a renderer package types its keys by declaration merging:
 * `declare module '@zodal/core' { interface WidgetOptions { layout?: string } }`.
 */
export interface WidgetOptions {
  [key: string]: unknown;
}

/**
 * Declares what operations are meaningful on a single field of an item.
 *
 * Design principle: exclusion-based (OData pattern).
 * If not specified, defaults are inferred from the Zod type.
 */
export interface FieldAffordance {
  // --- Query capabilities (OData-inspired) ---
  /** Can items be ordered by this field? Default: inferred from type. */
  sortable?: boolean | SortDirection;
  /** Can items be narrowed by this field? Default: inferred from type. */
  filterable?: boolean | FilterType;
  /** Is this field included in full-text search? Default: true for strings. */
  searchable?: boolean;
  /** Can items be grouped by this field's values? Default: true for enums. */
  groupable?: boolean;
  /** Aggregate functions applicable to this field. Default: inferred from numeric types. */
  aggregatable?: boolean | AggregationFn[];

  // --- CRUD capabilities (Hydra-inspired) ---
  /** Is this field returned in responses? Default: true. */
  readable?: boolean;
  /** Can this field be modified? Default: inferred from field name/type. */
  editable?: boolean;
  /** Can be edited directly in the collection view (click-to-edit)? */
  inlineEditable?: boolean;
  /** Required when creating a new item (but not on update)? */
  requiredOnCreate?: boolean;
  /** Required when updating an item? */
  requiredOnUpdate?: boolean;
  /** Editable on create but read-only on update? */
  immutableAfterCreate?: boolean;

  // --- Visibility & Layout ---
  /** Whether this field appears in the collection view. Default: true. */
  visible?: boolean;
  /** Explicitly hidden (stronger than visible: false — cannot be toggled by user). */
  hidden?: boolean;
  /** Only shown in detail/edit view, never in list/table. */
  detailOnly?: boolean;
  /** Appears in compact/summary views. */
  summaryField?: boolean;
  /** Default column width in pixels. */
  columnWidth?: number;
  /** Minimum column width. */
  minWidth?: number;
  /** Maximum column width. */
  maxWidth?: number;
  /** Can the user resize this column? Default: true. */
  resizable?: boolean;
  /** Pin to left or right edge. */
  pinned?: 'left' | 'right' | false;
  /** Position in field/column order (lower = earlier). */
  order?: number;

  // --- Display ---
  /** Human-readable label for this field. Default: humanized from key. */
  title?: string;
  /** Description/help text for this field. */
  description?: string;
  /** Format string or function for display. */
  displayFormat?: string;
  /** Map enum values to badge variant names. */
  badge?: Record<string, string>;
  /** Make the value copyable with a clipboard button. */
  copyable?: boolean;
  /** Max characters before truncation. */
  truncate?: number;
  /** Show full value on hover when truncated. */
  tooltip?: boolean;

  // --- Edit widget override ---
  /** Override the default edit widget type. */
  editWidget?: string;
  /** The widget a filter panel draws for this field (e.g. `'range-slider'`), when it differs from `editWidget`. Renderers resolve `filterWidget ?? editWidget` in filter mode. */
  filterWidget?: string;
  /** Placeholder text for edit widget. */
  editPlaceholder?: string;
  /** Help text shown below edit widget. */
  editHelp?: string;
  /**
   * The edit widget's own options (a layout, a heading, a clear value...), passed on as
   * `FormFieldConfig.editWidgetOptions` for the renderer to read. Plain data: callbacks and
   * anything known only at render time belong in the render context. A later inference layer
   * replaces the whole object (no deep merge); from `.meta()`, only a plain object is taken.
   */
  editWidgetOptions?: Readonly<WidgetOptions>;
  /**
   * Curated choices: the values a widget offers, each with a label, a hint and data, without
   * changing the storage schema (a bounded number offering "Every hour" = 60). `defineCollection`
   * checks them: each must be a `{ value, label?, hint?, data? }` whose value the field's schema
   * accepts (as one element for an array or set field; a codec's output side), no two with the
   * same `String(value)`. The field then becomes a closed choice (`ResolvedFieldAffordance.choice`
   * is `'single'`, or `'multi'` for an array or set field) and gets a closed choice's defaults
   * (a `'select'` filter, groupable) under any `.meta()`, registry or config value; its options
   * are these, in this order (`getFieldChoices`); on an enum they replace the vocabulary's.
   */
  choices?: readonly ChoiceOption[];
  /** Increment for a numeric edit widget (a slider's or a number input's step). Inferred from `.multipleOf()`, else `1` for an integer. */
  step?: number;

  // --- Storage role (content-metadata bifurcation) ---
  /**
   * Whether this field holds content (large/opaque/non-queryable) or
   * metadata (small/structured/queryable). Content fields are routed to
   * a separate storage backend by BifurcatedProvider.
   *
   * Default: 'metadata' (inferred from type + name).
   */
  storageRole?: FieldStorageRole;

  // --- Value lifecycle ---
  /**
   * Does the field keep its value when the form starts a new item (an explicit New, a new
   * source item)? Default: false for free text (a string field that is not a closed choice),
   * true for everything else (numbers, booleans, closed choices, dates). Ordinary edits ignore it.
   */
  sticky?: boolean;
  /**
   * Remember the field's past values and offer them back (a history button, Alt+ArrowDown).
   * `true` takes the defaults. Default: false (never inferred: it stores what people typed).
   * Refused on a secret field, whatever layer set it: `defineCollection` throws.
   */
  history?: boolean | FieldHistorySpec;
}

/** A field's history settings (see `FieldAffordance.history`). */
export interface FieldHistorySpec {
  /** Most unpinned entries kept. Default: {@link DEFAULT_HISTORY_MAX}. */
  max?: number;
  /**
   * The history this field reads and writes. Default: the field's key. Fields given the same
   * scope share one list (a style field and an exclude-style field may want to); two forms
   * that both have a `title` field share it unless one sets a scope.
   */
  scope?: string;
}

/** A field's history once resolved (`FormFieldConfig.history`): every setting filled in. */
export interface ResolvedFieldHistory {
  max: number;
  scope: string;
}

// ============================================================================
// Content-Metadata Bifurcation Types
// ============================================================================

/** How a field's data should be stored and retrieved. */
export type FieldStorageRole = 'metadata' | 'content';

/**
 * A reference to content stored separately from metadata.
 * Returned in place of actual content bytes in list views
 * and (optionally) detail views when using a BifurcatedProvider.
 */
export interface ContentRef {
  /** Discriminator for type narrowing. */
  readonly _tag: 'ContentRef';
  /** The field this reference belongs to. */
  field: string;
  /** The item's ID (for fetching). */
  itemId: string;
  /** Content hash (for CAS, cache invalidation). */
  hash?: string;
  /** Pre-signed or public URL for direct access. */
  url?: string;
  /** MIME type of the content. */
  mimeType?: string;
  /** Size in bytes. */
  size?: number;
}

/** Type guard for ContentRef values. */
export function isContentRef(value: unknown): value is ContentRef {
  return (
    typeof value === 'object' &&
    value !== null &&
    '_tag' in value &&
    (value as any)._tag === 'ContentRef'
  );
}

// ============================================================================
// Collection-Level Affordances
// ============================================================================

export interface PaginationConfig {
  defaultPageSize?: number;
  pageSizeOptions?: number[];
  style?: 'pages' | 'loadMore' | 'infinite';
  serverSide?: boolean;
}

export interface SearchConfig {
  debounce?: number;
  minChars?: number;
  highlight?: boolean;
  placeholder?: string;
}

export interface MultiSortConfig {
  maxColumns?: number;
}

/** Which fields say when an item takes place, for a calendar view. */
export interface CalendarConfig {
  /** The field with its first (or only) day: a date, or an ISO date or date-time string. */
  start: string;
  /** The field with its last day, inclusive. None: an item lasts one day. */
  end?: string | null;
  /** A boolean field: the days are a guess, to be drawn so that it shows. */
  approximate?: string | null;
}

export interface GroupByConfig {
  defaultField?: string;
  collapsible?: boolean;
  defaultState?: 'collapsed' | 'expanded';
}

export interface FilterPreset {
  name: string;
  label: string;
  filters: Record<string, unknown>;
  icon?: string;
}

export type ViewMode = 'table' | 'grid' | 'list' | 'kanban' | 'calendar';

/**
 * Declares what operations the collection as a whole supports.
 *
 * Design principle: opt-in for operations (create, delete, export),
 * opt-out for query capabilities (filtering, sorting default to true).
 */
export interface CollectionAffordances {
  // --- CRUD operations ---
  create?: boolean;
  read?: boolean;
  update?: boolean;
  delete?: boolean;

  // --- Bulk operations ---
  bulkDelete?: boolean;
  /**
   * Delete means Move to Trash (zodal#162): the item gets a deletion mark and can be restored.
   * `{ field }` names the mark (default `'deletedAt'`); `retentionDays` purges what has been in
   * the Trash that long. UIs label the action Move to Trash and show the Trash view; wire the
   * data side with `withTrash` from `@zodal/store`; `resolveTrashAffordance` reads this.
   */
  trash?: boolean | { field?: string; retentionDays?: number };
  /** true = all editable fields, string[] = specific fields */
  bulkEdit?: boolean | string[];
  bulkArchive?: boolean;

  // --- Search ---
  search?: boolean | SearchConfig;

  // --- Pagination ---
  pagination?: boolean | PaginationConfig;

  // --- Sorting ---
  defaultSort?: { field: string; direction: 'asc' | 'desc' };
  /**
   * The user orders items by hand (a playlist, a reading list): the operations are in
   * `@zodal/core`'s `order` helpers, and UI packages offer a Reorder mode. `{ field }` names the
   * field storing each item's position (default `'position'`).
   */
  manualOrder?: boolean | { field?: string };
  multiSort?: boolean | MultiSortConfig;

  // --- Filtering ---
  filterPanel?: boolean;
  filterPresets?: FilterPreset[];
  savedFilters?: boolean;

  // --- Grouping ---
  groupBy?: boolean | GroupByConfig;

  // --- Views ---
  /** When an item takes place: what a `'calendar'` view needs. */
  calendar?: CalendarConfig;
  defaultView?: ViewMode;
  views?: ViewMode[];
  savedViews?: boolean;

  // --- Export/Import ---
  export?: boolean | string[];
  import?: boolean | string[];

  // --- Selection ---
  selectable?: boolean | 'single' | 'multi';

  // --- Refresh ---
  refresh?: boolean;
  autoRefresh?: number;

  // --- Column configuration ---
  columnVisibility?: boolean;
  columnOrder?: boolean;
  columnResize?: boolean;
  columnPin?: boolean;

  // --- Other ---
  reorder?: boolean;
  undo?: boolean;
}

// ============================================================================
// Operations (Siren-inspired custom actions)
// ============================================================================

export type OperationScope = 'item' | 'selection' | 'collection';

export interface OperationConfirmation {
  title: string;
  message: string;
  confirmLabel?: string;
  cancelLabel?: string;
  variant?: 'default' | 'destructive';
}

export interface OperationDefinition<TParams = unknown> {
  /** Unique identifier for this operation. */
  name: string;
  /** Human-readable label. */
  label: string;
  /** What the operation acts on. */
  scope: OperationScope;
  /** Icon name (from icon library). */
  icon?: string;
  /** Visual style. */
  variant?: 'default' | 'destructive' | 'secondary' | 'ghost';
  /** Confirmation dialog before execution. */
  confirm?: boolean | OperationConfirmation;
  /**
   * The operation can be undone after it runs: a renderer may offer Undo (an undo bar) instead
   * of, or after, a confirmation, which for some users is the safer of the two. `true` leaves
   * how long to offer it to the host; `{ seconds }` says. The command must make that true: its
   * `execute` changes state through a patch-capable state adapter, or returns `effects` whose
   * undo the host knows (what acture-undo records; see `toCommandRecord`).
   */
  undoable?: boolean | OperationUndo;
  /**
   * How long the operation is expected to take, so a renderer can pick its feedback up front
   * (`feedbackFor` in `@zodal/ui`): `'instant'` (under 0.1 s: no indicator), `'short'` (a few
   * seconds: a spinner), `'long'` (progress, or move to the background). A hint, not a timeout.
   */
  duration?: 'instant' | 'short' | 'long';
  /** Keyboard shortcut (e.g., "ctrl+d", "delete"). */
  keyboardShortcut?: string;
  /**
   * Where a renderer should surface the operation: `'bar'` (directly on the toolbar or row)
   * or `'menu'` (in an overflow "more" menu). Absent: the renderer's own default, which is
   * today's behaviour (every operation on the bar). A hint, so a host can keep a toolbar to a
   * few actions without writing its own renderer. A destructive operation is never drawn as
   * an icon alone on a bar, whatever the placement.
   */
  placement?: 'bar' | 'menu';
}

/** How long an undoable operation's Undo is offered (see `OperationDefinition.undoable`). */
export interface OperationUndo {
  /** Seconds the Undo stays on offer after the operation runs: finite and positive. */
  seconds: number;
}

// ============================================================================
// Collection Definition (top-level config)
// ============================================================================

export interface CollectionConfig<TShape extends Record<string, unknown> = Record<string, unknown>> {
  /** Collection-level affordances. */
  affordances?: CollectionAffordances;
  /** Per-field affordance overrides (merged with Zod .meta()). */
  fields?: Partial<Record<keyof TShape, Partial<FieldAffordance>>>;
  /**
   * What to do with a key of `fields` that names no field of the schema (a typo, or a config
   * built at runtime from JSON or by an agent): `'warn'` (default) logs one warning naming each
   * such key and the closest field, `'throw'` refuses the collection, `'ignore'` says nothing.
   */
  unknownFields?: 'warn' | 'throw' | 'ignore';
  /** Custom operations beyond CRUD. */
  operations?: OperationDefinition[];
  /**
   * What uniquely identifies items: a field name, a nested path (`'meta.uuid'`), an
   * ordered list of paths (a composite key), or a function of the item. Default:
   * inferred by `resolveKey` (an identifier-like name, then a nested one, then the
   * first field, flagged as a fallback in `explain()`).
   */
  idField?: string | readonly string[] | ((item: unknown) => unknown);
  /** Which field is the human-readable label. Default: first string field. */
  labelField?: string;
  /** Configuration for content-metadata bifurcation. */
  content?: {
    /** How content fields appear in getList results. Default: 'reference'. */
    listStrategy?: 'reference' | 'omit';
    /** How content fields appear in getOne results. Default: 'reference'. */
    detailStrategy?: 'eager' | 'reference';
  };
}

// ============================================================================
// Resolved Types (after inference + merge)
// ============================================================================

/**
 * How many of a closed vocabulary a field takes: `'single'` (an enum, a literal, a
 * union of literals, or a field with curated `choices`), `'multi'` (an array or set of
 * those), or `null` when the field is not a closed choice.
 */
export type ChoiceArity = 'single' | 'multi';

export interface ResolvedFieldAffordance extends FieldAffordance {
  // The boolean affordances are required after resolution (defaults applied).
  sortable: NonNullable<FieldAffordance['sortable']>;
  filterable: NonNullable<FieldAffordance['filterable']>;
  searchable: NonNullable<FieldAffordance['searchable']>;
  groupable: NonNullable<FieldAffordance['groupable']>;
  editable: NonNullable<FieldAffordance['editable']>;
  visible: NonNullable<FieldAffordance['visible']>;
  // Always populated by resolveAllFieldAffordances:
  title: string;
  zodType: string;
  zodDef: unknown;
  /** Closed-choice arity of the field (`'single'`, `'multi'`), or `null` when it is not a closed choice: by its schema (an enum, literals, an array of them) or by its curated `choices` (see `FieldAffordance.choices`; decided by `getChoiceArity`). Testers read this instead of guessing from `zodType`. Test `=== 'single'` / `=== 'multi'`, not `!== null`: a hand-built affordance (a test stub) may omit it. */
  choice: ChoiceArity | null;
  /** Storage role — always resolved (defaults to 'metadata'). */
  storageRole: FieldStorageRole;
  // Allow extra keys without losing type safety on the named fields above.
  [key: string]: unknown;
}

export interface ResolvedCollectionAffordances extends Required<
  Pick<CollectionAffordances, 'create' | 'read' | 'update' | 'delete' | 'selectable'>
> {
  search: false | SearchConfig;
  pagination: false | Required<PaginationConfig>;
  [key: string]: unknown;
}

// ============================================================================
// Shared State Types (used by both @zodal/store and @zodal/ui)
// ============================================================================

/** Sort state for a single column. TanStack Table compatible. */
export interface SortingState {
  id: string;
  desc: boolean;
}

/** A column filter value. TanStack Table compatible. */
export interface ColumnFilter {
  id: string;
  value: unknown;
}

/** Pagination state. TanStack Table compatible. */
export interface PaginationState {
  pageIndex: number;
  pageSize: number;
}

// ============================================================================
// Filter Expression Types (structured, serializable filters)
// ============================================================================

/**
 * The filter operators (Prisma-style), as a runtime list: the single source of the
 * {@link FilterOperator} type and of `FilterExpressionSchema`. Equality `eq` `ne`; comparison
 * `gt` `gte` `lt` `lte`; string `contains` `startsWith` `endsWith`; set `in` `notIn`; array
 * `arrayContains` `arrayContainsAny` (a `Set` counts as one); existence `isNull` `isNotNull`. The comparison operators
 * never match a `null` or missing value.
 */
export const FILTER_OPERATORS = [
  'eq', 'ne',
  'gt', 'gte', 'lt', 'lte',
  'contains', 'startsWith', 'endsWith',
  'in', 'notIn',
  'arrayContains', 'arrayContainsAny',
  'isNull', 'isNotNull',
] as const;

/** Available filter operators (Prisma-style). */
export type FilterOperator = (typeof FILTER_OPERATORS)[number];

/** A single filter condition. */
export interface FilterCondition {
  field: string;
  operator: FilterOperator;
  value: unknown;
}

/** Compound filter with AND/OR/NOT logic. */
export type FilterExpression =
  | FilterCondition
  | { and: FilterExpression[] }
  | { or: FilterExpression[] }
  | { not: FilterExpression };

// ============================================================================
// Inference Trace Types (for explain())
// ============================================================================

/** A single inference step showing which layer set which value. */
export interface InferenceStep {
  layer: 'type' | 'refinement' | 'name' | 'meta' | 'registry' | 'config' | 'samples';
  value: unknown;
  reason: string;
}

/** Full trace of how a field's affordances were resolved. */
export interface InferenceTrace {
  field: string;
  affordance: string;
  finalValue: unknown;
  layers: InferenceStep[];
}
