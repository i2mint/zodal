import { inspect } from 'node:util';
import { describe, it, expect } from 'vitest';
import { z } from 'zod';
import {
  defineProviderDescriptor,
  createFromDescriptor,
  isProviderSupported,
  secretOptionPaths,
  redactOptions,
  splitOptions,
  liveOptionPaths,
  LIVE,
  describedCapabilities,
  inMemoryDescriptor,
  bifurcatedDescriptor,
  type ProviderDescriptor,
} from '../src/descriptor.js';
import { createInMemoryProvider } from '../src/in-memory.js';
import { NotFound, isNotFound } from '../src/not-found.js';
import { withTrash } from '../src/trash.js';
import { providerContract } from '../src/testing.js';

const s3Like = defineProviderDescriptor({
  name: 's3Like',
  label: 'S3-like',
  source: { module: 'example', export: 'descriptor' },
  runtime: 'node',
  options: z.object({
    bucket: z.string(),
    credentials: z.object({ accessKeyId: z.string(), secretAccessKey: z.string() }).optional(),
    sessionPin: z.string().meta({ sensitivity: 'secret' }).optional(),
    region: z.string().optional(),
    client: z.custom<object>().optional(),
  }),
  capabilities: (o) => ({ serverSearch: Boolean(o.region) }),
  create: (o) => {
    if (o.region === 'boom') throw new Error(`cannot reach with ${o.credentials?.secretAccessKey}`);
    return createInMemoryProvider([]);
  },
});

/** A descriptor like `s3Like` (its label, source and runtime) with other options and an in-memory provider. */
function withOptions<O extends Record<string, unknown>>(
  name: string,
  options: z.ZodType<O>,
  rest: Partial<ProviderDescriptor<O>> = {},
): ProviderDescriptor<O> {
  const { label, source, runtime } = s3Like;
  return defineProviderDescriptor<O>({ name, label, source, runtime, options, create: () => createInMemoryProvider([]), ...rest });
}

/** The error a promise rejects with; fails the test when it resolves. */
const rejectionOf = (promise: Promise<unknown>): Promise<Error> =>
  promise.then(() => { throw new Error('expected a rejection'); }, (e: unknown) => e as Error);

describe('provider descriptors', () => {
  it('rejects a malformed descriptor', () => {
    expect(() => defineProviderDescriptor({ ...s3Like, name: 'has space' })).toThrow(/identifier-like/);
  });

  it('validates options before create, naming the descriptor', async () => {
    await expect(createFromDescriptor(s3Like, { accessKeyId: 'x' })).rejects.toThrow(/provider "s3Like"/);
    await expect(createFromDescriptor(s3Like, { bucket: 'b', accessKeyId: 'x' })).resolves.toBeDefined();
  });

  it('finds nested and name-only secrets as paths', () => {
    // `credentials` is a secret-looking container: it is opened, and its secret members are found.
    expect(secretOptionPaths(s3Like).map((p) => p.join('.')).sort()).toEqual(['credentials.accessKeyId', 'credentials.secretAccessKey', 'sessionPin']);
    const nested = withOptions('nested', z.object({ account: z.object({ accessKeyId: z.string(), region: z.string() }) }));
    expect(secretOptionPaths(nested).map((p) => p.join('.'))).toEqual(['account.accessKeyId']);
    expect(secretOptionPaths(inMemoryDescriptor)).toEqual([]);
  });

  it('redacts and splits options for sharing; live options are left out', () => {
    const opts = { bucket: 'b', credentials: { accessKeyId: 'AKIA9999', secretAccessKey: 'shh-very' }, client: { x: 1 } };
    expect(redactOptions(s3Like, opts)).toEqual({ bucket: 'b', credentials: '[secret]', client: LIVE });
    expect(liveOptionPaths(s3Like)).toEqual([['client']]);
    const split = splitOptions(s3Like, opts);
    expect(split.data).toEqual({ bucket: 'b', credentials: '[secret]' });
    expect(split.live).toEqual([['client']]);
  });

  it('never puts a secret value in an error', async () => {
    const opts = { bucket: 'b', region: 'boom', credentials: { accessKeyId: 'AKIA9999', secretAccessKey: 'shh-very' } };
    const err = await rejectionOf(createFromDescriptor(s3Like, opts));
    expect(err.message).toMatch(/could not be created/);
    expect(err.message).not.toContain('shh-very');
    const refined = withOptions('refined', z.object({ token: z.string().refine((v) => v.startsWith('ok'), { error: (i) => `bad ${i.input}` }) }));
    const verr = await rejectionOf(createFromDescriptor(refined, { token: 'LEAKME-123' }));
    expect(verr.message).not.toContain('LEAKME-123');
  });

  it('refuses a secret with a default, a non-v4 schema, and an unknown runtime', () => {
    expect(() => withOptions('s3Like', z.object({ apiKey: z.string().default('sk-live') }))).toThrow(/would be published/);
    // a name-only match with a non-string default is not a secret leak (maxTokens is not a secret at all)
    expect(() => withOptions('llm', z.object({ maxTokens: z.number().default(1000), pinCount: z.number().default(3) }))).not.toThrow();
    expect(() => defineProviderDescriptor({ ...s3Like, options: { safeParse: () => ({}) } as any })).toThrow(/Zod v4/);
    expect(() => defineProviderDescriptor({ ...s3Like, runtime: 'nodejs' as any })).toThrow(/runtime/);
  });

  it('regressions from the verification review: no leak paths', async () => {
    const mk = (name: string, options: any, create: any = () => createInMemoryProvider([])) =>
      withOptions(name, options, { capabilities: undefined, create });
    // a transform that throws, with a secret in the options
    const tr = mk('tr', z.object({ apiKey: z.string(), url: z.string().transform((u) => { throw new Error(`bad key sk-LEAK-0001 for ${u}`); }) }));
    const e1 = await rejectionOf(createFromDescriptor(tr, { apiKey: 'sk-LEAK-0001', url: 'x' }));
    expect(e1.message).not.toContain('sk-LEAK-0001');
    // a short or numeric secret echoed by an object-level refine
    const ref = mk('ref', z.object({ pin: z.string(), n: z.number() }).refine(() => false, { error: (i: any) => `pin=${i.input.pin} n=${i.input.n}` }));
    const e2 = await rejectionOf(createFromDescriptor(ref, { pin: '123', n: 987654 }));
    expect(e2.message).not.toContain('123');
    // an encoded secret in a create() error
    const enc = mk('enc', z.object({ password: z.string() }), (o: any) => { throw new Error(`u:${encodeURIComponent(o.password)}@h ${JSON.stringify(o.password)}`); });
    const e3 = await rejectionOf(createFromDescriptor(enc, { password: 'p@ss"word/1' }));
    expect(e3.message).not.toMatch(/p%40ss|p@ss/);
    // redact never writes into the caller's object, even through a class instance
    class Auth { constructor(public password: string) {} }
    const live = mk('live', z.object({ auth: z.custom<Auth>() }));
    const o = { auth: new Auth('hunter2') };
    expect(JSON.stringify(redactOptions(live, o))).not.toContain('hunter2');
    expect(o.auth.password).toBe('hunter2');
    // a record of headers: the runtime key Authorization is redacted by name
    const hdr = mk('hdr', z.object({ headers: z.record(z.string(), z.string()) }));
    expect(redactOptions(hdr, { headers: { Authorization: 'Bearer zzz', Accept: 'json' } })).toEqual({ headers: { Authorization: '[secret]', Accept: 'json' } });
    // nested live options are paths
    const nl = mk('nl', z.object({ conn: z.object({ client: z.custom<object>(), region: z.string() }) }));
    expect(liveOptionPaths(nl)).toEqual([['conn', 'client']]);
    expect(splitOptions(nl, { conn: { client: { k: 1 }, region: 'eu' } }).data).toEqual({ conn: { region: 'eu' } });
    // a default inside a union branch, a container default, a catch and examples are all refused for marked secrets
    expect(() => mk('u', z.object({ a: z.union([z.object({ k: z.string().meta({ sensitivity: 'secret' }).default('sk-U') }), z.object({ j: z.number() })]) }))).toThrow(/would be published/);
    expect(() => mk('c', z.object({ auth: z.object({ apiKey: z.string() }).default({ apiKey: 'sk-C' }) }))).toThrow(/would be published/);
    expect(() => mk('k', z.object({ s: z.string().meta({ sensitivity: 'secret' }).catch('sk-K') }))).toThrow(/would be published/);
    expect(() => mk('x', z.object({ s: z.string().meta({ sensitivity: 'secret', examples: ['sk-X'] }) }))).toThrow(/would be published/);
  });

  it('round 2: record keys never printed; env-fallback secrets withheld; Map values; composites; intersections', async () => {
    const mk = (name: string, options: any, create: any = () => createInMemoryProvider([])) =>
      withOptions(name, options, { capabilities: undefined, create });
    const S = 'sk-live-SECRET123';
    const rec = mk('rec', z.object({ apiKeys: z.record(z.string(), z.number()) }));
    const e1 = await rejectionOf(createFromDescriptor(rec, { apiKeys: { [S]: 'x' } }));
    expect(e1.message).not.toContain(S);
    expect(e1.message).toMatch(/apiKeys\.\*/);
    process.env.ZODAL_TEST_KEY = S;
    const env = mk('env', z.object({ apiKey: z.string().optional().transform((v) => v ?? process.env.ZODAL_TEST_KEY!) }),
      (o: any) => { throw new Error(`401 for key ${o.apiKey}`); });
    const e2 = await rejectionOf(createFromDescriptor(env, {}));
    expect(e2.message).not.toContain(S);
    const mp = mk('mp', z.object({ headers: z.map(z.string(), z.string().meta({ sensitivity: 'secret' })) }),
      (o: any) => { throw new Error(`bad header ${[...o.headers.values()][0]}`); });
    const e3 = await rejectionOf(createFromDescriptor(mp, { headers: new Map([['Authorization', S]]) }));
    expect(e3.message).not.toContain(S);
    const inter = mk('inter', z.object({ region: z.string() }).and(z.object({ client: z.custom<object>() })));
    expect(liveOptionPaths(inter)).toEqual([['client']]);
    const fnCaps = { ...bifurcatedDescriptor([inMemoryDescriptor]), name: 'fnCaps', capabilities: () => ({}) } as ProviderDescriptor;
    const outer = bifurcatedDescriptor([fnCaps, inMemoryDescriptor], { name: 'outer' });
    await expect(createFromDescriptor(outer, { metadata: { name: 'fnCaps' }, content: { name: 'inMemory' }, contentFields: ['b'] })).rejects.toThrow(/Invalid options/);
  });

  it('round 3: keys never printed, object secrets withhold messages, overrides for name matches', async () => {
    const mk = (name: string, options: any, create: any = () => createInMemoryProvider([])) =>
      withOptions(name, options, { capabilities: undefined, create });
    const S = 'SECRET1234';
    const strict = mk('strict', z.strictObject({ region: z.string() }));
    const e1 = await rejectionOf(createFromDescriptor(strict, { region: 'eu', [S]: 1 }));
    expect(e1.message).not.toContain(S);
    expect(e1.message).toMatch(/1 unrecognized key/);
    const url = mk('url', z.object({ databaseUrl: z.instanceof(URL) }), (o: any) => { throw new Error(`cannot connect to ${o.databaseUrl}`); });
    const e2 = await rejectionOf(createFromDescriptor(url, { databaseUrl: new URL('postgres://u:SECRETpw@h/db') }));
    expect(e2.message).not.toContain('SECRETpw');
    const named = mk('named', z.object({ apiKey: z.string() }), (o: any) => { const err = new Error('x'); err.name = `Auth ${o.apiKey}`; throw err; });
    const e3 = await rejectionOf(createFromDescriptor(named, { apiKey: 'sk-NAME-LEAK' }));
    expect(e3.message).not.toContain('sk-NAME-LEAK');
    const mapKeys = mk('mapKeys', z.object({ m: z.map(z.number(), z.number()) }));
    const e4 = await rejectionOf(createFromDescriptor(mapKeys, { m: new Map([[123456789, 'x']]) }));
    expect(e4.message).not.toContain('123456789');
    // ordinary settings with secret-looking first words are fine, with defaults
    expect(() => mk('settings', z.object({ authMode: z.enum(['none', 'basic']).default('none'), tokenEndpoint: z.string().default('https://x/token'), storageKey: z.string().default('items') }))).not.toThrow();
    // a name match can be declared public
    const fetchy = mk('fetchy', z.object({ init: z.object({ credentials: z.enum(['include', 'omit']).default('include').meta({ sensitivity: 'public' }) }) }));
    expect(redactOptions(fetchy, { init: { credentials: 'include' } } as any)).toEqual({ init: { credentials: 'include' } });
  });

  it('round 4: a secret-named runtime key withholds messages', async () => {
    const mk = (name: string, options: any, create: any) => withOptions(name, options, { capabilities: undefined, create });
    const hdr = mk('hdr2', z.object({ headers: z.record(z.string(), z.string()) }), (o: any) => { throw new Error(`bad headers ${JSON.stringify(o.headers)}`); });
    const e = await rejectionOf(createFromDescriptor(hdr, { headers: { Authorization: 'Bearer SK-HDR' } }));
    expect(e.message).not.toContain('SK-HDR');
    const ok = mk('flag', z.object({ withCredentials: z.boolean() }), () => { throw new Error('network unreachable'); });
    const e2 = await rejectionOf(createFromDescriptor(ok, { withCredentials: false }));
    expect(e2.message).toContain('network unreachable');
  });

  it('bifurcated bulk ops: numeric ids, pagination defaults and duplicates', async () => {
    const { createBifurcatedProvider } = await import('../src/bifurcated-provider.js');
    const meta = createInMemoryProvider<any>(Array.from({ length: 30 }, (_, i) => ({ id: i + 1, title: `t${i}` })));
    const paged = { ...meta, getList: (p: any) => meta.getList({ ...p, pagination: p.pagination ?? { page: 1, pageSize: 10 } }) };
    const p = createBifurcatedProvider<any>({ metadataProvider: paged as any, contentProvider: createInMemoryProvider<any>([]), contentFields: ['body'] });
    const ids = Array.from({ length: 30 }, (_, i) => String(i + 1));
    const updated = await p.updateMany([...ids, '1'], { title: 'x' });
    expect(updated.length).toBe(30);
  });

  it('bifurcated: duplicate child names refused; required child options validated up front; transforms run once', async () => {
    expect(() => bifurcatedDescriptor([inMemoryDescriptor, inMemoryDescriptor])).toThrow(/two child descriptors/);
    let runs = 0;
    const once = defineProviderDescriptor({ ...s3Like, name: 'once', capabilities: undefined,
      options: z.object({ endpoint: z.string().transform((s) => { runs++; return new URL(s); }) }),
      create: () => createInMemoryProvider([]) });
    const bif = bifurcatedDescriptor([inMemoryDescriptor, once]);
    await expect(createFromDescriptor(bif, { metadata: { name: 'once' }, content: { name: 'inMemory' }, contentFields: ['body'] })).rejects.toThrow(/metadata\.options\.endpoint/);
    await createFromDescriptor(bif, { metadata: { name: 'once', options: { endpoint: 'https://a.b' } }, content: { name: 'inMemory' }, contentFields: ['body'] });
    expect(runs).toBe(1);
  });

  it('resolves option-dependent capabilities', () => {
    expect(describedCapabilities(s3Like, { bucket: 'b', region: 'eu' })).toEqual({ serverSearch: true });
    expect(describedCapabilities(s3Like)).toEqual({});
  });

  it('checks runtime; supports() decides when present', async () => {
    expect(await isProviderSupported(s3Like, 'browser')).toBe(false);
    expect(await isProviderSupported(s3Like, 'node')).toBe(true);
    const flaky = { ...inMemoryDescriptor, supports: () => { throw new Error('private mode'); } } as ProviderDescriptor;
    expect(await isProviderSupported(flaky, 'browser')).toBe(false);
    const nodeButWorks = { ...s3Like, supports: () => true } as ProviderDescriptor;
    expect(await isProviderSupported(nodeButWorks, 'browser')).toBe(true);
  });

  it('the in-memory descriptor passes the DataProvider contract', async () => {
    const cases = await providerContract({ make: (seed) => createFromDescriptor(inMemoryDescriptor, { data: seed }) });
    for (const c of cases) if (!c.skip) await c.run();
  });

  it('bifurcated: a real union over its children, their secrets visible, unknown names rejected', async () => {
    const bif = bifurcatedDescriptor([inMemoryDescriptor, s3Like]);
    const p = await createFromDescriptor(bif, { metadata: { name: 'inMemory' }, content: { name: 'inMemory' }, contentFields: ['body'] });
    await p.create({ id: 'a', title: 'A', tags: ['x'], body: 'long text' } as any);
    const listed = await p.getList({ filter: { field: 'tags', operator: 'arrayContains', value: 'x' } });
    expect(listed.total).toBe(1);
    expect((listed.data[0] as any).body?._tag).toBe('ContentRef');
    await expect(
      createFromDescriptor(bif, { metadata: { name: 'nope' }, content: { name: 'inMemory' }, contentFields: ['body'] }),
    ).rejects.toThrow(/Invalid options/);
    const withSecret = { metadata: { name: 's3Like', options: { bucket: 'b', credentials: { accessKeyId: 'AKIA9999', secretAccessKey: 'shh-very' } } }, content: { name: 'inMemory' }, contentFields: ['body'] };
    expect(secretOptionPaths(bif, withSecret).map((p) => p.join('.'))).toContain('metadata.options.credentials.secretAccessKey');
    expect(JSON.stringify(redactOptions(bif, withSecret as any))).not.toContain('shh-very');
  });

  it('bifurcated refuses a child that cannot run here, and composites as children', async () => {
    const bif = bifurcatedDescriptor([inMemoryDescriptor, { ...s3Like, supports: () => false } as ProviderDescriptor]);
    await expect(
      createFromDescriptor(bif, { metadata: { name: 's3Like', options: { bucket: 'b' } }, content: { name: 'inMemory' }, contentFields: ['body'] }),
    ).rejects.toThrow(/cannot run here/);
    const nested = bifurcatedDescriptor([bif, inMemoryDescriptor], { name: 'outer' });
    await expect(
      createFromDescriptor(nested, { metadata: { name: 'bifurcated' }, content: { name: 'inMemory' }, contentFields: ['body'] }),
    ).rejects.toThrow(/Invalid options/);
  });

  it('a bifurcated provider built from descriptors passes the DataProvider contract', async () => {
    const bif = bifurcatedDescriptor([inMemoryDescriptor]);
    const cases = await providerContract({
      make: async (seed) => {
        const p = await createFromDescriptor(bif, { metadata: { name: 'inMemory' }, content: { name: 'inMemory' }, contentFields: ['body'] });
        for (const row of seed) await p.create(row as any);
        return p;
      },
    });
    for (const c of cases) if (!c.skip) await c.run();
    expect(cases.find((c) => c.name.startsWith('upsert'))!.skip).toMatch(/canUpsert: false/);
  });
});

describe('errors of a created provider (#27)', () => {
  class AdapterError extends Error {}
  const KEY = 'shh "very"/secret';
  const leakyWith = (methods: (o: any) => Record<string, unknown>, freeze = false) =>
    defineProviderDescriptor({
      ...s3Like,
      name: 'leaky',
      create: (o: any) => {
        const p = { ...createInMemoryProvider<{ id: string }>([]), ...methods(o) };
        return (freeze ? Object.freeze(p) : p) as any;
      },
    });
  const options = { bucket: 'b', credentials: { accessKeyId: 'AKIA9999', secretAccessKey: KEY } };
  const caught = (f: () => unknown) => Promise.resolve().then(f).catch((e: unknown) => e);
  const leaks = (e: unknown) => JSON.stringify(e, (_k, v) => (v instanceof Error ? { ...v, message: v.message, stack: v.stack, cause: (v as any).cause } : v)).includes('shh') || String((e as any)?.message ?? e).includes('shh');

  it('scrubs raw, URL-encoded and JSON-escaped values from rejected and thrown errors, keeping the class', async () => {
    const p = await createFromDescriptor(leakyWith((o) => ({
      getList: async () => {
        throw new AdapterError(`GET /?key=${encodeURIComponent(o.credentials.secretAccessKey)} body ${JSON.stringify({ k: o.credentials.secretAccessKey })}`);
      },
      getCapabilities: () => {
        throw new Error(`no caps for ${o.credentials.accessKeyId}`);
      },
    })), options);
    const err = await caught(() => p.getList({}));
    expect(err).toBeInstanceOf(AdapterError);
    expect(leaks(err)).toBe(false);
    expect(String((err as Error).stack)).not.toContain('shh');
    expect(() => p.getCapabilities!()).toThrow('no caps for [secret]');
  });

  it('keeps an error\'s type name (NotFound), and scrubs a secret put in the name', async () => {
    const p = await createFromDescriptor(leakyWith((o) => ({
      getOne: async (id: string) => { throw new NotFound(id); },
      getList: async () => { throw Object.assign(new Error('x'), { name: `Err_${o.credentials.accessKeyId}` }); },
    })), options);
    expect(isNotFound(await caught(() => p.getOne('1')))).toBe(true);
    expect(String(((await caught(() => p.getList({}))) as Error).name)).not.toContain('AKIA9999');
  });

  it('keeps the name NotFound when a secret value is a part of it (#183)', async () => {
    const p = await createFromDescriptor(leakyWith(() => ({
      getOne: async (id: string) => { throw new NotFound(id, 'Found nothing'); },
      getList: async () => { throw Object.assign(new Error('x'), { name: 'FoundError' }); },
    })), { ...options, credentials: { ...options.credentials, secretAccessKey: 'Found' } });
    const error: any = await caught(() => p.getOne('1'));
    expect(error.name).toBe('NotFound'); // what `isNotFound` goes by across package copies
    expect(error.message).not.toContain('Found');
    expect(((await caught(() => p.getList({}))) as Error).name).toBe('[secret]Error');
  });

  it('scrubs causes, aggregated errors, own fields and non-Error rejections', async () => {
    const p = await createFromDescriptor(leakyWith((o) => {
      const key = o.credentials.secretAccessKey;
      return {
        getOne: async () => {
          throw new Error('outer', { cause: new Error(`inner ${key}`) });
        },
        delete: async () => {
          throw new AggregateError([new Error(`agg ${key}`)], 'many');
        },
        update: async () => {
          throw Object.assign(new Error('http'), { url: `https://h/?k=${key}`, config: { headers: { Authorization: key } } });
        },
        deleteMany: async () => {
          throw { message: `object ${key}` };
        },
      };
    }), options);
    for (const call of [() => p.getOne('x'), () => p.delete('x'), () => p.update('x', {}), () => p.deleteMany(['x'])]) {
      expect(leaks(await caught(call))).toBe(false);
    }
  });

  it('scrubs a frozen error: its name, own fields (enumerable or not) and a frozen cause (#184)', async () => {
    const token = Symbol('token');
    const frozenWith = (key: string) => {
      const e = new AdapterError('rejected');
      e.name = `Err_${key}`;
      Object.defineProperty(e, 'hidden', { value: `hidden ${key}`, enumerable: false });
      Object.assign(e, { url: `https://h/?k=${encodeURIComponent(key)}`, [token]: `sym ${key}` });
      (e as any).cause = Object.freeze({ headers: Object.freeze({ Authorization: key }) });
      return Object.freeze(e);
    };
    const p = await createFromDescriptor(leakyWith((o) => ({
      getList: async () => { throw frozenWith(o.credentials.secretAccessKey); },
      getOne: () => { throw frozenWith(o.credentials.secretAccessKey); },
    })), options);
    for (const call of [() => p.getList({}), () => p.getOne('x')]) {
      const err: any = await caught(call);
      expect(err).toBeInstanceOf(AdapterError);
      expect(Object.prototype.toString.call(err)).toBe('[object Error]');
      expect(err.message).toBe('rejected');
      expect(err.name).toBe('Err_[secret]');
      expect(err.url).toBe('https://h/?k=[secret]');
      expect(err.hidden).toBe('hidden [secret]');
      expect(err[token]).toBe('sym [secret]');
      expect(err.cause.headers.Authorization).toBe('[secret]');
      // enumerability is kept: a hidden field stays hidden, an own field stays visible
      expect(Object.keys(err)).toContain('url');
      expect(Object.keys(err)).not.toContain('hidden');
    }
  });

  it('scrubs an error reached twice or in a cycle, keeping a frozen AggregateError\'s errors and a NotFound name', async () => {
    const p = await createFromDescriptor(leakyWith((o) => {
      const key = o.credentials.secretAccessKey;
      return {
        getList: async () => {
          const inner = Object.freeze(new Error(`inner ${key}`));
          throw new AggregateError([inner], 'many', { cause: inner });
        },
        getOne: async () => {
          const inner = Object.freeze(new Error(`inner ${key}`));
          throw Object.freeze(new AggregateError([inner, inner], 'many'));
        },
        update: async () => {
          const e: any = new Error(`self ${key}`);
          e.self = e;
          throw Object.freeze(e);
        },
        delete: async (id: string) => { throw Object.freeze(new NotFound(id)); },
      };
    }), options);
    const agg: any = await caught(() => p.getList({}));
    expect(agg.errors[0].message).toBe('inner [secret]');
    expect(agg.cause.message).toBe('inner [secret]');
    const frozenAgg: any = await caught(() => p.getOne('x'));
    expect(frozenAgg).toBeInstanceOf(AggregateError);
    expect(frozenAgg.errors.map((e: Error) => e.message)).toEqual(['inner [secret]', 'inner [secret]']);
    const self: any = await caught(() => p.update('x', {}));
    expect(self.message).toBe('self [secret]');
    expect(self.self).toBe(self);
    expect(isNotFound(await caught(() => p.delete('x')))).toBe(true);
  });

  it('scrubs fields that cannot be written in place: read-only, getter-only, a frozen class instance, a deep nest', async () => {
    class HttpCall {
      constructor(readonly url: string) {}
    }
    const p = await createFromDescriptor(leakyWith((o) => {
      const key = o.credentials.secretAccessKey;
      return {
        getList: async () => {
          const e = new Error('read-only');
          Object.defineProperty(e, 'url', { value: `u ${key}`, enumerable: true, writable: false });
          Object.defineProperty(e, 'token', { get: () => `t ${key}`, enumerable: true });
          throw e;
        },
        getOne: async () => {
          throw new Error('req', { cause: Object.freeze(new HttpCall(`https://h/?k=${key}`)) });
        },
        update: async () => {
          let deep: any = { k: key };
          for (let n = 0; n < 12; n++) deep = { deep };
          throw Object.assign(new Error('deep'), { deep });
        },
      };
    }), options);
    const ro: any = await caught(() => p.getList({}));
    expect(ro.message).toBe('read-only');
    expect(ro.url).toBe('u [secret]');
    expect(ro.token).toBe('t [secret]');
    const req: any = await caught(() => p.getOne('x'));
    expect(req.cause).toBeInstanceOf(HttpCall);
    expect(req.cause.url).toBe('https://h/?k=[secret]');
    expect(leaks(await caught(() => p.update('x', {})))).toBe(false);
  });

  it('scrubs what an adapter attaches: a Request, a URL, a Map as the cause (#195)', async () => {
    const p = await createFromDescriptor(leakyWith((o) => {
      const id = o.credentials.accessKeyId;
      return {
        getList: async () => { throw new Error('x', { cause: new Map([['authorization', id]]) }); },
        getOne: async () => {
          throw Object.assign(new Error('http'), {
            request: new Request(`https://h.example/?k=${id}`, { headers: { authorization: id } }),
            url: new URL(`https://h.example/?k=${id}`),
          });
        },
      };
    }), options);
    const seen = (e: unknown) => inspect(e, { depth: 10, showHidden: true, getters: true });
    expect(seen(await caught(() => p.getList({})))).not.toContain('AKIA9999');
    const err: any = await caught(() => p.getOne('x'));
    expect(seen(err)).not.toContain('AKIA9999');
    expect(err.request.url).toBe('https://h.example/?k=[secret]');
    expect(err.url).toBeInstanceOf(URL);
  });

  it('with the secret values unknown, keeps what an error is tested by and nothing shaped like it (#195)', async () => {
    let calls = 0;
    const blind = defineProviderDescriptor({
      ...s3Like,
      name: 'blind',
      // Readable when the options are checked for secrets, not when their values are collected.
      secretPaths: () => { if (++calls > 1) throw new Error('no paths'); return []; },
      create: () => ({
        ...createInMemoryProvider<{ id: string }>([]),
        getOne: async (id: string) => { throw new NotFound(id); },
        getList: async () => { throw Object.assign(new AdapterError('m'), { code: 'ENOENT', path: '/data/x' }); },
        update: async () => { throw Object.assign(new Error('m'), { name: 'ghp_madeUpToken', code: 'AKIAMADEUPCODE' }); },
        delete: async () => { throw Object.assign(new Error('m'), { name: 'AdapterError' }); },
      }) as any,
    });
    const p = await createFromDescriptor(blind, options);
    expect(calls).toBeGreaterThan(1);
    expect(isNotFound(await caught(() => p.getOne('1')))).toBe(true);
    const enoent: any = await caught(() => p.getList({}));
    expect(enoent).toBeInstanceOf(AdapterError);
    expect(enoent.code).toBe('ENOENT');
    expect(enoent.message).not.toBe('m');
    expect(enoent.path).not.toContain('/data');
    const token: any = await caught(() => p.update('x', {}));
    expect(token.name).not.toContain('ghp_');
    expect(token.code).not.toContain('AKIA');
    expect(((await caught(() => p.delete('x'))) as Error).name).not.toBe('AdapterError'); // its class does not say so
  });

  it('works for a frozen provider, wraps a returned unsubscribe, and keeps method identity', async () => {
    const p = await createFromDescriptor(leakyWith((o) => ({
      subscribe: () => () => {
        throw new Error(`unsub ${o.credentials.secretAccessKey}`);
      },
    }), true), options);
    expect(p.getList).toBe(p.getList);
    await expect(p.getList({})).resolves.toBeDefined();
    const unsubscribe = p.subscribe!(() => {});
    expect(() => unsubscribe()).toThrow('unsub [secret]');
  });

  it('scrubs a secret found only by its key name (a loose object)', async () => {
    const loose = withOptions('loose', z.looseObject({ host: z.string() }), {
      create: (o: any) => ({
        ...createInMemoryProvider([]),
        getList: async () => {
          throw new Error(`login failed with ${o.password}`);
        },
      }) as any,
    });
    const p = await createFromDescriptor(loose, { host: 'h', password: 'pw-secret-9' });
    expect(String((await caught(() => p.getList({})) as Error).message)).not.toContain('pw-secret-9');
  });

  it('leaves a provider created without secrets untouched', async () => {
    const p = await createFromDescriptor(inMemoryDescriptor, {});
    await expect(p.getList({})).resolves.toBeDefined();
  });
});

describe('secrets in header pairs, a Map or a Headers', () => {
  const S = 'Bearer sk-live-SECRET123';
  const shapes: [string, z.ZodType, unknown][] = [
    ['a record', z.record(z.string(), z.string()), { Accept: 'json', Authorization: S }],
    ['pairs', z.array(z.tuple([z.string(), z.string()])), [['Accept', 'json'], ['Authorization', S]]],
    ['one pair', z.tuple([z.string(), z.string()]), ['Authorization', S]],
    ['a Map', z.map(z.string(), z.string()), new Map([['Accept', 'json'], ['Authorization', S]])],
    ['a Headers', z.instanceof(Headers), new Headers({ Accept: 'json', Authorization: S })],
    ['an object with no prototype', z.any(), Object.assign(Object.create(null), { Authorization: S })],
    ['a Map of records', z.map(z.string(), z.record(z.string(), z.string())), new Map([['eu', { Authorization: S }]])],
  ];
  it.each(shapes)('%s: no error shows one, at creation or later', async (_, headers, value) => {
    const make = (create: () => any) => withOptions('hdrs', z.object({ headers }), { capabilities: undefined, create });
    const early = await rejectionOf(createFromDescriptor(make(() => { throw new Error(`401 for ${S}`); }), { headers: value }));
    expect(early.message).not.toContain('SECRET123');
    const provider = await createFromDescriptor(
      make(() => ({ ...createInMemoryProvider([]), getList: async () => { throw new Error(`401 for ${S} at json`); } })),
      { headers: value },
    );
    const late = await rejectionOf(provider.getList({}));
    expect(late.message).toBe('401 for [secret] at json');
  });

  it('an option marked as secret is hidden whole, whatever holds it', async () => {
    class KeyedHeaders extends Headers {
      token2 = 'opaque-value';
    }
    const url = 'postgres://me:p%40ss-w0rd@host/x';
    const held: [unknown, string][] = [
      [new Headers({ 'X-Foo': 'opaque-value' }), 'opaque-value'],
      [new URLSearchParams({ q: 'opaque-value' }), 'opaque-value'],
      [new KeyedHeaders(), 'opaque-value'],
      [new URL(url), url],
      [new URL(url), 'p%40ss-w0rd'],
      [new URL(url), 'p@ss-w0rd'],
    ];
    for (const [value, text] of held) {
      const marked = withOptions('marked', z.object({ how: z.any().meta({ sensitivity: 'secret' }) }), {
        capabilities: undefined,
        create: () => ({ ...createInMemoryProvider([]), getList: async () => { throw new Error(`401 for ${text}`); } }) as never,
      });
      const provider = await createFromDescriptor(marked, { how: value });
      expect((await rejectionOf(provider.getList({}))).message).toBe('401 for [secret]');
    }
  });

  it("a secret in a Headers subclass's own field is hidden by its name", async () => {
    class ClientHeaders extends Headers {
      apiKey = 'opaque-value';
    }
    const d = withOptions('own', z.object({ headers: z.any() }), {
      capabilities: undefined,
      create: () => ({ ...createInMemoryProvider([]), getList: async () => { throw new Error('401 for opaque-value'); } }) as never,
    });
    const provider = await createFromDescriptor(d, { headers: new ClientHeaders() });
    expect((await rejectionOf(provider.getList({}))).message).toBe('401 for [secret]');
  });

  it('a pair that names no secret hides nothing', async () => {
    const plain = withOptions('plain', z.object({ sort: z.array(z.string()) }), { capabilities: undefined, create: () => { throw new Error('no such column: name'); } });
    expect((await rejectionOf(createFromDescriptor(plain, { sort: ['name', 'asc'] }))).message).toContain('no such column: name');
  });
});

describe('secrets no mark or name of an option gives away (#243)', () => {
  const S = 'sk-live-SECRET123';
  const form = new FormData();
  form.append('password', S);
  /** A provider of these options, whose list fails with this text. */
  const failing = (options: z.ZodType<any>, text: string) =>
    withOptions('unnamed', options, {
      capabilities: undefined,
      create: () => ({ ...createInMemoryProvider([]), getList: async () => { throw new Error(text); } }) as never,
    });
  const shapes: [string, unknown, string?][] = [
    ['a { name, value }', [{ name: 'Authorization', value: S }]],
    ['a { key, value }', [{ key: 'x-api-key', value: S }]],
    ['a { key, name, value }', [{ key: 'Authorization', name: 'header 1', value: S }]],
    ['a Set of pairs', new Set([['Authorization', S]])],
    ['a URLSearchParams', new URLSearchParams({ token: S })],
    ['a FormData', form],
    ['a Request', new Request('https://h/x', { headers: { Authorization: S } })],
    ["a Request's URL", new Request(`https://h/x?api_key=${S}`)],
    ['a URL with a password', new URL(`https://me:${S}@h/x`)],
    ['a URL with a token as user name', new URL(`https://${S}@h/x`)],
    ['the text of a URL', `postgres://me:${S}@h/x`],
    ['a Headers whose names are lowercased', new Headers({ apiKey: S })],
    ['Bearer, and a message with the token alone', { Authorization: `Bearer ${S}` }],
  ];
  it.each(shapes)('%s: no error shows it, at creation or later', async (_, value) => {
    const options = z.object({ how: z.any() });
    const early = withOptions('early', options, { create: () => { throw new Error(`401 for ${S}`); } });
    expect((await rejectionOf(createFromDescriptor(early, { how: value }))).message).toContain('message withheld');
    const provider = await createFromDescriptor(failing(options, `401 for ${S} at json`), { how: value });
    expect((await rejectionOf(provider.getList({}))).message).toBe('401 for [secret] at json');
  });

  it('parts of an option marked as secret are hidden too', async () => {
    const marked = z.object({ how: z.any().meta({ sensitivity: 'secret' }) });
    const unnamed = new FormData();
    unnamed.append('q', 'opaque');
    const held: [unknown, string][] = [
      [new URL('https://ghp_0123456789abc@h/x'), 'ghp_0123456789abc'],
      [new URL('https://h/x?ticket=0123456789abcdef'), '0123456789abcdef'],
      ['https://me:p@ss&w@h/x', 'https://me:p%40ss&w@h/x'],
      [unnamed, 'opaque'],
      [new Request('https://h/x', { headers: { 'X-Foo': 'opaque' } }), 'opaque'],
      ['postgres://me:pa55@h/x', 'pa55'],
      ['Server=h;Password=pa55', 'pa55'],
    ];
    for (const [value, text] of held) {
      const provider = await createFromDescriptor(failing(marked, `401 for ${text}`), { how: value });
      expect((await rejectionOf(provider.getList({}))).message).toBe('401 for [secret]');
    }
  });

  it('ordinary values in the same shapes hide nothing', async () => {
    const plain = [{ name: 'Accept', value: 'json' }, new Set([['sort', 'asc']]), new URL('https://h/x?page=2'), 'https://h/x?key=h', new Request('https://h/x'), { id: 1, name: 'Cookie', value: 'host' }];
    const d = withOptions('plain', z.object({ how: z.any() }), { create: () => { throw new Error('no such host: h'); } });
    expect((await rejectionOf(createFromDescriptor(d, { how: plain }))).message).toContain('no such host: h');
  });

  it("the Trash's own provider is scrubbed too, and stays one object", async () => {
    const d = withOptions('trashy', z.object({ apiKey: z.string() }), {
      create: ({ apiKey }) => {
        const inner = createInMemoryProvider<any>([]);
        return withTrash({ ...inner, getList: async () => { throw new Error(`401 for ${apiKey}`); } });
      },
    });
    const provider: any = await createFromDescriptor(d, { apiKey: S });
    expect((await rejectionOf(provider.trashed.getList({}))).message).toBe('401 for [secret]');
    expect(provider.trashed).toBe(provider.trashed);
    expect(provider.trashField).toBe('deletedAt');
  });

  it('bifurcatedDescriptor says what it refuses, secrets in the options or not', async () => {
    const trashy = withOptions('trashy', z.object({ apiKey: z.string() }), { create: () => withTrash(createInMemoryProvider<any>([])) });
    const refusal = await rejectionOf(createFromDescriptor(bifurcatedDescriptor([trashy, inMemoryDescriptor]), {
      metadata: { name: 'trashy', options: { apiKey: S } },
      content: { name: 'inMemory' },
      contentFields: ['body'],
    }));
    expect(refusal.message).toContain('withTrash');
  });

  it('and shows no more of a child that fails than the child alone would', async () => {
    const made = (child: ProviderDescriptor<any>, options: unknown, content: { name: string; options?: unknown } = { name: 'inMemory' }, other = inMemoryDescriptor as ProviderDescriptor<any>) =>
      rejectionOf(createFromDescriptor(bifurcatedDescriptor([child, other]), { metadata: { name: child.name, options }, content, contentFields: ['body'] }));
    const failing = withOptions('failing', z.object({ apiKey: z.string() }), { create: ({ apiKey }) => { throw new Error(`401 for ${apiKey}`); } });
    // Its secret has no secret name left once the options are parsed.
    const renamed = withOptions('renamed', z.object({ apiKey: z.string() }).transform(({ apiKey }) => ({ login: apiKey })) as any, { create: ({ login }: any) => { throw new Error(`401 for ${login}`); } });
    // The other child's secret, under a name that is none.
    const account = withOptions('account', z.object({ account: z.string() }), { create: (o) => { throw new Error(`no such account ${o.account}`); } });
    const fine = withOptions('fine', z.object({ apiKey: z.string() }));
    for (const error of [
      await made(failing, { apiKey: S }),
      await made(renamed, { apiKey: S }),
      await made(fine, { apiKey: S }, { name: 'account', options: { account: S } }, account),
    ]) {
      expect(error.message).toMatch(/Provider "(failing|renamed|account)" could not be created: an error \(message withheld/);
      expect(error.message).not.toContain(S);
    }
    const open = await made(account, { account: 'me' });
    expect(open.message).toContain('no such account me');
  });
});

describe('displays of a URL with a password that nothing marks (#254)', () => {
  const descriptor = withOptions('mirrored', z.object({
    endpoint: z.string(),
    mirrors: z.array(z.object({ url: z.string() })).optional(),
    databaseUrl: z.string().meta({ sensitivity: 'public' }).optional(),
    token: z.string().optional(),
  }));
  const options = {
    endpoint: 'https://me:hunter2pw@host/x',
    mirrors: [{ url: 'https://a/x' }, { url: 'https://b/x?api_key=abc123' }],
    databaseUrl: 'https://demo:demo@host/x',
    token: 'https://me:hunter2pw@host/x',
  };
  const shown = { ...options, endpoint: 'https://me:[secret]@host/x', mirrors: [{ url: 'https://a/x' }, { url: 'https://b/x?api_key=[secret]' }], token: '[secret]' };

  it('redactOptions keeps the host readable', () => {
    expect(redactOptions(descriptor, options)).toEqual(shown);
    expect(options.endpoint).toContain('hunter2pw'); // the options are not written into
  });

  it('splitOptions says where they were', () => {
    const { data, secretPaths } = splitOptions(descriptor, options);
    expect(data).toEqual(shown);
    expect(secretPaths).toEqual([['token'], ['endpoint'], ['mirrors', 1, 'url']]);
    expect(splitOptions(descriptor, { endpoint: 'https://host/x' }).secretPaths).toEqual([['token']]);
  });

  it('one object used twice has two paths, also when it leads to itself', () => {
    const mirror: Record<string, unknown> = { url: 'https://me:hunter2pw@host/x' };
    mirror.self = mirror;
    const { secretPaths } = splitOptions(descriptor, { endpoint: 'https://a/x', mirrors: [mirror, mirror] } as never);
    expect(secretPaths).toEqual([['token'], ['mirrors', 0, 'url'], ['mirrors', 1]]); // where `data` hides something
  });

  it('what is hidden whole for its name is one path', () => {
    const { data, secretPaths } = splitOptions(descriptor, { endpoint: 'https://a/x', extra: { auth: { url: 'https://me:hunter2pw@host/x' } } } as never);
    expect(data).toMatchObject({ extra: { auth: '[secret]' } });
    expect(secretPaths).toEqual([['token'], ['extra', 'auth']]);
  });

  it('ends soon, however the options hold each other', () => {
    let deep: unknown = { url: 'https://me:hunter2pw@host/x' };
    let chain: unknown = {};
    for (let i = 0; i < 28; i++) deep = { a: deep, b: deep };
    for (let i = 0; i < 5000; i++) chain = { chain };
    const ring: Record<string, unknown>[] = Array.from({ length: 12 }, () => ({}));
    for (const one of ring) ring.forEach((other, i) => (one[`to${i}`] = other));
    const from = performance.now();
    for (const extra of [deep, chain, ring]) splitOptions(descriptor, { endpoint: 'https://a/x', extra } as never);
    expect(performance.now() - from).toBeLessThan(2000);
  });

  it('a live option, which the app gives in code, is not among the secrets', () => {
    const live = withOptions('live', z.object({ client: z.custom<unknown>() }));
    const { live: paths, secretPaths, data } = splitOptions(live, { client: 'https://me:hunter2pw@host/x' });
    expect([paths, secretPaths, data]).toEqual([[['client']], [], {}]);
  });
});
