/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * Declarative reconciliation of content-query acceleration indexes.
 *
 * Operators declare paths in `storages.contentIndexes` (platform-wide
 * config); this module makes the `events` table's `pryv_cq_*` indexes and
 * statistics objects match the declaration: missing ones are created (indexes
 * CONCURRENTLY, so writes to `events` go on during the build), then undeclared
 * or invalid ones are dropped (CONCURRENTLY too), except an index another
 * session is still building. Creating before dropping keeps an upgraded
 * declaration served while its new indexes are built. It runs on a connection
 * of its own, under an advisory lock.
 *
 * Indexes are pure acceleration: content queries are correct without
 * them (sequential scan). Per declared path (shapes in `contentIndexShape.ts`):
 * - `_ju`: B-tree on (account, jsonb value), partial on the values it can
 *   hold; serves eq / in / range conditions (they compare in the jsonb domain).
 *   The account leads because the table is shared: a lookup reads its own
 *   account's entries only.
 * - `_tp`: B-tree on (account, start of the string, text_pattern_ops),
 *   partial on strings; serves prefix.
 * - `_st` (not for the root `$`): statistics on the jsonb value. The planner
 *   does not use the statistics of a partial expression index when it
 *   estimates a condition: without these it estimates an `eq` at 0.5 % of
 *   the table and a 100-value `in` at half of it, and reads by type instead.
 *   The root value is a plain column, with statistics of its own.
 */

import { createRequire } from 'node:module';
import type { Logger } from '@pryv/boiler';
import { acquireAdvisoryLock, releaseAdvisoryLock } from './advisoryLock.ts';
import { valueIndexPredicate, prefixIndexKey, setDeclaredPaths, setServedDeclarations } from './contentIndexShape.ts';
const require = createRequire(import.meta.url);

const crypto = require('node:crypto');
const { parseJsonPath } = require('../../../shared/contentQueryConditions.ts');

type QueryResult = { rows: Array<Record<string, unknown>> };
type ClientLike = { query: (sql: string, params?: unknown[]) => Promise<QueryResult> };
/** The part of DatabasePG used here: a connection outside its pools. */
type DbLike = { connectDedicated: (applicationName: string) => Promise<ClientLike & { end: () => Promise<void> }> };
type IndexDeclaration = { field?: 'content' | 'clientData'; path: string; types?: string[] };
/** One object a declaration asks for: an index or a statistics object. */
type ManagedObject = { name: string; kind: 'index' | 'statistics'; sql: string };
/**
 * Names of indexes and statistics objects. `building`: invalid indexes another
 * session is still building, left as they are.
 */
type ReconcileSummary = { created: string[]; dropped: string[]; kept: string[]; building: string[] };

const INDEX_PREFIX = 'pryv_cq_';

// Advisory-lock key of the reconciliation ('prcq' in hex), apart from the
// schema and time-index keys: two runs at once (a booting core and an
// operator CLI calling `storages.init`) would otherwise drop each other's
// CONCURRENTLY build, which reads as an invalid index while it runs.
const CONTENT_INDEXES_LOCK_KEY = 0x70726371;
const LOCK_LABEL = 'content-query indexes';
const TYPE_REGEXP = /^[a-zA-Z0-9*/:_-]+$/;

export { reconcileContentIndexes, buildIndexStatements };
export type { IndexDeclaration, ManagedObject, ReconcileSummary };

/** A LIKE pattern matching names that start with `prefix` literally (`_` and `%` escaped). */
function likePrefix (prefix: string): string {
  return prefix.replace(/[\\%_]/g, (c) => '\\' + c) + '%';
}

/** A double-quoted SQL identifier. */
function quoteIdentifier (name: string): string {
  return '"' + name.replace(/"/g, '""') + '"';
}

/** A declaration checked: its field, path segments (null for the root) and types. */
function checkDeclaration (declaration: IndexDeclaration): { field: 'content' | 'clientData'; segments: string[] | null; types: string[] } {
  if (declaration == null || typeof declaration !== 'object') {
    throw new Error('Invalid storages.contentIndexes entry: expected an object with a "path".');
  }
  const field = declaration.field ?? 'content';
  if (field !== 'content' && field !== 'clientData') {
    throw new Error(`Invalid storages.contentIndexes entry: field must be 'content' or 'clientData' (got '${String(declaration.field)}').`);
  }
  if (typeof declaration.path !== 'string' || declaration.path.length === 0) {
    throw new Error('Invalid storages.contentIndexes entry: missing "path".');
  }
  const segments: string[] | null = parseJsonPath(declaration.path); // throws on bad grammar
  const types = declaration.types ?? [];
  if (!Array.isArray(types) || types.some((t) => typeof t !== 'string' || !TYPE_REGEXP.test(t))) {
    throw new Error(`Invalid storages.contentIndexes entry for path '${declaration.path}': "types" must be an array of event types.`);
  }
  return { field, segments, types };
}

/**
 * Build the statements (and names) of the indexes and statistics object of
 * one declaration. Throws on invalid declarations: config errors should fail
 * loudly at boot.
 */
function buildIndexStatements (declaration: IndexDeclaration): ManagedObject[] {
  const { field, segments, types } = checkDeclaration(declaration);

  const column = field === 'clientData' ? 'client_data' : 'content';
  const pathLiteral = segments === null
    ? null
    : `'{${segments.map((s: string) => `"${s}"`).join(',')}}'`;
  const jsonbExpr = pathLiteral === null ? column : `(${column} #> ${pathLiteral})`;
  const textExpr = pathLiteral === null ? `(${column} #>> '{}')` : `(${column} #>> ${pathLiteral})`;
  const typesPredicate = types.length > 0 ? ` AND type IN (${types.map((t) => `'${t}'`).join(', ')})` : '';

  const hash: string = crypto.createHash('sha1')
    .update(`${field}\n${declaration.path}\n${[...types].sort().join(',')}`)
    .digest('hex').slice(0, 12);
  const baseName = `${INDEX_PREFIX}${hash}`;

  const objects: ManagedObject[] = [
    {
      name: `${baseName}_ju`,
      kind: 'index',
      sql: `CREATE INDEX CONCURRENTLY IF NOT EXISTS ${baseName}_ju ON events (user_id, (${jsonbExpr})) WHERE ${valueIndexPredicate(jsonbExpr, textExpr)}${typesPredicate}`
    },
    {
      name: `${baseName}_tp`,
      kind: 'index',
      sql: `CREATE INDEX CONCURRENTLY IF NOT EXISTS ${baseName}_tp ON events (user_id, (${prefixIndexKey(textExpr)}) text_pattern_ops) WHERE jsonb_typeof(${jsonbExpr}) = 'string'${typesPredicate}`
    }
  ];
  if (segments !== null) {
    objects.push({ name: `${baseName}_st`, kind: 'statistics', sql: `CREATE STATISTICS IF NOT EXISTS ${baseName}_st ON (${jsonbExpr}) FROM events` });
  }
  return objects;
}

/**
 * Make the events table's `pryv_cq_*` indexes and statistics objects match
 * the declarations. Runs on a connection of its own outside the pools, holding
 * an advisory lock (one run at a time across processes, polled: see
 * `advisoryLock.ts`), with no statement or lock time limit; the connection is
 * ended afterwards, which releases the lock whatever happened. The
 * declarations are checked first, then handed to the SQL compile of this
 * process with the database's encoding (`setDeclaredPaths`), so its reads on
 * declared paths are written for the indexes.
 */
async function reconcileContentIndexes (db: DbLike, declarations: unknown, logger: Logger): Promise<ReconcileSummary> {
  const declared = (declarations ?? []) as IndexDeclaration[];
  if (!Array.isArray(declared)) {
    throw new Error('Invalid storages.contentIndexes: expected an array.');
  }
  const desired = new Map<string, ManagedObject>();
  for (const declaration of declared) {
    for (const object of buildIndexStatements(declaration)) {
      desired.set(object.name, object);
    }
  }
  const paths = declared.map(checkDeclaration);

  const client = await db.connectDedicated('open-pryv.io content-query indexes');
  try {
    // The units `length` and `left` count in (bytes in a SQL_ASCII database),
    // which the compile must count in too.
    const encodingRes = await client.query('SHOW server_encoding');
    setDeclaredPaths(paths, String(encodingRes.rows[0]?.server_encoding ?? 'UTF8'));
    await client.query('SET statement_timeout = 0');
    await client.query('SET lock_timeout = 0');
    await acquireAdvisoryLock(client, CONTENT_INDEXES_LOCK_KEY, logger, { label: LOCK_LABEL, holderDoing: 'reconciling them' });
    let failed = false;
    try {
      const summary = await reconcileLocked(client, desired, logger);
      // The reads lean on an index only once it is valid: a declaration with
      // an index another session is still building is left out.
      const building = new Set(summary.building);
      setServedDeclarations(declared.flatMap((declaration, i) =>
        buildIndexStatements(declaration).some((o) => o.kind === 'index' && building.has(o.name)) ? [] : [paths[i]]));
      return summary;
    } catch (err) {
      failed = true;
      throw err;
    } finally {
      // After a failed statement the connection may be gone: ending it
      // releases the lock.
      if (!failed) await releaseAdvisoryLock(client, CONTENT_INDEXES_LOCK_KEY, logger, LOCK_LABEL);
    }
  } finally {
    await client.end().catch(() => {});
  }
}

async function reconcileLocked (db: ClientLike, desired: Map<string, ManagedObject>, logger: Logger): Promise<ReconcileSummary> {
  const summary: ReconcileSummary = { created: [], dropped: [], kept: [], building: [] };

  // Existing pryv_cq_* indexes + validity (a failed CONCURRENTLY build
  // leaves an INVALID index behind that IF NOT EXISTS would keep), and
  // whether another session is building one (it reads as invalid meanwhile).
  const existingRes = await db.query(`
    SELECT c.relname AS name, i.indisvalid AS valid,
      EXISTS (SELECT 1 FROM pg_stat_progress_create_index p WHERE p.index_relid = i.indexrelid) AS building
    FROM pg_index i
    JOIN pg_class c ON c.oid = i.indexrelid
    JOIN pg_class t ON t.oid = i.indrelid
    WHERE t.relname = 'events' AND c.relname LIKE $1`, [likePrefix(INDEX_PREFIX)]);
  const existing = new Map<string, boolean>(
    existingRes.rows.map((r) => [r.name as string, r.valid === true])
  );
  const building = new Set<string>(existingRes.rows.filter((r) => r.valid !== true && r.building === true).map((r) => r.name as string));

  // An index another session is still building: left alone (dropping it
  // would cancel that build), neither dropped nor created here.
  for (const name of building) {
    logger.warn(`content-query index ${name} is being built by another session: left as it is, reconciled at the next start`);
    summary.building.push(name);
    existing.delete(name);
    desired.delete(name);
  }

  // Existing pryv_cq_* statistics objects of the events table.
  const statisticsRes = await db.query(`
    SELECT s.stxname AS name
    FROM pg_statistic_ext s
    JOIN pg_class t ON t.oid = s.stxrelid
    WHERE t.relname = 'events' AND s.stxname LIKE $1`, [likePrefix(INDEX_PREFIX)]);
  const existingStatistics = new Set<string>(statisticsRes.rows.map((r) => r.name as string));

  // A catalog name: quoted, so it is dropped exactly as named
  const dropIndex = async (name: string): Promise<void> => {
    await db.query(`DROP INDEX CONCURRENTLY IF EXISTS ${quoteIdentifier(name)}`);
    summary.dropped.push(name);
    existing.delete(name);
  };

  // 1. Declared but invalid: dropped, recreated below
  for (const [name, valid] of existing) {
    if (desired.has(name) && !valid) await dropIndex(name);
  }

  // 2. Create missing, before anything undeclared goes: an upgraded
  // declaration (a new index shape) stays served while it is built.
  for (const [name, { kind, sql }] of desired) {
    if (kind === 'index' ? existing.has(name) : existingStatistics.has(name)) {
      summary.kept.push(name);
      continue;
    }
    await db.query(sql);
    summary.created.push(name);
  }

  // 3. Drop undeclared
  for (const name of [...existing.keys()]) {
    if (!desired.has(name)) await dropIndex(name);
  }
  for (const name of existingStatistics) {
    if (desired.has(name)) continue;
    await db.query(`DROP STATISTICS IF EXISTS ${quoteIdentifier(name)}`);
    summary.dropped.push(name);
  }

  // 4. Refresh planner statistics after changes: a new statistics object is
  // empty until then, and without it the planner can pick poor plans (e.g.
  // for `= ANY(jsonb[])`) until the next autovacuum ANALYZE.
  if (summary.created.length > 0 || summary.dropped.length > 0) {
    await db.query('ANALYZE events');
  }

  if (summary.created.length > 0 || summary.dropped.length > 0) {
    logger.info(`content-query indexes reconciled: created [${summary.created.join(', ')}], dropped [${summary.dropped.join(', ')}], kept ${summary.kept.length}`);
  } else {
    logger.debug(`content-query indexes in sync (${summary.kept.length} kept)`);
  }
  return summary;
}
