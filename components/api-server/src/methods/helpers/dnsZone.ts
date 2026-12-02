/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { randomUUID } from 'node:crypto';
import cluster from 'node:cluster';
import { getLogger } from '@pryv/boiler';
import type { ConfigLike as BoilerConfig } from '@pryv/boiler';
import { createDnsServer } from 'dns-server/src/DnsServer.ts';
import type { ZoneView } from 'dns-server/src/DnsServer.ts';

/**
 * Worker side of `GET /system/admin/dns/zone` and `POST /system/admin/dns/refresh`:
 * what this core's DNS server serves, asked from the master that runs it
 * (`dns:zone` IPC, the master's side is `zoneRequestHandler` below), after a
 * reload of the store rows when `refresh` is set (at most one reload per
 * second per core: a call within a second of the last reload answers without
 * reloading).
 *
 * The answer says which case it is:
 * - `dnsServer: true`: this core's DNS server answered (what it serves);
 * - `dnsServer: false, noAnswer: false`: this core runs no DNS server (no
 *   `dns.active`, or a single process): the zone is computed here from the
 *   same code, the configuration and the platform store, what a DNS server of
 *   this core would serve;
 * - `dnsServer: false, noAnswer: true, refreshed: false`: this core runs a
 *   DNS server, which did not answer in time: the computed zone is given for
 *   display only, it says nothing of what the DNS server serves (its digest
 *   must not be read as a confirmation).
 */

const DEFAULT_TIMEOUT_MS = 3000;
export const REFRESH_MIN_INTERVAL_MS = 1000;
export const ZONE_REQUEST = 'dns:zone';
export const ZONE_REPLY = 'dns:zone:reply';

export type ZoneAnswer = ZoneView & { dnsServer: boolean; noAnswer: boolean; refreshed: boolean };

type ProcessLike = {
  send?: (message: unknown, cb?: (err: Error | null) => void) => unknown;
  on: (event: string, fn: (message: unknown) => void) => unknown;
  removeListener: (event: string, fn: (message: unknown) => void) => unknown;
};
export type ZonePlatform = Parameters<typeof createDnsServer>[0]['platform'];
type ReadOptions = {
  refresh: boolean;
  config: BoilerConfig;
  platform: () => Promise<ZonePlatform>;
  timeoutMs?: number;
  processHandle?: ProcessLike;
  isWorker?: boolean;
};
type MasterReply = { zone: ZoneView | null; refreshed: boolean };

const logger = getLogger('dns-zone');
let lastLocalAt = 0;
let lastLocalZone: ZoneView | null = null;

/** Forget the zone computed here: the next read computes it again (called after a write of a record). */
export function forgetLocalZone (): void {
  lastLocalZone = null;
  lastLocalAt = 0;
}

/**
 * The zone as computed in this process (no DNS server here, or none that
 * answered). A read within a second of the last computation answers that one
 * (`refreshed: false`): a server is built and every record and core row read
 * for each computation.
 */
async function localZone (config: BoilerConfig, platform: ZonePlatform, refresh: boolean, noAnswer: boolean): Promise<ZoneAnswer> {
  const now = Date.now();
  if (lastLocalZone != null && now - lastLocalAt < REFRESH_MIN_INTERVAL_MS) {
    return { ...lastLocalZone, dnsServer: false, noAnswer, refreshed: false };
  }
  const server = createDnsServer({ config, platform, logger, platformRefreshIntervalMs: 0 });
  await server.refreshFromPlatform();
  const zone = server.zoneView();
  lastLocalZone = zone;
  lastLocalAt = now;
  return { ...zone, dnsServer: false, noAnswer, refreshed: refresh && !noAnswer };
}

// One `message` listener per process handle, whatever the number of reads in
// flight (one per read would pass Node's listener warning at eleven).
const pendingByHandle = new WeakMap<ProcessLike, Map<string, (reply: MasterReply) => void>>();

function pendingOf (processHandle: ProcessLike): Map<string, (reply: MasterReply) => void> {
  let pending = pendingByHandle.get(processHandle);
  if (pending != null) return pending;
  const created = new Map<string, (reply: MasterReply) => void>();
  pending = created;
  pendingByHandle.set(processHandle, created);
  processHandle.on('message', (message: unknown) => {
    const reply = message as { type?: string; requestId?: string; zone?: ZoneView | null; refreshed?: boolean } | null;
    if (reply == null || reply.type !== ZONE_REPLY || typeof reply.requestId !== 'string') return;
    const settle = created.get(reply.requestId);
    if (settle != null) settle({ zone: reply.zone ?? null, refreshed: reply.refreshed === true });
  });
  return created;
}

/** The master's reply, or null when it gave none in time (or the request could not be sent). */
async function askMaster (processHandle: ProcessLike, refresh: boolean, timeoutMs: number): Promise<MasterReply | null> {
  const pending = pendingOf(processHandle);
  const requestId = randomUUID();
  return await new Promise<MasterReply | null>((resolve) => {
    const settle = (answer: MasterReply | null) => {
      if (!pending.has(requestId)) return;
      pending.delete(requestId);
      clearTimeout(timer);
      resolve(answer);
    };
    pending.set(requestId, settle);
    const timer = setTimeout(() => settle(null), timeoutMs);
    try {
      processHandle.send!({ type: ZONE_REQUEST, requestId, refresh }, (err) => { if (err != null) settle(null); });
    } catch {
      settle(null);
    }
  });
}

export async function readDnsZone ({ refresh, config, platform, timeoutMs = DEFAULT_TIMEOUT_MS, processHandle = process as unknown as ProcessLike, isWorker = cluster.isWorker }: ReadOptions): Promise<ZoneAnswer> {
  if (!isWorker || typeof processHandle.send !== 'function') return await localZone(config, await platform(), refresh, false);
  const fromMaster = await askMaster(processHandle, refresh, timeoutMs);
  if (fromMaster?.zone != null) return { ...fromMaster.zone, dnsServer: true, noAnswer: false, refreshed: fromMaster.refreshed };
  // The master said it runs no DNS server; or it did not answer, which tells
  // nothing of what its DNS server serves when this core runs one.
  const noAnswer = fromMaster == null && config.get('dns:active') === true;
  if (fromMaster == null) logger.warn('the master did not answer the DNS zone request in time' + (noAnswer ? ': the zone is computed here, unconfirmed' : ''));
  return await localZone(config, await platform(), refresh, noAnswer);
}

type ZoneServer = { zoneView: () => ZoneView; refreshFromPlatform: () => Promise<void> };
type WorkerLike = { send: (message: unknown) => unknown };

/**
 * The master's side of the `dns:zone` request: what its DNS server serves,
 * after a reload of the store rows when asked, at most one reload per second
 * (a request within it answers the last one, `refreshed: false`). Without a
 * DNS server the reply carries no zone: the worker computes it.
 */
export function zoneRequestHandler (dnsServer: ZoneServer | null, log: (line: string) => void, now: () => number = Date.now): (worker: WorkerLike, msg: unknown) => void {
  let lastRefreshAt = -Infinity;
  return (worker, msg) => {
    const request = msg as { type?: string; requestId?: unknown; refresh?: unknown } | null;
    if (request == null || request.type !== ZONE_REQUEST || typeof request.requestId !== 'string') return;
    const reply = (zone: ZoneView | null, refreshed: boolean) => {
      try {
        worker.send({ type: ZONE_REPLY, requestId: request.requestId, zone, refreshed });
      } catch (err) {
        log('[dns] zone reply to worker failed: ' + (err instanceof Error ? err.message : String(err)));
      }
    };
    if (dnsServer == null) return reply(null, false);
    const at = now();
    if (request.refresh !== true || at - lastRefreshAt < REFRESH_MIN_INTERVAL_MS) return reply(dnsServer.zoneView(), false);
    lastRefreshAt = at;
    dnsServer.refreshFromPlatform().then(() => reply(dnsServer.zoneView(), true), (err: unknown) => {
      log('DNS refresh on request failed: ' + (err instanceof Error ? err.message : String(err)));
      reply(dnsServer.zoneView(), false);
    });
  };
}
