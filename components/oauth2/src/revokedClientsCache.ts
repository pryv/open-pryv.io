/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * Per-core (per-process) cache of the revoked-client epochs, so the
 * resource-server hot path pays at most ONE PlatformDB read per TTL rather
 * than one per request. An operator revoke (a PlatformDB write on any core)
 * takes effect cluster-wide within one TTL — every core reads the shared
 * PlatformDB locally, which is the only cross-core mechanism the independent-
 * cores design allows.
 *
 * Revoke is a token EPOCH: `getRevokedAt(clientId)` returns the revoke time
 * (ms) or null. A token is dead iff it was minted before that time — so a
 * re-registered client's fresh tokens work while its old ones stay dead.
 *
 * Fail-open on a read error once loaded: a transient PlatformDB hiccup keeps
 * the last known map (and backs off one TTL) rather than blocking every oauth
 * session: revoke is a bounded-SLA best-effort control, not an availability
 * gate. Fail-closed before the first load that succeeded (a process started
 * while the platform store does not answer has no map to keep): the read
 * error is thrown, the request refused, until a load succeeds. The same for
 * a client's status never read.
 */

import type { PlatformDB } from '../../../storages/interfaces/platformStorage/PlatformDB.ts';
import { listRevokedClients, getClient } from './storage.ts';
import { logServerError } from './serverLog.ts';

// loadedAt === null ⇒ never loaded (force a cold load on first use, whatever
// the clock reads — the TTL math alone can't distinguish "just booted" from
// "loaded a moment ago").
// `loaded`: a load succeeded once in this process; `error`: the failure of the last load, while none succeeded.
type CacheState = { loadedAt: number | null; epochs: Map<string, number>; loaded: boolean; error: unknown };

let cache: CacheState = { loadedAt: null, epochs: new Map(), loaded: false, error: null };
let refreshing: Promise<void> | null = null;

/**
 * The revoke epoch (ms) for `clientId`, or null if not revoked — using the
 * cached map, refreshed from PlatformDB on first use and whenever older than
 * `ttlSeconds`. Throws the read error while no load ever succeeded (fail
 * closed).
 */
export async function getRevokedAt (
  platform: PlatformDB, clientId: string, ttlSeconds: number, now: number = Date.now()
): Promise<number | null> {
  if (cache.loadedAt == null || (now - cache.loadedAt) > ttlSeconds * 1000) {
    await refresh(platform, now);
  }
  if (!cache.loaded) throw cache.error;
  const at = cache.epochs.get(clientId);
  return at == null ? null : at;
}

/**
 * @private
 * Reload the epoch map. Concurrent callers share one in-flight load. On error,
 * keep the stale map but advance `loadedAt` so the hot path doesn't storm a
 * failing store (retry next TTL).
 */
async function refresh (platform: PlatformDB, now: number): Promise<void> {
  if (refreshing != null) return refreshing;
  refreshing = (async () => {
    try {
      const entries = await listRevokedClients(platform);
      const epochs = new Map<string, number>();
      for (const e of entries) epochs.set(e.clientId, e.revokedAt);
      cache = { loadedAt: now, epochs, loaded: true, error: null };
    } catch (err: unknown) {
      cache = { loadedAt: now, epochs: cache.epochs, loaded: cache.loaded, error: cache.loaded ? null : err };
      logServerError('revokedClientsCache refresh failed', err);
    } finally {
      refreshing = null;
    }
  })();
  return refreshing;
}

// The status of each client asked about, read from its row at most once per
// TTL (bounded: cleared whole past the bound). Like the epochs: a read error
// keeps the last known status, and throws when there is none (fail closed).
const MAX_STATUSES = 1000;
let statuses = new Map<string, { status: string | null; loadedAt: number }>();

/**
 * The status of `clientId` (`active`, `suspended`, `review`, ...), or null
 * when the client has no row (a revoke, answered by `getRevokedAt`), using a
 * per-client entry refreshed from PlatformDB when older than `ttlSeconds`.
 * A row without a status reads as `active`.
 */
export async function getClientStatus (
  platform: PlatformDB, clientId: string, ttlSeconds: number, now: number = Date.now()
): Promise<string | null> {
  const known = statuses.get(clientId);
  if (known != null && (now - known.loadedAt) <= ttlSeconds * 1000) return known.status;
  let status: string | null;
  try {
    const row = await getClient(platform, clientId);
    status = row == null ? null : (typeof row.status === 'string' ? row.status : 'active');
  } catch (err: unknown) {
    logServerError('client status read failed', err);
    if (known == null) throw err;
    status = known.status;
  }
  if (statuses.size >= MAX_STATUSES && !statuses.has(clientId)) statuses = new Map();
  statuses.set(clientId, { status, loadedAt: now });
  return status;
}

/**
 * Test seam: reset the cache so a suite starts cold.
 * @private
 */
export function _resetForTests (): void {
  cache = { loadedAt: null, epochs: new Map(), loaded: false, error: null };
  refreshing = null;
  statuses = new Map();
}
