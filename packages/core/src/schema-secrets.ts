/**
 * Which parts of a schema hold secrets, so they can be masked, kept out of logs,
 * share links and generated code, and never echoed in error messages.
 *
 * A field is secret when it is marked `.meta({ sensitivity: 'secret' })` (or the
 * alias `{ secret: true }`, or registered with that metadata in Zod's global
 * registry) on itself or on a schema it wraps, or when its key looks like a
 * secret (`isSecretName`, `sensitivity.ts`).
 *
 * {@link secretPaths} walks objects, arrays, sets, maps, records, tuples, unions,
 * intersections, pipes, lazy schemas and every wrapper, and returns each path to
 * a secret (`'*'` stands for any index or key). It fails closed: a schema it
 * cannot inspect, or one nested deeper than it will walk, throws rather than
 * reporting "no secrets".
 */

import { z } from 'zod';
import { isSecretName } from './sensitivity.js';
import { MAX_DEPTH, childrenOf, valuesAt, type SecretPath } from './value-paths.js';
import { ZOD_WRAPPER_TYPES, peelZodWrapper } from './zod-unwrap.js';

/** Thrown when a schema cannot be inspected for secrets (not Zod v4, or too deep). */
export class SchemaIntrospectionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SchemaIntrospectionError';
  }
}

function defOf(schema: unknown): any {
  const def = (schema as any)?._zod?.def;
  if (!def) {
    throw new SchemaIntrospectionError(
      'cannot inspect this schema for secrets (zodal requires Zod v4 schemas); refusing to report "no secrets"',
    );
  }
  return def;
}

function metaOf(schema: unknown): Record<string, unknown> | undefined {
  try {
    const own = typeof (schema as any)?.meta === 'function' ? (schema as any).meta() : undefined;
    const registered = (z as any).globalRegistry?.get?.(schema);
    const m = own ?? registered;
    return m && typeof m === 'object' ? m : undefined;
  } catch {
    return undefined;
  }
}

function markedHere(schema: unknown): boolean {
  const meta = metaOf(schema);
  return Boolean(meta && (meta.sensitivity === 'secret' || meta.secret === true));
}

/** Is this schema (or a wrapper around it, or a schema it wraps) explicitly marked secret? */
export function isMarkedSecret(schema: unknown): boolean {
  let s: any = schema;
  for (let i = 0; s && i < MAX_DEPTH; i++) {
    if (markedHere(s)) return true;
    const def = s?._zod?.def;
    if (!def) return false;
    s = peelZodWrapper(s, { pipe: 'input', lazy: 'strict' });
  }
  return false;
}

/** How many `z.lazy` {@link mayBeMarkedSecret} follows: one may make new schemas without end. */
const MAX_LAZIES = 200;

/**
 * May a value of this schema be, or be a list or record of, something marked secret: the schema itself, either
 * side of a pipe, an option of a union, an item? An object's own fields are not looked at. Unlike
 * {@link isMarkedSecret} it never throws: a `z.lazy` that cannot be resolved yet has no mark,
 * nor has what lies past {@link MAX_LAZIES} of them.
 */
export function mayBeMarkedSecret(schema: unknown): boolean {
  const seen = new Set<unknown>();
  let lazies = 0;
  const visit = (s: any): boolean => {
    const def = s?._zod?.def;
    if (!def || seen.has(s)) return false;
    seen.add(s);
    if (markedHere(s)) return true;
    if (def.type === 'lazy' && ++lazies > MAX_LAZIES) return false;
    const inside =
      def.type === 'pipe' ? [def.in, def.out]
      : def.type === 'union' ? def.options
      : def.type === 'intersection' ? [def.left, def.right]
      : def.type === 'tuple' ? [...def.items, def.rest]
      : [peelZodWrapper(s) ?? def.element ?? def.valueType];
    return inside.some(visit);
  };
  return visit(schema);
}

/** A default, a catch value or examples on this schema or any wrapper of it: what would be published with it. */
function publishedValues(schema: unknown): unknown[] {
  const found: unknown[] = [];
  let s: any = schema;
  for (let i = 0; s?._zod?.def && i < MAX_DEPTH; i++) {
    const def = s._zod.def;
    const meta = metaOf(s);
    if (Array.isArray(meta?.examples)) found.push(...meta.examples);
    if (meta && 'example' in meta) found.push(meta.example);
    if (meta && 'default' in meta) found.push(meta.default);
    if (def.type === 'default' || def.type === 'prefault') {
      found.push(typeof def.defaultValue === 'function' ? safeCall(def.defaultValue) : def.defaultValue);
    }
    if (def.type === 'catch') found.push(typeof def.catchValue === 'function' ? safeCall(def.catchValue) : def.catchValue);
    s = peelZodWrapper(s, { pipe: 'input', lazy: 'keep' });
  }
  return found;
}

function safeCall(f: () => unknown): unknown {
  try {
    return f();
  } catch {
    return undefined;
  }
}

/** Is this schema (or a wrapper of it) explicitly marked `.meta({ sensitivity: 'public' })`? */
export function isMarkedPublic(schema: unknown): boolean {
  let s: any = schema;
  for (let i = 0; s && i < MAX_DEPTH; i++) {
    if (metaOf(s)?.sensitivity === 'public') return true;
    const def = s?._zod?.def;
    if (!def) return false;
    s = peelZodWrapper(s, { pipe: 'input', lazy: 'keep' });
  }
  return false;
}

/** Does any wrapper on the way down give this schema a default value? */
export function hasDefault(schema: unknown): boolean {
  return publishedValues(schema).length > 0;
}

/** What {@link inspectSecrets} reports. */
export interface SecretInspection {
  /** Every path to a secret. `[]` alone means the whole value is secret. */
  paths: SecretPath[];
  /** The subset of `paths` marked explicitly (`.meta({ sensitivity: 'secret' })`), not matched by name. */
  marked: SecretPath[];
  /** Fields whose names look secret but are declared `.meta({ sensitivity: 'public' })`, and the entries (`'*'`) of a record whose values are, where nothing else the schema allows there could hold a secret of that name: never redacted by name. */
  publicPaths: SecretPath[];
  /**
   * Secrets whose value would be published with the schema: a default, catch
   * value, example or `meta.default` on the field or on any container above it
   * holds a value at that secret's path. Marked secrets: any value; name-matched
   * ones: a non-empty string.
   */
  published: SecretPath[];
}

const key = (p: SecretPath) => JSON.stringify(p);

/** The only names a record has whose keys are an enum, literals or numbers (none of these is a secret name); `undefined`: any. */
function keysOf(keyType: unknown): string[] | undefined {
  const def = (keyType as any)?._zod?.def;
  if (def?.type === 'enum') return Object.values(def.entries).map(String);
  if (def?.type === 'literal') return def.values.map(String);
  if (def?.type === 'number') return [];
  if (def?.type === 'union') {
    const names = (def.options as unknown[]).map(keysOf);
    return names.every((n) => n !== undefined) ? names.flat() : undefined;
  }
  // A key schema with a `.catch()` takes any name.
  return ZOD_WRAPPER_TYPES.has(def?.type) && def.type !== 'catch' ? keysOf(def.innerType) : undefined;
}

/** Schemas whose values hold no names of their own, or that only step to another schema. Any other may hold any name. */
const NAMELESS = new Set([
  'string', 'number', 'int', 'bigint', 'boolean', 'date', 'symbol', 'undefined', 'null', 'void', 'never', 'nan', 'enum', 'literal', 'template_literal', 'file',
  'array', 'set', 'tuple', 'union', 'intersection', 'pipe', 'transform', 'lazy',
]);

/** {@link secretPaths}, plus which are marked, and which would leak through the schema itself. */
export function inspectSecrets(schema: unknown): SecretInspection {
  const paths = new Map<string, SecretPath>();
  const marked = new Map<string, SecretPath>();
  const publicPaths = new Map<string, SecretPath>();
  const containers: { path: SecretPath; values: unknown[] }[] = [];
  /** The records whose values are marked public, and what else may hold any name, by where it is. */
  const publicRecords: SecretPath[] = [];
  const publicFields: SecretPath[] = [];
  const unvouched: { path: SecretPath; except: typeof declared; deep: boolean; name?: string; isDropped?: boolean }[] = [];
  /** The names an object declares, which its catchall, or what it lets through undeclared, is not about. */
  let declared: readonly { at: number; names: ReadonlySet<string> }[] = [];
  /**
   * Something else may hold a secret at `path`: under any name, or under `name`. `deep`: nothing says what is
   * below the names there either; otherwise that is walked, and doubted, on its own. `isDropped`: a name it
   * takes there is not in the output.
   */
  const doubt = (path: SecretPath, { deep = false, ...rest }: { deep?: boolean; name?: string; isDropped?: boolean } = {}) =>
    unvouched.push({ path: [...path], except: declared, deep, ...rest });

  const walk = (s: unknown, path: (string | number)[], depth: number, byName: boolean): void => {
    if (depth > MAX_DEPTH) {
      throw new SchemaIntrospectionError(`schema nested deeper than ${MAX_DEPTH} levels at "${path.join('.')}"; refusing to report "no secrets"`);
    }
    const def = defOf(s);
    const isMarked = isMarkedSecret(s);
    const published = publishedValues(s);
    if (published.length) containers.push({ path: [...path], values: published });
    // A name-matched CONTAINER (credentials: { accessKeyId, secretAccessKey, region }) is
    // opened: its secret members are found by their own names, and its ordinary
    // members (region) stay ordinary. Only if nothing inside is secret is the whole
    // container treated as one secret (fail-closed: auth: { user, pass }).
    if (byName && !isMarked && isContainer(s)) {
      const before = paths.size;
      walk(s, path, depth + 1, false);
      if (paths.size > before) return;
    }
    if (isMarked || byName) {
      paths.set(key(path), path);
      if (isMarked) marked.set(key(path), path);
      // Anything published from inside the secret (a nested default, a literal or
      // enum constant) is published with the schema too.
      // A leaf secret's literal/enum constants are its value; a container's are only
      // shape (a scheme enum, a discriminator), so only defaults count for it.
      const inner = subtreePublished(s, 0, new Set(), !isContainer(s));
      if (inner.length) containers.push({ path: [...path], values: inner.map((v) => ({ __whole: v })), whole: true } as any);
      return;
    }
    if (ZOD_WRAPPER_TYPES.has(def.type)) return walk(def.innerType, path, depth + 1, false);
    if (!NAMELESS.has(def.type) && !['object', 'record', 'map'].includes(def.type)) doubt(path, { deep: true });
    switch (def.type) {
      case 'pipe':
        walk(def.in, path, depth + 1, false);
        return walk(def.out, path, depth + 1, false);
      case 'lazy':
        return walk(def.getter(), path, depth + 1, false);
      case 'object': {
        const shape = typeof def.shape === 'function' ? def.shape() : def.shape;
        // A name match can be overridden by marking the field `.meta({ sensitivity: 'public' })`
        // (e.g. fetch's `credentials: 'include'`, a mode, not a credential).
        for (const [k, field] of Object.entries(shape ?? {})) {
          const declaredPublic = isSecretName(k) && isMarkedPublic(field);
          if (declaredPublic) publicFields.push([...path, k]);
          else if (isSecretName(k)) doubt(path, { name: k });
          walk(field, [...path, k], depth + 1, isSecretName(k) && !declaredPublic);
        }
        if (!def.catchall) {
          // Accepted, though not in the output. That still counts against a public record: `redact` may be given the
          // raw input, or a default. Not against a public field: no field beside another option would be shown then.
          const outer = declared;
          declared = [...outer, { at: path.length, names: new Set(Object.keys(shape ?? {})) }];
          doubt(path, { deep: true, isDropped: true });
          declared = outer;
        }
        if (def.catchall && def.catchall._zod?.def?.type !== 'never') {
          const outer = declared;
          declared = [...outer, { at: path.length, names: new Set(Object.keys(shape ?? {})) }];
          doubt(path);
          walk(def.catchall, [...path, '*'], depth + 1, false);
          declared = outer;
        }
        return;
      }
      case 'array': case 'set':
        return walk(def.element ?? def.valueType, [...path, '*'], depth + 1, false);
      case 'record': case 'map':
        // A secret key (a token used as a record key) makes the whole record secret.
        if (def.keyType && secretPaths(def.keyType).length) {
          paths.set(key(path), path);
          if (isMarkedSecret(def.keyType)) marked.set(key(path), path);
          return;
        }
        // Its keys are names no schema declares: values marked public make them all ordinary ones.
        if (isMarkedPublic(def.valueType) && def.mode !== 'loose') publicRecords.push([...path]);
        else {
          const names = def.mode === 'loose' ? undefined : keysOf(def.keyType);
          if (names) for (const name of names) doubt(path, { name });
          else doubt(path, { deep: def.mode === 'loose' });
        }
        return walk(def.valueType, [...path, '*'], depth + 1, false);
      case 'tuple':
        (def.items ?? []).forEach((item: unknown, i: number) => walk(item, [...path, i], depth + 1, false));
        if (def.rest) walk(def.rest, [...path, '*'], depth + 1, false);
        return;
      case 'union':
        for (const option of def.options ?? []) walk(option, path, depth + 1, false);
        return;
      case 'intersection':
        walk(def.left, path, depth + 1, false);
        return walk(def.right, path, depth + 1, false);
      default:
        return; // leaves: string, number, custom, enum, literal...
    }
  };

  walk(schema, [], 0, false);

  // A public record or field vouches for its own keys only: not for those of another schema that may stand in
  // the same place (another option of a union, the other side of an intersection), there or above it.
  const isDoubted = (path: SecretPath, name?: string): boolean =>
    unvouched.some((other) => {
      const isHere = other.deep ? other.path.length <= path.length : other.path.length === path.length;
      const isSamePlace = other.path.every((seg, i) => String(seg) === String(path[i]) || seg === '*' || path[i] === '*');
      const isDeclaredThere = other.except.some(({ at, names }) => (at < path.length ? names.has(String(path[at])) : at === path.length && name !== undefined && names.has(name)));
      // A field is one name: an option that has a secret under another name, or drops this one, says nothing of it.
      const isOfName = name === undefined || (!other.isDropped && (other.name === undefined || other.name === name));
      return isHere && isSamePlace && !isDeclaredThere && isOfName;
    });
  for (const path of publicRecords) if (!isDoubted(path)) publicPaths.set(key([...path, '*']), [...path, '*']);
  for (const path of publicFields) if (!isDoubted(path.slice(0, -1), String(path.at(-1)))) publicPaths.set(key(path), path);

  // A published value (default, catch, example) on a node leaks every secret beneath it.
  const published = new Map<string, SecretPath>();
  for (const c of containers) {
    for (const p of paths.values()) {
      if (p.length < c.path.length || !c.path.every((seg, i) => seg === p[i] || p[i] === '*' || seg === '*')) continue;
      const rel = p.slice(c.path.length);
      const isMarked = marked.has(key(p));
      for (const v of c.values) {
        const found = (c as any).whole ? (rel.length === 0 ? [(v as any).__whole] : []) : rel.length === 0 ? [v] : valuesAt(v, rel);
        if (found.some((x) => (isMarked ? x !== undefined && x !== null : containsValue(x)))) {
          published.set(key(p), p);
        }
      }
    }
  }
  return { paths: [...paths.values()], marked: [...marked.values()], published: [...published.values()], publicPaths: [...publicPaths.values()] };
}

/**
 * Every value published from anywhere inside a schema: defaults, catch values,
 * examples and `meta.default` at any depth, and the constants of literals and
 * enums (which `toJSONSchema` prints as `const`/`enum`).
 */
function subtreePublished(s: any, depth: number, seen: Set<unknown>, constants = true): unknown[] {
  if (!s?._zod?.def || depth > MAX_DEPTH || seen.has(s)) return [];
  seen.add(s);
  const def = s._zod.def;
  const out: unknown[] = [...publishedValues(s)];
  const kids: unknown[] = [];
  switch (def.type) {
    case 'literal':
      if (constants) out.push(...(def.values ?? (def.value !== undefined ? [def.value] : [])));
      break;
    case 'enum':
      if (constants) out.push(...Object.values(def.entries ?? {}));
      break;
    case 'object': {
      const shape = typeof def.shape === 'function' ? def.shape() : def.shape;
      kids.push(...Object.values(shape ?? {}));
      if (def.catchall) kids.push(def.catchall);
      break;
    }
    case 'pipe': kids.push(def.in, def.out); break;
    case 'lazy': kids.push(def.getter()); break;
    case 'union': kids.push(...(def.options ?? [])); break;
    case 'intersection': kids.push(def.left, def.right); break;
    case 'tuple': kids.push(...(def.items ?? []), ...(def.rest ? [def.rest] : [])); break;
    case 'array': case 'set': kids.push(def.element ?? def.valueType); break;
    case 'record': case 'map': kids.push(def.keyType, def.valueType); break;
    default:
      if (def.innerType) kids.push(def.innerType);
  }
  for (const k of kids) out.push(...subtreePublished(k, depth + 1, seen, constants));
  return out;
}

/**
 * Is there, in this value of `schema`, a tuple of two that is one `[name, value]` pair with a secret name
 * (`z.tuple([z.string(), z.string()]).default(['Authorization', '...'])`)? `holdsSecretName` finds the pairs in a
 * list. One alone may as well be a sort (`['key', 'asc']`) or two choices, so the schema has a say: it is no pair
 * where the second item cannot be any text, or where the tuple or that item is marked public.
 */
export function holdsSecretPair(schema: unknown, value: unknown): boolean {
  /** Pairs already looked at, apart for those under a public mark: values and schemas may be shared, or cyclic. */
  const seen = [new Map<unknown, Set<unknown>>(), new Map<unknown, Set<unknown>>()] as const;
  const visit = (s: any, v: unknown, isPublic: boolean): boolean => {
    if (v === null || typeof v !== 'object' || !s?._zod?.def) return false;
    isPublic ||= metaOf(s)?.sensitivity === 'public';
    const bySchema = seen[isPublic ? 1 : 0];
    const values = bySchema.get(s) ?? new Set();
    if (values.has(v)) return false;
    bySchema.set(s, values.add(v));

    const def = s._zod.def;
    switch (def.type) {
      case 'tuple': {
        const itemAt = (i: number) => def.items?.[i] ?? def.rest;
        return Array.isArray(v) && ((!isPublic && isSecretPair(v, itemAt(1))) || v.some((item, i) => visit(itemAt(i), item, false)));
      }
      case 'object': {
        const shape = (typeof def.shape === 'function' ? def.shape() : def.shape) ?? {};
        return Object.entries(v).some(([k, member]) => visit(Object.hasOwn(shape, k) ? shape[k] : def.catchall, member, false));
      }
      case 'array': case 'set': case 'record': case 'map':
        return childrenOf(v).some((member) => visit(def.element ?? def.valueType, member, false));
      default:
        return standsFor(s).some((inner) => visit(inner, v, isPublic));
    }
  };
  try {
    return visit(schema, value, false);
  } catch {
    return true; // a value that cannot be read (a getter that throws, nested too deep): nobody can vouch for it
  }
}

/** The schemas that say what a value of this one is: what it wraps, both sides of a pipe, every option. */
function standsFor(schema: unknown): unknown[] {
  const def = (schema as any)?._zod?.def;
  if (def?.type === 'pipe') return [def.in, def.out];
  if (def?.type === 'union') return def.options ?? [];
  if (def?.type === 'intersection') return [def.left, def.right];
  const inner = peelZodWrapper(schema);
  return inner ? [inner] : [];
}

const SORT_DIRECTION = /^(?:asc|desc)(?:ending)?(?: nulls (?:first|last))?$/i;

/** Two items: a secret name, and a text that is no sort direction, where the schema of the second allows any text. */
function isSecretPair([name, text, ...more]: unknown[], second: unknown): boolean {
  if (more.some((item) => item !== undefined) || typeof name !== 'string' || typeof text !== 'string' || !text) return false;
  const areColumnNames = name.toLowerCase() === 'key' && text.toLowerCase() === 'value';
  if (!isSecretName(name) || areColumnNames || SORT_DIRECTION.test(text)) return false;
  return !isMarkedPublic(second) && allowsAnyText(second);
}

/** Schemas that allow no text, or only those they list. */
const CLOSED = new Set([
  'object', 'array', 'record', 'tuple', 'map', 'set',
  'enum', 'literal', 'number', 'int', 'bigint', 'boolean', 'date', 'symbol', 'undefined', 'null', 'void', 'never', 'nan',
]);

function allowsAnyText(schema: unknown, seen = new Set<unknown>()): boolean {
  if (seen.has(schema) || CLOSED.has((schema as any)?._zod?.def?.type)) return false;
  seen.add(schema);
  const inner = standsFor(schema);
  const type = (schema as any)?._zod?.def?.type;
  // A value must meet both sides of these; a transform says nothing of it.
  if (type === 'pipe' || type === 'intersection') {
    return inner.filter((s: any) => s?._zod?.def?.type !== 'transform').every((s) => allowsAnyText(s, new Set(seen)));
  }
  return inner.length === 0 || inner.some((s) => allowsAnyText(s, seen));
}

/** Does this schema (through wrappers) hold named members: an object, or a union/intersection of objects? */
function isContainer(schema: unknown, depth = 0): boolean {
  let s: any = schema;
  for (let i = 0; i < MAX_DEPTH; i++) {
    const inner = peelZodWrapper(s, { pipe: 'input', lazy: 'strict' });
    if (!inner) break;
    s = inner;
  }
  const def = s?._zod?.def;
  if (!def || depth > 8) return false;
  if (def.type === 'object') return true;
  if (def.type === 'union') return (def.options ?? []).some((o: unknown) => isContainer(o, depth + 1));
  if (def.type === 'intersection') return isContainer(def.left, depth + 1) || isContainer(def.right, depth + 1);
  return false;
}

/** A non-empty string or a number anywhere inside `x` (booleans and empty strings are not secrets). */
function containsValue(x: unknown, depth = 0): boolean {
  if (typeof x === 'string') return x.length > 0;
  if (typeof x === 'number' || typeof x === 'bigint') return true;
  if (!x || typeof x !== 'object' || depth > 8) return false;
  return childrenOf(x).some((v) => containsValue(v, depth + 1));
}

/** Every path to a secret inside `schema`. `[]` (the empty path) means the whole value is secret. */
export function secretPaths(schema: unknown): SecretPath[] {
  return inspectSecrets(schema).paths;
}
