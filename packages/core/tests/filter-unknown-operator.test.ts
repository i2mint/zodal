import { describe, it, expect } from 'vitest';
import { filterToFunction } from '../src/filters.js';
import { FILTER_OPERATORS, type FilterExpression } from '../src/types.js';

describe('filterToFunction: an unknown operator (#197)', () => {
  const typo = { field: 'n', operator: 'gtx', value: 1 } as unknown as FilterExpression;

  it('throws when compiling, naming the operator, the field and the known list, at any depth', () => {
    const known = { field: 'n', operator: 'eq', value: 1 } as const;
    for (const filter of [typo, { and: [known, typo] }, { or: [known, typo] }, { not: typo }] as FilterExpression[]) {
      expect(() => filterToFunction(filter)).toThrow(/unknown operator 'gtx' on field 'n'; known operators: eq, ne, .*isNotNull/);
    }
    expect(() => filterToFunction({ field: 'n' } as never)).toThrow(/unknown operator 'undefined'/);
    expect(() => filterToFunction({ field: 'n', operator: 1n } as never)).toThrow(/unknown operator '1'/);
    for (const none of [{}, [], { feild: 'n', operator: 'isNull' }, { operator: 'eq' }]) expect(() => filterToFunction(none as never)).toThrow(/not a filter condition/);
  });

  it('compiles every known operator', () => {
    for (const operator of FILTER_OPERATORS) expect(typeof filterToFunction({ field: 'n', operator, value: [1] })({ n: 1 })).toBe('boolean');
  });

  it('a name every object inherits is not an operator', () => {
    expect(() => filterToFunction({ field: 'n', operator: 'toString', value: 1 } as never)).toThrow(/unknown operator/);
  });
});
