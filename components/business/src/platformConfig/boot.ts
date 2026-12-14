/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { loadScope, loadedState, startPolling, configStoreSettings, coreIdRowsProblem } from './index.ts';
import type { ScopedConfig, KvStore } from './index.ts';
import { bootCacheState, cacheInScope, applyWaitingEntries } from './bootCache.ts';
import { setDataStoreProbe } from './schema.ts';

/**
 * Boot step of the platform-wide configuration held in the platform store,
 * run by each process that reads a store-backed key, after the storages are
 * ready and before it serves: loads the store's rows into the configuration,
 * then (`poll`, the default) checks for a change every
 * `platform.configPollSeconds` and reloads on a message of a sibling worker.
 *
 * A platform store that does not answer at boot leaves in force the values
 * the process started on (its boot cache, see `bootCache.ts`, else its
 * files); the periodic check loads the rows once it answers.
 */

type LoggerLike = { info: (msg: string) => void; warn: (msg: string) => void };

/** The IPC message a worker sends after a write (the master relays it to the other workers). */
export const IPC_INVALIDATE = 'platform-config:invalidate';

let stopPolling: (() => void) | null = null;
let ipcInstalled = false;

/** This core's id, as the platform names it. */
export function coreIdOf (config: Pick<ScopedConfig, 'get'>): string {
  return (config.get('core:id') as string) || 'single';
}

async function platformDB (): Promise<KvStore> {
  // Loaded when the boot step runs (the storages are initialised by then).
  return (await import('storages')).platformDB as KvStore;
}

/** Answers what the boot loaded, or null when the store did not answer (the local values stay). */
export async function runPlatformConfigBoot (opts: { config: ScopedConfig; logger: LoggerLike; db?: KvStore; poll?: boolean }): Promise<{ rev: number; keys: string[] } | null> {
  const { config, logger } = opts;
  const db = opts.db ?? await platformDB();
  // The local data store, for the account quotas' local check (the storages are started by now).
  try {
    const storages = await import('storages');
    setDataStoreProbe(() => (storages as { dataStoreModule?: unknown }).dataStoreModule);
  } catch { /* no storages in this process: a quota row is not applied here */ }
  const coreId = coreIdOf(config);
  if (configStoreSettings(config).ignore) {
    logger.warn('[platform-config-ignored] platform.configStore.ignore is true: this core loads no value from the platform store ' +
      'and keeps its files\' values (the platform configuration routes still write the store for the other cores)');
  }
  const idProblem = coreIdRowsProblem(coreId);
  if (idProblem != null) logger.warn('[platform-config-core-id] ' + idProblem + ' (the platform rows still apply)');
  let loaded: { rev: number; keys: string[] } | null = null;
  try {
    loaded = await loadScope(config, db, coreId);
    if (loaded.keys.length > 0) logger.info(`[platform-config] revision ${loaded.rev}: ${loaded.keys.join(', ')} from the platform store`);
  } catch (err) {
    // The cached entries that could not be judged before the storages started (the account quotas): judged now.
    applyWaitingEntries(config);
    const cache = bootCacheState();
    if (cache.usedAtBoot && cacheInScope()) {
      const age = cache.writtenAt != null ? Math.max(0, Math.round((Date.now() - cache.writtenAt) / 60000)) : null;
      logger.warn(`[platform-config-cache] the platform store did not answer: running on the configuration cached at revision ${cache.rev}` +
        (age != null ? `, written ${age} minute(s) ago` : '') + ', until the next check (' + (err as Error).message + ')');
    } else {
      logger.warn('[platform-config] the platform store did not answer: the local values stay until the next check (' + (err as Error).message + ')');
    }
  }
  if (opts.poll === false) return loaded;
  if (stopPolling == null) stopPolling = startPolling(config, db, coreId);
  installIpcReload(config, db, coreId, logger);
  return loaded;
}

/** Stops the periodic check of this process (tests, shutdown). */
export function stopPlatformConfigPolling (): void {
  if (stopPolling != null) stopPolling();
  stopPolling = null;
}

function installIpcReload (config: ScopedConfig, db: KvStore, coreId: string, logger: LoggerLike): void {
  if (ipcInstalled || typeof process.send !== 'function') return;
  ipcInstalled = true;
  process.on('message', (msg: unknown) => {
    if (msg == null || typeof msg !== 'object' || (msg as { type?: unknown }).type !== IPC_INVALIDATE) return;
    loadScope(config, db, coreId).catch((err: Error) => {
      logger.warn('[platform-config] reload after a change on this core failed (the next check retries): ' + err.message);
    });
  });
}

/**
 * Loads the scope of this process again, when it loaded one already: for a
 * key whose local check depends on code installed after the boot step (the
 * OAuth extension's grammar, read by the `scopeTemplate` keys). Never throws:
 * a failure is logged and the periodic check reloads later.
 */
export function reloadLoadedScope (config: ScopedConfig, logger: LoggerLike): void {
  if (loadedState() == null) return;
  platformDB()
    .then(async (db) => { await loadScope(config, db, coreIdOf(config)); })
    .catch((err: Error) => logger.warn('[platform-config] reload after the OAuth extension was installed failed (the next check retries): ' + err.message));
}

/**
 * After a write by this process: reload its scope, then tell the other
 * workers of this core. Other cores learn it at their next check.
 */
export async function reloadAfterWrite (config: ScopedConfig, db: KvStore): Promise<void> {
  await loadScope(config, db, coreIdOf(config));
  // Not when the channel is closed (a worker finishing its requests after a
  // rolling restart disconnected it): a send then fails on the next tick,
  // past any try. The other workers see the change at their next check.
  if (typeof process.send === 'function' && process.connected) {
    try {
      process.send({ type: IPC_INVALIDATE }, undefined, undefined, () => { /* not delivered: the next check */ });
    } catch { /* master not attached */ }
  }
}
