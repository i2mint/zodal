/**
 * Zod wrapper peeling: the one definition of which Zod schemas merely wrap another.
 *
 * Inference, secret detection (`schema-secrets.ts`) and the store's provider
 * descriptors all walk through wrappers to reach the schema that says what a
 * value is. They differ in which side of a pipe they want and in what a
 * `z.lazy` whose getter throws means, so those are options here, not copies
 * of the wrapper list (divergent lists are how zodal#35 happened).
 */

import type { z } from 'zod';

/** Zod wrappers that hold a single `innerType` and do not change the value's type. */
export const ZOD_WRAPPER_TYPES: ReadonlySet<string> = new Set([
  'optional',
  'nullable',
  'default',
  'prefault',
  'readonly',
  'catch',
  'nonoptional',
]);

/** How {@link peelZodWrapper} treats the wrappers that are not plain `innerType` holders. */
export interface PeelZodWrapperOptions {
  /**
   * Which side of a pipe to step into. `'output'` (the default) is what a parsed
   * value holds: a `z.codec(z.string(), z.date())` is a date; a `.transform()`
   * output carries no type, so there the input side is used. `'input'` is what a
   * caller writes, which is what secret detection and option snapshots inspect.
   */
  pipe?: 'output' | 'input';
  /**
   * What to do with a `z.lazy`. `'resolve'` (the default) steps into its schema, and
   * stops (returns `undefined`) when the getter throws, as a forward reference not yet
   * initialised does. `'strict'` steps in and lets a throwing getter throw, for callers
   * that must not read "nothing here" off a schema they could not inspect. `'keep'`
   * treats a lazy as not a wrapper.
   */
  lazy?: 'resolve' | 'strict' | 'keep';
}

/**
 * What a pipe does to the value, or `undefined` when `schema` is not a pipe:
 * `'transform'` (a `.transform()`: its output carries no type), `'codec'` (a `z.codec`,
 * which converts between its two sides) or `'plain'` (a `.pipe()` passing the value on
 * unchanged, so it must meet both sides).
 */
export function zodPipeKind(schema: unknown): 'plain' | 'codec' | 'transform' | undefined {
  const def = (schema as any)?._zod?.def;
  if (def?.type !== 'pipe') return undefined;
  if (def.out?._zod?.def?.type === 'transform') return 'transform';
  return def.transform ? 'codec' : 'plain';
}

/**
 * The schema of a `z.lazy`, by its `_zod`; throws what its getter throws.
 *
 * Zod caches it on `_zod.innerType`, so the getter runs once. But after a getter that threw,
 * or that had nothing to give yet, Zod may keep `undefined` there for good, and the schema
 * would never parse again: then the property is made anew, to ask the getter until it answers.
 */
function resolveLazy(zod: any): z.ZodType {
  const askAgain = () =>
    Object.defineProperty(zod, 'innerType', {
      configurable: true,
      get() {
        const value = zod.def.getter();
        if (value) Object.defineProperty(zod, 'innerType', { configurable: true, writable: true, value });
        return value;
      },
    });
  try {
    if (zod.innerType) return zod.innerType;
  } catch (error) {
    askAgain();
    throw error;
  }
  askAgain();
  return zod.innerType;
}

/**
 * One unwrapping step: the schema a wrapper stands for, or `undefined` when `schema` is
 * not a wrapper. Peels the {@link ZOD_WRAPPER_TYPES}, a pipe and (by default) a `z.lazy`.
 */
export function peelZodWrapper(
  schema: unknown,
  { pipe = 'output', lazy = 'resolve' }: PeelZodWrapperOptions = {},
): z.ZodType | undefined {
  const zod = (schema as any)?._zod;
  const def = zod?.def;
  if (!def) return undefined;
  if (ZOD_WRAPPER_TYPES.has(def.type)) return def.innerType;
  if (def.type === 'pipe') {
    if (pipe === 'input') return def.in;
    return zodPipeKind(schema) === 'transform' ? def.in : def.out;
  }
  if (def.type === 'lazy' && lazy !== 'keep') {
    if (lazy === 'strict') return resolveLazy(zod);
    try {
      return resolveLazy(zod);
    } catch {
      return undefined;
    }
  }
  return undefined;
}
