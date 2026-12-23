/**
 * Evaluating the query language in memory: filter expressions, text search, and the value orders.
 *
 * `filterToFunction` compiles a {@link FilterExpression} into a predicate; `matchesSearch` is the
 * text search; `compareValues` / `compareBinary` / `compareSortKeys` order values. They live in
 * core (moved from `@zodal/store`, which re-exports them) so the in-memory view and selection
 * resolvers (`views.ts`) and every store adapter share one implementation.
 */

import { isSecretFieldName } from './sensitivity.js';
import { FILTER_OPERATORS, type FilterCondition, type FilterExpression } from './types.js';

/**
 * Compile a FilterExpression into a predicate function for client-side evaluation.
 *
 * Throws, when compiling, on an operator that is not one of {@link FILTER_OPERATORS} (a typo, or a
 * filter written by a newer version): it cannot say which items match, and matching every item
 * would widen the filter without a word. So does a condition with no `field`, `{}` included: "no
 * filter" is `undefined`.
 */
export function filterToFunction<T extends Record<string, any>>(
  filter: FilterExpression,
): (item: T) => boolean {
  // Compound: AND
  if ('and' in filter) {
    const predicates = filter.and.map(filterToFunction<T>);
    return (item) => predicates.every((p) => p(item));
  }

  // Compound: OR
  if ('or' in filter) {
    const predicates = filter.or.map(filterToFunction<T>);
    return (item) => predicates.some((p) => p(item));
  }

  // Compound: NOT
  if ('not' in filter) {
    const predicate = filterToFunction<T>(filter.not);
    return (item) => !predicate(item);
  }

  // Leaf: FilterCondition
  return evaluateCondition(filter as FilterCondition);
}

/** Epoch milliseconds of a Date, a date string or a number; anything else is returned as is. */
const toInstant = (v: unknown): unknown =>
  v instanceof Date ? v.getTime() : typeof v === 'string' ? new Date(v).getTime() : v;

const isOrdering = (operator: FilterCondition['operator']): boolean =>
  operator === 'gt' || operator === 'gte' || operator === 'lt' || operator === 'lte';

function evaluateCondition<T extends Record<string, any>>(
  condition: FilterCondition,
): (item: T) => boolean {
  const { field, operator, value } = condition;
  if (typeof field !== 'string') {
    // `{}` or a misspelt `field`. "No filter" is `undefined`, not an empty one that would match every item.
    throw new Error('filterToFunction: not a filter condition ({ field, operator, value }, or and / or / not)');
  }
  if (!(FILTER_OPERATORS as readonly unknown[]).includes(operator)) {
    throw new Error(
      `filterToFunction: unknown operator '${String(operator)}' on field '${String(field)}'; ` +
        `known operators: ${FILTER_OPERATORS.join(', ')}`,
    );
  }

  // Converted once, not per item.
  const dateOperand = Array.isArray(value) ? value.some((v) => v instanceof Date) : value instanceof Date;
  const instants: any = Array.isArray(value) ? value.map(toInstant) : toInstant(value);

  return (item: T) => {
    let fieldValue: any = item[field];
    let operand: any = value;
    let dated = false;
    // A saved filter has been through JSON, where a Date is a string: with a Date on either
    // side, compare instants. Both sides become epoch milliseconds (NaN when unreadable). `null` stays `null`.
    if (fieldValue != null && (fieldValue instanceof Date || dateOperand)) {
      dated = true;
      fieldValue = toInstant(fieldValue);
      operand = instants;
    }
    // `includes` finds NaN in a list; two unreadable dates are not the same instant.
    const listed = (list: unknown[]) => (dated ? list.some((o) => o === fieldValue) : list.includes(fieldValue));

    // An ordering comparison with nothing on either side matches nothing, as in SQL.
    // JavaScript alone would read `null` as 0, so a missing duration would pass `lte 120`.
    if (isOrdering(operator) && (fieldValue == null || value == null)) return false;

    switch (operator) {
      // Equality
      case 'eq':
        return fieldValue === operand;
      case 'ne':
        return fieldValue !== operand;

      // Comparison
      case 'gt':
        return fieldValue > (operand as number);
      case 'gte':
        return fieldValue >= (operand as number);
      case 'lt':
        return fieldValue < (operand as number);
      case 'lte':
        return fieldValue <= (operand as number);

      // String
      case 'contains':
        return typeof fieldValue === 'string' && typeof value === 'string'
          ? fieldValue.toLowerCase().includes(value.toLowerCase())
          : false;
      case 'startsWith':
        return typeof fieldValue === 'string' && typeof value === 'string'
          ? fieldValue.toLowerCase().startsWith(value.toLowerCase())
          : false;
      case 'endsWith':
        return typeof fieldValue === 'string' && typeof value === 'string'
          ? fieldValue.toLowerCase().endsWith(value.toLowerCase())
          : false;

      // Set
      case 'in':
        return Array.isArray(value) ? listed(operand) : false;
      case 'notIn':
        return Array.isArray(value) ? !listed(operand) : true;

      // Array (or a Set: the value of a `z.set` field)
      case 'arrayContains':
        return holds(fieldValue, value);
      case 'arrayContainsAny':
        return Array.isArray(value) && value.some((v) => holds(fieldValue, v));

      // Existence
      case 'isNull':
        return fieldValue == null;
      case 'isNotNull':
        return fieldValue != null;

      default: {
        // Checked above: this only makes the compiler ask for a case when an operator is added.
        const unhandled: never = operator;
        throw new Error(`filterToFunction: operator ${JSON.stringify(unhandled)} has no evaluation`);
      }
    }
  };
}

/** Is `value` one of the entries of this array or Set? */
const holds = (entries: unknown, value: unknown): boolean =>
  Array.isArray(entries) ? entries.includes(value) : entries instanceof Set && entries.has(value);

const rankOf = (v: unknown): number => {
  switch (typeof v) {
    case 'number':
    case 'bigint':
      return 0;
    case 'string':
      return 1;
    case 'boolean':
      return 2;
    case 'object':
      return v instanceof Date ? 3 : 4;
    default:
      return 5; // symbol, function
  }
};

/**
 * Shared fallback for {@link compareValues} and {@link compareBinary}: a total,
 * transitive, engine-independent order for values of different types (numbers,
 * then strings, then booleans, then Dates, then other objects, then the rest; NaN
 * after every other number), so a sort over mixed data is deterministic.
 */
function compareMixed(a: any, b: any): number {
  const ra = rankOf(a);
  const rb = rankOf(b);
  if (ra !== rb) return ra - rb;
  if (ra === 0) {
    const na = Number.isNaN(a);
    const nb = Number.isNaN(b);
    if (na || nb) return na === nb ? 0 : na ? 1 : -1;
  }
  if (ra === 3) return a.getTime() - b.getTime();
  if (ra >= 4) return 0; // objects, symbols, functions: no meaningful order; keep input order
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Default ordering for client-side sort.
 *
 * `null`/`undefined` sort first; strings use `localeCompare`; `Date`s compare by
 * time; values of different types follow a fixed type order. Note that
 * `localeCompare` is locale-aware, so it does not preserve the byte order of keys
 * such as fractional indexes, and it orders `'a'` before `'B'`: use
 * {@link compareBinary} (through {@link ApplyQueryOptions.compare}) for those.
 */
export function compareValues(a: unknown, b: unknown): number {
  if (a === b) return 0;
  if (a == null) return b == null ? 0 : -1;
  if (b == null) return 1;
  if (typeof a === 'string' && typeof b === 'string') return a.localeCompare(b);
  if (a instanceof Date && b instanceof Date) return a.getTime() - b.getTime();
  return compareMixed(a, b);
}

/**
 * Code-point ordering: like {@link compareValues} but strings compare by UTF-16
 * code unit (`'B' < 'a'`), which preserves the order of fractional-index keys and
 * matches a binary (`C`) database collation.
 */
export function compareBinary(a: unknown, b: unknown): number {
  if (a === b) return 0;
  if (a == null) return b == null ? 0 : -1;
  if (b == null) return 1;
  if (typeof a === 'string' && typeof b === 'string') return a < b ? -1 : a > b ? 1 : 0;
  if (a instanceof Date && b instanceof Date) return a.getTime() - b.getTime();
  return compareMixed(a, b);
}

/**
 * The portable order of sort keys, used by the view resolvers (`resolveView`, `applyOrdering`):
 * like {@link compareValues}, but strings are lower-cased and compared by code point, with no
 * locale, so the same saved view sorts the same in a browser, a Node server and a Python server
 * (i2mint/zodal#159 copies this order). `null` / `undefined` first, then numbers (NaN last among
 * them), strings, booleans, Dates, then other objects (equal: a stable sort keeps their order).
 */
export function compareSortKeys(a: unknown, b: unknown): number {
  if (a === b) return 0;
  if (a == null) return b == null ? 0 : -1;
  if (b == null) return 1;
  if (typeof a === 'string' && typeof b === 'string') {
    const x = a.toLowerCase();
    const y = b.toLowerCase();
    return x < y ? -1 : x > y ? 1 : 0;
  }
  return compareMixed(a, b);
}

/** `isSecretFieldName`, asked once per name: every item of a search has the same few. */
const secretNames = new Map<string, boolean>();
function namesSecret(name: string): boolean {
  let isSecret = secretNames.get(name);
  if (isSecret === undefined) {
    if (secretNames.size >= 1000) secretNames.clear(); // records keyed by data
    secretNames.set(name, (isSecret = isSecretFieldName(name)));
  }
  return isSecret;
}

/**
 * Case-insensitive substring search over string fields.
 *
 * Searches `fields` when given, else every own string-valued field of the item
 * except those in `exclude` (content fields, for a content provider) and those whose
 * name says that they hold a secret: a row must not be found by a value that no screen
 * shows. An empty search matches everything.
 */
export function matchesSearch(
  item: Record<string, unknown>,
  search: string,
  fields?: readonly string[],
  exclude?: ReadonlySet<string>,
): boolean {
  if (!search) return true;
  const needle = search.toLowerCase();
  const keys =
    fields ??
    Object.keys(item).filter(
      (k) => typeof item[k] === 'string' && !(exclude && exclude.has(k)) && !namesSecret(k),
    );
  return keys.some((k) => {
    const value = item[k];
    return typeof value === 'string' && value.toLowerCase().includes(needle);
  });
}
