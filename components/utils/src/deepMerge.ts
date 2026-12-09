/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * Recursively merge source objects into target, mutating target in place.
 * Returns target (a new object when it is null).
 *
 * Plain-object values are merged recursively; arrays, primitives and class
 * instances replace the target value, and an undefined source value is
 * skipped. A plain object assigned to the target is a copy (at every depth),
 * so merging a later source never writes into an earlier one. Unlike lodash's
 * `_.merge`, arrays are not merged by index and, like class instances, not
 * cloned: they are shared with their source.
 *
 * Prototype safe: an own `__proto__` key (which `JSON.parse` creates) is
 * skipped, and the merge only recurses into the target's OWN properties, so
 * no source can write into `Object.prototype` or a class prototype.
 */
function deepMerge (target: Record<string, unknown> | null | undefined, ...sources: Array<Record<string, unknown> | null | undefined>): Record<string, unknown> {
  if (target == null) target = {};
  for (const source of sources) {
    if (source == null) continue;
    for (const key of Object.keys(source)) {
      if (key === '__proto__') continue;
      const sv = source[key];
      // An undefined source value is always skipped (lodash _.merge skips it
      // when the destination already has a value), so callers that pass
      // `{ password: undefined }` to override-or-keep don't accidentally
      // wipe the existing value.
      if (sv === undefined) continue;
      const tv = Object.hasOwn(target, key) ? target[key] : undefined;
      if (!isPlainObject(sv)) {
        target[key] = sv;
      } else if (!isPlainObject(tv)) {
        target[key] = deepMerge(Object.create(Object.getPrototypeOf(sv)), sv);
      } else if (tv !== sv) {
        deepMerge(tv, sv);
      }
    }
  }
  return target;
}

function isPlainObject (v: unknown): v is Record<string, unknown> {
  if (v === null || typeof v !== 'object') return false;
  if (Array.isArray(v)) return false;
  if (v === Object.prototype) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

export { deepMerge };
