/** Paths into plain values, and walking them. Loads no Zod: `sensitivity.ts`, which must not, uses it. */

/** A path into a value; `'*'` matches any array index or record key. */
export type SecretPath = readonly (string | number)[];

/** Deepest nesting walked, in a value or a schema. In a schema deeper is an error, never a silent "no secrets". */
export const MAX_DEPTH = 32;

/** Every value found at `path` inside `value` (`'*'` fans out over arrays, objects, Maps and Sets). */
export function valuesAt(value: unknown, path: SecretPath): unknown[] {
  let frontier: unknown[] = [value];
  for (const seg of path) {
    const next: unknown[] = [];
    for (const node of frontier) {
      if (node === null || typeof node !== 'object') continue;
      if (seg === '*') next.push(...childrenOf(node));
      else if (node instanceof Map) next.push(node.get(seg));
      else next.push((node as any)[seg]);
    }
    frontier = next;
  }
  return frontier;
}

export function childrenOf(node: object): unknown[] {
  if (node instanceof Map) return [...node.values()];
  if (node instanceof Set) return [...node.values()];
  return Object.values(node);
}
