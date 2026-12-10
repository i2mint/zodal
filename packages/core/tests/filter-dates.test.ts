import { describe, expect, it } from 'vitest';
import { filterToFunction } from '../src/filters.js';
import type { FilterExpression } from '../src/types.js';

const items = [
  { id: 'jan', at: new Date('2026-01-01T00:00:00Z'), iso: '2026-01-01T00:00:00Z' },
  { id: 'mar', at: new Date('2026-03-01T00:00:00Z'), iso: '2026-03-01T00:00:00Z' },
  { id: 'none', at: null },
];
const ids = (filter: FilterExpression) => items.filter(filterToFunction(filter)).map((i) => i.id);
const mar = '2026-03-01T00:00:00.000Z';

describe('Date values in filters (zodal#171)', () => {
  it('compares a Date field with the string a saved filter holds', () => {
    expect(ids({ field: 'at', operator: 'lt', value: mar })).toEqual(['jan']);
    expect(ids({ field: 'at', operator: 'gte', value: mar })).toEqual(['mar']);
    expect(ids({ field: 'at', operator: 'eq', value: mar })).toEqual(['mar']);
    expect(ids({ field: 'at', operator: 'ne', value: mar })).toEqual(['jan', 'none']);
    expect(ids({ field: 'at', operator: 'in', value: [new Date(mar)] })).toEqual(['mar']);
    expect(ids({ field: 'at', operator: 'notIn', value: [new Date(mar)] })).toEqual(['jan', 'none']);
  });

  it('compares a string field with a Date value', () => {
    expect(ids({ field: 'iso', operator: 'gt', value: new Date('2026-02-01') })).toEqual(['mar']);
    expect(ids({ field: 'iso', operator: 'eq', value: new Date(mar) })).toEqual(['mar']);
  });

  it('matches nothing against an unreadable date, and leaves plain strings alone', () => {
    expect(ids({ field: 'at', operator: 'gt', value: 'soon' })).toEqual([]);
    expect(ids({ field: 'iso', operator: 'eq', value: mar })).toEqual([]);
  });

  it('keeps isNull working', () => {
    expect(ids({ field: 'at', operator: 'isNull', value: null })).toEqual(['none']);
  });
});

describe('unreadable dates in lists', () => {
  it('does not find one unreadable date in another', () => {
    expect(
      filterToFunction({ field: 'a', operator: 'in', value: [new Date(mar), 'unknown'] })({ a: 'tbd' }),
    ).toBe(false);
  });
});
