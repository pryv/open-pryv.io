/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const cuid = require('cuid');

/**
 * A name (username, user id, core id, store name) never used before:
 * `prefix` followed by the END of a cuid, at most `maxLength` characters.
 *
 * Never build such a name from the START of a cuid. A cuid is `c`, a timestamp,
 * a per-process counter, a host fingerprint, then random characters: its head
 * is the same for two names made in the same millisecond by two processes (a
 * test and the core it spawned), and a short head is the same for every name
 * made within the same second or minute. Its tail is random.
 *
 * - `prefix` is kept as given (not lowercased): pass a valid one.
 * - The random part is lowercase letters and digits, at least 6 characters
 *   (`maxLength - prefix.length`), the whole cuid when that is 25 or more.
 */
function uniqueName (prefix: string = 'c', maxLength: number = 20): string {
  const tailLength = maxLength - prefix.length;
  if (tailLength < 6) {
    throw new Error(`uniqueName: prefix "${prefix}" leaves ${tailLength} random characters within ${maxLength} (6 at least)`);
  }
  const id: string = cuid().toLowerCase().replace(/[^a-z0-9]/g, '');
  return prefix + id.slice(-tailLength);
}

export { uniqueName };
