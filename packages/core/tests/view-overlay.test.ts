/**
 * Views as overlays (i2mint/zodal#155): whole parts set or cleared, in the lossless layer form
 * zodal-dials uses, and their resolution with provenance.
 */
import { describe, it, expect } from 'vitest';
import { ViewOverlaySchema, splitViewOverlay, withForeignParts, applyViewOverlay, jsonEqual, resolveViewLayers, viewOverlay, viewParts, fromViewParts } from '../src/index.js';

const base = { membership: {}, ordering: { kind: 'sort' as const, keys: [{ field: 'title' }] }, presentation: { mode: 'table' } };

describe('view overlays', () => {
  it('records the parts that differ, whole, and the parts cleared; applying it gives the view back', () => {
    const view = { membership: { rule: { search: 'blue' } }, presentation: { mode: 'grid', groupBy: null } };
    const o = viewOverlay(base, view);
    expect(o).toEqual({ values: { 'membership.rule.search': 'blue', 'presentation.mode': 'grid', 'presentation.groupBy': null }, unset: ['ordering'] });
    expect(applyViewOverlay(base, o)).toEqual(view);
    expect(viewOverlay(view, view)).toEqual({ values: {}, unset: [] });
  });

  it('keeps a null inside a filter (RFC 7386 would read it as a deletion)', () => {
    const view = { ...base, membership: { rule: { filter: { field: 'genre', operator: 'ne' as const, value: null } } } };
    const stored = JSON.parse(JSON.stringify(viewOverlay(base, view)));
    expect(applyViewOverlay(base, ViewOverlaySchema.parse(stored) as never).membership).toEqual(view.membership);
  });

  it('the filter and the search are separate parts: a search typed over a view keeps the filter below it moving', () => {
    const team = { ...base, membership: { rule: { filter: { field: 'genre', operator: 'eq' as const, value: 'jazz' } } } };
    const mine = viewOverlay(team, { ...team, membership: { rule: { ...team.membership.rule, search: 'blue' } } });
    expect(mine).toEqual({ values: { 'membership.rule.search': 'blue' }, unset: [] });
    const teamNow = { ...base, membership: { rule: { filter: { field: 'genre', operator: 'eq' as const, value: 'rock' } } } };
    expect(applyViewOverlay(teamNow, mine).membership.rule).toEqual({ filter: { field: 'genre', operator: 'eq', value: 'rock' }, search: 'blue' });
  });

  it('a filter and an ordering are atoms: a base that changes their shape cannot break a view made over it', () => {
    const mine = viewOverlay(base, { ...base, ordering: { kind: 'sort', keys: [{ field: 'plays', desc: true }] } });
    const newBase = { ...base, ordering: { kind: 'score' as const, by: 'search' } };
    expect(applyViewOverlay(newBase, mine).ordering).toEqual({ kind: 'sort', keys: [{ field: 'plays', desc: true }] });
  });

  it('reads part by part: what this version cannot read is set aside, never the whole view, and written back', () => {
    expect(ViewOverlaySchema.safeParse('nope').success).toBe(false);
    expect(ViewOverlaySchema.parse({})).toEqual({ values: {}, unset: [] });
    const raw = {
      values: { 'presentation.mode': 'grid', 'presentation.zoom': 3, ordering: { kind: 'random' } },
      unset: ['membership.future', 'presentation.density'],
    };
    const { overlay, foreign } = splitViewOverlay(raw);
    expect(overlay).toEqual({ values: { 'presentation.mode': 'grid' }, unset: ['presentation.density'] });
    expect(foreign).toEqual({ values: { 'presentation.zoom': 3, ordering: { kind: 'random' } }, unset: ['membership.future'], kept: {} });
    // This version changes the mode and sets an ordering of its own: the rest comes back as it was.
    const written = withForeignParts({ values: { 'presentation.mode': 'list' }, unset: ['presentation.density'] }, foreign);
    expect(written).toEqual({ values: { 'presentation.mode': 'list', 'presentation.zoom': 3, ordering: { kind: 'random' } }, unset: ['presentation.density', 'membership.future'] });
    expect(withForeignParts({ values: { ordering: { kind: 'sort', keys: [] } }, unset: [] }, foreign).values.ordering).toEqual({ kind: 'sort', keys: [] });
  });

  it('parts round-trip', () => {
    const v = { membership: { rule: { search: 'x' }, pinned: ['1'], limit: 5 }, ordering: { kind: 'manual' as const, ids: ['1'] }, presentation: { columns: ['a'] } };
    expect(fromViewParts(viewParts(v))).toEqual(v);
  });

  it('jsonEqual ignores key order and undefined keys', () => {
    expect(jsonEqual({ a: 1, b: [1, { c: 2 }] }, { b: [1, { c: 2 }], a: 1, z: undefined })).toBe(true);
    expect(jsonEqual([1, 2], [2, 1])).toBe(false);
    expect(jsonEqual({ a: 1 }, { a: '1' })).toBe(false);
  });
});

describe('view layers', () => {
  it('resolves overlays in order, with the source of each part', () => {
    const team = viewOverlay(base, { ...base, ordering: { kind: 'sort', keys: [{ field: 'plays', desc: true }] } });
    const mine = viewOverlay(base, { ...base, membership: { rule: { search: 'blue' } }, presentation: { mode: 'grid' } });
    const { view, provenance } = resolveViewLayers(base, [{ source: 'team', overlay: team }, { source: 'mine', overlay: { ...mine, values: { 'membership.rule.search': 'blue', 'presentation.mode': 'grid' } } }]);
    expect(view).toEqual({ membership: { rule: { search: 'blue' } }, ordering: { kind: 'sort', keys: [{ field: 'plays', desc: true }] }, presentation: { mode: 'grid' } });
    expect(provenance).toEqual({ 'membership.rule.search': 'mine', ordering: 'team', 'presentation.mode': 'mine' });
  });

  it('a layer that clears a part takes its provenance away', () => {
    const { view, provenance } = resolveViewLayers(base, [{ source: 'mine', overlay: { values: {}, unset: ['ordering'] } }]);
    expect(view.ordering).toBeUndefined();
    expect(provenance.ordering).toBeUndefined();
  });
});

describe('foreign parts named like Object.prototype fields (#187)', () => {
  it('keeps a stored part named __proto__ as an own field and writes it back', () => {
    const raw = JSON.parse('{"values":{"__proto__":{"x":1},"presentation.mode":"grid"},"unset":[]}');
    const { foreign } = splitViewOverlay(raw);
    expect(Object.keys(foreign.values)).toEqual(['__proto__']);
    expect(Object.getPrototypeOf(foreign.values)).toBe(Object.prototype);
    const written = withForeignParts({ values: {}, unset: [] }, foreign);
    expect(Object.keys(written.values)).toEqual(['__proto__']);
    expect(JSON.parse(JSON.stringify(written)).values).toEqual(JSON.parse('{"__proto__":{"x":1}}'));
  });

  it('withForeignParts takes foreign parts built without kept', () => {
    expect(withForeignParts({ values: {}, unset: [] }, { values: { 'membership.rule.vector': [1] }, unset: [] }).values).toEqual({ 'membership.rule.vector': [1] });
  });
});
