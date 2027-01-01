/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
/**
 * Request/response IPC client used by the admin `force-renew` route.
 * The worker sends `acme:force-renew` to the master which holds the
 * AcmeOrchestrator, and resolves on the matching
 * `acme:force-renew:reply` (matched by `requestId`). The master answers
 * as soon as the renewal is started (or refused), not when it ends.
 *
 * Kept in a dedicated file so the route stays declarative and so unit
 * tests can stub `processHandle` without spawning a real cluster.
 */

const { randomUUID } = require('node:crypto');

const DEFAULT_TIMEOUT_MS = 30_000;

type ForceRenewReply = {
  type?: string;
  requestId?: string;
  ok?: boolean;
  hostname?: string | null;
  startedAt?: number;
  alreadyRunning?: boolean;
  error?: string;
};
type ProcessLike = {
  send?: (msg: unknown) => boolean;
  on: (ev: string, fn: (msg: unknown) => void) => unknown;
  removeListener: (ev: string, fn: (msg: unknown) => void) => unknown;
};
type ForceRenewOpts = {
  hostname?: string;
  timeoutMs?: number;
  processHandle?: ProcessLike;
};

/**
 * @param opts.hostname - optional override; master falls back to primary.
 * @param [opts.timeoutMs=30000] - the master answers without waiting for the issuance.
 * @param [opts.processHandle=process] - injectable for tests.
 * @returns `{ ok, hostname?, startedAt?, alreadyRunning?, error? }`; never rejects:
 *   no IPC channel, a send failure or a timeout resolve with `ok: false`.
 */
async function forceRenew ({ hostname, timeoutMs = DEFAULT_TIMEOUT_MS, processHandle = process }: ForceRenewOpts = {}) {
  if (typeof processHandle.send !== 'function') {
    return { ok: false, error: 'force-renew unavailable: process not running under cluster (no IPC channel)' };
  }
  const requestId = randomUUID();

  return await new Promise((resolve) => {
    let settled = false;
    const onMsg = (msg: unknown) => {
      if (settled) return;
      const reply = msg as ForceRenewReply | null;
      if (!reply || reply.type !== 'acme:force-renew:reply' || reply.requestId !== requestId) return;
      settled = true;
      clearTimeout(timer);
      processHandle.removeListener('message', onMsg);
      resolve({
        ok: !!reply.ok,
        hostname: reply.hostname,
        startedAt: reply.startedAt,
        alreadyRunning: reply.alreadyRunning,
        error: reply.error
      });
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      processHandle.removeListener('message', onMsg);
      resolve({ ok: false, error: `force-renew timed out after ${timeoutMs}ms (master IPC reply missing)` });
    }, timeoutMs);
    processHandle.on('message', onMsg);
    try {
      processHandle.send!({ type: 'acme:force-renew', requestId, hostname: hostname || null });
    } catch (err) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      processHandle.removeListener('message', onMsg);
      resolve({ ok: false, error: 'force-renew IPC send failed: ' + (err as Error).message });
    }
  });
}

export { forceRenew };
