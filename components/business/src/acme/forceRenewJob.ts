/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
/**
 * The master's side of `POST /system/admin/certs/force-renew`: checks what
 * can be told before an issuance starts (an orchestrator runs here, this core
 * renews, the host name is the platform's certificate name), then starts the
 * renewal in the background and answers at once. An issuance with DNS-01
 * takes minutes (the challenge record has to reach every nameserver), longer
 * than a client or proxy keeps a request open. The outcome is logged; the
 * stored certificate (`GET /system/admin/certs`) shows the new dates.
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

type Running = { hostname: string | null; startedAt: number; done: Promise<void> };

const messageOf = (err: unknown) => err instanceof Error ? err.message : String(err);

/** A forced renewal running longer than this is taken as stuck: a request then is refused, not joined. */
const DEFAULT_STUCK_AFTER_MS = 20 * 60 * 1000;

function createForceRenewJob ({ log, now = Date.now, stuckAfterMs = DEFAULT_STUCK_AFTER_MS }: { log: LogLine; now?: () => number; stuckAfterMs?: number }) {
  let running: Running | null = null;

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
    let issuance: Promise<unknown>;
    try {
      issuance = orchestrator.forceRenew(hostname);
    } catch (err) {
      issuance = Promise.reject(err);
    }
    const done = Promise.resolve(issuance).then((result) => {
      const r = (result ?? {}) as { hostname?: string; expiresAt?: number };
      const expires = typeof r.expiresAt === 'number' ? `, expires ${new Date(r.expiresAt).toISOString()}` : '';
      log(`[acme] force-renew of ${r.hostname ?? name} done: certificate issued and stored${expires}`);
    }, (err) => {
      log(`[acme] force-renew of ${name} failed: ${messageOf(err)}`);
    }).finally(() => {
      if (running?.done === done) running = null;
    });
    running = { hostname: target ?? hostname ?? null, startedAt, done };
    return { ok: true, hostname: running.hostname, startedAt, alreadyRunning: false };
  }

  /** Resolves once no forced renewal runs (tests; the shutdown does not wait for it, see `interrupted`). */
  async function whenIdle (): Promise<void> {
    for (let current = running; current != null; current = running) await current.done;
  }

  /**
   * At the master's shutdown: logs that the forced renewal in progress, if
   * any, will not end (the scheduled check after the restart sees a stored
   * certificate that is not due, and does not order it again). Never waits.
   */
  function interrupted (): void {
    if (running == null) return;
    log(`[acme] force-renew of ${running.hostname ?? '(primary host)'} (started ${new Date(running.startedAt).toISOString()}) interrupted by the shutdown, which does not wait for it: unless a "done" line follows, request it again once the core is back`);
  }

  return { start, whenIdle, interrupted, get running () { return running != null; } };
}

export { createForceRenewJob, DEFAULT_STUCK_AFTER_MS };
