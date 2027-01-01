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
 * Bounds are in the units of PostgreSQL's `length` and `left`, and the
 * compile must count them the same way (`serverLength`), or it would add a
 * clause that drops rows:
 * - characters (code points, as JavaScript counts them) in every server
 *   encoding but `SQL_ASCII`; a character takes at most 4 bytes, so an entry
 *   holds at most about 2 kB;
 * - bytes in a `SQL_ASCII` database, where PostgreSQL stores the client's
 *   UTF-8 bytes as they come and counts each byte as a character; there the
 *   compile counts UTF-8 bytes. The reconciler reads the encoding
 *   (`setDeclaredPaths`).
 * Events left out are still found: by a scan, read for read.
 *
 * The planner uses a partial index only for a read whose conditions imply its
 * predicate, and an expression index only for a condition on the same
 * expression. So a read on a declared path repeats them (`indexClauseOf`):
 * the predicate for `eq` / `in` whose string values all fit, the key for a
 * `prefix`. Neither changes a result: a value that fits can only equal a
 * stored value that fits too, and a string that starts with a prefix has a
 * key that starts with the prefix's first `PREFIX_INDEX_CHARS` characters
 * (`prefixKeyStart`; the whole prefix when it fits, and then the two
 * conditions are the same). Range conditions need nothing: their
 * `jsonb_typeof(...) = 'number'` implies the predicate.
 */

import type { NormalizedCondition, ScalarValue } from '../../../shared/contentQueryConditions.ts';

const MAX_INDEXED_STRING_CHARS = 512;
const PREFIX_INDEX_CHARS = 256;

type IndexedField = 'content' | 'clientData';
/**
 * `value`: the value index predicate; `prefix`: the prefix index key, matched
 * with the condition's own pattern; `prefixStart`: the key, matched with the
 * start of a prefix longer than the key (a pattern of its own).
 */
type IndexClause = 'value' | 'prefix' | 'prefixStart' | null;

/** The declared (field, path) pairs, as the last reconciliation of this process saw them. */
let declaredPaths: ReadonlySet<string> = new Set();
/**
 * The declarations whose indexes the last reconciliation of this process left
 * valid, by (field, path): the `types` of each (empty for every type). This
 * process's view at its last reconciliation: an index dropped or replaced
 * afterwards by another process stays counted on until this one restarts; the
 * count's time limit (`INDEXED_LOOKUP_COUNT_MS` in the events store) bounds
 * what such a read costs.
 */
let servedDeclarations: ReadonlyMap<string, ReadonlyArray<readonly string[]>> = new Map();
/** Whether the database counts text in bytes (`SQL_ASCII`), as the last reconciliation saw it. */
let countsBytes = false;

export {
  MAX_INDEXED_STRING_CHARS, PREFIX_INDEX_CHARS,
  valueIndexPredicate, prefixIndexKey, setDeclaredPaths, setServedDeclarations, indexClauseOf, indexServes, prefixKeyStart, serverLength
};
export type { IndexClause };

function pathKey (field: IndexedField, segments: string[] | null): string {
  return JSON.stringify([field, segments]);
}

/**
 * Record the paths declared in `storages.contentIndexes` and the database's
 * `server_encoding` (called by the reconciler).
 */
function setDeclaredPaths (paths: Array<{ field: IndexedField, segments: string[] | null }>, serverEncoding: string = 'UTF8'): void {
  declaredPaths = new Set(paths.map((p) => pathKey(p.field, p.segments)));
  countsBytes = serverEncoding.toUpperCase() === 'SQL_ASCII';
  servedDeclarations = new Map(); // until the reconciliation says which indexes are there
}

/**
 * Record the declarations whose indexes are valid (called by the reconciler
 * once the indexes are built or found; one still being built by another
 * session is left out).
 */
function setServedDeclarations (declarations: Array<{ field: IndexedField, segments: string[] | null, types: string[] }>): void {
  const served = new Map<string, Array<readonly string[]>>();
  for (const { field, segments, types } of declarations) {
    const key = pathKey(field, segments);
    served.set(key, [...(served.get(key) ?? []), [...types]]);
  }
  servedDeclarations = served;
}

/**
 * Whether an index of a declared path can serve `condition` in a read whose
 * type filter is `readTypes` (null: none): the condition carries an index
 * clause, and a valid index of its path holds every type the read can return.
 * A declaration restricted by `types` is an index with `type IN (...)` in its
 * predicate, which the planner uses only for a read of exact types among them.
 */
function indexServes (condition: NormalizedCondition, readTypes: readonly string[] | null): boolean {
  if (indexClauseOf(condition) == null) return false;
  const declarations = servedDeclarations.get(pathKey(condition.field, condition.path));
  if (declarations == null) return false;
  return declarations.some((types) => types.length === 0 ||
    (readTypes != null && readTypes.length > 0 && readTypes.every((t) => !t.includes('*') && types.includes(t))));
}

/** The length of one character as the server counts it. */
function unitsOf (character: string): number {
  return countsBytes ? Buffer.byteLength(character, 'utf8') : 1;
}

/**
 * Length as PostgreSQL's `length` and `left` count it: code points, or UTF-8
 * bytes in a `SQL_ASCII` database.
 */
function serverLength (s: string): number {
  return countsBytes ? Buffer.byteLength(s, 'utf8') : [...s].length;
}

/**
 * The longest start of `prefix` the prefix index key holds, cut between
 * characters: `prefix` itself when it fits.
 */
function prefixKeyStart (prefix: string): string {
  if (serverLength(prefix) <= PREFIX_INDEX_CHARS) return prefix;
  let start = '';
  let length = 0;
  for (const character of prefix) {
    length += unitsOf(character);
    if (length > PREFIX_INDEX_CHARS) break;
    start += character;
  }
  return start;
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
 * `prefix` or `prefixStart` (the prefix index key), or none (the path is not
 * declared, or the condition is one an index would not hold).
 */
function indexClauseOf (condition: NormalizedCondition): IndexClause {
  if (!declaredPaths.has(pathKey(condition.field, condition.path))) return null;
  switch (condition.op) {
    case 'eq':
    case 'in': {
      const values: ScalarValue[] = Array.isArray(condition.value) ? condition.value : [condition.value as ScalarValue];
      const fit = values.every((v) => typeof v !== 'string' || serverLength(v) <= MAX_INDEXED_STRING_CHARS);
      return fit ? 'value' : null;
    }
    case 'prefix':
      return serverLength(condition.value as string) <= PREFIX_INDEX_CHARS ? 'prefix' : 'prefixStart';
    default:
      return null;
  }
}
