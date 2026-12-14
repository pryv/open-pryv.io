/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { userInfo } from 'node:os';
import { createId } from '@paralleldrive/cuid2';
import timestamp from 'unix-timestamp';
import * as storages from 'storages';
import AuditFilter from 'audit/src/AuditFilter.ts';
import C from 'audit/src/Constants.ts';
import { applyAuditChainConfig } from 'audit/src/chainActivation.ts';
import { trailWriteProblem } from '../systemAdminAudit.ts';

/**
 * The record of an act done by a tool run from a core's shell (`bin/admin.js`,
 * `bin/dns-records.js`), outside the server: written by the tool itself in
 * this core's platform trail, under the act's method id (`admin.cli.*`,
 * declared in audit/src/apiMethods/), with `subject: { via: 'cli', osUser }`.
 *
 * A tool asks `shellTrailPlan` before the act and refuses it when the record
 * should go to the trail and this process cannot write it there (typically the
 * tool run as root while the server runs as another user), then writes the
 * record with `writeShellRecord` once the act is done.
 */

type ConfigReader = { get: (key: string) => unknown };
type TrailStore = { createEvent: (event: Record<string, unknown>) => Promise<unknown> };
type ShellTrailStorage = { acceptsPlatformTrail?: () => boolean; forUser: (userId: string) => Promise<TrailStore> };
type FilterParam = NonNullable<ConstructorParameters<typeof AuditFilter>[0]>['syslogFilter'];

/**
 * Where the record of `methodId` goes: `{ storage, methodId }` when audit is
 * on, the audit storage keeps the trail and `audit.platformTrail.filter`
 * selects the id (`admin-acts` does); `{ problem }` when it should go there
 * but this process cannot write it (never create the trail's file, nor its
 * journal, as another user than the server's); null when no record is kept.
 */
export function shellTrailPlan (config: ConfigReader, methodId: string): { storage: ShellTrailStorage; methodId: string } | { problem: string } | null {
  if (config.get('audit:active') !== true) return null;
  const storage = storages.auditStorage as ShellTrailStorage | null;
  if (storage == null || storage.acceptsPlatformTrail?.() !== true) return null;
  const filter = new AuditFilter({
    syslogFilter: config.get('audit:syslog:filter') as FilterParam,
    storageFilter: config.get('audit:storage:filter') as FilterParam,
    platformTrailFilter: (config.get('audit:platformTrail:filter') as FilterParam | undefined) ?? null
  });
  const channels = filter.isAudited(methodId);
  if (!channels || channels.platformTrail !== true) return null;
  const problem = trailWriteProblem(storage);
  if (problem != null) return { problem };
  // This process may write without the audit component started: it chains as the server does.
  applyAuditChainConfig(storage, config);
  return { storage, methodId };
}

/** The OS user running the tool (`unknown` without a passwd entry, as in some containers). */
export function shellOsUser (): string {
  try {
    return userInfo().username;
  } catch {
    return 'unknown';
  }
}

/**
 * Writes the record of an act in the platform trail (a `plan` that can take
 * it): `record` is completed with `subject: { via: 'cli', osUser }`; `source`
 * names the tool (`admin-cli`, `dns-records-cli`). Throws when the storage
 * refuses it.
 */
export async function writeShellRecord (plan: { storage: ShellTrailStorage; methodId: string }, source: string, record: Record<string, unknown>): Promise<void> {
  const now = timestamp.now();
  const event = {
    id: createId(),
    createdBy: 'system',
    modifiedBy: 'system',
    streamIds: [C.ACCESS_STREAM_ID_PREFIX + source, C.ACTION_STREAM_ID_PREFIX + plan.methodId],
    time: now,
    endTime: now,
    created: now,
    modified: now,
    trashed: false,
    type: C.EVENT_TYPE_VALID,
    content: { action: plan.methodId, source: { name: source }, record: { subject: { via: 'cli', osUser: shellOsUser() }, ...record } }
  };
  const trail = await plan.storage.forUser(C.PLATFORM_TRAIL_USER_ID);
  await trail.createEvent(event);
}
