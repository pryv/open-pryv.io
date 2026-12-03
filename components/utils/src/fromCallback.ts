/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * Calls a function that takes a node-style `(err, value)` callback and returns
 * a Promise of the value.
 *
 *   await fromCallback((cb) => storage.findOne(user, query, options, cb));
 */
function fromCallback<T = unknown> (fn: (cb: (err: unknown, value: T) => void) => void): Promise<T> {
  return new Promise((resolve, reject) => {
    fn((err: unknown, value: T) => {
      if (err) reject(err);
      else resolve(value);
    });
  });
}

export { fromCallback };
