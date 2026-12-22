/**
 * Which names and values are secret, without a schema: `isSecretName` judges a key, and `redact`,
 * `secretValues` and `scrubSecrets` take the secrets out of data and text. Which parts of a *schema*
 * hold secrets is `schema-secrets.ts`.
 *
 * Also published as `@zodal/core/sensitivity`, for code that must not load Zod: neither this module
 * nor `value-paths.ts`, the only one it imports, does.
 *
 * {@link redact} never writes into the caller's value: it copies what it walks,
 * and a value it cannot copy safely on the way to a secret (a class instance, a
 * Map, a Set) is replaced whole.
 */

import { MAX_DEPTH, childrenOf, valuesAt, type SecretPath } from './value-paths.js';

export type { SecretPath } from './value-paths.js';

// How a key is judged (on its de-camelCased, separator-normalized words):
// 1. A flag is never a secret: `withCredentials`, `useCookie`, `isPin`, `hasToken`. A flag word that is
//    a whole segment of a path (`use:apiKey`, `allow.token`) makes no flag of what follows it.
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
//    databaseUrl, basicAuth...), or the whole key is a short secret word.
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
    ].join('|') +
    ')$',
);
const SECRET_WHATEVER_FOLLOWS =
  /(?:^| )(?:private ?keys?|conn(?:ection)? ?strings)(?! (?:format|algorithm|type|size|bits|length|encoding|count|enabled|label)$)(?: |$)/;
const SECRET_WHOLE = /^(?:pwd|key|pin|sas)$/;
const TOKEN_COUNTS = /^tokens? (?:count|limit|budget|usage|used)$/;

/** What ends a segment of a path-like key: `a.b`, `a/b`, `a:b`, `a__b`. */
const SEGMENT_END = '(?:[.:/]|__)';
const FLAG_SEGMENT = new RegExp(`^(?:${[...FLAG_PREFIX].join('|')})${SEGMENT_END}`, 'i');
const CONNECTION_STRING_SEGMENT = new RegExp(`(conn(?:ection)?[ _-]?string)(?=${SEGMENT_END})`, 'gi');

/** Split a dotted/snake/colon/camelCase key into lowercased, space-separated words. */
function normalizeKey(key: string): string {
  return key
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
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
  let words = normalizeKey(key.replace(CONNECTION_STRING_SEGMENT, (m) => m + (m === m.toUpperCase() ? 'S' : 's'))).trim().split(' ').filter(Boolean);
  if (words.length === 0) return false;
  if (words.length > 1 && FLAG_PREFIX.has(words[0]) && !FLAG_SEGMENT.test(key.trim())) return false;
  let k = words.join(' ');
  if (SECRET_WHATEVER_FOLLOWS.test(k)) return true;
  while (words.length > 1 && FORMAT_SUFFIX.has(words[words.length - 1])) {
    if (SECRET_ENDING.test(k)) return true;
    words = words.slice(0, -1);
    k = words.join(' ');
  }
  if (SECRET_WHOLE.test(k)) return true;
  if (TOKEN_COUNTS.test(k)) return false;
  const last = words[words.length - 1];
  const before = words[words.length - 2];
  if (last === 'key' || last === 'keys') return !(before && NON_SECRET_KEY_QUALIFIER.has(before));
  if (last === 'token' || last === 'tokens') return !(before && NON_SECRET_TOKEN_QUALIFIER.has(before));
  return SECRET_ENDING.test(k);
}

/** The redaction marker written in place of a secret value. */
export const REDACTED = '[secret]';

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype;

/**
 * A copy of `value` with every value at a secret path replaced by
 * {@link REDACTED}, and every key that looks like a secret replaced too (the
 * runtime keys of records and loose objects, and `[name, value]` header pairs,
 * are checked by name). Never writes into `value`. Objects that cannot be copied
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
    for (const [k, v] of Object.entries(node)) {
      const allowed = childPaths(allow, k).some((p) => p.length === 0);
      out[k] = isSecretName(k) && !allowed && v !== undefined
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
 * Does `value` hold something under a name that reads as a secret, at any depth: a key of an object or
 * a Map, or the name of a `[name, value]` pair? These are the keys {@link redact} masks by name. An
 * empty string, a boolean and a `null` are no secret. `publicPaths` are names declared public.
 */
export function holdsSecretName(value: unknown, publicPaths: readonly SecretPath[] = []): boolean {
  const seen = new WeakSet<object>();
  const below = (node: unknown, depth: number, allow: readonly SecretPath[]): boolean => {
    if (node === null || typeof node !== 'object') return false;
    if (depth > MAX_DEPTH) return true; // not looked at, so not vouched for
    if (allow.length === 0) {
      // Once is enough, and ends a cycle. With names allowed it depends on the path, which gets shorter.
      if (seen.has(node)) return false;
      seen.add(node);
    }
    const isSecret = (name: unknown, v: unknown, names: readonly SecretPath[]): boolean =>
      typeof name === 'string' && isSecretName(name) && !names.some((p) => p.length === 0) && holdsText(v);
    if (Array.isArray(node) || node instanceof Set) {
      const items = [...node];
      if (items.length === 2 && isSecret(items[0], items[1], [])) return true;
      return items.some((v, i) => below(v, depth + 1, childPaths(allow, i)));
    }
    const entries: Iterable<[unknown, unknown]> = node instanceof Map ? node : Object.entries(node);
    return [...entries].some(([k, v]) => {
      const names = childPaths(allow, String(k));
      return isSecret(k, v, names) || below(v, depth + 1, names);
    });
  };
  return below(value, 0, publicPaths);
}

/** Is there a non-empty string or a number anywhere in `value`? */
function holdsText(value: unknown): boolean {
  const found = new Set<string>();
  collectPrimitives(value, found, 0, new WeakSet());
  return [...found].some((s) => s.length > 0);
}

/** Every primitive at a secret path in `value` (strings and numbers, any length; Map and Set contents too): used to scrub text. */
export function secretValues(value: unknown, paths: readonly SecretPath[]): string[] {
  const found = new Set<string>();
  for (const p of paths) for (const v of valuesAt(value, p)) collectPrimitives(v, found, 0, new WeakSet());
  return [...found].filter((s) => s.length > 0);
}

function collectPrimitives(node: unknown, into: Set<string>, depth: number, seen: WeakSet<object>): void {
  if (depth > MAX_DEPTH) return;
  if (typeof node === 'string' || typeof node === 'number' || typeof node === 'bigint') {
    into.add(String(node));
    return;
  }
  if (node && typeof node === 'object') {
    if (seen.has(node)) return;
    seen.add(node);
    const kids = node instanceof Map ? [...node.keys(), ...node.values()] : childrenOf(node);
    for (const v of kids) collectPrimitives(v, into, depth + 1, seen);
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
