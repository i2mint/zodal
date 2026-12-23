/**
 * Options-form generator: a form for a Zod object that is NOT a collection record.
 *
 * Provider options, connection settings and other settings-like objects have no
 * id, no timestamps and no rows, so the record-oriented inference behind
 * `toFormConfig` gets them wrong: name heuristics hide `accessKeyId` and
 * `storageKey` (anything ending in `Id`/`Key` reads as an identifier), and secrets
 * get a plain text box. `toOptionsFormConfig` reads the schema directly:
 *
 * - no name heuristics: every field is editable unless its metadata says otherwise;
 * - secrets (marked `.meta({ sensitivity: 'secret' })`, secret-looking names, or
 *   paths the caller passes, each covering everything below it) are `'password'`
 *   fields, or `'code'` entries when the secret is a structured value;
 * - nested objects are `'fieldset'` entries carrying their own `fields`;
 * - values a form cannot produce (`z.custom`, functions, `.meta({ serializable: false })`)
 *   are disabled `'code'` entries marked `suppliedInCode`, so a UI can say
 *   "supplied in code" instead of offering an input.
 *
 * Headless, like the other generators: it returns data, not components.
 */

import { z } from 'zod';
import {
  checkHistoryText,
  getChoiceArity,
  getZodMeta,
  holdsSecretName,
  holdsSecretPair,
  humanizeFieldName,
  inferSticky,
  inspectSecrets,
  getStringFormat,
  isPlainObject,
  secretPaths as schemaSecretPaths,
  unwrapZodSchema,
  valuesAt,
} from '@zodal/core';
import type { SecretPath } from '@zodal/core';
import { defaultOf, fieldOptions, historyProps, numericFieldProps, stringFieldProps, widgetTypeFor } from './form-config.js';
import type { FormFieldConfig, VocabularyOption } from './form-config.js';

/** One entry of an options form. */
export interface OptionsFormField extends FormFieldConfig {
  /**
   * Where the value lives in the options object: the field's identity. (`name` is this
   * path joined with `.`, for display and `id`s; a key containing a dot makes it ambiguous.)
   */
  path: string[];
  /** For a `'fieldset'` (a nested object): its fields, in order. */
  fields?: OptionsFormField[];
  /**
   * A secret, or a value holding one: never echo it, log it or prefill it. A secret
   * string or number is a `'password'` field; a structured value holding secrets is
   * a `'code'` entry (`suppliedInCode`), since no masked widget can edit it.
   */
  secret?: boolean;
  /** The value cannot be typed into a form (a function, a client instance): it is supplied in code. */
  suppliedInCode?: boolean;
}

export interface OptionsFormConfigOptions {
  /**
   * Extra secret paths, e.g. a provider descriptor's `secretOptionPaths(descriptor, options)`.
   * Added to the schema's own (`.meta({ sensitivity: 'secret' })` and secret-looking names,
   * from `@zodal/core`'s `secretPaths`). A path covers everything below it.
   */
  secretPaths?: readonly SecretPath[];
  /**
   * Extra paths to values supplied in code, e.g. a descriptor's `liveOptionPaths(descriptor)`.
   * `z.custom`, functions and `.meta({ serializable: false })` fields are found without it.
   */
  livePaths?: readonly SecretPath[];
}

/** Base types a form cannot produce: the value must come from code. */
const CODE_ONLY_TYPES = new Set(['custom', 'function', 'promise', 'symbol', 'never', 'void', 'transform']);

/** Base types that accept `undefined` without an `.optional()`. */
const OPTIONAL_TYPES = new Set(['any', 'unknown', 'undefined', 'void']);

/** Secret types a masked text box can edit; any other secret value is supplied in code. */
const MASKABLE_TYPES = new Set(['string', 'number', 'int', 'float', 'bigint']);

/** How a path relates to a set of paths: one of them at or above it, or one strictly below it. */
interface PathIndex {
  covers(path: string[]): boolean;
  below(path: string[]): boolean;
  /** The paths below `path`, from there. */
  under(path: string[]): SecretPath[];
}

/**
 * Paths from `@zodal/core` use `'*'` for an array index, a record key or an object's
 * catchall. The form only ever walks declared object keys, so `'*'` never matches here:
 * a catchall secret does not make the declared siblings secret.
 */
function pathIndex(paths: readonly SecretPath[]): PathIndex {
  const prefixMatches = (p: SecretPath, path: string[], n: number) => {
    for (let i = 0; i < n; i++) if (p[i] === '*' || String(p[i]) !== path[i]) return false;
    return true;
  };
  return {
    covers: (path) => paths.some((p) => p.length <= path.length && prefixMatches(p, path, p.length)),
    below: (path) => paths.some((p) => p.length > path.length && prefixMatches(p, path, path.length)),
    under: (path) => paths.filter((p) => p.length > path.length && prefixMatches(p, path, path.length)).map((p) => p.slice(path.length)),
  };
}

/**
 * Generate the form for a settings-like Zod object (provider options and the like).
 *
 * `schema` may be wrapped (`.optional()`, `z.lazy`, ...) but must be an object
 * underneath. Requiredness is within the field's own fieldset: a required field of an
 * optional group is needed only when the group is filled in. A self-recursive
 * `z.lazy` schema throws core's `SchemaIntrospectionError` (secret detection fails
 * closed rather than guess).
 *
 * @example
 * const fields = toOptionsFormConfig(z.object({
 *   bucket: z.string(),
 *   secretAccessKey: z.string(),
 *   retry: z.object({ attempts: z.number().default(3) }).optional(),
 *   client: z.custom<S3Client>(),
 * }));
 * // bucket: text, secretAccessKey: password, retry: fieldset [attempts: number,
 * // default 3], client: code (suppliedInCode)
 */
export function toOptionsFormConfig(schema: z.ZodType, options: OptionsFormConfigOptions = {}): OptionsFormField[] {
  const base = unwrapZodSchema(schema);
  const type = (base as any)?._zod?.def?.type;
  if (type !== 'object') {
    throw new TypeError(`toOptionsFormConfig needs a Zod object schema (an options object), got ${JSON.stringify(type)}`);
  }
  const secrets = pathIndex([...schemaSecretPaths(schema), ...(options.secretPaths ?? [])]);
  const live = pathIndex(options.livePaths ?? []);
  return fieldsOf(base, [], { secrets, live });
}

interface Context {
  secrets: PathIndex;
  live: PathIndex;
}

function fieldsOf(objectSchema: z.ZodType, parent: string[], ctx: Context): OptionsFormField[] {
  const def = (objectSchema as any)._zod.def;
  const shape: Record<string, z.ZodType> = typeof def.shape === 'function' ? def.shape() : def.shape ?? {};
  const fields = Object.entries(shape).map(([key, fieldSchema], index) =>
    fieldOf(key, fieldSchema, [...parent, key], index, ctx),
  );
  return fields.sort((a, b) => a.order - b.order);
}

function fieldOf(key: string, fieldSchema: z.ZodType, path: string[], index: number, ctx: Context): OptionsFormField {
  const base = unwrapZodSchema(fieldSchema);
  const zodType: string = (base as any)._zod?.def?.type ?? 'unknown';
  const meta = metaOf(fieldSchema);
  const isObject = zodType === 'object';
  const codeOnly = meta.serializable === false || CODE_ONLY_TYPES.has(zodType) || ctx.live.covers(path);
  // A group renders its own fields, each checked on its own; any other value is one input.
  const asFieldset = isObject && !codeOnly;
  const secret = ctx.secrets.covers(path) || (!asFieldset && ctx.secrets.below(path));
  const suppliedInCode =
    codeOnly || (!asFieldset && ctx.live.below(path)) || (secret && !asFieldset && !MASKABLE_TYPES.has(zodType));
  // The schema's vocabulary only: an options object has no collection affordances to curate it.
  const options: VocabularyOption[] | undefined = suppliedInCode || secret ? undefined : fieldOptions(fieldSchema, {});
  const isList = zodType === 'array' || zodType === 'set';
  // The default of a secret, or one that holds a secret, would be shown in the form: leave it out.
  const given = secret ? undefined : defaultOf(fieldSchema);
  // Whatever is there counts, not only text: a boolean and a `Date` too.
  const showsSecret = given !== undefined && (ctx.secrets.under(path).some((p) => valuesAt(given, p).some((v) => !isBlank(v))) || holdsSecretName(given, inspectSecrets(fieldSchema).publicPaths) || holdsSecretPair(fieldSchema, given));
  const defaultValue = showsSecret ? undefined : given;

  // History stores what people typed: refused on a secret (whoever marked it), as defineCollection does.
  const declaresHistory = meta.history !== undefined && meta.history !== false;
  if (declaresHistory && secret) {
    throw new Error(`toOptionsFormConfig: field "${path.join('.')}" is or holds a secret, so it cannot have history (it would store the secret). Remove its history setting.`);
  }
  const choice = getChoiceArity(fieldSchema);
  if (declaresHistory && !secret) {
    try {
      checkHistoryText(path.join('.'), zodType, choice !== null);
    } catch (err) {
      throw new Error(`toOptionsFormConfig: ${(err as Error).message}`, { cause: err });
    }
  }

  let type: string;
  if (suppliedInCode) type = 'code';
  else if (asFieldset) type = 'fieldset';
  else if (secret) type = 'password'; // never meta.editWidget: it could unmask the value
  else type = meta.editWidget ?? widgetTypeFor(zodType, choice);

  const field: OptionsFormField = {
    name: path.join('.'),
    path,
    label: meta.title ?? humanizeFieldName(key),
    type,
    required: (fieldSchema as any)._zod?.optin !== 'optional' && !OPTIONAL_TYPES.has(zodType),
    disabled: suppliedInCode || meta.editable === false,
    hidden: meta.hidden === true,
    placeholder: meta.editPlaceholder,
    helpText: meta.editHelp ?? meta.description ?? (fieldSchema as any).description,
    // A secret is drawn as a password field and a code-only value as a note: their declared widget is not used.
    ...(suppliedInCode || secret || !isPlainObject(meta.editWidgetOptions) ? {} : { editWidgetOptions: { ...meta.editWidgetOptions } }),
    order: meta.order ?? index,
    zodType,
    ...(options ? { options } : {}),
    ...(suppliedInCode || secret ? {} : numericFieldProps(zodType, fieldSchema, typeof meta.step === 'number' ? meta.step : undefined)),
    // A secret keeps its length limits (a password input's maxLength reveals nothing), unlike numeric props.
    ...(suppliedInCode ? {} : stringFieldProps(fieldSchema, type)),
    ...(isList && !suppliedInCode && !secret ? { allowCreate: !options } : {}),
    ...(defaultValue !== undefined ? { defaultValue } : {}),
    ...(secret ? { secret } : {}),
    ...(suppliedInCode ? { suppliedInCode } : {}),
    sticky:
      typeof meta.sticky === 'boolean'
        ? meta.sticky
        : inferSticky(zodType, choice !== null, {
            storageRole: meta.storageRole === 'content' ? 'content' : undefined,
            stringFormat: getStringFormat(fieldSchema),
          }),
    ...(suppliedInCode || asFieldset ? {} : historyProps(path.join('.'), meta.history)),
  };
  if (asFieldset) field.fields = fieldsOf(base, path, ctx);
  return field;
}

/** Is there nothing in it: no value, an empty text or collection, or a collection of such? One that holds itself is not blank. */
function isBlank(value: unknown, within: readonly unknown[] = []): boolean {
  if (value === undefined || value === null || value === '') return true;
  const isCollection = Array.isArray(value) || value instanceof Map || value instanceof Set || isPlainObject(value);
  if (!isCollection || within.includes(value)) return false;
  const held = value instanceof Map ? [...value].flat() : value instanceof Set ? [...value] : Object.values(value);
  return held.every((v) => isBlank(v, [...within, value]));
}

/** Metadata from every wrapper on the way down, the outermost winning (`.optional().meta(...)` included). */
function metaOf(schema: z.ZodType): Record<string, any> {
  const layers: Record<string, any>[] = [];
  let current: any = schema;
  for (let depth = 0; current?._zod?.def && depth < 16; depth++) {
    layers.push(getZodMeta(current) ?? {});
    const def = current._zod.def;
    if (!('innerType' in def)) break;
    current = def.innerType;
  }
  layers.push(getZodMeta(unwrapZodSchema(schema)) ?? {});
  return Object.assign({}, ...layers.reverse());
}
