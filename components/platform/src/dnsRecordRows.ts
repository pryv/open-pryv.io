/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * The runtime DNS records of the platform store (`dns-record/<name>`, the
 * bare domain's row `dns-record/@` included) in a platform backup, and back.
 *
 * Exported as the rows are stored (`{ key, value }`, the value the record's
 * JSON), without the ACME challenge rows: they are transient (written for one
 * certificate order, removed after it) and restored they would answer a
 * challenge long gone. A restore writes the rows absent from the store and
 * keeps every row present (a live value is never replaced; one that differs
 * from the backup is reported, `bin/dns-records.js load` replaces it). A row
 * the embedded DNS would refuse to serve is skipped; so is a name an account
 * holds (a record under it would take the account's host).
 */

import type { DnsRecord } from '../../../storages/interfaces/platformStorage/PlatformDB.ts';
import { validateDnsRecord, normalizeStoredRecord, APEX } from 'dns-server/src/recordValidation.ts';

export const DNS_RECORD_PREFIX = 'dns-record/';
const ACME_CHALLENGE_LABEL = '_acme-challenge';

/** What a restore did with the DNS rows of a backup. */
export type DnsRecordRestoreSummary = {
  /** The names written (absent from the store). */
  written: string[];
  /** Present in the store with the backup's value. */
  kept: number;
  /** Present in the store with another value: kept, not overwritten. */
  differing: string[];
  /** Not written, and why. */
  skipped: Array<{ subdomain: string, reason: string }>;
};

export function emptyDnsRecordRestoreSummary (): DnsRecordRestoreSummary {
  return { written: [], kept: 0, differing: [], skipped: [] };
}

/** An ACME challenge name (`_acme-challenge`, `_acme-challenge.<name>`). */
export function isAcmeChallengeName (subdomain: string): boolean {
  const lower = subdomain.toLowerCase();
  return lower === ACME_CHALLENGE_LABEL || lower.startsWith(ACME_CHALLENGE_LABEL + '.');
}

/** A DNS row as exported by a platform backup. */
export function isDnsRecordEntry (entry: { key?: unknown }): entry is { key: string, value: string } {
  return typeof entry.key === 'string' && entry.key.startsWith(DNS_RECORD_PREFIX);
}

/** The DNS rows of the store, for a platform backup (`{ key, value }` each), without the ACME challenge rows. */
export async function exportDnsRecordRows (db: { listPlatformKvEntries (prefix: string): Promise<Array<{ key: string, value: string }>> }): Promise<Array<{ key: string, value: string }>> {
  const rows = await db.listPlatformKvEntries(DNS_RECORD_PREFIX);
  return rows.filter((row) => !isAcmeChallengeName(row.key.slice(DNS_RECORD_PREFIX.length)));
}

/**
 * Write the DNS rows of a backup that the store does not hold (see the module
 * comment). The bare domain's row is written with the time of this write
 * (`updatedAt`, its SOA serial): a serial older than the one the secondaries
 * hold would not be transferred.
 */
export async function importDnsRecordRows (
  db: { getDnsRecord (subdomain: string): Promise<DnsRecord | null>, setDnsRecord (subdomain: string, records: DnsRecord): Promise<void> },
  entries: Array<{ key: string, value: string }>,
  opts: { isNameHeldByAccount?: (name: string) => Promise<boolean>, now?: () => number } = {}
): Promise<DnsRecordRestoreSummary> {
  const summary = emptyDnsRecordRestoreSummary();
  const now = opts.now ?? Date.now;
  const seen = new Set<string>();
  for (const { key, value } of entries) {
    const subdomain = key.slice(DNS_RECORD_PREFIX.length);
    if (seen.has(subdomain)) continue;
    seen.add(subdomain);
    if (isAcmeChallengeName(subdomain)) {
      summary.skipped.push({ subdomain, reason: 'an ACME challenge (transient)' });
      continue;
    }
    let records: unknown;
    try { records = JSON.parse(value); } catch { records = null; }
    const normalized = normalizeStoredRecord(subdomain, records);
    const problems = records == null ? ['not a JSON record'] : validateDnsRecord(normalized.subdomain, normalized.records);
    if (problems.length > 0) {
      summary.skipped.push({ subdomain, reason: 'not a record the DNS serves: ' + problems[0] });
      continue;
    }
    let live: DnsRecord | null;
    try {
      live = await db.getDnsRecord(subdomain);
    } catch {
      // A stored row that does not read back is not replaced either.
      summary.differing.push(subdomain);
      continue;
    }
    if (live != null) {
      if (JSON.stringify(withoutStamp(subdomain, live)) === JSON.stringify(withoutStamp(subdomain, records as DnsRecord))) summary.kept++;
      else summary.differing.push(subdomain);
      continue;
    }
    if (subdomain !== APEX && opts.isNameHeldByAccount != null && await opts.isNameHeldByAccount(subdomain)) {
      summary.skipped.push({ subdomain, reason: 'an account holds this name' });
      continue;
    }
    await db.setDnsRecord(subdomain, subdomain === APEX ? { ...withoutStamp(APEX, records as DnsRecord), updatedAt: now() } as DnsRecord : records as DnsRecord);
    summary.written.push(subdomain);
  }
  return summary;
}

/** The record without the server-set time of the bare domain's row, to compare it. */
function withoutStamp (subdomain: string, records: DnsRecord): DnsRecord {
  if (subdomain !== APEX || records == null || typeof records !== 'object') return records;
  const rest = { ...records } as Record<string, unknown>;
  delete rest.updatedAt;
  return rest as DnsRecord;
}
