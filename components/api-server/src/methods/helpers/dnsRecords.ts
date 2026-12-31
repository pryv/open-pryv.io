/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { isIPv4, isIPv6 } from 'node:net';
import { getLogger } from '@pryv/boiler';
import { validateDnsRecord, caaIssuer, withoutServerFields, APEX } from 'dns-server/src/recordValidation.ts';
import { forgetLocalZone } from './dnsZone.ts';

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
type CoreInfoLike = { id?: unknown; ip?: unknown; ipv6?: unknown; dns?: unknown; release?: unknown } | null;
type ConfigReader = { get: (key: string) => unknown };

export type DnsPlatform = {
  getDnsRecord: (subdomain: string) => Promise<DnsRecord | null>;
  getAllDnsRecords: () => Promise<Array<{ subdomain: string; records: DnsRecord }>>;
  setDnsRecord: (subdomain: string, records: DnsRecord) => Promise<void>;
  deleteDnsRecord: (subdomain: string) => Promise<void>;
  isNameHeldByAccount: (name: string) => Promise<boolean>;
  refreshPlatformNames: () => Promise<void>;
  getAllCoreInfos: () => Promise<CoreInfoLike[]>;
  isNameRoutedByPlatform: (name: string) => boolean;
  isPlatformTlsName: (name: string) => boolean;
  isStaticEntryName: (name: string) => boolean;
};

/** A write refused by a guard of the zone: the error id, its message, the HTTP status, its data. */
export type DnsRefusal = { id: string; message: string; httpStatus: number; data?: Record<string, unknown> };

/** Acknowledgements a write may carry (`acknowledge: [...]`) to pass a guard knowingly. */
export const ACK_CAA_BLOCKS_CERTIFICATES = 'caa-blocks-certificates';
export const ACK_NS_DELEGATES_AWAY = 'ns-delegates-away';

/** The bare domain's row name; a client's `updatedAt` dropped from it (the server's). */
export { APEX, withoutServerFields };

const logger = getLogger('dns-records');

const ACKNOWLEDGEMENTS: readonly string[] = [ACK_CAA_BLOCKS_CERTIFICATES, ACK_NS_DELEGATES_AWAY];

/**
 * The parameter `acknowledge`: a list of known acknowledgement names, or why
 * it is not one (an unknown name is refused: a typo must not answer the same
 * refusal again).
 */
export function acknowledgementsOf (value: unknown): string[] | string {
  if (value == null) return [];
  if (!Array.isArray(value) || value.length > 8 || !value.every((v) => typeof v === 'string' && ACKNOWLEDGEMENTS.includes(v))) {
    return '`acknowledge` must be a list of acknowledgement names (' + ACKNOWLEDGEMENTS.join(', ') + ').';
  }
  return [...new Set(value as string[])];
}

/** Whether a write uses what a core of an earlier release drops: the bare domain's row, MX or CAA. */
export function usesNewRecordKinds (subdomain: string, records: DnsRecord): boolean {
  return subdomain === APEX || records.mx != null || records.caa != null;
}

/**
 * The cores whose core-info row carries no `release` (written by every core
 * of this release and later): a core of an earlier release, which drops a
 * whole row holding `mx` or `caa` and the `@` row.
 */
export async function coresNotReady (platform: Pick<DnsPlatform, 'getAllCoreInfos'>): Promise<string[]> {
  const cores = await platform.getAllCoreInfos();
  return cores
    .filter((c): c is NonNullable<CoreInfoLike> => c != null && typeof c.id === 'string')
    .filter((c) => typeof c.release !== 'string' || c.release === '')
    .map((c) => c.id as string)
    .sort();
}

/** The platform's domain from the configuration, lowercased, or null. */
function domainOf (config: ConfigReader): string | null {
  const d = config.get('dns:domain');
  return typeof d === 'string' && d.trim() !== '' ? d.trim().toLowerCase().replace(/\.$/, '') : null;
}

/** The label before `.<domain>` of a name under the domain, '' for the domain itself, null outside it. */
function prefixUnder (name: string, domain: string | null): string | null {
  if (domain == null) return null;
  const n = name.toLowerCase().replace(/\.$/, '');
  if (n === domain) return '';
  return n.endsWith('.' + domain) ? n.slice(0, -(domain.length + 1)) : null;
}

/** A name's record as this core sees it: the store row, else this core's static entry. */
async function recordOf (platform: DnsPlatform, config: ConfigReader, name: string): Promise<DnsRecord | null> {
  const stored = await platform.getDnsRecord(name);
  if (stored != null) return stored;
  const entries = config.get('dns:staticEntries');
  if (entries != null && typeof entries === 'object') {
    const entry = (entries as Record<string, unknown>)[name];
    if (entry != null && typeof entry === 'object') return entry as DnsRecord;
  }
  return null;
}

function listOf (v: unknown): string[] {
  if (typeof v === 'string') return [v];
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
}

/** The `accounturi` parameters of a CAA value (RFC 8657), as written: an empty one included (it pins no account a CA has). */
export function caaAccountUris (value: string): string[] {
  const semi = value.indexOf(';');
  if (semi < 0) return [];
  return value.slice(semi + 1).split(';')
    .map((p) => p.trim())
    .map((p) => /^accounturi[ \t]*=[ \t]*(.*)$/i.exec(p)?.[1]?.trim() ?? null)
    .filter((u): u is string => u != null);
}

const LETS_ENCRYPT_CAA = 'letsencrypt.org';

function caaRecordsOf (caa: unknown[], tag: string): string[] {
  return caa
    .filter((c) => c != null && typeof c === 'object' && (c as { tag?: unknown }).tag === tag)
    .map((c) => String((c as { value?: unknown }).value ?? ''));
}

/**
 * Whether a CAA set stops Let's Encrypt: an `issue` set none of whose records
 * allows it, or an `issuewild` set none of whose records does (wildcard
 * names). A `letsencrypt.org` record allows it when it pins no account
 * (`accounturi`, RFC 8657), or pins exactly one, non-empty, that is one of
 * `accountUrls`, the stored ACME account of the directory in use;
 * `accountUrls` null (not known: no account registered yet for that
 * directory, or the row not readable) counts such a single pin as allowing,
 * as before pins were judged. An empty `accounturi`, or more than one in a
 * record, allows no account, whatever is stored.
 */
export function caaBlocksLetsEncrypt (caa: unknown, accountUrls: readonly string[] | null = null): boolean {
  if (!Array.isArray(caa)) return false;
  const allows = (value: string) => {
    if (caaIssuer(value) !== LETS_ENCRYPT_CAA) return false;
    const pinned = caaAccountUris(value);
    if (pinned.length === 0) return true;
    if (pinned.length > 1 || pinned[0] === '') return false;
    return accountUrls == null || accountUrls.includes(pinned[0]);
  };
  for (const tag of ['issue', 'issuewild']) {
    const set = caaRecordsOf(caa, tag);
    if (set.length > 0 && !set.some(allows)) return true;
  }
  return false;
}

/** The `letsencrypt.org` records of a CAA set. */
function letsEncryptValues (caa: unknown): string[] {
  if (!Array.isArray(caa)) return [];
  return [...caaRecordsOf(caa, 'issue'), ...caaRecordsOf(caa, 'issuewild')].filter((v) => caaIssuer(v) === LETS_ENCRYPT_CAA);
}

/** Whether a `letsencrypt.org` record of the set carries an `accounturi` parameter (an empty one included). */
function hasAccountPins (caa: unknown): boolean {
  return letsEncryptValues(caa).some((v) => caaAccountUris(v).length > 0);
}

/** The set with the parameters of its `letsencrypt.org` records dropped (what it allows by the CA name alone). */
function withoutAccountPins (caa: unknown): unknown {
  if (!Array.isArray(caa)) return caa;
  return caa.map((c) => {
    const value = (c as { value?: unknown })?.value;
    return typeof value === 'string' && caaIssuer(value) === LETS_ENCRYPT_CAA ? { ...(c as object), value: LETS_ENCRYPT_CAA } : c;
  });
}

/** The non-empty accounts the `letsencrypt.org` records of a CAA set pin (`accounturi`), without repeats. */
function pinnedAccountUris (caa: unknown): string[] {
  return [...new Set(letsEncryptValues(caa).flatMap(caaAccountUris).filter((u) => u !== ''))];
}

/**
 * The URL of the stored ACME account of the directory in use (the account
 * row of the platform store, its public part), or null when it is not known:
 * none registered yet for that directory (the first issuance, or after
 * `bin/certificates.js drop --account`), or the row not readable. Null keeps
 * the judgement of the CA name alone.
 */
async function letsEncryptAccountUrls (config: ConfigReader): Promise<string[] | null> {
  try {
    const { directoryUrlFromConfig } = await import('business/src/acme/AcmeOrchestrator.ts');
    const { storedAccountUrlsOf } = await import('business/src/acme/CertRenewer.ts');
    const storages = await import('storages');
    const db = storages.platformDB as { getAcmeAccount?: () => Promise<unknown> } | null | undefined;
    if (db == null || typeof db.getAcmeAccount !== 'function') return null;
    const urls: string[] = storedAccountUrlsOf(await db.getAcmeAccount() as Parameters<typeof storedAccountUrlsOf>[0], directoryUrlFromConfig(config));
    return urls.length > 0 ? urls : null;
  } catch (err) {
    // a fixed text: the message of a parse failure would quote the row
    logger.warn('the ACME account row could not be read (' + (err instanceof Error ? err.name : typeof err) + '): CAA pins (accounturi) are not judged against the stored account for this write');
    return null;
  }
}

/** `isPlatformTlsName` on the platform's names as of now (a core or site added since the last read counts). */
async function isPlatformTlsName (platform: DnsPlatform, name: string): Promise<boolean> {
  await platform.refreshPlatformNames();
  return platform.isPlatformTlsName(name);
}

/**
 * Whether two CAA sets hold the same records, whatever their order (flags
 * absent = 0): a write that keeps the stored set (already accepted, with its
 * acknowledgement when one was needed) does not ask again.
 */
function sameCaaSet (a: unknown, b: unknown): boolean {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  const key = (c: unknown) => {
    const r = (c ?? {}) as { flags?: unknown; tag?: unknown; value?: unknown };
    return JSON.stringify([r.flags ?? 0, r.tag, r.value]);
  };
  const left = a.map(key).sort();
  const right = b.map(key).sort();
  return left.every((k, i) => k === right[i]);
}

/** Whether the ACME directory is Let's Encrypt's (production or staging). */
function usesLetsEncrypt (config: ConfigReader): boolean {
  const url = config.get('letsEncrypt:directoryUrl');
  if (url == null || url === '') return true;
  try {
    const host = new URL(String(url)).hostname.toLowerCase();
    return host === 'letsencrypt.org' || host.endsWith('.letsencrypt.org');
  } catch {
    return false;
  }
}

/**
 * The guards of a write of the zone, after its shape was checked
 * (`dnsRecordProblem`), in order:
 * - the bare domain's row, MX and CAA while a core of an earlier release is
 *   listed (it would drop the row: the name would stop resolving there);
 * - an MX exchange under the platform's domain whose own record is a CNAME
 *   (RFC 2181 section 10.3);
 * - a CAA set that stops Let's Encrypt (a pin of another ACME account than
 *   the stored one of the directory in use included, when one is stored),
 *   at the bare domain or a name the
 *   platform serves over TLS itself (`isPlatformTlsName`), while the platform
 *   renews its certificates with it (unless acknowledged; with another ACME
 *   directory a warning only); a write that keeps the name's stored CAA set
 *   unchanged is not asked again;
 * - an NS set at the bare domain none of whose names reaches a core running
 *   the DNS server (it would delegate the zone away; unless acknowledged).
 */
export async function zoneWriteGuards (platform: DnsPlatform, config: ConfigReader, subdomain: string, records: DnsRecord, acknowledged: readonly string[]): Promise<{ refusal: DnsRefusal | null; warnings: string[] }> {
  const warnings: string[] = [];
  if (usesNewRecordKinds(subdomain, records)) {
    const notReady = await coresNotReady(platform);
    if (notReady.length > 0) {
      return {
        refusal: {
          id: 'dns-cores-not-ready',
          message: `These cores have not registered a release since the upgrade: ${notReady.join(', ')}. A core of an earlier release drops ` +
            'the bare domain\'s record and any record holding MX or CAA (the name would stop resolving there). Upgrade them, or start ' +
            'them once on this release. A core pre-registered and never joined, or one that no longer exists, keeps its row (no tool ' +
            'removes it yet): write the record from a core\'s shell with `bin/dns-records.js load <file> --force`.',
          httpStatus: 409,
          data: { cores: notReady }
        },
        warnings
      };
    }
  }
  const domain = domainOf(config);
  for (const mx of Array.isArray(records.mx) ? records.mx : []) {
    const exchange = (mx as { exchange?: unknown })?.exchange;
    if (typeof exchange !== 'string' || exchange === '.') continue;
    const prefix = prefixUnder(exchange, domain);
    if (prefix == null || prefix === '') continue;
    const target = await recordOf(platform, config, prefix);
    if (target != null && typeof target.cname === 'string') {
      return {
        refusal: {
          id: 'invalid-parameters',
          message: `Invalid DNS record: mx: exchange '${exchange}' is a CNAME; an MX must name a host with an address (RFC 2181 section 10.3).`,
          httpStatus: 400
        },
        warnings
      };
    }
  }
  const judgesCaa = records.caa != null && config.get('letsEncrypt:enabled') === true;
  const accountUrls = judgesCaa && usesLetsEncrypt(config) && hasAccountPins(records.caa) ? await letsEncryptAccountUrls(config) : null;
  if (judgesCaa && caaBlocksLetsEncrypt(records.caa, accountUrls) &&
      (subdomain === APEX || await isPlatformTlsName(platform, subdomain)) &&
      !sameCaaSet(records.caa, (await platform.getDnsRecord(subdomain))?.caa)) {
    if (!usesLetsEncrypt(config)) {
      warnings.push('The CAA set does not name letsencrypt.org; the platform renews its certificates with another ACME directory: check that this set names its CA.');
    } else if (!acknowledged.includes(ACK_CAA_BLOCKS_CERTIFICATES)) {
      const pinned = pinnedAccountUris(records.caa);
      // blocked by the pins: the same set, its pins left out, would allow letsencrypt.org
      const byPin = hasAccountPins(records.caa) && !caaBlocksLetsEncrypt(withoutAccountPins(records.caa), null);
      return {
        refusal: {
          id: 'dns-caa-blocks-certificates',
          message: byPin
            ? `This CAA set allows letsencrypt.org only for the ACME account(s) ${pinned.length > 0 ? pinned.join(', ') : '(none)'} (accounturi; ` +
              'a record with an empty accounturi, or with more than one, allows no account), while the platform renews its certificates with ' +
              (accountUrls != null ? `the account ${accountUrls.join(', ')}` : 'an account not stored yet') +
              ` (\`node bin/certificates.js status\`): they would stop renewing. Pin that account, or repeat with acknowledge: ["${ACK_CAA_BLOCKS_CERTIFICATES}"].`
            : 'This CAA set does not allow letsencrypt.org, with which the platform renews its certificates: they would stop renewing. ' +
              `Add { tag: "issue", value: "letsencrypt.org" }, or repeat with acknowledge: ["${ACK_CAA_BLOCKS_CERTIFICATES}"].`,
          httpStatus: 409,
          data: byPin ? { subdomain, pinned, accounts: accountUrls ?? [] } : { subdomain }
        },
        warnings
      };
    }
  }
  if (subdomain === APEX && Array.isArray(records.ns) && !acknowledged.includes(ACK_NS_DELEGATES_AWAY) &&
      !(await nsReachesPlatform(platform, config, records))) {
    return {
      refusal: {
        id: 'would-lock-out',
        message: 'None of these NS names resolves, through the platform\'s own records, to a core that runs the DNS server: the zone would be ' +
          'delegated away from the platform. Point a name at a DNS core first (its core name <coreId>.<domain> does), or repeat with ' +
          `acknowledge: ["${ACK_NS_DELEGATES_AWAY}"].`,
        httpStatus: 409,
        data: { subdomain, ns: records.ns }
      },
      warnings
    };
  }
  return { refusal: null, warnings };
}

/** Whether one name of an NS set resolves, through the platform's own records, to a core running the DNS server. */
async function nsReachesPlatform (platform: DnsPlatform, config: ConfigReader, apex: DnsRecord): Promise<boolean> {
  const domain = domainOf(config);
  const selfId = String(config.get('core:id') ?? '').toLowerCase();
  const dnsCores = (await platform.getAllCoreInfos())
    .filter((c): c is NonNullable<CoreInfoLike> => c != null && typeof c.id === 'string')
    .filter((c) => c.dns === true || (String(c.id).toLowerCase() === selfId && config.get('dns:active') === true));
  const ids = new Set(dnsCores.map((c) => String(c.id).toLowerCase()));
  const addresses = new Set<string>();
  for (const c of dnsCores) for (const ip of [c.ip, c.ipv6]) if (typeof ip === 'string' && (isIPv4(ip) || isIPv6(ip))) addresses.add(ip);
  const reaches = (rec: DnsRecord | null) => rec != null && [...listOf(rec.a), ...listOf(rec.aaaa)].some((ip) => addresses.has(ip));
  for (const name of listOf(apex.ns)) {
    const prefix = prefixUnder(name, domain);
    if (prefix == null) continue;
    if (prefix === '') {
      if (reaches(apex.a != null || apex.aaaa != null ? apex : config.get('dns:records:root') as DnsRecord | null)) return true;
      continue;
    }
    if (ids.has(prefix)) return true;
    if (reaches(await recordOf(platform, config, prefix))) return true;
  }
  return false;
}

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
 * The audit `diff` of a write: for the bare domain its values before and
 * after (public DNS data), for another name its record kinds only; plus the
 * acknowledgements the write carried (a guard passed knowingly) and whether
 * it moved a static entry of the files to the store.
 */
export function dnsWriteDiff ({ subdomain, records, before, acknowledged, adopted }: { subdomain: string; records: unknown; before?: unknown; acknowledged: readonly string[]; adopted: boolean }): Record<string, unknown> {
  const diff: Record<string, unknown> = subdomain === APEX ? { before: before ?? null, after: records } : { recordTypes: recordTypesOf(records) };
  if (acknowledged.length > 0) diff.acknowledged = [...acknowledged];
  if (adopted) diff.adopted = true;
  return diff;
}

/**
 * Stores a record checked by `dnsRecordProblem`. `held`: the name is new and
 * an account holds it (a record answers before usernames, so it would take
 * that account's host); an existing record may change. Errors of the
 * platform store are thrown.
 */
export async function storeDnsRecord (platform: Pick<DnsPlatform, 'getDnsRecord' | 'isNameHeldByAccount' | 'setDnsRecord' | 'refreshPlatformNames'>, subdomain: string, records: DnsRecord): Promise<'stored' | 'held'> {
  if (subdomain === APEX) {
    // The bare domain's row: no account holds it; its time is the SOA serial.
    await platform.setDnsRecord(APEX, { ...records, updatedAt: Date.now() });
    await afterChange(platform, subdomain);
    return 'stored';
  }
  if (await platform.getDnsRecord(subdomain) == null && await platform.isNameHeldByAccount(subdomain)) return 'held';
  await platform.setDnsRecord(subdomain, records);
  await afterChange(platform, subdomain);
  return 'stored';
}

/** Removes a record: `unknown` when there is none. Errors of the platform store are thrown. */
export async function removeDnsRecord (platform: Pick<DnsPlatform, 'getDnsRecord' | 'deleteDnsRecord' | 'refreshPlatformNames'>, subdomain: string): Promise<'deleted' | 'unknown'> {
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
async function afterChange (platform: Pick<DnsPlatform, 'refreshPlatformNames'>, subdomain: string): Promise<void> {
  forgetLocalZone();
  try {
    await platform.refreshPlatformNames();
  } catch (err) {
    logger.warn('could not re-read the platform names after a DNS record change: ' + (err instanceof Error ? err.message : String(err)));
  }
  // Not on a closed channel (a worker finishing its requests after a rolling
  // restart disconnected it): the send would fail past any try, ending the
  // worker. The master's periodic refresh picks the record up then.
  if (typeof process.send === 'function' && process.connected) {
    try {
      process.send({ type: 'dns:updateRecords', data: { subdomain } }, undefined, undefined, () => { /* not delivered: the periodic refresh */ });
    } catch { /* master not attached */ }
  }
}
