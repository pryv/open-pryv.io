/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * Tests only: empties the platform trail of the test core, its records and
 * its audit chain (head, chain rows, checkpoints), on either audit engine, so
 * that the records a test writes next sit in the chain in their time order,
 * as in a trail written live. A record written with an old time above newer
 * ones in the chain is never removed by a prune before them (the cut of a
 * prune keeps no chained record below it), so a retention test starts here.
 */

const PLATFORM_TRAIL_USER_ID = 'platform-trail';

type SqliteLike = { prepare: (sql: string) => { run: (...args: unknown[]) => unknown } };
type PgLike = { query: (sql: string, values?: unknown[]) => Promise<unknown> };

export async function emptyPlatformTrail (trail: { db?: unknown }): Promise<void> {
  const db = trail.db as Partial<SqliteLike & PgLike> | undefined;
  if (db == null) throw new Error('emptyPlatformTrail: the trail exposes no database handle');
  if (typeof db.prepare === 'function') {
    for (const table of ['events', 'audit_chain', 'audit_chain_head', 'audit_checkpoints']) db.prepare(`DELETE FROM ${table}`).run();
    return;
  }
  if (typeof db.query === 'function') {
    for (const table of ['audit_events', 'audit_chain', 'audit_chain_head', 'audit_checkpoints']) {
      await db.query(`DELETE FROM ${table} WHERE user_id = $1`, [PLATFORM_TRAIL_USER_ID]);
    }
    return;
  }
  throw new Error('emptyPlatformTrail: unknown audit engine handle');
}
