/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/** An account named in a restore report. */
interface ReportedAccount {
  userId?: string;
}

/** The parts of a restore report (bin/backup.js) the source cleanup reads. */
export interface RestoreOutcome {
  restored: ReportedAccount[];
  skipped?: ReportedAccount[];
  conflicts?: ReportedAccount[];
  erasedSince?: ReportedAccount[];
  deleted?: ReportedAccount[];
  restoredStampFailed?: ReportedAccount[];
  // What a restored account (or the platform) did not get back from it.
  uniqueValuesLost?: number;
  aliases?: { refused?: unknown[] };
  externalIds?: { lost?: number, namespaceMissing?: number, invalid?: number };
  dnsRecords?: { skipped?: unknown[], differing?: unknown[] };
  managedRetained?: { skipped?: unknown[] };
}

/**
 * Why `--delete-on-success` / `--move-on-success` must leave the backup where
 * it is, or null when the restore fully succeeded: at least one account
 * restored, every account of the backup in scope restored, verification (when
 * asked) green, every erasure record of an account restored with
 * `--restore-erased` marked restored, and nothing of the restored accounts
 * left out (a unique value, an alias or an external id held elsewhere, a DNS
 * record skipped or kept with another value, retained managed data skipped).
 * Anything else may leave the backup the only copy of an account or of a
 * value, or the one a rerun needs.
 */
export function restoreSourceKeptReason (report: RestoreOutcome, opts: { verifyIncomplete: boolean }): string | null {
  if (opts.verifyIncomplete) return 'integrity verification incomplete or failed';
  if ((report.restoredStampFailed ?? []).length > 0) {
    return 'an erasure record could not be marked restored: run this restore again from it with --restore-erased once the ledger is reachable';
  }
  const notRestored = new Set<string>();
  for (const list of [report.skipped, report.conflicts, report.erasedSince, report.deleted]) {
    for (const account of list ?? []) notRestored.add(account.userId ?? JSON.stringify(account));
  }
  if (notRestored.size > 0) return `${notRestored.size} account(s) of it not restored (see the report)`;
  if (report.restored.length === 0) return 'nothing was restored';
  const xid = report.externalIds ?? {};
  const left = [
    [report.uniqueValuesLost ?? 0, 'unique value(s)'],
    [(report.aliases?.refused ?? []).length, 'alias(es)'],
    [(xid.lost ?? 0) + (xid.namespaceMissing ?? 0) + (xid.invalid ?? 0), 'external id(s)'],
    [(report.dnsRecords?.skipped ?? []).length + (report.dnsRecords?.differing ?? []).length, 'DNS record(s)'],
    [(report.managedRetained?.skipped ?? []).length, 'retained managed data set(s)']
  ].filter(([count]) => (count as number) > 0).map(([count, what]) => `${count} ${what}`);
  if (left.length > 0) return `${left.join(', ')} of it not restored, of which it may hold the only copy (see the report)`;
  return null;
}
