/**
 * The credentials written inside a text: the password of a URL or a connection string, the token
 * after `Bearer`. A client may report such a part alone, so looking for the whole text misses it.
 *
 * In doubt a long text counts and a short word does not: hiding every `postgres` makes an error unreadable.
 *
 * Loads no Zod: `sensitivity.ts`, which must not, uses it. It is given the rule for names rather
 * than importing it, since that rule lives there.
 */

/**
 * From this length on, a user name (`https://ghp_...@host`) is taken for a token, and so is any query
 * value of a URL that is itself secret. A shorter one is mostly a word that messages use (`postgres`, `majority`).
 */
const TOKEN_LENGTH = 16;
/** A column, a number or a path; not letters and digits mixed. */
const WORD_VALUE = /^(?:[a-z_-]*|\d*|[\w-]*[./][\w./-]*)$/i;
/** A word, or a port: what a URL says elsewhere without repeating the password. */
const COMMON_WORD = /^(?:[a-z_-]{0,15}|\d{0,5})$/i;
/** What a flag holds, whatever its name (`?auth=true`). */
const FLAG_VALUE = /^(?:true|false|yes|no|on|off|none|null|undefined)$/i;
/** A longer text is no URL and no connection string. */
const MAX_TEXT = 20_000;
/** A longer name is no name. */
const MAX_NAME = 200;
/** No text holds more URLs' credentials, or more settings with a secret name, than this: looking for each takes time. */
const MAX_FOUND = 100;
/** A longer value is not taken to hold spaces. */
const MAX_SPACED_VALUE = 4096;
/** A shorter query value of a URL that nothing says is secret is a number or a word (`?tokens=100`). */
const SHORT_VALUE = 4;

/** `https://`, `postgres://`, `jdbc:postgresql://`. */
const URL_START = /^\s*(?:[a-z][a-z\d+.-]*:)+\/\//i;
/** Several URLs in one text, as a cluster is given. */
const NEXT_URL = /,\s*(?=[a-z][a-z\d+.-]*:\/\/)/i;
/** The same, with what is between them. */
const SEPARATED_URLS = new RegExp(`(${NEXT_URL.source})`, 'i');
const SIGNATURE_NAME = /(?:^sig|signature)$/i;
/** How many tokens, not which (`?max_tokens=4096`). */
const COUNT_NAME = /tokens$/i;

export interface CredentialsInOptions {
  /** Does this name a secret? */
  isSecretName: (name: string) => boolean;
  /** Is the text as a whole known to be secret? Then more of it counts: any long query value, and `name=value` pairs. */
  isSecret: boolean;
}

/** The credentials written in `text`, each as it is written and decoded. */
export function findCredentials(text: string, { isSecretName, isSecret }: CredentialsInOptions): string[] {
  if (text.length > MAX_TEXT || !(isSecret || text.includes('@') || text.includes('://'))) return [];
  const found = new Set<string>();
  const add = (value: string) => {
    for (const v of [value, decoded(value), decoded(value.replaceAll('+', ' '))]) if (v && v !== text) found.add(v);
  };
  const namesSecret = secretNameRule(isSecretName);
  const addUser = (user: string, password: string) => {
    add(password);
    if (isToken(user)) add(user);
  };

  let looked = 0;
  for (const url of text.split(NEXT_URL)) {
    if (looked++ >= MAX_FOUND) break;
    // As a URL class reads it, which escapes the text by its own rules, and as it is written.
    const parsed = parsedLogin(url, isSecret);
    if (parsed) {
      addUser(parsed.username, parsed.password);
      if (isSecret && parsed.href !== text) found.add(parsed.href);
    }
    const start = URL_START.exec(url);
    if (!start) continue;
    const rest = url.slice(start[0].length);
    for (const { user, password } of userInfos(rest, isSecret)) addUser(user, password);
    for (const { value } of queryCredentials(rest, { namesSecret, isSecret })) {
      if (looked++ >= MAX_FOUND) break;
      add(value);
    }
  }
  if (!isSecret) return [...found];

  for (const value of settingValues(text, namesSecret)) add(value);
  if (!URL_START.test(text)) {
    // `me:password@host`, `me/password@host`, `jdbc:oracle:thin:me/password@host`
    for (const end of new Set([text.lastIndexOf('@'), text.indexOf('@')])) {
      const info = text.slice(0, Math.max(end, 0));
      add(info.slice(info.indexOf(':') + 1 || info.length));
      if (/^\s*jdbc:/i.test(text) || !info.includes(':')) add(info.slice(info.lastIndexOf('/') + 1 || info.length));
    }
  }
  // `Bearer sk-...`, whatever the scheme is called, also as a whole header (`Authorization: Bearer sk-...`).
  const [, scheme, credential] = /^\s*(?:[\w-]+:\s*)?(\S+)\s+(\S+)\s*$/.exec(text) ?? [];
  if (credential) {
    add(credential);
    if (/^basic$/i.test(scheme!)) {
      for (const pair of fromBase64(credential)) {
        add(pair);
        add(pair.slice(pair.indexOf(':') + 1));
      }
    }
  }
  return [...found];
}

/** Is a user name as long as a token? By its letters: a URL class writes one that is no ASCII, or an e-mail address, longer. */
const isToken = (user: string): boolean => decoded(user).length >= TOKEN_LENGTH;

/** Is this no password but a port, after which the URL ends (`localhost:3000 contact: me@example.org`)? */
const isPort = (password: string): boolean => /^\d{1,5}\s/.test(password);

const secretNameRule = (isSecretName: (name: string) => boolean) => (name: string): boolean =>
  name.length <= MAX_NAME && (isSecretName(name) || SIGNATURE_NAME.test(name));

interface CredentialRule {
  namesSecret: (name: string) => boolean;
  isSecret: boolean;
}

/**
 * The credentials among the `name=value` pairs of what follows `scheme://`, and where each starts in it. A `;` or a `?`
 * parts two pairs, or is a character of the value: such a value is given in both readings, the longer one last.
 */
function* queryCredentials(rest: string, rule: CredentialRule): Generator<{ value: string; from: number }> {
  const query = rest.search(/[?#]/);
  /** The end of the pair in a query: the next `&` or `#`, looked for once for all that stands before it. */
  let end = 0;
  let from = 0;
  for (const [n, part] of rest.split(/([?#&;])/).entries()) {
    const at = n >= 2 && n % 2 === 0 ? part.indexOf('=') : -1;
    if (at > 0) {
      const start = from + at + 1;
      const name = decoded(part.slice(0, at));
      const short = part.slice(at + 1);
      if (isCredential(name, short, rule)) yield { value: short, from: start };
      if (!isPlainValue(name, short) && (rule.isSecret || (rule.namesSecret(name) && !isCount(name, short)))) {
        if (end < start) end = start + rest.slice(start).split(/[&#]/, 1)[0]!.length;
        // SQL Server quotes a value in braces.
        const long = query >= 0 && query < from ? rest.slice(start, end) : (/^\{(?:[^}]|\}\})*\}/.exec(rest.slice(start))?.[0] ?? short);
        if (long.length > short.length && isCredential(name, long, rule)) yield { value: long, from: start };
      }
    }
    from += part.length;
  }
}

/** A flag, or the name of a column or a file: `?key=name` may be one, `?key=AIza5...` is a key. */
const isPlainValue = (name: string, value: string): boolean =>
  FLAG_VALUE.test(value) || (/^key$/i.test(name) && WORD_VALUE.test(value) && value.length < TOKEN_LENGTH);

function isCredential(name: string, value: string, { namesSecret, isSecret }: CredentialRule): boolean {
  if (isSecret && value.length >= TOKEN_LENGTH) return true;
  if (!namesSecret(name) || FLAG_VALUE.test(value)) return false;
  return isSecret || !(value.length < SHORT_VALUE || isPlainValue(name, value) || isCount(name, value));
}

const isCount = (name: string, value: string): boolean => COUNT_NAME.test(name) && /^\d+$/.test(value);

/**
 * `text`, which nothing says is secret, with each credential that {@link findCredentials} finds in it replaced by
 * `marker` where it stands: the host, the user name and the rest stay readable, also when the password is a
 * word of them. Replaced whole when one cannot be placed (`https:me:pass@host`), when one that is no word stands
 * elsewhere too, or when it is not clear where the host is (`me:pass@host/@scope/package`).
 */
export function hideCredentials(text: string, { isSecretName, marker }: { isSecretName: (name: string) => boolean; marker: string }): string {
  const found = findCredentials(text, { isSecretName, isSecret: false }).filter((v) => decoded(v) !== marker);
  if (!found.length) return text;
  const namesSecret = secretNameRule(isSecretName);
  /** Where a credential stands, from and up to; they may overlap (`;password=p@ss` after a port). */
  const spans: [number, number][] = [];
  let offset = 0;
  for (const [i, url] of text.split(SEPARATED_URLS).entries()) {
    const start = URL_START.exec(url)?.[0];
    const rest = start === undefined ? '' : url.slice(start.length);
    const logins = userInfos(rest, false).filter(({ user, password }) => password || isToken(user));
    const parsed = i % 2 ? undefined : parsedLogin(url, false);
    const isPlaced = (part: 'user' | 'password', value: string): boolean => logins.some((login) => decoded(login[part]) === decoded(value));
    if (parsed && ((parsed.password && !isPlaced('password', parsed.password)) || (isToken(parsed.username) && !isPlaced('user', parsed.username)))) return marker;
    if (start !== undefined) {
      const at = offset + start.length;
      if (new Set(logins.map(({ end }) => end)).size > 1) return marker;
      for (const { user, end } of logins) {
        spans.push([isToken(user) ? at : at + user.length + 1, at + end]);
      }
      for (const { value, from } of queryCredentials(rest, { namesSecret, isSecret: false })) spans.push([at + from, at + from + value.length]);
    }
    offset += url.length;
  }
  let hidden = '';
  let done = 0;
  for (const [from, to] of spans.sort((a, b) => a[0] - b[0] || a[1] - b[1])) {
    if (from >= done) hidden += text.slice(done, from) + marker;
    done = Math.max(done, to);
  }
  hidden += text.slice(done);
  // Again elsewhere (`?backup=`), escaped in the same way or not? A word may well be the host's or the user's.
  const read = decoded(hidden);
  const isAgain = (v: string) => v.length >= SHORT_VALUE && !COMMON_WORD.test(v) && (hidden.includes(v) || read.includes(decoded(v)));
  return found.some(isAgain) ? marker : hidden;
}

/** A URL that has a login as a URL class reads it: also one without `//`, or with more slashes. */
function parsedLogin(text: string, isSecret: boolean): URL | undefined {
  if (!text.includes('@') || !/^\s*[a-z][a-z\d+.-]*:/i.test(text)) return undefined;
  try {
    const url = new URL(text);
    return (url.password || url.username) && (isSecret || !isPort(decoded(url.password))) ? url : undefined;
  } catch {
    return undefined; // no URL, several hosts, or a runtime without the class
  }
}

/**
 * The user name and password before the host, in what follows `scheme://`. Two readings, when the
 * password holds a `/`, `#`, `?` or `@` that should have been escaped (`me:pa/ss@host`).
 */
function userInfos(rest: string, isSecret: boolean): { user: string; password: string; end: number }[] {
  const authority = rest.split(/[/?#]/, 1)[0]!;
  const ends = new Set([authority.lastIndexOf('@')]);
  // `host:80/me@home`, `h1:80,h2:80/me@home` and `[::1]:80/me@home` hold no password, though in a text that is secret the first may.
  const isHosts = authority.split(',').every((host) => /^(?:\[[^\]]*\]|[^:]*)(?::\d*)?$/.test(host));
  const maySpill = !isHosts || (isSecret && /^[^:[]*:\d/.test(authority));
  if (maySpill) {
    const beforeQuery = rest.split('?', 1)[0]!.lastIndexOf('@');
    ends.add(beforeQuery < 0 && isSecret ? rest.indexOf('@') : beforeQuery);
    if (isSecret) ends.add(rest.lastIndexOf('@'));
  }
  return [...ends]
    .filter((end) => end >= 0)
    .map((end) => {
      const info = rest.slice(0, end);
      const colon = info.indexOf(':');
      return colon < 0 ? { user: info, password: '', end } : { user: info.slice(0, colon), password: info.slice(colon + 1), end };
    })
    .filter(({ password }) => isSecret || !isPort(password));
}

/**
 * The values with a secret name in a connection string: `Server=h;Password="p;w"`, `host=h password = 'p w'`,
 * `Pwd={p;w}`. A bare value is given as it ends at a `;` and as it ends at any separator, since the
 * two styles differ. A name of several words goes by its last one.
 */
function* settingValues(text: string, namesSecret: (name: string) => boolean): Generator<string> {
  let looked = 0;
  for (let at = text.indexOf('='); at >= 0 && looked < MAX_FOUND; at = text.indexOf('=', at + 1)) {
    const name = /([^\s;,&?="'{}]+)\s*$/.exec(text.slice(Math.max(0, at - MAX_NAME), at))?.[1];
    if (!name || !namesSecret(name)) continue;
    looked += 1;
    const value = text.slice(at + 1).trimStart();
    if (FLAG_VALUE.test(value.split(/[\s;,&]/, 1)[0]!)) continue;
    const close = { '"': '"', "'": "'", '{': '}' }[value.charAt(0)];
    if (close) {
      // A quote is written in a quoted value doubled, or after a backslash.
      let end = 1;
      while (end < value.length && value.charAt(end) !== close) end++;
      while (end < value.length && (value.charAt(end + 1) === close || value.charAt(end - 1) === '\\')) {
        end += value.charAt(end + 1) === close ? 2 : 1;
        while (end < value.length && value.charAt(end) !== close) end++;
      }
      const inner = value.slice(1, end);
      yield inner;
      yield inner.replaceAll(close + close, close).replace(/\\(.)/g, '$1');
    }
    const upToSemicolon = value.slice(0, MAX_SPACED_VALUE + 1).split(';', 1)[0]!;
    if (upToSemicolon.length <= MAX_SPACED_VALUE) yield upToSemicolon.trim();
    yield value.split(/[\s;,&]/, 1)[0]!;
  }
}

/** A URL keeps its parts percent-encoded; a client may report them decoded. */
export const decoded = (text: string): string =>
  text.replace(/(?:%[0-9a-f]{2})+/gi, (run) => {
    try {
      return decodeURIComponent(run);
    } catch {
      return run;
    }
  });

/** The text behind a base64 one, read as Latin-1 and as UTF-8. */
function fromBase64(text: string): string[] {
  try {
    const latin = atob(text);
    return [latin, new TextDecoder().decode(Uint8Array.from(latin, (c) => c.charCodeAt(0)))];
  } catch {
    return [];
  }
}
