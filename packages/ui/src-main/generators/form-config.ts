/**
 * Form Configuration Generator.
 *
 * Produces form field configs for create/edit forms.
 * Headless — produces data, not React components.
 */

import { z } from 'zod';
import type { ChoiceData, CollectionDefinition, FieldAffordance, FieldChoice, NumericBounds, ResolvedFieldHistory, WidgetOptions } from '@zodal/core';
import { getDateBounds, getFieldChoices, getStringFormat, getNumericBounds, getNumericStep, getStringLength, holdsSecretName, holdsSecretPair, inferSticky, inspectSecrets, isMarkedPublic, isMarkedSecret, isSecretName, peelZodWrapper, resolveFieldHistory, unwrapZodSchema, zodPipeKind } from '@zodal/core';
import type { ChoiceArity } from '@zodal/core';

export interface FormFieldConfig {
  /** Field key. */
  name: string;
  /** Display label. */
  label: string;
  /** Input widget type. */
  type: string;
  /** Whether this field is required. */
  required: boolean;
  /** Whether this field is disabled (read-only). */
  disabled: boolean;
  /** Whether this field is hidden. */
  hidden: boolean;
  /** Placeholder text. */
  placeholder?: string;
  /** Help text. */
  helpText?: string;
  /** Default value. */
  defaultValue?: unknown;
  /** Options for select/multiselect fields, and the allowed values of a closed tag vocabulary. */
  options?: VocabularyOption[];
  /** For a `'tags'` field: may the user add values not in `options`? (False when the vocabulary is closed, or when no text is one of its elements: see `elementType`.) */
  allowCreate?: boolean;
  /**
   * Of an array or set: the Zod type that a typed element has to be (`'number'`, `'date'`, `'object'`, ...); `'string'`
   * where the element makes itself from text (`z.coerce.date()`). Pass it to `resolveDraft` and `resolveChoice`, which
   * read text by it, and show the field read-only where `isReadOnlyList(config)`.
   */
  elementType?: string;
  /** Display order. */
  order: number;
  /** Zod type for the underlying schema. */
  zodType: string;
  /** Whether this field accepts file/content uploads. */
  isContentField?: boolean;
  /** Accepted MIME types for file upload. */
  acceptMimeTypes?: string[];
  /** Max file size in bytes. */
  maxSize?: number;
  /**
   * A numeric field's bounds (from `.min()` / `.max()` and friends), or a date field's in epoch
   * milliseconds (`new Date(bounds.min)` is the earliest date). An exclusive bound
   * (`.positive()`, `.lt()`) is moved in by one `step` when there is one; otherwise it
   * keeps its `exclusiveMin` / `exclusiveMax` flag for the renderer.
   */
  bounds?: NumericBounds;
  /** A numeric field's increment: a declared `step` affordance, else `.multipleOf()`, else `1` for an integer. */
  step?: number;
  /** A string field's fewest characters (`.min()`, `.length()`, `.nonempty()`), for the input's `minLength`. */
  minLength?: number;
  /** A string field's most characters (`.max()`, `.length()`), for the input's `maxLength`. */
  maxLength?: number;
  /** The field's `editWidgetOptions` affordance: the widget's own options, a shallow copy per config. */
  editWidgetOptions?: Readonly<WidgetOptions>;
  /** Keeps its value when the form starts a new item (the resolved `sticky` affordance; see `startNewItem`). */
  sticky: boolean;
  /** The resolved history settings, or absent when the field has no history (see `RendererContext.history`). */
  history?: ResolvedFieldHistory;
}

/** The Zod types whose values are plain numbers (a bigint is not: `Number()` would round it). */
export const NUMERIC_TYPES: ReadonlySet<string> = new Set(['number', 'int', 'float']);

/** The `bounds` and `step` of a numeric field, the `bounds` of a date field (epoch ms); none for any other type. `step` overrides the inferred step. */
export function numericFieldProps(
  zodType: string,
  schema: z.ZodType,
  step?: number,
): Pick<FormFieldConfig, 'bounds' | 'step'> {
  if (zodType === 'date') {
    const bounds = getDateBounds(schema);
    return Object.keys(bounds).length ? { bounds } : {};
  }
  if (!NUMERIC_TYPES.has(zodType)) return {};
  const declared = step !== undefined && Number.isFinite(step) && step > 0 ? step : undefined;
  const inferredStep = declared ?? getNumericStep(schema);
  const bounds = getNumericBounds(schema);
  if (inferredStep !== undefined) {
    if (bounds.exclusiveMin && bounds.min !== undefined) {
      bounds.min += inferredStep;
      delete bounds.exclusiveMin;
    }
    if (bounds.exclusiveMax && bounds.max !== undefined) {
      bounds.max -= inferredStep;
      delete bounds.exclusiveMax;
    }
  }
  return {
    ...(Object.keys(bounds).length ? { bounds } : {}),
    ...(inferredStep !== undefined ? { step: inferredStep } : {}),
  };
}

/**
 * The `minLength` and `maxLength` of a string field (none for any other type, or when the
 * widget edits it as JSON text, where quotes and escapes would make the limits wrong).
 */
export function stringFieldProps(schema: z.ZodType, widget: string): Pick<FormFieldConfig, 'minLength' | 'maxLength'> {
  return widget === 'json' ? {} : getStringLength(schema);
}

/** The Zod types of an element that text can be typed for, besides those with a closed vocabulary (see `resolveDraft`). */
const TYPED_ELEMENTS: ReadonlySet<string> = new Set([
  ...NUMERIC_TYPES, 'string', 'bigint', 'boolean', 'enum', 'literal', 'template_literal',
  'union', 'any', 'unknown', 'custom', // which of its types a text is cannot be told: it stays text
]);

/** Can an element of this type be typed as text? Not a date, an object, a list. Unknown (`undefined`): yes. */
export function isTypedElement(elementType: string | undefined): boolean {
  return elementType === undefined || TYPED_ELEMENTS.has(elementType);
}

/** Is this the field of a list that a tag input cannot edit: no text is one of its elements, and there is nothing to choose? */
export function isReadOnlyList(config: Pick<FormFieldConfig, 'options' | 'elementType'>): boolean {
  return !config.options && !isTypedElement(config.elementType);
}

/** Layers of wrappers and unions in an element that are looked through (a schema may lead to itself). */
const MAX_ELEMENT_DEPTH = 12;

/** The type a value has to be to go in: what `z.coerce.date()` or `z.string().pipe(...)` takes is text. A codec's is its output side, which a form edits. */
function inputTypeOf(schema: z.ZodType, depth = 0): string {
  const def = (schema as any)?._zod?.def;
  if (!def || depth > MAX_ELEMENT_DEPTH) return 'unknown';
  if (def.coerce && def.type === 'date') return 'string';
  if (def.type === 'transform') return 'unknown'; // `z.preprocess`: a function takes it, which says nothing of its type
  if (zodPipeKind(schema) === 'plain') return inputTypeOf(def.in, depth + 1);
  if (def.type === 'intersection' || def.type === 'union') {
    const types = [...new Set<string>((def.options ?? [def.left, def.right]).map((s: z.ZodType) => inputTypeOf(s, depth + 1)))].filter((type) => type !== 'null' && type !== 'undefined');
    const typed = types.filter(isTypedElement);
    if (def.type === 'intersection') return typed.length === types.length ? typed[0]! : 'intersection';
    if (!typed.length) return types[0] ?? 'unknown';
    if (typed.every((type) => NUMERIC_TYPES.has(type) || type === 'bigint')) return typed.find((type) => type !== 'bigint') ?? 'bigint';
    return typed.length === 1 ? typed[0]! : 'union';
  }
  const inner = peelZodWrapper(schema);
  return inner ? inputTypeOf(inner, depth + 1) : def.type;
}

/** An array or set field's `elementType` and `allowCreate`, as a spread; none for any other type. */
export function listFieldProps(schema: z.ZodType, options: readonly unknown[] | undefined): Pick<FormFieldConfig, 'elementType' | 'allowCreate'> {
  const def = (unwrapZodSchema(schema) as any)._zod?.def;
  if (def?.type !== 'array' && def?.type !== 'set') return {};
  const elementType = inputTypeOf(def.element ?? def.valueType);
  return { elementType, allowCreate: !options && isTypedElement(elementType) };
}

/** A field's resolved `history`, as a spread: none when the field has no history. */
export function historyProps(name: string, history: unknown): Pick<FormFieldConfig, 'history'> {
  const resolved = resolveFieldHistory(name, history);
  return resolved ? { history: resolved } : {};
}

/** Zod types a form has no dedicated widget for: edited as JSON text. */
const JSON_TYPES = new Set([
  'object', 'record', 'map', 'tuple', 'union', 'intersection', 'any', 'unknown', 'discriminatedUnion',
]);

/**
 * The widget type for a field: a closed choice is a `'select'` (one value) or
 * `'tags'` (several), whatever its Zod type; otherwise the Zod type decides.
 * The one rule behind both `toFormConfig` and `toOptionsFormConfig`.
 */
export function widgetTypeFor(zodType: string, choice: ChoiceArity | null): string {
  if (choice) return choice === 'multi' ? 'tags' : 'select';
  switch (zodType) {
    case 'string': return 'text';
    case 'number':
    case 'int':
    case 'float': return 'number';
    case 'boolean': return 'checkbox';
    case 'date': return 'date';
    case 'array':
    case 'set': return 'tags';
    default: return JSON_TYPES.has(zodType) ? 'json' : 'text';
  }
}

/** Infer the form widget type from Zod type + affordances. */
function inferFormWidgetType(zodType: string, fa: FieldAffordance, choice: ChoiceArity | null): string {
  // Explicit override takes precedence
  if (fa.editWidget) return fa.editWidget;

  // Content fields default to file upload
  if (fa.storageRole === 'content') return 'file';

  return widgetTypeFor(zodType, choice);
}

/**
 * One selectable value. `value` is a string for widgets to key on; `raw` is the
 * value as the schema accepts it (a number for a numeric enum): write `raw` back.
 * Absent for strings and bigints (the string `value` is then the portable form). `kind: 'bigint'`
 * marks a bigint choice so a widget can coerce with `BigInt(value)` (see `selectedValue`, which does).
 */
export interface VocabularyOption {
  label: string;
  value: string;
  raw?: string | number | boolean;
  /** Set when the choice is a bigint (not JSON-safe, so it has no `raw`): coerce `value` with `BigInt`. */
  kind?: 'bigint';
  /** A curated choice's line of explanation (see `FieldAffordance.choices`). */
  hint?: string;
  /** A curated choice's own data (a tone, an icon). */
  data?: Readonly<ChoiceData>;
}

/**
 * A field choice as a widget option, its label as `getFieldChoices` gives it. `raw` is set
 * only when it differs from the string `value` (numbers, booleans), so string choices keep
 * the plain `{ label, value }` shape; `hint` and `data` only when the choice has them.
 */
export function toOption({ value, raw, label, hint, data }: FieldChoice): VocabularyOption {
  // A bigint is not JSON-safe: its string `value` is the portable form.
  const option: VocabularyOption = typeof raw === 'bigint' ? { label, value, kind: 'bigint' }
    : typeof raw === 'string' ? { label, value } : { label, value, raw };
  if (hint !== undefined) option.hint = hint;
  if (data !== undefined) option.data = data;
  return option;
}

/**
 * The value an option stands for, as the schema accepts it: a bigint choice as a bigint,
 * else its `raw` when present, else its string value. Takes any `{ value }` option, so a
 * suggestion (which has no `raw`) decodes to its string.
 */
export function optionRaw(option: Pick<VocabularyOption, 'value'> & Partial<VocabularyOption>): string | number | boolean | bigint {
  if (option.kind === 'bigint') return BigInt(option.value);
  return option.raw !== undefined ? option.raw : option.value;
}

/**
 * A field's choices as widget options (see `getFieldChoices` in `@zodal/core`): its curated
 * `choices` when declared (labels as given, else the value capitalised; with hint and data),
 * else its closed vocabulary's (an enum, literals, or an array of them); `undefined` when the
 * field is open. Pass `{}` as the affordance to read the schema's vocabulary only.
 */
export function fieldOptions(schema: z.ZodType, affordance: Pick<FieldAffordance, 'choices'>): VocabularyOption[] | undefined {
  return getFieldChoices(schema, affordance)?.map(toOption);
}

/**
 * Generate form field configurations for create or edit forms.
 */
export function toFormConfig<T extends z.ZodObject<any>>(
  collection: CollectionDefinition<T>,
  mode: 'create' | 'edit' = 'create',
): FormFieldConfig[] {
  const fields: FormFieldConfig[] = [];
  const shape = collection.schema.shape as Record<string, z.ZodType>;
  let orderCounter = 0;

  for (const [key, fieldSchema] of Object.entries(shape)) {
    const fa = collection.fieldAffordances[key];

    // Skip fields that are not relevant for this mode
    if (fa.readable === false && mode === 'edit') continue;
    if (fa.editable === false && mode === 'create' && !fa.requiredOnCreate) continue;
    if (fa.editable === false && mode === 'edit') continue;
    if (fa.hidden) continue;

    // Skip immutable fields on edit
    if (mode === 'edit' && fa.immutableAfterCreate) continue;

    const zodType = fa.zodType;
    const isRequired = mode === 'create'
      ? (fa.requiredOnCreate ?? false)
      : (fa.requiredOnUpdate ?? false);

    // Closed choices (curated, or a vocabulary: an enum, literals, or an array of them,
    // a 'tags' widget with allowed values). Open array fields accept new values (allowCreate).
    const options = fieldOptions(fieldSchema, fa);
    const type = inferFormWidgetType(zodType, fa, fa.choice);

    fields.push({
      name: key,
      label: fa.title,
      type,
      required: isRequired,
      disabled: fa.editable === false,
      hidden: fa.hidden ?? false,
      placeholder: fa.editPlaceholder,
      helpText: fa.editHelp ?? fa.description,
      ...(fa.editWidgetOptions ? { editWidgetOptions: { ...fa.editWidgetOptions } } : {}),
      options,
      ...listFieldProps(fieldSchema, options),
      order: fa.order ?? orderCounter++,
      zodType,
      ...numericFieldProps(zodType, fieldSchema, fa.step),
      ...stringFieldProps(fieldSchema, type),
      ...(fa.storageRole === 'content' ? { isContentField: true } : {}),
      // The schema's `.default()`: what a new item starts with (never a secret's: it would be shown).
      ...defaultProps(key, fieldSchema),
      sticky: fa.sticky ?? inferSticky(zodType, fa.choice === 'single' || fa.choice === 'multi', { storageRole: fa.storageRole, stringFormat: getStringFormat(fieldSchema) }),
      ...historyProps(key, fa.history),
    });
  }

  return fields.sort((a, b) => a.order - b.order);
}

/**
 * A field's `defaultValue`, as a spread: none without a `.default()`, none for a secret, and none that
 * holds a value under a secret-looking name (a record's keys, which no schema declares).
 */
function defaultProps(key: string, schema: z.ZodType): Pick<FormFieldConfig, 'defaultValue'> {
  const value = defaultOf(schema);
  const secretName = isSecretName(key) && !isMarkedPublic(schema);
  if (value === undefined || secretName || isMarkedSecret(schema)) return {};
  const { paths, publicPaths } = inspectSecrets(schema);
  return paths.length > 0 || holdsSecretName(value, publicPaths) || holdsSecretPair(schema, value) ? {} : { defaultValue: value };
}

/** The value a `.default()` / `.prefault()` on the way down gives this field, if any. */
export function defaultOf(schema: z.ZodType): unknown {
  let current: any = schema;
  for (let depth = 0; current && depth < 16; depth++) {
    const def = current._zod?.def;
    if (!def) return undefined;
    if (def.type === 'default' || def.type === 'prefault') return def.defaultValue;
    if (!('innerType' in def)) return undefined;
    current = def.innerType;
  }
  return undefined;
}
