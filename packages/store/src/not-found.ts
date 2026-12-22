/**
 * "There is no such item", as a type (zodal#168): `getOne`, `getVersioned`, `update` and
 * `delete` reject with {@link NotFound} when no item has the id, so a caller can tell an absent
 * item (create it) from a read that failed (a network error, a 403, a throttled request: never
 * overwrite). Adapters map their native "absent" to it: 404 over HTTP, `NoSuchKey` on S3,
 * `PGRST116` or zero rows on Supabase, `ENOENT` on a filesystem. Any other rejection is a failed
 * read, whatever its status, code or message: only the adapter can tell a missing item from a
 * missing bucket, folder or route.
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
