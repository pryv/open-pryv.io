/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import AuditFilter from './AuditFilter.ts';
import { isRetentionDays, RETENTION_MIN_DAYS, RETENTION_MAX_DAYS, RETENTION_ADVISORY_DAYS, ACCOUNT_PRUNED_METHOD_ID } from './trailRetention.ts';

/**
 * Retention of the accounts' audit trails of a core
 * (`audit.accountTrails.retentionDays`, per core, in the configuration files
 * only): the setting and its boot check. Null (the default) keeps every
 * account trail as it is. The removal itself is the code every trail shares
 * (trailRetention.ts, `accountTrailKind`).
 *
 * In the files only, never in the platform configuration store: the trail of
 * an account records what administrators and accesses did to it, and an
 * administration session must not be able to shorten it.
 */

const PATH = ['audit', 'accountTrails', 'retentionDays'];
const KEY = PATH.join(':');

type ConfigReader = { get: (key: string) => unknown };
type FilterParam = { methods: { include: string[]; exclude: string[] } };
type Problem = { message: string; path: string[] };

/** The retention in days, or null (kept). A value the boot refuses reads as null: never a removal on a doubt. */
export function accountTrailsRetentionDays (config: ConfigReader): number | null {
  let value: unknown;
  try {
    value = config.get(KEY);
  } catch {
    return null;
  }
  return isRetentionDays(value) ? value : null;
}

/**
 * Boot-time check (also run by bin/check-config.js):
 *  - `problems`: the boot is refused (`retentionDays` anything but null or a
 *    whole number from RETENTION_MIN_DAYS to RETENTION_MAX_DAYS, 0 too: null
 *    is the only spelling of "keep");
 *  - `warnings`: a retention under a year; a retention whose record of a cut
 *    would not be kept (nothing is then removed); the kept trails of erased
 *    accounts (`audit.onUserDelete: keep`) cut too.
 */
export function describeAccountTrailsRetention (config: ConfigReader): { problems: Problem[]; warnings: string[] } {
  const problems: Problem[] = [];
  const warnings: string[] = [];
  let value: unknown;
  try {
    value = config.get(KEY);
  } catch {
    value = undefined;
  }
  if (value != null && !isRetentionDays(value)) {
    problems.push({
      message: `audit.accountTrails.retentionDays must be null (the account trails are kept) or a whole number of days from ${RETENTION_MIN_DAYS} to ${RETENTION_MAX_DAYS}. Got: ${JSON.stringify(value)}.`,
      path: PATH
    });
    return { problems, warnings };
  }
  if (value == null) return { problems, warnings };
  const days = value as number;
  if (days < RETENTION_ADVISORY_DAYS) {
    warnings.push(`audit.accountTrails.retentionDays is ${days}: shorter than a year. The records of who accessed an account's data are removed ` +
      'after that. Check what your obligations ask (HIPAA keeps the documentation of the Security Rule six years, 164.316(b)(2), which is ' +
      'commonly applied to audit records; GDPR Art.5(1)(e) asks that they are not kept longer than needed) and keep your backups accordingly.');
  }
  let keeps = true;
  try {
    keeps = accountTrailKeeps(config, ACCOUNT_PRUNED_METHOD_ID);
  } catch {
    keeps = true; // an invalid filter is a problem of its own check
  }
  if (!keeps) {
    warnings.push(`audit.accountTrails.retentionDays is ${days} but nothing will be removed: audit is off, or audit.storage.filter does not keep ` +
      `${ACCOUNT_PRUNED_METHOD_ID}, the record a removal writes first in the account's trail. Keep that record, or set the retention to null.`);
  }
  let onUserDelete: unknown;
  try {
    onUserDelete = config.get('audit:onUserDelete');
  } catch {
    onUserDelete = undefined;
  }
  if (onUserDelete === 'keep') {
    warnings.push(`audit.accountTrails.retentionDays is ${days} and audit.onUserDelete is keep: the kept trails of erased accounts are cut too, ` +
      `each record ${days} days after it was written. To keep them longer, set a longer retention (2190 for six years).`);
  }
  return { problems, warnings };
}

/** The line the boot logs when a retention is set (null: none). */
export function accountTrailsRetentionLine (config: ConfigReader): string | null {
  const days = accountTrailsRetentionDays(config);
  return days == null ? null : `Audit retention: account trails cut at ${days} days`;
}

const ALL_FILTER: FilterParam = { methods: { include: ['all'], exclude: [] } };

/**
 * Whether a record of `methodId` written now in an account's trail would be
 * kept: audit on, and `audit.storage.filter` selects it. A key the
 * configuration does not give reads as its shipped default
 * (bin/check-config.js reads a file without the defaults under it).
 */
export function accountTrailKeeps (config: ConfigReader, methodId: string): boolean {
  const active = config.get('audit:active');
  if (active != null && active !== true) return false;
  const filter = new AuditFilter({
    syslogFilter: (config.get('audit:syslog:filter') as FilterParam | undefined) ?? ALL_FILTER,
    storageFilter: (config.get('audit:storage:filter') as FilterParam | undefined) ?? ALL_FILTER
  });
  const channels = filter.isAudited(methodId);
  return channels !== false && channels != null && channels.storage === true;
}
