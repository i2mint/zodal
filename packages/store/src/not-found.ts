/**
 * "There is no such item", as a type (zodal#168): `getOne`, `getVersioned`, `update` and
 * `delete` reject with {@link NotFound} when no item has the id, so a caller can tell an absent
 * item (create it) from a read that failed (a network error, a 403, a throttled request: never
 * overwrite). Adapters map their native "absent" to it: 404 over HTTP, `NoSuchKey` on S3,
 * `PGRST116` or zero rows on Supabase, `ENOENT` on a filesystem.
 */

/** No item has this id. */
export class NotFound extends Error {
  constructor(
    readonly id: string,
    /** Why, when there is more to say ("it is in the Trash"). */
    detail?: string,
  ) {
    super(`Item not found: ${id}${detail ? ` (${detail})` : ''}`);
    this.name = 'NotFound';
  }
}

/** Whether an error is a {@link NotFound} (also across package copies, by name). */
export function isNotFound(error: unknown): error is NotFound {
  return error instanceof NotFound || (error as { name?: unknown } | null)?.name === 'NotFound';
}

/**
 * Whether a read failed because the item is absent, for code that must also work over adapters
 * not yet throwing {@link NotFound} (zodal#183): a `NotFound`, a 404 `status`, or the untyped
 * forms those adapters throw (the message `Item not found: <id>`, a filesystem `ENOENT`, S3's
 * `NoSuchKey`). It does not look at `$metadata` (S3's `NoSuchBucket` is a 404 there), though an
 * adapter that turns every 404 into `Item not found` makes a wrong bucket or route read as missing
 * items (zodal#183 asks the adapters to map only "no such item"). Internal; the untyped forms go
 * once the adapters have moved.
 */
export function isMissingItem(error: unknown): boolean {
  if (isNotFound(error)) return true;
  const e = error as { status?: unknown; code?: unknown; name?: unknown; message?: unknown } | null;
  if (!e || typeof e !== 'object') return false;
  return e.status === 404 || e.code === 'ENOENT' || e.name === 'NoSuchKey' || (e.status === undefined && /^Item not found: /.test(String(e.message)));
}
