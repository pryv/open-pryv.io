/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * The developer space when an account is deleted (run by the deletion of the
 * account on its home core, before its data is erased):
 *
 * - each client it owns is suspended (no new consent nor refresh anywhere
 *   while the rest runs), its grants on this core purged (`purgeGrants`, the
 *   operator's `purge-grants`), then removed with a revoke tombstone (its
 *   tokens die on every core) and its counted grants released;
 * - its publisher row is removed;
 * - its username is removed from the testers of every developer client (a
 *   username may be registered again by another account).
 *
 * Best effort per client: one that fails is reported and the others go on.
 * A suspension of the publisher (not a deletion) changes nothing here.
 */

import type { PlatformDB } from '../../../../storages/interfaces/platformStorage/PlatformDB.ts';
import type { OAuthClient } from '../storage.ts';
import { setClientStatus } from '../clientReview.ts';
import { PREFIX_PUBLISHER } from '../clientValidation.ts';
import { checkedClientRow } from '../clientRegistry.ts';
import { updatePlatformKv } from 'business/src/admin/store.ts';
import type { AdminStore } from 'business/src/admin/store.ts';
import { indexedClientIds, removeDeveloperClient, PREFIX_CLIENT } from './apps.ts';

export type DeletionReport = { clients: string[]; failed: Array<{ clientId: string; error: string }>; testersCleared: number };

export async function deleteDeveloperAccount (platform: PlatformDB, account: { id: string; username: string },
  purgeGrants: (clientId: string) => Promise<unknown>): Promise<DeletionReport> {
  const report: DeletionReport = { clients: [], failed: [], testersCleared: 0 };
  for (const clientId of await indexedClientIds({ platform }, account.id)) {
    try {
      const raw = await platform.getPlatformKv(PREFIX_CLIENT + clientId);
      const row = raw != null ? JSON.parse(raw) as OAuthClient : null;
      if (row != null && row.origin === 'developer' && row.owner?.userId === account.id) {
        await setClientStatus(platform, clientId, { status: 'suspended', by: 'account-deletion', note: 'its owning account was deleted' });
        await purgeGrants(clientId);
        await removeDeveloperClient({ platform }, account.id, clientId);
      } else {
        // Not (or no longer) its own: only the index entry goes.
        await platform.deletePlatformKv('oauth-dev-app/' + account.id + '/' + clientId);
      }
      report.clients.push(clientId);
    } catch (err) {
      report.failed.push({ clientId, error: String((err as Error)?.message ?? err) });
    }
  }
  await platform.deletePlatformKv(PREFIX_PUBLISHER + account.id);
  report.testersCleared = await removeTesterEverywhere(platform, account.username);
  return report;
}

/** Remove a username from the testers of every developer client (compare-and-set per row). Returns the rows changed. */
export async function removeTesterEverywhere (platform: PlatformDB, username: string): Promise<number> {
  let changed = 0;
  for (const { key, value } of await platform.listPlatformKvEntries(PREFIX_CLIENT)) {
    if (!value.includes(JSON.stringify(username))) continue;
    try {
      const done = await updatePlatformKv(platform as unknown as AdminStore, key, (raw) => {
        if (raw == null) return null;
        const row = JSON.parse(raw) as OAuthClient;
        if (row.origin !== 'developer' || !Array.isArray(row.testers) || !row.testers.includes(username)) return null;
        const testers = row.testers.filter((t) => t !== username);
        const { testers: _t, ...rest } = row;
        const next = { ...rest, ...(testers.length > 0 ? { testers } : {}) } as OAuthClient;
        return { next: JSON.stringify(checkedClientRow(next, Date.now())), result: true };
      });
      if (done != null) changed++;
    } catch {
      // An unreadable row keeps its list; the name only matters under a `testers` policy.
    }
  }
  return changed;
}
