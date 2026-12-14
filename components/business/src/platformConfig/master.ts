/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { isDeepStrictEqual } from 'node:util';
import { loadScope, recordBootRevs, pollSeconds, onScopeLoaded, configStoreSettings, schema, coreSchema, configPath, casUpdate, parseRestartRevs, CORE_RESTART_REV_PREFIX } from './index.ts';
import type { ScopedConfig, KvStore } from './index.ts';
import { runPlatformConfigBoot, coreIdOf } from './boot.ts';
import { writeBootCache, removeBootCache, bootCacheState, cacheFilePath, rewriteBootCache, fileLagsBehind, sweepTemporaryFiles } from './bootCache.ts';
import type { WriteResult } from './bootCache.ts';

/**
 * The platform-wide configuration in the master process (`bin/master.js`),
 * started right after the storages: loads the store's values (and checks for
 * a change every `platform.configPollSeconds`), records the revision the
 * master starts and forks its workers on (`hostBootRev`, `bootRev` of
 * `core-config-rev/<coreId>`). What the master read before is the floor (how
 * to reach the store, the core's identity), and the boot cache its previous
 * run wrote (`bootCache.ts`).
 *
 * The boot cache: written after the boot load, before this returns (so
 * before the first worker is forked), before a restart of the workers (the
 * new workers read the revision the master just loaded), and after each
 * later load. Removed at the start under `platform.configStore.ignore`.
 *
 * A store that does not answer at the master's start: the master and its
 * first workers run on the boot cache when there is a usable one, else on
 * their files' values; once the store answers the master records as boot
 * revisions the cache's revision (or 0: every change of a key read at boot
 * is then listed as waiting for a restart), never the revision of a previous
 * start left in the row.
 *
 * The keys read before the store answers (`early`) are read by the master
 * from the cache its previous run wrote: when the boot load gives one of them
 * another value (a change made while the core was down, or no cache), the
 * master runs the old value until the service restarts: it records
 * `hostBootRev` from the cache and marks this core for a restart of the
 * service (`[platform-config-early]`).
 *
 * A write of the cache that fails (read-only volume, disk full): the workers
 * forked next read the file as it was. When it does not give them the
 * loaded value of an early key, the revision recorded for them is the
 * file's (or 0), so the restart flags stay up: logged at error level. Started
 * while the store does not answer, the master writes the file again without
 * what its boot checks dropped, before it forks (`rewriteBootCache`).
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

type LoggerLike = { info: (msg: string) => void; warn: (msg: string) => void; error?: (msg: string) => void };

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

/** The keys read before the store answers, by their configuration path. */
export function earlyKeys (): string[] {
  const keys = new Set<string>();
  for (const s of [schema(), coreSchema()]) for (const [key, def] of Object.entries(s)) if (def.early === true) keys.add(key);
  return [...keys].sort();
}

/** The revision the boot cache this process read gives (0: none, or one with entries left out). */
function cacheBootRev (): number {
  const cache = bootCacheState();
  return cache.usedAtBoot && cache.dropped.length === 0 && cache.rev != null ? cache.rev : 0;
}

export async function startMasterPlatformConfig ({ config, db, logger }: { config: ScopedConfig; db: KvStore; logger: LoggerLike }): Promise<MasterPlatformConfig> {
  const coreId = coreIdOf(config);

  // A harmful row removed while `ignore` was on must not come back from the cache when it is lifted.
  if (configStoreSettings(config).ignore) {
    try {
      if (removeBootCache(config)) logger.warn(`[platform-config-cache] removed ${cacheFilePath(config)}: this core ignores the platform store`);
    } catch (err) {
      logger.warn(`[platform-config-cache] could not remove ${cacheFilePath(config)}: ${(err as Error).message}`);
    }
  }

  // A temporary file a write killed before its rename left behind.
  const swept = sweepTemporaryFiles(config);
  if (swept > 0) logger.warn(`[platform-config-cache] removed ${swept} temporary file(s) a previous write left beside ${cacheFilePath(config)}`);

  const early = earlyKeys();
  const earlyBefore = new Map(early.map((key) => [key, config.get(configPath(key))]));
  const booted = await runPlatformConfigBoot({ config, logger, db, poll: true });

  /**
   * After a write of the cache for workers about to start: the revision they
   * will run. A failed write leaves them the file as it was: when it does not
   * give them the loaded value of an early key, the file's revision (or 0).
   */
  function workersRev (written: WriteResult, loadedRev: number): number {
    if (written !== 'failed') return loadedRev;
    const lag = fileLagsBehind(config, early);
    if (lag.keys.length === 0) return loadedRev;
    (logger.error ?? logger.warn).call(logger, `[platform-config-cache] the boot cache could not be written: the workers start on the previous file, without ${lag.keys.join(', ')} ` +
      'as loaded; they stay listed for a restart until it is written (check the folder of platform.configStore.cacheFile is writable)');
    return Math.min(lag.rev, loadedRev);
  }

  async function record (revs: { bootRev?: number; hostBootRev?: number }): Promise<boolean> {
    try {
      await recordBootRevs(db, coreId, revs);
      return true;
    } catch (err) {
      logger.warn(`[platform-config] could not record the revision the workers start on: ${(err as Error).message}`);
      return false;
    }
  }

  /** The early keys whose value the load changed for the master (read before the load). */
  function earlyChanged (): string[] {
    return early.filter((key) => !isDeepStrictEqual(earlyBefore.get(key), config.get(configPath(key))));
  }

  /** Marks this core for a restart of the service (its own host restart revision raised to `rev`). */
  async function askHostRestart (rev: number, changed: string[]): Promise<void> {
    logger.warn(`[platform-config-early] ${changed.join(', ')} changed while this core was down (or without a boot cache): ` +
      'the master runs the earlier value; restart the service once more');
    try {
      await casUpdate(db, CORE_RESTART_REV_PREFIX + coreId, (raw) => {
        const current = parseRestartRevs(raw);
        return current.hostRev >= rev ? raw : JSON.stringify({ rev: current.rev, hostRev: rev });
      });
    } catch (err) {
      logger.warn(`[platform-config-early] the restart this core needs is not recorded: ${(err as Error).message}`);
    }
  }

  if (booted != null) {
    // Before the first worker is forked: the workers read what the master just loaded.
    const bootRev = workersRev(writeBootCache(config), booted.rev);
    const changed = earlyChanged();
    // Nothing is written while the store never held a change (an upgrade writes nothing).
    if (booted.rev !== 0) {
      if (changed.length > 0) {
        await askHostRestart(booted.rev, changed);
        await record({ bootRev, hostBootRev: cacheBootRev() });
      } else {
        await record({ bootRev, hostBootRev: booted.rev });
      }
    }
  } else {
    // Started without the store: the processes forked next (HFS and previews run no boot checks) read what the master kept.
    rewriteBootCache(config);
  }
  // Every later load of the master keeps the cache current (a failure is a warning).
  const stopCacheWrites = onScopeLoaded(() => { writeBootCache(config); });

  // Started without the store: once it answers, the boot revisions are the
  // cache's (what the processes started on), else 0.
  let bootRecordTimer: NodeJS.Timeout | null = null;
  let workersRecorded = false;
  if (booted == null) {
    const startRev = cacheBootRev();
    let busy = false;
    bootRecordTimer = setInterval(async () => {
      if (busy) return;
      busy = true;
      try {
        const state = await loadScope(config, db, coreId);
        const revs: { bootRev?: number; hostBootRev?: number } = { hostBootRev: startRev };
        if (!workersRecorded) revs.bootRev = startRev;
        const changed = earlyChanged();
        if (changed.length > 0 && state.rev !== 0) await askHostRestart(state.rev, changed);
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
  let restartWrite: WriteResult = 'unchanged';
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
      // The new workers read the cache at their start: of the revision just loaded.
      restartWrite = writeBootCache(config);
    },
    async afterWorkersRestart () {
      if (revBeforeRestart == null || revBeforeRestart === 0) return;
      try {
        await loadScope(config, db, coreId);
      } catch (err) {
        logger.warn(`[platform-config] the platform store did not answer at the end of the restart of the workers: the revision they run is not recorded (${(err as Error).message})`);
        return;
      }
      if (await record({ bootRev: workersRev(restartWrite, revBeforeRestart) })) workersRecorded = true;
    },
    stop () {
      stopBootRecord();
      stopCacheWrites();
    }
  };
}
