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
