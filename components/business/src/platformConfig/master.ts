/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { loadScope, recordBootRevs, pollSeconds, onScopeLoaded } from './index.ts';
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
 * A store that does not answer at the master's start: the master and its
 * first workers run on their files' values, so once the store answers the
 * master records `bootRev: 0` / `hostBootRev: 0` (every change of a key read
 * at boot is then listed as waiting for a restart), never the revision of a
 * previous start left in the row.
 *
 * - `reload`: on a change made through this core (the `platform-config:invalidate`
 *   message a worker sends, which the master relays to the others).
 * - `onLoad`: the reload hooks of what the master owns, called after each load
 *   (the certificate orchestrator, `acme/acmeSwitch.ts`).
 * - `beforeWorkersRestart` / `afterWorkersRestart`: around a rolling restart of
 *   the workers: the master reloads, then records the revision the new
 *   workers start on once all are replaced, if the store still answers then
 *   (a worker started while it did not ran on its files' values).
 * - `stop`: the master shuts down.
 */

type LoggerLike = { info: (msg: string) => void; warn: (msg: string) => void };

export type MasterPlatformConfig = {
  reload: () => Promise<void>;
  /**
   * A reload hook of what the master owns (built once from store-backed
   * keys): called after each load of the scope in the master, by a check or
   * a change relayed from a worker. Answers the removal.
   */
  onLoad: (hook: () => unknown) => () => void;
  beforeWorkersRestart: () => Promise<void>;
  afterWorkersRestart: () => Promise<void>;
  stop: () => void;
};

export async function startMasterPlatformConfig ({ config, db, logger }: { config: ScopedConfig; db: KvStore; logger: LoggerLike }): Promise<MasterPlatformConfig> {
  const coreId = coreIdOf(config);
  const booted = await runPlatformConfigBoot({ config, logger, db, poll: true });

  async function record (revs: { bootRev?: number; hostBootRev?: number }): Promise<boolean> {
    try {
      await recordBootRevs(db, coreId, revs);
      return true;
    } catch (err) {
      logger.warn(`[platform-config] could not record the revision the workers start on: ${(err as Error).message}`);
      return false;
    }
  }
  // Nothing is written while the store never held a change (an upgrade writes nothing).
  if (booted != null && booted.rev !== 0) await record({ bootRev: booted.rev, hostBootRev: booted.rev });

  // Started without the store: once it answers, the boot revisions read 0.
  let bootRecordTimer: NodeJS.Timeout | null = null;
  let workersRecorded = false;
  if (booted == null) {
    let busy = false;
    bootRecordTimer = setInterval(async () => {
      if (busy) return;
      busy = true;
      try {
        const state = await loadScope(config, db, coreId);
        const revs: { bootRev?: number; hostBootRev?: number } = { hostBootRev: 0 };
        if (!workersRecorded) revs.bootRev = 0;
        if (state.rev === 0 || await record(revs)) stopBootRecord();
      } catch { /* the store does not answer yet: next time */ } finally {
        busy = false;
      }
    }, pollSeconds(config) * 1000);
    bootRecordTimer.unref?.();
  }
  function stopBootRecord (): void {
    if (bootRecordTimer != null) clearInterval(bootRecordTimer);
    bootRecordTimer = null;
  }

  let revBeforeRestart: number | null = null;
  return {
    async reload () {
      try {
        await loadScope(config, db, coreId);
      } catch (err) {
        logger.warn(`[platform-config] reload after a change on this core failed (the next check retries): ${(err as Error).message}`);
      }
    },
    onLoad (hook) {
      return onScopeLoaded(() => hook());
    },
    async beforeWorkersRestart () {
      revBeforeRestart = (await loadScope(config, db, coreId)).rev;
    },
    async afterWorkersRestart () {
      if (revBeforeRestart == null || revBeforeRestart === 0) return;
      try {
        await loadScope(config, db, coreId);
      } catch (err) {
        logger.warn(`[platform-config] the platform store did not answer at the end of the restart of the workers: the revision they run is not recorded (${(err as Error).message})`);
        return;
      }
      if (await record({ bootRev: revBeforeRestart })) workersRecorded = true;
    },
    stop: stopBootRecord
  };
}
