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
 * Per client: the suspension and the purge are best effort (a failure is
 * reported), the removal is not skipped by them; a client whose removal
 * fails is reported and the others go on. A suspension of the publisher
 * (not a deletion) changes nothing here.
 *
 * A username change moves the name in every tester list (`renameTesterEverywhere`):
 * the old name, free again, could otherwise be registered by another account.
 */

import type { PlatformDB } from '../../../../storages/interfaces/platformStorage/PlatformDB.ts';
import type { OAuthClient } from '../storage.ts';
import { setClientStatus } from '../clientReview.ts';
import { PREFIX_PUBLISHER } from '../clientValidation.ts';
import { checkedClientRow } from '../clientRegistry.ts';
import { updatePlatformKv } from 'business/src/admin/store.ts';
import type { AdminStore } from 'business/src/admin/store.ts';
import { indexedClientIds, removeDeveloperClient, PREFIX_CLIENT, PREFIX_APP_INDEX } from './apps.ts';

export type DeletionReport = { clients: string[]; failed: Array<{ clientId: string; error: string }>; testersCleared: number };

export async function deleteDeveloperAccount (platform: PlatformDB, account: { id: string; username: string },
  purgeGrants: (clientId: string) => Promise<unknown>): Promise<DeletionReport> {
  const report: DeletionReport = { clients: [], failed: [], testersCleared: 0 };
  for (const clientId of await indexedClientIds({ platform }, account.id)) {
    let own = false;
    const errors: string[] = [];
    try {
      const raw = await platform.getPlatformKv(PREFIX_CLIENT + clientId);
      let row: OAuthClient | null = null;
      try { row = raw != null ? JSON.parse(raw) as OAuthClient : null; } catch { row = null; }
      // A row that cannot be read is removed as its own: its index entry says so.
      own = raw != null && (row == null || (row.origin === 'developer' && row.owner?.userId === account.id));
      if (own) {
        // The suspension and the purge are best effort: whatever they
        // answer, the client is removed (tombstone: its tokens die on
        // every core), never left serving without an owner.
        try {
          await setClientStatus(platform, clientId, { status: 'suspended', by: 'account-deletion', note: 'its owning account was deleted' });
        } catch (err) { errors.push('suspend: ' + String((err as Error)?.message ?? err)); }
        try {
          await purgeGrants(clientId);
        } catch (err) { errors.push('purge: ' + String((err as Error)?.message ?? err)); }
        await removeDeveloperClient({ platform }, account.id, clientId);
      } else {
        // Not (or no longer) its own: only the index entry goes.
        await platform.deletePlatformKv(PREFIX_APP_INDEX + account.id + '/' + clientId);
      }
    } catch (err) {
      errors.push('remove: ' + String((err as Error)?.message ?? err));
    }
    if (errors.length > 0) report.failed.push({ clientId, error: errors.join('; ') });
    // Removed (its tokens void), even when a step before failed.
    if (!errors.some((e) => e.startsWith('remove: '))) report.clients.push(clientId);
  }
  await platform.deletePlatformKv(PREFIX_PUBLISHER + account.id);
  report.testersCleared = await removeTesterEverywhere(platform, account.username);
  return report;
}

/** Remove a username from the testers of every developer client (compare-and-set per row). Returns the rows changed. */
export async function removeTesterEverywhere (platform: PlatformDB, username: string): Promise<number> {
  return replaceTesterEverywhere(platform, username, null);
}

/** A renamed account keeps its place in every tester list: the old name replaced by the new one. Returns the rows changed. */
export async function renameTesterEverywhere (platform: PlatformDB, oldUsername: string, newUsername: string): Promise<number> {
  return replaceTesterEverywhere(platform, oldUsername, newUsername);
}

async function replaceTesterEverywhere (platform: PlatformDB, username: string, replacement: string | null): Promise<number> {
  let changed = 0;
  for (const { key, value } of await platform.listPlatformKvEntries(PREFIX_CLIENT)) {
    if (!value.includes(JSON.stringify(username))) continue;
    try {
      const done = await updatePlatformKv(platform as unknown as AdminStore, key, (raw) => {
        if (raw == null) return null;
        const row = JSON.parse(raw) as OAuthClient;
        if (row.origin !== 'developer' || !Array.isArray(row.testers) || !row.testers.includes(username)) return null;
        const kept = row.testers.filter((t) => t !== username);
        const testers = replacement != null && !kept.includes(replacement) ? [...kept, replacement] : kept;
        const { testers: _t, ...rest } = row;
        const next = { ...rest, ...(testers.length > 0 ? { testers } : {}) } as OAuthClient;
        return { next: JSON.stringify(checkedClientRow(next, Date.now(), row)), result: true };
      });
      if (done != null) changed++;
    } catch {
      // An unreadable row keeps its list; the name only matters under a `testers` policy.
    }
  }
  return changed;
}
