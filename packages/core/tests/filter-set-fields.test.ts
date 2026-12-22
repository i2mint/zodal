import { describe, it, expect } from 'vitest';
import { filterToFunction } from '../src/filters.js';

/** #209: the value of a `z.set` field is a Set, and its inferred filter is `arrayContainsAny`. */
describe('arrayContains / arrayContainsAny on a Set', () => {
  const matches = (operator: 'arrayContains' | 'arrayContainsAny', value: unknown, tags: unknown) =>
    filterToFunction<{ tags: unknown }>({ field: 'tags', operator, value })({ tags });

  it.each([['array', (...v: unknown[]) => v], ['Set', (...v: unknown[]) => new Set(v)]] as const)('%s', (_kind, of) => {
    expect(matches('arrayContains', 'a', of('a', 'b'))).toBe(true);
    expect(matches('arrayContains', 'c', of('a', 'b'))).toBe(false);
    expect(matches('arrayContains', '1', of(1))).toBe(false);
    expect(matches('arrayContains', NaN, of(NaN))).toBe(true);
    expect(matches('arrayContainsAny', ['c', 'b'], of('a', 'b'))).toBe(true);
    expect(matches('arrayContainsAny', ['c'], of('a', 'b'))).toBe(false);
    expect(matches('arrayContainsAny', [], of('a'))).toBe(false);
    expect(matches('arrayContainsAny', 'a', of('a'))).toBe(false);
  });

  it('nothing else holds entries: a string, a Map, null', () => {
    for (const other of ['abc', new Map([['a', 1]]), null, undefined, { a: 1 }]) {
      expect(matches('arrayContains', 'a', other)).toBe(false);
      expect(matches('arrayContainsAny', ['a'], other)).toBe(false);
    }
  });
});
