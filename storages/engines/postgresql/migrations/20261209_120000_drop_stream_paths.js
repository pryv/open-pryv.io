/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
'use strict';

/**
 * Drop the stream path columns: `streams.path` and `event_streams.stream_path`
 * (and their managed-store twins `managed_streams.path`,
 * `managed_event_streams.stream_path`), with their indexes (`idx_stream_path`,
 * `idx_es_path`, `idx_mstream_path`, `idx_mes_path`, dropped with the column).
 * The path was set when a stream was created and never recomputed when it
 * moved; no query read it, and each event write paid one lookup per stream to
 * copy it. Fresh databases are created without them; this migration brings
 * existing deployments in line. The code of this release no longer writes
 * them: the migration must run before the API serves (the master runs it at
 * start unless `migrations.autoRunOnStart` is false).
 *
 * A column drop marks the column dropped (no table rewrite): quick on a large
 * table, under a short exclusive lock of each table.
 *
 * Idempotent: DROP COLUMN IF EXISTS, ALTER TABLE IF EXISTS (the managed tables
 * exist only where the managed store was ever active). Safe to re-run.
 */
module.exports = {
  async up (context) {
    await context.db.query('ALTER TABLE IF EXISTS streams DROP COLUMN IF EXISTS path');
    await context.db.query('ALTER TABLE IF EXISTS event_streams DROP COLUMN IF EXISTS stream_path');
    await context.db.query('ALTER TABLE IF EXISTS managed_streams DROP COLUMN IF EXISTS path');
    await context.db.query('ALTER TABLE IF EXISTS managed_event_streams DROP COLUMN IF EXISTS stream_path');
  }
};
