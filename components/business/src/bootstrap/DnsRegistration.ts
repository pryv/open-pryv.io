/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import type {} from 'node:fs';
import { joined } from '../admin/coreAvailability.ts';

/**
 * PlatformDB + DNS side-effects for the bootstrap CLI.
 *
 * When the CLI on an existing core issues a bundle for a new core, it also
 * pre-registers the new core in PlatformDB and publishes the DNS entries
 * rqlite peer discovery and client routing need. This happens *before* the
 * bundle is handed to the operator, so by the time the new core boots:
 *
 *  - `/reg/cores?username=…` and `/reg/hostings` already know about it
 *    (as `available:false` until the new core starts and writes its own
 *    row, once its rqlited joined the cluster: `Platform.registerSelf`).
 *  - the stored `lsc` record lists its IP next to the other cores' (the ack
 *    answer returns that list as `lscIps`; a DNS server run by the operator
 *    can publish it). The embedded DNS does not serve this row: it answers
 *    `lsc.{domain}` from the core-info rows, leaving out the cores marked
 *    unavailable, so the new core appears there once it started. Its rqlited
 *    starts after the ack and needs only the existing (available) peers to
 *    join.
 *  - `{core-id}.{domain}` already resolves to its IP.
 *
 * The only non-trivial mutation is the `lsc` record: the DNS-records API
 * replaces records per-subdomain. We want *append* semantics (the record
 * must list every core's IP), so we read-merge-write. Two concurrent
 * bootstrap runs could race on this path (one IP lost): adding a core is
 * meant to be a single-operator action, and nothing here locks it.
 */

const LSC_SUBDOMAIN = 'lsc';

type DnsRecord = { a?: string[]; [k: string]: unknown };
type CoreInfo = {
  id: string;
  ip: string;
  url: string | null;
  hosting: string | null;
  available: boolean;
};
type PlatformDBLike = {
  setCoreInfo: (coreId: string, info: CoreInfo) => Promise<unknown>;
  getCoreInfo: (coreId: string) => Promise<CoreInfo | null>;
  deleteCoreInfo?: (coreId: string) => Promise<unknown>;
  getDnsRecord: (subdomain: string) => Promise<DnsRecord | null>;
  setDnsRecord: (subdomain: string, rec: DnsRecord) => Promise<unknown>;
  deleteDnsRecord: (subdomain: string) => Promise<unknown>;
  getAllCoreInfos?: () => Promise<CoreInfo[]>;
};

type RegisterOpts = {
  platformDB: PlatformDBLike;
  coreId: string;
  ip: string;
  url?: string | null;
  hosting?: string | null;
  replacedIp?: string | null;
};
type UnregisterOpts = {
  platformDB: PlatformDBLike;
  coreId: string;
  /** Required, except with `evenIfJoined` (null: `lsc` left as it is). */
  ip: string | null;
  /** Remove a core that joined too (`remove-core`); see `unregisterNewCore`. */
  evenIfJoined?: boolean;
};
type RequireOpts = { platformDB: PlatformDBLike | null | undefined; coreId: string; ip: string | null };

/**
 * Pre-register a new core in PlatformDB (core-info row, `available: false`)
 * and publish its DNS entries. Idempotent: re-running with the same inputs
 * leaves the state unchanged.
 *
 * @param opts.platformDB - object exposing setCoreInfo / getDnsRecord / setDnsRecord (PlatformDB interface)
 * @param opts.coreId     - e.g. 'core-b'
 * @param opts.ip         - the new core's IP address (IPv4 or IPv6)
 * @param [opts.url=null]     - explicit core.url (DNSless multi-core); optional
 * @param [opts.hosting=null] - hosting region, e.g. 'us-east-1'
 * @param [opts.replacedIp=null] - the IP of the core-info row this one
 *   replaces (`new-core --replace`): removed from `lsc` when it differs from
 *   `ip` and no other core has it. Kept when the engine cannot list the cores.
 */
async function registerNewCore ({ platformDB, coreId, ip, url = null, hosting = null, replacedIp = null }: RegisterOpts): Promise<{ coreInfo: CoreInfo; perCoreAAdded: boolean; lscIpsAfter: string[] }> {
  requireInput({ platformDB, coreId, ip });

  // A fresh row: an administrator's closure of a former row (`closed`) is not
  // kept; the core stays unavailable until it starts and writes its own row anyway.
  const coreInfo = {
    id: coreId,
    ip,
    url,
    hosting,
    available: false
  };
  await platformDB.setCoreInfo(coreId, coreInfo);

  // Per-core A record ({core-id}.{domain} to ip), replacing any earlier one.
  // Idempotent: setDnsRecord is last-writer-wins per subdomain.
  const existingPerCore = await platformDB.getDnsRecord(coreId);
  const targetPerCore = { a: [ip] };
  let perCoreAAdded = true;
  if (existingPerCore != null && arraysEqual(existingPerCore.a, targetPerCore.a)) {
    perCoreAAdded = false; // nothing to write
  } else {
    await platformDB.setDnsRecord(coreId, targetPerCore);
  }

  // lsc.{domain}: append semantics. Read, merge, write.
  const lscBefore = await platformDB.getDnsRecord(LSC_SUBDOMAIN);
  const lscIpsBefore = (lscBefore && Array.isArray(lscBefore.a)) ? lscBefore.a : [];
  let lscIpsAfter = lscIpsBefore.includes(ip) ? lscIpsBefore : [...lscIpsBefore, ip];
  if (replacedIp != null && replacedIp !== ip && lscIpsAfter.includes(replacedIp) &&
      typeof platformDB.getAllCoreInfos === 'function') {
    const others = (await platformDB.getAllCoreInfos()).filter((c) => c.id !== coreId);
    if (!others.some((c) => c.ip === replacedIp)) {
      lscIpsAfter = lscIpsAfter.filter((x: string) => x !== replacedIp);
    }
  }
  if (lscIpsAfter !== lscIpsBefore) {
    await platformDB.setDnsRecord(LSC_SUBDOMAIN, { ...(lscBefore || {}), a: lscIpsAfter });
  }

  return { coreInfo, perCoreAAdded, lscIpsAfter };
}

/**
 * Undo `registerNewCore`. Used by the revoke-token CLI path (with `--ip`)
 * when the operator decides not to deploy the core the bundle was issued
 * for, and by `new-core`'s rollback. Intentionally does NOT touch other
 * cores' entries in `lsc`. `coreInfoDeleted` is true when the core-info row
 * was found unavailable and never started (acked or not: an acked core whose
 * join failed is removed too), also when it could only be left in place (no
 * `deleteCoreInfo`). A core that joined (its row has a `release`) is left
 * whole, row and DNS entries.
 *
 * With `evenIfJoined` (`bin/bootstrap.js remove-core`, a core taken out of
 * the cluster), the core is removed whatever its state: its core-info row
 * (joined, available or not), its own A record (`{core-id}`, whatever it
 * points at) and `ip` from `lsc`, unless another core's row has that IP.
 *
 * @param opts.platformDB
 * @param opts.coreId
 * @param opts.ip - the IP removed from the core's A record and from `lsc`
 * @param [opts.evenIfJoined=false]
 */
async function unregisterNewCore ({ platformDB, coreId, ip, evenIfJoined = false }: UnregisterOpts): Promise<{ coreInfoDeleted: boolean; perCoreDeleted: boolean; lscIpsAfter: string[] }> {
  if (evenIfJoined) {
    // The IP is optional here (a core whose row is gone already): `lsc` is then left as it is.
    requireInput({ platformDB, coreId, ip: ip ?? 'none' });
    return await unregisterCore({ platformDB, coreId, ip: ip ?? null });
  }
  requireInput({ platformDB, coreId, ip });

  // Only remove the core-info row of a core that never joined (no `release`:
  // a running core writes its release at each start) and is unavailable. A
  // joined core keeps its row and its DNS entries, also when it is
  // unavailable (an administrator or its files closed it to new accounts).
  let coreInfoDeleted = false;
  const existing = await platformDB.getCoreInfo(coreId);
  if (existing != null && joined(existing)) {
    const lsc = await platformDB.getDnsRecord(LSC_SUBDOMAIN);
    return { coreInfoDeleted, perCoreDeleted: false, lscIpsAfter: (lsc && Array.isArray(lsc.a)) ? lsc.a : [] };
  }
  if (existing != null && existing.available === false) {
    if (typeof platformDB.deleteCoreInfo === 'function') {
      await platformDB.deleteCoreInfo(coreId);
    } else {
      // Fallback for an engine without deleteCoreInfo (the in-tree engines
      // have it): the row stays in place, unavailable.
      await platformDB.setCoreInfo(coreId, { ...existing, available: false });
    }
    coreInfoDeleted = true;
  }

  // Per-core A record: drop it only if it still points at this ip.
  let perCoreDeleted = false;
  const perCore = await platformDB.getDnsRecord(coreId);
  if (perCore != null && Array.isArray(perCore.a) && perCore.a.length === 1 && perCore.a[0] === ip) {
    await platformDB.deleteDnsRecord(coreId);
    perCoreDeleted = true;
  }

  // lsc.{domain}: remove ip from the list. The record is kept while other
  // cores are listed, deleted when it becomes empty.
  const lsc = await platformDB.getDnsRecord(LSC_SUBDOMAIN);
  const lscIpsBefore = (lsc && Array.isArray(lsc.a)) ? lsc.a : [];
  const lscIpsAfter = lscIpsBefore.filter((x: string) => x !== ip);
  if (lscIpsAfter.length !== lscIpsBefore.length) {
    if (lscIpsAfter.length === 0) {
      await platformDB.deleteDnsRecord(LSC_SUBDOMAIN);
    } else {
      await platformDB.setDnsRecord(LSC_SUBDOMAIN, { ...lsc, a: lscIpsAfter });
    }
  }

  return { coreInfoDeleted, perCoreDeleted, lscIpsAfter };
}

/** `unregisterNewCore` with `evenIfJoined`: the core's row, its own A record, and `ip` from `lsc` when no other core has it. */
async function unregisterCore ({ platformDB, coreId, ip }: { platformDB: PlatformDBLike; coreId: string; ip: string | null }): Promise<{ coreInfoDeleted: boolean; perCoreDeleted: boolean; lscIpsAfter: string[] }> {
  let coreInfoDeleted = false;
  if (await platformDB.getCoreInfo(coreId) != null) {
    if (typeof platformDB.deleteCoreInfo !== 'function') {
      // Leaving the row of a core taken out of the cluster would keep it listed: refuse rather than half-do it.
      throw new Error('DnsRegistration: this platform engine cannot delete a core-info row (no deleteCoreInfo)');
    }
    await platformDB.deleteCoreInfo(coreId);
    coreInfoDeleted = true;
  }

  // The core's own name: removed whatever it points at (the id is the core's, never an account's).
  let perCoreDeleted = false;
  if (await platformDB.getDnsRecord(coreId) != null) {
    await platformDB.deleteDnsRecord(coreId);
    perCoreDeleted = true;
  }

  const lsc = await platformDB.getDnsRecord(LSC_SUBDOMAIN);
  const lscIpsBefore = (lsc && Array.isArray(lsc.a)) ? lsc.a : [];
  let lscIpsAfter = lscIpsBefore;
  if (ip != null && lscIpsBefore.includes(ip)) {
    // Another core at the same address keeps it listed (read after this core's row is gone).
    const others = typeof platformDB.getAllCoreInfos === 'function' ? await platformDB.getAllCoreInfos() : [];
    if (!others.some((c) => c.id !== coreId && c.ip === ip)) {
      lscIpsAfter = lscIpsBefore.filter((x: string) => x !== ip);
      if (lscIpsAfter.length === 0) await platformDB.deleteDnsRecord(LSC_SUBDOMAIN);
      else await platformDB.setDnsRecord(LSC_SUBDOMAIN, { ...lsc, a: lscIpsAfter });
    }
  }
  return { coreInfoDeleted, perCoreDeleted, lscIpsAfter };
}

function requireInput ({ platformDB, coreId, ip }: RequireOpts): void {
  if (platformDB == null) throw new Error('DnsRegistration: platformDB is required');
  if (!coreId) throw new Error('DnsRegistration: coreId is required');
  if (!ip) throw new Error('DnsRegistration: ip is required');
}

function arraysEqual (a: unknown, b: unknown): boolean {
  if (!Array.isArray(a) || !Array.isArray(b)) return false;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

export { registerNewCore, unregisterNewCore };
