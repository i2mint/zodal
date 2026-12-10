// @zodal/route — typed URL state from zod schemas, with the Back-button policy built in

export { createRouter } from './router.js';
export type { Router, RouterOptions } from './router.js';
export { createBrowserHistory, createMemoryHistory } from './history.js';
export type { RouteHistory, MemoryHistory, RouteMode } from './history.js';
export type { RouteSpec, Routes, RouteOf, RouteTarget, RoutePatch } from './codec.js';
