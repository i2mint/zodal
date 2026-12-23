# Known Issues & Limitations

## Ordering filters and missing values (behaviour change)

**Change**: `gt` / `gte` / `lt` / `lte` never match a `null` or missing field, nor a `null` filter value (i2mint/zodal#158). Before, JavaScript read `null` as `0`, so a missing duration passed `lte 120`.

**Note**: `not` is plain negation, so `not gt 30` keeps the items with no value; SQL, and a server adapter pushing it down as `lte 30`, drop them.

## An unknown filter operator throws (behaviour change)

**Change**: `filterToFunction` throws when it compiles a condition whose operator is not in `FILTER_OPERATORS`, naming the operator, the field and the known list (i2mint/zodal#197); before, such a condition matched every item. A condition with no `field` throws too, `{}` included: "no filter" is `undefined` (`None` in Python), not `{}`. It affects the in-memory provider, every adapter that filters with it, and the Python evaluator (`ValueError`). Check a filter from outside (a link, a file, a newer version) with `FilterExpressionSchema.safeParse` before using it.

## Dates in filters

**Change**: when the field or the filter value is a `Date`, `eq` `ne` `in` `notIn` and the comparisons compare instants, parsing a string on the other side (i2mint/zodal#171). A filter on two plain strings still compares them as strings. `arrayContains` and `arrayContainsAny` still compare Dates by identity. The Python evaluator reads ISO 8601 (with `T` or a space), not the other strings JavaScript's `Date` guesses at, nor years beyond 9999.

## A closed choice is picked, whatever its name (behaviour change)

**Change**: a field name (`description`, `notes`, `email`, `media`...) or a string format no longer gives a closed choice (an enum, literals, curated `choices`, or an array of them) a free-text widget or the `content` storage role (i2mint/zodal#204): `description: z.enum([...])` is a `select`. An `editWidget` or `storageRole` the author sets still wins. In a bifurcated collection such a field moves from the content store to the metadata store: set `storageRole: 'content'` on it to keep reading values already stored there.

## The Undo window of `undoable` mutations is 10 s (behaviour change)

**Change**: `createMutations` offers Undo for `DEFAULT_UNDO_SECONDS` (10, was 5), as the [undo-toast research](https://github.com/thorwhalen/undo-toast/blob/main/docs/research/undo-toast-standard.md) recommends for a deferred action (i2mint/zodal#146). Pass `undoSeconds` for another length, such as the user's own preference.

## A mutation is asked of an item, not of an id (behaviour change)

**Change**: `updateItem` and `deleteItem` on the row of a create that is still open go to the item that create stores, under whatever id the provider gives it; the id made up for the row (`newId`) keeps meaning that item (i2mint/zodal#236). When the create is refused they are not sent and end as `failed`, since another item may have the id (i2mint/zodal#242); when it is undone they are dropped with it. An update whose item was deleted since is not sent either, and a second delete of a deleted item counts as done.

The host may still change `items` while mutations are open (order, rows, values), by giving a new array: one changed in place is not seen, and its change is lost at the next mutation.

## Zod v4 Metadata Survival

**Issue**: `.meta()` on a Zod schema returns a new instance. Wrapping with `.optional()`, `.nullable()`, `.refine()`, or `.transform()` creates yet another instance that doesn't carry the metadata.

**Workaround**: Use `affordanceRegistry.register(innerSchema, affordances)` on the unwrapped schema before wrapping. The registry uses a WeakMap and `unwrapZodSchema()` to find the inner schema through wrappers.

**Status**: By design in Zod v4. The `affordanceRegistry` is zodal's solution.

## Zod v4 Introspection is Undocumented

**Issue**: zodal accesses `schema._zod.def` which is not a public API. Zod v4 may change internal structure in minor versions.

**Workaround**: All introspection is isolated in `inference.ts` helper functions (`getZodBaseType`, `unwrapZodSchema`, `hasZodCheck`, `getEnumValues`, `getZodMeta`, `getNumericBounds`). If internals change, only these functions need updating.

**Status**: Tracking. The predecessor has been stable across Zod v4.x releases so far.

## FilterExpression ↔ TanStack Table Bridge

**Issue**: zodal uses structured `FilterExpression` objects internally, but TanStack Table uses `ColumnFilter[]` (`{ id, value }`) for its state. The two formats are not directly compatible.

**Current behavior**: `toColumnDefs()` produces `filterFn` strings that TanStack Table understands. The `FilterExpression` is zodal's internal/storage representation. Users must bridge between them when using TanStack Table directly.

**Future**: A `filterExpressionToColumnFilters()` utility could be added.

## createZustandStoreSlice fetchData Pagination

**Issue**: `fetchData()` converts `pageIndex` (0-based, TanStack convention) to `page` (1-based, DataProvider convention) automatically. If a custom DataProvider expects 0-based pages, results will be off by one.

**Workaround**: Override `fetchData` or use the pure-function store directly.

## WeakMap-based Registry Has No clear()

**Issue**: `affordanceRegistry.clear()` is a no-op because JavaScript's WeakMap doesn't support `clear()`. Registrations persist until the schema objects are garbage collected.

**Workaround**: Create a fresh registry with `createAffordanceRegistry()` if you need isolation. The default `affordanceRegistry` is a convenience for common use cases.

## Name Heuristics May Over-Infer

**Issue**: Aggressive name heuristics (e.g., `description` → detailOnly, `status` → groupable) may not match every domain. A field named `status_code` that's a number will match the status pattern and get `groupable: true`.

**Workaround**: Use `explain()` to see what was inferred, then override with `CollectionConfig.fields` or `.meta()`. The `explain()` trace shows exactly which pattern matched.

## No Schema Validation on defineCollection

**Issue**: `defineCollection()` accepts any `z.ZodObject<any>` and doesn't validate that the schema is well-formed.

**Resolved part (zodal#176)**: a key of `CollectionConfig.fields` that names no field of the schema (a typo, or a config built at runtime) is reported: one `console.warn` (once per message) naming each such key and, for a likely typo, the field meant, by default. `unknownFields: 'throw'` refuses the collection instead, and `unknownFields: 'ignore'` says nothing. An unknown affordance name inside a field's entry (`{ sortabel: true }`) is not checked yet.

## ESM-Only Internal Imports

**Issue**: Internal imports use `.js` extensions for ESM compatibility (e.g., `'./types.js'`). This is correct for ESM but may confuse developers used to extensionless imports.

**Status**: This is standard practice for ESM-first TypeScript packages. tsup handles the CJS build.

## In-memory provider copies items with `structuredClone` (since 0.2.1)

`createInMemoryProvider` used to return shallow copies from `getOne` and the stored objects themselves from `getList`, so a caller mutating a returned item's array (e.g. `tags.push(...)`) silently changed the store. Since 0.2.1 items are copied in and out with `structuredClone`. Consequences: items must be plain data (objects, arrays, `Date`, `Map`, `Set`...); functions and Proxies (immer drafts, MobX/Vue reactive objects) throw `DataCloneError`, and class instances come back without their prototype. Each `getList` call also returns fresh objects, so reference identity does not survive between fetches. Pass `clone` (e.g. a shallow copier) to `createInMemoryProvider` to change this.

Also since 0.2.1, `create` with an id that already exists rejects (it used to add a duplicate), and auto-assigned ids never collide with seeded ones.

## Array `contains` filters changed from AND to OR (0.2.4)

**Issue**: Before 0.2.4, `toColumnDefs` gave a `filterable: 'contains'` column (the default for every array and set field) TanStack's `arrIncludesAll`: a row matched only if it carried every selected value. The chip filter and the store's `arrayContainsAny` meant any selected value, so a table and a sidebar disagreed on one selection (zodal#31).

**Workaround**: To keep "has all of X, Y", declare `.meta({ filterable: 'containsAll' })` on the field (`arrIncludesAll`; client-side only, the store has no AND operator).

**Status**: `contains` is OR within a field, AND across fields, as faceted filters are.
## Secret handling: what is not covered

**Issue**: `@zodal/core`'s secret detection (`sensitivity.ts` for names and values, `schema-secrets.ts` for schemas) and `@zodal/store`'s provider descriptors keep option values out of every display, log, share link, code export and error they produce (zodal#24, #27). These limits remain:
- **Field names are a heuristic.** `isSecretName` flags `apiKey`, `password`, `…Token` and friends and fails closed on unknown `…Key` names. A miss or a false alarm is fixed by `.meta({ sensitivity: 'secret' | 'public' })` on the field; add the case to `packages/core/tests/sensitivity.test.ts`. Since 0.3.0 it also flags `connectionString` and what holds a private key (`privateKeyPath`): a descriptor option with such a name and a default, or a `history` field with such a name, now throws at definition; mark it `'public'` if it is not a secret. A form leaves out a default that holds a value under such a name (`{ openaiApiKey: … }` in a record), even on a field marked `'public'`: the mark is about the field's own name, and only where nothing else the schema allows there may hold a secret of that name: beside another option of a union, or the other side of an intersection, that is a record, a loose object, a catchall, a `z.unknown()` or a `z.instanceof()`, the value is hidden. Mark the name public in every option that declares it, and write `z.object({ password: … }).catchall(…)` in place of a record. What a `transform` makes in another option is not looked at, nor is a name that another option drops: give `redact` parsed data. When a record's keys are ordinary names (`{ key: 120, name: 80 }`), mark its value schema `'public'` (this counts where nothing else could stand in the record's place, such as another option of a union; an option that does not declare the record's field lets it through unread, so it cancels the mark unless it is a `z.strictObject`, and a `z.looseRecord` takes no mark). The mark speaks for what the record accepts: not for what a `transform`, a `preprocess` or a `.catch()` around it takes or gives. Only a record's values take such a mark: not the `catchall` of an object, a `z.unknown()`, nor `[name, value]` pairs in a list (`[['key', 'asc']]` is left out as a default, and redacted). A tuple that is one such pair (`z.tuple([z.string(), z.string()]).default(['Authorization', '…'])`) is left out of a form too, not when it is a sort, when its second item is no free text, or when the tuple is marked `'public'`; a form does show the same two texts in a `z.array(z.string())` or a `z.any()`, and a pair whose value is a number or a list (`redact` hides the second item of all of these). A name that is a path is no flag (`use:apiKey`, `useProxy.password`), and `ConnectionString:Default` counts like the plural.
- **A collection goes by the same names**, and by `hash` and `salt`, but for a field named exactly `key` or `_key` (it names the record), a boolean, a closed list of values, and a number named `…tokens` (a count), unless a transform changes them. A field that is secret by its name or by its mark is no column, is not searched, sorted, filtered or grouped by default, and is not in the edit form; it stays in the create form if it was there (a name ending in `Key` never was). If it is no secret, mark it `.meta({ sensitivity: 'public' })`: `visible: true` alone gives back the column only. A name inside a nested object is not looked at (`settings: z.object({ apiKey })` is an ordinary field). A provider that searches in memory and was given no `searchFields` leaves out the fields with such a name; it does not know what the schema marks, so give it to `withCollectionSearch(provider, collection)` (i2mint/zodal#268), which has it search the collection's searchable fields only (`docs/migration/v0.3-search.md`).
- **Description text is not scanned.** A secret pasted into `.describe('…')` or `.meta({ description })` ships with `toJSONSchema` and `toPrompt`. Never put a value in a description.
- **Errors of a created provider** are scrubbed of the secret option values, raw, URL-encoded and form-encoded, when the options hold secrets. So are the credentials written inside one: the password of a URL or a connection string, the token after `Bearer`. An option that nothing marks or names as secret is looked into for a secret name in a `Map`, `Set`, `Headers`, `URLSearchParams`, `FormData`, `Request` or a list of `{ name, value }`, and for a URL with a password, a user name as long as a token (16 characters), or a query value with a secret name. Not found without a mark: a connection string that is no URL (`Server=h;Password=p`), what the body of a `Request` holds, and, when a URL is secret as a whole, the part of its path that a message gives alone (a webhook's token). **Displays find less**: `redact`, `redactOptions` and `splitOptions` hide the same parts of a URL and leave its host readable (`https://me:[secret]@host/x`); `splitOptions` gives its path among the `secretPaths`, or that of what is hidden whole around it (1,000 paths at most). A value under a secret name in a query is hidden up to the next `&` or `#`, so also what comes after a `;` (`?token=ab12;page=2`). The whole text is hidden when a credential cannot be placed in it, when one that is no plain word (under 16 letters) and no port stands elsewhere in it too, escaped or not (such a word, `postgres`, stays readable there), or when it is not clear where the host is (`https://me:pw@host/@scope/package`); a long user name (`sftp://firstname.lastname@host`) counts as a token, and `http://$HOST:$PORT/@x` and `ssh://git@host:org/repo@v1` as a login. An option with a secret name that is marked `.meta({ sensitivity: 'public' })` (`databaseUrl`) is shown as it is; the mark on another name, or on the list or object around it, changes nothing for such a part. Not found, here and in errors, unless the option is marked `'secret'` (then all of it is hidden): a connection string that is no URL, a query value under four characters (`?password=abc`), a password of one to five digits before a space, a password with an unescaped `?`, or that starts with digits before an unescaped `/`, a URL inside other text or JSON, a second one after a space, one that is the key of an object, what comes after the hundredth, and a text of over 20,000 characters. An object with a `name` (or `key`), a `value` and nothing else but a flag or a description counts as one header everywhere: with a secret name (`{ name: 'Password', value }`) its value is hidden and a form leaves out such a default, unless its schema marks `value` public. A value the adapter transforms another way (hashed, base64, truncated) before putting it in a message is not recognised: adapters keep option values out of their messages. An error may carry a `Map`, `Set`, `Headers`, `URL`, `Request`, `Response` or an instance with getters over private state: those are read too, and one that holds a secret is replaced by a cleaned copy (a `Request`, a `Response` or an instance whose getters still show it or no longer work, by a plain object of its values). The copy keeps its class's `toJSON`, `toString`, `valueOf` and `inspect.custom`; where one fails on the copy, JSON shows the fields that hold no object, also one the class left out. It has none of the functions that were the instance's own fields (arrow-function fields, bound methods), which would show the original. What a getter gave is a hidden field of the copy, so a `toJSON` that lists `Object.getOwnPropertyNames(this)` lists it too. An object such a method builds from state kept outside the instance (a module's `WeakMap`) is not cleaned. Reading runs those getters, except those of sockets, streams and other event emitters, of functions, of what only a field under a symbol leads to, and of names that start with `_`. Not read: buffers, blobs, unread bodies, and private state that no field, getter or entry shows. A DOM node is withheld.

**Status**: By design; the overrides above are the escape hatch.

## Item keys: nested and composite keys, and the recorded fallback (zodal#128)

**Change** (additive): `defineCollection` resolves its key with `resolveKey` (`@zodal/core`). `config.idField` also accepts a nested path (`'meta.uuid'`), an ordered list of paths (a composite key) or a function; `collection.key` exposes the spec, its source, `keyOf(item)`, `stamp(item)` and `check(samples)`. Inferred `idField` values are unchanged: the same name rules (`id`, `_id`, `uuid`, `key`, then `*Id` / `*_id`) and the same first-field fallback.

**What is new about the fallback**: when no field is named like an identifier, the first field is still used, but `explain()` and `collection.key.warnings` now say so (with a hint when a nested field such as `meta.uuid` looks like the identifier), and `resolveKey(schema, { strict: true })` refuses it.

**Derived keys are stamped, not automatic**: a nested, composite or function key lives in `collection.idField` (`'id'` by default, `keyField` to choose another; a clash with a real schema field is refused). Stores do not compute it: call `collection.key.stamp(item)` before `create`/`upsert`. A function key cannot be serialized, so `toCode()` emits the stamped field name for it.

**Canonical form**: `keyOf` NFC-normalizes and trims string parts; a store comparing raw `String(item[idField])` will disagree for ids with surrounding spaces or decomposed Unicode. Stamp items so the stored id is the canonical one.

## Content write options and headContent (zodal#129, zodal#130)

`DataProvider.setContent(id, field, content, init?)` takes `ContentWriteInit` (`mimeType`, `cacheControl`, `ifAbsent`, `hash`), and `headContent(id, field)` answers "is it stored, where?" without the bytes. Both are optional, so existing adapters still type-check; until an adapter adopts them, `init` is ignored by it. **`ifAbsent` must be honoured or rejected, never ignored**: `getCapabilities().contentIfAbsent` says whether an adapter honours it (`atomic` | `best-effort`); when absent, the adapter may predate it. `createBifurcatedProvider` implements `ifAbsent` as head-then-write (not atomic across concurrent writers), and does not store `mimeType`, `hash` or `cacheControl` (they appear on the returned reference only; its content provider holds field values, not blobs); `createInMemoryBlobProvider` is atomic within its process. `contentContract` in `@zodal/store/testing` is the shared test for these methods.

## Inferred `sticky`: content starts over, ISO dates carry over (zodal#124)

Behaviour fix (patch: it brings inference in line with `docs/research/field-input-history.md` §6.2). Content fields (`storageRole: 'content'`, from the name heuristic, `.meta()`, the registry or the config) now infer `sticky: false`, so a new item no longer inherits the previous item's upload; ISO date and time strings (`z.iso.date()`, `z.iso.datetime()`, `z.iso.time()`, also written `z.string().date()` and so on) infer `sticky: true`, like `z.date()`. An explicit `sticky` in any layer still wins. `inferSticky(zodType, isClosedChoice, { storageRole, stringFormat })` takes the new context; `getStringFormat(schema)` reads a string's format.

## Tiered provider: lists admitted in one batch, top of the list newest (zodal#122)

`createTieredProvider` writes an admitted page of items, and their residency records, in one `upsertMany` per provider (new optional `DataProvider.upsertMany`; `createInMemoryProvider` implements it), falling back to `upsert` per item, or to one `getList` plus create/update. Within one listed page, recency follows `listRecency` (default `'first-is-newest'`; was effectively last-is-newest, since items were touched in list order): a consumer that listed oldest-first to work around it can list newest-first again.

## Conditional writes (zodal#118)

`DataProvider` gains optional `getVersioned(id)`, `updateIfVersion(id, data, expected)` and `deleteIfVersion(id, expected)`, with an opaque `Version` (`string | number`, so an ETag fits), a typed `WriteConflict` (`isWriteConflict` also matches across package copies) and `capabilities.versioned`. `createInMemoryProvider` is the reference implementation (a version per stored object). `providerContract` runs the versioned cases when a provider declares `versioned` and can update and delete. `createReadOnlyProvider` passes versioned reads and refuses versioned writes; `wrapProvider` passes all three through its codec; `createTieredProvider` does not route them through its cache yet and so does not declare `versioned`. Satellite adapters: see i2mint/zodal#118 for which implement it.

## A missing item rejects with a typed `NotFound` (zodal#168): contract change, next minor

`getOne`, `getVersioned`, `update` and `delete` of an id the store does not hold reject with `NotFound` (`isNotFound` also matches across package copies, by name), and `providerContract` checks it. The in-memory provider, `withTrash` (a trashed item reads as absent through `getOne`, `getVersioned`, `update`, `updateMany` and `setContent`; conditional writes and `upsert` pass through, so an account-aware `upsert` over a trashed id fails as a duplicate create), the tiered provider (a remote "gone" drops the cached copy), the account-aware provider (`upsert` creates only after a "missing" read, never after a failed one) and the bifurcated provider's `headContent` use it. Because the contract now asks for it, store adapters that still reject with a plain `Error` fail five contract cases until they map their backend's "absent" to `NotFound` (getOne, update and delete of a missing id, delete removes the item, update after delete), and three more when they declare `versioned` (getVersioned of a missing or deleted id, getOne after deleteIfVersion): the release that carries this is a minor (0.3.0, `docs/versioning.md` rule 1), never a patch. Nothing else is read as missing (zodal#183): over an adapter that rejects with another error (a plain `Item not found: <id>`, a 404 `status`, `ENOENT`), `withTrash` bulk calls, the account-aware `upsert`, a bifurcated `headContent`, `resolveSelectionItems` and both view stores of `@zodal/ui` report a failed read, a tiered provider takes the remote store for unreachable and goes on serving its cached copy of a deleted item, and the sign-in merge brings no new record to the account (`onMergeError` is told, with the cause); see `docs/migration/v0.3-not-found.md`. `isNotFound` matches by name, so a foreign error named `NotFound` (the AWS SDK's HeadObject/HeadBucket error) matches too: an adapter maps only "no such item" to it, never "no such bucket". `structuredClone` across a worker drops an error's class and name.

## A bifurcated delete deletes no content when there is no such item

**Change** (i2mint/zodal#265): `createBifurcatedProvider.delete(id)` reads the item before it deletes any content. An id the metadata store does not hold rejects with `NotFound`, and a store that cannot be read (it is down, or the row does not decode) rejects with its own error; both used to cost the content stored under that id, which may be another provider's.

**What follows**: `delete(id)` no longer clears content that belongs to no item, such as what a failed `create` said it could not delete again. Delete that on the content provider, or `create` the item again: a content store that refuses the create because something is there has that deleted first, and is asked once more (i2mint/zodal#258). So two collections must not share a content store without a prefix of their own: a `create` in one would take the content of an item with the same id in the other. A `setContent` of an item that is just being created can be lost in the same way. A cached metadata provider (`createTieredProvider`, or `createAuthAwareProvider` with `cache`) still answers for a store that is down, and the content then goes although the item stays: put the cache outside, `createTieredProvider({ cold: createBifurcatedProvider(...), ... })`.

## A reference in a write never replaces content: the rule is shared, and in the contract

**Change** (additive in the API, stricter in the kit): the rule `createBifurcatedProvider` follows is now `contentToWrite(content, id?, { isOwnRef? })`, exported from `@zodal/store` with `isRefTo`, for every provider that stores content: the item's own `ContentRef` means "unchanged" and is left out, any other rejects before anything is written. `createInMemoryBlobProvider.setContent` follows it too; it used to store the reference as JSON.

**What may turn red**: `contentContract` has six new cases (an item read and written back, `setContent`, `update`, `updateMany` and `create` with a reference). An adapter fails them when it stores a reference as content, when `update` does not take the item's own reference, when `setContent` takes one to other content, or when a write it refuses has already changed an item. `@zodal/store-supabase` up to 0.2.1 fails the `updateMany` one for that last reason. Cases for a write the capabilities refuse are skipped.
