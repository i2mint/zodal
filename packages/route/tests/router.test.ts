import { describe, it, expect, vi, afterEach } from 'vitest';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { z } from 'zod';
import { createMemoryHistory, createRouter } from '../src/index.js';
import { useRoute } from '../src/react.js';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(() => vi.useRealTimers());

const routes = {
  home: { path: '/' },
  lesson: { path: '/lesson/:id' },
  fresh: { path: '/lesson/new' },
  songs: {
    path: '/songs',
    schema: z.object({
      q: z.string().default(''),
      page: z.number().int().min(1).default(1),
      tags: z.array(z.string()).default([]),
      mine: z.boolean().optional(),
    }),
  },
  node: { path: '/n/:n', schema: z.object({ n: z.number() }) },
} as const;

const make = (initial = '', extra: { mode?: 'hash' | 'path'; base?: string } = {}) => {
  const history = createMemoryHistory(initial);
  return { history, router: createRouter({ routes, fallback: 'home', history, ...extra }) };
};

describe('one spelling per route', () => {
  it('sorts params, drops defaults and round-trips awkward text', () => {
    const { router } = make();
    expect(router.format({ name: 'songs', tags: ['a,b', 'c d'], q: '', page: 1 })).toBe('#/songs?tags=a%2Cb,c%20d');
    const url = router.format({ name: 'songs', q: 'x&y=?#', page: 3, mine: false });
    expect(url).toBe('#/songs?mine=false&page=3&q=x%26y%3D%3F%23');
    expect(router.parse(url)).toEqual({ name: 'songs', q: 'x&y=?#', page: 3, mine: false, tags: [] });
    expect(router.parse(router.format({ name: 'lesson', id: 'a/b ?' }))).toEqual({ name: 'lesson', id: 'a/b ?' });
  });

  it('drops a bad query param, and sends a bad path to the fallback', () => {
    const { router } = make();
    expect(router.parse('#/songs?page=zero&q=a')).toEqual({ name: 'songs', page: 1, q: 'a', tags: [] });
    expect(router.parse('#/n/12')).toEqual({ name: 'node', n: 12 });
    expect(router.parse('#/n/twelve')).toEqual({ name: 'home' });
    expect(router.parse('#/nowhere')).toEqual({ name: 'home' });
    expect(router.parse('#/lesson/100%')).toEqual({ name: 'lesson', id: '100%' });
  });

  it('prefers the literal path over a param', () => {
    expect(make().router.parse('#/lesson/new').name).toBe('fresh');
  });

  it('refuses to format without a path param', () => {
    expect(() => make().router.format({ name: 'lesson', id: '' })).toThrow('needs "id"');
  });

  it('rewrites a non-canonical address in place, but never one holding something unknown', () => {
    expect(make('#/songs?page=1&q=a').history.entries()).toEqual(['#/songs?q=a']);
    expect(make('').history.entries()).toEqual(['#/']);
    expect(make('#section-2').history.entries()).toEqual(['#section-2']);
    const oauth = make('/apps/x/callback?code=abc', { mode: 'path', base: '/apps/x' });
    expect(oauth.history.entries()).toEqual(['/apps/x/callback?code=abc']);
  });

  it('writes paths under the base in path mode', () => {
    const { router } = make('/apps/x/lesson/a', { mode: 'path', base: '/apps/x/' });
    expect(router.current()).toEqual({ name: 'lesson', id: 'a' });
    expect(router.format({ name: 'home' })).toBe('/apps/x/');
    expect(router.parse('/apps/xy/lesson/a')).toEqual({ name: 'home' });
  });
});

describe('where Back lands', () => {
  it('going somewhere pushes, so Back returns to the previous screen', () => {
    const { history, router } = make('#/songs');
    router.navigate({ name: 'lesson', id: 'a' });
    history.back();
    expect(router.current().name).toBe('songs');
  });

  it('refining and redirecting replace', () => {
    const { history, router } = make('#/');
    router.navigate({ name: 'songs' });
    router.refine({ q: 'a' });
    router.refine({ page: 2 });
    expect(history.entries()).toEqual(['#/', '#/songs?page=2&q=a']);
    router.navigate({ name: 'lesson', id: 'b' }, { replace: true });
    history.back();
    expect(router.current().name).toBe('home');
  });

  it('never pushes the address already shown, however it was spelled', () => {
    const { history, router } = make('#/songs?code=1');
    router.navigate({ name: 'songs' });
    router.navigate({ name: 'songs' });
    expect(history.entries()).toEqual(['#/songs']);
  });

  it('leave goes Back inside the app, and replaces from a deep link', () => {
    const inside = make('#/');
    inside.router.navigate({ name: 'lesson', id: 'a' });
    inside.router.refine({});
    inside.router.leave({ name: 'songs' });
    expect(inside.router.current().name).toBe('home');

    const deep = make('#/lesson/a');
    deep.router.leave({ name: 'home' });
    expect(deep.history.left).toBe(false);
    expect(deep.history.entries()).toEqual(['#/']);
  });

  it('debounces refinements, and forgets them when the screen is left', () => {
    vi.useFakeTimers();
    const { history, router } = make('#/');
    router.subscribe(() => {});
    router.navigate({ name: 'songs' });
    router.refine({ q: 'a' }, { debounceMs: 200 });
    router.refine({ page: 2 }, { debounceMs: 200 });
    expect(history.url()).toBe('#/songs');
    vi.advanceTimersByTime(200);
    expect(history.url()).toBe('#/songs?page=2&q=a');
    router.refine({ q: 'b' }, { debounceMs: 200 });
    history.back();
    vi.advanceTimersByTime(200);
    expect(history.url()).toBe('#/');
  });
});

describe('subscribers', () => {
  it('hear navigation, Back and links once each, and nothing after unsubscribing', () => {
    const { history, router } = make('#/');
    const seen: string[] = [];
    const off = router.subscribe((r) => seen.push(r.name));
    router.navigate({ name: 'songs' });
    history.back();
    history.visit('#/lesson/z');
    off();
    history.back();
    expect(seen).toEqual(['songs', 'home', 'lesson']);
    expect(router.current().name).toBe('home');
  });

  it('useRoute re-renders with the route', () => {
    const { history, router } = make('#/');
    const host = document.createElement('div');
    const Screen = () => React.createElement('p', null, useRoute(router).name);
    const root = createRoot(host);
    act(() => root.render(React.createElement(Screen)));
    act(() => router.navigate({ name: 'songs' }));
    expect(host.textContent).toBe('songs');
    act(() => history.back());
    expect(host.textContent).toBe('home');
    act(() => root.unmount());
  });
});

describe('review cases', () => {
  const extra = {
    home: { path: '/' },
    other: { path: '/b' },
    wizard: { path: '/w', schema: z.object({ step: z.union([z.literal(1), z.literal(2)]).default(1) }) },
    cast: { path: '/cast', schema: z.object({ minFame: z.number().default(0) }), keys: { minFame: 'fame' } },
    range: {
      path: '/r',
      schema: z
        .object({ a: z.number().default(0), b: z.number().default(9) })
        .refine((v) => v.a <= v.b),
    },
    doc: { path: '/doc/:id', schema: z.object({}).strict() },
  } as const;
  const build = (initial: string, base?: string) => {
    const history = createMemoryHistory(initial);
    const router = createRouter({ routes: extra, fallback: 'home', history, ...(base ? { mode: 'path', base } : {}) });
    return { history, router };
  };

  it('reads literal unions, aliased keys, strict schemas and cross-param checks', () => {
    const { router } = build('#/');
    expect(router.parse('#/w?step=2')).toEqual({ name: 'wizard', step: 2 });
    expect(router.parse('#/cast?fame=3')).toEqual({ name: 'cast', minFame: 3 });
    expect(router.format({ name: 'cast', minFame: 3 })).toBe('#/cast?fame=3');
    expect(router.parse('#/r?a=5&b=1')).toEqual({ name: 'range', a: 0, b: 9 });
    expect(router.parse('#/doc/x')).toEqual({ name: 'doc', id: 'x' });
    expect(router.format({ name: 'doc', id: 'x' })).toBe('#/doc/x');
  });

  it('never rewrites an address it does not know', () => {
    expect(build('#/v2-screen').history.url()).toBe('#/v2-screen');
    expect(build('/elsewhere/page', 'apps/x').history.url()).toBe('/elsewhere/page');
    expect(build('/apps/x/b', 'apps/x').router.current().name).toBe('other');
  });

  it('writes no value the schema rejects, and types the patch', () => {
    const { history, router } = build('#/cast');
    router.refine({ minFame: Number.NaN });
    expect(history.url()).toBe('#/cast');
    // @ts-expect-error a misspelled param
    router.refine({ minFmae: 1 });
  });

  it('gives later listeners the redirected route last', () => {
    const { router } = build('#/');
    const seen: string[] = [];
    router.subscribe((r) => r.name === 'wizard' && router.navigate({ name: 'other' }, { replace: true }));
    router.subscribe((r) => seen.push(r.name));
    router.navigate({ name: 'wizard' });
    expect(seen).toEqual(['other']);
  });

  it('drops a debounced refinement after Back even with nobody subscribed', () => {
    vi.useFakeTimers();
    const { history, router } = build('#/');
    router.navigate({ name: 'cast' });
    router.refine({ minFame: 2 }, { debounceMs: 50 });
    history.back();
    vi.advanceTimersByTime(50);
    expect(history.entries()).toEqual(['#/', '#/cast']);
    expect(history.url()).toBe('#/');
  });

  it('keeps two subscriptions of one function apart', () => {
    const { router } = build('#/');
    let calls = 0;
    const listener = () => void calls++;
    router.subscribe(listener);
    router.subscribe(listener)();
    router.navigate({ name: 'other' });
    expect(calls).toBe(1);
  });
});

describe('transforms and aliases', () => {
  it('keeps a transformed param in the address', () => {
    const history = createMemoryHistory('#/?tags=a,b');
    const router = createRouter({
      routes: { home: { path: '/', schema: z.object({ tags: z.string().default('').transform((s) => s.split(',').filter(Boolean)) }) } },
      fallback: 'home',
      history,
    });
    expect(history.url()).toBe('#/?tags=a,b');
    expect((router.current() as any).tags).toEqual(['a', 'b']);
  });

  it('refuses two params with one URL key', () => {
    const schema = z.object({ a: z.string().default(''), b: z.string().default('') });
    expect(() =>
      createRouter({ routes: { home: { path: '/', schema, keys: { a: 'b' } } }, fallback: 'home', history: createMemoryHistory() }),
    ).toThrow('share one URL key');
  });
});
