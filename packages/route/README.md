# @zodal/route

Typed URL state from zod schemas, with the Back-button policy built in. **Private until its first deliberate publish** (see the `publish` skill).

```ts
import { z } from 'zod';
import { createRouter } from '@zodal/route';
import { useRoute } from '@zodal/route/react';

const router = createRouter({
  routes: {
    home: { path: '/' },
    lesson: { path: '/lesson/:id' },
    songs: { path: '/songs', schema: z.object({ q: z.string().default(''), page: z.number().default(1) }) },
  },
  fallback: 'home',
});

router.navigate({ name: 'lesson', id: 'a' });  // going somewhere pushes
router.refine({ q: 'ar' }, { debounceMs: 200 }); // refining replaces
router.leave({ name: 'home' });                 // Back if the entry below is ours, else replace
const route = useRoute(router);                 // or router.subscribe(...)
```

- One spelling per route: query params sorted, defaults left out, lists comma-joined. A non-canonical address is rewritten in place, except one holding something the table does not know (`?code=…`, a `#section` anchor).
- A bad query param falls back to its default; an address matching nothing is the `fallback` route.
- `mode: 'hash'` (default) or `'path'` with `base`.
- `keys: { minFame: 'fame' }` on a route keeps an existing link's spelling.
- `@zodal/route/react` needs React; with Preact or no framework use `router.subscribe`.
- An empty string inside a list is lost, and a `string | number` param reads as a string.
- Schemas describe URL text: numbers, booleans, enums, strings and lists of them; use `z.coerce.date()` for dates. Transforms do not round-trip.

## Testing where Back lands

```ts
const history = createMemoryHistory('#/');
const router = createRouter({ routes, fallback: 'home', history });
router.navigate({ name: 'songs' });
history.back();
expect(router.current().name).toBe('home');
```
