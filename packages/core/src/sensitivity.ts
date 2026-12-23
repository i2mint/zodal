/**
 * Which names and values are secret, without a schema: `isSecretName` judges a key, and `redact`,
 * `secretValues` and `scrubSecrets` take the secrets out of data and text. Which parts of a *schema*
 * hold secrets is `schema-secrets.ts`.
 *
 * Also published as `@zodal/core/sensitivity`, for code that must not load Zod: neither this module
 * nor what it imports (`value-paths.ts`, `credential-text.ts`) does.
 *
 * {@link redact} never writes into the caller's value: it copies what it walks,
 * and a value it cannot copy safely on the way to a secret (a class instance, a
 * Map, a Set) is replaced whole.
 */

import { decoded, findCredentials, hideCredentials } from './credential-text.js';
import { MAX_DEPTH, childrenOf, valuesAt, type SecretPath } from './value-paths.js';

export type { SecretPath } from './value-paths.js';

// How a key is judged (on its de-camelCased, separator-normalized words):
// 1. A flag is never a secret: `withCredentials`, `useCookie`, `isPin`, `hasToken`. Not in a
//    name that is a path (`use:apiKey`, `useProxy.password`): a flag word says nothing of what follows
//    its own segment.
// 2. A private key is, whatever follows it (`privateKeyPath`: where it is, or often the key itself),
//    except a word that only describes it (`privateKeyFormat`, `privateKeyAlgorithm`). So are named
//    connection strings (.NET's `ConnectionStrings:Default`, `ConnectionStrings__Default`, and the
//    singular where a separator ends the segment).
// 3. Format suffixes are dropped first: `privateKeyPem`, `credentialsJson`, `authHeader`
//    (unless the name with its suffix names a secret: `connectionString`).
// 4. `...key` is secret unless a non-secret qualifier precedes it (sortKey,
//    storageKey, publicKey...); unknown vendors fail closed (supabaseKey, hmacKey).
// 5. `...token` is secret unless it is a pagination cursor or an LLM token count.
// 6. Otherwise the last words must name a secret (password, clientSecret,
//    databaseUrl, basicAuth...), or the whole key is a short secret word. `Headers` lowercases its
//    names, so the usual `...Key` and `...Token` are known in one word too (`apikey`, `x-authtoken`).
const FLAG_PREFIX = new Set(['with', 'use', 'uses', 'is', 'has', 'enable', 'enabled', 'require', 'requires', 'allow', 'should', 'can', 'include', 'needs']);
const FORMAT_SUFFIX = new Set(['pem', 'json', 'header', 'headers', 'base', 'b64', 'base64', 'value', 'string', 'der', 'hex', 'raw', 'data', 'text', 'env']);
const NON_SECRET_KEY_QUALIFIER = new Set([
  'sort', 'partition', 'cache', 'storage', 'idempotency', 'primary', 'foreign', 'object', 'hash', 'range', 'event',
  'public', 'map', 'dedupe', 'dedup', 'lookup', 'unique', 'composite', 'group', 'row', 'column', 'field', 'index',
  'shard', 'sharding', 'bucket', 'file', 'entry', 'record', 'item', 'query', 'search', 'cursor', 'routing', 'message',
  'translation', 'i18n', 'locale', 'react', 'list', 'cell', 'node', 'edge', 'stream', 'topic', 'queue', 'metric', 'label',
  'hot', 'short', 'shortcut', 'keyboard', 'sequence', 'order', 'parent', 'child', 'path', 'prefix', 'suffix', 'name',
  // Structural lookups only. Words like content/media/upload/state/config/url/blob are NOT here:
  // contentKey (DRM), mediaKey (E2E media), uploadKey (app signing), stateKey (OAuth HMAC)
  // are real secrets, so those stay fail-closed; mark an S3-style object-key field public instead.
  'route', 'version', 'tag', 'category', 'type', 'kind', 'schema', 'image', 'thumbnail',
]);
const NON_SECRET_TOKEN_QUALIFIER = new Set([
  'page', 'continuation', 'cancellation', 'pagination', 'cursor', 'prompt', 'completion', 'input', 'output',
  'cached', 'reasoning', 'max', 'min', 'num', 'count', 'total', 'limit', 'context', 'design', 'syntax', 'lexer',
]);
const SECRET_ENDING = new RegExp(
  '(?:^| )(?:' +
    [
      'secrets?', 'client ?secret', 'secret ?(?:id|value)', 'signing ?secret', 'webhook ?secret',
      'passwords?', 'password ?hash', 'passwd', 'pass ?phrase', 'passcode', 'pin ?(?:code|number)',
      'credentials?', 'creds',
      'key ?id', 'access ?key ?id',
      'conn(?:ection)? ?str(?:ing)?s?', 'dsn', 'pat',
      '(?:database|db|pg|redis|mongo|mongodb|postgres|postgresql|mysql|amqp|connection|jdbc|sas|webhook|presigned|signed) ?(?:url|uri)',
      'authorization', 'bearer', 'jwt', 'otp', 'cookie', 'auth',
      'service ?account',
      '(?:api|app|access|account|auth|client|consumer|encryption|license|master|private|secret|service|service ?role|session|shared|signing|subscription)keys?',
      '(?:access|api|auth|bearer|bot|client|csrf|id|jwt|refresh|secret|security|session|user|xsrf)tokens?',
    ].join('|') +
    ')$',
);
/** More words than any alternative of {@link SECRET_ENDING} has. */
const ENDING_WORDS = 8;
const SECRET_WHATEVER_FOLLOWS =
  /(?:^| )(?:private ?keys?|conn(?:ection)? ?strings)(?! (?:format|algorithm|type|size|bits|length|encoding|count|enabled|label|title|description|help|hint|placeholder|tooltip|timeout)$)(?: |$)/;
const SECRET_WHOLE = /^(?:pwd|key|pin|sas)$/;
const TOKEN_COUNTS = /^tokens? (?:count|limit|budget|usage|used)$/;

/** What ends a segment of a path-like key: `a.b`, `a/b`, `a:b`, `a__b`. */
const SEGMENT_END = '(?:[.:/]|__)';
/** Is this name a path, past what it starts and ends with? */
const isPath = (key: string): boolean => {
  // By hand: a `[...]+$` takes the square of a long run of these characters.
  const isEdge = (i: number) => /[\s._\-/:]/.test(key.charAt(i));
  let [start, end] = [0, key.length];
  while (start < end && isEdge(start)) start++;
  while (end > start && isEdge(end - 1)) end--;
  return new RegExp(SEGMENT_END).test(key.slice(start, end));
};
const CONNECTION_STRING_SEGMENT = new RegExp(`(conn(?:ection)?[ _-]?string)(?=${SEGMENT_END})`, 'gi');

/** Split a dotted/snake/colon/camelCase key into lowercased, space-separated words. */
function normalizeKey(key: string): string {
  return key
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z])(?=[A-Z][a-z])/g, '$1 ')
    .replace(/[._\-/:]+/g, ' ')
    .toLowerCase();
}

/**
 * Does this key name a secret? `apiKey`, `api_key`, `refreshToken`,
 * `client_secret`, `serviceRoleKey`, `connectionString`, `Authorization`,
 * `accessKeyId`, `privateKeyPath`, `pin` do; `keyboard`, `tokenize`, `maxTokens`, `secretary`,
 * `publicKey`, `isPrivate` do not.
 */
export function isSecretName(key: string): boolean {
  const words = normalizeKey(key.replace(CONNECTION_STRING_SEGMENT, (m) => m + (m === m.toUpperCase() ? 'S' : 's'))).trim().split(' ').filter(Boolean);
  if (words.length === 0) return false;
  if (words.length > 1 && FLAG_PREFIX.has(words[0]) && !isPath(key)) return false;
  if (SECRET_WHATEVER_FOLLOWS.test(words.join(' '))) return true;
  // The last words are all an ending needs: joining every word at each step takes the square of a long name.
  const ending = () => words.slice(-ENDING_WORDS).join(' ');
  while (words.length > 1 && FORMAT_SUFFIX.has(words[words.length - 1])) {
    if (SECRET_ENDING.test(ending())) return true;
    words.pop();
  }
  const k = words.join(' ');
  if (SECRET_WHOLE.test(k)) return true;
  if (TOKEN_COUNTS.test(k)) return false;
  const last = words[words.length - 1];
  const before = words[words.length - 2];
  if (last === 'key' || last === 'keys') return !(before && NON_SECRET_KEY_QUALIFIER.has(before));
  if (last === 'token' || last === 'tokens') return !(before && NON_SECRET_TOKEN_QUALIFIER.has(before));
  return SECRET_ENDING.test(ending());
}

/** Secret in a record, though `isSecretName` does not know them alone: what a password is stored as. */
const STORED_SECRET = /^(hash|salt)$/i;
/** A record's `key` is what names it, where an option's is a secret. */
const RECORD_KEY = /^_?key$/i;

/** Does the name of a record's field say that it holds a secret? As {@link isSecretName}, but for `hash`, `salt` and `key`. */
export const isSecretFieldName = (key: string): boolean => STORED_SECRET.test(key) || (isSecretName(key) && !RECORD_KEY.test(key));

/** The redaction marker written in place of a secret value. */
export const REDACTED = '[secret]';

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype;

/** What an object that is one header or setting of a list may hold: `{ name, value }`, as clients and exports write it. */
const ENTRY_FIELDS = new Set(['name', 'key', 'value', 'enabled', 'disabled', 'type', 'description']);

/**
 * Is this object one header or setting with a secret name (`{ name: 'Authorization', value }`, or with
 * `key` for `name`)? Its secret is its `value`. One with any other field is a record that has a name and a value.
 */
function isSecretEntry(node: object): node is { value: unknown } {
  const fields = Object.keys(node);
  if (!fields.includes('value') || !fields.every((field) => ENTRY_FIELDS.has(field))) return false;
  const { name, key } = node as Record<string, unknown>;
  return [fields.includes('name') && name, fields.includes('key') && key].some((text) => typeof text === 'string' && isSecretName(text));
}

/**
 * A copy of `value` with every value at a secret path replaced by
 * {@link REDACTED}, and every key that looks like a secret replaced too (the
 * runtime keys of records and loose objects, `[name, value]` header pairs and
 * `{ name, value }` objects are checked by name). In any other text the credentials of a URL are replaced
 * where they stand (`https://me:[secret]@host/x`), unless it is at a public path. Never writes into `value`. Objects that cannot be copied
 * safely (class instances, Maps, Sets, `Headers`, null-prototype objects) are
 * replaced whole, except `Date`s; an object met twice (shared or circular) is
 * replaced by the marker the second time.
 */
export function redact<V>(value: V, paths: readonly SecretPath[], publicPaths: readonly SecretPath[] = []): V {
  return redactNode(value, paths, 0, new WeakSet(), publicPaths) as V;
}

function redactNode(
  node: unknown,
  paths: readonly SecretPath[],
  depth: number,
  seen: WeakSet<object>,
  allow: readonly SecretPath[],
): unknown {
  if (paths.some((p) => p.length === 0)) return node === undefined ? node : REDACTED;
  if (typeof node === 'string') return allow.some((p) => p.length === 0) ? node : hideCredentials(node, { isSecretName, marker: REDACTED });
  if (node === null || typeof node !== 'object') return node;
  if (node instanceof Date) return new Date(node.getTime());
  if (depth > MAX_DEPTH || seen.has(node)) return REDACTED;
  seen.add(node);
  if (Array.isArray(node)) {
    // A [name, value] pair whose name looks like a secret (HTTP header tuples).
    if (node.length === 2 && typeof node[0] === 'string' && isSecretName(node[0])) return [node[0], REDACTED];
    return node.map((item, i) => redactNode(item, childPaths(paths, i), depth + 1, seen, childPaths(allow, i)));
  }
  if (isPlainObject(node)) {
    const out: Record<string, unknown> = {};
    const isEntry = isSecretEntry(node);
    for (const [k, v] of Object.entries(node)) {
      const allowed = childPaths(allow, k).some((p) => p.length === 0);
      out[k] = (isSecretName(k) || (isEntry && k === 'value')) && !allowed && v !== undefined
        ? REDACTED
        : redactNode(v, childPaths(paths, k), depth + 1, seen, childPaths(allow, k));
    }
    return out;
  }
  return REDACTED; // not plain data: it cannot be copied or inspected safely, so it is not shown
}

function childPaths(paths: readonly SecretPath[], k: string | number): SecretPath[] {
  const out: SecretPath[] = [];
  for (const p of paths) {
    if (p.length === 0) continue;
    if (p[0] === '*' || String(p[0]) === String(k)) out.push(p.slice(1));
  }
  return out;
}

/**
 * Does `value` hold a non-empty text or a number under a name that reads as a secret, at any depth?
 * A name is a key of an object or a `Map`, the first of a `[name, value]` pair in a list, or that
 * of a `{ name, value }` object.
 * `publicPaths` are names declared public, as in {@link redact}.
 *
 * For plain data, such as a schema's default. Not looked at: what a class keeps to itself (a
 * `Headers`, a `URL`) unless it is itself under such a name, the keys of a `Map` as values, and bytes. What is nested too deep or cannot be
 * read counts as a secret: nobody can vouch for it.
 */
export function holdsSecretName(value: unknown, publicPaths: readonly SecretPath[] = []): boolean {
  // Each object once for the same names allowed below it: enough, and it ends a cycle.
  const seen = new WeakMap<object, Set<string>>();
  const isSecret = (name: unknown, v: unknown, names: readonly SecretPath[]): boolean =>
    typeof name === 'string' && isSecretName(name) && !names.some((p) => p.length === 0) && holdsText(v);
  const below = (node: unknown, depth: number, allow: readonly SecretPath[], listed: boolean): boolean => {
    if (node === null || typeof node !== 'object' || ArrayBuffer.isView(node)) return false;
    if (depth > MAX_DEPTH) return true;
    if (listed && Array.isArray(node) && node.length === 2 && isSecret(node[0], node[1], [])) return true;
    const before = seen.get(node) ?? new Set<string>();
    const under = JSON.stringify(allow);
    if (before.has(under)) return false;
    seen.set(node, before.add(under));
    if (Array.isArray(node) || node instanceof Set) return [...node].some((v, i) => below(v, depth + 1, childPaths(allow, i), true));
    if (isSecretEntry(node) && !childPaths(allow, 'value').some((p) => p.length === 0) && holdsText(node.value)) return true;
    const entries: [unknown, unknown][] = node instanceof Map ? [...node] : Object.entries(node);
    return entries.some(([k, v]) => {
      const names = typeof k === 'string' || typeof k === 'number' ? childPaths(allow, k) : [];
      return isSecret(k, v, names) || below(v, depth + 1, names, false);
    });
  };
  try {
    return below(value, 0, publicPaths, false);
  } catch {
    return true; // a getter that throws
  }
}

/** Is there a non-empty string or a number anywhere in `value`? */
function holdsText(value: unknown): boolean {
  const found = new Set<string>();
  collectPrimitives(value, found, 0, new WeakSet());
  return [...found].some((s) => s.length > 0);
}

/**
 * Every primitive at a secret path in `value` (strings and numbers, any length; Map and Set contents too),
 * and the credentials written inside a text there (the password of a connection string, the token after
 * `Bearer`): used to scrub text.
 */
export function secretValues(value: unknown, paths: readonly SecretPath[]): string[] {
  const found = new Set<string>();
  for (const p of paths) for (const v of valuesAt(value, p)) collectPrimitives(v, found, 0, new WeakSet());
  return [...found].filter((s) => s.length > 0);
}

const credentialsIn = (text: string, isSecret: boolean): string[] => findCredentials(text, { isSecretName, isSecret });

const isInstance = (node: object, name: string): boolean => {
  const platformClass = (globalThis as Record<string, unknown>)[name];
  return typeof platformClass === 'function' && node instanceof platformClass;
};

/** What a platform class keeps to itself, by name; `undefined` for any other object. */
function platformEntries(node: object): [name: string, value: unknown][] | undefined {
  if (['Headers', 'URLSearchParams', 'FormData'].some((name) => isInstance(node, name))) return [...(node as Iterable<[string, unknown]>)];
  if (isInstance(node, 'URL')) {
    const { href, password } = node as URL;
    // By itself too: a very long `href` is not searched.
    return [['href', href], ['password', password], ['password', decoded(password)]];
  }
  if (isInstance(node, 'Request')) return [['url', (node as Request).url], ['headers', (node as Request).headers]];
  return undefined;
}

/** The values in an object, with those that a `Map` or a platform class (`Headers`, `URL`, `FormData`, `Request`...) keeps to itself. */
function contentsOf(node: object): unknown[] {
  const own = [...childrenOf(node)];
  if (node instanceof Map) return [...own, ...node.keys(), ...node.values()];
  return [...own, ...(platformEntries(node) ?? []).map(([, value]) => value)];
}

/**
 * The secrets in `value` that no schema need declare: what is under a name that reads as a secret, at
 * any depth (a key, a `[name, value]` pair, a `{ name, value }` header), and the credentials written in a
 * URL. Each as it is found: a text, or an object that holds it ({@link secretValues} gives its texts).
 *
 * With `plainOnly`, a class instance other than a collection or one of the fetch API is not entered:
 * it may be a live client. Nothing past {@link MAX_DEPTH} is.
 */
export function* unmarkedSecrets(value: unknown, { plainOnly = false }: { plainOnly?: boolean } = {}): Generator<unknown> {
  const seen = new WeakSet<object>();
  function* walk(node: unknown, depth: number): Generator<unknown> {
    if (typeof node === 'string') yield* credentialsIn(node, false);
    if (node === null || typeof node !== 'object' || depth > MAX_DEPTH || seen.has(node)) return;
    seen.add(node);
    const proto = Object.getPrototypeOf(node);
    let entries: [unknown, unknown][];
    if (Array.isArray(node) || node instanceof Set) {
      entries = [...node].map((v, i) => [i, v]);
      if (Array.isArray(node) && node.length === 2 && typeof node[0] === 'string') entries.unshift([node[0], node[1]]); // an HTTP header tuple
    } else if (node instanceof Map) entries = [...node];
    else {
      const own = proto === Object.prototype || proto === null ? undefined : platformEntries(node);
      if (plainOnly && !own && proto !== Object.prototype && proto !== null) return;
      entries = [...(own ?? []), ...Object.entries(node)];
      if (isSecretEntry(node)) yield node.value;
    }
    for (const [name, v] of entries) {
      if (typeof name === 'string' && isSecretName(name)) yield v;
      yield* walk(v, depth + 1);
    }
  }
  yield* walk(value, 0);
}

function collectPrimitives(node: unknown, into: Set<string>, depth: number, seen: WeakSet<object>): void {
  if (depth > MAX_DEPTH) return;
  if (typeof node === 'string' || typeof node === 'number' || typeof node === 'bigint') {
    into.add(String(node));
    if (typeof node === 'string') for (const v of credentialsIn(node, true)) into.add(v);
    return;
  }
  if (node && typeof node === 'object') {
    if (seen.has(node)) return;
    seen.add(node);
    for (const v of contentsOf(node)) collectPrimitives(v, into, depth + 1, seen);
  }
}

/**
 * Replace every occurrence of any of `secrets` (and their URL-encoded, form-encoded and
 * JSON-escaped forms) in `text` with {@link REDACTED}. Best effort only: callers
 * that can avoid putting secret-bearing text in a message at all should.
 */
export function scrubSecrets(text: string, secrets: readonly string[]): string {
  const variants = new Set<string>();
  for (const s of secrets) {
    variants.add(s);
    try {
      variants.add(encodeURIComponent(s));
    } catch {
      // a lone surrogate has no URL encoding, so it cannot appear URL-encoded either
    }
    // How `URLSearchParams` writes it: a space as `+`, and `!'()~` escaped too.
    if (typeof URLSearchParams === 'function') variants.add(new URLSearchParams([['', s]]).toString().slice(1));
    variants.add(JSON.stringify(s).slice(1, -1));
  }
  let out = text;
  for (const v of [...variants].filter(Boolean).sort((a, b) => b.length - a.length)) out = out.split(v).join(REDACTED);
  return out;
}
