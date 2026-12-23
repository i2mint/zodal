/**
 * Collection Definition: The main entry point.
 *
 * `defineCollection` takes a Zod object schema + optional configuration and produces
 * a CollectionDefinition with resolved affordances, generators, and utilities.
 */

import { z } from 'zod';
import type {
  CollectionConfig,
  CollectionAffordances,
  FieldAffordance,
  OperationDefinition,
  PaginationConfig,
  SearchConfig,
  ResolvedFieldAffordance,
  InferenceTrace,
} from './types.js';
import {
  inferFieldAffordances,
  inferFieldAffordancesWithTrace,
  getZodBaseType,
  getChoiceArity,
  checkChoices,
  humanizeFieldName,
} from './inference.js';
import type { AffordanceRegistry } from './registry.js';
import { checkUndoable } from './operations.js';
import { checkHistoryText, contentStartsOver, resolveFieldHistory } from './field-history.js';
import { secretPaths } from './schema-secrets.js';
import { resolveKey } from './keys.js';
import type { KeyResolution } from './keys.js';
import type { SecretPath } from './sensitivity.js';
import { affordanceRegistry as defaultRegistry } from './registry.js';

// ============================================================================
// Default Collection Affordances
// ============================================================================

const DEFAULT_COLLECTION_AFFORDANCES: CollectionAffordances = {
  create: true,
  read: true,
  update: true,
  delete: true,
  bulkDelete: false,
  bulkEdit: false,
  search: true,
  pagination: {
    defaultPageSize: 25,
    pageSizeOptions: [10, 25, 50, 100],
    style: 'pages',
    serverSide: false,
  },
  multiSort: true,
  filterPanel: true,
  selectable: 'multi',
  columnVisibility: true,
  columnOrder: true,
  columnResize: true,
  refresh: true,
  defaultView: 'table',
  views: ['table'],
};

const DEFAULT_PAGINATION: Required<PaginationConfig> = {
  defaultPageSize: 25,
  pageSizeOptions: [10, 25, 50, 100],
  style: 'pages',
  serverSide: false,
};

const DEFAULT_SEARCH: SearchConfig = {
  debounce: 300,
  minChars: 1,
  highlight: false,
  placeholder: 'Search...',
};

// ============================================================================
// CollectionDefinition
// ============================================================================

export interface CollectionDefinition<TSchema extends z.ZodObject<any>> {
  /** The source Zod schema. */
  schema: TSchema;

  /** Resolved collection-level affordances. */
  affordances: CollectionAffordances;

  /**
   * Resolved per-field affordances (after the full 6-layer inference + merge).
   *
   * Each entry is a fully-resolved affordance: the boolean affordances are
   * defaulted, `title`, `zodType`, `zodDef`, and `storageRole` are always
   * present. This is the shape `RendererRegistry.resolve()` and every tester
   * predicate expect — so the entries here can be passed directly to
   * `registry.resolve(field, context)` without a cast.
   */
  fieldAffordances: Record<string, ResolvedFieldAffordance>;

  /** Custom operations. */
  operations: OperationDefinition[];

  /**
   * Which top-level field holds the unique identifier. For a nested or composite
   * key ({@link CollectionDefinition.key}) this is `'id'`, where the key is
   * materialised with `key.keyOf(item)` before an item is stored.
   */
  idField: string;

  /** How items are keyed: the spec, where it came from, `keyOf`, and a check on samples. */
  key: KeyResolution;

  /** Which field is the human-readable label. */
  labelField: string;

  /** Get ordered list of visible fields for the collection view. */
  getVisibleFields(): string[];

  /** Get fields that are searchable (for global search). */
  getSearchableFields(): string[];

  /** Get fields that are filterable (for filter panel). */
  getFilterableFields(): { key: string; affordance: ResolvedFieldAffordance }[];

  /** Get fields that are sortable (for sort controls). */
  getSortableFields(): { key: string; affordance: ResolvedFieldAffordance }[];

  /** Get fields that are groupable. */
  getGroupableFields(): { key: string; affordance: ResolvedFieldAffordance }[];

  /** Get operations by scope. */
  getOperations(scope: 'item' | 'selection' | 'collection'): OperationDefinition[];

  /** Generate a human-readable description of affordances. */
  describe(): string;

  /**
   * Explain how affordances were inferred for a field (or all fields).
   * Returns a trace of which inference layer set each affordance value.
   */
  explain(fieldName?: string): InferenceTrace[];

  /** Get fields classified as content (large/opaque, stored separately). */
  getContentFields(): string[];

  /** Get fields classified as metadata (small/structured, queryable). */
  getMetadataFields(): string[];

  /** Whether this collection has any content fields (needs bifurcated storage). */
  hasBifurcation(): boolean;
}

// ============================================================================
// defineCollection
// ============================================================================

/**
 * Define a collection from a Zod object schema and optional configuration.
 *
 * This is the main entry point for the collection affordance library.
 *
 * @example
 * ```typescript
 * const projectCollection = defineCollection(
 *   z.object({
 *     id: z.string().uuid(),
 *     name: z.string().min(1),
 *     status: z.enum(['draft', 'active', 'archived']),
 *     priority: z.number().int().min(1).max(5),
 *   }),
 *   {
 *     affordances: { bulkDelete: true, export: ['csv', 'json'] },
 *     fields: { name: { inlineEditable: true } },
 *     operations: [{ name: 'archive', label: 'Archive', scope: 'item' }],
 *   }
 * );
 * ```
 */
export function defineCollection<TSchema extends z.ZodObject<any>>(
  schema: TSchema,
  config?: CollectionConfig<z.infer<TSchema>>,
): CollectionDefinition<TSchema> {
  type TShape = z.infer<TSchema>;

  // 1. Resolve collection-level affordances
  const affordances = resolveCollectionAffordances(config?.affordances);

  // 2. Resolve per-field affordances (a key naming no field is reported first: it would do nothing)
  checkFieldKeys(schema, config?.fields, config?.unknownFields ?? 'warn');
  const fieldAffordances = resolveAllFieldAffordances(schema, config?.fields);

  // 2b. History stores what people typed: never on a secret, whatever layer set it.
  checkFieldHistory(schema, fieldAffordances);

  // 3. Resolve identity fields
  const key = resolveKey(schema, { key: config?.idField });
  const idField = key.idField;
  const labelField = config?.labelField ?? detectLabelField(schema, fieldAffordances, idField);

  // 4. Operations
  const operations = config?.operations ?? [];
  for (const op of operations) {
    try {
      checkUndoable(op);
    } catch (err) {
      throw new Error(`defineCollection: ${(err as Error).message}`);
    }
  }

  // 5. Build the collection definition
  const definition: CollectionDefinition<TSchema> = {
    schema,
    affordances,
    fieldAffordances,
    operations,
    idField,
    key,
    labelField,

    getVisibleFields() {
      return Object.entries(fieldAffordances)
        .filter(([_, fa]) => fa.visible !== false && !fa.hidden && !fa.detailOnly)
        .sort(([, a], [, b]) => (a.order ?? 999) - (b.order ?? 999))
        .map(([key]) => key);
    },

    getSearchableFields() {
      return Object.entries(fieldAffordances)
        .filter(([_, fa]) => fa.searchable === true)
        .map(([key]) => key);
    },

    getFilterableFields() {
      return Object.entries(fieldAffordances)
        .filter(([_, fa]) => fa.filterable !== false)
        .map(([key, fa]) => ({ key, affordance: fa }));
    },

    getSortableFields() {
      return Object.entries(fieldAffordances)
        .filter(([_, fa]) => fa.sortable !== false && fa.sortable !== 'none')
        .map(([key, fa]) => ({ key, affordance: fa }));
    },

    getGroupableFields() {
      return Object.entries(fieldAffordances)
        .filter(([_, fa]) => fa.groupable === true)
        .map(([key, fa]) => ({ key, affordance: fa }));
    },

    getOperations(scope) {
      return operations.filter((op) => op.scope === scope);
    },

    describe() {
      return generateDescription(definition);
    },

    explain(fieldName?: string) {
      const traces = generateExplanation(schema, config, fieldAffordances, fieldName);
      // The key decision (which field identifies an item, and why) is reported for
      // the whole collection and for the id field.
      if (fieldName === undefined || fieldName === idField || key.paths.some((p) => p.split(/[.[]/)[0] === fieldName)) {
        traces.push(...key.explain());
      }
      return traces;
    },

    getContentFields() {
      return Object.entries(fieldAffordances)
        .filter(([_, fa]) => fa.storageRole === 'content')
        .map(([key]) => key);
    },

    getMetadataFields() {
      return Object.entries(fieldAffordances)
        .filter(([_, fa]) => fa.storageRole !== 'content')
        .map(([key]) => key);
    },

    hasBifurcation() {
      return Object.values(fieldAffordances).some(fa => fa.storageRole === 'content');
    },
  };

  return definition;
}

// ============================================================================
// Internals
// ============================================================================

function resolveCollectionAffordances(
  explicit?: CollectionAffordances,
): CollectionAffordances {
  const merged = { ...DEFAULT_COLLECTION_AFFORDANCES, ...explicit };
  // A view to open on, and none listed: it is the one offered.
  if (!explicit?.views && explicit?.defaultView) merged.views = [explicit.defaultView];

  // Normalize pagination
  if (merged.pagination === true) {
    merged.pagination = { ...DEFAULT_PAGINATION };
  } else if (merged.pagination && typeof merged.pagination === 'object') {
    merged.pagination = { ...DEFAULT_PAGINATION, ...merged.pagination };
  }

  // Normalize search
  if (merged.search === true) {
    merged.search = { ...DEFAULT_SEARCH };
  } else if (merged.search && typeof merged.search === 'object') {
    merged.search = { ...DEFAULT_SEARCH, ...merged.search };
  }

  return merged;
}

/** At most this many names in a warning, each list (the rest summed up as "and N more"). */
const LIST_AT_MOST = 20;
/** Warnings already printed: one per distinct message, however often a collection is defined. */
const warned = new Set<string>();

/**
 * Report the keys of `config.fields` that name no field of the schema, each with the closest
 * field name when one is a likely typo, as `mode` says: warn (once per message), throw, or say
 * nothing.
 */
function checkFieldKeys(
  schema: z.ZodObject<any>,
  fields: Partial<Record<string, unknown>> | undefined,
  mode: 'warn' | 'throw' | 'ignore',
): void {
  if (mode !== 'warn' && mode !== 'throw' && mode !== 'ignore') throw new Error(`defineCollection: unknownFields is 'warn', 'throw' or 'ignore', not ${JSON.stringify(mode)}`);
  if (!fields || mode === 'ignore') return;
  const names = Object.keys(schema.shape as Record<string, unknown>);
  const known = new Set(names);
  const unknown = Object.keys(fields).filter((key) => !known.has(key));
  if (!unknown.length) return;
  const list = (items: string[]) => items.length > LIST_AT_MOST ? `${items.slice(0, LIST_AT_MOST).join(', ')} and ${items.length - LIST_AT_MOST} more` : items.join(', ');
  const describe = (key: string, i: number) => {
    const head = key.split('.')[0];
    if (key.includes('.') && known.has(head)) return `'${key}' (config.fields is top-level only: set it on the '${head}' field's own schema)`;
    const near = i < LIST_AT_MOST ? closestName(key, names) : undefined;
    return near ? `'${key}' (did you mean '${near}'?)` : `'${key}'`;
  };
  const message = `defineCollection: config.fields names ${unknown.length === 1 ? 'a field' : 'fields'} the schema does not have: ${list(unknown.map(describe))}. ${unknown.length === 1 ? 'Its settings do' : 'Their settings do'} nothing. Fields: ${list(names)}.`;
  if (mode === 'throw') throw new Error(message);
  if (warned.has(message)) return;
  warned.add(message);
  console.warn(`${message} (unknownFields: 'throw' refuses it, 'ignore' silences this.)`);
}

/**
 * The one name in `names` nearest to `key` (case ignored) when it is a likely typo: at most a
 * third of the key's letters off, never for a key under three letters, and never on a tie.
 */
function closestName(key: string, names: readonly string[]): string | undefined {
  const MIN_LENGTH = 3;
  const MAX_LENGTH = 64;
  if (key.length < MIN_LENGTH || key.length > MAX_LENGTH) return undefined;
  const limit = Math.floor(key.length / 3);
  const lower = key.toLowerCase();
  // Edits, with two swapped letters counted as one (optimal string alignment), on three rows.
  const distance = (a: string, b: string): number => {
    let before: number[] = [];
    let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
    for (let i = 1; i <= a.length; i++) {
      const row = [i];
      for (let j = 1; j <= b.length; j++) {
        row[j] = Math.min(prev[j] + 1, row[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
        if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) row[j] = Math.min(row[j], before[j - 2] + 1);
      }
      before = prev;
      prev = row;
    }
    return prev[b.length];
  };
  let best: string | undefined;
  let bestD = Infinity;
  let tie = false;
  for (const name of names) {
    if (Math.abs(name.length - key.length) > limit) continue; // too far apart in length to be a typo
    const d = distance(lower, name.toLowerCase());
    if (d < bestD) [best, bestD, tie] = [name, d, false];
    else if (d === bestD) tie = true;
  }
  return best !== undefined && !tie && bestD <= limit ? best : undefined;
}

function resolveAllFieldAffordances(
  schema: z.ZodObject<any>,
  explicit?: Partial<Record<string, Partial<FieldAffordance>>>,
): Record<string, ResolvedFieldAffordance> {
  const shape = schema.shape as Record<string, z.ZodType>;
  const result: Record<string, ResolvedFieldAffordance> = {};

  for (const [key, fieldSchema] of Object.entries(shape)) {
    // Layer 5: Affordance registry (survives .optional()/.nullable() wrapping)
    // A layer that makes the field content without a word on `sticky` makes it start over.
    const registryOverrides = contentStartsOver(defaultRegistry.get(fieldSchema) ?? {});

    // Layer 6: Explicit config overrides
    const explicitOverrides = contentStartsOver(explicit?.[key] ?? {});

    // Layers 1-4: Infer defaults from type + name + meta, then layer 5 and 6 on top.
    const layered = (resolved?: Pick<FieldAffordance, 'choices'>) =>
      ({ ...inferFieldAffordances(key, fieldSchema, resolved), ...registryOverrides, ...explicitOverrides });
    const declared = layered();
    // Curated choices (from any layer) are checked here, even on an enum: each must be a value
    // the schema accepts. When they make the field a closed choice, its layer-1 defaults are a
    // closed choice's (a select filter, not a range), still under .meta(), registry and config.
    const choices = checkChoices(key, fieldSchema, declared.choices);
    const merged = choices?.length ? layered({ choices }) : declared;

    // Build a fully-resolved affordance: title, zodType, and zodDef are always
    // populated; storageRole defaults to 'metadata' so testers like
    // `storageRoleIs('content')` can compare without an undefined check.
    // The boolean affordances (sortable, filterable, ...) come from
    // inferFieldAffordances, which always returns them set.
    result[key] = {
      ...merged,
      title: merged.title ?? humanizeFieldName(key),
      zodType: getZodBaseType(fieldSchema),
      choice: getChoiceArity(fieldSchema, merged),
      zodDef: (fieldSchema as { _zod?: { def?: unknown } })._zod?.def,
      storageRole: merged.storageRole ?? 'metadata',
    } as ResolvedFieldAffordance;
  }

  return result;
}

/**
 * Check every declared `history` (its shape, via `resolveFieldHistory`) and refuse it on a field
 * that is, or holds, a secret (`secretPaths`). Secrets are inspected only when some field asks
 * for history, so a collection without history never pays for (or fails on) the inspection.
 */
function checkFieldHistory(schema: z.ZodObject<any>, fieldAffordances: Record<string, ResolvedFieldAffordance>): void {
  const withHistory = Object.entries(fieldAffordances).filter(([, fa]) => fa.history !== undefined && fa.history !== false);
  if (!withHistory.length) return;
  let paths: SecretPath[];
  try {
    paths = secretPaths(schema);
  } catch (err) {
    throw new Error(`defineCollection: cannot check history fields against secrets: ${(err as Error).message}`, { cause: err });
  }
  for (const [key, fa] of withHistory) {
    try {
      resolveFieldHistory(key, fa.history);
    } catch (err) {
      throw new Error(`defineCollection: ${(err as Error).message}`, { cause: err });
    }
    try {
      checkHistoryText(key, String(fa.zodType), fa.choice === 'single' || fa.choice === 'multi');
    } catch (err) {
      throw new Error(`defineCollection: ${(err as Error).message}`, { cause: err });
    }
    if (paths.some((p) => p.length === 0 || String(p[0]) === key)) {
      throw new Error(
        `defineCollection: field "${key}" is or holds a secret, so it cannot have history (it would store the secret). Remove its history setting.`,
      );
    }
  }
}

/** Detect the label field from schema + affordances. */
function detectLabelField(
  schema: z.ZodObject<any>,
  fieldAffordances: Record<string, ResolvedFieldAffordance>,
  idField: string,
): string {
  // Check for summaryField flag
  for (const [key, fa] of Object.entries(fieldAffordances)) {
    if (fa.summaryField) return key;
  }

  // Common label field names
  const labelNames = ['name', 'title', 'label', 'displayName', 'display_name', 'username'];
  for (const name of labelNames) {
    if (name in fieldAffordances && fieldAffordances[name].readable !== false) return name;
  }

  // First string field that's not an ID, nor a secret
  for (const [key, fa] of Object.entries(fieldAffordances)) {
    if (fa.zodType === 'string' && fa.editable !== false && fa.readable !== false) return key;
  }

  // Whatever may be read; the id when nothing else may
  return Object.keys(fieldAffordances).find((key) => fieldAffordances[key].readable !== false) ?? idField;
}

/** Generate a human-readable description of the collection's affordances. */
function generateDescription(def: CollectionDefinition<any>): string {
  const lines: string[] = [];

  // Collection info
  const fieldCount = Object.keys(def.fieldAffordances).length;
  lines.push(`Collection with ${fieldCount} fields (ID: ${def.idField}, Label: ${def.labelField})`);
  lines.push('');

  // CRUD
  const crud: string[] = [];
  if (def.affordances.create) crud.push('Create');
  if (def.affordances.read) crud.push('Read');
  if (def.affordances.update) crud.push('Update');
  if (def.affordances.delete) crud.push(def.affordances.trash ? 'Delete (Move to Trash)' : 'Delete');
  lines.push(`CRUD: ${crud.join(', ')}`);

  // Bulk operations
  const bulk: string[] = [];
  if (def.affordances.bulkDelete) bulk.push('Bulk Delete');
  if (def.affordances.bulkEdit) bulk.push('Bulk Edit');
  if (bulk.length) lines.push(`Bulk: ${bulk.join(', ')}`);

  // Search
  if (def.affordances.search) {
    const searchFields = def.getSearchableFields();
    lines.push(`Search: Yes (fields: ${searchFields.join(', ')})`);
  }

  // Pagination
  if (def.affordances.pagination && typeof def.affordances.pagination === 'object') {
    lines.push(`Pagination: ${def.affordances.pagination.style} (default: ${def.affordances.pagination.defaultPageSize})`);
  }

  lines.push('');
  lines.push('Fields:');

  // Per-field summary
  for (const [key, fa] of Object.entries(def.fieldAffordances)) {
    const caps: string[] = [];
    if (fa.sortable && fa.sortable !== 'none') caps.push(`sort:${fa.sortable}`);
    if (fa.filterable) caps.push(`filter:${fa.filterable}`);
    if (fa.searchable) caps.push('search');
    if (fa.groupable) caps.push('group');
    if (fa.editable) caps.push('edit');
    if (fa.inlineEditable) caps.push('inline-edit');
    if (!fa.visible || fa.hidden) caps.push('HIDDEN');
    if (fa.detailOnly) caps.push('detail-only');
    if (fa.storageRole === 'content') caps.push('CONTENT');

    lines.push(`  ${key} (${fa.zodType}): ${caps.join(', ') || 'display-only'}`);
  }

  // Operations
  if (def.operations.length > 0) {
    lines.push('');
    lines.push('Custom Operations:');
    for (const op of def.operations) {
      lines.push(`  ${op.name} [${op.scope}]: ${op.label}${op.undoable ? ' (undoable)' : ''}`);
    }
  }

  return lines.join('\n');
}

/** Generate explain traces showing how affordances were inferred, layer by layer. */
function generateExplanation(
  schema: z.ZodObject<any>,
  config: CollectionConfig | undefined,
  resolved: Record<string, ResolvedFieldAffordance>,
  fieldName?: string,
): InferenceTrace[] {
  const shape = schema.shape as Record<string, z.ZodType>;
  const fieldsToExplain = fieldName ? [fieldName] : Object.keys(resolved);
  const allTraces: InferenceTrace[] = [];

  for (const key of fieldsToExplain) {
    const fieldSchema = shape[key];
    if (!fieldSchema) continue;

    const explicitOverrides = config?.fields?.[key as keyof typeof config.fields] ?? {};

    // Get layer-by-layer traces from the inference engine (including registry)
    const { traces } = inferFieldAffordancesWithTrace(key, fieldSchema, defaultRegistry, resolved[key]);

    // Augment with config override layer (Layer 6)
    for (const trace of traces) {
      const configValue = (explicitOverrides as any)[trace.affordance];
      if (configValue !== undefined) {
        trace.layers.push({
          layer: 'config',
          value: configValue,
          reason: `explicit override in CollectionConfig.fields.${key}`,
        });
        trace.finalValue = configValue;
      }
    }

    // Also add traces for config-only overrides (props not in inference traces)
    const tracedProps = new Set(traces.map(t => t.affordance));
    for (const [prop, value] of Object.entries(explicitOverrides)) {
      if (!tracedProps.has(prop) && value !== undefined) {
        allTraces.push({
          field: key,
          affordance: prop,
          finalValue: value,
          layers: [{
            layer: 'config',
            value,
            reason: `explicit override in CollectionConfig.fields.${key}`,
          }],
        });
      }
    }

    allTraces.push(...traces);
  }

  return allTraces;
}
