/**
 * Scrubbing secrets out of a thrown value (i2mint/zodal#27, #184).
 *
 * `scrubThrown(value, { clean })` returns the value with every string it holds passed through
 * `clean`: an error's message, stack and name, its `cause`, an `AggregateError`'s `errors`, and any
 * own field (enumerable or not, string or symbol key) of any object reachable from it.
 *
 * How, in three passes, so nothing is read twice and nothing live is damaged:
 *
 * 1. **Read** every reachable object once, nearest first (each field read once; a field written
 *    back is read again to check the write held).
 * 2. **Mark** the objects that hold a string `clean` changes, and every object that leads to one
 *    (cycles included): only those are rebuilt; the rest come back as they were.
 * 3. **Rebuild.** An error is rewritten in place, so it keeps its identity; when a field of it
 *    cannot be written (frozen, read-only, getter-only, a setter that ignores the write), it is
 *    copied instead. Any other object (a request config, a headers object, an array) is copied,
 *    never written: it may be live state the provider still uses. A copy keeps the prototype and
 *    each field's enumerable flag; an error's copy is a real `Error`.
 *
 * Not walked, returned as they are: buffers and typed arrays, `Date`, `RegExp`, `Promise`, `Map`,
 * `Set` and the weak collections (i2mint/zodal#195). At most `maxObjects` objects are read; one
 * left unread (a huge graph, such as a live socket) or that cannot be inspected (a revoked Proxy)
 * is replaced by {@link TOO_DEEP} in the rebuilt parent: what was never read is withheld, never
 * passed on. So a value with nothing to scrub comes back as it was when it holds at most
 * `maxObjects` objects; past that, its unread part is withheld.
 */

/** What replaces an object left unread (past `maxObjects`, or that cannot be inspected). */
export const TOO_DEEP = '[withheld: too large to scrub]';

export interface ScrubThrownOptions {
  /** The text with its secrets replaced. */
  clean: (text: string) => string;
  /** An error's `name` this says to keep is left as it is (a type name such as `NotFound`). Default: none. */
  keepName?: (name: string) => boolean;
  /** Read at most this many objects, nearest first (a positive integer, or `Infinity`). Default: 5000. */
  maxObjects?: number;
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
export function scrubThrown(value: unknown, { clean, keepName = () => false, maxObjects: asked }: ScrubThrownOptions): unknown {
  const maxObjects = asked === Infinity || (Number.isInteger(asked) && asked! > 0) ? asked! : 5000;
  if (typeof value === 'string') return clean(value);
  if (!isWalkable(value)) return value;

  interface Read {
    fields: Map<PropertyKey, unknown>;
    /** Fields withheld: left unread (past `maxObjects`) or that cannot be inspected. */
    cut: Set<PropertyKey>;
    /** Its keys could not be listed (a Proxy whose trap throws): withheld where it is referenced. */
    opaque?: boolean;
    dirty: boolean;
    parents: Set<object>;
  }
  const reads = new Map<object, Read>();
  const keptName = (obj: object, k: PropertyKey, v: string) => k === 'name' && obj instanceof Error && keepName(v);

  // 1. Read, breadth first, so what is left unread is what is farthest away.
  const fresh = (): Read => ({ fields: new Map(), cut: new Set(), dirty: false, parents: new Set() });
  reads.set(value, fresh());
  const queue: object[] = [value];
  for (let at = 0; at < queue.length; at++) {
    const obj = queue[at]!;
    const r = reads.get(obj)!;
    let keys: PropertyKey[];
    try {
      keys = fieldsOf(obj);
    } catch {
      if (obj === value) throw new TypeError('scrubThrown: the value cannot be inspected');
      r.opaque = true;
      continue;
    }
    for (const k of keys) {
      let v: unknown;
      try {
        v = (obj as any)[k];
      } catch {
        continue; // a getter that throws: nothing to pass on
      }
      r.fields.set(k, v);
      if (typeof v === 'string') {
        if (!keptName(obj, k, v) && clean(v) !== v) r.dirty = true;
        continue;
      }
      let walkable: boolean;
      try {
        walkable = isWalkable(v);
      } catch {
        walkable = true; // cannot be inspected (a revoked Proxy): withheld below
        r.cut.add(k);
        r.dirty = true;
        continue;
      }
      if (!walkable) continue;
      const child = v as object;
      if (!reads.has(child)) {
        // Past the budget, only an object that may hold a secret matters, and that is unknown: withhold it.
        if (reads.size >= maxObjects) {
          r.cut.add(k);
          r.dirty = true;
          continue;
        }
        reads.set(child, fresh());
        queue.push(child);
      }
      reads.get(child)!.parents.add(obj);
    }
  }

  // An object whose keys could not be listed is withheld in each parent that holds it.
  for (const [obj, r] of reads) {
    if (!r.opaque) continue;
    for (const p of r.parents) {
      const pr = reads.get(p)!;
      for (const [k, v] of pr.fields) if (v === obj) pr.cut.add(k);
      pr.dirty = true;
    }
  }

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
  // Errors that cannot be written in place become copies; then only they and the rebuilt objects
  // that hold them are filled again, so references lead to the copies. A copy always fills, and an
  // object turns into a copy at most once, so the loop ends; a parent is filled again once per round
  // in which one of its children became a copy.
  let pending = new Set(rebuild);
  while (pending.size) {
    const stuck = [...pending].filter((o) => !fill(o));
    pending = new Set();
    for (const o of stuck) {
      target.set(o, shellOf(o));
      pending.add(o);
      for (const p of reads.get(o)!.parents) if (rebuild.has(p)) pending.add(p);
    }
  }
  return target.get(value) ?? value;
}
