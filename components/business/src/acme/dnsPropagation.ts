/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import dns from 'node:dns';
/**
 * DNS-01: waits until every authoritative nameserver of the zone answers the
 * challenge TXT value before the CA is told to validate.
 *
 * A CA validates from several places and may ask any nameserver of the zone.
 * With the embedded DNS server, each core is a nameserver and reads the
 * challenge record from the platform store at its own refresh tick: the
 * renewer core answers it at once, another core only after its next refresh.
 * A fixed wait does not tell; this asks each nameserver directly (the NS set
 * of the zone, then each nameserver's addresses), until each answers the
 * value or a total timeout. On timeout the issuance goes on (the CA then
 * decides) and the nameservers that did not answer the value are logged.
 */

const DEFAULT_TIMEOUT_MS = 180_000;
const DEFAULT_INTERVAL_MS = 5_000;
const DEFAULT_QUERY_TIMEOUT_MS = 3_000;
/** When the nameservers of the zone cannot be found, the fixed wait used instead. */
const DEFAULT_FALLBACK_WAIT_MS = 30_000;

type LogLine = (msg: string) => void;

/** The DNS queries the wait makes; injectable for tests. */
export type PropagationLookup = {
  /** The nameserver host names of `zone` (its NS set). */
  nameservers: (zone: string) => Promise<string[]>;
  /** The addresses of a nameserver host. */
  addresses: (host: string) => Promise<string[]>;
  /** The TXT values (chunks joined) of `fqdn` as the nameserver at `address` answers them. */
  txtAt: (address: string, fqdn: string) => Promise<string[]>;
};

type ResolverLike = {
  setServers: (servers: string[]) => void;
  resolveNs: (name: string) => Promise<string[]>;
  resolve4: (name: string) => Promise<string[]>;
  resolve6: (name: string) => Promise<string[]>;
  resolveTxt: (name: string) => Promise<string[][]>;
};
type ResolverClass = new (opts?: { timeout?: number; tries?: number }) => ResolverLike;

/**
 * The lookup through the system resolver (the NS set and the nameservers'
 * addresses) and a query sent straight to each nameserver for the TXT value.
 */
function systemLookup ({ Resolver = dns.promises.Resolver as ResolverClass, queryTimeoutMs = DEFAULT_QUERY_TIMEOUT_MS }: { Resolver?: ResolverClass; queryTimeoutMs?: number } = {}): PropagationLookup {
  const recursive = () => new Resolver({ timeout: queryTimeoutMs, tries: 2 });
  return {
    nameservers: async (zone) => await recursive().resolveNs(zone),
    addresses: async (host) => {
      const r = recursive();
      const found = await Promise.allSettled([r.resolve4(host), r.resolve6(host)]);
      return found.flatMap((f) => f.status === 'fulfilled' ? f.value : []);
    },
    txtAt: async (address, fqdn) => {
      const direct = new Resolver({ timeout: queryTimeoutMs, tries: 1 });
      direct.setServers([address]);
      return (await direct.resolveTxt(fqdn)).map((chunks) => chunks.join(''));
    }
  };
}

export type NameserverState = { nameserver: string; addresses: string[]; seen: boolean };
export type PropagationResult = {
  /** True when every nameserver answered the value. */
  confirmed: boolean;
  /** `no-nameservers`: the NS set of the zone could not be read; `timeout`: some nameserver did not answer the value in time. */
  reason?: 'no-nameservers' | 'timeout';
  nameservers: NameserverState[];
  elapsedMs: number;
};

type WaitOpts = {
  zone: string;
  fqdn: string;
  value: string;
  lookup?: PropagationLookup;
  timeoutMs?: number;
  intervalMs?: number;
  log?: LogLine;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
};

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const messageOf = (err: unknown) => err instanceof Error ? err.message : String(err);

/**
 * Polls each nameserver of `zone` for the TXT `value` of `fqdn` until each
 * answers it (`confirmed`) or `timeoutMs` has passed. A nameserver counts
 * once one of its addresses answers the value; one that does not answer, or
 * answers without it, is asked again every `intervalMs`. Never throws.
 */
async function waitForTxtPropagation ({ zone, fqdn, value, lookup = systemLookup(), timeoutMs = DEFAULT_TIMEOUT_MS, intervalMs = DEFAULT_INTERVAL_MS, log = () => {}, now = Date.now, sleep = defaultSleep }: WaitOpts): Promise<PropagationResult> {
  const start = now();
  const deadline = start + timeoutMs;
  let hosts: string[];
  try {
    hosts = [...new Set((await lookup.nameservers(zone)).map((h) => h.replace(/\.$/, '').toLowerCase()))];
  } catch (err) {
    log(`DNS-01: the nameservers of ${zone} could not be read (${messageOf(err)}): ${fqdn} not checked on them`);
    return { confirmed: false, reason: 'no-nameservers', nameservers: [], elapsedMs: now() - start };
  }
  if (hosts.length === 0) {
    log(`DNS-01: ${zone} has no nameserver in DNS: ${fqdn} not checked on them`);
    return { confirmed: false, reason: 'no-nameservers', nameservers: [], elapsedMs: now() - start };
  }
  const states: NameserverState[] = hosts.map((nameserver) => ({ nameserver, addresses: [], seen: false }));
  log(`DNS-01: waiting until ${fqdn} answers the challenge on each nameserver of ${zone} (${hosts.join(', ')}), at most ${Math.round(timeoutMs / 1000)}s`);
  for (;;) {
    await Promise.all(states.filter((s) => !s.seen).map(async (s) => {
      if (s.addresses.length === 0) {
        try { s.addresses = await lookup.addresses(s.nameserver); } catch { s.addresses = []; }
      }
      for (const address of s.addresses) {
        try {
          if ((await lookup.txtAt(address, fqdn)).includes(value)) { s.seen = true; return; }
        } catch { /* no answer yet: asked again */ }
      }
    }));
    const pending = states.filter((s) => !s.seen);
    if (pending.length === 0) {
      const elapsedMs = now() - start;
      log(`DNS-01: ${fqdn} answers the challenge on every nameserver of ${zone} (after ${Math.round(elapsedMs / 1000)}s)`);
      return { confirmed: true, nameservers: states, elapsedMs };
    }
    const remaining = deadline - now();
    if (remaining <= 0) {
      const elapsedMs = now() - start;
      const list = pending.map((s) => s.nameserver + (s.addresses.length > 0 ? ` (${s.addresses.join(', ')})` : ' (no address found)')).join(', ');
      log(`DNS-01: ${fqdn} still does not answer the challenge after ${Math.round(elapsedMs / 1000)}s on ${list}: the CA is told to validate anyway, and may fail on those`);
      return { confirmed: false, reason: 'timeout', nameservers: states, elapsedMs };
    }
    await sleep(Math.min(intervalMs, remaining));
  }
}

type WaiterOpts = Omit<WaitOpts, 'fqdn' | 'value'> & { fallbackWaitMs?: number };

/**
 * The wait `PlatformDBDnsWriter.create` runs after writing a challenge
 * record: `name` relative to `zone` (`_acme-challenge`) or already in it.
 * When the nameservers of the zone cannot be read, waits `fallbackWaitMs`
 * instead (the fixed wait of earlier releases).
 */
function propagationWaiter ({ fallbackWaitMs = DEFAULT_FALLBACK_WAIT_MS, sleep = defaultSleep, ...opts }: WaiterOpts) {
  const zone = opts.zone.replace(/\.$/, '').toLowerCase();
  return async (name: string, value: string): Promise<PropagationResult> => {
    const lower = name.replace(/\.$/, '').toLowerCase();
    const fqdn = lower === zone || lower.endsWith('.' + zone) ? lower : `${lower}.${zone}`;
    const result = await waitForTxtPropagation({ ...opts, zone, fqdn, value, sleep });
    if (result.reason === 'no-nameservers' && fallbackWaitMs > 0) await sleep(fallbackWaitMs);
    return result;
  };
}

/**
 * The waiter for the zone this core's DNS-01 challenges are written to
 * (`dns.domain`), or null when there is none.
 */
function propagationWaiterFor (config: { get: (key: string) => unknown }, log?: LogLine) {
  const zone = config.get('dns:domain');
  if (typeof zone !== 'string' || zone === '') return null;
  return propagationWaiter({ zone, log: log ?? ((msg: string) => console.log('[acme] ' + msg)) });
}

export { waitForTxtPropagation, propagationWaiter, propagationWaiterFor, systemLookup, DEFAULT_TIMEOUT_MS, DEFAULT_INTERVAL_MS, DEFAULT_FALLBACK_WAIT_MS };
