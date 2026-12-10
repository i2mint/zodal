/** The React binding: the current route as state. */

import { useSyncExternalStore } from 'react';
import type { RouteOf, Routes } from './codec.js';
import type { Router } from './router.js';

/** The route shown now; the component re-renders when it changes. */
export function useRoute<R extends Routes>(router: Router<R>): RouteOf<R> {
  return useSyncExternalStore(router.subscribe, router.current, router.current);
}
