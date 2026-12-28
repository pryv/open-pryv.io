/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { getLogger } from '@pryv/boiler';
import type { ConfigLike, Logger } from '@pryv/boiler';
import { Size } from 'storage';
import * as storages from 'storages';
import { getUsersRepository } from 'business/src/users/index.ts';
import { getErasuresLocal } from 'business/src/auth/erasures.ts';

/**
 * The storage-size job of this core: recomputes every local account's
 * `storageUsed` (`dbDocuments`, `attachedFiles`), the figure `account.get`
 * answers. Nothing else writes it, so without this job every account reads
 * 0 / 0. It runs in the API worker the master designates for the core's
 * background loops, a first pass after a boot delay, then one pass every
 * `account.storageUsed.intervalHours` (0 turns it off). A figure is written,
 * and told to the account's scoped listeners, only when it changed since the
 * last pass; the pass sends no coarse signal.
 *
 * The end of each complete pass is recorded per core in the platform store
 * (an expiring entry, kept for one interval): a restart within the interval
 * does not run a pass again, the next one runs one interval after the last
 * complete pass. Where the platform store keeps no expiring entry, a pass runs
 * after each start, as before (logged once).
 * `components/api-server/bin/nightly` runs the same pass once, by hand.
 */

const FIRST_PASS_DELAY_MS = 15 * 60 * 1000;
export const DEFAULT_INTERVAL_HOURS = 24;
/** The platform store entry recording this core's last complete pass (suffix: the core id). */
export const LAST_PASS_KEY_PREFIX = 'storage-used-last-pass:';

/** The platform store's expiring entries, as this job uses them. */
export type LastPassState = {
  getAccessState: (key: string) => Promise<{ value: unknown; expiresAt?: number } | null>;
  setAccessStateIfAbsent: (key: string, value: unknown, expiresAt: number) => Promise<boolean>;
  deleteAccessState: (key: string) => Promise<void>;
};

/** The pass interval in ms, or 0 when the job is off. */
export function storageUsedIntervalMs (config: ConfigLike): number {
  const raw = config.get('account:storageUsed:intervalHours');
  const hours = raw == null ? DEFAULT_INTERVAL_HOURS : Number(raw);
  if (!Number.isFinite(hours) || hours <= 0) return 0;
  return hours * 60 * 60 * 1000;
}

/**
 * Recompute `storageUsed` for every account of this core. An account that
 * fails is logged and skipped: one bad account never stops the pass. An
 * account gone from the users index, or under erasure, since the listing is
 * left alone (`gone`): nothing is written for it. So is an account whose
 * account data is not written yet (a restore or a registration in progress:
 * the users index entry comes first): a figure written then would be newer
 * than the one the restore brings, and would stand until the next pass.
 */
export async function computeStorageUsedForAllAccounts (logger: Logger = getLogger('storage-used')): Promise<{ accounts: number; updated: number; failed: number; gone: number }> {
  const repository = await getUsersRepository();
  const size = new Size();
  const accounts = await repository.getAllUsersIdAndName();
  logger.info(`storage-size pass started, ${accounts.length} account(s) listed`);
  let erasing = new Set<string>();
  try {
    erasing = new Set((await (await getErasuresLocal()).listAll()).map((r: { userId: string }) => r.userId));
  } catch (err: unknown) {
    // The users index check below still leaves the erased accounts alone.
    logger.warn('storage-size pass: the erasures in progress could not be read, the pass goes on without them: ' + (err instanceof Error ? err.message : String(err)));
  }
  let updated = 0;
  let failed = 0;
  let gone = 0;
  for (const { id, username } of accounts) {
    try {
      if (erasing.has(id) || await repository.getUsernameForUserId(id) == null || !await hasAccountData(repository, id)) {
        gone++;
        continue;
      }
      await size.computeForUser({ id });
      updated++;
    } catch (err: unknown) {
      failed++;
      logger.error(`storage size of account "${username}" (${id}) not computed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return { accounts: accounts.length, updated, failed, gone };
}

/**
 * Whether the account's data is written: one figure every account holds from
 * its creation (default 0), and only when it lacks it, its whole account (as
 * the pass read it before).
 */
async function hasAccountData (repository: Awaited<ReturnType<typeof getUsersRepository>>, id: string): Promise<boolean> {
  if (await repository.getOnePropertyValue(id, 'dbDocuments') != null) return true;
  return await repository.getUserById(id) != null;
}

/** The platform store's expiring entries, or null when it keeps none. */
function platformLastPassState (): LastPassState | null {
  const db = storages.platformDB as unknown as Partial<LastPassState> | null;
  return typeof db?.getAccessState === 'function' && typeof db.setAccessStateIfAbsent === 'function' && typeof db.deleteAccessState === 'function'
    ? db as LastPassState
    : null;
}

/**
 * Start the job: first pass after a boot delay, then one pass every interval
 * after the previous one ended (passes never overlap). When this core's last
 * complete pass ended less than an interval ago, the first pass runs one
 * interval after it instead. Returns null when the job is off. `options`:
 * the first delay, and for tests the logger, the expiring state and the clock
 * (ms).
 */
export function startStorageUsedJob (config: ConfigLike, options: { firstPassDelayMs?: number; logger?: Logger; state?: LastPassState | null; now?: () => number } = {}): { stop: () => void } | null {
  const logger = options.logger ?? getLogger('storage-used');
  const intervalMs = storageUsedIntervalMs(config);
  if (intervalMs === 0) {
    logger.info('storage-size job is off (account.storageUsed.intervalHours: 0): storageUsed is not recomputed by the core');
    return null;
  }
  const now = options.now ?? (() => Date.now());
  const key = LAST_PASS_KEY_PREFIX + String(config.get('core:id') ?? 'single');
  const lastPassState = (): LastPassState | null => options.state !== undefined ? options.state : platformLastPassState();
  let timer: ReturnType<typeof setTimeout> | null = null;
  let stopped = false;
  let noStateLogged = false;

  /** Records the end of a complete pass (replacing the previous record). Never throws. */
  const recordPass = async (accounts: number): Promise<void> => {
    const state = lastPassState();
    if (state == null) {
      if (!noStateLogged) {
        noStateLogged = true;
        logger.info('storage-size job: the platform store keeps no expiring state, so a pass also runs after each start of the core');
      }
      return;
    }
    try {
      const at = now();
      await state.deleteAccessState(key);
      await state.setAccessStateIfAbsent(key, { at, accounts }, at + intervalMs);
    } catch (err: unknown) {
      logger.warn('storage-size job: the end of this pass was not recorded, the next start of the core runs a pass again: ' + (err instanceof Error ? err.message : String(err)));
    }
  };

  /** The delay before the first pass: later when this core's last complete pass is younger than an interval. */
  const firstDelay = async (delayMs: number): Promise<number> => {
    const state = lastPassState();
    if (state == null) return delayMs;
    try {
      const last = await state.getAccessState(key);
      const value = last?.value as { at?: unknown } | null | undefined;
      if (last == null || typeof value?.at !== 'number') return delayMs;
      const due = value.at + intervalMs;
      const wait = due - now();
      if (wait <= delayMs) return delayMs;
      logger.info(`storage-size job: the last complete pass of this core ended at ${new Date(value.at).toISOString()}, ` +
        `so no pass at this start: the next one runs at ${new Date(due).toISOString()} (account.storageUsed.intervalHours after it)`);
      return wait;
    } catch (err: unknown) {
      logger.warn('storage-size job: the end of the last pass could not be read, a pass runs after the start delay: ' + (err instanceof Error ? err.message : String(err)));
      return delayMs;
    }
  };

  const schedule = (delayMs: number): void => {
    if (stopped) return;
    timer = setTimeout(() => {
      const t0 = Date.now();
      // a background pass is not a request: no request time limit
      storages.runMaintenance(() => computeStorageUsedForAllAccounts(logger))
        .then(async (r) => {
          logger.info(`storage-size pass: ${r.updated} of ${r.accounts} account(s) updated${r.failed > 0 ? `, ${r.failed} failed` : ''}${r.gone > 0 ? `, ${r.gone} gone, under erasure or not written yet` : ''} in ${Date.now() - t0} ms`);
          // Only a pass that ran to its end is recorded: one that threw runs
          // again at the next start, and so does one where every account failed.
          if (r.failed > 0 && r.updated === 0) {
            logger.warn('storage-size pass: no account could be updated, the pass is not recorded: the next start of the core runs one again');
            return;
          }
          await recordPass(r.accounts);
        })
        .catch((err: unknown) => logger.error('storage-size pass failed: ' + (err instanceof Error ? err.message : String(err))))
        .finally(() => schedule(intervalMs));
    }, delayMs);
    timer.unref();
  };
  const startDelay = options.firstPassDelayMs ?? FIRST_PASS_DELAY_MS;
  firstDelay(startDelay).then(schedule, () => schedule(startDelay));
  logger.info(`storage-size job started: every ${intervalMs / 3600000} h`);
  return {
    stop: () => {
      stopped = true;
      if (timer != null) clearTimeout(timer);
    }
  };
}
