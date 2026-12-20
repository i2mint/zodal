import { describe, it, expect } from 'vitest';
import { scrubThrown, TOO_DEEP } from '../src/scrub-thrown.js';

const NEEDLE = 'made-up-needle-42';
const clean = (text: string) => text.split(NEEDLE).join('[secret]');
const scrub = (v: unknown, maxObjects?: number) => scrubThrown(v, { clean, maxObjects });
class NotFoundLike extends Error {
  override name = 'NotFoundLike';
}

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

  it('keeps a name keepName says to keep, and non-enumerable fields stay hidden in a copy', () => {
    const e = Object.freeze(Object.defineProperty(new Error(`m ${NEEDLE}`), 'hidden', { value: NEEDLE, enumerable: false }));
    const out = scrubThrown(e, { clean: () => 'withheld', keepName: (n) => n === 'Error' }) as any;
    expect(out.name).toBe('Error');
    expect(out.message).toBe('withheld');
    expect(out.hidden).toBe('withheld');
    expect(Object.keys(out)).not.toContain('hidden');
  });
});
