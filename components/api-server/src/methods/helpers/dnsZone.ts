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
 * (`dns:zone` IPC, see bin/master.js), after a reload of the store rows when
 * `refresh` is set (at most one reload per second per core: a call within a
 * second of the last reload answers without reloading).
 *
 * Without a DNS server in this core's master (no `dns.active`, a single
 * process, or no answer in time), the zone is computed here from the same
 * code, the configuration and the platform store, and marked
 * `dnsServer: false`: what a DNS server of this core would serve.
 */

const DEFAULT_TIMEOUT_MS = 3000;
export const REFRESH_MIN_INTERVAL_MS = 1000;
export const ZONE_REQUEST = 'dns:zone';
export const ZONE_REPLY = 'dns:zone:reply';

export type ZoneAnswer = ZoneView & { dnsServer: boolean; refreshed: boolean };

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

const logger = getLogger('dns-zone');
let lastLocalRefreshAt = 0;
let lastLocalZone: ZoneView | null = null;

/** The zone as computed in this process (no DNS server here); a refresh within a second of the last one answers that one. */
async function localZone (config: BoilerConfig, platform: ZonePlatform, refresh: boolean): Promise<ZoneAnswer> {
  const now = Date.now();
  if (refresh && lastLocalZone != null && now - lastLocalRefreshAt < REFRESH_MIN_INTERVAL_MS) {
    return { ...lastLocalZone, dnsServer: false, refreshed: false };
  }
  const server = createDnsServer({ config, platform, logger, platformRefreshIntervalMs: 0 });
  await server.refreshFromPlatform();
  const zone = server.zoneView();
  if (refresh) {
    lastLocalZone = zone;
    lastLocalRefreshAt = now;
  }
  return { ...zone, dnsServer: false, refreshed: refresh };
}

export async function readDnsZone ({ refresh, config, platform, timeoutMs = DEFAULT_TIMEOUT_MS, processHandle = process as unknown as ProcessLike, isWorker = cluster.isWorker }: ReadOptions): Promise<ZoneAnswer> {
  if (!isWorker || typeof processHandle.send !== 'function') return await localZone(config, await platform(), refresh);
  const requestId = randomUUID();
  const fromMaster = await new Promise<{ zone: ZoneView; refreshed: boolean } | null>((resolve) => {
    let settled = false;
    const settle = (answer: { zone: ZoneView; refreshed: boolean } | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      processHandle.removeListener('message', onMessage);
      resolve(answer);
    };
    const onMessage = (message: unknown) => {
      const reply = message as { type?: string; requestId?: string; zone?: ZoneView | null; refreshed?: boolean } | null;
      if (reply == null || reply.type !== ZONE_REPLY || reply.requestId !== requestId) return;
      settle(reply.zone != null ? { zone: reply.zone, refreshed: reply.refreshed === true } : null);
    };
    const timer = setTimeout(() => settle(null), timeoutMs);
    processHandle.on('message', onMessage);
    try {
      processHandle.send!({ type: ZONE_REQUEST, requestId, refresh }, (err) => { if (err != null) settle(null); });
    } catch {
      settle(null);
    }
  });
  if (fromMaster != null) return { ...fromMaster.zone, dnsServer: true, refreshed: fromMaster.refreshed };
  return await localZone(config, await platform(), refresh);
}
