/**
 * A route table to URLs and back, with one spelling per route: query params sorted, defaults
 * left out, lists comma-joined.
 */

import { getZodBaseType, unwrapZodSchema } from '@zodal/core';
import type { z } from 'zod';

/** One place in the app. Keys of `schema` that `path` does not name are query params. */
export interface RouteSpec {
  /** `'/'`, `'/settings'`, `'/lesson/:id'`. */
  path: string;
  /** Types and defaults of the params. A path param it does not list is a string. */
  schema?: z.ZodObject<any>;
  /** URL spellings that differ from the param names: `{ minFame: 'fame' }`. */
  keys?: Record<string, string>;
}

export type Routes = Record<string, RouteSpec>;

type PathNames<P> = P extends `${string}:${infer Rest}`
  ? Rest extends `${infer Name}/${infer Tail}`
    ? Name | PathNames<Tail>
    : Rest
  : never;
type PathStrings<S extends RouteSpec, Known> = { [K in Exclude<PathNames<S['path']>, keyof Known>]: string };
// An empty `z.object({})` types as `Record<string, never>`, which would forbid even `name`.
type Declared<T> = { [K in keyof T as string extends K ? never : K]: T[K] };
type Output<S> = S extends { schema: infer Z extends z.ZodType } ? Declared<z.output<Z>> : {};
type Input<S> = S extends { schema: infer Z extends z.ZodType } ? Declared<z.input<Z>> : {};

/** A parsed route: its name and its params, defaults filled in. */
export type RouteOf<R extends Routes> = {
  [K in keyof R]: { name: K } & Output<R[K]> & PathStrings<R[K], Output<R[K]>>;
}[keyof R];

/** Where to go: a name and the params that are not left to their defaults. */
export type RouteTarget<R extends Routes> = {
  [K in keyof R]: { name: K } & Input<R[K]> & PathStrings<R[K], Input<R[K]>>;
}[keyof R];

type AllKeys<T> = T extends unknown ? keyof T : never;
type ValueAt<T, K> = T extends unknown ? (K extends keyof T ? T[K] : never) : never;

/** Params to change on the route shown. */
export type RoutePatch<R extends Routes> = {
  [K in Exclude<AllKeys<RouteTarget<R>>, 'name'>]?: ValueAt<RouteTarget<R>, K>;
};

export interface CodecOptions {
  /** `'hash'` writes `#/…`; `'path'` writes a path under `base`. */
  mode: 'hash' | 'path';
  base: string;
}

const decode = (s: string): string => {
  try {
    return decodeURIComponent(s);
  } catch {
    return s; // a hand-typed '%' is itself
  }
};

const segmentsOf = (path: string) => path.split('/').filter(Boolean);

/** The text of one param as the type its schema field expects. */
function coerce(field: z.ZodType | undefined, text: string): unknown {
  if (!field) return text;
  const type = getZodBaseType(field);
  const asNumber = text.trim() === '' || Number.isNaN(Number(text)) ? text : Number(text);
  const asBoolean = text === 'true' ? true : text === 'false' ? false : text;
  if (type === 'number' || type === 'int') return asNumber;
  if (type === 'boolean') return asBoolean;
  // A union of literals and the like: the first reading the field accepts.
  return [text, asNumber, asBoolean].find((v) => field.safeParse(v).success) ?? text;
}

const isList = (field: z.ZodType | undefined) => !!field && ['array', 'set'].includes(getZodBaseType(field));

function queryValue(field: z.ZodType | undefined, raw: string): unknown {
  if (!isList(field)) return coerce(field, decode(raw));
  const def = (unwrapZodSchema(field!) as any)._zod.def;
  const items = raw === '' ? [] : raw.split(',').map((item) => coerce(def.element ?? def.valueType, decode(item)));
  return def.type === 'set' ? new Set(items) : items;
}

const scalarText = (v: unknown): string => encodeURIComponent(v instanceof Date ? v.toISOString() : String(v));
const paramText = (v: unknown): string =>
  Array.isArray(v) || v instanceof Set ? [...v].map(scalarText).join(',') : scalarText(v);

/** Split a URL the router owns into path segments and raw (still encoded) query pairs. */
function split(url: string, { mode, base }: CodecOptions) {
  let rest = mode === 'hash' ? url.replace(/^#/, '') : url;
  let outside = false;
  const mark = rest.indexOf('?');
  let path = mark === -1 ? rest : rest.slice(0, mark);
  const query = mark === -1 ? '' : rest.slice(mark + 1);
  if (mode === 'path' && base) {
    if (path === base || path.startsWith(`${base}/`)) path = path.slice(base.length);
    else outside = true;
  }
  const pairs = query
    .split('&')
    .filter(Boolean)
    .map((pair): [string, string] => {
      const eq = pair.indexOf('=');
      const key = decode(eq === -1 ? pair : pair.slice(0, eq));
      return [key, (eq === -1 ? '' : pair.slice(eq + 1)).replace(/\+/g, ' ')];
    });
  return { segments: segmentsOf(path), pairs, outside };
}

/** Parse and format for one route table. */
export function createCodec<R extends Routes>(routes: R, fallback: keyof R & string, options: CodecOptions) {
  const entries = Object.entries(routes).map(([name, spec]) => {
    const pattern = segmentsOf(spec.path);
    const shape: Record<string, z.ZodType> = (spec.schema as any)?.shape ?? {};
    const pathNames = pattern.filter((s) => s.startsWith(':')).map((s) => s.slice(1));
    if ('name' in shape || pathNames.includes('name')) {
      throw new Error(`route "${name}": a param cannot be called "name"`);
    }
    const urlKey = (param: string) => spec.keys?.[param] ?? param;
    const paramOf = new Map(
      Object.keys(shape)
        .filter((param) => !pathNames.includes(param))
        .map((param) => [urlKey(param), param]),
    );
    if (paramOf.size !== Object.keys(shape).filter((param) => !pathNames.includes(param)).length) {
      throw new Error(`route "${name}": two params share one URL key`);
    }
    return { name, spec, pattern, shape, pathNames, urlKey, paramOf, literals: pattern.length - pathNames.length };
  });
  // The most specific pattern wins: '/item/new' before '/item/:id', whatever the order declared.
  const bySpecificity = [...entries].sort((a, b) => b.literals - a.literals);
  const byName = new Map(entries.map((e) => [e.name, e]));
  if (!byName.has(fallback)) throw new Error(`fallback "${fallback}" is not a route`);

  type Entry = (typeof entries)[number];
  /** The route for these params, or `undefined` when they do not satisfy its schema. */
  function build(entry: Entry, params: Record<string, unknown>, query: Set<string>): RouteOf<R> | undefined {
    if (!entry.spec.schema) {
      return { name: entry.name, ...Object.fromEntries(entry.pathNames.map((k) => [k, params[k]])) } as RouteOf<R>;
    }
    // Only what the schema lists: a `.strict()` schema must not trip on an untyped path param.
    const listed = Object.fromEntries(Object.entries(params).filter(([k]) => k in entry.shape));
    let result = entry.spec.schema.safeParse(listed);
    if (!result.success) {
      // A bad query param is dropped (its default applies); a bad path param is a bad URL.
      const rest = { ...listed };
      for (const issue of result.error.issues) {
        const key = String(issue.path[0]);
        if (query.has(key)) delete rest[key];
      }
      result = entry.spec.schema.safeParse(rest);
      // A check across several params that no single drop satisfies: reset the query.
      if (!result.success) {
        for (const key of query) delete rest[key];
        result = entry.spec.schema.safeParse(rest);
      }
    }
    if (!result.success) return undefined;
    const strings = Object.fromEntries(entry.pathNames.filter((k) => !(k in entry.shape)).map((k) => [k, params[k]]));
    return { name: entry.name, ...strings, ...(result.data as object) } as RouteOf<R>;
  }

  function fallbackRoute(): RouteOf<R> {
    const route = build(byName.get(fallback)!, {}, new Set());
    if (!route) throw new Error(`fallback "${fallback}" needs params it has no defaults for`);
    return route;
  }
  fallbackRoute(); // fail at creation, not on the first bad URL

  function match(url: string) {
    const { segments, pairs, outside } = split(url, options);
    const entry = outside
      ? undefined
      : bySpecificity.find(
          (e) =>
            e.pattern.length === segments.length &&
            e.pattern.every((p, i) => p.startsWith(':') || p === decode(segments[i]!)),
        );
    return { entry, segments, pairs };
  }

  return {
    parse(url: string): RouteOf<R> {
      const { entry, segments, pairs } = match(url);
      if (!entry) return fallbackRoute();
      const params: Record<string, unknown> = {};
      const query = new Set<string>();
      for (const [spelled, raw] of pairs) {
        const key = entry.paramOf.get(spelled);
        if (key === undefined) continue;
        params[key] = queryValue(entry.shape[key], raw);
        query.add(key);
      }
      entry.pattern.forEach((p, i) => {
        if (p.startsWith(':')) params[p.slice(1)] = coerce(entry.shape[p.slice(1)], decode(segments[i]!));
      });
      return build(entry, params, query) ?? fallbackRoute();
    },

    format(target: RouteTarget<R> | RouteOf<R>): string {
      const params = target as Record<string, unknown> & { name: string };
      const entry = byName.get(params.name);
      if (!entry) throw new Error(`unknown route "${params.name}"`);
      const path = entry.pattern.map((p) => {
        if (!p.startsWith(':')) return p;
        const value = params[p.slice(1)];
        if (value === undefined || value === null || value === '') {
          throw new Error(`route "${entry.name}" needs "${p.slice(1)}"`);
        }
        return scalarText(value);
      });
      const query = [...entry.paramOf]
        .sort(([a], [b]) => (a < b ? -1 : 1))
        .flatMap(([spelled, key]) => {
          if (params[key] === undefined || params[key] === null) return [];
          const text = paramText(params[key]);
          // What the parser would reject is not written. The check is on the text, because a
          // transformed value does not satisfy its own input schema.
          if (!entry.shape[key]!.safeParse(queryValue(entry.shape[key], text)).success) return [];
          const preset = entry.shape[key]!.safeParse(undefined);
          const isDefault = preset.success && preset.data !== undefined && paramText(preset.data) === text;
          return isDefault ? [] : [`${encodeURIComponent(spelled)}=${text}`];
        });
      const prefix = options.mode === 'hash' ? '#' : options.base;
      return `${prefix}/${path.join('/')}${query.length ? `?${query.join('&')}` : ''}`;
    },

    /**
     * May this URL be rewritten to its canonical spelling? Not when it holds something the table
     * does not know (an unknown path, an OAuth `?code=`, a `#section` anchor): rewriting would
     * destroy it.
     */
    mayRewrite(url: string): boolean {
      if (options.mode === 'hash' && url !== '' && url !== '#' && !url.startsWith('#/')) return false;
      const { entry, pairs } = match(url);
      return !!entry && pairs.every(([key]) => entry.paramOf.has(key));
    },
  };
}
