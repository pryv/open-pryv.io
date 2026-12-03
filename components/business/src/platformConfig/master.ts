/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { loadScope, loadedState, recordBoot } from './index.ts';
import type { ScopedConfig, KvStore } from './index.ts';
import { runPlatformConfigBoot, coreIdOf } from './boot.ts';

/**
 * The platform-wide configuration in the master process (`bin/master.js`),
 * started right after the storages: loads the store's values (and checks for
 * a change every `platform.configPollSeconds`), records the revision the
 * master starts and forks its workers on (`hostBootRev`, `bootRev` of
 * `core-config-rev/<coreId>`). What the master read before is the floor (how
 * to reach the store, the core's identity).
 *
 * - `reload`: on a change made through this core (the `platform-config:invalidate`
 *   message a worker sends, which the master relays to the others).
 * - `beforeWorkersRestart` / `afterWorkersRestart`: around a rolling restart of
 *   the workers: the master reloads, then records the revision the new
 *   workers start on once all are replaced.
 */

type LoggerLike = { info: (msg: string) => void; warn: (msg: string) => void };

export type MasterPlatformConfig = {
  reload: () => Promise<void>;
  beforeWorkersRestart: () => Promise<void>;
  afterWorkersRestart: () => Promise<void>;
};

export async function startMasterPlatformConfig ({ config, db, logger }: { config: ScopedConfig; db: KvStore; logger: LoggerLike }): Promise<MasterPlatformConfig> {
  const coreId = coreIdOf(config);
  await runPlatformConfigBoot({ config, logger, db, poll: true });

  async function record (rev: number | null, host: boolean): Promise<void> {
    // Nothing is written while the store never held a change (an upgrade writes nothing).
    if (rev == null || rev === 0) return;
    try {
      await recordBoot(db, coreId, rev, host);
    } catch (err) {
      logger.warn(`[platform-config] could not record the revision the workers start on: ${(err as Error).message}`);
    }
  }
  await record(loadedState()?.rev ?? null, true);

  let revBeforeRestart: number | null = null;
  return {
    async reload () {
      try {
        await loadScope(config, db, coreId);
      } catch (err) {
        logger.warn(`[platform-config] reload after a change on this core failed (the next check retries): ${(err as Error).message}`);
      }
    },
    async beforeWorkersRestart () {
      await loadScope(config, db, coreId);
      revBeforeRestart = loadedState()?.rev ?? null;
    },
    async afterWorkersRestart () {
      await record(revBeforeRestart, false);
    }
  };
}
