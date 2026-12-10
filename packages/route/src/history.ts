/**
 * The session history a router drives, behind one small interface: the browser's, or an
 * in-memory one a test can read to see where Back lands.
 */

/** What a router needs from a session history. */
export interface RouteHistory {
  /** The part of the address the router owns: the hash (`#/…`), or path and query. */
  url(): string;
  /** The current entry's state. */
  state(): unknown;
  push(state: unknown, url: string): void;
  replace(state: unknown, url: string): void;
  back(): void;
  /** Told when the entry changes other than through `push` / `replace` (Back, a link, a typed address). */
  subscribe(listener: () => void): () => void;
}

export type RouteMode = 'hash' | 'path';

/** `window.history`. A push also scrolls to the top: a new screen starts at its beginning. */
export function createBrowserHistory(mode: RouteMode = 'hash'): RouteHistory {
  return {
    url: () => (mode === 'hash' ? window.location.hash : window.location.pathname + window.location.search),
    state: () => window.history.state,
    push(state, url) {
      window.history.pushState(state, '', url);
      window.scrollTo(0, 0);
    },
    replace(state, url) {
      // In path mode the fragment is not the router's: keep it while the page stays the same.
      const samePage = mode === 'path' && url.split('?')[0] === window.location.pathname;
      window.history.replaceState(state, '', samePage ? url + window.location.hash : url);
    },
    back: () => window.history.back(),
    subscribe(listener) {
      window.addEventListener('popstate', listener);
      window.addEventListener('hashchange', listener);
      return () => {
        window.removeEventListener('popstate', listener);
        window.removeEventListener('hashchange', listener);
      };
    },
  };
}

/** An in-memory {@link RouteHistory} for tests; `back()` is synchronous. */
export interface MemoryHistory extends RouteHistory {
  forward(): void;
  /** A link or a typed address: a new entry with no state, announced like the browser's. */
  visit(url: string): void;
  /** The URLs of every entry, oldest first. */
  entries(): string[];
  /** True once `back()` was called on the first entry: the person would have left the app. */
  readonly left: boolean;
}

export function createMemoryHistory(initial = ''): MemoryHistory {
  let stack = [{ url: initial, state: null as unknown }];
  let at = 0;
  let left = false;
  const listeners = new Set<() => void>();
  const announce = () => [...listeners].forEach((l) => l());
  const push = (state: unknown, url: string) => {
    stack = [...stack.slice(0, at + 1), { url, state }];
    at += 1;
  };
  return {
    url: () => stack[at]!.url,
    state: () => stack[at]!.state,
    push,
    replace(state, url) {
      stack[at] = { url, state };
    },
    back() {
      if (at === 0) {
        left = true;
        return;
      }
      at -= 1;
      announce();
    },
    forward() {
      if (at === stack.length - 1) return;
      at += 1;
      announce();
    },
    visit(url) {
      push(null, url);
      announce();
    },
    entries: () => stack.map((e) => e.url),
    get left() {
      return left;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
  };
}
