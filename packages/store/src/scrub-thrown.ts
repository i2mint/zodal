/**
 * Scrubbing secrets out of a thrown value (i2mint/zodal#27, #184, #195).
 *
 * `scrubThrown(value, { clean })` returns the value with every string it shows passed through
 * `clean`: an error's message, stack and name, its `cause`, an `AggregateError`'s `errors`, any own
 * field (enumerable or not, string or symbol key), what an object inherits (data, or an accessor
 * over private state), the entries of a `Map`, `Set`, `Headers`, `URLSearchParams` or `FormData`, a
 * `URL`, a boxed string, and a function's own fields, of any object reachable from it.
 *
 * How, in three passes, so nothing is read twice and nothing live is damaged:
 *
 * 1. **Read** every reachable object once, nearest first (each field read once; a field written
 *    back is read again to check the write held).
 * 2. **Mark** the objects that hold a string `clean` changes, and every object that leads to one
 *    (cycles included): only those are rebuilt; the rest come back as they were.
 * 3. **Rebuild.** An error is rewritten in place, so it keeps its identity; when a field of it
 *    cannot be written (frozen, read-only, getter-only, a setter that ignores the write), it is
 *    copied instead: a real `Error` of the same class. Any other object is copied, never written:
 *    it may be live state the provider still uses. A copy keeps the class and each field's
 *    enumerable flag, except where the text was in something inherited (a `Request`'s `url`, a
 *    getter over a private field): then it is a plain object of the values read, because an
 *    instance without its private state would throw from its own methods.
 *
 * **Withheld** ({@link TOO_DEEP} in the rebuilt parent), because what was never read is never
 * passed on: an object left unread past `maxObjects` (a huge graph, such as a live socket), one that
 * cannot be inspected (a revoked Proxy), a DOM node or window (reading one runs layout and leads to
 * the whole page), and a function whose name or fields hold a secret. So a value with nothing to
 * scrub comes back as it was unless it holds one of the first three.
 *
 * **Not looked at**, returned as they are: buffers and typed arrays, blobs, `Date`, `RegExp`,
 * `Promise`, the weak collections, and private state that no field, accessor or entry shows.
 */

/** What replaces an object that is not passed on (unread past `maxObjects`, or that cannot be inspected or copied). */
export const TOO_DEEP = '[withheld: too large to scrub]';

export interface ScrubThrownOptions {
  /** The text with its secrets replaced. */
  clean: (text: string) => string;
  /** An error's `name` or `code` this says to keep is left as it is (a type name such as `NotFound`). Default: none. */
  keep?: (text: string, field: 'name' | 'code', error: Error) => boolean;
  /** Read at most this many objects, nearest first: a positive integer, or `Infinity`. Default: 5000. */
  maxObjects?: number;
}

const DEFAULT_MAX_OBJECTS = 5000;

/** Fields an error may hold on its prototype or as non-enumerable own fields. */
const ERROR_FIELDS = ['name', 'message', 'stack', 'cause', 'errors'];

/** Inherited keys that describe the class, not the value. */
const CLASS_KEYS = new Set<PropertyKey>(['constructor', '__proto__', Symbol.toStringTag, Symbol.unscopables]);

/** What a function has whatever it holds (`name` is checked apart). */
const FUNCTION_KEYS = new Set<PropertyKey>(['length', 'name', 'prototype', 'arguments', 'caller']);

/** Prototypes with nothing of the value's own to read. */
const BASE_PROTOTYPES = new Set<object | null>([
  null, Object.prototype, Array.prototype, Function.prototype, Error.prototype, Map.prototype, Set.prototype,
]);

type Kind = 'error' | 'array' | 'map' | 'set' | 'object' | 'function' | 'atom';

/** One value an object holds: a field, or (no `key`) an entry of a Map or Set. */
interface Slot {
  key?: PropertyKey;
  value: unknown;
  /** Where a field is: the object's own, a prototype's accessor, or a prototype's data. */
  from: 'own' | 'accessor' | 'inherited';
  enumerable: boolean;
  /** A string's text after `clean`. */
  text?: string;
  /** Withheld: the value was not read, or cannot be inspected. */
  cut?: boolean;
}

interface Read {
  kind: Kind;
  slots: Slot[];
  dirty: boolean;
  /** Who holds this object, and in which slots. */
  parents: Map<object, Slot[]>;
  /** An `'atom'`'s content. */
  atom?: Atom;
  /** It cannot be read (a Proxy whose trap throws): withheld where it is referenced. */
  opaque?: boolean;
}

const isInstance = (o: object, name: string): boolean => {
  const ctor = (globalThis as any)[name];
  return typeof ctor === 'function' && o instanceof ctor;
};

const isLeaf = (o: object): boolean =>
  ArrayBuffer.isView(o) ||
  o instanceof ArrayBuffer ||
  o instanceof Date ||
  o instanceof RegExp ||
  o instanceof Promise ||
  o instanceof WeakMap ||
  o instanceof WeakSet ||
  isInstance(o, 'Blob');

/** The standard collections of pairs, and the only classes a copy of one is made with. */
const PAIR_CLASSES = ['Headers', 'URLSearchParams', 'FormData'];

/**
 * The pairs of a fetch library's own `Headers` and the like (a class with `append`, `get` and an
 * iterator of pairs), or `undefined`. The methods are looked up on the prototype, so a client that
 * answers any property (a Proxy) is never called.
 */
function customPairs(o: object): [string, unknown][] | undefined {
  const proto = Object.getPrototypeOf(o);
  try {
    if (!proto || !['append', 'get', Symbol.iterator].every((k) => typeof proto[k] === 'function')) return undefined;
    const pairs = [...(o as Iterable<[string, unknown]>)];
    return pairs.every((p) => Array.isArray(p) && p.length === 2) ? pairs : undefined;
  } catch {
    return undefined; // not a collection after all: read by its fields
  }
}

const decodeEscapes = (text: string): string =>
  text.replace(/(?:%[0-9a-f]{2})+/gi, (run) => {
    try {
      return decodeURIComponent(run);
    } catch {
      return run;
    }
  });

/** An object read through its own interface rather than its fields: does it hold a secret, and a cleaned copy of it. */
interface Atom {
  dirty: boolean;
  copy: () => unknown;
}

function readString(text: string, clean: (text: string) => string): Atom {
  const out = clean(text);
  return { dirty: out !== text, copy: () => new String(out) };
}

/** A URL's text cleaned, also of a value escaped by the URL's own rules (they differ in each part of it). */
function readUrl(href: string, clean: (text: string) => string): Atom {
  const text = clean(href);
  const decoded = decodeEscapes(text);
  const out = clean(decoded) === decoded ? text : clean(decoded);
  return {
    dirty: out !== href,
    copy: () => {
      try {
        return new URL(out);
      } catch {
        return out; // no longer a URL (the value was in its host, or all of it was withheld)
      }
    },
  };
}

/** A collection of pairs: copied as one of the same standard class, or as a plain object when it cannot be. */
function readPairs(pairs: Iterable<[string, unknown]>, clean: (text: string) => string): Atom {
  let dirty = false;
  const text = (v: unknown): unknown => {
    if (typeof v !== 'string') return v;
    const out = clean(v);
    if (out !== v) dirty = true;
    return out;
  };
  const entries = [...pairs].map(([k, v]) => [String(text(k)), text(v)] as const);
  const name = PAIR_CLASSES.find((n) => isInstance(pairs, n));
  return {
    dirty,
    copy: () => {
      if (name) {
        try {
          const copy = new (globalThis as any)[name]();
          for (const [k, v] of entries) copy.append(k, v);
          return copy;
        } catch {
          // a cleaned name is not a header name: shown as a plain object
        }
      }
      return Object.fromEntries(entries);
    },
  };
}

/** The nearest prototype of `obj` that is a class's own (not an object it was made from with `Object.create`). */
function classPrototype(obj: object): object | null {
  let p = Object.getPrototypeOf(obj);
  while (p && !(Object.hasOwn(p, 'constructor') && p.constructor?.prototype === p)) p = Object.getPrototypeOf(p);
  return p;
}

/** Every field the object shows, each read once. Throws when it cannot be inspected. */
function fieldSlots(obj: object, kind: Kind): Slot[] {
  const slots: Slot[] = [];
  const seen = new Set<PropertyKey>();
  const add = (key: PropertyKey, from: Slot['from'], enumerable: boolean): void => {
    seen.add(key);
    try {
      slots.push({ key, value: (obj as any)[key], from, enumerable });
    } catch {
      // a getter that throws: nothing to pass on
    }
  };

  for (const key of Reflect.ownKeys(obj)) {
    if (kind === 'array' && key === 'length') continue;
    if (kind === 'function' && key !== 'name' && FUNCTION_KEYS.has(key)) continue;
    // A platform object's symbols are its internals; a boxed string's indexes are its characters.
    if (kind === 'atom' && (typeof key === 'symbol' || (obj instanceof String && (key === 'length' || /^\d+$/.test(key as string))))) continue;
    add(key, 'own', Reflect.getOwnPropertyDescriptor(obj, key)?.enumerable ?? false);
  }
  if (kind === 'atom' || kind === 'function') return slots;

  if (kind === 'error') for (const key of ERROR_FIELDS) if (!seen.has(key) && key in obj) add(key, 'inherited', false);
  for (let p = Object.getPrototypeOf(obj); !BASE_PROTOTYPES.has(p); p = Object.getPrototypeOf(p)) {
    for (const key of Reflect.ownKeys(p)) {
      if (seen.has(key) || CLASS_KEYS.has(key)) continue;
      const desc = Reflect.getOwnPropertyDescriptor(p, key);
      if (desc?.get) add(key, 'accessor', false);
      else if (desc && typeof desc.value !== 'function') add(key, 'inherited', desc.enumerable ?? false);
      else seen.add(key); // a method, or a setter alone
    }
  }
  return slots;
}

/** `value` with every string it shows passed through `clean` (see the module doc). */
export function scrubThrown(
  value: unknown,
  { clean, keep = () => false, maxObjects = DEFAULT_MAX_OBJECTS }: ScrubThrownOptions,
): unknown {
  if (maxObjects !== Infinity && !(Number.isInteger(maxObjects) && maxObjects > 0)) {
    throw new RangeError(`scrubThrown: maxObjects must be a positive integer or Infinity, got ${String(maxObjects)}`);
  }
  if (typeof value === 'string') return clean(value);

  /** How to read `v`; `'withhold'` for what is not to be read; `undefined` for what is passed on as it is. */
  const classify = (v: unknown): Kind | 'withhold' | undefined => {
    if (typeof v === 'function') {
      const plain = Reflect.ownKeys(v).every((k) => FUNCTION_KEYS.has(k)) && (typeof v.name !== 'string' || clean(v.name) === v.name);
      return plain ? undefined : 'function';
    }
    if (v === null || typeof v !== 'object') return undefined;
    if (v instanceof Error) return 'error';
    if (Array.isArray(v)) return 'array';
    if (isLeaf(v)) return undefined;
    if (isInstance(v, 'Node') || isInstance(v, 'Window')) return 'withhold';
    if (v instanceof Map) return 'map';
    if (v instanceof Set) return 'set';
    if (v instanceof String || isInstance(v, 'URL') || PAIR_CLASSES.some((n) => isInstance(v, n))) return 'atom';
    return 'object';
  };
  const kindOf = (v: unknown): Kind | 'withhold' | undefined => {
    try {
      return classify(v);
    } catch {
      return 'withhold'; // cannot be inspected (a revoked Proxy)
    }
  };

  const rootKind = kindOf(value);
  if (rootKind === undefined) return value;
  if (rootKind === 'withhold') throw new TypeError('scrubThrown: the value cannot be inspected');

  // 1. Read, breadth first, so what is left unread is what is farthest away.
  const reads = new Map<object, Read>();
  const queue: object[] = [];
  const enqueue = (obj: object, kind: Kind): void => {
    reads.set(obj, { kind, slots: [], dirty: false, parents: new Map() });
    queue.push(obj);
  };
  const readObject = (obj: any, r: Read): void => {
    r.slots = fieldSlots(obj, r.kind);
    const entry = (v: unknown) => r.slots.push({ value: v, from: 'own', enumerable: true });
    if (r.kind === 'map') Map.prototype.forEach.call(obj, (v, k) => (entry(k), entry(v)));
    if (r.kind === 'set') Set.prototype.forEach.call(obj, entry);
    if (r.kind === 'atom') {
      r.atom =
        obj instanceof String ? readString(String.prototype.valueOf.call(obj), clean)
        : isInstance(obj, 'URL') ? readUrl(obj.href, clean)
        : readPairs(obj, clean);
      r.dirty = r.atom.dirty;
    }
    const pairs = r.kind === 'object' ? customPairs(obj) : undefined;
    const custom = pairs && readPairs(pairs, clean);
    if (custom?.dirty) {
      Object.assign(r, { kind: 'atom', atom: custom, dirty: true, slots: r.slots.filter((s) => typeof s.key === 'string' && s.from === 'own') });
    }
  };
  enqueue(value as object, rootKind);
  for (let at = 0; at < queue.length; at++) {
    const obj = queue[at]!;
    const r = reads.get(obj)!;
    try {
      readObject(obj, r);
    } catch {
      if (obj === value) throw new TypeError('scrubThrown: the value cannot be inspected');
      r.opaque = true;
      r.slots = [];
      continue;
    }
    for (const slot of r.slots) {
      const v = slot.value;
      if (typeof v === 'string') {
        const kept = r.kind === 'error' && (slot.key === 'name' || slot.key === 'code') && keep(v, slot.key, obj as Error);
        slot.text = kept ? v : clean(v);
        if (slot.text !== v) r.dirty = true;
        continue;
      }
      const known = reads.get(v as object);
      if (!known) {
        const kind = kindOf(v);
        if (kind === undefined) continue;
        // Past the budget, only an object that may hold a secret matters, and that is unknown: withhold it.
        if (kind === 'withhold' || reads.size >= maxObjects) {
          slot.cut = true;
          r.dirty = true;
          continue;
        }
        enqueue(v as object, kind);
      }
      const { parents } = reads.get(v as object)!;
      const held = parents.get(obj);
      if (held) held.push(slot);
      else parents.set(obj, [slot]);
    }
  }
  for (const r of reads.values()) {
    if (!r.opaque) continue;
    for (const [p, slots] of r.parents) {
      for (const slot of slots) slot.cut = true;
      reads.get(p)!.dirty = true;
    }
  }

  // 2. Mark: what holds a secret, and everything that leads to it.
  const todo = [...reads].filter(([, r]) => r.dirty).map(([o]) => o);
  const rebuild = new Set<object>(todo);
  while (todo.length) {
    for (const p of reads.get(todo.pop()!)!.parents.keys()) {
      if (!rebuild.has(p)) {
        rebuild.add(p);
        todo.push(p);
      }
    }
  }
  if (!rebuild.size) return value;

  // 3. Rebuild: errors in place where they can be written, everything else copied.
  const target = new Map<object, unknown>();
  const changes = (slot: Slot): boolean =>
    slot.cut === true || (typeof slot.value === 'string' ? slot.text !== slot.value : rebuild.has(slot.value as object));
  const scrubbed = (slot: Slot): unknown => {
    if (slot.cut) return TOO_DEEP;
    if (typeof slot.value === 'string') return slot.text;
    return target.has(slot.value as object) ? target.get(slot.value as object) : slot.value;
  };
  /** Is the text in something inherited? Then a copy that kept the prototype would still lead to it. */
  const showsInherited = (obj: object): boolean => reads.get(obj)!.slots.some((s) => s.from !== 'own' && changes(s));
  const define = (t: object, slot: Slot, enumerable = slot.enumerable): void => {
    Object.defineProperty(t, slot.key!, { value: scrubbed(slot), enumerable, writable: true, configurable: true });
  };

  const errorShell = (obj: object): Error => Object.setPrototypeOf(Reflect.construct(Error, []), classPrototype(obj) ?? Error.prototype);
  /** Can the error be rewritten in place? Not when frozen, nor when made from another object, which it would still lead to. */
  const isWritable = (obj: object): boolean => {
    try {
      return !Object.isFrozen(obj) && Object.getPrototypeOf(obj) === classPrototype(obj);
    } catch {
      return false;
    }
  };
  const errors: object[] = [];
  const others: { obj: any; copy: any; kind: Kind; plain: boolean }[] = [];
  for (const obj of rebuild) {
    const { kind, atom } = reads.get(obj)!;
    if (kind === 'error') {
      errors.push(obj);
      target.set(obj, isWritable(obj) ? obj : errorShell(obj));
      continue;
    }
    const plain = kind === 'object' && showsInherited(obj);
    const copy =
      kind === 'function' ? TOO_DEEP
      : kind === 'atom' ? atom!.copy()
      : kind === 'array' ? new Array((obj as unknown[]).length)
      : kind === 'map' ? new Map()
      : kind === 'set' ? new Set()
      : plain ? {}
      : Object.create(Object.getPrototypeOf(obj));
    target.set(obj, copy);
    others.push({ obj, copy, kind, plain });
  }

  // Errors first, because one that cannot be written in place turns into a copy, and the errors that
  // hold it must then lead to the copy: only those slots are written again. An error turns into a
  // copy at most once and a copy can always be written, so this ends.
  const write = (obj: any, slots: readonly Slot[]): boolean => {
    const t = target.get(obj) as object;
    if (t !== obj) {
      const sameChain = Object.getPrototypeOf(t) === Object.getPrototypeOf(obj);
      for (const slot of slots) if (slot.from !== 'inherited' || !sameChain || changes(slot)) define(t, slot);
      return true;
    }
    for (const slot of slots) {
      if (!changes(slot)) continue;
      const out = scrubbed(slot);
      if (out === slot.value) continue;
      try {
        obj[slot.key!] = out;
        if (!Object.is(obj[slot.key!], out)) return false; // a setter that ignored the write
      } catch {
        return false; // read-only, getter-only, not extensible
      }
    }
    return true;
  };
  let pending = new Map<object, Slot[]>(errors.map((e) => [e, reads.get(e)!.slots]));
  while (pending.size) {
    const stuck = [...pending].filter(([obj, slots]) => !write(obj, slots)).map(([obj]) => obj);
    for (const obj of stuck) target.set(obj, errorShell(obj));
    pending = new Map();
    for (const obj of stuck) {
      for (const [p, slots] of reads.get(obj)!.parents) {
        if (reads.get(p)!.kind === 'error') {
          const again = pending.get(p);
          if (again) again.push(...slots);
          else pending.set(p, [...slots]);
        }
      }
    }
    for (const obj of stuck) pending.set(obj, reads.get(obj)!.slots);
  }

  // Then the copies, once each: every target they lead to is settled.
  for (const { obj, copy, kind, plain } of others) {
    if (typeof copy !== 'object') continue; // a withheld function, a URL that became text
    const { slots } = reads.get(obj)!;
    for (const slot of slots) {
      if (slot.key === undefined) continue;
      if (slot.from !== 'inherited' || plain) define(copy, slot, plain && slot.from !== 'own' ? true : slot.enumerable);
    }
    const entries = slots.filter((s) => s.key === undefined).map(scrubbed);
    if (kind === 'set') for (const v of entries) copy.add(v);
    if (kind === 'map') for (let i = 0; i < entries.length; i += 2) copy.set(entries[i], entries[i + 1]);
  }
  return target.get(value as object);
}
