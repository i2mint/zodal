import { describe, expect, it } from 'vitest';
import { filterToFunction } from '../src/filters.js';
import type { FilterExpression } from '../src/types.js';

const items = [{ id: 'short', d: 60 }, { id: 'zero', d: 0 }, { id: 'null', d: null }, { id: 'absent' }];
const ids = (filter: FilterExpression) => items.filter(filterToFunction(filter)).map((i) => i.id);

describe('ordering comparisons and missing values (zodal#158)', () => {
  it('never match a null or absent field', () => {
    expect(ids({ field: 'd', operator: 'lte', value: 120 })).toEqual(['short', 'zero']);
    expect(ids({ field: 'd', operator: 'lt', value: 1 })).toEqual(['zero']);
    expect(ids({ field: 'd', operator: 'gte', value: 0 })).toEqual(['short', 'zero']);
    expect(ids({ field: 'd', operator: 'gt', value: -1 })).toEqual(['short', 'zero']);
  });

  it('never match against a null filter value', () => {
    for (const operator of ['gt', 'gte', 'lt', 'lte'] as const) {
      expect(ids({ field: 'd', operator, value: null })).toEqual([]);
    }
  });

  it('leave `not` as plain negation, so it keeps the items with no value', () => {
    expect(ids({ not: { field: 'd', operator: 'gt', value: 30 } })).toEqual(['zero', 'null', 'absent']);
  });
});
