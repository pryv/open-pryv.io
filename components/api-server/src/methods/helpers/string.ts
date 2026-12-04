/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import type {} from 'node:fs';

/**
 * Checks on client-chosen ids and tokens, and the method-id field-key sanitizer.
 */

function isReservedId (s: string) {
  switch (s) {
    case 'null':
    case 'undefined':
    case '*':
    case '..': // the SQLite engine's tag on every event
      return true;
    default:
      return false;
  }
}

/**
 * Whether a client-chosen access token is refused: the reserved ids, plus the
 * names of built-in object properties (`__proto__`, `constructor`,
 * `toString`, ...) and `prototype`, which must never become lookup keys.
 */
function isReservedToken (s: string) {
  return isReservedId(s) || isBuiltInPropertyName(s);
}

/**
 * Whether `s` names a built-in object property (`__proto__`, `constructor`,
 * `toString`, ...) or is `prototype`: such a name is refused where it would
 * become a key of a plain object (stream ids, client-chosen tokens).
 */
function isBuiltInPropertyName (s: string) {
  return s === 'prototype' || Object.hasOwn(Object.prototype, s);
}

function sanitizeFieldKey (s: string) {
  // Every dot: a method id may have more than one (`account.externalIds.claim`),
  // and the storage update path allows at most one.
  return (s[0] === '$' ? '_' + s.substr(1) : s).replaceAll('.', ':');
}

export { isReservedId, isReservedToken, isBuiltInPropertyName, sanitizeFieldKey };
