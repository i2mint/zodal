/**
 * The navigation policy: going somewhere pushes, refining or redirecting replaces, the URL
 * already shown is never pushed, and `leave` never leaves the app.
 */

import { createCodec, type CodecOptions, type RouteOf, type RoutePatch, type RouteTarget, type Routes } from './codec.js';
import { createBrowserHistory, type RouteHistory, type RouteMode } from './history.js';

export interface RouterOptions<R extends Routes> {
  routes: R;
  /** The route of an address that matches nothing. It must parse with no params. */
  fallback: keyof R & string;
  /** `'hash'` (default; works for any static server and sub-path) or `'path'`. */
  mode?: RouteMode;
  /** In `'path'` mode, the app's mount point (`'/apps/chess'`). */
  base?: string;
  /** Default: the browser's. A test passes `createMemoryHistory()`. */
  history?: RouteHistory;
  /** Marks history entries this app pushed. Change it when two routers share a page. */
  stateKey?: string;
  /** Timers, for tests. */
  timers?: { setTimeout(fn: () => void, ms: number): unknown; clearTimeout(handle: unknown): void };
}

export interface Router<R extends Routes> {
  /** The route shown now; the same object until the URL changes. */
  current(): RouteOf<R>;
  parse(url: string): RouteOf<R>;
  format(target: RouteTarget<R> | RouteOf<R>): string;
  /** Go somewhere (pushes). `replace` for a redirect. */
  navigate(target: RouteTarget<R> | RouteOf<R>, options?: { replace?: boolean }): void;
  /** Change params of the route shown (filters, search), replacing; optionally debounced. */
  refine(patch: RoutePatch<R>, options?: { debounceMs?: number }): void;
  /**
   * Leave for the parent: Back when the entry below is ours, else replace with `parent`. A
   * browser's Back takes effect later, so do not `navigate` in the same tick.
   */
  leave(parent: RouteTarget<R>): void;
  subscribe(listener: (route: RouteOf<R>) => void): () => void;
}

/**
 * @example
 * ```ts
 * const router = createRouter({
 *   routes: {
 *     home: { path: '/' },
 *     lesson: { path: '/lesson/:id' },
 *     songs: { path: '/songs', schema: z.object({ q: z.string().default(''), page: z.number().default(1) }) },
 *   },
 *   fallback: 'home',
 * });
 * router.navigate({ name: 'lesson', id: 'a' }); // pushes #/lesson/a
 * router.leave({ name: 'home' });               // Back
 * ```
 */
export function createRouter<const R extends Routes>(options: RouterOptions<R>): Router<R> {
  const {
    routes,
    fallback,
    mode = 'hash',
    base = '',
    history = createBrowserHistory(mode),
    stateKey = 'zodalRoute',
    timers = {
      setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms),
      clearTimeout: (h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>),
    },
  } = options;
  const mount = base.replace(/^\/+|\/+$/g, '');
  const codecOptions: CodecOptions = { mode, base: mount && `/${mount}` };
  const codec = createCodec(routes, fallback, codecOptions);

  const listeners = new Set<(route: RouteOf<R>) => void>();
  let cache: { url: string; route: RouteOf<R> } | undefined;
  let announced: string | undefined;
  let unsubscribe: (() => void) | undefined;
  let pending: { patch: RoutePatch<R>; from: string; timer: unknown } | undefined;

  const current = (): RouteOf<R> => {
    const url = history.url();
    if (cache?.url !== url) cache = { url, route: codec.parse(url) };
    return cache.route;
  };

  const cancelPending = () => {
    if (pending) timers.clearTimeout(pending.timer);
    pending = undefined;
  };

  /** Rewrite the address to the one spelling of its route, without a new entry. */
  const canonicalize = () => {
    const url = history.url();
    if (!codec.mayRewrite(url)) return;
    const canonical = codec.format(current());
    if (canonical !== url) history.replace(history.state(), canonical);
  };

  const announce = () => {
    if (history.url() === announced) return; // popstate and hashchange both report one Back
    const url = history.url();
    announced = url;
    const route = current();
    for (const listener of [...listeners]) {
      if (announced !== url) return; // a listener redirected: everyone has heard the newer route
      listener(route);
    }
  };

  const onExternalChange = () => {
    if (history.url() !== announced) cancelPending(); // a refinement of the screen left behind
    canonicalize();
    announce();
  };

  const navigate: Router<R>['navigate'] = (target, { replace = false } = {}) => {
    cancelPending();
    const url = codec.format(target);
    if (url === history.url()) return;
    // The same place spelled differently is not somewhere to go back from.
    if (replace || url === codec.format(current())) history.replace(history.state(), url);
    else history.push({ [stateKey]: true }, url);
    announce();
  };

  canonicalize();
  announced = history.url();

  return {
    current,
    parse: codec.parse,
    format: codec.format,
    navigate,
    refine(patch, { debounceMs = 0 } = {}) {
      const from = history.url();
      const merged = { ...(pending?.from === from ? pending.patch : undefined), ...patch };
      cancelPending();
      const apply = () => {
        pending = undefined;
        // The screen it refines may be gone, with nobody subscribed to notice.
        if (history.url() !== from) return;
        navigate({ ...current(), ...merged } as RouteOf<R>, { replace: true });
      };
      if (debounceMs > 0) pending = { patch: merged, from, timer: timers.setTimeout(apply, debounceMs) };
      else apply();
    },
    leave(parent) {
      cancelPending();
      if ((history.state() as Record<string, unknown> | null)?.[stateKey]) history.back();
      else navigate(parent, { replace: true });
    },
    subscribe(listener) {
      if (listeners.size === 0) {
        unsubscribe = history.subscribe(onExternalChange);
        // The address may have moved while nobody was listening.
        announced = history.url();
      }
      // Its own entry, so subscribing one function twice is two subscriptions.
      const entry = (route: RouteOf<R>) => listener(route);
      listeners.add(entry);
      return () => {
        listeners.delete(entry);
        if (listeners.size === 0) unsubscribe?.();
      };
    },
  };
}
