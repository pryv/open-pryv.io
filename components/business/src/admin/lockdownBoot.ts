/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import * as storages from 'storages';
import { readLockdown } from './lockdown.ts';
import type { AdminStore } from './store.ts';

/**
 * Boot step of the lockdown (`lockdown.ts`), run by each API process before
 * it serves:
 * - logs what this core locks, when it locks something;
 * - writes the digest of this core's lockdown to the platform store
 *   (`admin-lockdown-hash/<coreId>` = `{ digest, at }`) when it changed;
 *   nothing for a core that locks nothing and never wrote one; and logs
 *   `WARN [admin-lockdown-drift]` when a core of the platform carries another
 *   digest. Lockdown is per core by design: the warning tells an operator
 *   whose cores are meant to be managed alike that one of them differs;
 * - when it refuses `dns:zone`, logs `WARN [admin-lockdown-permission]` while
 *   the store holds rows of that permission's acts (`@`, a row under a static
 *   entry of the files): they stay served and only the shell tool removes them.
 * A failure of the store never stops the boot (the lockdown itself is
 * applied from this core's configuration only).
 */

type ConfigReader = { get: (key: string) => unknown };
type LoggerLike = { info: (msg: string) => void; warn: (msg: string) => void };

export const LOCKDOWN_HASH_PREFIX = 'admin-lockdown-hash/';

export type LockdownBootStore = Pick<AdminStore, 'setPlatformKv' | 'listPlatformKvEntries'> & {
  getAllCoreInfos?: () => Promise<Array<{ id?: string; staticNames?: unknown } | null>>;
  getAllDnsRecords?: () => Promise<Array<{ subdomain?: unknown } | null>>;
};

export type LockdownBootOptions = {
  config: ConfigReader;
  logger: LoggerLike;
  /** Default: the platform store of `storages`. */
  db?: LockdownBootStore;
  /** Default: `core.id` (`single` when unset, as the platform names it). */
  coreId?: string;
  now?: () => number;
};

export type LockdownBootResult = { digest: string; drift: string[] };

function digestOf (raw: string): string | null {
  try {
    const v = JSON.parse(raw);
    return v != null && typeof v.digest === 'string' ? v.digest : null;
  } catch {
    return null;
  }
}

export async function runLockdownBoot (opts: LockdownBootOptions): Promise<LockdownBootResult | null> {
  const { config, logger } = opts;
  const lockdown = readLockdown(config);
  if (lockdown.view != null) {
    const caps = Object.entries(lockdown.view.capabilities).map(([n, s]) => `${n} (${s})`);
    const keys = lockdown.view.platformConfig.readonly;
    const perms = lockdown.view.permissions?.refused ?? [];
    logger.info('[admin-lockdown] managed outside the API on this core: ' +
      [caps.length > 0 ? 'capabilities ' + caps.join(', ') : null, keys.length > 0 ? 'platform configuration keys ' + keys.join(', ') : null,
        perms.length > 0 ? 'acts of the permissions ' + perms.join(', ') : null]
        .filter((s) => s != null).join('; '));
  }

  const coreId = opts.coreId ?? ((config.get('core:id') as string) || 'single');
  const db: LockdownBootStore = opts.db ?? (storages.platformDB as LockdownBootStore);
  if (lockdown.refusedPermissions.has('dns:zone')) await warnZoneRowsKept(db, config, logger);
  try {
    const now = opts.now ?? Date.now;
    const rows = await db.listPlatformKvEntries(LOCKDOWN_HASH_PREFIX);
    const own = rows.find((r) => r.key === LOCKDOWN_HASH_PREFIX + coreId) ?? null;
    // Written only when it changed, and never for a core that locks nothing
    // and has no row yet (an upgrade writes nothing).
    if (!(lockdown.view == null && own == null) && (own == null || digestOf(own.value) !== lockdown.digest)) {
      await db.setPlatformKv(LOCKDOWN_HASH_PREFIX + coreId, JSON.stringify({ digest: lockdown.digest, at: now() }));
    }
    let registered: Set<string> | null = null;
    if (typeof db.getAllCoreInfos === 'function') {
      registered = new Set((await db.getAllCoreInfos()).map((c) => c?.id).filter((id): id is string => typeof id === 'string'));
    }
    const drift: string[] = [];
    for (const { key, value } of rows) {
      const other = key.slice(LOCKDOWN_HASH_PREFIX.length);
      if (other === coreId || (registered != null && !registered.has(other))) continue;
      const digest = digestOf(value);
      if (digest != null && digest !== lockdown.digest) drift.push(other);
    }
    drift.sort();
    if (drift.length > 0) {
      logger.warn(`[admin-lockdown-drift] this core's admin.lockdown differs from the one of core(s) ${drift.join(', ')}: ` +
        'lockdown is per core (each core\'s own configuration file); if these cores are managed alike, give them the same admin.lockdown block');
    }
    return { digest: lockdown.digest, drift };
  } catch (err) {
    logger.warn(`[admin-lockdown-drift] could not compare this core's admin.lockdown with the other cores: ${(err as Error).message}`);
    return null;
  }
}

/**
 * `dns:zone` refused: the rows of its acts already in the store stay (the
 * bare domain's `@`, a row under a static entry of the files), and the API
 * can no longer remove `@`. Says so, naming the shell tool that can. A
 * failure of the store is a warning too, never a stop.
 */
async function warnZoneRowsKept (db: LockdownBootStore, config: ConfigReader, logger: LoggerLike): Promise<void> {
  try {
    if (typeof db.getAllDnsRecords !== 'function') return;
    const stored = new Set<string>();
    for (const row of await db.getAllDnsRecords()) {
      if (typeof row?.subdomain === 'string') stored.add(row.subdomain.toLowerCase());
    }
    if (stored.size === 0) return;
    // The static entries of this core's files and of every core (as advertised on its core-info row).
    const staticNames = new Set<string>();
    const own = config.get('dns:staticEntries');
    if (own != null && typeof own === 'object') for (const name of Object.keys(own)) staticNames.add(name.toLowerCase());
    if (typeof db.getAllCoreInfos === 'function') {
      for (const info of await db.getAllCoreInfos()) {
        if (Array.isArray(info?.staticNames)) {
          for (const name of info.staticNames) if (typeof name === 'string') staticNames.add(name.toLowerCase());
        }
      }
    }
    // A certificate renewal's challenge rows come and go: not an adoption.
    const adopted = [...stored].filter((name) => name !== '@' && !/^_acme-challenge(\.|$)/.test(name) && staticNames.has(name)).sort();
    if (!stored.has('@') && adopted.length === 0) return;
    const what = [
      stored.has('@') ? 'the bare domain\'s row "@" (it replaces dns.records.root type by type on every core)' : null,
      adopted.length > 0 ? 'rows under static entries of the files: ' + adopted.join(', ') : null
    ].filter((s) => s != null).join('; ');
    const commands = [stored.has('@') ? 'bin/dns-records.js delete @' : null, ...adopted.map((n) => 'bin/dns-records.js delete ' + n)]
      .filter((s) => s != null).join(', ');
    logger.warn(`[admin-lockdown-permission] admin.lockdown refuses dns:zone, yet the platform store holds ${what}. ` +
      `They are kept and served, and the API can no longer remove them: if the files are to define the zone, run ${commands} on a core's shell.`);
  } catch (err) {
    logger.warn(`[admin-lockdown-permission] could not check the DNS rows the lockdown of dns:zone keeps: ${(err as Error).message}`);
  }
}
