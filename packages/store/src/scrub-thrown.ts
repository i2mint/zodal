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
 * 1. **Read** every reachable object, nearest first; last, what only functions and fields under a
 *    symbol (a class's internals) lead to.
 * 2. **Mark** the objects that hold a string `clean` changes, and every object that leads to one
 *    (cycles included): only those are rebuilt; the rest come back as they were.
 * 3. **Rebuild.** An error keeps its identity: its own fields are redefined (never assigned, which
 *    could run a setter that writes live state). When that cannot be done (frozen, sealed, a read-only
 *    field) or leaves the text behind (in private state an accessor shows, in a prototype it was
 *    made from), it is copied: a real `Error` of the same class, or of the first class past such a
 *    prototype. Any other object is copied, never written: it may be live state the provider uses.
 *
 * **A copy** has the fields that were read as its own, and keeps the class, with these limits. It
 * has none of the class's private state, so each method a logger calls (`toJSON`, `toString`,
 * `Symbol.toPrimitive`, Node's `inspect.custom`) is tried on the finished copy, and replaced by a
 * standard one when it throws or shows the text. The standard `toJSON` shows every enumerable field,
 * so also one the class's own left out. An error's own functions, which may close over the original
 * (a `ZodError`'s `format`), are left out. When an accessor or a collection class still shows the
 * text on the copy, or throws or shows nothing there (private state), an object that is no error
 * becomes a plain object of the values read, those of accessors non-enumerable; a `Request` or
 * `Response` always does, with all of them listed. A subclass of `Array`, `Map`, `Set` or a platform
 * class becomes that class.
 *
 * **Reading runs the accessors a class defines**, which may do anything: so not those of live
 * input or output (an emitter: a socket, a stream, a database client), of a function, of what only
 * a field under a symbol leads to (a class's internals), nor one whose name starts with `_`. A
 * promise an accessor returns is marked as handled, so its rejection is not reported again.
 *
 * **Withheld** ({@link TOO_DEEP} in the rebuilt parent), since nobody knows what they hold: an
 * object left unread past `maxObjects`, one that cannot be inspected (a revoked Proxy), a DOM node
 * or window (reading one runs layout and leads to the whole page), and a function whose name or
 * fields hold a secret. So a value with nothing to scrub comes back as it was unless it holds one
 * of the first three.
 *
 * **Not looked at**, passed on in a value with nothing to scrub, and withheld in any other: past
 * {@link MAX_FRESH} in a row, the objects an accessor makes anew at each read
 * (`path.parent.parent...`); a DOM node that only functions or a class's internals lead to; what a
 * function leads to and no ordinary field does, past `maxObjects`. **Never looked at**: the content of buffers, typed arrays and
 * blobs, `Date`, `RegExp`, `Promise`, iterators, the weak collections, a boxed string of another
 * realm, a symbol that is itself a value, the accessors named above, and private state that no
 * field, accessor or entry shows (also when a method, such as `toJSON`, shows it).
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

/** Methods that printing an object calls. */
const HOOKS = new Set<PropertyKey>(['toString', 'toJSON', 'valueOf', INSPECT, Symbol.toPrimitive]);

/** The ones tried on a finished copy. */
const TRIED_HOOKS = ['toJSON', 'toString', INSPECT, Symbol.toPrimitive] as const;

/** Values checked in what the `toJSON` methods of the copies return, over all of them; past it they are replaced. */
const MAX_HOOK_VALUES = 100_000;

/** How an object is reached, when not by ordinary fields alone. */
const BY_FUNCTION = 1;
/** Through a field under a symbol: the internals of a class. */
const INTERNAL = 2;

/** What JSON shows of the fields of `root`: all of them, or, when they lead back to themselves, each object once. */
function jsonOf(root: object, first: object = {}): unknown {
  let cyclic = false;
  const build = (once: boolean): unknown => {
    const open = new Set<object>();
    const done = new Map<object, unknown>();
    const show = (v: any): unknown => {
      if (typeof v === 'function') return undefined;
      if (typeof v === 'bigint') return String(v);
      if (v === null || typeof v !== 'object' || v instanceof String || v instanceof Number || v instanceof Boolean) return v;
      if (open.has(v)) {
        cyclic = true;
        return undefined;
      }
      if (done.has(v)) return once ? undefined : done.get(v);
      open.add(v);
      let out: unknown;
      try {
        const own = v !== root && typeof v.toJSON === 'function' && v.toJSON !== showFields && v.toJSON !== showErrorFields;
        const shown = own ? v.toJSON('') : v;
        if (shown !== v) out = show(shown);
        else if (Array.isArray(v)) out = v.map(show);
        else out = Object.fromEntries(Object.entries(v === root ? { ...first, ...v } : v).map(([key, field]) => [key, show(field)]));
      } catch {
        out = undefined; // its own `toJSON` fails
      }
      open.delete(v);
      done.set(v, out);
      return out;
    };
    return show(root);
  };
  const all = build(false);
  return cyclic ? build(true) : all;
}

/** A `toJSON` that says what JSON would show without one. */
function showFields(this: object): unknown {
  return jsonOf(this);
}

/** The same for an error, whose name and message are no enumerable fields. */
function showErrorFields(this: Error): unknown {
  return jsonOf(this, { name: this.name, message: this.message });
}

/** Node's `inspect`, where there is one. */
const nodeInspect = (): ((value: unknown) => string) | undefined => (globalThis as any).process?.getBuiltinModule?.('node:util')?.inspect;

/** The `Symbol.toStringTag` an accessor of a class gives `o`, which would throw on a copy without its private state. */
const tagOf = (o: object): string | undefined => {
  for (let p = Object.getPrototypeOf(o); p; p = Object.getPrototypeOf(p)) {
    const desc = Reflect.getOwnPropertyDescriptor(p, Symbol.toStringTag);
    if (!desc) continue;
    try {
      const tag = desc.get?.call(o);
      return typeof tag === 'string' ? tag : undefined;
    } catch {
      return undefined;
    }
  }
  return undefined;
};

/** Do these pairs hold what `flat` lists (name, value, name, value...)? */
const samePairs = (pairs: readonly [unknown, unknown][] | undefined, flat: readonly unknown[]): boolean =>
  !!pairs && pairs.length * 2 === flat.length && pairs.every(([k, v], i) => Object.is(k, flat[2 * i]) && Object.is(v, flat[2 * i + 1]));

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
  /** Where it is: a field of the object's own, a prototype's accessor or data (`hidden`: an own field covers it), or an entry. */
  from: 'own' | 'accessor' | 'inherited' | 'hidden' | 'entry';
  /** The prototype an inherited value is on. */
  holder?: object;
  enumerable: boolean;
  /** A prototype's getter makes this object anew at each read. */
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
  /** Reached only through a function ({@link BY_FUNCTION}), a class's internals ({@link INTERNAL}), or both; 0: by ordinary fields. */
  via: number;
  /** Its fields were read. */
  read: boolean;
  /** An `'atom'`'s content: does it hold a secret, and a cleaned copy (without its entries and fields). */
  atom?: Atom;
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
    if (typeof ctor !== 'function' || (ctor.name !== 'Error' && ctor.name !== 'DOMException')) continue;
    // Not any class that is named `Error`: that may be live state, and an error is written in place.
    return Object.prototype.toString.call(o) === `[object ${ctor.name}]` || Object.hasOwn(o, 'stack');
  }
  return false;
};

/** Is `p` a class's own prototype, rather than an object that another was made from with `Object.create`? */
const isClassPrototype = (p: object): boolean => {
  if (BASE_PROTOTYPES.has(p)) return true;
  const ctor = Reflect.getOwnPropertyDescriptor(p, 'constructor')?.value;
  return typeof ctor === 'function' && ctor.prototype === p;
};

/** Does a prototype of `o` have the method `key`? Asks for no property of `o` itself (a Proxy may answer any). */
const inheritsMethod = (o: object, key: PropertyKey): boolean => {
  for (let p = Object.getPrototypeOf(o); p; p = Object.getPrototypeOf(p)) {
    const desc = Reflect.getOwnPropertyDescriptor(p, key);
    if (desc) return typeof desc.value === 'function';
  }
  return false;
};

/** Is `o` live input or output (a socket, a stream, a database client)? Its accessors are not run: they may warn or act. */
const isEmitter = (o: object): boolean => inheritsMethod(o, 'on') && inheritsMethod(o, 'emit');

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

/** `name`, or the first of `name (2)`, `name (3)`... that is not taken. Goes on from the last number it gave. */
function uniqueName(taken: (name: string) => boolean): (name: string) => string {
  const next = new Map<string, number>();
  return (name) => {
    if (!taken(name)) return name;
    let n = next.get(name) ?? 2;
    while (taken(`${name} (${n})`)) n++;
    next.set(name, n + 1);
    return `${name} (${n})`;
  };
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

/** Report no rejection of `promise`. Not by its own `then`, which may start work (a lazy query). */
function markHandled(promise: Promise<unknown>): void {
  try {
    Promise.prototype.then.call(promise, undefined, () => {});
  } catch {
    // a subclass that cannot be derived from
  }
}

/** Every field the object shows. Throws when it cannot be inspected. */
function readFields(obj: object, kind: Kind, platform: string | undefined, internal: boolean): Slot[] {
  const slots: Slot[] = [];
  const seen = new Set<PropertyKey>();
  const add = (key: PropertyKey, desc: PropertyDescriptor | undefined, slot: Pick<Slot, 'from' | 'enumerable' | 'holder'>): void => {
    seen.add(key);
    try {
      const value = (obj as any)[key];
      if (desc?.get && value instanceof Promise) markHandled(value); // run by this read: its failure is nobody's
      // Read twice only to tell an object the getter makes anew, which may lead to more without end.
      const fresh =
        slot.from === 'accessor' && value !== null && (typeof value === 'object' || typeof value === 'function') && !(value instanceof Promise) && !Object.is(value, (obj as any)[key]);
      slots.push({ key, value, fresh, ...slot });
    } catch {
      // a getter that throws: nothing to pass on
    }
  };

  const ofPlatform = platform ? internalKeys(platform) : undefined;
  for (const key of Reflect.ownKeys(obj)) {
    seen.add(key);
    if (kind === 'array' && key === 'length') continue;
    if (kind === 'function' && key !== 'name' && FUNCTION_KEYS.has(key)) continue;
    if (ofPlatform?.has(key)) continue;
    // A boxed string's indexes are its characters.
    if (kind === 'atom' && !platform && (key === 'length' || (typeof key === 'string' && /^\d+$/.test(key)))) continue;
    const desc = Reflect.getOwnPropertyDescriptor(obj, key);
    if (kind === 'function' && desc?.get) continue;
    add(key, desc, { from: 'own', enumerable: desc?.enumerable ?? false });
  }
  if (kind === 'atom' && !platform) return slots;

  // A platform class is read through its own interface: only a subclass's accessors are left.
  const end = platform ? (globalThis as any)[platform].prototype : undefined;
  // The accessors of a class's internals add nothing: what it shows, its own accessors show.
  const runs = kind !== 'function' && !internal && !isEmitter(obj);
  for (let p = Object.getPrototypeOf(obj); p !== end && !BASE_PROTOTYPES.has(p); p = Object.getPrototypeOf(p)) {
    const ofClass = isClassPrototype(p);
    for (const key of Reflect.ownKeys(p)) {
      if (CLASS_KEYS.has(key) || (kind === 'function' && key !== 'name' && FUNCTION_KEYS.has(key))) continue;
      const desc = Reflect.getOwnPropertyDescriptor(p, key);
      if (seen.has(key)) {
        if (!ofClass && desc && 'value' in desc && typeof desc.value !== 'function') {
          slots.push({ key, value: desc.value, from: 'hidden', holder: p, enumerable: false });
        }
        continue;
      }
      // `_name` is internal by convention, and may warn when read (Node's deprecated `_headers`).
      if (desc?.get && (!runs || (typeof key === 'string' && key.startsWith('_')))) continue;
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
  return slots;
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
        if (!Reflect.ownKeys(f).every((k) => FUNCTION_KEYS.has(k)) || (typeof name === 'string' && cleanKey(name) !== name)) return 'function';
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
  // By how they are reached (`via`), so what ordinary fields lead to is read first, and in full.
  const queues: object[][] = [[], [], [], []];
  const enqueue = (obj: object, kind: Kind, fresh: number, via: number): void => {
    reads.set(obj, { kind, slots: [], dirty: false, parents: new Map(), fresh, via, read: false });
    queues[via]!.push(obj);
  };
  const readObject = (obj: any, r: Read): void => {
    const platform = r.kind === 'atom' ? platformClass(obj) : undefined;
    r.slots = readFields(obj, r.kind, platform, (r.via & INTERNAL) !== 0);
    if (r.kind === 'function') for (const s of r.slots) if (s.key === 'name' && typeof s.value === 'string') s.text = cleanKey(s.value);
    const entry = (v: unknown, more?: Partial<Slot>) => r.slots.push({ value: v, from: 'entry', enumerable: true, ...more });
    const pair = ([k, v]: [unknown, unknown]) => (entry(k, typeof k === 'string' ? { text: cleanKey(k) } : {}), entry(v));
    // A Proxy around one (Vue's `reactive`) is read through its own method.
    if (r.kind === 'map') (hasBrand(obj, 'map') ? Map.prototype.forEach : obj.forEach).call(obj, (v: unknown, k: unknown) => (entry(k), entry(v)));
    if (r.kind === 'set') (hasBrand(obj, 'set') ? Set.prototype.forEach : obj.forEach).call(obj, (v: unknown) => entry(v));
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
  const readNext = (obj: object): void => {
    const r = reads.get(obj)!;
    if (r.read) return; // moved to an earlier queue
    r.read = true;
    try {
      readObject(obj, r);
    } catch {
      if (obj === value) throw new TypeError('scrubThrown: the value cannot be inspected');
      r.opaque = true;
      r.slots = [];
      return;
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
      const fresh = r.fresh + (slot.fresh ? 1 : 0);
      const via = r.via | (r.kind === 'function' ? BY_FUNCTION : 0) | (typeof slot.key === 'symbol' ? INTERNAL : 0);
      const known = reads.get(v as object);
      if (known && !known.read) {
        known.fresh = Math.min(known.fresh, fresh);
        if (via < known.via) {
          known.via = via;
          queues[via]!.push(v as object);
        }
      }
      if (!known) {
        const kind = kindOf(v);
        if (kind === undefined) continue;
        if (kind === 'dom' || kind === 'opaque') slot.cut = kind === 'dom' && via ? 'may' : 'must';
        else if (fresh > MAX_FRESH) slot.cut = 'may';
        // Past the budget, only an object that may hold a secret matters, and that is unknown: withhold it.
        else if (reads.size >= maxObjects) slot.cut = via & BY_FUNCTION ? 'may' : 'must';
        if (slot.cut) {
          if (slot.cut === 'must') r.dirty = true;
          continue;
        }
        enqueue(v as object, kind as Kind, fresh, via);
      }
      const { parents } = reads.get(v as object)!;
      const held = parents.get(obj);
      if (held) held.push(slot);
      else parents.set(obj, [slot]);
    }
  };
  enqueue(value as object, rootKind, 0, 0);
  for (const queue of queues) for (const obj of queue) readNext(obj); // `queue` grows meanwhile
  for (const r of reads.values()) {
    if (!r.opaque) continue;
    for (const [p, slots] of r.parents) {
      for (const slot of slots) slot.cut = 'must';
      reads.get(p)!.dirty = true;
    }
  }

  // 2. Mark: what holds a secret, and everything that leads to it.
  const rebuild = new Set<object>();
  const mark = (is: (r: Read) => boolean): void => {
    const todo = [...reads].filter(([obj, r]) => is(r) && !rebuild.has(obj)).map(([obj]) => obj);
    for (const obj of todo) rebuild.add(obj);
    while (todo.length) {
      for (const p of reads.get(todo.pop()!)!.parents.keys()) {
        if (rebuild.has(p)) continue;
        rebuild.add(p);
        todo.push(p);
      }
    }
  };
  mark((r) => r.dirty);
  if (!rebuild.size) return value;
  mark((r) => r.slots.some((slot) => slot.cut)); // in a value that holds a secret, what was not looked at may hold it too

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
    const { slots } = reads.get(obj)!;
    const own = Object.getPrototypeOf(obj);
    let result = own;
    for (let p = own; p && !BASE_PROTOTYPES.has(p); p = Object.getPrototypeOf(p)) {
      if (!isClassPrototype(p) && slots.some((s) => s.holder === p && changes(s))) result = Object.getPrototypeOf(p);
    }
    return result;
  };
  /** Give each field whose name was cleaned a name no other field has. */
  const settleKeys = (slots: readonly Slot[]): void => {
    const used = new Set<unknown>(slots.filter((s) => s.newKey === undefined).map((s) => s.key));
    const unique = uniqueName((name) => used.has(name));
    for (const slot of slots) {
      if (typeof slot.newKey !== 'string') continue;
      slot.newKey = unique(slot.newKey);
      used.add(slot.newKey);
    }
  };
  const setHidden = (o: object, key: PropertyKey, value: unknown) => Object.defineProperty(o, key, { value, enumerable: false, writable: true, configurable: true });
  const define = (t: object, slot: Slot, enumerable: boolean): void => {
    const value = scrubbed(slot);
    // Text in place of a method that a logger calls would make the object unprintable.
    if (typeof slot.value === 'function' && value !== slot.value && HOOKS.has(slot.key!)) return;
    Object.defineProperty(t, slot.newKey ?? slot.key!, { value, enumerable, writable: true, configurable: true });
  };
  /** The methods a logger calls that copies have from their class, to be tried once every copy is finished. */
  const hooks: { copy: any; key: (typeof TRIED_HOOKS)[number]; method: unknown; had: PropertyDescriptor | undefined; standard: unknown }[] = [];
  /** Note `copy`'s own and its class's; until they are tried, harmless ones stand in. */
  const setHooksAside = (obj: object, copy: any): void => {
    const ofError = reads.get(obj)!.kind === 'error';
    const standards = { toJSON: ofError ? showErrorFields : showFields, toString: ofError ? Error.prototype.toString : Object.prototype.toString };
    for (const key of TRIED_HOOKS) {
      if (!(key in copy)) continue;
      const standard = key === 'toJSON' || key === 'toString' ? standards[key] : undefined;
      let method: unknown;
      try {
        method = copy[key];
        if (typeof method !== 'function' || method === standard || method === Object.prototype.toString) continue;
      } catch {
        // an accessor over private state
      }
      hooks.push({ copy, key, method, had: Reflect.getOwnPropertyDescriptor(copy, key), standard });
      setHidden(copy, key, key === 'toJSON' ? () => ({}) : standard);
    }
    if (!Object.hasOwn(copy, Symbol.toStringTag)) {
      const tag = tagOf(obj);
      if (tag !== undefined) setHidden(copy, Symbol.toStringTag, clean(tag) === tag ? tag : 'Object');
    }
  };
  let hookValues = 0;
  let copies = new Set<unknown>();
  /** Does what a hook returned hold no text to clean, and nothing of an original? Throws when it does. */
  const checkResult = (out: unknown): void => {
    JSON.stringify(out, function (this: any, key: string, shown: unknown) {
      if (++hookValues > MAX_HOOK_VALUES) throw new RangeError('too much to check');
      const raw = this[key];
      if (raw !== null && typeof raw === 'object') {
        if (rebuild.has(raw) && target.get(raw) !== raw) throw new TypeError('an original');
        if (reads.has(raw) || copies.has(raw)) return undefined; // clean, and its own hook is tried on its own
      }
      if (cleanKey(key) !== key || (typeof shown === 'string' && clean(shown) !== shown)) throw new TypeError('not clean');
      return typeof shown === 'bigint' ? undefined : shown;
    });
  };
  const works = (copy: object, key: PropertyKey, method: unknown): boolean => {
    if (typeof method !== 'function') return false;
    try {
      if (key === 'toJSON') {
        checkResult(method.call(copy, ''));
        return true;
      }
      const inspect = nodeInspect();
      const results =
        key === INSPECT ? [method.call(copy, 2, { depth: 2, stylize: String }, inspect ?? String)]
        : key === 'toString' ? [method.call(copy)]
        : [method.call(copy, 'string'), method.call(copy, 'default')];
      return results.every((out) => {
        if (out === null || typeof out !== 'object') return typeof out !== 'string' || clean(out) === out;
        if (key !== INSPECT || !inspect) return false;
        checkResult(out);
        const text = inspect(out);
        return clean(text) === text;
      });
    } catch {
      return false;
    }
  };
  /** Give each copy its class's hooks back where they work on it, else the standard ones. */
  const settleHooks = (): void => {
    copies = new Set(target.values());
    for (const { copy, key, method, had, standard } of hooks) {
      const keep = works(copy, key, method);
      if (!keep) setHidden(copy, key, standard);
      else if (had) Object.defineProperty(copy, key, had);
      else {
        delete copy[key];
        if (copy[key] !== method) setHidden(copy, key, method); // it lost its class
      }
    }
  };

  const errorShell = (obj: object): Error => {
    const proto = cleanPrototype(obj);
    return Object.setPrototypeOf(Reflect.construct(Error, []), proto && proto !== Object.prototype ? proto : Error.prototype);
  };
  const errors: object[] = [];
  const others: object[] = [];
  for (const obj of rebuild) {
    const { kind, atom, slots } = reads.get(obj)!;
    settleKeys(slots);
    if (kind === 'error') {
      errors.push(obj);
      // In place it would still lead to the text, in a key or a prototype.
      const mustCopy = slots.some((s) => s.newKey !== undefined) || cleanPrototype(obj) !== Object.getPrototypeOf(obj);
      target.set(obj, mustCopy ? errorShell(obj) : obj);
      continue;
    }
    const names = slots.filter((s) => s.from === 'entry').filter((_, i) => i % 2 === 0);
    target.set(
      obj,
      kind === 'function' ? TOO_DEEP
      : atom ? atom.copy()
      : kind === 'atom' ? emptyPairs(platformClass(obj)!, names.map((s) => s.text!))
      : kind === 'array' ? new Array((obj as unknown[]).length)
      : kind === 'map' ? new Map()
      : kind === 'set' ? new Set()
      : Object.create(cleanPrototype(obj)),
    );
    if (typeof target.get(obj) === 'object') others.push(obj); // else a withheld function, or a URL that became text
  }

  /** Put the entries of a collection in its copy. */
  const fillEntries = (kind: Kind, copy: any, entries: readonly unknown[]): void => {
    if (kind === 'set') {
      copy.clear();
      for (const v of entries) copy.add(v);
      return;
    }
    if (kind === 'map') {
      copy.clear();
      const unique = uniqueName((name) => copy.has(name)); // two names may be cleaned to one
      for (let i = 0; i < entries.length; i += 2) {
        const k = entries[i];
        copy.set(typeof k === 'string' ? unique(k) : k, entries[i + 1]);
      }
      return;
    }
    if (Object.getPrototypeOf(copy) !== Object.prototype) {
      for (let i = 0; i < entries.length; i += 2) copy.append(entries[i], entries[i + 1]);
      return;
    }
    const lists = new Map<string, unknown[]>();
    for (let i = 0; i < entries.length; i += 2) {
      const name = String(entries[i]);
      if (!lists.has(name)) lists.set(name, Object.hasOwn(copy, name) ? [copy[name]] : []);
      lists.get(name)!.push(entries[i + 1]);
    }
    for (const [name, list] of lists) {
      Object.defineProperty(copy, name, { value: list.length > 1 ? list : list[0], enumerable: true, writable: true, configurable: true });
    }
  };
  /** Fill a copy with its own fields and entries. May be done again, when an error it holds became a copy. */
  const fill = (obj: object): void => {
    const { kind, slots } = reads.get(obj)!;
    const copy = target.get(obj) as object;
    for (const slot of slots) if (slot.from === 'own') define(copy, slot, slot.enumerable);
    if (kind === 'map' || kind === 'set') fillEntries(kind, copy, slots.filter((s) => s.from === 'entry').map(scrubbed));
  };

  /** Redefine the changed fields of an error in place, or all of them in its copy. False when it must become a copy. */
  const write = (obj: any, slots: readonly Slot[]): boolean => {
    const t = target.get(obj) as object;
    for (const slot of slots) {
      if (slot.from === 'hidden') continue;
      if (t !== obj) {
        if (slot.from === 'own' && typeof slot.value === 'function') continue; // may close over the original
        define(t, slot, slot.from === 'own' && slot.enumerable);
        continue;
      }
      if (slot.from === 'accessor' || !changes(slot)) continue; // an accessor is checked by `shows`
      const hook = typeof slot.value === 'function' && HOOKS.has(slot.key!);
      const out = hook ? (slot.key === 'toString' ? Error.prototype.toString : undefined) : scrubbed(slot);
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
  /** Does `t` (an error written in place, a copy) still show what an accessor or a prototype of `obj` showed? */
  const shows = (obj: object, t: any): boolean =>
    reads.get(obj)!.slots.some((slot) => {
      if (slot.from !== 'accessor' && slot.from !== 'inherited') return false;
      if (!changes(slot) && (t === obj || t instanceof Error)) return false;
      try {
        const now = t[slot.key!];
        if (!changes(slot)) return now === undefined && slot.value !== undefined; // private state kept in a WeakMap
        return !Object.is(now, scrubbed(slot)) && !(typeof now === 'string' && clean(now) === now);
      } catch {
        return true; // private state that a copy does not have
      }
    });

  // Fill the copies, then the errors that hold them. An error that cannot be redefined in place, or
  // whose accessors still show the text after it, turns into a copy, and what holds it is written
  // again. It does so at most once and a copy can always be written, so this ends.
  for (const obj of others) fill(obj);
  let pending = new Map<object, Slot[]>(errors.map((e) => [e, reads.get(e)!.slots]));
  let unchecked = new Set(errors);
  while (pending.size || unchecked.size) {
    const stuck = new Set([...pending].filter(([obj, slots]) => !write(obj, slots)).map(([obj]) => obj));
    if (!stuck.size) {
      for (const obj of unchecked) if (target.get(obj) === obj && shows(obj, obj)) stuck.add(obj);
      unchecked = new Set();
    }
    for (const obj of stuck) target.set(obj, errorShell(obj));
    pending = new Map();
    const refill = new Set<object>();
    for (const obj of stuck) {
      for (const [p, slots] of reads.get(obj)!.parents) {
        if (reads.get(p)!.kind !== 'error') {
          if (typeof target.get(p) === 'object') refill.add(p);
          continue;
        }
        unchecked.add(p);
        const more = pending.get(p) ?? [];
        for (const slot of slots) more.push(slot);
        pending.set(p, more);
      }
    }
    for (const p of refill) fill(p);
    for (const obj of stuck) pending.set(obj, reads.get(obj)!.slots);
  }
  for (const obj of errors) if (target.get(obj) !== obj) setHooksAside(obj, target.get(obj));

  // An object that is no error keeps its class when its fields were all the class showed. Else its
  // methods would throw or show the text: it becomes a plain object of what was read.
  for (const obj of others) {
    const { kind, slots } = reads.get(obj)!;
    const copy = target.get(obj) as any;
    const entries = slots.filter((s) => s.from === 'entry');
    if (kind === 'atom') {
      if (entries.length) fillEntries(kind, copy, entries.map(scrubbed));
      for (const slot of slots) if (slot.from === 'accessor') define(copy, slot, false);
    }
    if (kind !== 'object') continue;
    const isMessage = isInstance(obj, 'Request') || isInstance(obj, 'Response'); // what a copy of one can do depends on the runtime
    if (!isMessage) setHooksAside(obj, copy);
    if (isMessage || shows(obj, copy) || (entries.length && !samePairs(customPairs(copy), entries.map(scrubbed)))) {
      Object.setPrototypeOf(copy, Object.prototype);
      // The symbols of a class are its internals.
      for (const key of Object.getOwnPropertySymbols(copy)) if (key !== Symbol.toStringTag) delete copy[key];
      for (const slot of slots) {
        if (slot.from !== 'accessor' && slot.from !== 'inherited') continue;
        if (HOOKS.has(slot.key!)) continue;
        // An object is listed only when it cannot lead back here, which JSON would refuse.
        define(copy, slot, (isMessage || slot.from === 'inherited') && (slot.value === null || typeof slot.value !== 'object' || reads.get(slot.value)?.kind === 'atom'));
      }
      fillEntries(kind, copy, entries.map(scrubbed));
    }
  }
  settleHooks();
  return target.get(value as object);
}
