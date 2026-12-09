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
}

/**
 * Why `--delete-on-success` / `--move-on-success` must leave the backup where
 * it is, or null when the restore fully succeeded: at least one account
 * restored, every account of the backup in scope restored, verification (when
 * asked) green, and every erasure record of an account restored with
 * `--restore-erased` marked restored. Anything else may leave the backup the
 * only copy of an account, or the one a rerun needs.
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
  return null;
}
