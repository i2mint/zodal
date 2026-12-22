/**
 * Scrubbing secrets out of a thrown value (i2mint/zodal#27, #184, #195).
 *
 * `scrubThrown(value, { clean })` returns the value with every string it shows passed through
 * `clean`: an error's message, stack and name, its `cause`, an `AggregateError`'s `errors`, any own
 * field (enumerable or not, string or symbol key), its key through `cleanKey`, what an object inherits
 * (data, or an accessor over private state), the entries of a `Map`, `Set`, `Headers`,
 * `URLSearchParams` or `FormData`, a `URL`, a boxed string, a file's name, and a function's own
 * fields, of any object reachable from it.
 *
 * How, in three passes, so nothing live is damaged:
 *
 * 1. **Read** every reachable object once, nearest first.
 * 2. **Mark** the objects that hold a string `clean` changes, and every object that leads to one
 *    (cycles included): only those are rebuilt; the rest come back as they were.
 * 3. **Rebuild.** An error keeps its identity: its own fields are redefined (never assigned, which
 *    could run a setter that writes live state). When that cannot be done (frozen, a read-only
 *    field) or would leave the text behind (in private state an accessor shows, in a prototype it
 *    was made from), it is copied: a real `Error` of the same class. Any other object is copied,
 *    never written: it may be live state the provider still uses.
 *
 * **A copy** defines every value that was read as its own, and keeps the class, with two limits.
 * It has none of the class's private state, so the methods that a logger calls (`toJSON`,
 * `toString`, Node's `inspect.custom`) are replaced by the standard ones, and an error's own
 * functions, which may close over the original (a `ZodError`'s `format`), are left out. And where
 * the text was in something inherited (a `Request`'s `url`), an object that is no error becomes a
 * plain object of the values read: most methods of such a class would throw.
 *
 * **Withheld** ({@link TOO_DEEP} in the rebuilt parent), because what was never read is never
 * passed on: an object left unread past `maxObjects` (a huge graph, such as a live socket), one that
 * cannot be inspected (a revoked Proxy), a DOM node or window (reading one runs layout and leads to
 * the whole page), and a function whose name or fields hold a secret. So a value with nothing to
 * scrub comes back as it was unless it holds one of the first three.
 *
 * **Not looked at**, returned as they are: the content of buffers, typed arrays and blobs, `Date`,
 * `RegExp`, `Promise`, iterators, the weak collections, an accessor whose name starts with `_`,
 * objects a getter makes anew at each read beyond {@link MAX_FRESH} in a row (`path.parent.parent…`),
 * a DOM node or window that only a class's internals (fields under symbols) lead to, a symbol that is itself a value, and private state that no field, accessor or entry shows
 * (also when a method of the class, such as `toJSON`, shows it).
 */

/** What replaces an object that is not passed on (unread past `maxObjects`, or that cannot be inspected or copied). */
export const TOO_DEEP = '[withheld: too large to scrub]';

export interface ScrubThrownOptions {
  /** The text with its secrets replaced. */
  clean: (text: string) => string;
  /** The same for the name of a field or a header. Default: names are kept (a `clean` that withholds every text would merge them). */
  cleanKey?: (key: string) => string;
  /** An error's `name` or `code` this says to keep is left as it is (a type name such as `NotFound`). Default: none. */
  keep?: (text: string, field: 'name' | 'code', error: Error) => boolean;
  /** Read at most this many objects, nearest first: a positive integer, or `Infinity`. Default: 5000. */
  maxObjects?: number;
}

const DEFAULT_MAX_OBJECTS = 5000;

/** How many objects made anew by a getter are followed one from another (a path's `parent` never ends). */
const MAX_FRESH = 3;

/** Entries read from a collection class that is not a standard one; past it, it is withheld (its iterator may never end). */
const MAX_CUSTOM_PAIRS = 10_000;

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

/** Node's hook for printing an object. */
const INSPECT = Symbol.for('nodejs.util.inspect.custom');

/** Platform classes read through their own interface, and how to make an empty one. A subclass comes before its parent. */
const PLATFORM: Record<string, unknown[]> = {
  URL: ['http://h/'], Headers: [], URLSearchParams: [], FormData: [], File: [[], ''], Blob: [],
};
const PAIR_CLASSES = new Set(['Headers', 'URLSearchParams', 'FormData']);

type Kind = 'error' | 'array' | 'map' | 'set' | 'object' | 'function' | 'atom';

/** One value an object holds: a field, or (no `key`) an entry of a collection. */
interface Slot {
  key?: PropertyKey;
  /** The key after `cleanKey`, when it differs. */
  newKey?: PropertyKey;
  value: unknown;
  /** Where it is: a field of the object's own, a prototype's accessor or data, or an entry. */
  from: 'own' | 'accessor' | 'inherited' | 'entry';
  /** The prototype an inherited value is on. */
  holder?: object;
  enumerable: boolean;
  /** A getter makes this object anew at each read. */
  fresh?: boolean;
  /** A string's text after `clean`. */
  text?: string;
  /** Not read: withheld when its holder is rebuilt, and with `'must'`, a reason to rebuild it. */
  cut?: 'must' | 'may';
}

interface Read {
  kind: Kind;
  slots: Slot[];
  dirty: boolean;
  /** Who holds this object, and in which slots. */
  parents: Map<object, Slot[]>;
  /** How many fresh objects lead to it, one from another. */
  fresh: number;
  /** Reached through a field under a symbol: the internals of a class. */
  internal: boolean;
  /** An `'atom'`'s content: does it hold a secret, and a cleaned copy (without its entries and fields). */
  atom?: Atom;
  /** Prototypes that hold a value the object's own fields hide: a copy must not lead to them. */
  hidden: Set<object>;
  /** It cannot be read (a Proxy whose trap throws): withheld where it is referenced. */
  opaque?: boolean;
}

interface Atom {
  dirty: boolean;
  copy: () => unknown;
}

const isInstance = (o: object, name: string): boolean => {
  const ctor = (globalThis as any)[name];
  return typeof ctor === 'function' && o instanceof ctor;
};

/** The platform class `o` is an instance of, if it is one of {@link PLATFORM}. */
const platformClass = (o: object): string | undefined => Object.keys(PLATFORM).find((name) => isInstance(o, name));

/** The own keys every instance of a platform class has: its internals. */
function internalKeys(name: string): Set<PropertyKey> {
  try {
    return new Set(Reflect.ownKeys(new (globalThis as any)[name](...PLATFORM[name]!)));
  } catch {
    return new Set();
  }
}

const isLeaf = (o: object): boolean =>
  ArrayBuffer.isView(o) ||
  o instanceof ArrayBuffer ||
  o instanceof Date ||
  o instanceof RegExp ||
  o instanceof Promise ||
  o instanceof WeakMap ||
  o instanceof WeakSet;

const sizeOf = {
  map: Reflect.getOwnPropertyDescriptor(Map.prototype, 'size')!.get!,
  set: Reflect.getOwnPropertyDescriptor(Set.prototype, 'size')!.get!,
};
/** Is `o` a Map (or Set), of any realm? Asks for no property of it. */
const hasBrand = (o: object, kind: 'map' | 'set'): boolean => {
  try {
    sizeOf[kind].call(o);
    return true;
  } catch {
    return false;
  }
};

/** Is `o` an error, of any realm (a test runner's, a frame's)? Asks for no property of it, only of its prototypes. */
const isError = (o: object): o is Error => {
  if (o instanceof Error) return true;
  for (let p = Object.getPrototypeOf(o); p; p = Object.getPrototypeOf(p)) {
    const ctor = Reflect.getOwnPropertyDescriptor(p, 'constructor')?.value;
    if (typeof ctor === 'function' && (ctor.name === 'Error' || ctor.name === 'DOMException')) return true;
  }
  return false;
};

/** Is `p` a class's own prototype, rather than an object that another was made from with `Object.create`? */
const isClassPrototype = (p: object): boolean => {
  if (BASE_PROTOTYPES.has(p)) return true;
  const ctor = Reflect.getOwnPropertyDescriptor(p, 'constructor')?.value;
  return typeof ctor === 'function' && ctor.prototype === p;
};

/**
 * The pairs of a fetch library's own `Headers` and the like (a class with `append`, `get` and an
 * iterator of pairs), or `undefined`. The methods are looked up on the prototype, so a client that
 * answers any property (a Proxy) is never called. Throws when the pairs do not end.
 */
function customPairs(o: object): [unknown, unknown][] | undefined {
  const pairs: [unknown, unknown][] = [];
  try {
    const proto = Object.getPrototypeOf(o);
    if (!proto || !['append', 'get', Symbol.iterator].every((k) => typeof proto[k] === 'function')) return undefined;
    for (const pair of o as Iterable<unknown>) {
      if (!Array.isArray(pair) || pair.length !== 2) return undefined;
      if (pairs.push(pair as [unknown, unknown]) > MAX_CUSTOM_PAIRS) break;
    }
  } catch {
    return undefined; // not a collection after all: read by its fields
  }
  if (pairs.length > MAX_CUSTOM_PAIRS) throw new RangeError('too many pairs');
  return pairs;
}

const decodeEscapes = (text: string): string =>
  text.replace(/(?:%[0-9a-f]{2})+/gi, (run) => {
    try {
      return decodeURIComponent(run);
    } catch {
      return run;
    }
  });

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

/** A blob, or a file whose name and type are cleaned. Its bytes are not looked at. */
function readBlob(blob: Blob & Partial<File>, clean: (text: string) => string): Atom {
  const type = clean(blob.type);
  const name = typeof blob.name === 'string' ? clean(blob.name) : undefined;
  return {
    dirty: type !== blob.type || name !== blob.name,
    copy: () => (name === undefined ? new Blob([blob], { type }) : new File([blob], name, { type, lastModified: blob.lastModified })),
  };
}

function readString(text: string, clean: (text: string) => string): Atom {
  const out = clean(text);
  return { dirty: out !== text, copy: () => new String(out) };
}

/** An empty collection of the class `name` to put pairs with these names in, or a plain object when it refuses one. */
function emptyPairs(name: string, keys: readonly string[]): object {
  try {
    const probe = new (globalThis as any)[name]();
    for (const key of keys) probe.append(key, '');
    return new (globalThis as any)[name]();
  } catch {
    return {}; // a cleaned name is not a header name
  }
}

/** Every field the object shows. Throws when it cannot be inspected. */
function readFields(obj: object, kind: Kind, platform: string | undefined): Pick<Read, 'slots' | 'hidden'> {
  const slots: Slot[] = [];
  const hidden = new Set<object>();
  const seen = new Set<PropertyKey>();
  const add = (key: PropertyKey, desc: PropertyDescriptor | undefined, slot: Pick<Slot, 'from' | 'enumerable' | 'holder'>): void => {
    seen.add(key);
    try {
      const value = (obj as any)[key];
      // Read twice only to tell an object the getter makes anew, which may lead to more without end.
      const fresh = !!desc?.get && value !== null && typeof value === 'object' && !Object.is(value, (obj as any)[key]);
      slots.push({ key, value, fresh, ...slot });
    } catch {
      // a getter that throws: nothing to pass on
    }
  };

  const internal = platform ? internalKeys(platform) : undefined;
  for (const key of Reflect.ownKeys(obj)) {
    if (kind === 'array' && key === 'length') continue;
    if (kind === 'function' && key !== 'name' && FUNCTION_KEYS.has(key)) continue;
    if (internal?.has(key)) continue;
    // A boxed string's indexes are its characters.
    if (kind === 'atom' && !platform && (key === 'length' || (typeof key === 'string' && /^\d+$/.test(key)))) continue;
    const desc = Reflect.getOwnPropertyDescriptor(obj, key);
    add(key, desc, { from: 'own', enumerable: desc?.enumerable ?? false });
  }
  if (kind === 'atom' && !platform) return { slots, hidden };

  // A platform class is read through its own interface: only a subclass's accessors are left.
  const end = platform ? (globalThis as any)[platform].prototype : undefined;
  for (let p = Object.getPrototypeOf(obj); p !== end && !BASE_PROTOTYPES.has(p); p = Object.getPrototypeOf(p)) {
    const ofClass = isClassPrototype(p);
    for (const key of Reflect.ownKeys(p)) {
      if (CLASS_KEYS.has(key) || (kind === 'function' && key !== 'name' && FUNCTION_KEYS.has(key))) continue;
      const desc = Reflect.getOwnPropertyDescriptor(p, key);
      if (seen.has(key)) {
        if (!ofClass && desc && 'value' in desc && typeof desc.value !== 'function') hidden.add(p);
        continue;
      }
      // `_name` is internal by convention, and may warn when read (Node's deprecated `_headers`).
      if (desc?.get && typeof key === 'string' && key.startsWith('_')) continue;
      if (desc?.get) add(key, desc, { from: 'accessor', holder: p, enumerable: false });
      else if (desc && typeof desc.value !== 'function') add(key, desc, { from: 'inherited', holder: p, enumerable: desc.enumerable ?? false });
      else seen.add(key); // a method, or a setter alone
    }
  }
  if (kind === 'error') {
    // On `Error.prototype` itself: the default name and message, and in some engines the stack (an
    // accessor over what each error holds, so it counts as the error's own).
    for (const key of ERROR_FIELDS) {
      if (!seen.has(key) && key in obj) add(key, undefined, key === 'stack' ? { from: 'own', enumerable: false } : { from: 'inherited', holder: Error.prototype, enumerable: false });
    }
  }
  return { slots, hidden };
}

/** `value` with every string it shows passed through `clean` (see the module doc). */
export function scrubThrown(
  value: unknown,
  { clean, cleanKey = (key) => key, keep = () => false, maxObjects = DEFAULT_MAX_OBJECTS }: ScrubThrownOptions,
): unknown {
  if (maxObjects !== Infinity && !(Number.isInteger(maxObjects) && maxObjects > 0)) {
    throw new RangeError(`scrubThrown: maxObjects must be a positive integer or Infinity, got ${String(maxObjects)}`);
  }
  if (typeof value === 'string') return clean(value);

  /** How to read `v`; `undefined` for what is passed on as it is. A DOM node, and what cannot be inspected, are not read. */
  const classify = (v: unknown): Kind | 'dom' | undefined => {
    if (typeof v === 'function') {
      for (let f: any = v; f && !BASE_PROTOTYPES.has(f); f = Object.getPrototypeOf(f)) {
        const name = Reflect.getOwnPropertyDescriptor(f, 'name')?.value;
        if (!Reflect.ownKeys(f).every((k) => FUNCTION_KEYS.has(k)) || (typeof name === 'string' && clean(name) !== name)) return 'function';
      }
      return undefined;
    }
    if (v === null || typeof v !== 'object') return undefined;
    if (isError(v)) return 'error';
    if (Array.isArray(v)) return 'array';
    if (isLeaf(v)) return undefined;
    if (isInstance(v, 'Node') || isInstance(v, 'Window')) return 'dom';
    if (v instanceof Map || hasBrand(v, 'map')) return 'map';
    if (v instanceof Set || hasBrand(v, 'set')) return 'set';
    return v instanceof String || platformClass(v) ? 'atom' : 'object';
  };
  const kindOf = (v: unknown): Kind | 'dom' | 'opaque' | undefined => {
    try {
      return classify(v);
    } catch {
      return 'opaque'; // a revoked Proxy
    }
  };

  const rootKind = kindOf(value);
  if (rootKind === undefined) return value;
  if (rootKind === 'dom' || rootKind === 'opaque') throw new TypeError('scrubThrown: the value cannot be inspected');

  // 1. Read, breadth first, so what is left unread is what is farthest away.
  const reads = new Map<object, Read>();
  const queue: object[] = [];
  const enqueue = (obj: object, kind: Kind, fresh: number, internal: boolean): void => {
    reads.set(obj, { kind, slots: [], dirty: false, parents: new Map(), fresh, internal, hidden: new Set() });
    queue.push(obj);
  };
  const readObject = (obj: any, r: Read): void => {
    const platform = r.kind === 'atom' ? platformClass(obj) : undefined;
    Object.assign(r, readFields(obj, r.kind, platform));
    const entry = (v: unknown, more?: Partial<Slot>) => r.slots.push({ value: v, from: 'entry', enumerable: true, ...more });
    const pair = ([k, v]: [unknown, unknown]) => (entry(k, typeof k === 'string' ? { text: cleanKey(k) } : {}), entry(v));
    if (r.kind === 'map') Map.prototype.forEach.call(obj, (v, k) => (entry(k), entry(v)));
    if (r.kind === 'set') Set.prototype.forEach.call(obj, (v) => entry(v));
    if (r.kind === 'object') customPairs(obj)?.forEach(pair);
    if (r.kind === 'atom') {
      if (platform && PAIR_CLASSES.has(platform)) {
        for (const p of (globalThis as any)[platform].prototype[Symbol.iterator].call(obj)) pair(p);
      } else {
        r.atom = !platform ? readString(String.prototype.valueOf.call(obj), clean) : platform === 'URL' ? readUrl(obj.href, clean) : readBlob(obj, clean);
        r.dirty = r.atom.dirty;
      }
    }
  };
  /** The cleaned key of a field, when it differs. */
  const renamed = (r: Read, key: PropertyKey | undefined): PropertyKey | undefined => {
    if (typeof key === 'symbol') {
      const { description } = key;
      return description && cleanKey(description) !== description ? Symbol(cleanKey(description)) : undefined;
    }
    if (typeof key !== 'string' || (r.kind === 'array' && /^\d+$/.test(key))) return undefined;
    return cleanKey(key) === key ? undefined : cleanKey(key);
  };
  enqueue(value as object, rootKind, 0, false);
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
      if (slot.from === 'own') slot.newKey = renamed(r, slot.key);
      if (slot.newKey !== undefined) r.dirty = true;
      if (typeof v === 'string') {
        const kept = r.kind === 'error' && (slot.key === 'name' || slot.key === 'code') && keep(v, slot.key, obj as Error);
        slot.text = kept ? v : (slot.text ?? clean(v));
        if (slot.text !== v) r.dirty = true;
        continue;
      }
      if (!reads.has(v as object)) {
        const kind = kindOf(v);
        if (kind === undefined) continue;
        const fresh = r.fresh + (slot.fresh ? 1 : 0);
        const internal = r.internal || typeof slot.key === 'symbol';
        if (kind === 'dom' || kind === 'opaque') slot.cut = kind === 'dom' && internal ? 'may' : 'must';
        // Past the budget, only an object that may hold a secret matters, and that is unknown: withhold it.
        else if (fresh > MAX_FRESH || reads.size >= maxObjects) slot.cut = slot.fresh ? 'may' : 'must';
        if (slot.cut) {
          if (slot.cut === 'must') r.dirty = true;
          continue;
        }
        enqueue(v as object, kind as Kind, fresh, internal);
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
      for (const slot of slots) slot.cut = 'must';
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

  // 3. Rebuild: errors in place where that can be done, everything else copied.
  const target = new Map<object, unknown>();
  const changes = (slot: Slot): boolean =>
    slot.cut !== undefined || (typeof slot.value === 'string' ? slot.text !== slot.value : rebuild.has(slot.value as object));
  const scrubbed = (slot: Slot): unknown => {
    if (slot.cut) return TOO_DEEP;
    if (typeof slot.value === 'string') return slot.text;
    return target.has(slot.value as object) ? target.get(slot.value as object) : slot.value;
  };
  /** The prototype for a copy: the object's own, or the first one past those it was made from that hold the text. */
  const cleanPrototype = (obj: object): object | null => {
    const { slots, hidden } = reads.get(obj)!;
    const own = Object.getPrototypeOf(obj);
    let result = own;
    for (let p = own; p && !BASE_PROTOTYPES.has(p); p = Object.getPrototypeOf(p)) {
      if (!isClassPrototype(p) && (hidden.has(p) || slots.some((s) => s.holder === p && changes(s)))) result = Object.getPrototypeOf(p);
    }
    return result;
  };
  const define = (t: object, slot: Slot, enumerable: boolean): void => {
    let key = slot.newKey ?? slot.key!;
    for (let n = 2; slot.newKey !== undefined && typeof key === 'string' && Object.hasOwn(t, key); n++) key = `${String(slot.newKey)} (${n})`;
    Object.defineProperty(t, key, { value: scrubbed(slot), enumerable, writable: true, configurable: true });
  };
  /** Replace the methods a logger calls: a class's own would throw without its private state, or show it. */
  const setHooks = (copy: any, toString: () => string): void => {
    const hook = (key: PropertyKey, value: unknown) => Object.defineProperty(copy, key, { value, enumerable: false, writable: true, configurable: true });
    for (const key of ['toJSON', INSPECT, Symbol.toPrimitive]) if (copy[key] !== undefined) hook(key, undefined);
    if (typeof copy.toString === 'function' && copy.toString !== Object.prototype.toString && copy.toString !== toString) hook('toString', toString);
  };

  const errorShell = (obj: object): Error => {
    const proto = cleanPrototype(obj);
    return Object.setPrototypeOf(Reflect.construct(Error, []), proto && proto !== Object.prototype ? proto : Error.prototype);
  };
  /** Would an error redefined in place still lead to the text: in private state, a prototype, or a key? */
  const mustCopy = (obj: object): boolean =>
    reads.get(obj)!.slots.some((s) => s.newKey !== undefined || (s.from === 'accessor' && changes(s))) || cleanPrototype(obj) !== Object.getPrototypeOf(obj);
  const errors: object[] = [];
  const others: { obj: object; copy: any; plain: boolean }[] = [];
  for (const obj of rebuild) {
    const { kind, atom, slots } = reads.get(obj)!;
    if (kind === 'error') {
      errors.push(obj);
      target.set(obj, mustCopy(obj) ? errorShell(obj) : obj);
      continue;
    }
    const entries = slots.filter((s) => s.from === 'entry');
    const plain = kind === 'object' && (entries.length > 0 || slots.some((s) => s.from !== 'own' && changes(s)) || cleanPrototype(obj) !== Object.getPrototypeOf(obj));
    const copy =
      kind === 'function' ? TOO_DEEP
      : atom ? atom.copy()
      : kind === 'atom' ? emptyPairs(platformClass(obj)!, entries.filter((_, i) => i % 2 === 0).map((s) => s.text!))
      : kind === 'array' ? new Array((obj as unknown[]).length)
      : kind === 'map' ? new Map()
      : kind === 'set' ? new Set()
      : plain ? {}
      : Object.create(Object.getPrototypeOf(obj));
    target.set(obj, copy);
    others.push({ obj, copy, plain });
  }

  // Errors first, because one that cannot be redefined in place turns into a copy, and the errors
  // that hold it must then lead to the copy: only those slots are written again. An error turns into
  // a copy at most once and a copy can always be written, so this ends.
  const write = (obj: any, slots: readonly Slot[]): boolean => {
    const t = target.get(obj) as object;
    if (t !== obj) {
      for (const slot of slots) {
        if (slot.from === 'own' && typeof slot.value === 'function') continue; // may close over the original
        define(t, slot, slot.from === 'own' && slot.enumerable);
      }
      return true;
    }
    for (const slot of slots) {
      if (!changes(slot)) continue;
      const out = scrubbed(slot);
      if (out === slot.value) continue;
      try {
        const own = Reflect.getOwnPropertyDescriptor(obj, slot.key!);
        const more = own && 'value' in own ? {} : { enumerable: slot.enumerable, writable: true, configurable: true };
        Object.defineProperty(obj, slot.key!, { value: out, ...more });
        if (!Object.is(obj[slot.key!], out)) return false; // a Proxy that ignored it
      } catch {
        return false; // frozen, or a field that cannot be redefined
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
  for (const obj of errors) if (target.get(obj) !== obj) setHooks(target.get(obj), Error.prototype.toString);

  // Then the copies, once each: every target they lead to is settled.
  for (const { obj, copy, plain } of others) {
    if (typeof copy !== 'object') continue; // a withheld function, a URL that became text
    const { kind, slots } = reads.get(obj)!;
    for (const slot of slots) {
      // The symbols of a collection class are its internals; its entries say what it holds.
      if (slot.from === 'entry' || (plain && typeof slot.key === 'symbol')) continue;
      define(copy, slot, slot.from === 'own' ? slot.enumerable : plain);
    }
    const entries = slots.filter((s) => s.from === 'entry').map(scrubbed);
    if (kind === 'set') for (const v of entries) copy.add(v);
    else if (kind === 'map') for (let i = 0; i < entries.length; i += 2) copy.set(entries[i], entries[i + 1]);
    else {
      const isPlain = Object.getPrototypeOf(copy) === Object.prototype;
      for (let i = 0; i < entries.length; i += 2) {
        if (isPlain) copy[String(entries[i])] = entries[i + 1];
        else copy.append(entries[i], entries[i + 1]);
      }
    }
    if (kind === 'object') setHooks(copy, Object.prototype.toString);
  }
  return target.get(value as object);
}
