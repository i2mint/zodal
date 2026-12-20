/**
 * Scrubbing secrets out of a thrown value (i2mint/zodal#27, #184).
 *
 * `scrubThrown(value, { clean })` returns the value with every string it holds passed through
 * `clean`: an error's message, stack and name, its `cause`, an `AggregateError`'s `errors`, and any
 * own field (enumerable or not, string or symbol key) of any object reachable from it.
 *
 * How, in three passes, so nothing is read twice and nothing live is damaged:
 *
 * 1. **Read** every reachable object once (each field read once: a getter runs once).
 * 2. **Mark** the objects that hold a string `clean` changes, and every object that leads to one
 *    (cycles included): only those are rebuilt; the rest come back as they were.
 * 3. **Rebuild.** An error is rewritten in place, so it keeps its identity; when a field of it
 *    cannot be written (frozen, read-only, getter-only, a setter that ignores the write), it is
 *    copied instead. Any other object (a request config, a headers object, an array) is copied,
 *    never written: it may be live state the provider still uses. A copy keeps the prototype and
 *    each field's enumerable flag; an error's copy is a real `Error`.
 *
 * Not walked, returned as they are: buffers and typed arrays, `Date`, `RegExp`, `Promise`, `Map`,
 * `Set` and the weak collections (i2mint/zodal#195). An object nested deeper than `maxDepth` is
 * replaced by {@link TOO_DEEP} in the rebuilt parent.
 */

/** What replaces an object nested too deep to scrub. */
export const TOO_DEEP = '[withheld: nested too deep to scrub]';

export interface ScrubThrownOptions {
  /** The text with its secrets replaced. */
  clean: (text: string) => string;
  /** An error's `name` this says to keep is left as it is (a type name such as `NotFound`). Default: none. */
  keepName?: (name: string) => boolean;
  /** Objects deeper than this are withheld. Default: 8. */
  maxDepth?: number;
}

/** Fields an error may hold on its prototype or as non-enumerable own fields. */
const ERROR_FIELDS = ['name', 'message', 'stack', 'cause', 'errors'];

const isLeaf = (o: object): boolean =>
  ArrayBuffer.isView(o) ||
  o instanceof ArrayBuffer ||
  o instanceof Date ||
  o instanceof RegExp ||
  o instanceof Promise ||
  o instanceof Map ||
  o instanceof Set ||
  o instanceof WeakMap ||
  o instanceof WeakSet;

const isWalkable = (v: unknown): v is object => v !== null && typeof v === 'object' && !isLeaf(v);

/** Every own key (an array's `length` aside), and the error fields an error holds, own or inherited. */
function fieldsOf(obj: object): PropertyKey[] {
  const keys = new Set<PropertyKey>(Reflect.ownKeys(obj));
  if (Array.isArray(obj)) keys.delete('length');
  if (obj instanceof Error) for (const k of ERROR_FIELDS) if (k in obj) keys.add(k);
  return [...keys];
}

/** An empty object to copy `obj` into: same prototype, a real Error for an error, same length for an array. */
function shellOf(obj: object): object {
  if (Array.isArray(obj)) return new Array(obj.length);
  const proto = Object.getPrototypeOf(obj);
  return obj instanceof Error ? Object.setPrototypeOf(Reflect.construct(Error, []), proto) : Object.create(proto);
}

/** `value` with every string it holds passed through `clean` (see the module doc). */
export function scrubThrown(value: unknown, { clean, keepName = () => false, maxDepth = 8 }: ScrubThrownOptions): unknown {
  if (typeof value === 'string') return clean(value);
  if (!isWalkable(value)) return value;

  interface Read {
    fields: Map<PropertyKey, unknown>;
    /** Fields past `maxDepth`. */
    cut: Set<PropertyKey>;
    dirty: boolean;
    parents: Set<object>;
  }
  const reads = new Map<object, Read>();
  const keptName = (obj: object, k: PropertyKey, v: string) => k === 'name' && obj instanceof Error && keepName(v);

  // 1. Read.
  const read = (obj: object, depth: number) => {
    const r: Read = { fields: new Map(), cut: new Set(), dirty: false, parents: new Set() };
    reads.set(obj, r);
    for (const k of fieldsOf(obj)) {
      let v: unknown;
      try {
        v = (obj as any)[k];
      } catch {
        continue; // a getter that throws: nothing to pass on
      }
      r.fields.set(k, v);
      if (typeof v === 'string') {
        if (!keptName(obj, k, v) && clean(v) !== v) r.dirty = true;
      } else if (isWalkable(v)) {
        if (!reads.has(v)) {
          if (depth >= maxDepth) {
            r.cut.add(k);
            r.dirty = true;
            continue;
          }
          read(v, depth + 1);
        }
        reads.get(v)!.parents.add(obj);
      }
    }
  };
  read(value, 0);

  // 2. Mark: what holds a secret, and everything that leads to it.
  const rebuild = new Set<object>();
  const todo = [...reads].filter(([, r]) => r.dirty).map(([o]) => o);
  for (const o of todo) rebuild.add(o);
  while (todo.length) {
    for (const p of reads.get(todo.pop()!)!.parents) {
      if (!rebuild.has(p)) {
        rebuild.add(p);
        todo.push(p);
      }
    }
  }
  if (!rebuild.size) return value;

  // 3. Rebuild: errors in place where they can be written, everything else copied.
  const target = new Map<object, object>();
  for (const o of rebuild) target.set(o, o instanceof Error && !Object.isFrozen(o) ? o : shellOf(o));
  const scrubbed = (obj: object, k: PropertyKey, v: unknown): unknown => {
    if (reads.get(obj)!.cut.has(k)) return TOO_DEEP;
    if (typeof v === 'string') return keptName(obj, k, v) ? v : clean(v);
    return isWalkable(v) ? (target.get(v) ?? v) : v;
  };
  const fill = (obj: object): boolean => {
    const t = target.get(obj)!;
    const { fields } = reads.get(obj)!;
    if (t !== obj) {
      for (const [k, v] of fields) {
        const enumerable = Object.getOwnPropertyDescriptor(obj, k)?.enumerable ?? false;
        Object.defineProperty(t, k, { value: scrubbed(obj, k, v), enumerable, writable: true, configurable: true });
      }
      return true;
    }
    for (const [k, v] of fields) {
      const out = scrubbed(obj, k, v);
      if (out === v) continue;
      try {
        (obj as any)[k] = out;
        if (!Object.is((obj as any)[k], out)) return false; // a setter that ignored the write
      } catch {
        return false; // read-only, getter-only, not extensible
      }
    }
    return true;
  };
  // An error that cannot be written in place becomes a copy, and every rebuilt object is filled
  // again so references to it lead to the copy. At most one more round per such error.
  for (;;) {
    const stuck = [...rebuild].find((o) => !fill(o));
    if (!stuck) break;
    target.set(stuck, shellOf(stuck));
  }
  return target.get(value) ?? value;
}
