/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * The exclusive upper bound of the keys starting with `prefix`, in byte order
 * (SQLite's BINARY collation, PostgreSQL's `COLLATE "C"`; UTF-8 bytes sort as
 * the code points): `prefix` with its last character replaced by the next
 * one. A prefix scan is then `key >= prefix AND key < bound`, exact and
 * case-sensitive, where `LIKE prefix || '%'` reads `_` and `%` in the prefix
 * as wildcards and, on SQLite, compares ASCII letters in any case.
 */
export function keyPrefixUpperBound (prefix: string): string {
  const chars = Array.from(prefix);
  const last = chars.pop()?.codePointAt(0);
  if (last == null) throw new Error('key prefix scan: the prefix must not be empty');
  if (last === 0x10ffff) throw new Error('key prefix scan: the prefix must not end with U+10FFFF');
  // The next code point; surrogate code points are not characters.
  const next = last + 1 === 0xd800 ? 0xe000 : last + 1;
  return chars.join('') + String.fromCodePoint(next);
}
