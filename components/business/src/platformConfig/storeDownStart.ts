/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { carryCheckedMark, revokeCheckedStart, bootCacheMark, bootCacheState } from './bootCache.ts';
import type { LocalConfig } from './index.ts';
import { isPlatformUnreachable } from 'storages/interfaces/platformStorage/noAnswer.ts';
import { KEY_ROOT_MISMATCH_ERROR_NAME } from '../keys/keyRootGuard.ts';

/**
 * A master started while the platform store does not answer (`bin/master.js`):
 * the state "key root not checked", the warning, and the re-check that ends it.
 *
 * - Entered once, at the start, when the gate let the readiness wait end
 *   without a leader (`bootCache.ts` `storeDownStartRefusal`): the master runs
 *   on its boot cache; schema migrations, the token conversion and the boot's
 *   writes to the store are skipped; its writes of the boot cache keep the
 *   mark it read (`carryCheckedMark`).
 * - The warning `KEY ROOT NOT CHECKED` at the start, then every hour while it
 *   lasts, with the time since the key root was last checked.
 * - The re-check, every `intervalMs` and at each `trigger` (the first load of
 *   the platform configuration that succeeds): the full key-root check of a
 *   start. "The store answers" means its strong read of the key-root row was
 *   answered. A match ends the state (`onMatch`: the master completes what it
 *   deferred, then restarts its workers once); a refusal (`KeyRootMismatchError`)
 *   removes the mark from the boot cache and calls `onRefused` (an orderly
 *   stop, exit 1); no answer keeps waiting; any other error is logged once per
 *   message and the check goes on (a serving core is not stopped on an error
 *   that is no verdict).
 * - The workers forked meanwhile get `PRYV_STORE_DOWN_START` (the start time):
 *   they wait little for the store at their start, and their setup check says
 *   the key root is not checked (`blocking`).
 */

export const STORE_DOWN_START_ENV = 'PRYV_STORE_DOWN_START';
export const DEFAULT_RECHECK_MS = 5000;
export const WARNING_EVERY_MS = 3600 * 1000;

type RecheckLogger = { info: (msg: string) => void; warn: (msg: string) => void; error: (msg: string) => void };

let since: number | null = null;
let checked = false;

/** Whether this process started without the platform store and has not checked its key root yet. */
export function storeDownStartActive (): boolean {
  return since != null && !checked;
}

/** When this process started without the store (null: it did not). */
export function storeDownSince (): number | null {
  return since;
}

/** The environment of a worker forked now (`PRYV_STORE_DOWN_START`: set while the key root is not checked). */
export function storeDownWorkerEnv (): Record<string, string> {
  return { [STORE_DOWN_START_ENV]: storeDownStartActive() ? new Date(since as number).toISOString() : '' };
}

/** When the master that forked this worker started without the store and had not checked its key root then (null: not so). */
export function workerStoreDownSince (env: NodeJS.ProcessEnv = process.env): number | null {
  const raw = env[STORE_DOWN_START_ENV];
  if (raw == null || raw === '') return null;
  const t = Date.parse(raw);
  return Number.isFinite(t) ? t : null;
}

function duration (ms: number): string {
  const minutes = Math.max(0, Math.round(ms / 60000));
  if (minutes < 120) return `${minutes} minute(s)`;
  const hours = Math.round(minutes / 60);
  if (hours < 72) return `${hours} hour(s)`;
  return `${Math.round(hours / 24)} day(s)`;
}

/** The text of the warning (also in the docs). */
export function keyRootNotCheckedWarning (now: number = Date.now()): string {
  const mark = bootCacheMark();
  const rev = bootCacheState().rev;
  const startedFor = since != null ? `, running so for ${duration(now - since)}` : '';
  return '[key-root] KEY ROOT NOT CHECKED: the platform store did not answer. This core started on its boot cache ' +
    `(revision ${rev ?? 0}, key root last checked ${mark != null ? duration(now - mark.at) + ' ago by release ' + mark.release : 'never'}${startedFor}); ` +
    'schema migrations and the token conversion were skipped; the key root is checked as soon as the store answers, ' +
    'and the core stops then if it is not the platform\'s.';
}

/** Enters the state (the master, once, right after the readiness wait ended without a leader). */
export function beginStoreDownStart (logger: Pick<RecheckLogger, 'warn'>, now: number = Date.now()): void {
  since = now;
  checked = false;
  carryCheckedMark();
  logger.warn(keyRootNotCheckedWarning(now));
}

export type Recheck = {
  /** An attempt now (one in flight at a time). */
  trigger: () => void;
  stop: () => void;
  /** Resolves once an attempt in flight is done (tests). */
  idle: () => Promise<void>;
};

/**
 * Starts the re-check (see the module comment). `check`: the key-root check of
 * a start (`defaultKeyRootGuard`). `config`: for the removal of the mark.
 */
export function startRecheck (opts: {
  config: Pick<LocalConfig, 'get' | 'getLocal'>;
  check: () => Promise<void>;
  onMatch: (ranForMs: number) => Promise<void> | void;
  onRefused: (err: Error) => Promise<void> | void;
  logger: RecheckLogger;
  intervalMs?: number;
  warnEveryMs?: number;
  now?: () => number;
}): Recheck {
  const now = opts.now ?? Date.now;
  const { logger } = opts;
  const logged = new Set<string>();
  let inFlight: Promise<void> | null = null;
  let done = false;

  async function attempt (): Promise<void> {
    if (done) return;
    try {
      await opts.check();
    } catch (err) {
      if (done) return;
      const e = err as Error;
      if (e?.name === KEY_ROOT_MISMATCH_ERROR_NAME) {
        done = true;
        stop();
        revokeCheckedStart(opts.config);
        const ran = since != null ? now() - since : 0;
        logger.error(`FATAL: ${e.message} This core had started while the platform store did not answer and served ` +
          `${duration(ran)} without the check. Stopping.`);
        await opts.onRefused(e);
        return;
      }
      if (isPlatformUnreachable(e)) return;
      const message = e?.message ?? String(err);
      if (!logged.has(message)) {
        logged.add(message);
        logger.error(`[key-root] the check against the platform store failed (tried again): ${message}`);
      }
      return;
    }
    if (done) return;
    done = true;
    checked = true;
    stop();
    const ran = since != null ? now() - since : 0;
    logger.info(`[key-root] checked against the platform store: this core ran ${duration(ran)} on its boot cache without the check`);
    await opts.onMatch(ran);
  }

  function trigger (): void {
    if (done || inFlight != null) return;
    inFlight = attempt().catch((err) => {
      logger.error(`[key-root] the re-check failed: ${(err as Error)?.message ?? String(err)}`);
    }).finally(() => { inFlight = null; });
  }

  const timer = setInterval(trigger, opts.intervalMs ?? DEFAULT_RECHECK_MS);
  timer.unref?.();
  const warnTimer = setInterval(() => { if (!done) logger.warn(keyRootNotCheckedWarning(now())); }, opts.warnEveryMs ?? WARNING_EVERY_MS);
  warnTimer.unref?.();

  function stop (): void {
    clearInterval(timer);
    clearInterval(warnTimer);
  }

  return {
    trigger,
    stop: () => { done = true; stop(); },
    idle: async () => {
      for (let current = inFlight; current != null; current = inFlight) await current;
    }
  };
}

/** Tests only. */
export function resetStoreDownStartForTests (): void {
  since = null;
  checked = false;
}
