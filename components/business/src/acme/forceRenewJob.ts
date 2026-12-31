/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { STALE_AFTER_MS, INTERRUPTED, boundedError } from './forcedRenewalState.ts';
import type { ForcedRenewalState } from './forcedRenewalState.ts';
/**
 * The master's side of `POST /system/admin/certs/force-renew`: checks what
 * can be told before an issuance starts (an orchestrator runs here, this core
 * renews, the host name is the platform's certificate name), then starts the
 * renewal in the background and answers at once. An issuance with DNS-01
 * takes minutes (the challenge record has to reach every nameserver), longer
 * than a client or proxy keeps a request open. The outcome is logged and
 * written to the platform store (`store`, see `forcedRenewalState.ts`), which
 * `GET /system/admin/certs` answers as `renewal` on every core; the stored
 * certificate shows the new dates.
 *
 * One forced renewal at a time: a request while one runs joins it (answered
 * as accepted, `alreadyRunning: true`), it does not start a second order;
 * once that one has run longer than `stuckAfterMs` (20 min), a request is
 * refused with an error saying so.
 */

type LogLine = (msg: string) => void;

export type ForceRenewOrchestrator = {
  isRenewer?: boolean;
  commonName?: string;
  forceRenew?: (hostname?: string) => Promise<unknown>;
};

export type ForceRenewAnswer =
  | { ok: false; error: string }
  | { ok: true; hostname: string | null; startedAt: number; alreadyRunning: boolean };

/** Where the state of the forced renewal is written (the platform store row). */
export type ForcedRenewalStore = { write: (state: ForcedRenewalState) => Promise<void> };

type Running = { hostname: string | null; startedAt: number; done: Promise<void> };

const messageOf = (err: unknown) => err instanceof Error ? err.message : String(err);

/** A forced renewal running longer than this is taken as stuck: a request then is refused, not joined. */
const DEFAULT_STUCK_AFTER_MS = STALE_AFTER_MS;
/** How long the IPC answer waits for the start to be written, and the shutdown for the `interrupted` write. */
const DEFAULT_RECORD_WAIT_MS = 3000;

function withTimeout (p: Promise<void>, ms: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([p, new Promise<void>((resolve) => { timer = setTimeout(resolve, ms); })]).finally(() => clearTimeout(timer));
}

function createForceRenewJob ({ log, now = Date.now, stuckAfterMs = DEFAULT_STUCK_AFTER_MS, store = null, core = null }: { log: LogLine; now?: () => number; stuckAfterMs?: number; store?: ForcedRenewalStore | null; core?: string | null }) {
  let running: Running | null = null;
  // The writes of the state row, in order (an end never lands before its start); never rejects.
  let writes: Promise<void> = Promise.resolve();

  function record (state: Omit<ForcedRenewalState, 'core'>): Promise<void> {
    const target = store;
    if (target == null) return writes;
    const row: ForcedRenewalState = { ...state, core };
    writes = writes.then(() => target.write(row)).catch((err) => {
      log(`[acme] force-renew: its state could not be written to the platform store (GET /system/admin/certs shows the previous one): ${messageOf(err)}`);
    });
    return writes;
  }

  /**
   * Starts a forced renewal on `orchestrator` (the master's current one, or
   * null), or joins the one running. Never throws; never waits for the
   * issuance.
   */
  function start (orchestrator: ForceRenewOrchestrator | null | undefined, hostname?: string): ForceRenewAnswer {
    if (orchestrator == null || typeof orchestrator.forceRenew !== 'function') {
      return { ok: false, error: 'letsEncrypt orchestrator not running on this core' };
    }
    if (!orchestrator.isRenewer) return { ok: false, error: 'not the certRenewer core' };
    const target = orchestrator.commonName ?? null;
    if (hostname != null && target != null && hostname !== target) {
      return { ok: false, error: `"${hostname}" is not this platform's certificate name ("${target}"); omit the hostname` };
    }
    if (running != null) {
      const since = new Date(running.startedAt).toISOString();
      // Nothing bounds an issuance (the CA client sets no HTTP timeout): a stuck
      // one is said as such rather than joined for ever.
      if (now() - running.startedAt > stuckAfterMs) {
        const error = `a forced renewal started at ${since} has not ended; see the certRenewer core's log, and restart that core if it is stuck`;
        log(`[acme] force-renew refused: ${error}`);
        return { ok: false, error };
      }
      log(`[acme] force-renew requested while one runs (started ${since}): joined, no second order`);
      return { ok: true, hostname: running.hostname, startedAt: running.startedAt, alreadyRunning: true };
    }
    const startedAt = now();
    const name = target ?? hostname ?? '(primary host)';
    log(`[acme] force-renew of ${name} started in the background; its outcome follows in this log`);
    record({ running: true, startedAt, endedAt: null, ok: null, error: null });
    let issuance: Promise<unknown>;
    try {
      issuance = orchestrator.forceRenew(hostname);
    } catch (err) {
      issuance = Promise.reject(err);
    }
    // Ended: no longer the running one (a request now starts a new one), then its outcome is written.
    const ended = () => { if (running?.done === done) running = null; };
    const done: Promise<void> = Promise.resolve(issuance).then((result) => {
      ended();
      const r = (result ?? {}) as { hostname?: string; expiresAt?: number };
      const expires = typeof r.expiresAt === 'number' ? `, expires ${new Date(r.expiresAt).toISOString()}` : '';
      log(`[acme] force-renew of ${r.hostname ?? name} done: certificate issued and stored${expires}`);
      return record({ running: false, startedAt, endedAt: now(), ok: true, error: null });
    }, (err) => {
      ended();
      log(`[acme] force-renew of ${name} failed: ${messageOf(err)}`);
      return record({ running: false, startedAt, endedAt: now(), ok: false, error: boundedError(err) });
    });
    running = { hostname: target ?? hostname ?? null, startedAt, done };
    return { ok: true, hostname: running.hostname, startedAt, alreadyRunning: false };
  }

  /** Resolves once the state writes asked so far are done, or after `timeoutMs`, whatever comes first. */
  function recorded (timeoutMs = DEFAULT_RECORD_WAIT_MS): Promise<void> {
    return withTimeout(writes, timeoutMs);
  }

  /** Resolves once no forced renewal runs and its state is written (tests; the shutdown does not wait for it, see `interrupted`). */
  async function whenIdle (): Promise<void> {
    for (let current = running; current != null; current = running) await current.done;
    await writes;
  }

  /**
   * At the master's shutdown: logs that the forced renewal in progress, if
   * any, will not end (the scheduled check after the restart sees a stored
   * certificate that is not due, and does not order it again), and writes it
   * as ended `ok: false`, error `interrupted`. Waits for that write at most
   * `timeoutMs`, never for the issuance. Should the issuance still end in
   * the meantime, its outcome is written over it.
   */
  function interrupted (timeoutMs = DEFAULT_RECORD_WAIT_MS): Promise<void> {
    if (running == null) return Promise.resolve();
    log(`[acme] force-renew of ${running.hostname ?? '(primary host)'} (started ${new Date(running.startedAt).toISOString()}) interrupted by the shutdown, which does not wait for it: unless a "done" line follows, request it again once the core is back`);
    return withTimeout(record({ running: false, startedAt: running.startedAt, endedAt: now(), ok: false, error: INTERRUPTED }), timeoutMs);
  }

  return { start, recorded, whenIdle, interrupted, get running () { return running != null; } };
}

export { createForceRenewJob, DEFAULT_STUCK_AFTER_MS, DEFAULT_RECORD_WAIT_MS };
