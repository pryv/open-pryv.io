/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { endpointIdentity, normaliseHost, pinnedApiFor } from 'business/src/outbound/peerIdentity.ts';
import type { Verifier, VerifierSettings } from 'business/src/outbound/peerIdentity.ts';
import type { PeerHostPolicy } from 'business/src/outbound/peerAllowList.ts';
import { RELATIONSHIP_ROLES } from 'cmc/src/constants.ts';

/**
 * The consent relationships of this core's accounts whose counterparty does
 * not verify against the host it names (the identity check every new handshake
 * goes through; a relationship recorded before that check was never verified),
 * and those whose host `cmc.allowedPeerHosts` excludes. Read-only.
 *
 * Read: the relationship accesses, never their token nor `peerEndpoints` (the
 * token-bearing endpoints). Called: the identity verifier only, which reads
 * the service information of the named hosts through the guarded peer fetch;
 * never a relationship's endpoint, never a host the list excludes, at most
 * `maxHosts` hosts, a host that failed once only.
 */

/** A stored access, as far as it is read here. */
type AccessRow = {
  id?: unknown;
  created?: unknown;
  clientData?: { cmc?: { role?: unknown; counterparty?: CounterpartyRow | null } | null } | null;
};
type CounterpartyRow = { username?: unknown; host?: unknown; verifiedEndpoint?: unknown; apiEndpoint?: unknown };
type AuditedAccount = { username: string; accesses: AccessRow[] } | { username: string; error: string };

type PeerVerdict = 'not-allowed' | 'unpaired' | 'verified' | 'unverified' | 'unreachable' | 'not-checked';
type PeerRow = {
  username: string;
  accessId: string;
  role: string;
  counterparty: { username: string; host: string };
  // `protocol//host/path`, no credentials; null when none was recorded,
  // `(unusable)` when what was recorded is not an endpoint.
  endpoint: string | null;
  created: string | null;
  // Whether the identity check had been made when it was recorded.
  recorded: 'checked' | 'before-check';
  verdict: PeerVerdict;
  // verified: how (`local`, `pinned`, `service-info`).
  via?: string;
  // unverified: why.
  cause?: string;
};
type PeersSummary = {
  accounts: number;
  accountsFailed: number;
  relationships: number;
  verified: number;
  unpaired: number;
  notAllowed: number;
  unverified: number;
  unreachable: number;
  notChecked: number;
  hostsLookedUp: number;
  // Every host a relationship names, with its relationships by verdict.
  hosts: Array<{ host: string; relationships: number; verdicts: Partial<Record<PeerVerdict, number>> }>;
};

const COUNT_OF: Record<PeerVerdict, 'notAllowed' | 'unpaired' | 'verified' | 'unverified' | 'unreachable' | 'notChecked'> = {
  'not-allowed': 'notAllowed',
  unpaired: 'unpaired',
  verified: 'verified',
  unverified: 'unverified',
  unreachable: 'unreachable',
  'not-checked': 'notChecked',
};

const MAX_PRINTED = 256;
// Spaces, control and bidirectional formatting characters: a peer chose this
// string and it reaches a terminal, in columns.
const UNPRINTABLE_RE = /[\s\p{C}]/gu;

/** A peer-supplied string as printed: at most 256 characters, no control character nor space. */
function printable (value: string): string {
  return value.slice(0, MAX_PRINTED).replace(UNPRINTABLE_RE, '?');
}

/** Whether a host's users are verified without any call (this platform's own, or a usable pin). */
function knownWithoutLookup (settings: VerifierSettings, host: unknown): boolean {
  const h = normaliseHost(host);
  if (h == null) return true; // refused as it is
  if (h === normaliseHost(settings.localHost) && typeof settings.localApi === 'string' && settings.localApi.includes('{username}')) return true;
  return pinnedApiFor(settings.trustedPeers, h, settings.allowInsecure) != null;
}

/** The relationships of an account, as recorded; nothing else of its accesses. */
function relationshipsOf (accesses: AccessRow[]): Array<{ access: AccessRow; role: string; cp: { username: string; host: string; recorded: string | null; checked: boolean } }> {
  const out: ReturnType<typeof relationshipsOf> = [];
  for (const access of accesses) {
    const cmc = access?.clientData?.cmc;
    if (typeof cmc?.role !== 'string' || !(RELATIONSHIP_ROLES as readonly string[]).includes(cmc.role)) continue;
    const cp = cmc.counterparty;
    if (typeof cp?.username !== 'string' || typeof cp.host !== 'string') continue;
    const checked = typeof cp.verifiedEndpoint === 'string' && cp.verifiedEndpoint.length > 0;
    const recorded = checked ? cp.verifiedEndpoint : cp.apiEndpoint;
    out.push({
      access,
      role: cmc.role,
      cp: { username: cp.username, host: cp.host, recorded: typeof recorded === 'string' && recorded.length > 0 ? recorded : null, checked },
    });
  }
  return out;
}

async function auditPeers (params: {
  accounts: AsyncIterable<AuditedAccount> | Iterable<AuditedAccount>;
  verify: Verifier;
  policy: PeerHostPolicy;
  settings: VerifierSettings;
  offline?: boolean;
  maxHosts?: number;
}): Promise<{ rows: PeerRow[]; failures: Array<{ username: string; error: string }>; summary: PeersSummary }> {
  const { verify, policy, settings } = params;
  const maxHosts = params.maxHosts ?? 100;
  const lookedUp = new Set<string>();
  const unreachable = new Set<string>();
  const rows: PeerRow[] = [];
  const failures: Array<{ username: string; error: string }> = [];
  const summary: PeersSummary = {
    accounts: 0, accountsFailed: 0, relationships: 0, verified: 0, unpaired: 0, notAllowed: 0, unverified: 0, unreachable: 0, notChecked: 0, hostsLookedUp: 0, hosts: [],
  };
  const hosts = new Map<string, PeersSummary['hosts'][number]>();

  async function judge (cp: { username: string; host: string; recorded: string | null }, endpoint: string | null): Promise<Pick<PeerRow, 'verdict' | 'via' | 'cause'>> {
    // Before anything that could read from the host.
    if (policy.active && !policy.hostAllowed(cp.host)) return { verdict: 'not-allowed' };
    if (cp.recorded == null) return { verdict: 'unpaired' };
    const host = normaliseHost(cp.host);
    if (host != null && !knownWithoutLookup(settings, host)) {
      if (params.offline === true) return { verdict: 'not-checked' };
      if (unreachable.has(host)) return { verdict: 'unreachable' };
      if (!lookedUp.has(host) && lookedUp.size >= maxHosts) return { verdict: 'not-checked' };
      lookedUp.add(host);
    }
    const r = await verify({ claimed: { username: cp.username, host: cp.host }, endpoint: endpoint ?? '' });
    if (r.ok) return { verdict: 'verified', via: r.via };
    if (r.reason === 'unavailable') {
      if (host != null) unreachable.add(host);
      return { verdict: 'unreachable' };
    }
    return { verdict: 'unverified', cause: r.cause };
  }

  for await (const account of params.accounts) {
    summary.accounts += 1;
    if ('error' in account) {
      summary.accountsFailed += 1;
      failures.push({ username: account.username, error: account.error });
      continue;
    }
    for (const { access, role, cp } of relationshipsOf(account.accesses)) {
      const endpoint = cp.recorded == null ? null : endpointIdentity(cp.recorded);
      const judged = await judge(cp, endpoint);
      const host = printable(cp.host);
      summary.relationships += 1;
      summary[COUNT_OF[judged.verdict]] += 1;
      const h = hosts.get(host) ?? { host, relationships: 0, verdicts: {} };
      h.relationships += 1;
      h.verdicts[judged.verdict] = (h.verdicts[judged.verdict] ?? 0) + 1;
      hosts.set(host, h);
      rows.push({
        username: account.username,
        accessId: printable(String(access.id)),
        role,
        counterparty: { username: printable(cp.username), host },
        endpoint: cp.recorded == null ? null : endpoint == null ? '(unusable)' : printable(endpoint),
        created: typeof access.created === 'number' ? new Date(access.created * 1000).toISOString() : null,
        recorded: cp.checked ? 'checked' : 'before-check',
        ...judged,
      });
    }
  }
  summary.hostsLookedUp = lookedUp.size;
  summary.hosts = [...hosts.values()].sort((a, b) => a.host < b.host ? -1 : 1);
  return { rows, failures, summary };
}

/** The rows an operator acts on or runs again for. */
function isFinding (row: PeerRow): boolean {
  return row.verdict !== 'verified' && row.verdict !== 'unpaired';
}

/**
 * A relationship recorded before the check with no endpoint to check: never
 * verified, not verifiable, its token live. Listed for review; not a finding.
 */
function isNeverVerified (row: PeerRow): boolean {
  return row.verdict === 'unpaired' && row.recorded === 'before-check';
}

/** One row as a line of text. */
function rowLine (row: PeerRow): string {
  return [
    row.username, row.accessId, row.role, row.counterparty.username + '@' + row.counterparty.host,
    row.endpoint ?? '(none)', row.created ?? '-', row.recorded, row.verdict + (row.cause != null ? ' (' + row.cause + ')' : ''),
  ].join('  ');
}

/** What the platform trail keeps of a run: counts, no account, name nor host. */
function trailResultOf (s: PeersSummary): Record<string, number> {
  return {
    accounts: s.accounts,
    accountsFailed: s.accountsFailed,
    relationships: s.relationships,
    notAllowed: s.notAllowed,
    unverified: s.unverified,
    unreachable: s.unreachable,
    notChecked: s.notChecked,
    hostsLookedUp: s.hostsLookedUp,
  };
}

/** The exit code of a run: 1 incomplete by failure, 3 findings, 4 incomplete, 0 nothing found. */
function exitCodeOf (s: PeersSummary): number {
  if (s.accountsFailed > 0) return 1;
  if (s.notAllowed > 0 || s.unverified > 0) return 3;
  return s.unreachable > 0 || s.notChecked > 0 ? 4 : 0;
}

/**
 * The accounts to audit, read one at a time: the columns a relationship is
 * judged on (the token and the sealed endpoints are not selected, or dropped
 * where the engine returns whole rows).
 */
async function * storedAccounts (
  accesses: { find: (user: { id: string; username: string }, query: Record<string, unknown>, options: unknown, callback: (err: Error | null, rows?: unknown) => void) => void },
  usersByName: Record<string, string>
): AsyncGenerator<AuditedAccount> {
  for (const [username, id] of Object.entries(usersByName)) {
    let rows: AccessRow[];
    try {
      const found = await new Promise<unknown>((resolve, reject) => {
        accesses.find({ id, username }, {}, { projection: { id: 1, created: 1, clientData: 1 } }, (err, r) => (err != null ? reject(err) : resolve(r)));
      });
      rows = ((Array.isArray(found) ? found : []) as AccessRow[]).map(({ id: accessId, created, clientData }) => ({ id: accessId, created, clientData }));
    } catch (err: unknown) {
      yield { username, error: String((err as Error)?.message ?? err) };
      continue;
    }
    yield { username, accesses: rows };
  }
}

export { auditPeers, storedAccounts, isFinding, isNeverVerified, rowLine, trailResultOf, exitCodeOf };
export type { PeerRow, PeersSummary, AuditedAccount };
