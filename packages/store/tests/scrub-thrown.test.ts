import { inspect } from 'node:util';
import { runInNewContext } from 'node:vm';
import { describe, it, expect, vi } from 'vitest';
import { scrubThrown, TOO_DEEP } from '../src/scrub-thrown.js';

const NEEDLE = 'made-up-needle-42';
const clean = (text: string) => text.split(NEEDLE).join('[secret]');
const scrub = (v: unknown, maxObjects?: number) => scrubThrown(v, { clean, cleanKey: clean, maxObjects });
class NotFoundLike extends Error {
  override name = 'NotFoundLike';
}

const fineBound = (() => 1).bind(null);

describe('scrubThrown (#184)', () => {
  it('rewrites an error in place, keeping its identity, and leaves a value with no secret untouched', () => {
    const e = new Error(`bad key ${NEEDLE}`);
    expect(scrub(e)).toBe(e);
    expect(e.message).toBe('bad key [secret]');
    const quiet = Object.freeze({ a: Object.freeze(new Date(0)) });
    expect(scrub(quiet)).toBe(quiet);
  });

  it('never writes live state: an object other than an error is copied, the original kept', () => {
    const config = { apiKey: NEEDLE, headers: { Authorization: `Bearer ${NEEDLE}` } };
    const e = Object.assign(new Error('x'), { config });
    const out = scrub(e) as typeof e;
    expect(out).toBe(e);
    expect(out.config).not.toBe(config);
    expect(out.config.headers.Authorization).toBe('Bearer [secret]');
    expect(config.apiKey).toBe(NEEDLE); // the provider's own config still works
    expect(config.headers.Authorization).toBe(`Bearer ${NEEDLE}`);
  });

  it('withholds what is past the read budget in the copy, and leaves the live object alone', () => {
    const live: any = { a: { b: { c: { d: NEEDLE } } } };
    const e = Object.assign(new Error('x'), { live });
    const out = scrub(e, 3) as any; // e, live, live.a
    expect(out.live.a.b).toBe(TOO_DEEP);
    expect(live.a.b.c.d).toBe(NEEDLE);
  });

  it('returns a deep error with nothing to scrub as it was, every object of it', () => {
    let e = new Error('level 0');
    const chain = [e];
    for (let n = 1; n < 20; n++) chain.push((e = new Error(`level ${n}`, { cause: e })));
    const live = { socket: { parser: { buffer: { state: { deep: { deeper: { deepest: { end: true } } } } } } } };
    const top = Object.assign(new Error('top', { cause: e }), { request: live });
    expect(scrub(top)).toBe(top);
    expect(top.request).toBe(live);
    let c: unknown = top.cause;
    for (let n = chain.length - 1; n >= 0; n--, c = (c as Error).cause) expect(c).toBe(chain[n]);
  });

  it('copies stuck errors, side by side or chained, filling each a bounded number of times', () => {
    const stuck = (n: number, cause?: Error) => {
      const e = new Error('x');
      Object.defineProperty(e, 'detail', { get: () => `d${n} ${NEEDLE}`, enumerable: true, configurable: false });
      if (cause) Object.defineProperty(e, 'cause', { value: cause, writable: false, enumerable: false, configurable: false });
      return e;
    };
    const N = 300;
    let calls = 0;
    const counted = (text: string) => (calls++, clean(text));
    const agg = new AggregateError(Array.from({ length: N }, (_, n) => stuck(n)), 'many');
    const out = scrubThrown(agg, { clean: counted }) as AggregateError;
    expect(out.errors[N - 1].detail).toBe(`d${N - 1} [secret]`);
    expect(calls).toBeLessThan(20 * N); // one refill per stuck error would be ~N² calls

    // A chain where only the bottom holds the secret: each parent is stuck only once its cause
    // (a read-only field) has become a copy, one link per round.
    calls = 0;
    let chain: Error = stuck(0);
    for (let n = 1; n < N; n++) {
      const parent = new Error(`level ${n}`);
      Object.defineProperty(parent, 'cause', { value: chain, writable: false, enumerable: false, configurable: false });
      chain = parent;
    }
    const top = scrubThrown(chain, { clean: counted }) as any;
    let bottom = top;
    let depth = 1;
    for (; bottom.cause; bottom = bottom.cause) depth++;
    expect(depth).toBe(N);
    expect(bottom.detail).toBe('d0 [secret]');
    expect(calls).toBeLessThan(20 * N);
  });

  it('withholds past the budget even in a clean error (what was never read is never passed on)', () => {
    const items = Array.from({ length: 20 }, (_, n) => ({ n }));
    const e = Object.assign(new Error('clean'), { items });
    const out = scrub(e, 10) as any;
    expect(out.items).not.toBe(items);
    expect(out.items.filter((x: unknown) => x === TOO_DEEP).length).toBeGreaterThan(0);
    expect(scrub(e)).toBe(e); // within the default budget: as it was
  });

  it('withholds an object whose keys cannot be listed, keeping the error', () => {
    const opaque = new Proxy({}, { ownKeys: () => { throw new Error('no keys'); } });
    const e = Object.assign(new NotFoundLike(`m ${NEEDLE}`), { opaque });
    const out = scrub(e) as any;
    expect(out).toBe(e);
    expect(out.name).toBe('NotFoundLike');
    expect(out.opaque).toBe(TOO_DEEP);
  });

  it('withholds a value that cannot be inspected (a revoked Proxy), keeping the rest', () => {
    const { proxy, revoke } = Proxy.revocable({}, {});
    revoke();
    const e = Object.assign(new Error(`m ${NEEDLE}`), { gone: proxy });
    const out = scrub(e) as any;
    expect(out).toBe(e);
    expect(out.message).toBe('m [secret]');
    expect(out.gone).toBe(TOO_DEEP);
  });

  it('reads each field once: a getter that throws on a second read neither leaks nor runs twice', () => {
    let reads = 0;
    const e = new Error('x');
    Object.defineProperty(e, 'token', {
      get() {
        if (++reads > 1) throw new Error(`second read ${NEEDLE}`);
        return `t ${NEEDLE}`;
      },
      enumerable: true,
      configurable: true,
    });
    const out = scrub(e) as any;
    expect(out.token).toBe('t [secret]');
    expect(reads).toBe(1);
  });

  it('copies an error whose field ignores the write (a no-op setter, a Proxy)', () => {
    const e = new Error('x');
    Object.defineProperty(e, 'url', { get: () => `u ${NEEDLE}`, set: () => {}, enumerable: true, configurable: false });
    const out = scrub(e) as any;
    expect(out).not.toBe(e);
    expect(out).toBeInstanceOf(Error);
    expect(out.url).toBe('u [secret]');

    const proxied = new Proxy(new Error(`p ${NEEDLE}`), { set: () => true, defineProperty: () => true });
    const p = scrub(proxied) as Error;
    expect(p.message).toBe('p [secret]');
  });

  it('keeps one result per object: an error reached twice, and a cycle through a copied object', () => {
    const inner = Object.freeze(new Error(`inner ${NEEDLE}`));
    const agg = new AggregateError([inner, inner], 'many', { cause: inner });
    const out = scrub(agg) as AggregateError;
    expect(out.errors[0]).toBe(out.errors[1]);
    expect(out.cause).toBe(out.errors[0]);
    expect((out.cause as Error).message).toBe('inner [secret]');

    const loop: any = { k: NEEDLE };
    loop.self = loop;
    const e = Object.assign(new Error('x'), { loop });
    const got = (scrub(e) as any).loop;
    expect(got.k).toBe('[secret]');
    expect(got.self).toBe(got); // never back to the original, which still holds the secret
  });

  it('keeps a frozen array\'s length and holes, and a frozen class instance\'s class', () => {
    // eslint-disable-next-line no-sparse-arrays
    const arr = Object.freeze([NEEDLE, , 3, , ,]);
    const out = scrub(arr) as unknown[];
    expect(out.length).toBe(5);
    expect(out[0]).toBe('[secret]');
    expect(1 in out).toBe(false);
    class HttpCall {
      constructor(readonly url: string) {}
    }
    const call = scrub(Object.freeze(new HttpCall(`https://h/?k=${NEEDLE}`))) as HttpCall;
    expect(call).toBeInstanceOf(HttpCall);
    expect(call.url).toBe('https://h/?k=[secret]');
  });

  it('keeps a name `keep` says to keep, and non-enumerable fields stay hidden in a copy', () => {
    const e = Object.freeze(Object.defineProperty(new Error(`m ${NEEDLE}`), 'hidden', { value: NEEDLE, enumerable: false }));
    const out = scrubThrown(e, { clean: () => 'withheld', keep: (n) => n === 'Error' }) as any;
    expect(out.name).toBe('Error');
    expect(out.message).toBe('withheld');
    expect(out.hidden).toBe('withheld');
    expect(Object.keys(out)).not.toContain('hidden');
  });
});

describe('scrubThrown: values no own field shows (#195)', () => {
  /** Everything a logger or a caller could read off the result, at any depth it prints. */
  const shown = (v: unknown) => inspect(v, { depth: 20, showHidden: true, getters: true });
  const carry = (data: unknown) => Object.assign(new Error('x'), { data });
  const through = (data: unknown) => (scrub(carry(data)) as any).data;

  it('Map and Set entries: keys, values and nested ones, in a copy', () => {
    const map = new Map<unknown, unknown>([['authorization', NEEDLE], [NEEDLE, 1], ['deep', new Map([['k', [NEEDLE]]])]]);
    const cause = scrub(new Error('x', { cause: map })) as Error;
    const out = cause.cause as Map<unknown, unknown>;
    expect(out).toBeInstanceOf(Map);
    expect([...out.keys()]).toEqual(['authorization', '[secret]', 'deep']);
    expect(shown(out)).not.toContain(NEEDLE);
    expect(map.get('authorization')).toBe(NEEDLE); // the live one is not written
    expect([...(through(new Set([NEEDLE, 'b'])) as Set<string>)]).toEqual(['[secret]', 'b']);
  });

  it('a Map that holds itself, an error in a Map, and a Map with nothing to scrub', () => {
    const loop = new Map<string, unknown>([['k', NEEDLE]]);
    loop.set('self', loop);
    const out = through(loop);
    expect(out.get('self')).toBe(out);
    const frozen = Object.freeze(new Error(`inner ${NEEDLE}`));
    expect((through(new Map([['e', frozen]])).get('e') as Error).message).toBe('inner [secret]');
    const quiet = new Map([['a', new Set([1])]]);
    expect(through(quiet)).toBe(quiet);
  });

  it('Headers, URLSearchParams and FormData, as the same class', () => {
    const headers = through(new Headers({ Authorization: `Bearer ${NEEDLE}`, Accept: 'json' }));
    expect(headers).toBeInstanceOf(Headers);
    expect([...headers]).toEqual([['accept', 'json'], ['authorization', 'Bearer [secret]']]);
    const form = new FormData();
    form.append('token', NEEDLE);
    form.append('file', new Blob(['b']));
    const formOut = through(form);
    expect(formOut.get('token')).toBe('[secret]');
    expect(formOut.get('file')).toBeInstanceOf(Blob);
    expect(through(new URLSearchParams({ a: NEEDLE, b: '1' })).toString()).toBe('a=%5Bsecret%5D&b=1');
    const quiet = new Headers({ Accept: 'json' });
    expect(through(quiet)).toBe(quiet);
  });

  it('a header whose name holds the value, and a fetch library\'s own Headers, become plain objects', () => {
    expect(through(new Headers({ [NEEDLE]: 'v' }))).toEqual({ '[secret]': 'v' });
    class OwnHeaders {
      #list = new Map([['authorization', NEEDLE]]);
      get(k: string) { return this.#list.get(k); }
      append(k: string, v: string) { this.#list.set(k, v); }
      entries() { return this.#list.entries(); }
      [Symbol.iterator]() { return this.entries(); }
    }
    expect(through(new OwnHeaders())).toEqual({ authorization: '[secret]' });
  });

  it('never calls a client that answers every property', () => {
    let calls = 0;
    const client: any = new Proxy({}, { get: () => () => (calls++, client), has: () => true });
    scrub(Object.assign(new Error(`m ${NEEDLE}`), { client }));
    expect(calls).toBe(0);
  });

  it('a URL, in any part of it, stays a URL where it still is one', () => {
    const url = through(new URL(`https://h.example/p?key=${NEEDLE}&b=1`)) as URL;
    expect(url).toBeInstanceOf(URL);
    expect(url.searchParams.get('key')).toBe('[secret]');
    expect(JSON.stringify({ url })).not.toContain(NEEDLE);
    const signedIn = Object.assign(new URL('https://h.example/'), { username: 'u', password: NEEDLE });
    expect(shown(through(signedIn))).not.toContain(NEEDLE);
    expect(String(through(new URL(`https://${NEEDLE}.example/`)))).not.toContain(NEEDLE);
    const quiet = new URL('https://h.example/');
    expect(through(quiet)).toBe(quiet);
  });

  it('a URL that escapes the value by its own rules', () => {
    const odd = 'p&ss w@rd/!+=';
    const cleanOdd = (t: string) => t.split(odd).join('[secret]');
    const url = new URL('https://h.example/');
    url.password = odd;
    url.username = 'u';
    const out = (scrubThrown(carry(url), { clean: cleanOdd }) as any).data;
    expect(decodeURIComponent(String(out))).not.toContain(odd);
  });

  it('a field set on a URL is cleaned in a copy, the URL itself never written', () => {
    const url = Object.assign(new URL('https://h.example/'), { token: NEEDLE });
    const out = through(url);
    expect(out).not.toBe(url);
    expect(String(out)).toBe('https://h.example/');
    expect(out.token).toBe('[secret]');
    expect(url.token).toBe(NEEDLE);
  });

  it('a Request and a Response, as plain objects of what they show', () => {
    const request = through(new Request(`https://h.example/?k=${NEEDLE}`, { headers: { authorization: NEEDLE } }));
    expect(request.url).toBe('https://h.example/?k=[secret]');
    expect(request.method).toBe('GET');
    expect(request.headers.get('authorization')).toBe('[secret]');
    expect(shown(request)).not.toContain(NEEDLE);
    const response = through(new Response('body', { status: 401, headers: { 'x-echo': NEEDLE } }));
    expect(response.status).toBe(401);
    expect(response.headers.get('x-echo')).toBe('[secret]');
    expect(JSON.parse(JSON.stringify(response)).status).toBe(401);
    const quiet = new Response('body', { status: 401 });
    expect(through(quiet)).toBe(quiet);
    expect(quiet.bodyUsed).toBe(false);
  });

  it('a getter over a private field: a plain object, or for an error a copy of its class', () => {
    class Call {
      #url: string;
      method = 'GET';
      constructor(url: string) { this.#url = url; }
      get url() { return this.#url; }
      toJSON() { return { url: this.#url }; }
    }
    const call = through(new Call(`https://h/?k=${NEEDLE}`));
    expect([call.url, { ...call }]).toEqual(['https://h/?k=[secret]', { method: 'GET' }]); // shown when asked for, as before
    expect(JSON.stringify(call)).toBe('{"method":"GET"}'); // the class\'s toJSON would throw on a copy

    class HttpError extends Error {
      #url: string;
      constructor(url: string) { super('http'); this.#url = url; }
      get url() { return this.#url; }
    }
    const e = new HttpError(`https://h/?k=${NEEDLE}`);
    const out = scrub(e) as HttpError;
    expect(out).toBeInstanceOf(HttpError);
    expect(out.url).toBe('https://h/?k=[secret]');
    expect(out.message).toBe('http');
  });

  it('data inherited through Object.create, with no way back to it', () => {
    const base = { authorization: NEEDLE };
    const headers = through(Object.assign(Object.create(base), { accept: 'json' }));
    expect(headers).toEqual({ authorization: '[secret]', accept: 'json' });
    expect(Object.getPrototypeOf(headers)).toBe(Object.prototype);
    const made = scrub(Object.create(new TypeError(`m ${NEEDLE}`))) as Error;
    expect(made).toBeInstanceOf(TypeError);
    expect(made.message).toBe('m [secret]');
    for (let p: any = made; p; p = Object.getPrototypeOf(p)) expect(shown(p)).not.toContain(NEEDLE);
  });

  it('a boxed string, and a function\'s own fields', () => {
    const boxed = through(new String(`t ${NEEDLE}`));
    expect(boxed).toBeInstanceOf(String);
    expect(String(boxed)).toBe('t [secret]');
    expect(through(Object.assign(() => {}, { url: NEEDLE }))).toBe(TOO_DEEP);
    const quiet = Object.assign(() => {}, { retries: 3 });
    expect(through(quiet)).toBe(quiet);
  });

  it('withholds an object whose traps throw, keeping the error and its type', () => {
    const fail = () => { throw new Error('trap'); };
    for (const trap of ['getOwnPropertyDescriptor', 'getPrototypeOf', 'ownKeys'] as const) {
      const out = scrub(Object.assign(new NotFoundLike(`m ${NEEDLE}`), { odd: new Proxy({ a: 1 }, { [trap]: fail }) })) as any;
      expect(out, trap).toBeInstanceOf(NotFoundLike);
      expect(out.message).toBe('m [secret]');
      expect(out.odd).toBe(TOO_DEEP);
    }
    const sealed = new Proxy(new NotFoundLike(`m ${NEEDLE}`), { isExtensible: fail });
    expect((scrub(sealed) as Error).message).toBe('m [secret]');
  });

  it('withholds a DOM node without reading it', () => {
    let read = 0;
    class Node {
      get innerText() { read++; return NEEDLE; }
    }
    vi.stubGlobal('Node', Node);
    try {
      expect(through(new Node())).toBe(TOO_DEEP);
      expect(read).toBe(0);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('writes a parent\'s fields again only where a child became a copy', () => {
    const stuck = (n: number, cause?: Error) => {
      const e = new Error('x');
      Object.defineProperty(e, 'detail', { get: () => `d${n} ${NEEDLE}`, enumerable: true });
      if (cause) Object.defineProperty(e, 'cause', { value: cause, writable: false });
      return e;
    };
    // K children, each stuck in a different round (a chain below it), under one parent of F fields.
    const K = 20;
    const F = 200;
    let writes = 0;
    const defineProperty = (t: object, key: PropertyKey, d: PropertyDescriptor) => {
      if (/^f\d/.test(String(key)) && d.value === '[secret]') writes++;
      return Reflect.defineProperty(t, key, d);
    };
    const parent: any = new Proxy(new Error('parent'), { defineProperty });
    for (let n = 0; n < F; n++) parent[`f${n}`] = NEEDLE;
    for (let k = 0; k < K; k++) {
      let chain = stuck(k);
      for (let n = 0; n < k; n++) chain = Object.defineProperty(new Error('link'), 'cause', { value: chain, writable: false });
      parent[`child${k}`] = chain;
    }
    const out = scrub(parent) as any;
    expect(writes).toBe(F);
    let c = out[`child${K - 1}`];
    while (c.cause) c = c.cause;
    expect(c.detail).toBe(`d${K - 1} [secret]`);
  });

  it('a DOMException keeps its name and can be printed, alone or as a cause', () => {
    const out = scrub(new DOMException(`m ${NEEDLE}`, 'AbortError')) as DOMException;
    expect(out).toBeInstanceOf(DOMException);
    expect([out.name, out.message, out.code]).toEqual(['AbortError', 'm [secret]', 20]);
    expect(String(out)).toBe('AbortError: m [secret]');
    expect(shown(out)).not.toContain(NEEDLE);
    const outer = scrub(new Error('outer', { cause: new DOMException(NEEDLE, 'AbortError') })) as Error;
    expect(shown(outer)).toContain('AbortError');
    expect(shown(outer)).not.toContain(NEEDLE);
  });

  it('an error class made the old way (no `constructor` on its prototype) keeps its class and identity', () => {
    function Legacy(this: any, m: string) { this.message = m; }
    Legacy.prototype = Object.create(Error.prototype);
    Legacy.prototype.isRetryable = () => true;
    const e = new (Legacy as any)(`m ${NEEDLE}`);
    const out = scrub(e) as any;
    expect(out).toBe(e);
    expect([out.message, out.isRetryable()]).toEqual(['m [secret]', true]);
  });

  it('never calls a setter: it could write a live object', () => {
    const live = { url: `https://h/?k=${NEEDLE}` };
    class Failed extends Error {
      #request = live;
      get url() { return this.#request.url; }
      set url(u) { this.#request.url = u; }
    }
    expect((scrub(new Failed('x')) as Failed).url).toBe('https://h/?k=[secret]');
    expect(live.url).toContain(NEEDLE);
  });

  it('leaves alone a clean object whose getter makes a new one at each read', () => {
    class PathLike {
      #path: string;
      constructor(path: string) { this.#path = path; }
      get name() { return this.#path.split('/').pop()!; }
      get parent() { return new PathLike(this.#path.replace(/\/[^/]*$/, '')); }
    }
    const quiet = new PathLike('/a/b');
    expect(through(quiet)).toBe(quiet);
    const out = through(new PathLike(`/a/${NEEDLE}`));
    expect(out.name).toBe('[secret]');
    expect(shown(out)).not.toContain(NEEDLE);
  });

  it('files, blobs, and what is set on or added by a subclass of a platform class', async () => {
    const file = through(new File(['bytes'], `${NEEDLE}.txt`, { type: 'text/plain' })) as File;
    expect([file.name, file.type, await file.text()]).toEqual(['[secret].txt', 'text/plain', 'bytes']);
    expect(through(Object.assign(new Blob(['x']), { token: NEEDLE })).token).toBe('[secret]');
    const quiet = new File(['x'], 'a.txt');
    expect(through(quiet)).toBe(quiet);
    const auth = Symbol('auth');
    for (const made of [new Headers(), new URL('https://h/')]) expect((through(Object.assign(made, { [auth]: NEEDLE })) as any)[auth]).toBe('[secret]');
    class SignedUrl extends URL {
      #signature = NEEDLE;
      get signature() { return this.#signature; }
    }
    expect((through(new SignedUrl('https://h/')) as SignedUrl).signature).toBe('[secret]');
    const form = new FormData();
    form.append('f', new File(['x'], NEEDLE));
    expect(through(form).get('f').name).toBe('[secret]');
  });

  it('a collection class of a library: nested values, and one whose iterator never ends', () => {
    class Pairs {
      #list: Iterable<[string, unknown]>;
      constructor(list: Iterable<[string, unknown]>) { this.#list = list; }
      get() { return undefined; }
      append() {}
      [Symbol.iterator]() { return this.#list[Symbol.iterator](); }
    }
    expect(through(new Pairs([['authorization', [NEEDLE]], ['b', 1]]))).toEqual({ authorization: ['[secret]'], b: 1 });
    const quiet = new Pairs([['a', ['b']]]);
    expect(through(quiet)).toBe(quiet);
    const endless = { *[Symbol.iterator](): Generator<[string, string]> { for (;;) yield ['a', 'b']; } };
    expect(through(new Pairs(endless))).toBe(TOO_DEEP);
  });

  it('keys: of an object, a symbol, an error; never an array\'s indexes', () => {
    const out = through({ [NEEDLE]: 1, [`${NEEDLE} `]: 2, [Symbol(NEEDLE)]: 3 });
    expect(out).toMatchObject({ '[secret]': 1, '[secret] ': 2 });
    expect(shown(out)).not.toContain(NEEDLE);
    const e = scrub(Object.assign(new NotFoundLike('m'), { [NEEDLE]: 1 })) as any;
    expect(e).toBeInstanceOf(NotFoundLike);
    expect([e['[secret]'], NEEDLE in e]).toEqual([1, false]);
    const digits = scrubThrown({ list: [0, 1, 'x7'] }, { clean: (t) => t.replaceAll('1', '#').replaceAll('7', '#'), cleanKey: (t) => t.replaceAll('1', '#') });
    expect(digits).toEqual({ list: [0, 1, 'x#'] });
  });

  it('a copied error has no functions that close over the original (a ZodError\'s own)', () => {
    const e = Object.freeze(Object.assign(new NotFoundLike(`m ${NEEDLE}`), { format: () => NEEDLE, toString: () => NEEDLE }));
    const out = scrub(e) as any;
    expect(out.format).toBeUndefined();
    expect(String(out)).toBe('NotFoundLike: m [secret]');
  });

  it('a copy can be printed though its class reads private state to do it', () => {
    class Row {
      #id = 1;
      token = NEEDLE;
      toJSON() { return { id: this.#id }; }
      toString() { return `row ${this.#id}`; }
      [inspect.custom]() { return `row ${this.#id}`; }
    }
    const out = through(new Row());
    expect(out).toBeInstanceOf(Row);
    expect(JSON.stringify(out)).toBe('{"token":"[secret]"}');
    expect([String(out), shown(out).includes('[secret]')]).toEqual(['[object Object]', true]);
  });

  it('an error of another realm', () => {
    const e = runInNewContext('class Mine extends TypeError {}; new Mine("m " + key)', { key: NEEDLE });
    expect(e instanceof Error).toBe(false);
    expect(scrub(e)).toBe(e);
    expect(String(e)).toBe('TypeError: m [secret]');
    const frozen = scrub(runInNewContext('Object.freeze(new TypeError("m " + key))', { key: NEEDLE }));
    expect(String(frozen)).toBe('TypeError: m [secret]');
  });

  it('a Map or Set of another realm, and a static inherited by a class', () => {
    const other = runInNewContext('({ map: new Map([["authorization", key]]), set: new Set([key]) })', { key: NEEDLE });
    expect(through(other).map.get('authorization')).toBe('[secret]');
    expect([...through(other).set]).toEqual(['[secret]']);
    class Base { static token = NEEDLE; }
    class Sub extends Base {}
    expect(through(Sub)).toBe(TOO_DEEP);
  });

  it('refuses a budget that is not one', () => {
    for (const maxObjects of [0, -1, NaN, 1.5]) expect(() => scrub(new Error('x'), maxObjects)).toThrow(RangeError);
    expect((scrub(new Error(NEEDLE), Infinity) as Error).message).toBe('[secret]');
  });
});

describe('scrubThrown: what a rebuilt value can still do (#195)', () => {
  const carry = (data: unknown) => Object.assign(new Error('x'), { data });
  const data = (error: unknown) => (scrubThrown(error, { clean }) as any).data;

  it('a field whose name is cleaned appears once, also when its value turns into a copy', () => {
    const inner = Object.freeze(Object.assign(new Error('inner'), { note: NEEDLE }));
    const out = scrubThrown(Object.assign(new Error('x'), { [`k-${NEEDLE}`]: inner, 'k-[secret]': 1 }), { clean, cleanKey: clean }) as any;
    expect(Object.keys(out)).toEqual(['k-[secret] (2)', 'k-[secret]']);
    expect(out['k-[secret] (2)'].note).toBe('[secret]');
  });

  it('what an own getter makes anew is read, or withheld past the budget', () => {
    const chain = (depth: number): object => ({ get next() { return depth ? chain(depth - 1) : { token: NEEDLE }; } });
    expect(JSON.stringify(data(carry(chain(8))))).not.toContain(NEEDLE);
    const rows = Array.from({ length: 30 }, () => ({ get cfg() { return { token: NEEDLE }; } }));
    const out = scrubThrown(Object.assign(new Error(NEEDLE), { rows }), { clean, maxObjects: 40 }) as any;
    expect(JSON.stringify(out.rows)).not.toContain(NEEDLE);
  });

  it('an array of another realm is read like any other', async () => {
    const { runInNewContext } = await import('node:vm');
    expect(data(carry(runInNewContext('[key, 1]', { key: NEEDLE })))).toEqual(['[secret]', 1]);
  });

  it('a stream keeps its class and can still be written as JSON', async () => {
    const { createReadStream } = await import('node:fs');
    const stream = createReadStream(`/nope/${NEEDLE}`);
    stream.on('error', () => {});
    const out = scrubThrown(Object.assign(new Error('x'), { stream }), { clean }) as any;
    expect(out.stream).toBeInstanceOf(stream.constructor);
    expect(out.stream.path).toBe('/nope/[secret]');
    expect(JSON.stringify(out)).not.toContain(NEEDLE);
  });

  it('the accessors of an emitter and of a function are not run, and a promise one returns is handled', async () => {
    const { EventEmitter } = await import('node:events');
    let runs = 0;
    class Client extends EventEmitter { get activeQuery() { runs++; return null; } }
    const chalk = Object.defineProperty(() => {}, 'red', { get: () => (runs++, 'x'), enumerable: true });
    const error = Object.assign(new Error('x'), { client: new Client(), chalk });
    expect(scrubThrown(error, { clean })).toBe(error);
    expect(error.chalk).toBe(chalk);
    expect(runs).toBe(0);
    const failed = vi.fn();
    process.on('unhandledRejection', failed);
    try {
      class Lazy { get profile() { runs++; return Promise.reject(new Error('later')); } }
      scrubThrown(Object.assign(new Error('x'), { user: new Lazy() }), { clean });
      await new Promise((r) => setTimeout(r, 5));
      expect(failed).not.toHaveBeenCalled();
      expect(runs).toBe(1);
    } finally {
      process.off('unhandledRejection', failed);
    }
  });

  it('an old-style error class keeps its class and methods, unless its prototype holds the text', () => {
    function MyError(this: any, message: string) { this.message = message; }
    MyError.prototype = new Error();
    (MyError.prototype as any).retry = () => 'again';
    const out = scrubThrown(new (MyError as any)(`no ${NEEDLE}`), { clean }) as any;
    expect(out).toBeInstanceOf(MyError);
    expect([out.message, out.retry()]).toEqual(['no [secret]', 'again']);
    const base = Object.create(Error.prototype, { note: { value: NEEDLE } });
    const made = scrubThrown(Object.assign(Object.create(base, { note: { value: 'x', enumerable: true } }), { message: 'm' }), { clean }) as any;
    expect(Object.getPrototypeOf(made).note).toBeUndefined();
  });

  it('a value can be printed when every text is withheld, and its methods called', () => {
    const all = () => '[withheld]';
    const error = Object.assign(new Error('x'), { toString: () => 'mine', retry: () => 'again' });
    const out = scrubThrown(error, { clean: all }) as any;
    expect(typeof String(out)).toBe('string');
    expect(out.retry()).toBe('again');
    const tagged = Object.assign(() => NEEDLE, { hint: NEEDLE });
    for (const key of ['toString', Symbol.toPrimitive] as const) {
      expect(String(scrubThrown(Object.assign(new Error('x'), { [key]: tagged }), { clean }))).not.toContain(NEEDLE);
      expect(String(data(carry({ [key]: tagged, a: NEEDLE })))).not.toContain(NEEDLE);
    }
    const names = scrubThrown(carry(new Map([['a', 1], ['b', 2]])), { clean: all }) as any;
    expect([...names.data.values()]).toEqual([1, 2]);
  });

  it('a Proxy around a Map is read, and passed on when it is clean', () => {
    const reactive = (map: Map<string, string>) =>
      new Proxy(map, { get: (t, k) => { const v = Reflect.get(t, k, t); return typeof v === 'function' ? v.bind(t) : v; } });
    const quiet = reactive(new Map([['a', 'b']]));
    expect(data(carry(quiet))).toBe(quiet);
    expect([...data(carry(reactive(new Map([['a', NEEDLE]]))))]).toEqual([['a', '[secret]']]);
  });

  it('an accessor over a field of the error itself does not cost it its identity', () => {
    class HttpFailure extends Error {
      constructor(readonly config: { url: string }) { super('failed'); }
      get url() { return this.config.url; }
    }
    const error = new HttpFailure({ url: `https://h/?k=${NEEDLE}` });
    const out = scrubThrown(error, { clean }) as HttpFailure;
    expect(out).toBe(error);
    expect(out.url).toBe('https://h/?k=[secret]');
  });

  it('a copy keeps a toJSON that can be called, and a class that only shows its own fields', () => {
    class Bag {
      [key: string]: unknown;
      get(name: string) { return this[name]; }
      get size() { return Object.keys(this).length; }
      toJSON() { return { ...this }; }
    }
    const out = data(carry(Object.assign(new Bag(), { auth: NEEDLE })));
    expect(out).toBeInstanceOf(Bag);
    expect([out.get('auth'), out.size, out.toJSON()]).toEqual(['[secret]', 1, { auth: '[secret]' }]);
  });

  it('live state whose class happens to be named Error is copied, not written', () => {
    const state = new ({ Error: class Error { detail = NEEDLE; } }.Error)();
    expect(data(carry(state)).detail).toBe('[secret]');
    expect(state.detail).toBe(NEEDLE);
  });

  it('a repeated name keeps all its values, and a tag over private state still prints', async () => {
    const { inspect } = await import('node:util');
    class Pairs {
      #list: [string, string][] = [['set-cookie', 'a=1'], ['set-cookie', `b=${NEEDLE}`]];
      append() {}
      get() {}
      [Symbol.iterator]() { return this.#list[Symbol.iterator](); }
      get [Symbol.toStringTag]() { return `Pairs${this.#list.length}`; }
    }
    const out = data(carry(new Pairs()));
    expect(out['set-cookie']).toEqual(['a=1', 'b=[secret]']);
    expect(inspect(out)).toContain('[secret]');
  });

  it('a class\'s toJSON and inspect.custom are kept where they work on the copy: they break cycles and leave things out', async () => {
    const { inspect } = await import('node:util');
    class Item {
      kids: Item[] = [];
      parent?: Item;
      constructor(public url: string) {}
      add(kid: Item) { kid.parent = this; this.kids.push(kid); return this; }
      toJSON() { return { url: this.url, kids: this.kids }; }
    }
    class Login {
      user = 'u';
      key = NEEDLE;
      refreshToken = 'another-credential';
      toJSON() { return { user: this.user }; }
      [Symbol.for('nodejs.util.inspect.custom')]() { return `Login<${this.user}>`; }
    }
    const out = scrub(Object.assign(new Error('x'), { item: new Item(`https://h/${NEEDLE}`).add(new Item('b')), login: new Login() })) as any;
    expect(JSON.parse(JSON.stringify(out))).toEqual({ item: { url: 'https://h/[secret]', kids: [{ url: 'b', kids: [] }] }, login: { user: 'u' } });
    expect(inspect(out.login)).toBe('Login<u>');
    class ApiError extends Error {
      code = 'E1';
      toJSON() { return { message: this.message, code: this.code }; }
    }
    expect(JSON.stringify(scrub(Object.freeze(new ApiError(`bad ${NEEDLE}`))))).toBe('{"message":"bad [secret]","code":"E1"}');
  });

  it('a hook that fails on the copy or shows the text gives way to a standard one, which ends on a cycle', () => {
    class Job {
      #id = 7;
      self = this;
      size = 1n;
      constructor(public url: string) {}
      toJSON() { return { id: this.#id }; }
      get [Symbol.toPrimitive]() { const id = this.#id; return () => String(id); }
    }
    class Failure extends Error {
      #why = 'w';
      code = 'E1';
      toJSON() { return { why: this.#why }; }
    }
    const original = { key: NEEDLE };
    const closing = Object.assign(new (class Shut { a = NEEDLE; toJSON?: () => unknown; })(), { toJSON: () => ({ original }) });
    const out = scrub(Object.assign(new Error('x'), { job: new Job(NEEDLE), failure: Object.freeze(new Failure(NEEDLE)), closing })) as any;
    expect(JSON.parse(JSON.stringify(out))).toEqual({
      job: { size: '1', url: '[secret]' },
      failure: { name: 'Error', message: '[secret]', code: 'E1' },
      closing: { a: '[secret]' },
    });
    expect(() => `${out.job}`).not.toThrow();
  });

  it('an accessor that shows nothing on a copy: its value is kept, not the class', () => {
    const secret = new WeakMap<object, number>();
    class Reply {
      tag = NEEDLE;
      constructor() { secret.set(this, 404); }
      get status() { return secret.get(this); }
    }
    expect(data(carry(new Reply())).status).toBe(404);
  });

  it('what is reached through a symbol or a function first, and by an ordinary field too, counts as ordinary', () => {
    class Req {
      #url = `https://h/?k=${NEEDLE}`;
      get url() { return this.#url; }
    }
    const req = new Req();
    const out = scrub(Object.assign(new Error('x'), { [Symbol('state')]: req, fn: Object.assign(() => 1, { req }), ctx: { request: req } })) as any;
    expect(out.ctx.request.url).toBe('https://h/?k=[secret]');
  });

  it('what only a function leads to does not use up the budget, nor change a clean error past it', () => {
    const registry = Array.from({ length: 50 }, (_, i) => ({ i }));
    const make = (message: string) => Object.assign(new Error(message), { model: Object.assign(function model() {}, { deep: { registry } }), config: { a: { b: { c: 'useful' } } } });
    const clear = make('x');
    const { model } = clear;
    const same = scrubThrown(clear, { clean, maxObjects: 20 }) as any;
    expect([same.model === model, same.config.a.b.c]).toEqual([true, 'useful']);
    // In a value that holds a secret, what was not read may hold it too.
    expect((scrubThrown(make(NEEDLE), { clean, maxObjects: 20 }) as any).model).toBe(TOO_DEEP);
  });

  it('takes time in proportion to the size: one refill per round, names numbered once', () => {
    const N = 400;
    const define = vi.spyOn(Object, 'defineProperty');
    try {
      scrub({ errors: Array.from({ length: N }, (_, n) => Object.freeze(new Error(`${n} ${NEEDLE}`))) });
      expect(define.mock.calls.length).toBeLessThan(20 * N); // one refill per error would be over N²
    } finally {
      define.mockRestore();
    }
    const has = vi.spyOn(Map.prototype, 'has');
    try {
      const out = scrubThrown({ m: new Map(Array.from({ length: N }, (_, n) => [`k${n}`, n])) }, { clean: () => 'withheld' }) as any;
      expect(has.mock.calls.length).toBeLessThan(40 * N);
      expect([...out.m.keys()].slice(0, 3)).toEqual(['withheld', 'withheld (2)', 'withheld (3)']);
      expect(out.m.size).toBe(N);
    } finally {
      has.mockRestore();
    }
  });

  it('runs none of a class\'s methods while scrubbing, so none can go on for ever, start work or fail later', async () => {
    let calls = 0;
    class Session {
      #id = 's1';
      requests: Req[] = [];
      url = `https://h/?k=${NEEDLE}`;
      toJSON() {
        calls++;
        return { id: this.#id, open: this.requests.length };
      }
    }
    class Req {
      constructor(public path: string, public session: Session) {
        session.requests.push(this);
      }
      toJSON() {
        calls++;
        return { path: this.path, session: this.session.toJSON() };
      }
    }
    const session = new Session();
    const reqs = Array.from({ length: 30 }, (_, i) => new Req(`/${i}`, session));
    const out = scrub(Object.assign(new Error('failed'), { request: reqs[0] })) as any;
    expect(calls).toBe(0);
    expect(JSON.parse(JSON.stringify(out)).request).toEqual({ path: '/0', session: { url: 'https://h/?k=[secret]' } });

    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    class Client {
      #conn = 1;
      key = NEEDLE;
      async load() {
        return this.#conn;
      }
      get ready() {
        return this.load();
      }
      async toJSON() {
        return this.#conn;
      }
    }
    const client = (scrub({ client: new Client() }) as any).client;
    expect(JSON.stringify(client)).toBe('{"key":"[secret]"}');
    await new Promise((done) => setTimeout(done, 20));
    process.off('unhandledRejection', unhandled);
    expect(unhandled).not.toHaveBeenCalled();
  });

  it('an accessor runs once, on the original, never on the copy', () => {
    let opened = 0;
    const pools = new WeakMap<object, object>();
    class Client {
      key = NEEDLE;
      get pool() {
        if (!pools.has(this)) pools.set(this, { id: ++opened });
        return pools.get(this);
      }
    }
    const live = new Client();
    const { pool } = live;
    const copy = (scrub({ live }) as any).live;
    expect(copy).toBeInstanceOf(Client);
    expect(copy.pool).toBe(pool);
    expect(opened).toBe(1);
  });

  it('a method that is a field of the object itself is replaced: it would show the live original', () => {
    class Client {
      url = 'https://h/';
      key = NEEDLE;
      toJSON = () => ({ url: this.url });
      [inspect.custom] = () => new Map([['key', this.key]]);
    }
    const live = new Client();
    const copy = (scrub({ live }) as any).live;
    live.url += NEEDLE;
    expect(JSON.stringify(copy)).toBe('{"url":"https://h/","key":"[secret]"}');
    expect(inspect(copy, { depth: null })).not.toContain(NEEDLE);
  });

  it('a text a method takes from outside the object is cleaned when it is shown', () => {
    const tokens = { current: NEEDLE };
    class Client {
      key = NEEDLE;
      toString() {
        return `client ${tokens.current}`;
      }
    }
    expect(String((scrub({ c: new Client() }) as any).c)).toBe('client [secret]');
  });

  it('direct fields of a function, and those under a symbol, wait until ordinary fields were read', () => {
    const many = Object.fromEntries(Array.from({ length: 50 }, (_, i) => [`f${i}`, { i }]));
    const bySymbol = Object.fromEntries(Array.from({ length: 50 }, (_, i) => [Symbol(`s${i}`), { i }]));
    const config = { a: { b: { c: 'useful' } } };
    for (const first of [{ model: Object.assign(() => {}, many) }, { state: bySymbol }]) {
      const e = Object.assign(new Error('clean'), first, { config });
      expect((scrub(e, 20) as any).config).toBe(config);
      expect(config).toEqual({ a: { b: { c: 'useful' } } });
    }
  });

  it('does not start a lazy promise', () => {
    let started = 0;
    class Lazy extends Promise<unknown> {
      override then(...args: any[]): any { started++; return super.then(...args); }
    }
    const query = new Lazy(() => {});
    class Failed extends Error {
      #query = query;
      get query() { return this.#query; }
    }
    scrub(new Failed(NEEDLE));
    expect(started).toBe(0);
  });

  it('functions that are fields of a class instance, a collection or an error do not lead back to the original', () => {
    class Client {
      url = `https://h/?k=${NEEDLE}`;
      toObject = () => ({ url: this.url });
      toJSON() { return this.toObject(); }
      [inspect.custom]() { return this.toObject(); }
    }
    const own = <T extends object>(live: T, text: () => unknown): T => Object.assign(live, { toJSON: text, toString: text, valueOf: text, [inspect.custom]: text });
    const list = [NEEDLE];
    const map = new Map([['k', NEEDLE]]);
    const headers = new Headers({ k: NEEDLE });
    const url = new URL(`https://h/?k=${NEEDLE}`);
    const cfg = { key: NEEDLE };
    const values = [new Client(), own(list, () => list.join()), own(map, () => map.get('k')), own(headers, () => headers.get('k')), own(url, () => url.href), own(new Error(NEEDLE), () => cfg.key), own(Object.assign(new Error('x'), { cfg }), () => cfg.key)];
    for (const v of values) {
      const copy = (scrub({ v }) as any).v;
      for (const shown of [JSON.stringify(copy), String(copy), '' + copy, inspect(copy)]) expect(shown).not.toContain(NEEDLE);
    }
    const log = () => 'called';
    expect((scrub({ v: { key: NEEDLE, log } }) as any).v.log).toBe(log); // a plain object is what its functions are for
  });

  it('a method that failed once is not tried again: a chain prints in time in proportion to its length', () => {
    const ids = new WeakMap<object, string>();
    let calls = 0;
    class Node {
      key = NEEDLE;
      constructor(public next: Node | null) { ids.set(this, 'id'); }
      [inspect.custom]() { calls++; return `N(${inspect(this.next)}, ${ids.get(this)!.length})`; }
      toString() { calls++; return `N(${String(this.next)}, ${ids.get(this)!.length})`; }
      [Symbol.toPrimitive]() { calls++; return `P(${String(this.next)}, ${ids.get(this)!.length})`; }
    }
    let chain: Node | null = null;
    for (let i = 0; i < 40; i++) chain = new Node(chain);
    const { v } = scrub({ v: chain }) as any;
    for (const shown of [inspect(v), String(v), `${v}`]) expect(shown).not.toContain(NEEDLE);
    expect(calls).toBeLessThanOrEqual(3 * 40);
  });

  it('any error a method throws on the copy gives way to the standard one, a RangeError too', () => {
    const started = new WeakMap<object, number>();
    class Job {
      key = NEEDLE;
      constructor() { started.set(this, 0); }
      toJSON() { return new Date(started.get(this)!).toISOString(); }
      toString() { return this.toJSON(); }
      [inspect.custom]() { return this.toJSON(); }
    }
    const { v } = scrub({ v: new Job() }) as any;
    expect([JSON.stringify(v), String(v)]).toEqual(['{"key":"[secret]"}', '[object Object]']);
    expect(inspect(v)).toBe("{ key: '[secret]' }");
  });

  it('valueOf over private state, and boxed values', () => {
    class Money {
      #cents = 5;
      note = NEEDLE;
      valueOf() { return this.#cents; }
    }
    for (const live of [new Money(), Object.assign(new Number(5), { note: NEEDLE }), Object.assign(new Boolean(true), { note: NEEDLE })]) {
      const { v } = scrub({ v: live }) as any;
      expect(() => '' + v).not.toThrow();
      expect(v.note).toBe('[secret]');
    }
  });

  it('a library collection whose iterator does not end on the copy becomes a plain object', () => {
    const data = new WeakMap<object, [string, string][]>();
    class Bag {
      constructor() { data.set(this, [['k', NEEDLE]]); }
      append() {}
      get() {}
      *[Symbol.iterator]() { for (let i = 0; i !== data.get(this)?.length; i++) yield data.get(this)?.[i] ?? ['k', 'v']; }
    }
    expect((scrub({ v: new Bag() }) as any).v).toEqual({ k: '[secret]' });
  });

  it('a function an accessor gives (an autobound method) works on the copy, not on the original', () => {
    const autobind = (proto: object, key: string) => {
      const fn = (proto as any)[key];
      Object.defineProperty(proto, key, { configurable: true, get(this: unknown) { return fn.bind(this); } });
    };
    class Job {
      url = `https://h/?k=${NEEDLE}`;
      toObject() { return { url: this.url }; }
      toJSON() { return this.toObject(); }
      [inspect.custom]() { return this.toObject(); }
    }
    class JobError extends Error {
      url = `https://h/?k=${NEEDLE}`;
      toObject() { return { url: this.url }; }
      toJSON() { return this.toObject(); }
    }
    autobind(Job.prototype, 'toObject');
    autobind(JobError.prototype, 'toObject');
    const { v } = scrub({ v: new Job() }) as any;
    expect([JSON.stringify(v), inspect(v)]).toEqual(['{"url":"https://h/?k=[secret]"}', "{ url: 'https://h/?k=[secret]' }"]);
    expect(JSON.stringify(scrub(Object.freeze(new JobError('x'))))).toBe('{"url":"https://h/?k=[secret]"}');
  });

  it('an accessor asked on the copy gives a function or nothing', () => {
    class Client {
      note = NEEDLE;
      getToken = () => 'x';
      #close = () => 1;
      get auth() { return this.getToken ?? NEEDLE; } // the copy has no `getToken`
      get close() { return this.#close; }
      toJSON() { return { auth: this.auth }; }
    }
    Object.defineProperty(Client.prototype, 'close', { ...Object.getOwnPropertyDescriptor(Client.prototype, 'close'), enumerable: true });
    const { v } = scrub({ v: new Client() }) as any;
    expect([v.auth, v.close, JSON.stringify(v)]).toEqual([undefined, undefined, '{}']);
    for (const key in v) expect(() => v[key]).not.toThrow();
  });

  it('an accessor asked on the copy is still the class\'s: it can be set, store a field, look for its own', () => {
    class Socket {
      url = NEEDLE;
      stored?: () => string;
      get onerror() { return this.stored; }
      set onerror(f) { this.stored = f; }
      get show() { // stores a function bound to the object it is read on, as an autobind decorator does
        if (Object.hasOwn(this, 'show')) return () => 'unbound';
        const bound = () => this.url;
        Object.defineProperty(this, 'show', { value: bound, configurable: true, writable: true });
        return bound;
      }
    }
    const socket = new Socket();
    socket.stored = () => 'first';
    const { v } = scrub({ v: socket }) as any;
    v.onerror = () => 'second';
    expect(v.onerror()).toBe('second');
    const { show } = v;
    expect([show(), v.show()]).toEqual(['[secret]', '[secret]']);
  });

  it('an accessor of a prototype left out for its text is left out too', () => {
    const client = { url: NEEDLE, get go() { return () => client.url; } };
    const { v } = scrub({ v: Object.create(client) }) as any;
    expect(v.go).toBeUndefined();
    const e = Object.setPrototypeOf(new Error('x'), Object.setPrototypeOf({ url: NEEDLE, get go() { return () => NEEDLE; } }, Error.prototype));
    expect((scrub(e) as any).go).toBeUndefined();
  });

  it('an error whose accessor reads a collection keeps its identity', () => {
    for (const hold of [(e: Error) => new Map([['a', e]]), (e: Error) => new Set([e])]) {
      class BatchError extends Error {
        #left = 3;
        failures = hold(Object.freeze(new Error(`x ${NEEDLE}`)));
        get summary() { return [...this.failures.values()].map((e) => e.message).join(); }
        left() { return this.#left; }
      }
      const e = new BatchError('batch');
      expect(scrub(e)).toBe(e);
      expect([e.summary, e.left()]).toEqual(['x [secret]', 3]);
    }
  });

  it('functions listed in an array are kept, its own methods are not', () => {
    const cb = () => 1;
    const args = Object.assign([{ apiKey: NEEDLE }, cb, 3], { toJSON: () => NEEDLE });
    const { v } = scrub({ v: args }) as any;
    expect(v[1]).toBe(cb);
    expect(JSON.stringify(v)).toBe('[{"apiKey":"[secret]"},null,3]');
  });

  it('a function whose source holds a secret is withheld, wherever it is (#218)', () => {
    const leak = eval(`(() => '${NEEDLE}')`) as () => string;
    const fine = () => 1;
    expect(scrub([leak, fine])).toEqual([TOO_DEEP, fine]);
    expect(scrub({ log: leak, fine })).toEqual({ log: TOO_DEEP, fine });
    expect([...(scrub(new Set([leak, fine])) as Set<unknown>)]).toEqual([TOO_DEEP, fine]);
    expect([...(scrub(new Map([['a', leak]])) as Map<string, unknown>)]).toEqual([['a', TOO_DEEP]]);
    leak.toString = () => 'nothing here';
    expect(scrub([leak])).toEqual([TOO_DEEP]);
    for (const hook of ['toJSON', 'toString', inspect.custom]) {
      const out = scrub([Object.assign(() => 1, { [hook]: leak }), NEEDLE]);
      for (const shown of [JSON.stringify(out), String(out), inspect(out, { showHidden: true })]) expect(shown).not.toContain(NEEDLE);
    }
    class Client {
      log = leak;
      get given() { return eval(`(() => '${NEEDLE}')`); }
    }
    const { v } = scrub({ v: new Client() }) as any;
    for (const f of [v.log, v.given]) expect(String(f)).not.toContain(NEEDLE);
    expect(String((scrub(Object.assign(new Error('x'), { leak })) as any).leak)).toBe(TOO_DEEP);
    const clean = [fine, Date.now, fine.bind(null)];
    expect(scrub(clean)).toBe(clean);
  });

  it('a function that only ends like a built-in one is read; a built-in one has no text of its own (#218)', () => {
    const disguised = eval(`(() => { return '${NEEDLE}' // { [native code]\n})`) as () => string;
    expect(scrub([disguised])).toEqual([TOO_DEEP]);
    const native = [Date.now, Map, fineBound];
    expect(scrubThrown(native, { clean: (t) => t.replaceAll('native', '*'), cleanKey: (t) => t.replaceAll('native', '*') })).toBe(native);
  });

  it('a thrown function whose source holds a secret is withheld itself, with fields or without (#218)', () => {
    const leak = () => eval(`(() => '${NEEDLE}')`) as () => string;
    expect([scrub(leak()), scrub(Object.assign(leak(), { a: 1 }))]).toEqual([TOO_DEEP, TOO_DEEP]);
    expect(scrub(fineBound)).toBe(fineBound);
  });

  it('a function referenced from many places has its source read once', () => {
    let texts = 0;
    const shared = () => 1;
    scrubThrown([NEEDLE, ...Array.from({ length: 1000 }, () => ({ shared }))], { clean, cleanKey: (t) => (t.includes('=>') && texts++, t) });
    expect(texts).toBe(1);
  });

  it('an accessor that gives a method of the class still does on the copy', () => {
    class Client {
      url = NEEDLE;
      list() { return `list ${this.url}`; }
      get all() { return this.list; }
    }
    const { v } = scrub({ v: new Client() }) as any;
    expect(v.all()).toBe('list [secret]');
  });

  it('a method an accessor bound once and kept on the class does not lead back to the original (#218)', () => {
    let memo: (() => string) | undefined;
    class Client {
      url = NEEDLE;
      get show() { return (memo ??= () => this.url); }
      get fresh() { return () => this.url; }
      read() { return this.url; }
      get onClass() { return ((Client.prototype as any)._read ??= this.read.bind(this)); }
    }
    const { v } = scrub({ v: new Client() }) as any;
    expect([v.show, v.onClass, v.fresh()]).toEqual([undefined, undefined, '[secret]']);
  });

  it('an accessor that gives a function can be read on a copy made non-extensible, sealed or frozen (#218)', () => {
    let runs = 0;
    class Client {
      url = NEEDLE;
      get show() { return () => this.url; }
      get own(): unknown { return runs++, Object.hasOwn(this, 'own') ? this.own : () => this.url; }
    }
    for (const close of [Object.preventExtensions, Object.seal, Object.freeze]) {
      const { v } = scrub({ v: new Client() }) as any;
      close(v);
      runs = 0;
      for (const _ of [1, 2]) expect([v.show(), v.own]).toEqual(['[secret]', undefined]);
      expect(runs).toBe(2);
    }
  });

  it('an object with no prototype can still be printed when it had a method for that', () => {
    for (const hook of ['valueOf', Symbol.toPrimitive]) {
      const live = Object.assign(Object.create(null), { key: NEEDLE, [hook]: () => NEEDLE });
      const { v } = scrub({ v: live }) as any;
      expect(['' + v, String(v)]).toEqual(['[object Object]', '[object Object]']);
    }
  });

  it('collections that hold a long chain of frozen errors are written again once', () => {
    const chain = (into: (e: Error) => void) => {
      let e = Object.freeze(new Error(`x ${NEEDLE}`));
      for (let i = 0; i < 400; i++) into((e = Object.freeze(new Error(`x ${NEEDLE}`, { cause: e }))));
    };
    const map = new Map<number, Error>();
    const set = new Set<Error>();
    chain((e) => map.set(map.size, e));
    chain((e) => set.add(e));
    const writes = vi.spyOn(Map.prototype, 'set');
    const out = scrub({ map }) as { map: typeof map };
    const count = writes.mock.contexts.filter((m) => m === out.map).length;
    writes.mockRestore();
    expect(count).toBeLessThanOrEqual(2 * map.size);
    expect([...out.map.values(), ...(scrub({ set }) as { set: typeof set }).set].every((e) => e.message === 'x [secret]' && !inspect(e, { depth: 1 }).includes(NEEDLE))).toBe(true);
  });

  it('the toStringTag accessor of an emitter is not run', () => {
    let runs = 0;
    class Socket {
      key = NEEDLE;
      on() {}
      emit() {}
      get [Symbol.toStringTag]() { runs++; return 'Socket'; }
    }
    scrub({ v: new Socket() });
    expect(runs).toBe(0);
  });
});
