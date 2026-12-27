import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  DEFAULT_TAG_MESSAGES,
  createSuggestionController,
  fromContainsAllFilter,
  fromContainsFilter,
  matchOptions,
  matchOptionGroups,
  optionRaw,
  resolveChoice,
  resolveDraft,
  splitTags,
  toContainsAllFilter,
  toContainsFilter,
  type SuggestionState,
} from '../src/tag-logic.js';

const PRIORITIES = [
  { label: 'Low', value: '1', raw: 1 },
  { label: 'High', value: '3', raw: 3 },
];

describe('resolveDraft', () => {
  const open = { choices: [{ label: 'Design', value: 'design' }], allowCreate: true, selected: [] as unknown[] };

  it('commits a matching choice by label or value, case-insensitively', () => {
    expect(resolveDraft('DESIGN', open)).toEqual({ ok: true, value: 'design', label: 'Design' });
  });

  it('writes back raw for a numeric vocabulary', () => {
    const res = resolveDraft('high', { choices: PRIORITIES, allowCreate: false, selected: [] });
    expect(res).toEqual({ ok: true, value: 3, label: 'High' });
  });

  it('accepts new text only when allowCreate', () => {
    expect(resolveDraft(' fresh ', open)).toEqual({ ok: true, value: 'fresh', label: 'fresh' });
    expect(resolveDraft('fresh', { ...open, allowCreate: false })).toMatchObject({ ok: false, reason: 'notAllowed' });
  });

  it('refuses duplicates, comparing numbers by their string key', () => {
    expect(resolveDraft('Low', { choices: PRIORITIES, allowCreate: false, selected: [1] })).toMatchObject({ ok: false, reason: 'duplicate' });
  });

  it('reads a new value by the element type, and refuses what is none', () => {
    const read = (text: string, elementType?: string) => {
      const got = resolveDraft(text, { choices: [], allowCreate: true, selected: [], elementType });
      return got.ok ? got.value : got.reason;
    };
    expect(['5', ' -1.5 ', '1e3', '0'].map((t) => read(t, 'number'))).toEqual([5, -1.5, 1000, 0]);
    expect(['x', '5x', 'Infinity', 'NaN', '1 2'].map((t) => read(t, 'number'))).toEqual(Array(5).fill('wrongType'));
    expect(['12345678901234567890', '-3', '+3', '1.5', 'x'].map((t) => read(t, 'bigint'))).toEqual([12345678901234567890n, -3n, 3n, 'wrongType', 'wrongType']);
    expect(['True', 'false', 'yes', 'constructor'].map((t) => read(t, 'boolean'))).toEqual([true, false, 'wrongType', 'wrongType']);
    expect(['date', 'object', 'array'].map((type) => read('2026-01-01', type))).toEqual(Array(3).fill('wrongType'));
    expect(['string', 'union', undefined].map((type) => read('5', type))).toEqual(['5', '5', '5']);
  });

  it('a number typed another way is the duplicate it is, and a choice keeps its own value', () => {
    expect(resolveDraft('5.0', { choices: [], allowCreate: true, selected: [5], elementType: 'number' })).toMatchObject({ ok: false, reason: 'duplicate' });
    expect(resolveDraft('high', { choices: PRIORITIES, allowCreate: false, selected: [], elementType: 'number' })).toMatchObject({ ok: true, value: 3 });
    expect(DEFAULT_TAG_MESSAGES.wrongType('5x', 'number')).toBe('5x is not a number');
    expect(DEFAULT_TAG_MESSAGES.wrongType('2026-01-01', 'date')).toBe('2026-01-01 cannot be added here');
  });

  it('stores no other number than the one typed, and shows the one stored', () => {
    const read = (text: string) => resolveDraft(text, { choices: [], allowCreate: true, selected: [], elementType: 'number' });
    expect(['0x10', '9007199254740993', '9007199254740993.0', '1e999'].map((t) => read(t))).toEqual(['0x10', '9007199254740993', '9007199254740993.0', '1e999'].map((label) => ({ ok: false, reason: 'wrongType', label })));
    expect(read('1e3')).toEqual({ ok: true, value: 1000, label: '1000' });
    expect(Object.is((read('-0') as { value: unknown }).value, 0)).toBe(true);
  });

  it('reads a suggestion by the element type too, typed or picked', () => {
    const suggested = [{ value: '5', label: '5' }, { value: 'x', label: 'x' }, { value: '7', label: 'Seven' }];
    const open = { choices: suggested, allowCreate: true, selected: [], elementType: 'number' };
    expect(resolveDraft('5', open)).toEqual({ ok: true, value: 5, label: '5' });
    expect(resolveDraft('seven', open)).toEqual({ ok: true, value: 7, label: 'Seven' });
    expect(resolveChoice(suggested[0]!, [], { elementType: 'number' })).toEqual({ ok: true, value: 5, label: '5' });
    expect(resolveChoice(suggested[0]!, [5], { elementType: 'number' })).toMatchObject({ ok: false, reason: 'duplicate' });
    expect(resolveChoice(suggested[1]!, [], { elementType: 'number' })).toMatchObject({ ok: false, reason: 'wrongType' });
    expect(resolveDraft('x', { choices: suggested, allowCreate: false, selected: [], elementType: 'date' })).toMatchObject({ ok: false, reason: 'wrongType' });
    expect(resolveChoice(suggested[0]!, [])).toEqual({ ok: true, value: '5', label: '5' });
  });

  it('treats blank text as empty', () => {
    expect(resolveDraft('   ', open)).toMatchObject({ ok: false, reason: 'empty' });
  });
});

describe('optionRaw', () => {
  it('writes a bigint choice back as a bigint, others as their raw or string value', () => {
    const big = { label: '2', value: '2', kind: 'bigint' as const };
    expect(optionRaw(big)).toBe(2n);
    expect(resolveChoice(big, [])).toEqual({ ok: true, value: 2n, label: '2' });
    expect(optionRaw(PRIORITIES[0])).toBe(1);
    expect(optionRaw({ label: 'No', value: 'false', raw: false })).toBe(false);
    expect(optionRaw({ label: 'Design', value: 'design' })).toBe('design');
  });
});

describe('matchOptions and splitTags', () => {
  it('matches label or value, skips selected values, respects the limit', () => {
    const opts = [
      { label: 'Alpha', value: 'a' },
      { label: 'Alpine', value: 'b' },
      { label: 'Beta', value: 'c' },
    ];
    expect(matchOptions(opts, 'alp', ['a'], 10).map((o) => o.value)).toEqual(['b']);
    expect(matchOptions(opts, '', [], 2)).toHaveLength(2);
    expect(matchOptions(opts, '', [], 0)).toEqual([]);
  });

  const words = (...values: string[]) => values.map((value) => ({ value, label: value }));
  const shown = (options: readonly { value: string }[]) => options.map((o) => o.value);

  it('puts what starts with the query first when asked, and keeps the order given within each part', () => {
    const opts = words('warm song', 'song', 'birdsong', 'Songbook', 'cry');
    expect(shown(matchOptions(opts, 'song', [], 10))).toEqual(['warm song', 'song', 'birdsong', 'Songbook']);
    expect(shown(matchOptions(opts, ' SONG', [], 10, { order: 'prefixFirst' }))).toEqual(['song', 'Songbook', 'warm song', 'birdsong']);
    // The limit is applied after the ordering: a late prefix match is not lost to early substring ones.
    expect(shown(matchOptions(opts, 'song', [], 2, { order: 'prefixFirst' }))).toEqual(['song', 'Songbook']);
    expect(shown(matchOptions(opts, '', [], 10, { order: 'prefixFirst' }))).toEqual(shown(opts));
  });

  it('matches in groups: each value once, a limit for each group, no empty groups', () => {
    const groups = [
      { id: 'here', label: 'Here', options: words('laugh', 'song', 'birdsong') },
      { id: 'all', label: 'Everywhere', options: words('song', 'songbook', 'laugh', 'cry') },
    ];
    const read = (...a: [string, string[], number]) => matchOptionGroups(groups, ...a).map((g) => [g.id, shown(g.options)]);
    expect(read('song', [], 10)).toEqual([['here', ['song', 'birdsong']], ['all', ['songbook']]]);
    // `birdsong` found no room in the first group; nothing of the first group turns up in the second.
    expect(read('song', [], 1)).toEqual([['here', ['song']], ['all', ['songbook']]]);
    expect(read('', ['laugh'], 10)).toEqual([['here', ['song', 'birdsong']], ['all', ['songbook', 'cry']]]);
    expect(read('cry', [], 10)).toEqual([['all', ['cry']]]);
    expect(read('none', [], 10)).toEqual([]);
  });

  it('splits on commas and newlines and drops blanks', () => {
    expect(splitTags('a, b,,\nc ')).toEqual(['a', 'b', 'c']);
  });
});

describe('the contains filter value', () => {
  it('is undefined when nothing is selected', () => {
    expect(toContainsFilter('tags', [])).toBeUndefined();
  });

  it('is arrayContainsAny even for one value', () => {
    expect(toContainsFilter('tags', ['a'])).toEqual({ field: 'tags', operator: 'arrayContainsAny', value: ['a'] });
  });

  it('reads back a condition, a bare array, or a scalar', () => {
    expect(fromContainsFilter({ field: 'tags', operator: 'arrayContainsAny', value: [1, 2] })).toEqual([1, 2]);
    expect(fromContainsFilter({ field: 'tags', operator: 'arrayContains', value: 'x' })).toEqual(['x']);
    expect(fromContainsFilter(['a'])).toEqual(['a']);
    expect(fromContainsFilter('a')).toEqual(['a']);
    expect(fromContainsFilter(undefined)).toEqual([]);
  });
});

describe('the all-of filter value (#205)', () => {
  const has = (field: string, value: unknown) => ({ field, operator: 'arrayContains', value });

  it('writes one arrayContains per value, a single one bare, and nothing when empty', () => {
    expect(toContainsAllFilter('tags', ['x', 2])).toEqual({ and: [has('tags', 'x'), has('tags', 2)] });
    expect(toContainsAllFilter('tags', ['x'])).toEqual(has('tags', 'x'));
    expect(toContainsAllFilter('tags', [])).toBeUndefined();
  });

  it('reads back what it wrote, an any-of value, a bare array or a single value', () => {
    for (const values of [[], ['x'], ['x', 2]]) expect(fromContainsAllFilter('tags', toContainsAllFilter('tags', values))).toEqual(values);
    expect(fromContainsAllFilter('tags', { field: 'tags', operator: 'arrayContainsAny', value: ['x', 'y'] })).toEqual(['x', 'y']);
    expect(fromContainsAllFilter('tags', ['x', 'y'])).toEqual(['x', 'y']);
    expect(fromContainsAllFilter('tags', 'x')).toEqual(['x']);
    expect(fromContainsAllFilter('tags', null)).toEqual([]);
  });

  it("keeps only its own field's conditions, and leaves out what it could not write back as all-of", () => {
    expect(fromContainsAllFilter('tags', { and: [has('other', 'z')] })).toEqual([]);
    expect(fromContainsAllFilter('tags', has('other', 'z'))).toEqual([]);
    const values = { field: 'tags', value: 'x' };
    for (const operator of ['ne', 'notIn', 'eq']) expect(fromContainsAllFilter('tags', { ...values, operator })).toEqual([]);
    for (const other of [{ or: [has('tags', 'x')] }, { not: has('tags', 'x') }]) expect(fromContainsAllFilter('tags', other)).toEqual([]);
    expect(fromContainsAllFilter('tags', { and: [{ field: 'tags', operator: 'arrayContainsAny', value: ['x'] }] })).toEqual(['x']);
    const any = { field: 'tags', operator: 'arrayContainsAny', value: ['p', 'q'] };
    expect(fromContainsAllFilter('tags', { and: [has('tags', 'x'), any, { not: has('tags', 'n') }, has('other', 'z'), null] })).toEqual(['x']);
  });
});

describe('createSuggestionController', () => {
  afterEach(() => vi.useRealTimers());

  function setup(suggest: any, { debounceMs = 100, limit = 3 } = {}) {
    const states: SuggestionState[] = [];
    const c = createSuggestionController({ suggest, field: 'tags', debounceMs, limit, onUpdate: (s) => states.push(s) });
    return { c, states, last: () => states[states.length - 1] };
  }

  it('debounces, then calls suggest with the field, an AbortSignal and the limit', async () => {
    vi.useFakeTimers();
    const suggest = vi.fn().mockResolvedValue([]);
    const { c, last } = setup(suggest);
    c.request('a');
    c.request('ab');
    expect(last().status).toBe('loading');
    expect(suggest).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(100);
    expect(suggest).toHaveBeenCalledTimes(1);
    const [query, field, opts] = suggest.mock.calls[0];
    expect([query, field, opts.limit]).toEqual(['ab', 'tags', 3]);
    expect(opts.signal).toBeInstanceOf(AbortSignal);
  });

  it('aborts the previous request and ignores its late result', async () => {
    const resolvers: Array<(v: any) => void> = [];
    const signals: AbortSignal[] = [];
    // A source that ignores its signal and resolves out of order.
    const suggest = vi.fn((_q: string, _f: string, o: any) => {
      signals.push(o.signal);
      return new Promise((r) => resolvers.push(r));
    });
    const { c, states, last } = setup(suggest, { debounceMs: 0 });
    c.request('a');
    c.request('ab');
    expect(signals[0].aborted).toBe(true);
    expect(signals[1].aborted).toBe(false);
    resolvers[1]([{ value: 'abc', label: 'abc' }]);
    await Promise.resolve();
    resolvers[0]([{ value: 'stale', label: 'stale' }]);
    await new Promise((r) => setTimeout(r, 0));
    expect(last()).toMatchObject({ status: 'ready', query: 'ab', items: [{ value: 'abc', label: 'abc' }] });
    expect(states.some((s) => s.items.some((i) => i.value === 'stale'))).toBe(false);
  });

  it('enforces the limit even if the source does not', async () => {
    const suggest = () => ['a', 'b', 'c', 'd', 'e'].map((v) => ({ value: v, label: v }));
    const { c, last } = setup(suggest, { debounceMs: 0, limit: 2 });
    c.request('x');
    await new Promise((r) => setTimeout(r, 0));
    expect(last().items).toHaveLength(2);
  });

  it('reports a failure as an error state, and cancel drops a pending result', async () => {
    const { c, last } = setup(() => Promise.reject(new Error('down')), { debounceMs: 0 });
    c.request('x');
    await new Promise((r) => setTimeout(r, 0));
    expect(last().status).toBe('error');

    let resolve!: (v: any) => void;
    const slow = setup(() => new Promise((r) => (resolve = r)), { debounceMs: 0 });
    slow.c.request('y');
    slow.c.cancel();
    resolve([{ value: 'y', label: 'y' }]);
    await new Promise((r) => setTimeout(r, 0));
    expect(slow.last().status).toBe('loading');
  });
});
