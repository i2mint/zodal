/**
 * The credentials written inside a text: the password of a URL or a connection string, the token
 * after `Bearer`. A client may report such a part alone, so looking for the whole text misses it.
 *
 * Loads no Zod: `sensitivity.ts`, which must not, uses it. It is given the rule for names rather
 * than importing it, since that rule lives there.
 */

/** From this length on, a user name (`https://ghp_...@host`) or a query value is taken for a token. */
const TOKEN_LENGTH = 16;
/** From this length on, a query value of a URL that is itself secret counts, whatever its name. */
const SECRET_URL_VALUE_LENGTH = 8;

/** `https://`, `postgres://`, `jdbc:postgresql://`. */
const URL_START = /^\s*(?:[a-z][a-z\d+.-]*:)+\/\//i;
/** The schemes of an `Authorization` header that are followed by the credential alone. */
const AUTH_SCHEME = /^\s*(basic|bearer|token|api-?key|bot|jwt|key|negotiate)\s+(\S+)\s*$/i;
const SIGNATURE_NAME = /(?:^sig|signature)$/i;

export interface CredentialsInOptions {
  /** Does this name a secret? */
  isSecretName: (name: string) => boolean;
  /** Is the text as a whole known to be secret? Then more of it counts: a short user name, any long query value, `name=value` pairs. */
  isSecret: boolean;
}

/** The credentials written in `text`, each as it is written and decoded. Linear in the length of the text. */
export function findCredentials(text: string, { isSecretName, isSecret }: CredentialsInOptions): string[] {
  const found = new Set<string>();
  const add = (value: string) => {
    for (const v of [value, decoded(value), decoded(value.replaceAll('+', ' '))]) if (v && v !== text) found.add(v);
  };
  const namesSecret = (name: string) => isSecretName(name) || SIGNATURE_NAME.test(name);

  const start = URL_START.exec(text);
  if (start) {
    const rest = text.slice(start[0].length);
    const { user, password } = userInfo(rest);
    if (password) add(password);
    if (user && (user.length >= TOKEN_LENGTH || (isSecret && !password))) add(user);
    for (const part of rest.split(/[?#&]/).slice(1)) {
      const { name, value } = nameAndValue(part);
      if (namesSecret(decoded(name)) || (isSecret && value.length >= SECRET_URL_VALUE_LENGTH)) add(value);
    }
  }
  if (!isSecret) return [...found];

  for (const part of settingsOf(text)) {
    const { name, value } = nameAndValue(part);
    if (namesSecret(name)) add(value);
  }
  const [, scheme, credential] = AUTH_SCHEME.exec(text) ?? [];
  if (credential) {
    add(credential);
    if (scheme!.toLowerCase() === 'basic') {
      const pair = fromBase64(credential);
      add(pair);
      add(pair.slice(pair.indexOf(':') + 1));
    }
  }
  return [...found];
}

/** The user name and password before the host, in what follows `scheme://`. */
function userInfo(rest: string): { user: string; password: string } {
  const authority = rest.slice(0, endOf(rest, /[/?#]/));
  let end = authority.lastIndexOf('@');
  // `user:pa/ss@host`: a password that should have been escaped. A host would have a port there.
  if (end < 0 && /:(?!\d*$)/.test(authority)) end = rest.indexOf('@');
  if (end < 0) return { user: '', password: '' };
  const info = rest.slice(0, end);
  const colon = info.indexOf(':');
  return colon < 0 ? { user: info, password: '' } : { user: info.slice(0, colon), password: info.slice(colon + 1) };
}

/** Where the first match of `pattern` starts in `text`, or its end. */
function endOf(text: string, pattern: RegExp): number {
  const at = text.search(pattern);
  return at < 0 ? text.length : at;
}

/** The settings of a connection string: `Server=h;Password="p;w"`, or `host=h password='p w'` when nothing in it ends with `;`. */
function settingsOf(text: string): string[] {
  if (!text.includes('=')) return [];
  const separator = text.includes(';') ? /;/ : /[\s,]/;
  const parts: string[] = [];
  let from = 0;
  let quote = '';
  for (let i = 0; i < text.length; i++) {
    const c = text.charAt(i);
    if (quote) {
      if (c === quote) quote = '';
    } else if ((c === '"' || c === "'") && text.charAt(i - 1) === '=' && text.includes(c, i + 1)) {
      quote = c;
    } else if (separator.test(c)) {
      parts.push(text.slice(from, i));
      from = i + 1;
    }
  }
  return [...parts, text.slice(from)];
}

function nameAndValue(part: string): { name: string; value: string } {
  const at = part.indexOf('=');
  if (at < 0) return { name: '', value: '' };
  const value = part.slice(at + 1).trim();
  const isQuoted = value.length > 1 && /["']/.test(value.charAt(0)) && value.endsWith(value.charAt(0));
  return { name: part.slice(0, at).trim(), value: isQuoted ? value.slice(1, -1) : value };
}

/** A URL keeps its parts percent-encoded; a client may report them decoded. */
function decoded(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text; // a stray `%`
  }
}

function fromBase64(text: string): string {
  try {
    return atob(text);
  } catch {
    return '';
  }
}
