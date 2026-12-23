/**
 * "No item has this id", as `NotFound` of `@zodal/store` says it: read by name, since `@zodal/ui`
 * does not depend on the store package. Any other rejection is a failed read.
 */
export const isNotFound = (error: unknown): boolean => (error as { name?: unknown } | null)?.name === 'NotFound';
