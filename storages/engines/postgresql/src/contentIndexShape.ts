/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * The shape of the content-query indexes, shared by the reconciler that
 * builds them and the SQL compile of the conditions they serve.
 *
 * A B-tree entry holds at most about 2.7 kB, so an index on an unbounded
 * value makes the insert of an event carrying a large one fail. Each index
 * therefore holds bounded values only:
 * - the value index holds numbers, booleans and strings of at most
 *   `MAX_INDEXED_STRING_CHARS` characters (partial predicate
 *   `valueIndexPredicate`);
 * - the prefix index holds the first `PREFIX_INDEX_CHARS` characters of a
 *   string (`prefixIndexKey`).
 * Bounds count characters, not bytes: a character takes at most 4 bytes in
 * any server encoding (so at most about 2 kB here), and the count is the same
 * in JavaScript (code points) and in PostgreSQL whatever the encoding.
 * Events left out are still found: by a scan, read for read.
 *
 * The planner uses a partial index only for a read whose conditions imply its
 * predicate, and an expression index only for a condition on the same
 * expression. So a read on a declared path repeats them (`indexClauseOf`):
 * the predicate for `eq` / `in` whose string values all fit, the key for a
 * `prefix` that fits. Neither changes a result: a value that fits can only
 * equal a stored value that fits too, and a prefix no longer than the key
 * matches a string exactly when it matches the string's key. Range conditions
 * need nothing: their `jsonb_typeof(...) = 'number'` implies the predicate.
 */

import type { NormalizedCondition, ScalarValue } from '../../../shared/contentQueryConditions.ts';

const MAX_INDEXED_STRING_CHARS = 512;
const PREFIX_INDEX_CHARS = 256;

type IndexedField = 'content' | 'clientData';
type IndexClause = 'value' | 'prefix' | null;

/** The declared (field, path) pairs, as the last reconciliation of this process saw them. */
let declaredPaths: ReadonlySet<string> = new Set();

export {
  MAX_INDEXED_STRING_CHARS, PREFIX_INDEX_CHARS,
  valueIndexPredicate, prefixIndexKey, setDeclaredPaths, indexClauseOf
};
export type { IndexClause };

function pathKey (field: IndexedField, segments: string[] | null): string {
  return JSON.stringify([field, segments]);
}

/** Record the paths declared in `storages.contentIndexes` (called by the reconciler). */
function setDeclaredPaths (paths: Array<{ field: IndexedField, segments: string[] | null }>): void {
  declaredPaths = new Set(paths.map((p) => pathKey(p.field, p.segments)));
}

/** Characters as PostgreSQL's `length` and `left` count them (code points). */
function charCount (s: string): number {
  return [...s].length;
}

/** Partial predicate of the value index: the values it holds. */
function valueIndexPredicate (jsonbExpr: string, textExpr: string): string {
  return `(jsonb_typeof(${jsonbExpr}) IN ('number', 'boolean') OR ` +
    `(jsonb_typeof(${jsonbExpr}) = 'string' AND length(${textExpr}) <= ${MAX_INDEXED_STRING_CHARS}))`;
}

/** Key of the prefix index: the start of the text value. */
function prefixIndexKey (textExpr: string): string {
  return `left(${textExpr}, ${PREFIX_INDEX_CHARS})`;
}

/**
 * Which index clause a condition carries: `value` (the value index predicate),
 * `prefix` (the prefix index key), or none (the path is not declared, or the
 * condition is one an index would not hold).
 */
function indexClauseOf (condition: NormalizedCondition): IndexClause {
  if (!declaredPaths.has(pathKey(condition.field, condition.path))) return null;
  switch (condition.op) {
    case 'eq':
    case 'in': {
      const values: ScalarValue[] = Array.isArray(condition.value) ? condition.value : [condition.value as ScalarValue];
      const fit = values.every((v) => typeof v !== 'string' || charCount(v) <= MAX_INDEXED_STRING_CHARS);
      return fit ? 'value' : null;
    }
    case 'prefix':
      return charCount(condition.value as string) <= PREFIX_INDEX_CHARS ? 'prefix' : null;
    default:
      return null;
  }
}
