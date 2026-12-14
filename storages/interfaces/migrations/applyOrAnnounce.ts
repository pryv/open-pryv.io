/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * Boot-time migration policy: apply pending migrations, or announce that
 * they were skipped.
 *
 * Lives apart from `MigrationRunner` so the announce path stays unit-testable
 * with a fake runner: no engines, no DB, no master process.
 *
 * Behaviour matrix:
 *
 *  | autoRun | pending     | log level | shape                              |
 *  |---------|-------------|-----------|------------------------------------|
 *  | true    | any         | info      | start line + 1 line per migration  |
 *  | false   | none        | info      | 1 line: "Migrations skipped …"     |
 *  | false   | >= 1        | warn      | summary + per-engine WARNING lines |
 *
 * The warning is deliberately loud: a demo deploy outage was caused
 * by pending access-versioning migrations being silently skipped
 * because `migrations:autoRunOnStart` was false in the operator's
 * override.
 */

import type { AppliedMigration, EngineStatus } from './MigrationRunner.js';
import { summarizeStatus } from './statusSummary.ts';
import { defaultKeyRootGuard } from '../_shared/tokenProtection.ts';

export interface ApplyOrAnnounceLogger {
  info: (msg: string) => void;
  warn: (msg: string) => void;
}

export interface ApplyOrAnnounceRunner {
  runAll: () => Promise<AppliedMigration[]>;
  status: () => Promise<EngineStatus[]>;
}

export interface ApplyOrAnnounceResult {
  /** `applied` when migrations were executed (autoRun=true), `skipped` otherwise. */
  mode: 'applied' | 'skipped';
  /** Migrations executed this call. Empty when mode === 'skipped'. */
  applied: AppliedMigration[];
  /** Engines with at least one pending migration. Empty when mode === 'applied'. */
  pending: EngineStatus[];
}

export async function applyOrAnnounce ({
  runner,
  logger,
  autoRun,
  keyRootGuard
}: {
  runner: ApplyOrAnnounceRunner;
  logger: ApplyOrAnnounceLogger;
  autoRun: boolean;
  /** Replaces the key-root check run first (null: none; tests). */
  keyRootGuard?: (() => Promise<void>) | null;
}): Promise<ApplyOrAnnounceResult> {
  // The key root first: some migrations seal or hash rows with keys derived
  // from it, which a core started with another root must never write.
  if (keyRootGuard === undefined) await defaultKeyRootGuard((m) => logger.info(m), (m) => logger.warn(m));
  else if (keyRootGuard !== null) await keyRootGuard();
  if (autoRun) {
    logger.info('Running pending schema migrations...');
    const applied = await runner.runAll();
    if (applied.length === 0) {
      logger.info('No pending migrations.');
    } else {
      for (const m of applied) {
        logger.info(`  ${m.engineId}: ${m.filename} (→ v${m.toVersion}, ${m.durationMs}ms)`);
      }
      logger.info(`Applied ${applied.length} migration(s).`);
    }
    return { mode: 'applied', applied, pending: [] };
  }

  const statuses = await runner.status();
  // Same summary as `GET /system/migrations-status`, so the two never disagree.
  const summary = summarizeStatus(statuses);
  const enginesWithPending = statuses.filter((_s, i) => summary.engines[i].pending.length > 0);
  const pendingCount = summary.pending;

  if (pendingCount === 0) {
    logger.info('Migrations skipped (autoRunOnStart=false); no pending migrations.');
  } else {
    logger.warn(
      `Migrations skipped (autoRunOnStart=false) but ${pendingCount} pending migration(s) across ` +
      `${enginesWithPending.length} engine(s) — server may serve errors on schema-dependent ` +
      'endpoints. Run `node bin/migrate.js up` to apply.'
    );
    for (const s of enginesWithPending) {
      const fnames = s.pending.map(p => p.filename).join(', ');
      logger.warn(`  ${s.engineId}: at v${s.currentVersion}, pending: ${fnames}`);
    }
  }

  return { mode: 'skipped', applied: [], pending: enginesWithPending };
}
