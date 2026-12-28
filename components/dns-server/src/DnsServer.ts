/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * Optional embedded DNS server, authoritative for `dns.domain` (a name outside
 * it is REFUSED). Inside the domain it answers, in this order: the bare domain
 * (the store's `@` row, else `dns.records.root`, NS and SOA generated when
 * neither gives them); `lsc` and the service names `reg` / `access` / `mfa`
 * (every core not marked unavailable); hosted sites (the cores advertising
 * them); static entries and stored records (`dns.staticEntries`, PlatformDB
 * rows such as `_acme-challenge`); then `<coreId>` and `<username>` from
 * PlatformDB (NXDOMAIN when neither exists; SERVFAIL instead while the stored
 * records were never read).
 *
 * The server owns its own UDP (dgram) and TCP (net) listeners and validates
 * every incoming message on the raw buffer (see `wire.ts`) before anything
 * decodes it. dns2 is used only to ENCODE the response records; its decoder
 * never sees request bytes. Each request is handled in isolation: a failure is
 * caught, logged through one rate-limited aggregated warning, and answered with
 * SERVFAIL where a reply is owed, so one bad request cannot affect the server.
 * Runs in-process in master.js.
 */

import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { createSocket } from 'node:dgram';
import { createServer } from 'node:net';
import type { Socket as DgramSocket, RemoteInfo } from 'node:dgram';
import type { Server as NetServer, Socket as NetSocket } from 'node:net';
import type { ConfigLike as BoilerConfig, Logger } from '@pryv/boiler';
import { validateRequest, isIgnorableUdpSource, TYPE_OPT } from './wire.ts';
import type { WireResult, WireHeader, EdnsQuery } from './wire.ts';
import { validateDnsRecord, isEncodableAnswer, normalizeStoredRecord, mxProblems, caaProblems, fileCaaProblem, APEX } from './recordValidation.ts';
import type { EncodableAnswer, MxRecord, CaaRecord, SoaOverride } from './recordValidation.ts';
import { isPlatformNoAnswer } from 'storages/interfaces/platformStorage/noAnswer.ts';
import { ResponseRateLimiter, LookupMissBudget, readRrlConfig, networkOf } from './responseRateLimit.ts';
import { issuerLabelUnderDomain } from 'oauth2/src/issuerHost.ts';
import { DNS_SERVICE_NAMES } from 'platform/src/coreIdentity.ts';
const require = createRequire(import.meta.url);

const dns2 = require('dns2');
const { Packet } = dns2;
const { buildA, buildAAAA, buildCNAME, buildMX, buildNS, buildSOA, buildTXT, buildCAA } = require('./records.ts');
const { hostedSiteNames } = require('business/src/hostedSites.ts');

/**
 * Default interval for refreshing runtime DNS records from PlatformDB.
 * Multi-core deployments rely on this for Core B to see a record created on Core A.
 * ACME challenges are typically valid for >= 1 hour, so 30s is plenty.
 * Set via opts.platformRefreshIntervalMs (tests use a shorter value).
 */
const DEFAULT_PLATFORM_REFRESH_INTERVAL_MS = 30000;

/** Retry interval of a first platform refresh that got no answer at start. */
const START_RETRY_INTERVAL_MS = 1000;

/**
 * Subdomains that are part of the open-pryv.io distribution surface: every
 * core answers these endpoints directly (`/reg/*`, `/reg/access/*`, `/mfa/*`
 * are all routes inside master.js in v2). The embedded DNS resolves
 * them to ALL available cores' IPs so clients can round-robin across the
 * cluster without the operator having to maintain explicit staticEntries.
 * Operators keep full control over non-reserved names via
 * `dns.staticEntries` (e.g. `sw`, `mail`, vanity subdomains).
 *
 * The list no core id may take (`coreIdentity.ts`), without `lsc`, which is
 * answered on its own (cluster discovery).
 */
const RESERVED_SERVICE_NAMES = DNS_SERVICE_NAMES.filter((name) => name !== 'lsc');

/**
 * TCP connections that stay idle this long are dropped (RFC 7766 section 6.2.3
 * recommends a short idle timeout so idle clients cannot exhaust connections).
 */
const TCP_IDLE_TIMEOUT_MS = 10000;

/**
 * Absolute per-connection deadline: a TCP connection is closed after this long
 * regardless of activity, so a slow-drip client cannot hold one open by
 * resetting the idle timer.
 */
const TCP_ABSOLUTE_DEADLINE_MS = 20000;

/** Default cap on simultaneous TCP connections (config `dns.tcpMaxConnections`). */
const DEFAULT_TCP_MAX_CONNECTIONS = 64;

/**
 * A UDP answer to a query without an OPT larger than this is sent truncated
 * (TC=1, no records) (RFC 1035 section 4.2.1).
 */
const UDP_MAX_RESPONSE = 512;

/**
 * The UDP payload size this server advertises in its OPT, and the ceiling of a
 * UDP answer to a query with an OPT: the requestor's size, at least 512, at
 * most this (RFC 6891 section 6.2.3 to 6.2.5; 1232 avoids IP fragmentation).
 */
const EDNS_UDP_PAYLOAD = 1232;

/** A DNS message carries a 16-bit length prefix over TCP, so 65535 is the ceiling. */
const TCP_MAX_MESSAGE = 65535;

/** Window over which per-request failures are aggregated into one warning. */
const WARN_WINDOW_MS = 10000;

/** DNS response codes used here (RFC 1035 section 4.1.1). */
const RCODE_NOERROR = 0;
const RCODE_NXDOMAIN = 3;
const RCODE_REFUSED = 5;
const RCODE_SERVFAIL = 2;

type DnsAnswer = EncodableAnswer & { name: string };
type ResponseHeader = { id: number; qr: number; opcode: number; aa: number; tc: number; rd: number; ra: number; z: number; rcode: number };
// `limited`: refused by the response rate limit (dropped, or sent truncated).
// `rateChecked`: the per-network limit was already applied to this answer.
type BuiltResponse = { header: ResponseHeader; answers: DnsAnswer[]; authorities: DnsAnswer[]; limited?: 'slip' | 'drop'; rateChecked?: boolean };
type SendFn = (buf: Buffer) => void;
type Transport = 'udp' | 'tcp';
type ListenerKind = 'udp' | 'tcp' | 'udp6' | 'tcp6';
type SocketAddress = { address: string; port: number };
type SoaRecord = { primary: string; admin: string; serial: number; refresh: number; retry: number; expiration: number; minimum: number };

type DnsRecordEntry = {
  a?: string | string[];
  aaaa?: string | string[];
  cname?: string;
  txt?: string | string[];
  mx?: MxRecord[];
  caa?: CaaRecord[];
};
/** The bare domain's row (`@`) as stored. */
type ApexRow = {
  a?: string | string[];
  aaaa?: string | string[];
  txt?: string | string[];
  mx?: MxRecord[];
  caa?: CaaRecord[];
  ns?: string[];
  soa?: SoaOverride;
  updatedAt?: number;
};
type ApexType = 'a' | 'aaaa' | 'mx' | 'txt' | 'caa' | 'ns' | 'soa';
/** Where a type of the bare domain comes from; null when nothing gives it. */
export type ApexSource = 'store' | 'files' | 'generated' | null;
type EffectiveApex = {
  a: string[];
  aaaa: string[];
  mx: MxRecord[];
  txt: string[];
  caa: CaaRecord[];
  ns: string[];
  soa: SoaRecord;
  sources: Record<ApexType, ApexSource>;
};
const APEX_TYPES: readonly ApexType[] = ['a', 'aaaa', 'mx', 'txt', 'caa', 'ns', 'soa'];
/** Generated SOA timers (the values of the earlier single-core boot seed). */
const GENERATED_SOA = Object.freeze({ refresh: 3600, retry: 600, expiration: 604800, minimum: 60 });

/** What a core's DNS serves for its zone, answered by `GET /system/admin/dns/zone`. */
export type ZoneView = {
  domain: string;
  /** When the store rows were last read (ms), null before the first read. */
  loadedAt: number | null;
  /** SHA-256 of the store rows this core loaded at its last read: equal on cores that read the same rows. */
  digest: string;
  apex: Record<ApexType, { value: unknown; source: ApexSource }>;
  staticEntries: Array<{ subdomain: string; records: DnsRecordEntry; inStore: 'same' | 'different' | 'absent' }>;
  generated: Array<{ name: string; kind: 'core' | 'service' | 'site' | 'issuer' }>;
  /** Cores whose core-info row carries no `release`: they drop the bare domain's row and the MX / CAA records. */
  coresNotReady: string[];
};
type CoreInfo = { id?: string; ip?: string; ipv6?: string; cname?: string; sites?: string[]; dns?: boolean; release?: string; [k: string]: unknown };
type PlatformLike = {
  getAllDnsRecords?: () => Promise<Array<{ subdomain: string; records: DnsRecordEntry | ApexRow }>>;
  setDnsRecord?: (subdomain: string, records: DnsRecordEntry) => Promise<unknown>;
  deleteDnsRecord?: (subdomain: string) => Promise<unknown>;
  getAllCoreInfos: () => Promise<CoreInfo[]>;
  getCoreInfo: (coreId: string) => Promise<CoreInfo | null>;
  getUserCore: (username: string) => Promise<string | null>;
  getUserCoreForRouting?: (username: string) => Promise<string | null>;
  peekUserCoreForRouting?: (username: string) => string | null | undefined;
};
type RrlOptions = { perSecond: number; slip: number; missesPerSecond?: number };

/** JSON with the object keys sorted, so equal records give equal text whatever their key order. */
function canonical (value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value != null && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    return '{' + Object.keys(obj).sort().filter((k) => obj[k] !== undefined).map((k) => JSON.stringify(k) + ':' + canonical(obj[k])).join(',') + '}';
  }
  return JSON.stringify(value) ?? 'null';
}

/** SHA-256 (hex) of the rows, by name. */
function digestOf (rows: Map<string, unknown>): string {
  const sorted = [...rows.keys()].sort().map((name) => [name, rows.get(name)]);
  return createHash('sha256').update(canonical(sorted)).digest('hex');
}

/**
 * Warnings about this core's files already logged by this process: a server
 * is also built per zone read on a core without a DNS server, and the files
 * do not change while the process runs.
 */
const warnedFileEntries = new Set<string>();

/** A mailbox in its SOA form: `hostmaster@example.org` becomes `hostmaster.example.org`. */
function toSoaMailbox (admin: string): string {
  return admin.replace('@', '.').replace(/\.$/, '');
}

/** Largest UDP answer for a query: 512 without an OPT, else the requestor's size within [512, 1232]. */
function udpResponseLimit (edns: EdnsQuery | null): number {
  if (edns == null) return UDP_MAX_RESPONSE;
  return Math.min(Math.max(edns.udpPayloadSize, UDP_MAX_RESPONSE), EDNS_UDP_PAYLOAD);
}

/** DO bit of the OPT TTL (RFC 3225 section 3, RFC 6891 section 6.1.4). */
const OPT_TTL_DO = 0x8000;

/**
 * The response OPT (RFC 6891 section 6.1.2 / 6.1.3): root owner, TYPE 41,
 * CLASS = our UDP payload size, TTL = extended RCODE (the bits of `rcode`
 * above the 4 header bits), version 0, the query's DO bit copied (RFC 3225
 * section 3 makes the copy a MUST; no DNSSEC record is ever served, the zone is
 * unsigned), the other Z bits 0, no options.
 */
function encodeOpt (rcode: number, edns: EdnsQuery): Buffer {
  const opt = Buffer.alloc(11);
  opt[0] = 0; // root owner name
  opt.writeUInt16BE(TYPE_OPT, 1);
  opt.writeUInt16BE(EDNS_UDP_PAYLOAD, 3);
  const ttl = (((rcode >> 4) & 0xff) << 24 >>> 0) + (edns.do ? OPT_TTL_DO : 0);
  opt.writeUInt32BE(ttl, 5);
  opt.writeUInt16BE(0, 9); // RDLEN
  return opt;
}

class DnsServer {
  #config: BoilerConfig;
  #platform: PlatformLike;
  #logger: Logger;
  #udpSockets: Map<ListenerKind, DgramSocket> = new Map();
  #tcpServers: Map<ListenerKind, NetServer> = new Map();
  #tcpClients: Set<NetSocket> = new Set();
  #domain: string;
  #ttl: number;
  // The bare domain: this core's `dns.records.root` (read once), the store's
  // `@` row (each refresh), and what is served from them, type by type.
  #fileApex: ApexRow & { soa?: SoaRecord };
  #storeApex: ApexRow | null = null;
  #apex!: EffectiveApex;
  // Valid store rows of the last refresh (normalised, `@` included), their digest and when.
  #storeRows: Map<string, DnsRecordEntry | ApexRow> = new Map();
  #digest: string = digestOf(new Map());
  #loadedAt: number | null = null;
  #staticEntries: Map<string, DnsRecordEntry> = new Map();   // working map: config entries + runtime entries
  #configKeys: Set<string>;          // Set of subdomain keys that came from YAML config (immutable)
  #platformRefreshTimer: NodeJS.Timeout | null = null;
  /** Retries the first platform refresh when the start got no answer (cleared on success). */
  #startRetryTimer: NodeJS.Timeout | null = null;
  /** False while the runtime records were never read (start without an answer): a miss is then SERVFAIL. */
  #runtimeRecordsLoaded: boolean = true;
  #platformRefreshIntervalMs: number;
  #tcpIdleTimeoutMs: number;
  #tcpMaxConnections: number;
  #localSites: Set<string>;          // hosted-site names from this core's config
  #advertisedSites: Set<string> = new Set(); // hosted-site names advertised by any core-info row (refreshed)
  #coreId: string;
  #coreIds: Set<string> = new Set(); // ids of every core-info row (refreshed), plus this core's
  // Core-info rows of the last successful refresh and when (see #freshCoreInfos).
  #coreInfos: CoreInfo[] | null = null;
  #coreInfosAt = 0;
  // Rate-limited aggregated per-request warning.
  #warnPending = 0;
  #warnSample: string | null = null;
  #warnTimer: NodeJS.Timeout | null = null;
  // Stored rows refused at the last refresh (JSON name -> JSON reason), so each
  // is warned about once rather than at every refresh.
  #refusedRows: Map<string, string> = new Map();
  // Stored rows shadowed at the last refresh by a config entry or a hosted site
  // (kind + name -> JSON of the stored records): warned about once, and again
  // only when the stored value changes or the row comes back after a refresh
  // without it.
  #shadowedRows: Map<string, string> = new Map();
  // UDP lookup answers, and UDP answers above 512 octets, per client network
  // and second (dns.responseRateLimit), and its own aggregated warning.
  #rateLimiter: ResponseRateLimiter;
  #rrlPending = 0;
  #rrlSample: string | null = null;
  #rrlTimer: NodeJS.Timeout | null = null;
  // UDP lookups of unknown names that found nothing, for the whole server
  // (dns.responseRateLimit.missesPerSecond), and its own aggregated warning.
  #missBudget: LookupMissBudget;
  #missPending = 0;
  #missTimer: NodeJS.Timeout | null = null;

  /**
   * @param opts.config - @pryv/boiler config
   * @param opts.platform - Platform instance (needs getAllDnsRecords/setDnsRecord/deleteDnsRecord for persistence; DNS-record methods are optional: without them no DNS record is persisted to nor read from PlatformDB)
   * @param opts.logger - logger with .info/.warn/.error
   * @param [opts.platformRefreshIntervalMs] - override refresh interval (tests)
   * @param [opts.tcpIdleTimeoutMs] - override the TCP idle timeout (tests)
   * @param [opts.tcpMaxConnections] - override the TCP connection cap (tests)
   * @param [opts.responseRateLimit] - override `dns.responseRateLimit` (tests; `missesPerSecond` absent = off)
   */
  constructor ({ config, platform, logger, platformRefreshIntervalMs, tcpIdleTimeoutMs, tcpMaxConnections, responseRateLimit }: { config: BoilerConfig; platform: PlatformLike; logger: Logger; platformRefreshIntervalMs?: number; tcpIdleTimeoutMs?: number; tcpMaxConnections?: number; responseRateLimit?: RrlOptions }) {
    this.#config = config;
    this.#platform = platform;
    this.#logger = logger;
    this.#domain = config.get('dns:domain') as string;
    this.#ttl = (config.get('dns:defaultTTL') as number) || 300;
    this.#fileApex = this.#readFileApex((config.get('dns:records:root') as Record<string, unknown>) || {});
    // Copy static entries from config into a working map, so runtime updates replace map values and never mutate config
    const configEntries = (config.get('dns:staticEntries') as Record<string, DnsRecordEntry>) || {};
    for (const [k, v] of Object.entries(configEntries)) this.#staticEntries.set(k, v);
    this.#configKeys = new Set(Object.keys(configEntries));
    this.#platformRefreshIntervalMs = platformRefreshIntervalMs ?? DEFAULT_PLATFORM_REFRESH_INTERVAL_MS;
    this.#tcpIdleTimeoutMs = tcpIdleTimeoutMs ?? TCP_IDLE_TIMEOUT_MS;
    this.#tcpMaxConnections = tcpMaxConnections ?? (config.get('dns:tcpMaxConnections') as number) ?? DEFAULT_TCP_MAX_CONNECTIONS;
    this.#localSites = new Set(hostedSiteNames(config));
    this.#coreId = (config.get('core:id') as string) || 'single';
    this.#coreIds = new Set([this.#coreId.toLowerCase()]); // queried names are lowercased
    const rrl: RrlOptions = responseRateLimit ?? readRrlConfig((key: string) => config.get(key));
    this.#rateLimiter = new ResponseRateLimiter(rrl);
    this.#missBudget = new LookupMissBudget({ perSecond: rrl.missesPerSecond ?? 0, slip: rrl.slip });
    this.#apex = this.#computeApex();
  }

  /**
   * This core's `dns.records.root`, as served when the store's `@` row does
   * not give a type. An MX without a priority is served with 10 and a CAA
   * without flags with 0, as earlier versions did. MX exchanges are
   * normalised as store rows are (lowercase, one trailing dot stripped: the
   * zone-file form), then an MX that is still not valid is left out with a
   * warning. A CAA record is served whenever the wire encoder can carry it
   * (any tag, any flags octet: what earlier versions served); one the
   * platform store would refuse is served with a warning, since moving it to
   * the store needs a valid record.
   */
  #readFileApex (root: Record<string, unknown>): ApexRow & { soa?: SoaRecord } {
    // An empty list in the files (the shipped default) gives nothing: the type
    // falls through to the generated value, or is not served.
    const out: ApexRow & { soa?: SoaRecord } = {};
    for (const key of ['a', 'aaaa', 'txt'] as const) {
      const v = root[key];
      if (typeof v === 'string') out[key] = [v];
      else if (Array.isArray(v) && v.length > 0) out[key] = v.filter((x): x is string => typeof x === 'string');
    }
    if (Array.isArray(root.ns) && root.ns.length > 0) out.ns = root.ns.filter((x): x is string => typeof x === 'string' && x !== '');
    if (Array.isArray(root.mx) && root.mx.length > 0) {
      const given = root.mx.map((m) => (m != null && typeof m === 'object' && (m as { priority?: unknown }).priority == null ? { ...m, priority: 10 } : m));
      const mx = (normalizeStoredRecord(APEX, { mx: given }).records as { mx: unknown[] }).mx;
      out.mx = mxProblems(mx).length === 0
        ? mx as MxRecord[]
        : mx.filter((m, i) => {
          const ok = mxProblems([m]).length === 0;
          if (!ok) this.#warnOnce(`DNS: dns.records.root.mx entry ${JSON.stringify(given[i])} is not valid and is not served`);
          return ok;
        }) as MxRecord[];
    }
    if (Array.isArray(root.caa) && root.caa.length > 0) {
      out.caa = root.caa.map((c) => (c != null && typeof c === 'object' && (c as { flags?: unknown }).flags == null ? { ...c, flags: 0 } : c))
        .filter((c) => {
          const problem = fileCaaProblem(c);
          if (problem != null) {
            this.#warnOnce(`DNS: dns.records.root.caa entry ${JSON.stringify(c)} is not served: ${problem}`);
            return false;
          }
          const strict = caaProblems([c]);
          if (strict.length > 0) {
            this.#warnOnce(`DNS: dns.records.root.caa entry ${JSON.stringify(c)} is served, but the platform store refuses it (${strict[0]}): ` +
              'the bare domain\'s CAA cannot be moved to the store with it');
          }
          return true;
        }) as CaaRecord[];
    }
    if (root.soa != null && typeof root.soa === 'object') out.soa = root.soa as SoaRecord;
    return out;
  }

  #warnOnce (message: string): void {
    if (warnedFileEntries.has(message)) return;
    warnedFileEntries.add(message);
    this.#logger.warn(message);
  }

  /**
   * The bare domain, type by type: the store's `@` row when it carries the
   * type (an empty list is a value: none), else this core's files, else
   * (NS, SOA) generated. An SOA in the `@` row overrides the generated one
   * field by field; `primary` and `serial` stay generated.
   */
  #computeApex (): EffectiveApex {
    const store = this.#storeApex;
    const files = this.#fileApex;
    const sources = {} as Record<ApexType, ApexSource>;
    const pick = <T>(type: ApexType, fromStore: T | undefined, fromFiles: T | undefined, none: T): T => {
      if (fromStore !== undefined) { sources[type] = 'store'; return fromStore; }
      if (fromFiles !== undefined) { sources[type] = 'files'; return fromFiles; }
      sources[type] = null;
      return none;
    };
    const list = (v: string | string[] | undefined): string[] | undefined => (v == null ? undefined : Array.isArray(v) ? v : [v]);
    const a = pick('a', list(store?.a), files.a as string[] | undefined, []);
    const aaaa = pick('aaaa', list(store?.aaaa), files.aaaa as string[] | undefined, []);
    const txt = pick('txt', list(store?.txt), files.txt as string[] | undefined, []);
    const mx = pick('mx', store?.mx, files.mx, []);
    const caa = pick('caa', store?.caa, files.caa, []);
    let ns: string[];
    if (store?.ns != null) { ns = store.ns; sources.ns = 'store'; } else if (files.ns != null && files.ns.length > 0) { ns = files.ns; sources.ns = 'files'; } else { ns = this.#generatedNs(); sources.ns = 'generated'; }
    let soa: SoaRecord;
    const generated = this.#generatedSoa(ns);
    if (store?.soa != null) {
      const o = store.soa;
      soa = {
        ...generated,
        admin: o.admin != null ? toSoaMailbox(o.admin) : generated.admin,
        refresh: o.refresh ?? generated.refresh,
        retry: o.retry ?? generated.retry,
        expiration: o.expiration ?? generated.expiration,
        minimum: o.minimum ?? generated.minimum
      };
      sources.soa = 'store';
    } else if (files.soa != null) {
      soa = files.soa;
      sources.soa = 'files';
    } else {
      soa = generated;
      sources.soa = 'generated';
    }
    return { a, aaaa, mx, txt, caa, ns, soa, sources };
  }

  /**
   * NS: `<coreId>.<domain>` for every core whose core-info row says it runs
   * a DNS server (this core's row whatever its `dns` flag) and has an
   * address, in core-id order; this core alone when no row qualifies.
   * A core marked unavailable (pre-registered and not joined yet, or taken
   * out) is left out, as from the cluster names: resolvers keep the NS set,
   * and a core that does not answer in it is a lame nameserver for every
   * name of the platform.
   */
  #generatedNs (): string[] {
    const domain = (this.#domain || '').toLowerCase();
    const self = this.#coreId.toLowerCase();
    const ids = new Set<string>();
    for (const core of this.#coreInfos ?? []) {
      if (typeof core.id !== 'string' || core.available === false) continue;
      const id = core.id.toLowerCase();
      if ((core.dns === true || id === self) && (core.ip || core.ipv6)) ids.add(id);
    }
    if (ids.size === 0) ids.add(self);
    return [...ids].sort().map((id) => `${id}.${domain}`);
  }

  /**
   * SOA: primary the first NS, admin `letsEncrypt.email` else
   * `hostmaster@<domain>`, serial the time of the last write of the `@` row
   * (seconds) else 1, timers of GENERATED_SOA.
   */
  #generatedSoa (ns: string[]): SoaRecord {
    const email = this.#config.get('letsEncrypt:email');
    const admin = typeof email === 'string' && email.includes('@') ? email : `hostmaster@${(this.#domain || '').toLowerCase()}`;
    const updatedAt = this.#storeApex?.updatedAt;
    return {
      primary: ns[0] ?? `${this.#coreId.toLowerCase()}.${(this.#domain || '').toLowerCase()}`,
      admin: toSoaMailbox(admin),
      serial: typeof updatedAt === 'number' && updatedAt > 0 ? Math.floor(updatedAt / 1000) : 1,
      ...GENERATED_SOA
    };
  }

  /**
   * What this core's DNS serves for its zone: the bare domain type by type
   * with its source, this core's static entries compared with the store, the
   * names the platform reserves (core ids, `lsc` and the service names, hosted
   * sites, which it answers itself, and the OAuth issuer label, answered only
   * through a static entry or a stored record), and the cores that would drop
   * the new record kinds.
   */
  zoneView (): ZoneView {
    const apex = {} as ZoneView['apex'];
    for (const type of APEX_TYPES) apex[type] = { value: this.#apex[type], source: this.#apex.sources[type] };
    const staticEntries: ZoneView['staticEntries'] = [];
    for (const name of [...this.#configKeys].sort()) {
      const records = this.#staticEntries.get(name)!;
      const stored = this.#storeRows.get(name);
      const inStore = stored == null
        ? 'absent'
        : canonical(normalizeStoredRecord(name, records).records) === canonical(stored) ? 'same' : 'different';
      staticEntries.push({ subdomain: name, records, inStore });
    }
    const generated: ZoneView['generated'] = [];
    const cores = this.#coreInfos ?? [];
    for (const id of [...this.#coreIds].sort()) generated.push({ name: id, kind: 'core' });
    for (const name of ['lsc', ...RESERVED_SERVICE_NAMES]) generated.push({ name, kind: 'service' });
    for (const name of [...new Set([...this.#localSites, ...this.#advertisedSites])].sort()) {
      if (!this.#coreIds.has(name)) generated.push({ name, kind: 'site' });
    }
    const issuer = issuerLabelUnderDomain(this.#config);
    if (issuer != null) generated.push({ name: issuer, kind: 'issuer' });
    const coresNotReady = cores
      .filter((c) => typeof c.id === 'string' && (typeof c.release !== 'string' || c.release === ''))
      .map((c) => c.id as string)
      .sort();
    return { domain: (this.#domain || '').toLowerCase(), loadedAt: this.#loadedAt, digest: this.#digest, apex, staticEntries, generated, coresNotReady };
  }

  /**
   * Start the DNS server: UDP and TCP (RFC 7766 makes TCP mandatory) on the
   * same port and address, plus the same pair on the IPv6 address if set.
   * Rejects if any socket fails to bind (port taken, missing capability) so
   * the process fails fast instead of hanging.
   * @param opts.port - UDP and TCP port
   * @param opts.ip - bind address (e.g. '0.0.0.0')
   * @param opts.ip6 - IPv6 bind address (null = disabled)
   */
  async start ({ port, ip, ip6 }: { port: number; ip: string; ip6?: string | null }) {
    try {
      await this.#bindUdp('udp', 'udp4', port, ip, false, `${ip}:${port}`);
      await this.#bindTcp('tcp', port, ip, false, `${ip}:${port}`);
      this.#logger.info(`DNS server listening on ${ip}:${port} udp+tcp (domain: ${this.#domain})`);
      if (ip6) {
        // ipv6Only on both: a dual-stack '::' listener would collide with the
        // IPv4 one (EADDRINUSE on Linux).
        await this.#bindUdp('udp6', 'udp6', port, ip6, true, `[${ip6}]:${port}`);
        await this.#bindTcp('tcp6', port, ip6, true, `[${ip6}]:${port}`);
        this.#logger.info(`DNS server listening on [${ip6}]:${port} udp+tcp (IPv6)`);
      }
    } catch (err) {
      await this.#closeListeners();
      throw err;
    }

    // Load runtime DNS records from PlatformDB and start periodic
    // refresh. Multi-core: Core B picks up records created on Core A
    // via PlatformDB replication. With the periodic refresh on, a first read
    // the platform database does not answer is retried every second until it
    // is answered; meanwhile a name the lookups do not find is SERVFAIL, never
    // NXDOMAIN (it may be a runtime record not loaded yet). Another failure,
    // or no refresh, fails the start.
    try {
      await this.refreshFromPlatform();
    } catch (err) {
      if (!(this.#platformRefreshIntervalMs > 0 && isPlatformNoAnswer(err))) throw err;
      this.#logger.warn('DNS platform refresh at start got no answer (retried every second): ' + (err as Error).message);
      this.#runtimeRecordsLoaded = false;
      this.#startRetryTimer = setInterval(() => {
        this.refreshFromPlatform().catch(() => {});
      }, START_RETRY_INTERVAL_MS);
      this.#startRetryTimer.unref?.();
    }
    if (this.#platformRefreshIntervalMs > 0) {
      this.#platformRefreshTimer = setInterval(() => {
        this.refreshFromPlatform().catch((err: Error) => {
          this.#logger.warn('DNS platform refresh failed: ' + err.message);
        });
      }, this.#platformRefreshIntervalMs);
      // Don't block process exit on this timer
      if (this.#platformRefreshTimer && typeof this.#platformRefreshTimer.unref === 'function') {
        this.#platformRefreshTimer.unref();
      }
    }
  }

  /**
   * Reload the core-info rows and the runtime DNS records from PlatformDB.
   * Config entries are authoritative: they are NOT overwritten. Runtime entries
   * that no longer exist in PlatformDB are removed from the in-memory map. A
   * stored row is normalised first (lowercase, one trailing dot stripped from
   * the name, the CNAME target, MX exchanges and NS names); a row still invalid
   * after that is skipped (never served) with a warning naming it, logged once
   * while it stays refused. A failed core-info read keeps the previous rows; a
   * failed record read rejects.
   *
   * When the platform instance doesn't expose `getAllDnsRecords` (a minimal
   * platform mock in tests), only the core-info rows are reloaded.
   *
   * The `@` row is the bare domain: it replaces this core's
   * `dns.records.root` type by type (see #computeApex).
   */
  async refreshFromPlatform () {
    if (!this.#platform) return;
    await this.#refreshAdvertisedSites();
    if (typeof this.#platform.getAllDnsRecords !== 'function') {
      this.#apex = this.#computeApex();
      return;
    }
    const persisted = await this.#platform.getAllDnsRecords!();
    const seenSubdomains = new Set<string>();
    const refusedNow = new Map<string, string>();
    const shadowedNow = new Map<string, string>();
    const storeRows = new Map<string, DnsRecordEntry | ApexRow>();
    let storeApex: ApexRow | null = null;
    const warnShadowed = (kind: string, subdomain: string, records: DnsRecordEntry, message: string) => {
      const key = kind + ':' + subdomain;
      const value = JSON.stringify(records);
      shadowedNow.set(key, value);
      if (this.#shadowedRows.get(key) !== value) this.#logger.warn(message);
    };
    for (const row of persisted) {
      const normalized = normalizeStoredRecord(row.subdomain, row.records);
      const errs = validateDnsRecord(normalized.subdomain, normalized.records);
      if (errs.length > 0) {
        // Each refused row is reported on its own (not through the per-request
        // aggregator), once while it stays refused for the same reason.
        const name = JSON.stringify(row.subdomain);
        const reason = JSON.stringify(errs.join('; '));
        refusedNow.set(name, reason);
        if (this.#refusedRows.get(name) !== reason) {
          this.#logger.warn(`DNS: stored record ${name} is not served: ${reason}`);
        }
        continue;
      }
      storeRows.set(normalized.subdomain as string, normalized.records as DnsRecordEntry);
      if (normalized.subdomain === APEX) {
        storeApex = normalized.records as ApexRow;
        continue;
      }
      const subdomain = normalized.subdomain as string;
      const records = normalized.records as DnsRecordEntry;
      if (this.#isHostedSite(subdomain)) {
        // Kept in memory (it answers again if the site goes away), never served meanwhile
        warnShadowed('site', subdomain, records,
          `DNS runtime record for '${subdomain}' is shadowed by a hosted site with that name; ignoring PlatformDB value`);
      }
      if (this.#configKeys.has(subdomain)) {
        // Config wins: warned once while the stored row stays the same
        warnShadowed('config', subdomain, records,
          `DNS runtime record for '${subdomain}' is shadowed by config static entry; ignoring PlatformDB value`);
        continue;
      }
      this.#staticEntries.set(subdomain, records);
      seenSubdomains.add(subdomain);
    }
    this.#refusedRows = refusedNow;
    this.#shadowedRows = shadowedNow;
    this.#storeRows = storeRows;
    this.#digest = digestOf(storeRows);
    this.#loadedAt = Date.now();
    this.#storeApex = storeApex;
    this.#apex = this.#computeApex();
    // Prune in-memory runtime entries that were deleted from PlatformDB
    for (const key of [...this.#staticEntries.keys()]) {
      if (this.#configKeys.has(key)) continue;
      if (!seenSubdomains.has(key)) {
        this.#staticEntries.delete(key);
      }
    }
    // The runtime records are known: a name nobody holds is NXDOMAIN again.
    this.#runtimeRecordsLoaded = true;
    this.#stopStartRetry();
  }

  #stopStartRetry (): void {
    if (this.#startRetryTimer != null) clearInterval(this.#startRetryTimer);
    this.#startRetryTimer = null;
  }

  /**
   * Get server addresses (for tests using ephemeral ports).
   */
  _getAddresses () {
    const addresses: Partial<Record<ListenerKind, SocketAddress>> = {};
    for (const [kind, socket] of this.#udpSockets) {
      addresses[kind] = socket.address() as SocketAddress;
    }
    for (const [kind, server] of this.#tcpServers) {
      addresses[kind] = server.address() as SocketAddress;
    }
    return addresses;
  }

  /**
   * Stop the DNS server.
   */
  async stop () {
    if (this.#platformRefreshTimer) {
      clearInterval(this.#platformRefreshTimer);
      this.#platformRefreshTimer = null;
    }
    this.#stopStartRetry();
    if (this.#warnTimer) {
      clearTimeout(this.#warnTimer);
      this.#warnTimer = null;
      this.#flushWarn();
    }
    if (this.#rrlTimer) {
      clearTimeout(this.#rrlTimer);
      this.#rrlTimer = null;
      this.#flushRateLimited();
    }
    if (this.#missTimer) {
      clearTimeout(this.#missTimer);
      this.#missTimer = null;
      this.#flushMissRefused();
    }
    if (this.#udpSockets.size > 0 || this.#tcpServers.size > 0) {
      await this.#closeListeners();
      this.#logger.info('DNS server stopped');
    }
  }

  /**
   * Bind one UDP (dgram) listener and wire it to the request handler. dgram's
   * own bind resolves on 'listening' and never rejects, so race 'listening'
   * against 'error' to surface a bind failure.
   */
  async #bindUdp (kind: ListenerKind, type: 'udp4' | 'udp6', port: number, address: string, ipv6Only: boolean, where: string) {
    const socket = ipv6Only ? createSocket({ type, ipv6Only: true }) : createSocket({ type });
    socket.on('message', (msg: Buffer, rinfo: RemoteInfo) => { this.#onUdpMessage(socket, msg, rinfo); });
    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => {
        socket.removeListener('listening', onListening);
        reject(new Error(`DNS server failed to bind ${kind} ${where}: ${err.message}`));
      };
      const onListening = () => {
        socket.removeListener('error', onError);
        resolve();
      };
      socket.once('error', onError);
      socket.once('listening', onListening);
      this.#udpSockets.set(kind, socket);
      socket.bind({ port, address });
    });
    socket.on('error', (err: Error) => this.#logger.error(`DNS ${kind} socket error: ${err.message}`));
  }

  /**
   * Bind one TCP (net) listener with a bounded reader and connection cap.
   */
  async #bindTcp (kind: ListenerKind, port: number, host: string, ipv6Only: boolean, where: string) {
    const server = createServer();
    server.maxConnections = this.#tcpMaxConnections;
    server.on('connection', (client: NetSocket) => this.#onTcpConnection(client));
    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => {
        server.removeListener('listening', onListening);
        reject(new Error(`DNS server failed to bind ${kind} ${where}: ${err.message}`));
      };
      const onListening = () => {
        server.removeListener('error', onError);
        resolve();
      };
      server.once('error', onError);
      server.once('listening', onListening);
      this.#tcpServers.set(kind, server);
      if (ipv6Only) server.listen({ port, host, ipv6Only: true });
      else server.listen(port, host);
    });
    server.on('error', (err: Error) => this.#logger.error(`DNS ${kind} server error: ${err.message}`));
  }

  /**
   * Close every bound socket and server; destroy any open TCP connection so a
   * lingering client cannot hold the close open.
   */
  async #closeListeners () {
    const closing: Array<Promise<void>> = [];
    for (const client of this.#tcpClients) {
      try { client.destroy(); } catch { /* already gone */ }
    }
    this.#tcpClients.clear();
    for (const socket of this.#udpSockets.values()) {
      closing.push(new Promise<void>((resolve) => {
        try {
          socket.close(() => resolve());
        } catch {
          resolve();
        }
      }));
    }
    for (const server of this.#tcpServers.values()) {
      closing.push(new Promise<void>((resolve) => {
        try {
          server.close(() => resolve());
        } catch {
          resolve();
        }
      }));
    }
    this.#udpSockets.clear();
    this.#tcpServers.clear();
    await Promise.all(closing);
  }

  /**
   * Handle one inbound UDP datagram: drop a source port of 0, classify on the
   * raw buffer, dispatch. Every path is guarded so one datagram cannot throw
   * out of the socket callback.
   */
  #onUdpMessage (socket: DgramSocket, msg: Buffer, rinfo: RemoteInfo) {
    try {
      if (isIgnorableUdpSource(rinfo.port)) {
        this.#warnAgg('ignored', 'source port 0');
        return;
      }
      const result = validateRequest(msg);
      const send: SendFn = (buf) => {
        socket.send(buf, rinfo.port, rinfo.address, (err) => { if (err) this.#warnAgg('udp-send', err.message); });
      };
      this.#dispatchResult(result, send, 'udp', rinfo.address)
        .catch((err: Error) => this.#warnAgg('udp-handler', err.message));
    } catch (err) {
      this.#warnAgg('udp', (err as Error).message);
    }
  }

  /**
   * Read exactly one length-prefixed message from a TCP connection, answer it,
   * and end the connection. The reader is bounded: it destroys the socket when
   * the declared length is below the header size, above the 16-bit ceiling, or
   * when extra bytes follow a complete message. An idle timeout and an absolute
   * deadline both close a stalled connection.
   */
  #onTcpConnection (client: NetSocket) {
    this.#tcpClients.add(client);
    client.setTimeout(this.#tcpIdleTimeoutMs, () => client.destroy());
    const deadline = setTimeout(() => client.destroy(), TCP_ABSOLUTE_DEADLINE_MS);
    if (typeof deadline.unref === 'function') deadline.unref();

    let buffered = Buffer.alloc(0);
    let answered = false;

    const cleanup = () => {
      clearTimeout(deadline);
      this.#tcpClients.delete(client);
    };
    client.on('error', () => { /* per-connection error: nothing to do but let it close */ });
    client.on('close', cleanup);

    client.on('data', (chunk: Buffer) => {
      if (answered) { client.destroy(); return; }
      buffered = Buffer.concat([buffered, chunk]);
      if (buffered.length > 2 + TCP_MAX_MESSAGE) { client.destroy(); return; }
      if (buffered.length < 2) return;
      const msgLen = buffered.readUInt16BE(0);
      if (msgLen < 12 || msgLen > TCP_MAX_MESSAGE) { client.destroy(); return; }
      if (buffered.length < 2 + msgLen) return; // wait for the rest
      if (buffered.length > 2 + msgLen) { client.destroy(); return; } // extra bytes follow one message
      answered = true;
      const msg = buffered.subarray(2, 2 + msgLen);
      const result = validateRequest(msg);
      let replied = false;
      const send: SendFn = (buf) => { replied = true; this.#tcpSend(client, buf); };
      this.#dispatchResult(result, send, 'tcp')
        .then(() => { if (!replied) { try { client.destroy(); } catch { /* gone */ } } })
        .catch((err: Error) => { this.#warnAgg('tcp-handler', err.message); try { client.destroy(); } catch { /* gone */ } });
    });
  }

  #tcpSend (client: NetSocket, buf: Buffer) {
    const len = Buffer.alloc(2);
    len.writeUInt16BE(buf.length);
    client.end(Buffer.concat([len, buf]));
  }

  /**
   * Map a wire classification to a reply (or no reply) and send it.
   */
  async #dispatchResult (result: WireResult, send: SendFn, transport: Transport, udpClientAddress: string | null = null): Promise<void> {
    switch (result.kind) {
      case 'ignore':
        this.#warnAgg('ignored', result.reason);
        return;
      case 'error': {
        const { rawQuestion } = result;
        if (rawQuestion != null) {
          const header = this.#responseHeader(result.header, { aa: 0, rcode: result.rcode });
          this.#safeSend(() => send(this.#encodeResponse(header, rawQuestion, [], [], result.edns)));
        } else {
          this.#safeSend(() => send(this.#encodeHeaderOnly(result.header, result.rcode, result.edns)));
        }
        return;
      }
      case 'refused': {
        const header = this.#responseHeader(result.header, { aa: 0, rcode: RCODE_REFUSED });
        this.#safeSend(() => send(this.#encodeResponse(header, result.rawQuestion, [], [], result.edns)));
        return;
      }
      case 'ok':
        await this.#answerOk(result, send, transport, udpClientAddress);
    }
  }

  /**
   * Build and send the answer for a conformant query. Encoding is inside the
   * try with a SERVFAIL fallback; an over-size UDP answer is truncated (TC=1,
   * no records) and an over-cap TCP answer falls back to SERVFAIL. A UDP
   * answer sent whole above 512 octets (only possible with EDNS) goes through
   * the per-network response rate limit whatever branch built it, so the
   * larger answers cannot be drawn unmetered. Every reply to a query with an
   * OPT carries one (RFC 6891 section 7), truncated ones included.
   */
  async #answerOk (result: Extract<WireResult, { kind: 'ok' }>, send: SendFn, transport: Transport, udpClientAddress: string | null) {
    const base = this.#responseHeader(result.header, { aa: 1, rcode: RCODE_NOERROR });
    const { edns } = result;
    // Truncated, no records: a real resolver retries over TCP.
    const slip = () => this.#encodeResponse({ ...base, aa: 0, tc: 1 }, result.rawQuestion, [], [], edns);
    try {
      const built = await this.#buildAnswer(result.name, result.type, base, udpClientAddress);
      if (built.limited === 'drop') return;
      if (built.limited === 'slip') {
        send(slip());
        return;
      }
      let buf = this.#encodeResponse(built.header, result.rawQuestion, built.answers, built.authorities, edns);
      if (transport === 'udp' && buf.length > udpResponseLimit(edns)) {
        buf = this.#encodeResponse({ ...built.header, tc: 1 }, result.rawQuestion, [], [], edns);
      } else if (transport === 'udp' && buf.length > UDP_MAX_RESPONSE && udpClientAddress != null &&
          built.rateChecked !== true && this.#rateLimited(built, udpClientAddress)) {
        if (built.limited === 'drop') return;
        buf = slip();
      } else if (transport === 'tcp' && buf.length > TCP_MAX_MESSAGE) {
        buf = this.#encodeResponse({ ...built.header, aa: 0, tc: 0, rcode: RCODE_SERVFAIL }, result.rawQuestion, [], [], edns);
      }
      send(buf);
    } catch (err) {
      this.#warnAgg('answer', `${JSON.stringify(result.name)}: ${(err as Error).message}`);
      this.#safeSend(() => {
        const header = this.#responseHeader(result.header, { aa: 0, rcode: RCODE_SERVFAIL });
        send(this.#encodeResponse(header, result.rawQuestion, [], [], edns));
      });
    }
  }

  #responseHeader (wire: WireHeader, over: { aa: number; rcode: number }): ResponseHeader {
    return { id: wire.id, qr: 1, opcode: wire.opcode, aa: over.aa, tc: 0, rd: wire.rd, ra: 0, z: 0, rcode: over.rcode };
  }

  #safeSend (fn: () => void) {
    try { fn(); } catch (err) { this.#warnAgg('send', (err as Error).message); }
  }

  /**
   * Encode a response as header + the raw question bytes (spliced verbatim) +
   * dns2-encoded answers and authorities, + an OPT when the query carried one.
   * The question is echoed byte-for-byte so no re-encoding can alter it;
   * answers are encoded without compression. `header.rcode` may be an extended
   * RCODE: its low 4 bits go in the header, the rest in the OPT.
   */
  #encodeResponse (header: ResponseHeader, rawQuestion: Buffer, answers: DnsAnswer[], authorities: DnsAnswer[], edns: EdnsQuery | null): Buffer {
    const h = new Packet.Header({
      id: header.id,
      qr: 1,
      opcode: header.opcode,
      aa: header.aa,
      tc: header.tc,
      rd: header.rd,
      ra: 0,
      z: 0,
      rcode: header.rcode & 0xf,
      qdcount: 1,
      ancount: answers.length,
      nscount: authorities.length,
      arcount: edns != null ? 1 : 0
    });
    const headerBuf: Buffer = h.toBuffer();
    let bodyBuf = Buffer.alloc(0);
    if (answers.length + authorities.length > 0) {
      const writer = new Packet.Writer();
      for (const a of answers) Packet.Resource.encode(a, writer);
      for (const a of authorities) Packet.Resource.encode(a, writer);
      bodyBuf = writer.toBuffer();
    }
    const parts = [headerBuf, rawQuestion, bodyBuf];
    if (edns != null) parts.push(encodeOpt(header.rcode, edns));
    return Buffer.concat(parts);
  }

  /** Encode a header-only reply (qdcount 0): NOTIMP / FORMERR, + an OPT when the query carried a valid one. */
  #encodeHeaderOnly (wire: WireHeader, rcode: number, edns: EdnsQuery | null): Buffer {
    const h = new Packet.Header({
      id: wire.id,
      qr: 1,
      opcode: wire.opcode,
      aa: 0,
      tc: 0,
      rd: wire.rd,
      ra: 0,
      z: 0,
      rcode: rcode & 0xf,
      qdcount: 0,
      ancount: 0,
      nscount: 0,
      arcount: edns != null ? 1 : 0
    });
    const headerBuf: Buffer = h.toBuffer();
    return edns != null ? Buffer.concat([headerBuf, encodeOpt(rcode, edns)]) : headerBuf;
  }

  /**
   * Update a runtime DNS entry directly on this server. The admin API and ACME
   * do not call this: they write PlatformDB and then trigger
   * `refreshFromPlatform`. Persists the record to PlatformDB when the platform
   * exposes `setDnsRecord`, so it survives restart and replicates to other
   * cores. Config-sourced static entries are authoritative and cannot be
   * shadowed: an attempt to update one throws an error. An invalid record is
   * rejected (throws).
   *
   * @param subdomain - e.g. '_acme-challenge'
   * @param records - e.g. { txt: ['validation-token'] } or { cname: 'target.example.com' }
   */
  async updateStaticEntry (subdomain: string, records: DnsRecordEntry) {
    if (this.#configKeys.has(subdomain)) {
      const msg = `DNS runtime update rejected: '${subdomain}' is a config-static entry and cannot be overwritten at runtime`;
      this.#logger.warn(msg);
      throw new Error(msg);
    }
    const errs = validateDnsRecord(subdomain, records);
    if (errs.length > 0) {
      const msg = `DNS runtime update rejected for '${subdomain}': ${errs[0]}`;
      this.#logger.warn(msg);
      throw new Error(msg);
    }
    if (subdomain === APEX) {
      // As the store routes write it: the time of the write (the SOA serial), normalised as at a refresh.
      const row = normalizeStoredRecord(APEX, { ...records, updatedAt: Date.now() }).records as ApexRow;
      if (this.#platform && typeof this.#platform.setDnsRecord === 'function') {
        await this.#platform.setDnsRecord(APEX, row as DnsRecordEntry);
      }
      this.#storeApex = row;
      this.#apex = this.#computeApex();
      this.#logger.info('DNS bare domain updated');
      return;
    }
    if (this.#platform && typeof this.#platform.setDnsRecord === 'function') {
      await this.#platform.setDnsRecord(subdomain, records);
    }
    this.#staticEntries.set(subdomain, records);
    this.#logger.info(`DNS runtime entry updated: ${subdomain}`);
  }

  /**
   * Delete a runtime DNS entry (from PlatformDB when the platform exposes
   * `deleteDnsRecord`, and from memory). Throws for a config-sourced static
   * entry.
   */
  async deleteStaticEntry (subdomain: string) {
    if (this.#configKeys.has(subdomain)) {
      const msg = `DNS runtime delete rejected: '${subdomain}' is a config-static entry`;
      this.#logger.warn(msg);
      throw new Error(msg);
    }
    if (this.#platform && typeof this.#platform.deleteDnsRecord === 'function') {
      await this.#platform.deleteDnsRecord(subdomain);
    }
    if (subdomain === APEX) {
      this.#storeApex = null;
      this.#apex = this.#computeApex();
      return;
    }
    this.#staticEntries.delete(subdomain);
    this.#logger.info(`DNS runtime entry deleted: ${subdomain}`);
  }

  /**
   * Build the answer for a conformant in-zone or out-of-zone query. Returns the
   * response header plus answer / authority records (each validated so a stray
   * record is skipped rather than throwing at encode time).
   */
  async #buildAnswer (qnameRaw: string, qtype: number, base: ResponseHeader, udpClientAddress: string | null = null): Promise<BuiltResponse> {
    const response: BuiltResponse = { header: { ...base }, answers: [], authorities: [] };
    const qname = qnameRaw.toLowerCase();
    const domain = (this.#domain || '').toLowerCase();

    if (!domain || !(qname === domain || qname.endsWith('.' + domain))) {
      // Not a zone we serve: REFUSED, not authoritative, no SOA (answering
      // NXDOMAIN would be a claim about someone else's zone).
      response.header.aa = 0;
      response.header.rcode = RCODE_REFUSED;
      return response;
    }

    try {
      const prefix = qname === domain ? '' : qname.slice(0, -(domain.length + 1)); // strip '.domain'

      if (prefix === '') {
        // Root domain query
        this.#answerRoot(response, qname, qtype);
      } else if (prefix === 'lsc') {
        // Cluster discovery: return all core IPs
        await this.#answerClusterDiscovery(response, qname, qtype);
      } else if (RESERVED_SERVICE_NAMES.includes(prefix)) {
        // Distribution-reserved service subdomains (reg/access/mfa): every
        // core serves these routes, so return all cores' IPs. Takes
        // precedence over operator-provided staticEntries with the same
        // name to keep behaviour consistent across deployments.
        await this.#answerClusterDiscovery(response, qname, qtype);
      } else if (this.#isHostedSite(prefix)) {
        // Hosted site (a reserved name serving a folder or a proxy): the
        // cores that advertise it. Ahead of staticEntries, which may not
        // reuse the name (config check), and of the username lookup.
        await this.#answerHostedSite(response, qname, qtype, prefix);
      } else if (this.#staticEntries.has(prefix)) {
        // Static subdomain (www, sw, _acme-challenge, etc.). Operator
        // overrides win over PlatformDB-derived core entries below.
        this.#answerStatic(response, qname, qtype, this.#staticEntries.get(prefix)!);
      } else if (udpClientAddress != null && this.#rateLimited(response, udpClientAddress)) {
        // A name answered by PlatformDB lookups (core info, then username)
        // over UDP: past dns.responseRateLimit for its network, no lookup.
        return response;
      } else {
        // A `<coreId>.<domain>` query, else a username: PlatformDB lookups.
        // Over UDP, a name not already known is metered for the whole server.
        const metered = udpClientAddress != null && !this.#isKnownName(prefix);
        const admittedAt = Date.now();
        if (metered) {
          const decision = this.#missBudget.admit(admittedAt);
          if (decision !== 'answer') {
            this.#refuseMiss(response, decision);
            return response;
          }
        }
        let found = false;
        try {
          found = (await this.#tryAnswerCoreInfo(response, qname, qtype, prefix)) ||
            (await this.#answerUsername(response, qname, qtype, prefix));
        } finally {
          if (metered) this.#missBudget.done(found, admittedAt);
        }
        if (!found && !this.#runtimeRecordsLoaded) {
          // The runtime records were never read: the name may be one of them.
          response.answers = [];
          response.authorities = [];
          response.header.rcode = RCODE_SERVFAIL;
        }
      }
    } catch (err: unknown) {
      this.#warnAgg('answer', `${JSON.stringify(qname)}: ${(err as Error).message}`);
      // An internal failure is not a statement that the name does not exist:
      // SERVFAIL is not cached as a negative answer and makes resolvers try
      // the other nameservers (RFC 2308 section 7.1).
      response.answers = [];
      response.header.rcode = RCODE_SERVFAIL;
    }

    // RFC 8482 section 4.1: a QTYPE ANY query is answered with a single RRset
    // rather than every record for the name.
    if (qtype === Packet.TYPE.ANY) this.#reduceToSingleRRset(response);

    // RFC 2308 section 3: NXDOMAIN and NODATA answers carry the zone SOA in
    // the AUTHORITY section so resolvers can cache the negative answer.
    if (response.header.rcode === RCODE_NXDOMAIN ||
        (response.header.rcode === 0 && response.answers.length === 0)) {
      this.#addNegativeSoa(response, domain);
    }

    // Defence in depth: drop any built record whose shape would throw at encode.
    response.answers = this.#keepEncodable(response.answers, 'answer');
    response.authorities = this.#keepEncodable(response.authorities, 'authority');
    return response;
  }

  #keepEncodable (list: DnsAnswer[], label: string): DnsAnswer[] {
    const out: DnsAnswer[] = [];
    for (const a of list) {
      if (isEncodableAnswer(a)) out.push(a);
      else this.#warnAgg('record', `skipped malformed ${label} record for ${JSON.stringify(a.name)}`);
    }
    return out;
  }

  /** Keep only the first RRset (records sharing the first answer's type). */
  #reduceToSingleRRset (response: BuiltResponse) {
    if (response.answers.length <= 1) return;
    const firstType = response.answers[0].type;
    response.answers = response.answers.filter((a) => a.type === firstType);
  }

  /** The SOA of the bare domain as served (store, files or generated). */
  #getSoa (): SoaRecord | null {
    return this.#apex.soa ?? null;
  }

  /**
   * Put the apex SOA in AUTHORITY with the negative-caching TTL
   * min(SOA ttl, SOA minimum) (RFC 2308 section 5). No-op without a SOA.
   */
  #addNegativeSoa (response: BuiltResponse, apex: string) {
    const soa = this.#getSoa();
    if (soa == null) return;
    const minimum = Number(soa.minimum);
    const negTtl = Number.isFinite(minimum) ? Math.min(this.#ttl, minimum) : this.#ttl;
    response.authorities.push(buildSOA(apex, soa, negTtl));
  }

  /**
   * Answer the bare domain from the effective apex (#computeApex).
   */
  #answerRoot (response: BuiltResponse, qname: string, qtype: number) {
    const root = this.#apex;
    const ttl = this.#ttl;

    if (qtype === Packet.TYPE.A || qtype === Packet.TYPE.ANY) {
      for (const addr of root.a) {
        response.answers.push(buildA(qname, addr, ttl));
      }
    }
    if (qtype === Packet.TYPE.AAAA || qtype === Packet.TYPE.ANY) {
      for (const addr of root.aaaa) {
        response.answers.push(buildAAAA(qname, addr, ttl));
      }
    }
    if (qtype === Packet.TYPE.NS || qtype === Packet.TYPE.ANY) {
      for (const ns of root.ns) {
        response.answers.push(buildNS(qname, ns, ttl));
      }
    }
    this.#pushMx(response, qname, qtype, root.mx);
    if (qtype === Packet.TYPE.TXT || qtype === Packet.TYPE.ANY) {
      for (const txt of root.txt) {
        response.answers.push(buildTXT(qname, txt, ttl));
      }
    }
    this.#pushCaa(response, qname, qtype, root.caa);
    if (qtype === Packet.TYPE.SOA || qtype === Packet.TYPE.ANY) {
      if (root.soa) {
        response.answers.push(buildSOA(qname, root.soa, ttl));
      }
    }
  }

  /** MX records of a name (validated where they entered: a priority of 0 is served as 0). */
  #pushMx (response: BuiltResponse, qname: string, qtype: number, mx: MxRecord[] | undefined) {
    if (mx == null || !(qtype === Packet.TYPE.MX || qtype === Packet.TYPE.ANY)) return;
    for (const m of mx) response.answers.push(buildMX(qname, m.exchange, m.priority, this.#ttl));
  }

  /** CAA records of a name (flags validated where they entered, 0 when absent). */
  #pushCaa (response: BuiltResponse, qname: string, qtype: number, caa: CaaRecord[] | undefined) {
    if (caa == null || !(qtype === Packet.TYPE.CAA || qtype === Packet.TYPE.ANY)) return;
    for (const c of caa) response.answers.push(buildCAA(qname, c.flags ?? 0, c.tag, c.value, this.#ttl));
  }

  /**
   * Answer lsc.{domain} (rqlite cluster discovery) and the reserved service
   * names: the IPs of every core not marked unavailable.
   */
  async #answerClusterDiscovery (response: BuiltResponse, qname: string, qtype: number) {
    const cores = await this.#allCoreInfos();
    const ttl = this.#ttl;

    for (const core of cores) {
      // A core marked unavailable (pre-registered and not yet joined, or
      // taken out) is not serving: its address must not take a share of the
      // traffic, credentials included.
      if (core.available === false) continue;
      if ((qtype === Packet.TYPE.A || qtype === Packet.TYPE.ANY) && core.ip) {
        response.answers.push(buildA(qname, core.ip, ttl));
      }
      if ((qtype === Packet.TYPE.AAAA || qtype === Packet.TYPE.ANY) && core.ipv6) {
        response.answers.push(buildAAAA(qname, core.ipv6, ttl));
      }
    }
  }

  /**
   * Re-read the hosted-site names advertised in the core-info rows. A failure
   * keeps the previous set (the next refresh retries).
   */
  async #refreshAdvertisedSites () {
    try {
      const names = new Set<string>();
      const coreIds = new Set<string>([this.#coreId.toLowerCase()]);
      const cores = await this.#platform.getAllCoreInfos();
      for (const core of cores) {
        if (typeof core.id === 'string') coreIds.add(core.id.toLowerCase());
        if (Array.isArray(core.sites)) {
          for (const name of core.sites) if (typeof name === 'string') names.add(name.toLowerCase());
        }
      }
      this.#advertisedSites = names;
      this.#coreIds = coreIds;
      this.#coreInfos = cores;
      this.#coreInfosAt = Date.now();
    } catch (err: unknown) {
      this.#logger.warn('DNS hosted-site refresh failed: ' + (err as Error).message);
    }
  }

  /**
   * The core-info rows of the last refresh while the periodic refresh runs
   * and that list is recent (under three refresh intervals), else null. Core
   * names, the core of an account, cluster discovery and hosted sites are
   * answered from it, so a query costs no PlatformDB read: a core registered
   * or changed since is seen at the next refresh.
   */
  #freshCoreInfos (): CoreInfo[] | null {
    if (this.#platformRefreshIntervalMs <= 0 || this.#coreInfos == null) return null;
    if (Date.now() - this.#coreInfosAt > 3 * this.#platformRefreshIntervalMs) return null;
    return this.#coreInfos;
  }

  /** Every core-info row: the refreshed list when fresh, else a PlatformDB read. */
  async #allCoreInfos (): Promise<CoreInfo[]> {
    return this.#freshCoreInfos() ?? await this.#platform.getAllCoreInfos();
  }

  #findCoreInfo (cores: CoreInfo[], id: string): CoreInfo | null {
    const wanted = id.toLowerCase();
    return cores.find((core) => typeof core.id === 'string' && core.id.toLowerCase() === wanted) ?? null;
  }

  #isHostedSite (name: string): boolean {
    // A core's own name always answers with that core (the boot check refuses
    // such a site name; this keeps a misconfigured core from taking it over).
    if (this.#coreIds.has(name)) return false;
    return this.#localSites.has(name) || this.#advertisedSites.has(name);
  }

  /**
   * Answer `<site>.{domain}` with the A / AAAA of every core advertising the
   * site (see #freshCoreInfos). A name configured here that no row advertises
   * yet (this core's registration not replicated) answers with this core's own row.
   * A core marked unavailable takes no share, as for the cluster names; core
   * ids and site names compare in any case, as the queried name is lowercased.
   */
  async #answerHostedSite (response: BuiltResponse, qname: string, qtype: number, name: string) {
    const cores = (await this.#allCoreInfos()).filter((core) => core.available !== false);
    let serving = cores.filter((core) => Array.isArray(core.sites) &&
      core.sites.some((site) => typeof site === 'string' && site.toLowerCase() === name));
    if (serving.length === 0 && this.#localSites.has(name)) {
      const self = this.#findCoreInfo(cores, this.#coreId);
      serving = self == null ? [] : [self];
    }
    const ttl = this.#ttl;
    for (const core of serving) {
      if ((qtype === Packet.TYPE.A || qtype === Packet.TYPE.ANY) && core.ip) {
        response.answers.push(buildA(qname, core.ip, ttl));
      }
      if ((qtype === Packet.TYPE.AAAA || qtype === Packet.TYPE.ANY) && core.ipv6) {
        response.answers.push(buildAAAA(qname, core.ipv6, ttl));
      }
    }
  }

  /**
   * Answer a static subdomain entry.
   */
  #answerStatic (response: BuiltResponse, qname: string, qtype: number, entry: DnsRecordEntry) {
    const ttl = this.#ttl;

    // RFC 1034 §3.6.2: a name that has a CNAME has no other data, and the
    // CNAME answers every query type (the resolver follows it for AAAA, TXT,
    // MX, ...). Never mix other records for the same name.
    if (entry.cname) {
      response.answers.push(buildCNAME(qname, entry.cname, ttl));
      return;
    }
    if (entry.a) {
      for (const addr of (Array.isArray(entry.a) ? entry.a : [entry.a])) {
        if (qtype === Packet.TYPE.A || qtype === Packet.TYPE.ANY) {
          response.answers.push(buildA(qname, addr, ttl));
        }
      }
    }
    if (entry.aaaa) {
      for (const addr of (Array.isArray(entry.aaaa) ? entry.aaaa : [entry.aaaa])) {
        if (qtype === Packet.TYPE.AAAA || qtype === Packet.TYPE.ANY) {
          response.answers.push(buildAAAA(qname, addr, ttl));
        }
      }
    }
    if (entry.txt) {
      for (const txt of (Array.isArray(entry.txt) ? entry.txt : [entry.txt])) {
        if (qtype === Packet.TYPE.TXT || qtype === Packet.TYPE.ANY) {
          response.answers.push(buildTXT(qname, txt, ttl));
        }
      }
    }
    this.#pushMx(response, qname, qtype, entry.mx);
    this.#pushCaa(response, qname, qtype, entry.caa);
  }

  /**
   * Answer {username}.{domain}: look up the account's core and answer with
   * its addresses, or its CNAME. Returns whether the name was found (NXDOMAIN
   * set otherwise).
   */
  async #answerUsername (response: BuiltResponse, qname: string, qtype: number, username: string): Promise<boolean> {
    // Cached per process: a query for a random name costs one PlatformDB read
    // per name and cache window, not one per datagram.
    const coreId = this.#platform.getUserCoreForRouting != null
      ? await this.#platform.getUserCoreForRouting(username)
      : await this.#platform.getUserCore(username);
    if (coreId == null) {
      this.#setNxdomain(response);
      return false;
    }

    // From the refreshed list; a core missing from it (registered since the
    // last refresh) is read.
    const fresh = this.#freshCoreInfos();
    const coreInfo = (fresh != null ? this.#findCoreInfo(fresh, coreId) : null) ??
      await this.#platform.getCoreInfo(coreId);
    if (coreInfo == null) {
      this.#setNxdomain(response);
      return false;
    }

    this.#emitCoreInfoRecords(response, qname, qtype, coreInfo);
    return true;
  }

  /**
   * A name known without a lookup: a core id seen at the last refresh, or an
   * account in the routing cache (a cached unknown name is not known).
   */
  #isKnownName (prefix: string): boolean {
    if (this.#coreIds.has(prefix)) return true;
    return typeof this.#platform.peekUserCoreForRouting?.(prefix) === 'string';
  }

  /**
   * Try to answer a `<coreId>.<domain>` query from PlatformDB. Returns true
   * iff a core is registered under `prefix` (records emitted, response is
   * "owned" by this branch) and false otherwise (caller falls through to
   * the username path).
   *
   * Without this branch the hostname advertised in `hostings.*.availableCore`
   * (and used for inter-core HTTP routing in multi-core) is unreachable
   * via the embedded DNS unless the operator pre-populates `dns.staticEntries`.
   *
   * Answered from the refreshed list when it is fresh (a name not in it is not
   * a core, no read: account names cost no core-info read), else read.
   */
  async #tryAnswerCoreInfo (response: BuiltResponse, qname: string, qtype: number, prefix: string) {
    const fresh = this.#freshCoreInfos();
    const coreInfo = fresh != null ? this.#findCoreInfo(fresh, prefix) : await this.#platform.getCoreInfo(prefix);
    if (coreInfo == null) return false;
    this.#emitCoreInfoRecords(response, qname, qtype, coreInfo);
    return true;
  }

  /**
   * Emit A / AAAA / CNAME from a coreInfo row.
   */
  #emitCoreInfoRecords (response: BuiltResponse, qname: string, qtype: number, coreInfo: CoreInfo) {
    const ttl = this.#ttl;

    if (coreInfo.ip && (qtype === Packet.TYPE.A || qtype === Packet.TYPE.ANY)) {
      response.answers.push(buildA(qname, coreInfo.ip, ttl));
    }
    if (coreInfo.ipv6 && (qtype === Packet.TYPE.AAAA || qtype === Packet.TYPE.ANY)) {
      response.answers.push(buildAAAA(qname, coreInfo.ipv6, ttl));
    }
    // A core reached by CNAME only (no ip / ipv6): the CNAME answers every
    // query type (RFC 1034 §3.6.2), so an AAAA or TXT lookup follows it too.
    if (coreInfo.cname && !coreInfo.ip && !coreInfo.ipv6) {
      response.answers.push(buildCNAME(qname, coreInfo.cname, ttl));
    }
  }

  /**
   * Set NXDOMAIN (rcode 3) on response.
   */
  #setNxdomain (response: { header: { rcode: number } }) {
    response.header.rcode = 3; // NXDOMAIN
  }

  /**
   * Response rate limit of a UDP answer (a lookup answer, or any answer above
   * 512 octets): true (with `response.limited` set) when the client's network
   * is past it.
   */
  #rateLimited (response: BuiltResponse, address: string): boolean {
    response.rateChecked = true;
    const decision = this.#rateLimiter.decide(address);
    if (decision === 'answer') return false;
    response.limited = decision;
    this.#rrlPending++;
    if (this.#rrlSample == null) this.#rrlSample = networkOf(address);
    if (this.#rrlTimer == null) {
      this.#rrlTimer = setTimeout(() => this.#flushRateLimited(), WARN_WINDOW_MS);
      if (typeof this.#rrlTimer.unref === 'function') this.#rrlTimer.unref();
    }
    return true;
  }

  /** A query refused by the server-wide miss budget (`response.limited` set). */
  #refuseMiss (response: BuiltResponse, decision: 'slip' | 'drop'): void {
    response.limited = decision;
    this.#missPending++;
    if (this.#missTimer == null) {
      this.#missTimer = setTimeout(() => this.#flushMissRefused(), WARN_WINDOW_MS);
      if (typeof this.#missTimer.unref === 'function') this.#missTimer.unref();
    }
  }

  #flushMissRefused () {
    const n = this.#missPending;
    this.#missPending = 0;
    this.#missTimer = null;
    if (n > 0) {
      this.#logger.warn(`DNS: ${n} UDP lookup(s) of unknown names refused by dns.responseRateLimit.missesPerSecond in the last ${WARN_WINDOW_MS / 1000}s`);
    }
  }

  #flushRateLimited () {
    const n = this.#rrlPending;
    const sample = this.#rrlSample;
    this.#rrlPending = 0;
    this.#rrlSample = null;
    this.#rrlTimer = null;
    if (n > 0) {
      this.#logger.warn(`DNS: ${n} UDP answer(s) refused by dns.responseRateLimit in the last ${WARN_WINDOW_MS / 1000}s (sample network: ${sample})`);
    }
  }

  /**
   * Record a per-request failure. Failures are coalesced into one warning per
   * window so a flood of bad requests cannot flood the log; the qname in a
   * sample is JSON-escaped by the caller.
   */
  #warnAgg (category: string, detail?: string) {
    this.#warnPending++;
    if (this.#warnSample == null) this.#warnSample = detail ? `${category}: ${detail}` : category;
    if (this.#warnTimer == null) {
      this.#warnTimer = setTimeout(() => this.#flushWarn(), WARN_WINDOW_MS);
      if (typeof this.#warnTimer.unref === 'function') this.#warnTimer.unref();
    }
  }

  #flushWarn () {
    const n = this.#warnPending;
    const sample = this.#warnSample;
    this.#warnPending = 0;
    this.#warnSample = null;
    this.#warnTimer = null;
    if (n > 0) {
      this.#logger.warn(`DNS: ${n} request(s) failed validation or handling in the last ${WARN_WINDOW_MS / 1000}s (sample: ${sample})`);
    }
  }
}

/**
 * Factory function.
 */
function createDnsServer ({ config, platform, logger, platformRefreshIntervalMs, tcpIdleTimeoutMs, tcpMaxConnections, responseRateLimit }: { config: BoilerConfig; platform: PlatformLike; logger: Logger; platformRefreshIntervalMs?: number; tcpIdleTimeoutMs?: number; tcpMaxConnections?: number; responseRateLimit?: RrlOptions }) {
  return new DnsServer({ config, platform, logger, platformRefreshIntervalMs, tcpIdleTimeoutMs, tcpMaxConnections, responseRateLimit });
}

export { DnsServer, createDnsServer };
