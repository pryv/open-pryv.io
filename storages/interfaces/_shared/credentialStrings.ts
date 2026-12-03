/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * Credential strings: the one definition of "a credential" inside a stored
 * value, and the walks that seal and open them.
 *
 * In Pryv an API endpoint carries its token in the URL's user part
 * (`https://<token>@<host>/<user>/`). A string is a credential when it carries
 * a URL user part: what the API withholds from a caller shown no credentials
 * (`withoutUrlUserinfo`) is exactly what a server-written record seals at rest
 * (`sealStrings`). Usable by the storage engines and by the plugins alike.
 *
 * The user part test covers a string that is a URL, a URL inside a longer text
 * (a second one in a query or a fragment too), a URL percent-encoded in a query
 * value (`https%3A%2F%2F<token>%40<host>`), and the lenient spellings a URL
 * parser accepts for a whole string (`https:\\token@host`, `https:/token@host`).
 * Anything else is not a credential here: an e-mail address, a bare token
 * stored as a plain value, a secret in a path or a query.
 *
 * Stored form of a sealed string: `sealed:<kid>.<envelope>` (see
 * `tokenProtection.ts`). A value given from above is never a stored form: a
 * string that already starts with `sealed:` is sealed too, so it reads back as
 * itself.
 */

import { SEALED_PREFIX } from './tokenProtection.ts';

// A URL's user part inside a text: scheme, "//", then everything up to the
// "@" of the authority. Bounded quantifiers keep a long hostile text linear
// (a user part longer than 512 characters inside a text is not recognised).
const EMBEDDED_USERINFO = /([a-z][a-z0-9+.-]{0,31}:\/\/)[^\s/?#@"'<>]{1,512}@/gi;
// The same, percent-encoded in a query value.
const ENCODED_USERINFO = /([a-z][a-z0-9+.-]{0,31}%3a%2f%2f)(?:(?!%40|%2f|%3f|%23)[^\s&"'<>]){1,512}%40/gi;

// The shape of a stored envelope: the prefix, an 8-hex key id, a dot. A string
// that starts with `sealed:` without it is a value someone wrote as text.
const ENVELOPE_SHAPE = /^sealed:[0-9a-f]{8}\./;

/** Deeper than this, a walk leaves the value as it is. */
export const MAX_DEPTH = 32;

/**
 * `value` with the user part of every URL in it removed. A string that is a
 * URL with a user part (no whitespace) is rebuilt from the parsed URL, so a
 * spelling the parser accepts cannot keep the token; it comes back
 * normalised. Then every URL inside the result is handled too. A string
 * without a URL user part is returned unchanged.
 */
export function withoutUrlUserinfo (value: string): string {
  return strippedOfUserinfo(value, null);
}

/**
 * A user part taken out of a string, and the URL it was in without it (decoded
 * when it was percent-encoded, cut after 512 characters of what follows the
 * user part; null when it cannot be told). `whole`: the string is that URL.
 */
export type TakenUserinfo = { userinfo: string; url: string | null; whole: boolean };

/** `withoutUrlUserinfo`, with every user part it removes: nothing is removed that is not listed. */
export function takeUrlUserinfo (value: string): { value: string; taken: TakenUserinfo[] } {
  const taken: TakenUserinfo[] = [];
  return { value: strippedOfUserinfo(value, taken), taken };
}

/** The one place that removes user parts; each is added to `taken` when there is one to fill. */
function strippedOfUserinfo (value: string, taken: TakenUserinfo[] | null): string {
  if (!value.includes('@') && !/%40/i.test(value)) return value;
  let out = value;
  // With whitespace it is a text, not one URL (the parser would percent-encode it).
  if (!/\s/.test(value)) {
    try {
      const url = new URL(value);
      if (url.username !== '' || url.password !== '') {
        const userinfo = url.password === '' ? url.username : url.username + ':' + url.password;
        url.username = '';
        url.password = '';
        out = url.toString();
        taken?.push({ userinfo: decoded(userinfo) ?? userinfo, url: out, whole: true });
      }
    } catch {
      // Not a URL as a whole: only the URLs inside it.
    }
  }
  // The same patterns with and without a list to fill; without one, nothing
  // but the replacement (it runs on API answers).
  if (taken == null) return out.replace(EMBEDDED_USERINFO, '$1').replace(ENCODED_USERINFO, '$1');
  out = out.replace(EMBEDDED_USERINFO, (match: string, scheme: string, offset: number, text: string) => {
    const userinfo = match.slice(scheme.length, -1);
    const rest = /^[^\s"'<>]*/.exec(text.slice(offset + match.length, offset + match.length + MAX_REST))?.[0] ?? '';
    taken.push({ userinfo: decoded(userinfo) ?? userinfo, url: scheme + rest, whole: false });
    return scheme;
  });
  return out.replace(ENCODED_USERINFO, (match: string, scheme: string, offset: number, text: string) => {
    const userinfo = match.slice(scheme.length, -'%40'.length);
    const rest = /^[^\s&"'<>]*/.exec(text.slice(offset + match.length, offset + match.length + MAX_REST))?.[0] ?? '';
    taken.push({ userinfo: decoded(userinfo) ?? userinfo, url: decoded(scheme + rest) ?? decoded(scheme + (/^[a-z0-9.-]*/i.exec(rest)?.[0] ?? '')), whole: false });
    return scheme;
  });
}

const MAX_REST = 512;

function decoded (text: string): string | null {
  try {
    return decodeURIComponent(text);
  } catch {
    return null;
  }
}

/** Whether a string carries a URL user part (a credential). */
export function hasUrlUserinfo (value: string): boolean {
  return withoutUrlUserinfo(value) !== value;
}

/** Whether a string from above is stored sealed: a credential, or a text that looks like a stored form. */
export function needsSeal (value: string): boolean {
  return hasUrlUserinfo(value) || value.startsWith(SEALED_PREFIX);
}

/** Whether a stored string is an envelope (`sealed:<8 hex>.…`). */
export function isEnvelope (value: unknown): value is string {
  return typeof value === 'string' && ENVELOPE_SHAPE.test(value);
}

/**
 * A deep copy of `value` with every string that `needsSeal` replaced by
 * `seal(string)`. Never mutates the input; an own key named `__proto__` is
 * kept as data. Deeper than MAX_DEPTH the value is copied as it is.
 */
export function sealStrings (value: unknown, seal: (clear: string) => string, depth: number = 0): unknown {
  if (typeof value === 'string') return needsSeal(value) ? seal(value) : value;
  if (value == null || typeof value !== 'object') return value;
  if (depth >= MAX_DEPTH) return value;
  if (Array.isArray(value)) return value.map((v) => sealStrings(v, seal, depth + 1));
  return Object.fromEntries(Object.entries(value as Record<string, unknown>)
    .map(([k, v]) => [k, sealStrings(v, seal, depth + 1)]));
}

/**
 * A deep copy of a stored `value` with every envelope opened by `open` (which
 * throws when it does not open). A string that starts with `sealed:` without
 * the envelope shape is returned as stored. An envelope that does not open
 * becomes `null`, and its path (`a.b[0]`, never the value) is listed in
 * `unreadable`; nothing throws.
 */
export function openStrings (value: unknown, open: (stored: string) => string): { value: unknown; unreadable: string[] } {
  const unreadable: string[] = [];
  const walk = (v: unknown, path: string, depth: number): unknown => {
    if (typeof v === 'string') {
      if (!isEnvelope(v)) return v;
      try {
        return open(v);
      } catch {
        unreadable.push(path === '' ? '$' : path);
        return null;
      }
    }
    if (v == null || typeof v !== 'object') return v;
    if (depth >= MAX_DEPTH) return v;
    if (Array.isArray(v)) return v.map((x, i) => walk(x, path + '[' + i + ']', depth + 1));
    return Object.fromEntries(Object.entries(v as Record<string, unknown>)
      .map(([k, x]) => [k, walk(x, path === '' ? k : path + '.' + k, depth + 1)]));
  };
  return { value: walk(value, '', 0), unreadable };
}

/** Whether some string in `value` (to MAX_DEPTH) satisfies `test`. */
function someString (value: unknown, test: (s: string) => boolean, depth: number = 0): boolean {
  if (typeof value === 'string') return test(value);
  if (value == null || typeof value !== 'object' || depth >= MAX_DEPTH) return false;
  const items = Array.isArray(value) ? value : Object.values(value as Record<string, unknown>);
  return items.some((v) => someString(v, test, depth + 1));
}

/** Whether `value` holds a credential in clear (a string with a URL user part). */
export function hasClearCredential (value: unknown): boolean {
  return someString(value, hasUrlUserinfo);
}

/** Whether `value` holds a stored envelope. */
export function hasSealedString (value: unknown): boolean {
  return someString(value, (s) => ENVELOPE_SHAPE.test(s));
}
