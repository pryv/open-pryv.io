/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { getLogger } from '@pryv/boiler';
import { validateDnsRecord } from 'dns-server/src/recordValidation.ts';

/**
 * Writes of the runtime DNS records, shared by the admin-key route
 * (`/reg/records`) and the administrator-session methods
 * (`/system/admin/dns/records`): the checks, the platform store write, and
 * the refresh that makes this core answer the change at once.
 *
 * Records are persisted to the platform store (replicated), so they survive a
 * master restart and reach every core. The IPC to the master process is a
 * fast-path signal so the local DNS server refreshes immediately; remote cores
 * pick up the change on their next periodic refresh.
 */

type DnsRecord = Record<string, unknown>;

export type DnsPlatform = {
  getDnsRecord: (subdomain: string) => Promise<DnsRecord | null>;
  getAllDnsRecords: () => Promise<Array<{ subdomain: string; records: DnsRecord }>>;
  setDnsRecord: (subdomain: string, records: DnsRecord) => Promise<void>;
  deleteDnsRecord: (subdomain: string) => Promise<void>;
  isNameHeldByAccount: (name: string) => Promise<boolean>;
  refreshPlatformNames: () => Promise<void>;
};

const logger = getLogger('dns-records');

/**
 * Why `subdomain` / `records` cannot be stored, or null: the shape the
 * routes check first, then the record validation of the DNS server.
 */
export function dnsRecordProblem (subdomain: unknown, records: unknown): string | null {
  if (!subdomain || typeof subdomain !== 'string') return 'Missing or invalid subdomain';
  if (!records || typeof records !== 'object') return 'Missing or invalid records';
  const problems = validateDnsRecord(subdomain, records);
  return problems.length > 0 ? 'Invalid DNS record: ' + problems[0] : null;
}

/** The record kinds (`a`, `txt`...) a write names, for an audit record: never their values. */
export function recordTypesOf (records: unknown): string[] {
  return records != null && typeof records === 'object' ? Object.keys(records).slice(0, 20) : [];
}

/**
 * Stores a record checked by `dnsRecordProblem`. `held`: the name is new and
 * an account holds it (a record answers before usernames, so it would take
 * that account's host); an existing record may change. Errors of the
 * platform store are thrown.
 */
export async function storeDnsRecord (platform: DnsPlatform, subdomain: string, records: DnsRecord): Promise<'stored' | 'held'> {
  if (await platform.getDnsRecord(subdomain) == null && await platform.isNameHeldByAccount(subdomain)) return 'held';
  await platform.setDnsRecord(subdomain, records);
  await afterChange(platform, subdomain);
  return 'stored';
}

/** Removes a record: `unknown` when there is none. Errors of the platform store are thrown. */
export async function removeDnsRecord (platform: DnsPlatform, subdomain: string): Promise<'deleted' | 'unknown'> {
  if (await platform.getDnsRecord(subdomain) == null) return 'unknown';
  await platform.deleteDnsRecord(subdomain);
  await afterChange(platform, subdomain);
  return 'deleted';
}

/**
 * The username-rewriter skips the platform's names: re-read them so this
 * worker treats the changed record at once (the others within their periodic
 * refresh); then tell the master's DNS server. The record is stored either
 * way: a failed read is only logged, the next refresh catches up.
 */
async function afterChange (platform: DnsPlatform, subdomain: string): Promise<void> {
  try {
    await platform.refreshPlatformNames();
  } catch (err) {
    logger.warn('could not re-read the platform names after a DNS record change: ' + (err instanceof Error ? err.message : String(err)));
  }
  if (typeof process.send === 'function') {
    process.send({ type: 'dns:updateRecords', data: { subdomain } });
  }
}
