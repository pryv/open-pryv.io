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
 * as accepted, `alreadyRunning: true`), it does not start a second order.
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

function createForceRenewJob ({ log, now = Date.now }: { log: LogLine; now?: () => number }) {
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
      log(`[acme] force-renew requested while one runs (started ${new Date(running.startedAt).toISOString()}): joined, no second order`);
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

  /** Resolves once no forced renewal runs (for tests and the shutdown). */
  async function whenIdle (): Promise<void> {
    for (let current = running; current != null; current = running) await current.done;
  }

  return { start, whenIdle, get running () { return running != null; } };
}

export { createForceRenewJob };
