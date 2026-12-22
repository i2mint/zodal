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
 *    field, such as the `toString` of a `ZodError`) or leaves the text behind (in private state an accessor shows, in a prototype it was
 *    made from), it is copied: a real `Error` of the same class, or of the first class past such a
 *    prototype. Any other object is copied, never written: it may be live state the provider uses.
 *
 * **A copy** has the fields that were read as its own, keeps the class, and has none of the class's
 * private state, so a method may throw on it.
 *
 * - What an accessor gave is a hidden (non-enumerable) field, so the accessor does not run again,
 *   unless it gave a function: that one is asked again on the copy, for one bound to it. The answer
 *   is `undefined` when the accessor throws there, or gives anything but a function, a function whose
 *   source holds a secret, or the original's again and that is no method of the class: one bound once
 *   and kept, or one shared by all, which look the same. (A method there is a non-enumerable field:
 *   one assigned to the prototype, as in a class compiled to ES5, looks like one kept, and is not given.)
 * - The methods a logger calls (`toJSON`, `toString`, `valueOf`, `Symbol.toPrimitive`, Node's
 *   `inspect.custom`) are guarded: once the class's own has thrown, a standard one answers (for
 *   JSON: the fields that hold no object, so also one the class left out), and a text it returns is
 *   cleaned. An object it returns is not, so a class whose method reads a secret kept outside the
 *   object (a module's `WeakMap`, a live object it closes over) can show it.
 * - Functions that are an object's own fields may close over the original: a copy has none (nor a
 *   `ZodError`'s `format`, nor a class's arrow-function fields), except one of a plain object, and
 *   those listed in an array or a collection; there, and on an error redefined in place, those a
 *   logger calls are replaced.
 * - These become a plain object of the values read: a `Request` or `Response`, with all of them
 *   listed; a collection class that does not show the cleaned entries; an object whose class holds
 *   the text on its prototype. A subclass of `Array`, `Map`, `Set` or a platform class becomes that
 *   class.
 *
 * **Reading runs the accessors a class defines**, which may do anything: so not those of live
 * input or output (an emitter: a socket, a stream, a database client), of a function, of what only
 * a field under a symbol leads to (a class's internals; its `Symbol.toStringTag` does run), nor one
 * whose name starts with `_`. One that gives an object runs twice, to see if it makes a new one. A
 * promise an accessor returns is marked as handled, so its rejection is not reported again.
 *
 * **Withheld** ({@link TOO_DEEP} in the rebuilt parent), since nobody knows what they hold: an
 * object left unread past `maxObjects`, one that cannot be inspected (a revoked Proxy), a DOM node
 * or window (reading one runs layout and leads to the whole page), and a function whose name, fields
 * or source hold a secret as it is written (name and source go through `cleanKey`; so a secret that
 * is a common word in code withholds many functions). So a value with nothing to scrub comes back as it was unless it holds one
 * of the first three.
 *
 * **Not looked at**, passed on in a value with nothing to scrub, and withheld in any other: past
 * {@link MAX_FRESH} in a row, the objects an accessor makes anew at each read
 * (`path.parent.parent...`); a DOM node that only functions or a class's internals lead to; what a
 * function leads to and no ordinary field does, past `maxObjects`.
 *
 * **Never looked at**:
 *
 * - the content of buffers, typed arrays and blobs, `Date`, `RegExp`, `Promise`, iterators, the weak
 *   collections, a boxed string of another realm, a symbol that is itself a value, and the accessors
 *   named above;
 * - what a function closes over or is bound to, whether it is kept or an accessor gives it on the
 *   copy (calling it may give a secret), its `prototype`, and a static field of it named `caller`,
 *   `arguments` or `length`, or a `name` that is no text;
 * - the functions of an object used as a prototype (`Object.create(client)`): their source, their
 *   fields, what they close over;
 * - the source of a class that a listed class extends;
 * - the class of an object: its name and source, its methods and theirs, a function an accessor
 *   bound once and hid there as a method is;
 * - the name of an inherited field, and what an own getter throws when it is read;
 * - private state that no field, accessor or entry shows (also when a method, such as `toJSON`,
 *   shows it).
 */

/** What replaces an object that is not passed on (unread past `maxObjects`, or that cannot be inspected or copied). */
export const TOO_DEEP = '[withheld: too large to scrub]';

export interface ScrubThrownOptions {
  /** The text with its secrets replaced. */
  clean: (text: string) => string;
  /** The same for the name of a field or a header, and for the name and the source of a function. Default: names are kept (a `clean` that withholds every text would merge them). */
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

/** A function's source text, as `String(f)` prints it whatever its own `toString` does. */
const sourceOf = (f: object): string => {
  try {
    const source = Function.prototype.toString.call(f);
    // A built-in or a bound one has no text of its own. The whole text is matched: a comment may end like one.
    return /^[^{]*\{\s*\[native code\]\s*\}\s*$/.test(source) ? '' : source;
  } catch {
    return ''; // a Proxy, in some engines
  }
};

/** Prototypes with nothing of the value's own to read. */
const BASE_PROTOTYPES = new Set<object | null>([
  null, Object.prototype, Array.prototype, Function.prototype, Error.prototype, Map.prototype, Set.prototype,
]);

const isIndex = (key: PropertyKey | undefined): boolean => typeof key === 'string' && /^(0|[1-9]\d*)$/.test(key);

/** Node's hook for printing an object. */
const INSPECT = Symbol.for('nodejs.util.inspect.custom');

/** How an object is reached, when not by ordinary fields alone. */
const BY_FUNCTION = 1;
/** Through a field under a symbol: the internals of a class. */
const INTERNAL = 2;

/** The fields of `o` that hold no object, as JSON can show them. */
const flatFields = (o: object): Record<string, unknown> =>
  Object.fromEntries(
    Object.entries(o)
      .filter(([, v]) => v === null || (typeof v !== 'object' && typeof v !== 'function'))
      .map(([key, v]) => [key, typeof v === 'bigint' ? String(v) : v]),
  );

type Method = (this: any, ...args: any[]) => unknown;

/** What answers on a copy in place of the methods a logger calls, when the class's own does not work there. */
const STANDARD_HOOKS: Record<PropertyKey, Method> = {
  toJSON() {
    return flatFields(this);
  },
  toString: Object.prototype.toString,
  valueOf() {
    return this; // `'' + copy` then asks `toString`
  },
  [Symbol.toPrimitive](hint: unknown) {
    return hint === 'number' ? NaN : this.toString();
  },
  [INSPECT]() {
    return this; // print it as an object without the hook
  },
};
const STANDARD_ERROR_HOOKS: Record<PropertyKey, Method> = {
  ...STANDARD_HOOKS,
  toJSON() {
    return { name: this.name, message: this.message, ...flatFields(this) };
  },
  toString: Error.prototype.toString,
};
/** The methods that printing an object calls. */
const HOOKS = new Set<PropertyKey>(Reflect.ownKeys(STANDARD_HOOKS));

/** Those that must give no object: JavaScript throws when they do. */
const TEXT_HOOKS = new Set<PropertyKey>(['toString', Symbol.toPrimitive]);

/**
 * `method` with the text it returns cleaned, or `standard` from the first time it throws or gives a
 * promise, or an object where only a text will do (another method it calls may be a standard one by now): trying it again at each call would double the work at each level of a chain. It runs only
 * when it is called, never while scrubbing.
 */
const guarded = (method: Method, standard: Method, clean: (text: string) => string, textOnly: boolean): Method => {
  let failed = false;
  return function (this: any, ...args) {
    if (!failed) {
      try {
        const out = method.apply(this, args);
        if (typeof out === 'string') return clean(out); // it may read text kept outside the object
        if (out instanceof Promise) markHandled(out);
        else if (!textOnly || out === null || (typeof out !== 'object' && typeof out !== 'function')) return out;
      } catch {
        // private state the copy does not have
      }
      failed = true;
    }
    return standard.apply(this, args);
  };
};

/** The `Symbol.toStringTag` for a copy of `o` whose class has an accessor for it, which might throw on the copy. */
const tagOf = (o: object): string | undefined => {
  for (let p = Object.getPrototypeOf(o); p; p = Object.getPrototypeOf(p)) {
    const desc = Reflect.getOwnPropertyDescriptor(p, Symbol.toStringTag);
    if (!desc) continue;
    if (!desc.get) return undefined;
    try {
      const tag = isEmitter(o) ? undefined : desc.get.call(o);
      if (typeof tag === 'string') return tag;
    } catch {
      // printed as any object
    }
    return 'Object';
  }
  return undefined;
};

/** Does this collection's own iterator give what `flat` lists (name, value, name, value...)? */
const givesPairs = (o: object, flat: readonly unknown[]): boolean => {
  try {
    const pairs = customPairs(o);
    return !!pairs && pairs.length * 2 === flat.length && pairs.every(([k, v], i) => Object.is(k, flat[2 * i]) && Object.is(v, flat[2 * i + 1]));
  } catch {
    return false; // no end
  }
};

/** An object of no class, whose own functions are its content (`{ log() {} }`), as opposed to an instance's. */
const isBare = (o: object): boolean => {
  const proto = Object.getPrototypeOf(o);
  return proto === null || Object.getPrototypeOf(proto) === null;
};

/** Platform classes read through their own interface, and how to make an empty one. A subclass comes before its parent. */
const PLATFORM: Record<string, unknown[]> = {
  URL: ['http://h/'], Headers: [], URLSearchParams: [], FormData: [], File: [[], ''], Blob: [],
};
export const PAIR_CLASSES: ReadonlySet<string> = new Set(['Headers', 'URLSearchParams', 'FormData']);

/** Is the function in `slot` content, which a copy keeps: listed in an array or a collection, or a field of a plain object? */
const isContent = (holder: object, kind: Kind, slot: Slot): boolean =>
  slot.from === 'entry' || (slot.from === 'own' && (kind === 'array' ? isIndex(slot.key) : kind === 'object' && isBare(holder)));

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
  /** An `'atom'`'s content: does it hold a secret, and a cleaned copy (without its entries and fields). */
  atom?: Atom;
  /** It cannot be read (a Proxy whose trap throws): withheld where it is referenced. */
  opaque?: boolean;
}

interface Atom {
  dirty: boolean;
  copy: () => unknown;
}

/** Is `o` an instance of the platform class `name`, where the runtime has it? */
export const isInstance = (o: object, name: string): boolean => {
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
  const dirtySources = new Map<object, boolean>(); // one function may be referenced from many places
  const hasDirtySource = (f: object): boolean => {
    let dirty = dirtySources.get(f);
    if (dirty === undefined) {
      const source = sourceOf(f);
      dirtySources.set(f, (dirty = cleanKey(source) !== source));
    }
    return dirty;
  };
  if (typeof value === 'function' && hasDirtySource(value)) return TOO_DEEP;
  if (rootKind === undefined) return value;
  if (rootKind === 'dom' || rootKind === 'opaque') throw new TypeError('scrubThrown: the value cannot be inspected');

  // 1. Read, breadth first, so what is left unread is what is farthest away.
  const reads = new Map<object, Read>();
  // By how objects are reached (`via`): what a function or a symbol leads to waits, and is not
  // counted, until everything ordinary fields lead to has been read.
  let queue: object[] = [];
  const later: { holder: object; slot: Slot }[][] = [[], [], [], []];
  const enqueue = (obj: object, kind: Kind, fresh: number, via: number): void => {
    reads.set(obj, { kind, slots: [], dirty: false, parents: new Map(), fresh, via });
    queue.push(obj);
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
  const viaOf = (r: Read, slot: Slot): number =>
    r.via | (r.kind === 'function' ? BY_FUNCTION : 0) | (typeof slot.key === 'symbol' ? INTERNAL : 0);
  /** Queue the object in `slot`, once, or cut it; note who holds it. */
  const follow = (holder: object, slot: Slot): void => {
    const v = slot.value as object;
    const r = reads.get(holder)!;
    if (!reads.has(v)) {
      const kind = kindOf(v);
      if (kind === undefined) return;
      const via = viaOf(r, slot);
      const fresh = r.fresh + (slot.fresh ? 1 : 0);
      if (kind === 'dom' || kind === 'opaque') slot.cut = kind === 'dom' && via ? 'may' : 'must';
      else if (fresh > MAX_FRESH) slot.cut = 'may';
      // Past the budget, only an object that may hold a secret matters, and that is unknown: withhold it.
      else if (reads.size >= maxObjects) slot.cut = via & BY_FUNCTION ? 'may' : 'must';
      if (slot.cut) {
        if (slot.cut === 'must') r.dirty = true;
        return;
      }
      enqueue(v, kind as Kind, fresh, via);
    }
    const { parents } = reads.get(v)!;
    const held = parents.get(holder);
    if (held) held.push(slot);
    else parents.set(holder, [slot]);
  };
  const readNext = (obj: object): void => {
    const r = reads.get(obj)!;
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
      if (typeof v === 'function' && hasDirtySource(v)) {
        slot.cut = 'must';
        r.dirty = true;
        continue;
      }
      const via = viaOf(r, slot);
      if (via > r.via) later[via]!.push({ holder: obj, slot });
      else follow(obj, slot);
    }
  };
  enqueue(value as object, rootKind, 0, 0);
  for (const waiting of later) {
    for (const { holder, slot } of waiting) follow(holder, slot);
    for (const obj of queue) readNext(obj); // `queue` grows meanwhile
    queue = [];
  }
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
  /**
   * An accessor that gave a function, which may close over the original: asked on the copy, for a
   * function only. Not one of a prototype the copy does not have: that was left out for its text.
   */
  const defineAsked = (copy: object, { holder, key, value: original }: Slot): void => {
    if (HOOKS.has(key!) || !Object.prototype.isPrototypeOf.call(holder!, copy)) return; // for hooks see `setHooks`
    const { get: ask, set } = Reflect.getOwnPropertyDescriptor(holder!, key!) ?? {};
    /** Is the original's own function one the copy has anyway, as a method (`get all() { return this.list }`)? */
    const isMethod = (f: unknown): boolean => {
      for (let p = Object.getPrototypeOf(copy); p; p = Object.getPrototypeOf(p)) {
        const isOne = (d: PropertyDescriptor | undefined) => d?.value === f && !d?.enumerable; // an enumerable one was assigned there: a method of an ES5 class, or one bound and kept
        if (Reflect.ownKeys(p).some((k) => isOne(Reflect.getOwnPropertyDescriptor(p, k)))) return true;
      }
      return false;
    };
    // The class's accessor may read its own key, which is this one where it cannot be taken off: not again and again.
    let asking = false;
    const get = function (this: unknown): unknown {
      if (asking) return undefined;
      asking = true;
      // The class's accessor may look for a field it stored itself, or store one.
      if (Object.isExtensible(copy)) Reflect.deleteProperty(copy, key!);
      try {
        const given = ask?.call(this);
        return typeof given === 'function' && !hasDirtySource(given) && (given !== original || isMethod(given)) ? given : undefined;
      } catch {
        return undefined;
      } finally {
        asking = false;
        if (!Object.hasOwn(copy, key!)) Object.defineProperty(copy, key!, asked);
      }
    };
    const asked: PropertyDescriptor = { get, set, enumerable: false, configurable: true };
    Object.defineProperty(copy, key!, asked);
  };
  /** Guard the methods a logger calls that `copy` has from its class; one that is an own field or an accessor is replaced. */
  const setHooks = (obj: object, copy: object): void => {
    const standards = reads.get(obj)!.kind === 'error' ? STANDARD_ERROR_HOOKS : STANDARD_HOOKS;
    for (const key of Reflect.ownKeys(standards)) {
      let holder: object | null = obj;
      while (holder && !Object.hasOwn(holder, key)) holder = Object.getPrototypeOf(holder);
      if (!holder || BASE_PROTOTYPES.has(holder)) continue;
      const desc = Reflect.getOwnPropertyDescriptor(holder, key)!;
      if (!desc.get && typeof desc.value !== 'function') continue; // a field that happens to have that name
      const ofClass = holder !== obj && isClassPrototype(holder) && typeof desc.value === 'function';
      setHidden(copy, key, ofClass ? guarded(desc.value, standards[key]!, clean, TEXT_HOOKS.has(key)) : standards[key]);
      if (!('toString' in copy)) setHidden(copy, 'toString', standards.toString); // no prototype: the others end there
    }
    if (!Object.hasOwn(copy, Symbol.toStringTag)) {
      const tag = tagOf(obj);
      if (tag !== undefined) setHidden(copy, Symbol.toStringTag, clean(tag) === tag ? tag : 'Object');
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
  /** Fill a copy with its own fields and entries: all, or again the `changed` ones, where an error became a copy. */
  const fill = (obj: object, changed?: readonly Slot[]): void => {
    const { kind, slots } = reads.get(obj)!;
    const copy = target.get(obj) as object;
    for (const slot of changed ?? slots) {
      if (slot.from !== 'own' || (typeof slot.value === 'function' && !isContent(obj, kind, slot) && !changes(slot))) continue; // may close over the original
      define(copy, slot, slot.enumerable);
    }
    if ((kind === 'map' || kind === 'set') && !changed) fillEntries(kind, copy, slots.filter((s) => s.from === 'entry').map(scrubbed));
  };

  /** Redefine the changed fields of an error in place, or all of them in its copy. False when it must become a copy. */
  const write = (obj: any, slots: readonly Slot[]): boolean => {
    const t = target.get(obj) as object;
    for (const slot of slots) {
      if (slot.from === 'hidden') continue;
      if (t !== obj) {
        if ((slot.from === 'own' || slot.from === 'accessor') && typeof slot.value === 'function' && !changes(slot)) {
          if (slot.from === 'accessor') defineAsked(t, slot);
          continue; // may close over the original
        }
        define(t, slot, slot.from === 'own' && slot.enumerable);
        continue;
      }
      if (slot.from === 'accessor') continue; // checked by `shows`
      const hook = typeof slot.value === 'function' && HOOKS.has(slot.key!) && (slot.from === 'own' || changes(slot));
      if (!hook && !changes(slot)) continue;
      const out = hook ? STANDARD_ERROR_HOOKS[slot.key!] : scrubbed(slot);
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
  /** Does an error written in place still show what an accessor or a prototype showed? */
  const shows = (error: any): boolean =>
    reads.get(error)!.slots.some((slot) => {
      if ((slot.from !== 'accessor' && slot.from !== 'inherited') || !changes(slot)) return false;
      try {
        const now = error[slot.key!];
        return !Object.is(now, scrubbed(slot)) && !(typeof now === 'string' && clean(now) === now);
      } catch {
        return true;
      }
    });

  // Fill the copies, then the errors that hold them. An error that cannot be redefined in place, or
  // whose accessors still show the text after it, turns into a copy, and what holds it is written
  // again. It does so at most once and a copy can always be written, so this ends.
  for (const obj of others) fill(obj);
  let pending = new Map<object, Slot[]>(errors.map((e) => [e, reads.get(e)!.slots]));
  let unchecked = new Set(errors);
  const refilled = new Set<object>(); // collections, whose entries are written again all at once
  const refillEntries = (): void => {
    for (const obj of refilled) {
      const { kind, slots } = reads.get(obj)!;
      if (kind === 'map' || kind === 'set') fillEntries(kind, target.get(obj), slots.filter((s) => s.from === 'entry').map(scrubbed));
    }
    refilled.clear();
  };
  while (pending.size || unchecked.size) {
    const stuck = new Set([...pending].filter(([obj, slots]) => !write(obj, slots)).map(([obj]) => obj));
    if (!stuck.size) {
      refillEntries(); // an accessor may read them
      for (const obj of unchecked) if (target.get(obj) === obj && shows(obj)) stuck.add(obj);
      unchecked = new Set();
    }
    for (const obj of stuck) target.set(obj, errorShell(obj));
    pending = new Map();
    const refill = new Map<object, Slot[]>();
    for (const obj of stuck) {
      for (const [p, slots] of reads.get(obj)!.parents) {
        if (reads.get(p)!.kind !== 'error') {
          if (typeof target.get(p) !== 'object') continue;
          const again = refill.get(p) ?? [];
          for (const slot of slots) again.push(slot);
          refill.set(p, again);
          continue;
        }
        unchecked.add(p);
        const more = pending.get(p) ?? [];
        for (const slot of slots) more.push(slot);
        pending.set(p, more);
      }
    }
    for (const [p, slots] of refill) {
      fill(p, slots);
      if (slots.some((s) => s.from === 'entry')) refilled.add(p);
    }
    for (const obj of stuck) pending.set(obj, reads.get(obj)!.slots);
  }
  for (const obj of errors) if (target.get(obj) !== obj) setHooks(obj, target.get(obj) as object);

  for (const obj of others) {
    const { kind, slots } = reads.get(obj)!;
    const copy = target.get(obj) as any;
    const entries = slots.filter((s) => s.from === 'entry');
    if (kind === 'atom' && entries.length) fillEntries(kind, copy, entries.map(scrubbed));
    if (kind !== 'object' && kind !== 'atom') continue;
    const isMessage = isInstance(obj, 'Request') || isInstance(obj, 'Response'); // what a copy of one can do depends on the runtime
    const isPlain =
      kind === 'object' &&
      (isMessage ||
        slots.some((s) => s.from === 'inherited' && changes(s)) || // its class's prototype holds the text
        (entries.length > 0 && !givesPairs(copy, entries.map(scrubbed))));
    if (isPlain) {
      Object.setPrototypeOf(copy, Object.prototype);
      for (const key of Object.getOwnPropertySymbols(copy)) delete copy[key]; // a class's internals
    }
    for (const slot of slots) {
      if (slot.from === 'accessor' && typeof slot.value === 'function' && !changes(slot)) {
        defineAsked(copy, slot);
        continue;
      }
      if (HOOKS.has(slot.key!) || !(slot.from === 'accessor' || (isPlain && slot.from === 'inherited'))) continue;
      // An object is listed only when it cannot lead back here, which JSON would refuse.
      const canList = slot.value === null || typeof slot.value !== 'object' || reads.get(slot.value)?.kind === 'atom';
      define(copy, slot, canList && isPlain && (isMessage || slot.from === 'inherited'));
    }
    if (isPlain) fillEntries(kind, copy, entries.map(scrubbed));
    if (kind === 'object' && !isMessage) setHooks(obj, copy);
  }
  return target.get(value as object);
}
