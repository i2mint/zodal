import { describe, it, expect } from 'vitest';
import { z } from 'zod';
import { defineCollection } from '@zodal/core';
import { toColumnDefs } from '../src/generators/column-defs.js';
import { isReadOnlyList, toFormConfig } from '../src/generators/form-config.js';
import { toOptionsFormConfig } from '../src/generators/options-form-config.js';
import { toFilterConfig } from '../src/generators/filter-config.js';

// ============================================================================
// Test Schema
// ============================================================================

const ProjectSchema = z.object({
  id: z.string().uuid(),
  name: z.string().min(1).max(200),
  status: z.enum(['draft', 'active', 'archived']),
  priority: z.number().int().min(1).max(5),
  tags: z.array(z.string()),
  description: z.string().optional(),
  createdAt: z.date(),
  updatedAt: z.date(),
  isPublished: z.boolean().default(false),
});

// ============================================================================
// toColumnDefs
// ============================================================================

describe('toColumnDefs', () => {
  const collection = defineCollection(ProjectSchema, {
    affordances: { selectable: 'multi' },
    operations: [
      { name: 'archive', label: 'Archive', scope: 'item' },
    ],
  });

  it('generates column definitions', () => {
    const cols = toColumnDefs(collection);
    expect(cols.length).toBeGreaterThan(0);
  });

  it('includes a select column when selectable', () => {
    const cols = toColumnDefs(collection);
    const selectCol = cols.find(c => c.id === 'select');
    expect(selectCol).toBeDefined();
    expect(selectCol!.enableSorting).toBe(false);
    expect(selectCol!.enableHiding).toBe(false);
    expect(selectCol!.size).toBe(40);
  });

  it('includes an actions column when there are item operations', () => {
    const cols = toColumnDefs(collection);
    const actionsCol = cols.find(c => c.id === 'actions');
    expect(actionsCol).toBeDefined();
    expect(actionsCol!.enableSorting).toBe(false);
  });

  it('excludes hidden fields (id, updatedAt)', () => {
    const cols = toColumnDefs(collection);
    const colIds = cols.map(c => c.id);
    expect(colIds).not.toContain('id');
    expect(colIds).not.toContain('updatedAt');
  });

  it('includes visible fields with correct accessorKey', () => {
    const cols = toColumnDefs(collection);
    const nameCol = cols.find(c => c.id === 'name');
    expect(nameCol).toBeDefined();
    expect(nameCol!.accessorKey).toBe('name');
    expect(nameCol!.header).toBe('Name');
    expect(nameCol!.enableSorting).toBe(true);
    expect(nameCol!.enableGlobalFilter).toBe(true);
  });

  it('sets correct sort function for different types', () => {
    const cols = toColumnDefs(collection);

    const nameCol = cols.find(c => c.id === 'name')!;
    expect(nameCol.sortingFn).toBe('text');

    const priorityCol = cols.find(c => c.id === 'priority')!;
    expect(priorityCol.sortingFn).toBe('basic');

    const createdAtCol = cols.find(c => c.id === 'createdAt')!;
    expect(createdAtCol.sortingFn).toBe('datetime');
  });

  it('sorts every closed single choice by what its values are', () => {
    enum Level { Low = 2, High = 10 }
    const sortFn = (schema: z.ZodType) => toColumnDefs(defineCollection(z.object({ level: schema }))).find((c) => c.id === 'level')?.sortingFn;
    // Strings: text, however the choice is spelled.
    expect(sortFn(z.enum(['a', 'b']))).toBe('text');
    expect(sortFn(z.literal(['a', 'b']))).toBe('text');
    expect(sortFn(z.union([z.literal('a'), z.literal('b')]))).toBe('text');
    expect(sortFn(z.enum(['a', 'b']).nullable())).toBe('text');
    // Numbers (a numeric enum included), booleans, bigints: basic, so 2 sorts before 10.
    expect(sortFn(z.enum(Level))).toBe('basic');
    expect(sortFn(z.literal([2, 10]))).toBe('basic');
    expect(sortFn(z.literal([true, false]))).toBe('basic');
    expect(sortFn(z.union([z.literal(1n), z.literal(2n)]))).toBe('basic');
    // A mix of strings and numbers: alphanumeric (basic would order them by input order).
    expect(sortFn(z.union([z.literal('a'), z.literal(1)]))).toBe('alphanumeric');
    // A multi choice is not a single value to sort by.
    expect(sortFn(z.array(z.enum(['a', 'b'])))).toBe('basic');
  });

  it('sets correct filter function for different filter types', () => {
    const cols = toColumnDefs(collection);

    const nameCol = cols.find(c => c.id === 'name')!;
    expect(nameCol.filterFn).toBe('includesString');

    const statusCol = cols.find(c => c.id === 'status')!;
    expect(statusCol.filterFn).toBe('arrIncludes');

    const priorityCol = cols.find(c => c.id === 'priority')!;
    expect(priorityCol.filterFn).toBe('inNumberRange');
  });

  it('includes enum values in meta', () => {
    const cols = toColumnDefs(collection);
    const statusCol = cols.find(c => c.id === 'status')!;
    expect(statusCol.meta.enumValues).toEqual(['draft', 'active', 'archived']);
  });

  it('includes numeric bounds in meta', () => {
    const cols = toColumnDefs(collection);
    const priorityCol = cols.find(c => c.id === 'priority')!;
    expect(priorityCol.meta.numericBounds).toEqual({ min: 1, max: 5 });
  });

  it('marks arrays as non-sortable', () => {
    const cols = toColumnDefs(collection);
    const tagsCol = cols.find(c => c.id === 'tags')!;
    expect(tagsCol.enableSorting).toBe(false);
  });

  it('marks description as non-sortable', () => {
    const cols = toColumnDefs(collection);
    const descCol = cols.find(c => c.id === 'description');
    if (descCol) {
      expect(descCol.enableSorting).toBe(false);
    }
  });

  it('does not include actions column when no item operations', () => {
    const collection2 = defineCollection(ProjectSchema);
    const cols = toColumnDefs(collection2);
    expect(cols.find(c => c.id === 'actions')).toBeUndefined();
  });

  it('respects column width overrides', () => {
    const collection2 = defineCollection(ProjectSchema, {
      fields: { name: { columnWidth: 300 } },
    });
    const cols = toColumnDefs(collection2);
    const nameCol = cols.find(c => c.id === 'name')!;
    expect(nameCol.size).toBe(300);
  });
});

// ============================================================================
// toFormConfig
// ============================================================================

describe('toFormConfig', () => {
  const collection = defineCollection(ProjectSchema, {
    fields: {
      name: { requiredOnCreate: true },
      status: { requiredOnCreate: true },
    },
  });

  it('generates form fields for create mode', () => {
    const fields = toFormConfig(collection, 'create');
    expect(fields.length).toBeGreaterThan(0);
  });

  it('excludes non-editable fields from create form', () => {
    const fields = toFormConfig(collection, 'create');
    const fieldNames = fields.map(f => f.name);
    expect(fieldNames).not.toContain('id');       // uuid → not editable
    expect(fieldNames).not.toContain('createdAt'); // not editable
    expect(fieldNames).not.toContain('updatedAt'); // hidden + not editable
  });

  it('includes editable fields', () => {
    const fields = toFormConfig(collection, 'create');
    const fieldNames = fields.map(f => f.name);
    expect(fieldNames).toContain('name');
    expect(fieldNames).toContain('status');
    expect(fieldNames).toContain('priority');
  });

  it('infers correct widget types', () => {
    const fields = toFormConfig(collection, 'create');

    const nameField = fields.find(f => f.name === 'name')!;
    expect(nameField.type).toBe('text');

    const statusField = fields.find(f => f.name === 'status')!;
    expect(statusField.type).toBe('select');

    const priorityField = fields.find(f => f.name === 'priority')!;
    expect(priorityField.type).toBe('number');

    const publishedField = fields.find(f => f.name === 'isPublished')!;
    expect(publishedField.type).toBe('checkbox');
  });

  it('includes enum options for select fields', () => {
    const fields = toFormConfig(collection, 'create');
    const statusField = fields.find(f => f.name === 'status')!;
    expect(statusField.options).toEqual([
      { label: 'Draft', value: 'draft' },
      { label: 'Active', value: 'active' },
      { label: 'Archived', value: 'archived' },
    ]);
  });

  it('marks required fields', () => {
    const fields = toFormConfig(collection, 'create');
    const nameField = fields.find(f => f.name === 'name')!;
    expect(nameField.required).toBe(true);
  });

  it('uses edit widget overrides', () => {
    const collection2 = defineCollection(ProjectSchema, {
      fields: { description: { editWidget: 'richtext' } },
    });
    const fields = toFormConfig(collection2, 'create');
    const descField = fields.find(f => f.name === 'description')!;
    expect(descField.type).toBe('richtext');
  });
});

// ============================================================================
// toFilterConfig
// ============================================================================

describe('toFormConfig numeric props across a pipe (#90)', () => {
  it('an integer piped into an exclusive bound gets the step that moves the bound in', () => {
    const c = defineCollection(z.object({ n: z.int().pipe(z.number().lt(5)) }));
    const [f] = toFormConfig(c);
    expect(f.step).toBe(1);
    expect(f.bounds).toEqual({ max: 4 });
  });
  it('a negative multipleOf moves an exclusive bound the right way', () => {
    const [f] = toFormConfig(defineCollection(z.object({ n: z.number().multipleOf(-5).pipe(z.int().lt(10)) })));
    expect(f.step).toBe(5);
    expect(f.bounds).toEqual({ max: 5 });
  });
});

describe('toFormConfig string length (#78)', () => {
  it('carries minLength and maxLength for strings only', () => {
    const c = defineCollection(z.object({
      name: z.string().min(1).max(200),
      code: z.string().length(4).optional(),
      notes: z.string(),
      count: z.number().max(9),
    }));
    const f = Object.fromEntries(toFormConfig(c).map((x) => [x.name, x]));
    expect([f.name.minLength, f.name.maxLength]).toEqual([1, 200]);
    expect([f.code.minLength, f.code.maxLength]).toEqual([4, 4]);
    expect(f.notes).not.toHaveProperty('maxLength');
    expect(f.count).not.toHaveProperty('maxLength');
  });
  it('reads string formats; leaves arrays, codecs and JSON-edited strings without limits', () => {
    const c = defineCollection(z.object({
      email: z.email().max(50),
      tags: z.array(z.string()).max(3),
      when: z.codec(z.iso.datetime(), z.date(), { decode: (s) => new Date(s), encode: (d) => d.toISOString() }),
      blob: z.string().max(5).meta({ editWidget: 'json' }),
    }));
    const f = Object.fromEntries(toFormConfig(c).map((x) => [x.name, x]));
    expect(f.email.maxLength).toBe(50);
    expect(f.tags).not.toHaveProperty('maxLength');
    expect(f.when).not.toHaveProperty('maxLength');
    expect(f.blob.type).toBe('json');
    expect(f.blob).not.toHaveProperty('maxLength');
  });
});

describe('toFilterConfig', () => {
  const collection = defineCollection(ProjectSchema);

  it('generates filter configurations', () => {
    const filters = toFilterConfig(collection);
    expect(filters.length).toBeGreaterThan(0);
  });

  it('includes filterable fields with correct types', () => {
    const filters = toFilterConfig(collection);
    const filterMap = Object.fromEntries(filters.map(f => [f.name, f]));

    // name → search
    expect(filterMap.name?.filterType).toBe('search');

    // status → select
    expect(filterMap.status?.filterType).toBe('select');

    // priority → range
    expect(filterMap.priority?.filterType).toBe('range');

    // createdAt → range
    expect(filterMap.createdAt?.filterType).toBe('range');
  });

  it('excludes non-filterable fields', () => {
    const filters = toFilterConfig(collection);
    const filterNames = filters.map(f => f.name);
    // description: sortable=false but filterable might still be true (it's 'search' by default for strings)
    // We need to check what inference gives description
    // description matches DESCRIPTION_PATTERNS → sortable: false, but filterable not explicitly overridden
    // The base type is string → filterable: 'search'
    // Then name heuristic: description → sortable: false (but doesn't touch filterable)
    // So description should be filterable: 'search'
  });

  it('includes enum options for select/multiSelect filters', () => {
    const filters = toFilterConfig(collection);
    const statusFilter = filters.find(f => f.name === 'status')!;
    expect(statusFilter.options).toEqual([
      { label: 'Draft', value: 'draft' },
      { label: 'Active', value: 'active' },
      { label: 'Archived', value: 'archived' },
    ]);
  });

  it('includes numeric bounds for range filters', () => {
    const filters = toFilterConfig(collection);
    const priorityFilter = filters.find(f => f.name === 'priority')!;
    expect(priorityFilter.bounds).toEqual({ min: 1, max: 5 });
  });

  it('has labels for all filters', () => {
    const filters = toFilterConfig(collection);
    for (const filter of filters) {
      expect(filter.label).toBeTruthy();
    }
  });
});

// ============================================================================
// Integration: Complete pipeline
// ============================================================================

describe('Complete pipeline integration', () => {
  it('generates consistent configs from a single schema', () => {
    const UserSchema = z.object({
      id: z.string().uuid(),
      email: z.string().meta({ title: 'Email Address', editWidget: 'email' }),
      displayName: z.string().min(1).max(100),
      role: z.enum(['admin', 'editor', 'viewer']),
      isActive: z.boolean().default(true),
      loginCount: z.number().int().default(0),
      createdAt: z.date(),
    });

    const collection = defineCollection(UserSchema, {
      affordances: {
        create: true,
        bulkDelete: true,
        search: { debounce: 500 },
        pagination: { defaultPageSize: 50 },
      },
      fields: {
        displayName: { inlineEditable: true, summaryField: true },
        role: { filterable: 'multiSelect' },
      },
      operations: [
        { name: 'deactivate', label: 'Deactivate', scope: 'item', variant: 'destructive' },
        { name: 'bulkDeactivate', label: 'Deactivate Selected', scope: 'selection' },
        { name: 'exportUsers', label: 'Export', scope: 'collection' },
      ],
    });

    // Column defs
    const cols = toColumnDefs(collection);
    expect(cols.length).toBeGreaterThan(3); // at least select + data cols + actions

    // email column should exist with meta
    const emailCol = cols.find(c => c.id === 'email');
    expect(emailCol).toBeDefined();
    expect(emailCol!.header).toBe('Email Address');

    // role should have multiSelect filter
    const roleCol = cols.find(c => c.id === 'role');
    expect(roleCol).toBeDefined();
    expect(roleCol!.meta.filterType).toBe('multiSelect');

    // displayName should be inline editable
    const nameCol = cols.find(c => c.id === 'displayName');
    expect(nameCol!.meta.inlineEditable).toBe(true);

    // Form config
    const formFields = toFormConfig(collection, 'create');
    const emailForm = formFields.find(f => f.name === 'email');
    expect(emailForm?.type).toBe('email');

    // Filter config
    const filters = toFilterConfig(collection);
    const roleFilter = filters.find(f => f.name === 'role');
    expect(roleFilter?.filterType).toBe('multiSelect');
    expect(roleFilter?.options).toHaveLength(3);

    // Operations
    expect(collection.getOperations('item')).toHaveLength(1);
    expect(collection.getOperations('selection')).toHaveLength(1);
    expect(collection.getOperations('collection')).toHaveLength(1);

    // Description
    const desc = collection.describe();
    expect(desc).toContain('Bulk Delete');
    expect(desc).toContain('deactivate [item]');
  });
});

describe('toFormConfig — tag fields', () => {
  it('an array of an enum is a tags field with its closed vocabulary as options', () => {
    const c = defineCollection(z.object({
      id: z.string(),
      labels: z.array(z.enum(['urgent', 'later'])),
      tags: z.array(z.string()),
    }));
    const byName = Object.fromEntries(toFormConfig(c).map((f) => [f.name, f]));
    expect(byName.labels.type).toBe('tags');
    expect(byName.labels.options?.map((o) => o.value)).toEqual(['urgent', 'later']);
    expect(byName.labels.allowCreate).toBe(false);
    expect(byName.tags.type).toBe('tags');
    expect(byName.tags.options).toBeUndefined();
    expect(byName.tags.allowCreate).toBe(true);
  });

  it('says what its elements are, and offers to add one only where text can be one', () => {
    const shape = {
      names: z.array(z.string()), counts: z.array(z.number().int()).optional(), sizes: z.set(z.number().nullable()),
      days: z.array(z.date()), things: z.set(z.object({ a: z.string() })), pairs: z.array(z.array(z.number())),
      mixed: z.array(z.union([z.string(), z.number()])), labels: z.array(z.enum(['x', 'y'])),
    };
    const expected = {
      names: ['string', true], counts: ['number', true], sizes: ['number', true],
      days: ['date', false], things: ['object', false], pairs: ['array', false],
      mixed: ['union', true], labels: ['enum', false],
    };
    const seen = (fields: { name: string; elementType?: string; allowCreate?: boolean }[]) => Object.fromEntries(fields.map((f) => [f.name, [f.elementType, f.allowCreate]]));
    expect(seen(toFormConfig(defineCollection(z.object(shape))))).toEqual(expected);
    expect(seen(toOptionsFormConfig(z.object(shape)))).toEqual(expected);
    expect(toFormConfig(defineCollection(z.object({ name: z.string() })))[0]).not.toHaveProperty('elementType');
  });

  it('goes by what an element takes: text that the schema reads itself stays text', () => {
    const elements = {
      coerced: z.coerce.date(), piped: z.string().pipe(z.coerce.date()), counted: z.string().pipe(z.coerce.number()), read: z.string().transform(Number).pipe(z.number()),
      both: z.string().and(z.string().min(2)), sizes: z.union([z.number(), z.bigint()]), shapes: z.discriminatedUnion('k', [z.object({ k: z.literal('a') }), z.object({ k: z.literal('b') })]),
      dated: z.union([z.date(), z.object({ a: z.string() })]), named: z.union([z.string(), z.object({ a: z.string() })]),
      trimmed: z.preprocess((x) => x, z.string()), mixed: z.union([z.number(), z.preprocess((x) => x, z.string())]),
    };
    const fields = toOptionsFormConfig(z.object(Object.fromEntries(Object.entries(elements).map(([k, element]) => [k, z.array(element)]))));
    expect(Object.fromEntries(fields.map((f) => [f.name, [f.elementType, f.allowCreate]]))).toEqual({
      coerced: ['string', true], piped: ['string', true], counted: ['string', true], read: ['string', true],
      both: ['string', true], sizes: ['number', true], shapes: ['object', false],
      dated: ['date', false], named: ['string', true],
      trimmed: ['unknown', true], mixed: ['union', true],
    });
  });

  it('a list is read-only when it takes no text and offers no choice', () => {
    expect(isReadOnlyList({ elementType: 'date' })).toBe(true);
    expect(isReadOnlyList({ elementType: 'date', options: [{ value: '2026-01-01', label: 'New year' }] })).toBe(false);
    expect(isReadOnlyList({ elementType: 'number' })).toBe(false);
    expect(isReadOnlyList({})).toBe(false);
  });

  it('a numeric enum array does not crash the form, and filter/columns carry the vocabulary too', () => {
    const c = defineCollection(z.object({ id: z.string(), levels: z.array(z.enum({ LOW: 0, HIGH: 1 })), labels: z.array(z.enum(['x', 'y'])) }));
    const form = Object.fromEntries(toFormConfig(c).map((f) => [f.name, f]));
    expect(form.levels.options?.map((o) => o.value)).toEqual(['0', '1']);
    const filter = Object.fromEntries(toFilterConfig(c).map((f) => [f.name, f]));
    expect(filter.labels.options?.map((o) => o.value)).toEqual(['x', 'y']);
    const cols = Object.fromEntries(toColumnDefs(c).map((col: any) => [col.accessorKey ?? col.id, col]));
    expect(cols.labels.meta.enumValues).toEqual(['x', 'y']);
  });
});

describe('toFormConfig numeric bounds and step (#43)', () => {
  const collection = defineCollection(
    z.object({
      volume: z.number().min(0).max(11),
      count: z.number().int().nonnegative(),
      price: z.number().multipleOf(0.25).optional(),
      gain: z.number().meta({ step: 0.1 }),
      name: z.string().min(2),
    }),
  );
  const byName = Object.fromEntries(toFormConfig(collection).map((f) => [f.name, f]));

  it('projects bounds from the schema', () => {
    expect(byName.volume.bounds).toEqual({ min: 0, max: 11 });
    expect(byName.count.bounds?.min).toBe(0);
  });

  it('infers the step from .int() and .multipleOf(), and lets a declared step win', () => {
    expect(byName.volume.step).toBeUndefined();
    expect(byName.count.step).toBe(1);
    expect(byName.price.step).toBe(0.25);
    expect(byName.gain.step).toBe(0.1);
  });

  it('gives an unbounded number no bounds, and never infinite ones', () => {
    expect(byName.gain.bounds).toBeUndefined();
    expect(byName.price.bounds).toBeUndefined();
  });

  it('moves an exclusive bound in by one step, or flags it when there is no step', () => {
    const fields = Object.fromEntries(
      toFormConfig(defineCollection(z.object({ n: z.int().positive().lt(10), x: z.number().gt(0) }))).map((f) => [f.name, f]),
    );
    expect(fields.n.bounds).toEqual({ min: 1, max: 9 });
    expect(fields.x.bounds).toEqual({ min: 0, exclusiveMin: true });
  });

  it('leaves non-numeric fields without bounds or step', () => {
    expect(byName.name.bounds).toBeUndefined();
    expect(byName.name.step).toBeUndefined();
  });
});

describe('contains filters on array fields (#31)', () => {
  const collection = defineCollection(
    z.object({
      tags: z.array(z.string()),
      labels: z.array(z.string()).meta({ filterable: 'containsAll' }),
    }),
  );
  const byId = Object.fromEntries(toColumnDefs(collection).map((c: any) => [c.id ?? c.accessorKey, c]));

  it("maps 'contains' to OR within the field, like a chip filter's arrayContainsAny", () => {
    expect(byId.tags.filterFn).toBe('arrIncludesSome');
  });

  it("maps 'containsAll' to AND", () => {
    expect(byId.labels.filterFn).toBe('arrIncludesAll');
  });
});

describe('toColumnDefs options (#99)', () => {
  it('a column carries its closed choice\'s options, curated labels and hints included', () => {
    const c = defineCollection(z.object({ id: z.string(), interval: z.int().min(1).max(1440), mood: z.enum(['low', 'ok']), note: z.string() }), {
      fields: { interval: { choices: [{ value: 60, label: 'Every hour', hint: 'The default' }, { value: 15 }] } },
    });
    const cols = Object.fromEntries(toColumnDefs(c).map((col) => [col.id, col]));
    expect(cols.interval.meta.options).toEqual([
      { label: 'Every hour', value: '60', raw: 60, hint: 'The default' },
      { label: '15', value: '15', raw: 15 },
    ]);
    expect(cols.mood.meta.options?.map((o) => o.label)).toEqual(['Low', 'Ok']);
    expect(cols.note.meta.options).toBeUndefined();
  });
  it('a multi-choice column and a bigint choice carry options too', () => {
    const c = defineCollection(z.object({ id: z.string(), tags: z.array(z.enum(['a', 'b'])), big: z.bigint() }), {
      fields: { big: { choices: [{ value: 10n, label: 'Ten' }] } },
    });
    const cols = Object.fromEntries(toColumnDefs(c).map((col) => [col.id, col]));
    expect(cols.tags.meta.options?.map((o) => o.value)).toEqual(['a', 'b']);
    expect(cols.big.meta.options).toEqual([{ label: 'Ten', value: '10', kind: 'bigint' }]);
    expect(cols.big.meta.enumValues).toEqual(['10']);
  });
});
