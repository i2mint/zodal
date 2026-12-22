/**
 * The query cases both evaluators answer: this one and `python/zodal_query` (zodal#159).
 * To regenerate the expected answers after a deliberate change: `UPDATE_PARITY=1`.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, it, expect } from 'vitest';
import { compareSortKeys } from '@zodal/core';
import { applyQuery } from '@zodal/store';

const path = fileURLToPath(new URL('../fixtures/query-parity.json', import.meta.url));
const fixture = JSON.parse(readFileSync(path, 'utf8'));
const answer = (params: any) => {
  try {
    const { data, total } = applyQuery(fixture.rows, params, { compare: compareSortKeys });
    return { ids: data.map((r: any) => r.id), total };
  } catch (e) {
    const throws = ['unknown operator', 'not a filter condition'].find((text) => (e as Error).message.toLowerCase().includes(text));
    if (throws) return { throws };
    throw e;
  }
};

if (process.env.UPDATE_PARITY) {
  for (const c of fixture.cases) c.expected = answer(c.params);
  writeFileSync(path, `${JSON.stringify(fixture, null, 1)}\n`);
}

describe('query parity fixture', () => {
  for (const c of fixture.cases) {
    it(c.name, () => expect(answer(c.params)).toEqual(c.expected));
  }
});
