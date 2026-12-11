/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { hostingsOf } from 'business/src/admin/scopes.ts';
import type { Hostings } from 'business/src/admin/scopes.ts';
import { listRoleRows, activeGrants } from 'business/src/admin/roles.ts';
import type { AdminStore } from 'business/src/admin/store.ts';
import { hostingsInUse, hostingKeyOfRow, droppedRegions, namingDropped, inUseMessage, IN_USE_SHOWN } from 'business/src/platformConfig/hostingsGuard.ts';
import type { HostingsInUse } from 'business/src/platformConfig/hostingsGuard.ts';
import { readerWith, getEntry } from 'business/src/platformConfig/index.ts';
import type { LocalConfig, KvStore } from 'business/src/platformConfig/index.ts';
import { listClients } from 'oauth2/src/clientRegistry.ts';
import { listPublishers } from 'oauth2/src/clientValidation.ts';
import type { PlatformDB } from '../../../../../storages/interfaces/platformStorage/PlatformDB.ts';

/**
 * What a change of the `hostings` row would leave behind, read from the
 * platform store, for the API (`system.platformConfig.set` / `validate` /
 * `delete` / `seed`) and `bin/platform-config.js`: the cores and active
 * grants it would orphan (`inUse`, a refusal) and the OAuth clients and
 * publishers whose regions name a region it drops (`warnings`, no refusal).
 *
 * `before`: the hierarchy this core reads with the rows as they are; `after`:
 * the one it would read with `changes` made to the rows (`readerWith`: the
 * row's value on a write, this core's files on a removal). Where the store
 * holds no row yet (the first write, a seed), every core is judged as if
 * there were no hierarchy before (`firstRow`, hostingsGuard.ts): the row
 * becomes every core's, whatever this core's files say. A removal is judged
 * on this core's files (the hierarchy it would read).
 */

export type HostingsChange = {
  inUse: HostingsInUse;
  message: string | null;
  warnings: string[];
};

type Store = PlatformDB & KvStore & AdminStore;

export async function hostingsChange (config: LocalConfig, db: Store, changes: ReadonlyMap<string, unknown>, selfCoreId: string): Promise<HostingsChange | null> {
  if (!changes.has('hostings')) return null;
  // Both from the store's rows as this core applies them (a command-line tool did not load the scope).
  const before = hostingsOf(await readerWith(config, db));
  const after = hostingsOf(await readerWith(config, db, changes));
  // No row yet: the change makes the first platform-wide hierarchy (judged against every core).
  const firstRow = changes.get('hostings') !== undefined && await getEntry(db, 'hostings') == null;
  return await hostingsChangeOf(db, before, after, selfCoreId, { firstRow });
}

export async function hostingsChangeOf (db: Store, before: Hostings | null, after: Hostings | null, selfCoreId: string,
  opts: { firstRow?: boolean } = {}): Promise<HostingsChange> {
  const rows = (await db.getAllCoreInfos()) as Array<{ id?: unknown; hosting?: unknown } | null>;
  const cores = rows.filter((r): r is { id: string; hosting?: unknown } => typeof r?.id === 'string')
    .map((r) => ({ id: r.id, hosting: hostingKeyOfRow(r) }));
  const coreIds = [...new Set([selfCoreId, ...cores.map((c) => c.id)])].sort();
  const now = Date.now();
  const grants: Array<{ userId: string; role: string; scope: string }> = [];
  for (const { userId, row } of await listRoleRows(db)) {
    for (const g of activeGrants(row, now)) grants.push({ userId, role: g.role, scope: g.scope });
  }
  const inUse = hostingsInUse(before, after, cores, grants, coreIds, opts);
  const warnings: string[] = [];
  const dropped = droppedRegions(before, after);
  if (dropped.length > 0) {
    const clients = namingDropped((await listClients(db)).map((c) => c.regions), dropped);
    const publishers = namingDropped((await listPublishers(db)).map((p) => p.row.regions), dropped);
    if (clients + publishers > 0) {
      warnings.push(`${clients} OAuth client(s) and ${publishers} publisher(s) are restricted to a region this hierarchy drops (${dropped.join(', ')}): ` +
        'such a client is no longer served by any core of that region, and only a reviewer at scope platform reaches them; change their regions');
    }
  }
  return { inUse, message: inUseMessage(inUse), warnings };
}

/** The `data` of a 409 `platform-config-in-use`: the lists capped, with their totals. */
export function inUseData (inUse: HostingsInUse): Record<string, unknown> {
  return {
    key: 'hostings',
    cores: inUse.cores.slice(0, IN_USE_SHOWN),
    coresTotal: inUse.cores.length,
    grants: inUse.grants.slice(0, IN_USE_SHOWN),
    grantsTotal: inUse.grants.length
  };
}
