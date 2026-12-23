# @zodal/store

DataProvider interface, capability discovery, and adapters for zodal.

## Install

```bash
npm install @zodal/store @zodal/core zod@^4
```

## Quick Start

```typescript
import { createInMemoryProvider } from '@zodal/store';

const provider = createInMemoryProvider([
  { id: '1', name: 'Alpha', priority: 3 },
  { id: '2', name: 'Beta', priority: 1 },
]);

// Structured filters (not untyped ColumnFilter[])
const { data, total } = await provider.getList({
  filter: {
    and: [
      { field: 'priority', operator: 'gte', value: 2 },
      { field: 'name', operator: 'contains', value: 'alpha' },
    ],
  },
  sort: [{ id: 'priority', desc: false }],
  pagination: { page: 1, pageSize: 10 },
});

// Capability discovery
const caps = provider.getCapabilities!();
caps.serverSort;  // false (in-memory is client-side)
```

## What's Inside

- **DataProvider\<T\>** -- 7 required + 1 optional CRUD method + `getCapabilities()` + `subscribe?()`
- **FilterExpression** -- structured, serializable filters with AND/OR/NOT composition
- **createInMemoryProvider()** -- full-featured client-side adapter for prototyping/testing
- **withCollectionSearch(provider, collection)** -- text search looks in the collection's searchable fields only. Without it, and without `searchFields`, it looks in every text field but those with a secret name (`apiKey`, `token`, `songKey`)
- **wrapProvider()** -- apply encode/decode codecs to any DataProvider
- **createTieredProvider()** -- a bounded local cache (hot tier, e.g. localStorage) over a remote source of truth (cold tier, e.g. HTTP or S3): fresh cached reads, write-through, LRU eviction past `maxItems`, recency kept in its own `residency` provider, offline reads answered from the cache, best-effort caching (a cache failure never fails a remote success), admission and eviction as policies
- **createAuthAwareProvider()** -- the device's records while signed out, the account's store once signed in, with the device's new or changed records merged up on each sign-in (union by id, newer `updatedAt` wins, or union only for an append-only log); an optional per-account offline cache
- **createFieldHistory()** -- a field's past values, offered back (input history): dedupe moves a repeated value to the top, a cap per scope that never evicts pinned entries, pinned then most recent first, a query filter, `clear`/`restore` for an Undo; entries live in any `DataProvider<HistoryEntry>` (in memory by default, localStorage on one device, a tiered provider across devices). See `docs/research/field-input-history.md`
- **filterToFunction()** -- compile FilterExpression to a predicate for client-side evaluation

## Auth-aware provider: on the device until sign-in, in the account after

```typescript
import { createAuthAwareProvider } from '@zodal/store';

const presets = createAuthAwareProvider({
  local: createLocalStorageProvider({ storageKey: 'presets' }),
  // A stable key per account: the provider object may be new on every call.
  remote: () => (auth.user ? { key: auth.user.id, provider: accountPresets(auth.user) } : null),
  mergeState: createLocalStorageProvider({ storageKey: 'presets:merged' }), // survives reloads
});

presets.onSwitch(({ to, account }) => refreshViews(to, account));
auth.onChange(() => presets.refresh());  // notice sign-in/out at once, merging up now
```

`local` only ever holds the device's own records: signed in, reads and writes go to the account and nothing is written to `local`, so one account's records can never be merged into another, and a record the account deleted is not brought back. On every sign-in, the device records new or changed since they were last merged into that account are merged up (default: union by id, strictly newer `updatedAt` wins, so the local provider must stamp `updatedAt` on every edit; an item in the account's Trash stays there, and so does its mark, `trashField`, `deletedAt` by default: so pass `trashField: false` when your items have a `deletedAt` that is not a mark of `withTrash`; `appendOnly: true` never overwrites; `merge` replaces the rule; `timeOf` reads other timestamp formats). The account is read page by page. Before it writes a record the merge reads the account's own copy, and it brings the content of a bifurcated `local` along (an edit of the content alone must stamp `updatedAt` too, or the merge does not see it). A record that fails does not stop the others: `onMergeError` is given a `MergeIncomplete` that names it, and it is tried again at the next sign-in or `refresh()`, or, unless the account refused it (an error with a `status` of 4xx, other than 401, 408 and 429), at a later operation, after a wait that grows. A `merge` made of several calls of `mergeByUpdatedAt` must add up their results: of the device's records, only those the `result` of a `MergeIncomplete` names are taken for merged. A merge that fails as a whole goes to `onMergeError` too, changes nothing locally, and is retried on the next operation. Give the merge the account's own store, not a cache of it, and a stored `mergeState`: the default one is in memory, so each start compares all records again. An offline cache of an account is opt-in: `cache: (key) => provider` reads the account through `createTieredProvider` over that per-account cache (`tier` passes its options). Optional methods (conditional writes, content) are forwarded to the provider in use and reject when it lacks them; `getCapabilities` reports that provider's.

## Tiered provider: recent items cached on the device

```typescript
import { createTieredProvider } from '@zodal/store';
import { createHttpProvider } from '@zodal/store-http';
import { createLocalStorageProvider } from '@zodal/store-localstorage';

const songs = createTieredProvider({
  cold: createHttpProvider({ baseUrl: '/api/songs' }),                         // source of truth
  hot: createLocalStorageProvider({ storageKey: 'songs:recent' }),           // bounded cache
  residency: createLocalStorageProvider({ storageKey: 'songs:recent:at' }),  // LRU survives reloads
  maxItems: 100,
  isFresh: (song) => song.status === 'complete',  // re-read items still changing remotely
});

await songs.getOne('abc');   // cold on first read, hot afterwards
await songs.cached();        // what is on this device, most recently used first
```

Writes go to the cold tier first and are cached only once it accepted them (a created item is cached; an updated one is refreshed only if it was cached). After a write that failed, the cached items it was for are read again from the cold tier, since it may have been done in part; a copy whose read fails stays. When the cold tier is unreachable (no HTTP status, or a 5xx; `fallbackOn` to change it), `getList` and `getOne` answer from the cache and `onFallback` is told, so the UI can say it is offline; a 404 drops the cached copy. A failing cache (a full quota) is reported to `onCacheError` and never fails an operation the cold tier completed. `admit` (which items are cached) and `selectEvictions` (which leave; least recently used by default) are the policy seams. Content (`getContent`, `getUrl`) stays with the cold tier for now; byte budgets, pins and blob tiering are the next slices of [zodal#115](https://github.com/i2mint/zodal/issues/115).
