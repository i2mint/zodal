import { describe, it, expect } from 'vitest';
import { z } from 'zod';
import { readFileSync } from 'node:fs';
import { findCredentials } from '../src/credential-text.js';
import { isSecretName, holdsSecretName, unmarkedSecrets, redact, secretValues, scrubSecrets, REDACTED } from '../src/sensitivity.js';
import { holdsSecretPair, inspectSecrets, secretPaths, SchemaIntrospectionError, hasDefault } from '../src/schema-secrets.js';

const secret = z.string().meta({ sensitivity: 'secret' });

describe('isSecretName', () => {
  it.each(['apiKey', 'api_key', 'password', 'client_secret', 'refreshToken', 'secretAccessKey', 'accessKeyId', 'privateKey', 'appKey', 'subscriptionKey', 'Ocp-Apim-Subscription-Key', 'key'])(
    '%s is secret', (k) => expect(isSecretName(k)).toBe(true));
  it.each(['keyboard', 'tokenize', 'secretary', 'bucket', 'region', 'name',
    'authMode', 'authType', 'authDomain', 'authUrl', 'useAuth', 'tokenType', 'tokenUrl', 'tokenEndpoint', 'jwtAlgorithm',
    'cookieName', 'cookieDomain', 'passwordPolicy', 'secretName', 'secretRef', 'credentialsProvider', 'otpLength',
    'storageKey', 'sortKey', 'primaryKey', 'cacheKey', 'pinned', 'tokenizer'])('%s is not', (k) => expect(isSecretName(k)).toBe(false));
});

describe('secretPaths', () => {
  it('finds marked, nested, wrapped, collection, union and name-only secrets (the review scenarios)', () => {
    const s = z.object({
      bucket: z.string(),
      top: secret,
      nullableDefault: secret.nullable().default(null),
      auth: z.object({ apiKey: z.string() }),
      init: z.object({ headers: z.record(z.string(), secret) }).optional(),
      creds: z.array(z.object({ token: z.string() })),
      either: z.union([z.object({ kind: z.literal('a'), pin: secret }), z.object({ kind: z.literal('b') })]),
      piped: secret.transform((x) => x.trim()),
      lazyS: z.lazy(() => secret),
      password: z.string(),
      tuple: z.tuple([z.string(), secret]),
    });
    const got = secretPaths(s).map((p) => p.join('.')).sort();
    // `auth` is opened (its apiKey is the secret); `creds` is an array, kept whole.
    expect(got).toEqual([
      'auth.apiKey', 'creds', 'either.pin', 'init.headers.*', 'lazyS', 'nullableDefault',
      'password', 'piped', 'top', 'tuple.1',
    ]);
  });

  it('a top-level union of option objects or a refined object still reports secrets', () => {
    const u = z.discriminatedUnion('kind', [z.object({ kind: z.literal('k'), apiKey: z.string() }), z.object({ kind: z.literal('n') })]);
    expect(secretPaths(u).map((p) => p.join('.'))).toEqual(['apiKey']);
    const r = z.object({ token: z.string() }).refine(() => true);
    expect(secretPaths(r).map((p) => p.join('.'))).toEqual(['token']);
  });

  it('a whole-value secret is the empty path', () => {
    expect(secretPaths(secret)).toEqual([[]]);
  });

  it('fails closed on a schema it cannot inspect', () => {
    expect(() => secretPaths({ parse: () => 1 })).toThrow(SchemaIntrospectionError);
  });

  it('hasDefault sees a default through wrappers', () => {
    expect(hasDefault(secret.default('sk'))).toBe(true);
    expect(hasDefault(secret.optional())).toBe(false);
  });
});

describe('redact / secretValues / scrubSecrets', () => {
  const paths = [['account', 'apiKey'], ['list', '*', 'token'], ['init', 'headers', '*']];
  const value = { bucket: 'b', account: { apiKey: 'AKIA1234' }, list: [{ token: 'tok-1' }, { token: 'tok-2' }], init: { headers: { Authorization: 'Bearer zzz' } } };

  it('redacts every path, wildcards included, without touching the input', () => {
    const r = redact(value, paths);
    expect(r).toEqual({ bucket: 'b', account: { apiKey: REDACTED }, list: [{ token: REDACTED }, { token: REDACTED }], init: { headers: { Authorization: REDACTED } } });
    expect(value.account.apiKey).toBe('AKIA1234');
  });

  it('collects secret strings and scrubs them from text', () => {
    const vals = secretValues(value, paths);
    expect(vals.sort()).toEqual(['AKIA1234', 'Bearer zzz', 'tok-1', 'tok-2', 'zzz']);
    expect(scrubSecrets('bad key AKIA1234 for tok-1', vals)).toBe(`bad key ${REDACTED} for ${REDACTED}`);
  });

  it('a whole-value secret path redacts the whole value', () => {
    expect(redact('sk-live', [[]])).toBe(REDACTED);
  });
});

describe('round 2 of the leak hunt', () => {
  it('names: database URLs, plural tokens, short forms; not token budgets', () => {
    for (const k of ['databaseUrl', 'mongoUri', 'apiTokens', 'accessTokens', 'pwd', 'accountKey', 'passcode', 'otp', 'jwt', 'auth', 'creds']) expect(isSecretName(k), k).toBe(true);
    for (const k of ['maxTokens', 'tokenCount', 'tokenLimit', 'numTokens']) expect(isSecretName(k), k).toBe(false);
  });
  it('a secret record key makes the whole record secret', () => {
    expect(secretPaths(z.object({ q: z.record(z.string().meta({ sensitivity: 'secret' }), z.number()) })).map((p) => p.join('.'))).toEqual(['q']);
  });
  it('container defaults, tuple defaults and meta.default are found', async () => {
    const { inspectSecrets } = await import('../src/schema-secrets.js');
    const pub = (s: any) => inspectSecrets(s).published.map((p) => p.join('.'));
    expect(pub(z.object({ list: z.array(z.object({ token: z.string() })).default([{ token: 'sk-L' }]) }))).toEqual(['list.*.token']);
    expect(pub(z.object({ m: z.record(z.string(), z.object({ apiKey: z.string() })).default({ prod: { apiKey: 'sk-R' } }) }))).toEqual(['m.*.apiKey']);
    expect(pub(z.object({ t: z.tuple([z.string(), z.string().meta({ sensitivity: 'secret' })]).default(['a', 'sk-T']) }))).toEqual(['t.1']);
    expect(pub(z.object({ s: z.string().meta({ sensitivity: 'secret', default: 'sk-M' }) }))).toEqual(['s']);
    expect(pub(z.object({ maxTokens: z.number().default(1000) }))).toEqual([]);
  });
  it('Map values and header pairs; Headers-like objects; cycles terminate', () => {
    expect(secretValues({ h: new Map([['k', 'sk-MAP']]) }, [['h', '*']])).toContain('sk-MAP');
    expect(redact({ headers: [['Authorization', 'Bearer x'], ['Accept', 'json']] }, [])).toEqual({ headers: [['Authorization', REDACTED], ['Accept', 'json']] });
    class Headers2 { get() { return 'Bearer x'; } }
    expect(redact({ h: new Headers2() }, [])).toEqual({ h: REDACTED });
    const a: any = { name: 'n' }; a.x = a; a.y = a;
    const t0 = Date.now();
    expect(redact(a, []).x).toBe(REDACTED);
    expect(Date.now() - t0).toBeLessThan(500);
  });
});

describe('round 3: defaults and constants inside a secret are published', () => {
  it('nested defaults, unions, lazy, pipes, literal/enum constants', async () => {
    const { inspectSecrets } = await import('../src/schema-secrets.js');
    const pub = (s: any) => inspectSecrets(s).published.map((p) => p.join('.'));
    const S = 'sk-live-X';
    expect(pub(z.object({ credentials: z.object({ secretAccessKey: z.string().default(S) }) }))).toEqual(['credentials.secretAccessKey']);
    expect(pub(z.object({ conn: z.object({ k: z.string().default(S) }).meta({ sensitivity: 'secret' }) }))).toEqual(['conn']);
    expect(pub(z.object({ apiKey: z.union([z.string().default(S), z.number()]) }))).toEqual(['apiKey']);
    expect(pub(z.object({ apiKey: z.lazy(() => z.string().default(S)) }))).toEqual(['apiKey']);
    expect(pub(z.object({ apiKey: z.literal(S) }))).toEqual(['apiKey']);
    expect(pub(z.object({ apiKey: z.enum([S, 'other']) }))).toEqual(['apiKey']);
    expect(pub(z.object({ authMode: z.enum(['none', 'basic']).default('none'), tokenEndpoint: z.string().default('https://x/token') }))).toEqual([]);
  });
});

describe('round 4: the name rule, calibrated', () => {
  it.each([
    'authKey', 'basicAuth', 'authHeader', 'authHeaders', 'privateKeyPem', 'credentialsJson', 'secretKeyBase',
    'supabaseKey', 'hmacKey', 'openaiKey', 'anthropicKey', 'stripeKey', 'sharedKey', 'sslKey', 'tlsKey',
    'serviceAccountJson', 'githubPat', 'sasUrl', 'webhookUrl', 'presignedUrl', 'pgUrl', 'sessionToken',
    'stripeSecretKey', 'webhookSecret', 'signingSecret', 'serviceRoleKey', 'sasToken', 'bearerToken', 'idToken', 'keyPassword',
    'contentKey', 'mediaKey', 'uploadKey', 'downloadKey', 'stateKey', 'configKey', 'signedUrlKey', 'blobKey',
  ])('%s is secret', (k) => expect(isSecretName(k)).toBe(true));
  it.each([
    'withCredentials', 'useCredentials', 'useCookie', 'isPin', 'mapPin', 'nextPageToken', 'continuationToken', 'pageToken',
    'cancellationToken', 'promptTokens', 'completionTokens', 'inputTokens', 'outputTokens', 'partitionKey', 'idempotencyKey',
    'keyPrefix', 'publicKey', 'keyFile', 'passwordMinLength', 'tokenTtl', 'thumbnailKey', 'typeKey', 'routeKey',
  ])('%s is not', (k) => expect(isSecretName(k)).toBe(false));
  it('ordinary auth schemas are accepted; their secret leaves are found', async () => {
    const { inspectSecrets } = await import('../src/schema-secrets.js');
    const i1 = inspectSecrets(z.object({ credentials: z.object({ accessKeyId: z.string(), secretAccessKey: z.string(), region: z.string().default('us-east-1') }) }));
    expect(i1.published).toEqual([]);
    expect(i1.paths.map((p) => p.join('.')).sort()).toEqual(['credentials.accessKeyId', 'credentials.secretAccessKey']);
    const i2 = inspectSecrets(z.object({ auth: z.discriminatedUnion('type', [z.object({ type: z.literal('apiKey'), apiKey: z.string() }), z.object({ type: z.literal('none') })]) }));
    expect(i2.published).toEqual([]);
    expect(i2.paths.map((p) => p.join('.'))).toEqual(['auth.apiKey']);
    const i3 = inspectSecrets(z.object({ authorization: z.object({ scheme: z.enum(['Bearer', 'Basic']), value: z.string() }) }));
    expect(i3.published).toEqual([]);
    expect(i3.paths.map((p) => p.join('.'))).toEqual(['authorization']);
    // fail-closed: a secret-named container with no secret-looking member stays whole
    expect(secretPaths(z.object({ auth: z.object({ user: z.string(), pass: z.string() }) })).map((p) => p.join('.'))).toEqual(['auth']);
  });
});

describe('names a dependent could not rely on (#202)', () => {
  it.each(['privateKeyHint', 'privateKeyTitle', 'private_key.help', 'privateKeyFormat', 'privateKeyAlgorithm', 'private_key_type', 'privateKeyBits', 'privateKeysEnabled', 'privateKeyEncoding'])('%s only describes a private key', (name) => {
    expect(isSecretName(name)).toBe(false);
  });

  it.each(['privateKeyPath', 'ssh.privateKeyPath', 'private_key_file', 'sshPrivateKey', 'privateKeys', 'PRIVATE_KEY_PASSPHRASE',
    'connectionString', 'connection_string', 'dbConnectionString', 'CONNECTION_STRING', 'connectionStrings', 'ConnectionStrings', 'connStr', 'conn_string', 'jdbcUrl', 'connectionStringValue',
    'ConnectionStrings:Default', 'ConnectionStrings__DefaultConnection', 'connectionStrings.default', 'Jwt:Key', 'Db:Password'])(
    '%s is secret', (k) => expect(isSecretName(k)).toBe(true));
  it.each(['hasPrivateKey', 'usePrivateKey', 'isPrivate', 'private', 'publicKeyPath', 'keyPath', 'connection', 'connectionData',
    'connectionName', 'queryString', 'maxTokens', 'tokenCount'])('%s is not', (k) => expect(isSecretName(k)).toBe(false));

  it('@zodal/core/sensitivity loads no package: everything it imports, at any depth, is its own', () => {
    const seen = new Set<string>();
    const visit = (file: string) => {
      if (seen.has(file)) return;
      seen.add(file);
      const source = readFileSync(new URL(`../src/${file}`, import.meta.url), 'utf8');
      for (const [, from] of source.matchAll(/(?:^(?:import|export)\b[^;']*\bfrom |^import |\bimport\(|\brequire\()'([^']+)'/gm)) {
        expect(from, `${file} imports ${from}`).toMatch(/^\.\//);
        visit(from.slice(2).replace(/\.js$/, '.ts'));
      }
    };
    visit('sensitivity.ts');
    expect([...seen]).toEqual(['sensitivity.ts', 'credential-text.ts', 'value-paths.ts']);
  });

  it('scrubs a value as URLSearchParams writes it', () => {
    const value = "a b!c~(d)/e'";
    const query = new URLSearchParams({ key: value }).toString();
    expect(scrubSecrets(`GET /?${query}`, [value])).toBe(`GET /?key=${REDACTED}`);
  });
});

describe('names that are paths (#210)', () => {
  it.each(['use:apiKey', 'use.apiKey', 'allow/token', 'has__password', ' use:apiKey', 'useStripe.apiKey', 'use-proxy.password', 'useProxy/token', 'IS_PROD__API_KEY', '/use/apiKey', '_use:apiKey', 'ConnectionString:Default', 'ConnectionString__Default', 'CONNECTION_STRING__MAIN', 'conn-string.main'])(
    '%s is secret', (k) => expect(isSecretName(k)).toBe(true));
  it.each(['useApiKey', 'use_api_key', 'use-api-key', 'withCredentials', 'has token', 'use:cache', 'is:active', 'has/x', '_useApiKey', 'useApiKey_', '/useApiKey', 'connectionString.help', 'form.connectionString.title', 'connectionStringName', 'ConnectionString:Length'])(
    '%s is not', (k) => expect(isSecretName(k)).toBe(false));
});

describe('holdsSecretName', () => {
  it('finds a value under a secret-looking name, at any depth', () => {
    for (const v of [{ openaiApiKey: 'sk' }, { a: [{ token: 'x' }] }, new Map([['apiKey', 'x']]), { h: [['Authorization', 'Bearer x']] }, { pin: 1234 }, { credentials: { user: 'u' } }, new Set([{ password: 'x' }]), new Set([['token', 'x']])]) {
      expect(holdsSecretName(v), JSON.stringify(v)).toBe(true);
    }
  });
  it('not an ordinary value, an empty secret, a flag, or a name declared public', () => {
    for (const v of [undefined, null, 'apiKey', 3, [], ['apiKey'], ['a', 'token'], ['password', 'otp'], new Set(['password', 'otp']), { sort: ['key', 'asc'] }, new Uint8Array(9), { maxTokens: 5 }, { apiKey: '' }, { apiKey: null }, { useApiKey: 'x' }, { token: false }]) {
      expect(holdsSecretName(v), JSON.stringify(v)).toBe(false);
    }
    expect(holdsSecretName({ init: { credentials: 'include' } }, [['init', 'credentials']])).toBe(false);
    expect(holdsSecretName({ init: { credentials: 'include' }, credentials: 'x' }, [['init', 'credentials']])).toBe(true);
  });
  it('ends on a cycle and on shared objects, and does not vouch for what is too deep', () => {
    const cycle: any = { name: 'n' };
    cycle.self = cycle;
    expect(holdsSecretName(cycle)).toBe(false);
    expect(holdsSecretName(cycle, [['self', 'self', 'apiKey']])).toBe(false);
    let wide: any = {};
    for (let i = 0; i < 30; i++) wide = { a: wide, b: wide };
    expect(holdsSecretName(wide)).toBe(false);
    expect(holdsSecretName(wide, Array.from({ length: 24 }, (_, i) => [...Array(i).fill('*'), 'key']))).toBe(false);
    let deep: any = {};
    for (let i = 0; i < 40; i++) deep = { deep };
    expect(holdsSecretName(deep)).toBe(true);
    expect(holdsSecretName({ get x() { throw new Error('no'); } })).toBe(true);
    expect(holdsSecretName(new Map([[Object.create(null), 'x']]), [['a']])).toBe(false);
  });
});

describe('a record whose values are marked public (#210)', () => {
  const open = z.record(z.string(), z.number().meta({ sensitivity: 'public' }));
  const texts = z.record(z.string(), z.string());
  const shown = (schema: z.ZodType, value: unknown) => {
    const { paths, publicPaths } = inspectSecrets(schema);
    return redact(value, paths, publicPaths);
  };

  it('its keys are ordinary names; a secret inside a value stays one', () => {
    expect(shown(z.object({ widths: open }), { widths: { key: 120 } })).toEqual({ widths: { key: 120 } });
    expect(shown(z.looseObject({ widths: open, other: z.string() }), { widths: { key: 120 }, apiKey: 'x' })).toEqual({ widths: { key: 120 }, apiKey: REDACTED });
    expect(shown(z.object({ widths: z.union([open, z.string(), z.null()]).optional() }), { widths: { key: 120 } })).toEqual({ widths: { key: 120 } });
    expect(shown(z.object({ widths: z.preprocess((v) => v, open) }), { widths: { key: 120 } })).toEqual({ widths: { key: 120 } });
    const nested = z.record(z.string(), z.object({ label: z.string(), pw: z.string().meta({ sensitivity: 'secret' }) }).meta({ sensitivity: 'public' }));
    expect(shown(nested, { key: { label: 'a', pw: 'b' } })).toEqual({ key: { label: 'a', pw: REDACTED } });
  });

  it.each<[string, z.ZodType]>([
    ['a field with a secret name', z.object({ apiKey: z.string(), at: open })],
    ['a record', z.record(z.string(), open)],
    ['a record of objects', z.record(z.string(), z.object({ at: open }))],
    ['a list of objects with a token', z.object({ at: z.array(z.object({ token: z.string(), at: open })) })],
    ['a catchall', z.object({ a: z.string().optional() }).catchall(open)],
    ['a strict option of a union', z.union([z.object({ at: open }), z.strictObject({ k: z.string() })])],
  ])('works beside or inside %s', (_what, schema) => {
    const value = (schema as any)._zod.def.shape?.at?._zod.def.type === 'array' ? { at: [{ token: 't', at: { key: 120 } }] } : { at: _what === 'a record of objects' ? { at: { key: 120 } } : { key: 120 } };
    expect(JSON.stringify(shown(schema, value))).toContain('{"key":120}');
  });

  it.each<[string, z.ZodType, unknown]>([
    ['keys a loose record lets through', z.looseRecord(z.string().regex(/^w_/), z.number().meta({ sensitivity: 'public' })), { w_a: 1, password: 'x' }],
    ['keys an object lets through', z.union([open, z.object({ name: z.string() })]), { name: 'n', password: 'x' }],
    ['a field another option lets through', z.union([z.object({ e: open }), z.object({ k: z.string() })]), { k: 'k', e: { password: 'x' } }],
    ['a tuple beside an object with a number for a name', z.union([z.tuple([open]), z.object({ '0': texts })]), { '0': { password: 'x' } }],
    ['another record', z.object({ extra: z.union([open, texts]) }), { extra: { openaiApiKey: 'x' } }],
    ['a loose object', z.object({ extra: z.union([open, z.looseObject({})]) }), { extra: { openaiApiKey: 'x' } }],
    ['the other side of an intersection', z.object({ extra: z.intersection(open, z.looseObject({ name: z.string() })) }), { extra: { openaiApiKey: 'x' } }],
    ['anything', z.object({ extra: z.union([open, z.unknown()]) }), { extra: { openaiApiKey: 'x' } }],
    ['a variant with the same field', z.discriminatedUnion('kind', [z.object({ kind: z.literal('a'), extra: open }), z.object({ kind: z.literal('b'), extra: texts })]), { kind: 'b', extra: { openaiApiKey: 'x' } }],
    ['a variant that allows any field', z.union([z.object({ extra: open }), z.looseObject({ kind: z.string() })]), { kind: 'b', extra: { openaiApiKey: 'x' } }],
    ['a list beside a tuple', z.union([z.array(open), z.tuple([texts])]), [{ openaiApiKey: 'x' }]],
  ])('does not vouch for %s in its place', (_what, schema, value) => {
    expect(JSON.stringify(shown(schema, value))).not.toContain('"x"');
  });

  it('nor for a group of fields under a secret name', () => {
    const schema = z.object({ extra: z.union([open, z.object({ credentials: z.object({ user: z.string(), password: z.string() }) })]) });
    expect(shown(schema, { extra: { credentials: { user: 'u', password: 'p' } } })).toEqual({ extra: { credentials: REDACTED } });
  });
});

describe('a field marked public vouches for its own name only (#230)', () => {
  const open = z.object({ password: z.string().meta({ sensitivity: 'public' }), n: z.number().optional() });
  const field = z.string().meta({ sensitivity: 'public' });
  const shown = (schema: z.ZodType, value: unknown) => {
    const { paths, publicPaths } = inspectSecrets(schema);
    return redact(value, paths, publicPaths);
  };

  it.each<[string, z.ZodType]>([
    ['a record', z.union([open, z.record(z.string(), z.string())])],
    ['a record, the other way round', z.union([z.record(z.string(), z.string()), open])],
    ['a loose object', z.union([open, z.looseObject({ k: z.string() })])],
    ['a catchall', z.union([open, z.object({ k: z.string() }).catchall(z.string())])],
    ['anything', z.union([open, z.unknown()])],
    ['the other side of an intersection', z.intersection(open, z.record(z.string(), z.any()))],
    ['the same name, not marked', z.union([open, z.object({ password: z.string() })])],
    ['a record whose keys catch any name', z.union([open, z.record(z.number().catch(0), z.string())])],
    ['a record of that name', z.union([open, z.record(z.enum(['password', 'b']), z.string())])],
  ])('not for %s that may hold it', (_what, schema) => {
    expect(shown(schema, { password: 'x' })).toEqual({ password: REDACTED });
    expect(shown(z.object({ at: schema }), { at: { password: 'x' } })).toEqual({ at: { password: REDACTED } });
  });

  it.each<[string, z.ZodType]>([
    ['alone', open],
    ['optional', open.optional()],
    ['beside a secret of another name', z.object({ password: field, apiKey: z.string() })],
    ['with a catchall of its own', z.object({ password: field }).catchall(z.string())],
    ['loose', z.looseObject({ password: field })],
    ['in every option', z.union([open, z.strictObject({ password: field })])],
    ['beside an option that has another secret', z.union([open, z.object({ token: z.string() })])],
    ['beside an option that drops it', z.union([open, z.object({ k: z.string() })])],
    ['beside a text', z.union([open, z.string(), z.null()])],
    ['beside records of other names, in other words', z.union([open, z.record(z.union([z.literal('a'), z.literal('b')]), z.string()), z.record(z.enum(['c']).readonly(), z.string()), z.record(z.number(), z.string())])],
    ['beside a record of other names', z.union([open, z.record(z.enum(['a', 'b']), z.string()), z.record(z.literal('c'), z.string())])],
  ])('still for itself, %s', (_what, schema) => {
    expect(shown(schema, { password: 'x' })).toEqual({ password: 'x' });
    expect(shown(z.object({ at: z.array(schema) }), { at: [{ password: 'x' }] })).toEqual({ at: [{ password: 'x' }] });
  });
});

describe('a value that is one [name, value] pair (#243)', () => {
  const pair = z.tuple([z.string(), z.string()]);
  const isPublic = { sensitivity: 'public' } as const;

  it.each<[string, z.ZodType, unknown]>([
    ['alone', pair, ['Authorization', 'Bearer x']],
    ['in wrappers', pair.default(['x', 'y']).optional(), ['x-api-key', 'x']],
    ['in an object', z.object({ req: z.object({ header: pair }) }), { req: { header: ['token', 'x'] } }],
    ['in a record, a union and a tuple', z.record(z.string(), z.union([z.string(), z.tuple([pair, z.number()])])), { a: [['password', 'x'], 1] }],
    ['with a rest, or an optional third', z.tuple([z.string()], z.string()), ['Authorization', 'x']],
    ['of any second item', z.tuple([z.string(), z.unknown().nullable()]), ['Authorization', 'x']],
    ['of a text or a number', z.tuple([z.string(), z.union([z.number(), z.string()]).optional()]), ['Authorization', 'x']],
    ['of a text with a pattern', z.tuple([z.string(), z.templateLiteral(['Bearer ', z.string()])]), ['Authorization', 'Bearer x']],
    ['that looks like a sort', pair, ['password', 'asc-live-1']],
    ['named key', pair, ['key', 'invented-1']],
    ['with a third item left open', z.tuple([z.string(), z.string(), z.string().optional()]), ['token', 'x', undefined]],
    ['of a text made by a transform', z.tuple([z.string(), z.string().transform((s) => s.trim())]), ['token', 'x']],
    ['in a lazy schema', z.lazy(() => pair), ['Authorization', 'x']],
    ['with a lazy second item', z.tuple([z.string(), z.lazy(() => z.string())]), ['Authorization', 'x']],
    ['made by a preprocess', z.preprocess((v) => v, pair), ['Authorization', 'x']],
    ['made by a codec', z.codec(z.string(), pair, { decode: (s) => s.split(':') as [string, string], encode: (p) => p.join(':') }), ['Authorization', 'x']],
    ['in a catchall', z.object({}).catchall(pair), { a: ['Authorization', 'x'] }],
    ['in an object that is marked public', z.object({ a: pair }).meta(isPublic), { a: ['Authorization', 'x'] }],
    ['in a list that is marked public', z.array(pair).meta(isPublic), [['Authorization', 'x']]],
  ])('is found %s', (_what, schema, value) => {
    expect(holdsSecretPair(schema, value)).toBe(true);
    // It says nothing of other values: the field is no secret, and can be edited.
    expect(inspectSecrets(z.object({ at: (schema as any).default(value) }))).toMatchObject({ paths: [], published: [] });
  });

  it.each<[string, z.ZodType, unknown]>([
    ['a sort', pair, ['key', 'asc']],
    ['a sort by a secret name', pair, ['token', 'desc nulls last']],
    ['a sort by number', z.tuple([z.string(), z.number()]), ['token', -1]],
    ['two column names', pair, ['key', 'value']],
    ['two choices, written as literals', z.tuple([z.string(), z.union([z.literal('up'), z.literal('down')])]), ['token', 'up']],
    ['two choices', z.tuple([z.enum(['token', 'cookie']), z.enum(['token', 'cookie'])]), ['token', 'cookie']],
    ['an ordinary header', pair, ['Accept', 'text/html']],
    ['no value', pair, ['Authorization', '']],
    ['three items', z.tuple([z.string(), z.string(), z.string()]), ['token', 'b', 'c']],
    ['two choices behind a preprocess', z.tuple([z.string(), z.preprocess((v) => v, z.enum(['up', 'down']))]), ['token', 'up']],
    ['two choices after a pipe', z.tuple([z.string(), z.string().toLowerCase().pipe(z.enum(['up', 'down']))]), ['token', 'up']],
    ['a choice or a list', z.tuple([z.string(), z.union([z.enum(['up', 'down']), z.array(z.string())])]), ['token', 'up']],
    ['a list of texts', z.array(z.string()), ['token', 'cookie']],
    ['something odd', z.tuple([z.string(), z.any()]), ['token', Object.create(null)]],
    ['marked public outside the default', pair.default(['Authorization', 'none']).optional().meta(isPublic), ['Authorization', 'none']],
    ['marked public inside it', pair.meta(isPublic).default(['Authorization', 'none']), ['Authorization', 'none']],
    ['with its second item marked public', z.tuple([z.string(), z.string().meta(isPublic)]), ['Authorization', 'none']],
  ])('is not %s', (_what, schema, value) => expect(holdsSecretPair(schema, value)).toBe(false));
});

it('a pair is looked for in shared, cyclic and unreadable values, in no time (#243)', () => {
  type Nested = Nested[] | string;
  const nested: z.ZodType<Nested> = z.lazy(() => z.union([z.string(), z.array(nested)]));
  let shared: Nested = [];
  for (let i = 0; i < 40; i++) shared = [shared, shared];
  const cyclic: Nested[] = [];
  cyclic.push(cyclic, cyclic);
  const started = performance.now();
  expect(holdsSecretPair(nested, shared)).toBe(false);
  expect(holdsSecretPair(nested, cyclic)).toBe(false);
  expect(performance.now() - started).toBeLessThan(1000);
  expect(holdsSecretPair(z.object({ a: z.string() }), { get a() { throw new Error('no'); } })).toBe(true);
  const onlyItself: z.ZodType = z.lazy(() => z.union([z.literal('a'), onlyItself]));
  expect(holdsSecretPair(z.tuple([z.string(), onlyItself]), ['token', 'a'])).toBe(false);
});

it('a very long name is read in no time (#230)', () => {
  for (const name of ['A'.repeat(200_000), 'data.'.repeat(40_000), 'aB'.repeat(100_000), `${'A'.repeat(200_000)}Key`]) {
    const started = performance.now();
    isSecretName(name);
    expect(performance.now() - started, name.slice(0, 9)).toBeLessThan(1000);
  }
  for (const [name, is] of [['HTTPToken', true], ['myAPIKey', true], ['XMLHTTPRequest', false], ['AWSSecretAccessKeyJSON', true], ['ABKey', true]] as const) expect(isSecretName(name), name).toBe(is);
});

it('a name with a very long run of separators is read in no time', () => {
  const started = performance.now();
  isSecretName(`use${':'.repeat(100_000)}b`);
  expect(performance.now() - started).toBeLessThan(1000);
});

describe('names in one word, as a Headers gives them (#243)', () => {
  it('the usual ones are secret', () => {
    for (const k of ['apikey', 'x-apikey', 'accesstoken', 'x-authtoken', 'refreshtoken', 'secretkey', 'clientsecret', 'servicerolekey', 'accesskeyid']) {
      expect(isSecretName(k), k).toBe(true);
    }
    for (const k of [...new Headers({ apiKey: 'x', accessToken: 'y' }).keys()]) expect(isSecretName(k), k).toBe(true);
  });
  it('words that only end alike are not', () => {
    for (const k of ['monkey', 'turkey', 'hotkey', 'publickey', 'sortkey', 'primarykey', 'pagetoken', 'maxtokens', 'keyboard', 'broken', 'hasapikey']) {
      expect(isSecretName(k), k).toBe(false);
    }
  });
});

describe('a { name, value } object is one header (#243)', () => {
  it('its value is hidden when its name is secret, and only then', () => {
    expect(redact([{ name: 'Authorization', value: 'x' }, { key: 'token', value: 'y' }, { name: 'Accept', value: 'json' }], []))
      .toEqual([{ name: 'Authorization', value: REDACTED }, { key: REDACTED, value: REDACTED }, { name: 'Accept', value: 'json' }]);
    expect(holdsSecretName([{ name: 'Authorization', value: 'x' }])).toBe(true);
    expect(holdsSecretName([{ name: 'Accept', value: 'json' }, { name: 'token' }, { name: 'token', value: '' }])).toBe(false);
  });
  it('goes by its name or its key; a record with other fields is no header', () => {
    for (const v of [{ name: 'token', value: 1 }, { key: 'x-token', value: 1, enabled: true }, { key: 'Authorization', name: 'auth header 1', value: 1 }]) expect(redact(v, []).value, JSON.stringify(v)).toBe(REDACTED);
    // `redact` and `holdsSecretName` agree on one whose value is declared public.
    expect(redact({ name: 'token', value: 'x' }, [], [['value']])).toEqual({ name: 'token', value: 'x' });
    expect(holdsSecretName({ name: 'token', value: 'x' }, [['value']])).toBe(false);
    expect(holdsSecretName({ name: 'token', value: 'x' })).toBe(true);
    for (const v of [{ name: 'a', value: 1 }, { name: 3, value: 1 }, { id: 1, name: 'Cookie', value: 3 }]) expect(redact(v, []), JSON.stringify(v)).toEqual(v);
  });
});

describe('unmarkedSecrets (#243)', () => {
  it('gives what is under a secret name and the credentials of a URL, wherever they are', () => {
    const url = 'https://me:pa55@h/x';
    for (const v of [{ a: [{ token: 'pa55' }] }, new Map([['token', 'pa55']]), new Set([['token', 'pa55']]), new Headers({ apiKey: 'pa55' }), [{ name: 'token', value: 'pa55' }], { a: url }, [new URL(url)], new URLSearchParams({ next: url })]) {
      expect([...unmarkedSecrets(v)], String(v)).toContain('pa55');
      expect([...unmarkedSecrets(v, { plainOnly: true })], String(v)).toContain('pa55');
    }
  });
  it('gives the password of a URL object of any length', () => {
    const url = new URL(`https://me:p%40ss@h/?q=${'x'.repeat(21_000)}`);
    expect([...unmarkedSecrets({ url })]).toEqual(expect.arrayContaining(['p%40ss', 'p@ss']));
    expect(secretValues({ url }, [['url']])).toEqual(expect.arrayContaining(['p%40ss', 'p@ss']));
  });
  it('enters a class instance only when asked to', () => {
    class Client { token = 'pa55'; }
    expect([...unmarkedSecrets({ client: new Client() }, { plainOnly: true })]).toEqual([]);
    expect([...unmarkedSecrets({ client: new Client() })]).toEqual(['pa55']);
  });
});

describe('credentials inside a text (#243)', () => {
  const credentialsIn = (text: string, { isSecret = false } = {}) => findCredentials(text, { isSecretName, isSecret });
  const TOKEN = 'ghp_0123456789abcdef';
  it('in any text: the password of a URL, a user name as long as a token, a query value with a secret name', () => {
    const cases: [string, string[]][] = [
      ['https://me:pa55@h/x', ['pa55']],
      ['postgres://me:p%40ss@h:5432/x', ['p%40ss', 'p@ss']],
      ['mongodb://me:pa55@h1:27017,h2:27017/x', ['pa55']],
      ['jdbc:postgresql://h/x?user=me&password=pa55', ['pa55']],
      ['postgres://me:pa/ss#1@h/x', ['pa/ss#1']],
      ['postgres://me:pa/ss@1@h/x', ['pa/ss@1']],
      ['https://me:p@s&w@h/x', ['p@s&w', 'p%40s&w']],
      ['https:me:pa55@h/x', ['pa55']],
      ['nats://a:pw11@h1,nats://b:pw22@h2', ['pw11', 'pw22']],
      ['jdbc:sqlserver://h;user=me;password=pa55', ['pa55']],
      ['https://me:100%p%40ss@h', ['100%p@ss']],
      [`https://${TOKEN}@h/x`, [TOKEN]],
      [`https://${TOKEN}:x-oauth-basic@h/x`, ['x-oauth-basic', TOKEN]],
      ['https://h/x?limit=10&api_key=a+bc', ['a+bc', 'a bc']],
      ['https://h/x?se=2026&sig=abc%3D', ['abc%3D', 'abc=']],
      ['https://h/cb#access_token=abcd', ['abcd']],
      ['https://h/x?key=abc123def456', ['abc123def456']],
    ];
    for (const [text, found] of cases) expect(credentialsIn(text), text).toEqual(expect.arrayContaining(found));
    expect(credentialsIn('https://me:pa55@h/x')).toEqual(['pa55']);
  });
  it('an ordinary text or URL has none', () => {
    for (const text of ['', 'a@b.c', 'password=x', 'https://h:8080/x@y?limit=1000', 'https://git@h/x', 'https://h/x?key=name&auth=true', 'https://h/x?key=users/1.json&tokens=100', 'https://h/x?key=2024', 'http://[::1]:8080/a@b', 'mongodb://h1:27017,h2:27017/x?u=a@b', 'see https://me:pa55@h', 'Bearer x', '://', 'https://']) {
      expect(credentialsIn(text), text).toEqual([]);
    }
  });
  it('in a text that is itself secret, also a connection string, a scheme, and long query values', () => {
    const cases: [string, string[]][] = [
      ['Bearer sk-1', ['sk-1']],
      [`Basic ${btoa('me:pa55')}`, [btoa('me:pa55'), 'me:pa55', 'pa55']],
      ['Token token=abc', ['abc']],
      ['Server=h;User Id=me;Password="p;w";Encrypt=true', ['p;w']],
      ["host=h user=me password='p w'", ['p w']],
      ["Server=h;Password=it's;Database=d", ["it's"]],
      ['AccountName=n;AccountKey=abc==;EndpointSuffix=s', ['abc==']],
      ['Uid=me;Pwd={pa;55};', ['pa;55']],
      ['host = h password = pa55 user = me', ['pa55']],
      ["host=h password='pa;5\\'5' user=me", ["pa;5'5"]],
      ['Server=h;Password="p""w"', ['p"w']],
      ['h:6380,password=pa55,ssl=True', ['pa55']],
      ['me:pa55@tcp(h:3306)/db', ['pa55']],
      ['jdbc:oracle:thin:me/pa55@//h:1521/x', ['pa55']],
      ['postgres://me:2024#pa55@h/x', ['2024#pa55']],
      ['SharedAccessSignature=sv=1&sig=pa55', ['pa55']],
      ['SSWS abc-1', ['abc-1']],
      ['https://h/x?key=abcdef#top', ['abcdef']],
      ['postgres://me:pq@a?ssw@h/x', ['pq@a?ssw']],
      ['Authorization: Bearer pa55', ['pa55']],
      ['postgres://me:pa?ss@h/x', ['pa?ss']],
      ['me:pa55@h:5432/x?email=a@b', ['pa55']],
      ['me/pa55@h:1521/x', ['pa55']],
      [`Basic ${btoa('me:p\u00c3\u00a4ss')}`, ['p\u00e4ss']],
      ['https://h/x?mode=on&ticket=0123456789abcdef', ['0123456789abcdef']],
    ];
    for (const [text, found] of cases) expect(credentialsIn(text, { isSecret: true }), text).toEqual(expect.arrayContaining(found));
    for (const text of ['https://h/x?mode=on', 'postgres://postgres@h/app?application_name=accounts-app', 'mongodb+srv://admin@h/app?w=majority', 'Server=h;Trusted_Auth=yes']) {
      expect(credentialsIn(text, { isSecret: true }), text).toEqual([]);
    }
    expect(credentialsIn('correct horse battery', { isSecret: true })).toEqual([]);
    expect(credentialsIn('no secret here: a = b', { isSecret: true })).toEqual([]);
  });
  it('finds each of many credentials', () => {
    const values = Array.from({ length: 60 }, (_, n) => `Ab+${n}cret%2Bz==`);
    for (const line of [(v: string, n: number) => `S${n}_API_KEY=${v}`, (v: string, n: number) => `S${n}_API_KEY="${v}"`]) {
      expect(credentialsIn(values.map(line).join('\n'), { isSecret: true })).toEqual(expect.arrayContaining(values));
    }
    expect(credentialsIn(values.map((v, n) => `redis://u:${v}@h${n}`).join(','))).toEqual(expect.arrayContaining(values));
  });
  // The longest text that is searched, and one that is not.
  it('ends soon, whatever the text', { timeout: 60_000 }, () => {
    for (const n of [20_000, 200_000]) {
      for (const part of ['a', 'A', 'a:', ' ', '=', "='", 'key=', 'key="', 'a;', ':1', '&a=b', '@', ',a', '%41', 'data.', 'pwd=a%41 ', 'sig=a&', "pwd=''"]) {
        for (const start of ['', 'http://me:']) {
          const text = (start + part.repeat(n)).slice(0, n - 2) + '=x';
          const from = performance.now();
          scrubSecrets(text, credentialsIn(text, { isSecret: true }));
          expect(performance.now() - from, `${start}${part} x ${n}`).toBeLessThan(1000);
        }
      }
    }
  });
});

describe('redact hides the credentials of a URL where they stand (#254)', () => {
  it.each([
    ['https://me:hunter2pw@host/x', 'https://me:[secret]@host/x'],
    ['postgres://postgres:host@host.example/postgres', 'postgres://postgres:[secret]@host.example/postgres'], // a password that is a word of the rest
    ['https://me:p@ssw0rd@host/x', 'https://me:[secret]@host/x'],
    ['https://me:pa/ssw0rd@host/x', 'https://me:[secret]@host/x'],
    ['https://me:p@ss/w0rd@host/x', '[secret]'], // `ss` may be the host
    ['https://ghp_0123456789abcdef@host/x', 'https://[secret]@host/x'],
    ['https://ghp_0123456789abcdef:x-oauth-basic@host/x', 'https://[secret]@host/x'],
    ['https://host/x?page=2&api_key=abc123&sort=asc#top', 'https://host/x?page=2&api_key=[secret]&sort=asc#top'],
    ['https://host/x#access_token=abc123', 'https://host/x#access_token=[secret]'],
    ['redis://:pw1234@h1:6379, redis://:pw5678@h2:6379', 'redis://:[secret]@h1:6379, redis://:[secret]@h2:6379'],
    ['jdbc:postgresql://me:pw1234@host/x', 'jdbc:postgresql://me:[secret]@host/x'],
    // A credential that overlaps another one, or a port that reads as a password.
    ['jdbc:sqlserver://db.example:1433;user=sa;password=P@ssw0rd', 'jdbc:sqlserver://db.example:[secret]'],
    ['jdbc:sqlserver://db.example;user=sa;password=P@ssw0rd', 'jdbc:sqlserver://[secret]'],
    ['https://me:hunter2pw@host/#access_token=ab12@cdef34', '[secret]'], // `host` or `cdef34`?
    ['https:///me:hunter2pw@h1,h2;password=abcd1234', '[secret]'],
    ['https://me:hunter2pw@registry.example/@scope/pkg', '[secret]'], // which of the two is the host?
    ['https:me:pw1234@host/x', '[secret]'], // no `//`, which a URL class still reads: it cannot be placed
    ['https:me:hunter2pw@h1, https://me:hunter2pw@h2', '[secret]'], // nor when the same password stands where it can
    ['https:///me:hunter2pw@h1/?password=hunter2pw', '[secret]'],
    ['https://me:hunter2pw@host/x?backup=hunter2pw', '[secret]'],
    ['https://me:hunter2.pw@host/x?backup=hunter2.pw', '[secret]'],
    ['https://me:12345678@host/x?backup=12345678', '[secret]'],
    ['https://me:correcthorsebattery@host/x?backup=correcthorsebattery', '[secret]'],
    ['https://me:pa%2fss12@host/x?backup=pa%2Fss12', '[secret]'],
    ['https://me:5432@host:5432/x', 'https://me:[secret]@host:5432/x'],
    ['https://host/x?tokens=100;page=2&x=1', 'https://host/x?tokens=100;page=2&x=1'],
    ['postgres://postgres:postgres@db.example/app', 'postgres://postgres:[secret]@db.example/app'],
    // A `;` or a `?` that belongs to the value.
    ['https://host/x?api_key=abcd1234;efgh5678&sort=asc', 'https://host/x?api_key=[secret]&sort=asc'],
    ['https://host/x?api_key=ab?cdefgh5678', 'https://host/x?api_key=[secret]'],
    ['jdbc:sqlserver://db.example;user=sa;password={ab;c}}d;efgh5678};encrypt=true', 'jdbc:sqlserver://db.example;user=sa;password=[secret];encrypt=true'],
    ['jdbc:sqlserver://db.example;password=abcd1234;encrypt=true', 'jdbc:sqlserver://db.example;password=[secret];encrypt=true'],
  ])('%s', (text, shown) => {
    expect(redact(text, [])).toBe(shown);
    expect(redact({ a: [{ endpoint: text }] }, [])).toEqual({ a: [{ endpoint: shown }] });
    expect(redact(shown, [])).toBe(shown); // once more changes nothing
  });

  it('hides a password whatever stands around it', () => {
    const parts = ['me', ':', '@', '/', '#', '?', ';', '&', 'a=b', 'password=', 'host', ',', 'http://', '1433', ' '];
    let seed = 7;
    const next = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    for (let run = 0; run < 3000; run++) {
      const some = () => Array.from({ length: next(5) }, () => parts[next(parts.length)]).join('');
      const start = ['https://', 'https://', 'https:', 'https:/'][next(4)];
      const password = `Zq9${next(2) ? '@' : ''}Xw7`;
      const url = `${start}${some()}${next(2) ? 'me:' : '?password='}${password}${some()}@host${some()}`;
      const isAgain = next(4) === 0; // the same password, once more in a place where it is found
      const text = isAgain ? `${url}, https://me:${password}@h2` : url;
      const find = (within: string) => findCredentials(within, { isSecretName, isSecret: false });
      const shown = redact(text, []);
      if (!find(text).length) expect(shown).toBe(text);
      if (isAgain) expect(shown, text).not.toContain(password);
      for (const mark of ['Zq9', 'Xw7']) if (find(url).some((value) => value.includes(mark))) expect(shown, text).not.toContain(mark);
      expect(find(shown).filter((value) => !/(\[|%5B)secret/.test(value)), text).toEqual([]);
    }
  });

  it('ends soon, whatever the text', { timeout: 60_000 }, () => {
    for (const part of [';pwd=abcd', '?pwd=abcd', ';pwd={ab', '&pwd=abcd', ',https://a:pw12@h', '@']) {
      for (const start of ['https://h/?a=b', 'https://h', 'https://me:']) {
        const text = (start + part.repeat(20_000)).slice(0, 19_998) + '}@';
        const from = performance.now();
        redact(text, []);
        expect(performance.now() - from, `${start}${part}`).toBeLessThan(2000);
      }
    }
  });

  it('leaves what holds none, and what is declared public', () => {
    for (const text of ['https://host/x', 'https://me@host/x', 'me@example.org', 'https://host:80/me@home', 'https://host/x?key=name&tokens=100', 'https://host/x?max_tokens=100000&auth=true;sort=asc', 'https://Дима@host/x', 'http://localhost:3000 contact: joe@example.org', 'a: b', '']) expect(redact({ text }, [])).toEqual({ text });
    const demo = 'https://demo:demo@host/x';
    expect(redact({ demo, list: [demo] }, [], [['demo'], ['list', '*']])).toEqual({ demo, list: [demo] });
  });
});
