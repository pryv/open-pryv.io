/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import {
  LEGACY_COLLECTOR_TYPES, takeLegacyCollector, accountedFor, endpointNotUnderstood, leftoverFields,
  legacyCollectorState, collectorRecordInClientData, endpointUsernames, isOwnEndpoint, endpointAccount
} from './legacyCollectorScrub.ts';
import type { FoundCredential, EndpointConfig, Taken } from './legacyCollectorScrub.ts';

/**
 * The run of `bin/cmc-scrub-credentials.js --legacy-collector` over the
 * accounts of this core.
 *
 * Per account, in this order: read every row of the three types; resolve what
 * the tokens name; write the report entries and print the account's lines;
 * then, unless it is a dry run, rewrite the rows found. Once a token is
 * removed nothing tells any more which access it names, so a row is rewritten
 * only while its tokens are ones this account already reported, as many as
 * were reported for that row: a row that changed meanwhile is left for the
 * next run. A row where the rewrite would change a string in which no token
 * was found is refused.
 */

type Row = {
  id: string;
  headId?: string | null;
  type?: string;
  streamIds?: string[];
  content?: unknown;
  clientData?: unknown;
  integrity?: string | null;
  trashed?: boolean;
  deleted?: number | null;
};
type AccessRow = { id?: string; headId?: string | null; type?: string; clientData?: unknown; deleted?: number | null; expires?: number | null };

type Deps = {
  events: {
    _getRowsOfTypesPage: (userId: string, types: readonly string[], afterId: string | null, limit: number) => Promise<Row[]>;
    _rewriteRowContent: (userId: string, rowId: string, rewrite: (row: Row) => { content: unknown, integrity?: string | null } | null) => Promise<boolean>;
  };
  /** The live or expired access of an account holding `token` (an access whose token does not open included), or null. */
  findAccessByToken: (owner: { id: string, username: string }, token: string) => Promise<AccessRow | null>;
  /** Every access row of an account (deleted ones and version rows too); `onUnreadable` for each one that cannot be read (left out). */
  allAccesses: (owner: { id: string, username: string }, onUnreadable: () => void) => Promise<Array<AccessRow | null>>;
  resolveName: (name: string) => Promise<{ userId: string } | undefined>;
  getUsername: (userId: string) => Promise<string | undefined>;
  hashEvent: (event: Row) => string;
  endpointConfig: EndpointConfig;
  /** A line of the output. */
  print: (line: string) => void;
  /** Report entries, durable when it returns. */
  report?: (entries: Array<Record<string, unknown>>) => void;
  /** True once the run must stop (a signal): checked before each account and each write. */
  shouldStop?: () => boolean;
  /** Test hook: the finder. */
  take?: (type: unknown, content: unknown) => Taken;
};

type Params = { users: Array<{ userId: string, username: string }>; dryRun: boolean; pageSize: number };

type NamedAccess =
  | { state: 'alive' | 'expired' | 'deleted'; accessId: string | null; type: string | null; ownerUserId: string; ownerUsername: string | null }
  | { state: 'elsewhere'; host: string | null; account: string | null };
const RANK: Record<NamedAccess['state'], number> = { alive: 3, expired: 2, deleted: 1, elsewhere: 0 };

type Copy = { id: string; type: string | null; state: string; inHead: boolean; holds: boolean; versions: number };
type Copies = { copies: Copy[]; unreadable: number; /** The accesses whose row was read. */ readIds: Set<string> };
type Totals = {
  seen: number;
  rewritten: number;
  versions: number;
  clean: number;
  left: number;
  changed: number;
  refused: number;
  notUnderstood: number;
  unverified: number;
  unreadable: number;
  usersDone: number;
};

class Stopped extends Error {}

/** Where the run is, to name it when an error stops it. */
type Place = { userId: string | null; username: string | null; rowId: string | null };

const ERROR_WORD = /^[A-Za-z0-9_.-]{1,40}$/;

/**
 * An error as this run prints it: its name and its code, and the row it names.
 * Never its message, its detail nor its stack: a JSON or database error may
 * quote the stored row, token included.
 */
function describeError (error: unknown): string {
  const e = (error ?? {}) as { name?: unknown, code?: unknown, rowId?: unknown };
  const word = (v: unknown): string | null => (typeof v === 'string' || typeof v === 'number') && ERROR_WORD.test(String(v)) ? String(v) : null;
  const code = word(e.code);
  const rowId = word(e.rowId);
  return (word(e.name) ?? 'Error') + (code != null ? ' [' + code + ']' : '') + (rowId != null ? ', row ' + rowId : '');
}

const ACCOUNT_NAME = /^[a-z0-9][a-z0-9-]{0,59}$/i;

/**
 * @returns whether it went to its end; the error that stopped it otherwise.
 *   The totals and the account reached are printed in both cases.
 */
async function runLegacyCollectorScrub (deps: Deps, params: Params): Promise<{ complete: boolean, totals: Totals, error?: Error }> {
  const totals: Totals = { seen: 0, rewritten: 0, versions: 0, clean: 0, left: 0, changed: 0, refused: 0, notUnderstood: 0, unverified: 0, unreadable: 0, usersDone: 0 };
  const place: Place = { userId: null, username: null, rowId: null };
  let error: Error | undefined;
  let stopped = false;
  deps.print('cmc-scrub-credentials --legacy-collector: ' + (params.dryRun ? 'DRY-RUN (no writes)' : 'rewrite'));
  try {
    for (const user of params.users) {
      Object.assign(place, { userId: user.userId, username: user.username, rowId: null });
      await checkStop(deps);
      await runAccount(deps, params, user, totals, place);
      totals.usersDone++;
    }
  } catch (err) {
    if (err instanceof Stopped) stopped = true; else error = err as Error;
  }
  let complete = !stopped && error == null;
  printTotals(deps.print, params, totals);
  if (!complete) {
    deps.print('');
    deps.print('  STOPPED in account ' + place.username + ' (' + totals.usersDone + ' of ' + params.users.length + ' account(s) done): ' +
      (error != null ? describeError(error) + ' (user id ' + place.userId + (place.rowId != null ? ', writing row ' + place.rowId : '') + ')' : 'interrupted') +
      '. Run again to continue.');
  } else if (!params.dryRun && totals.rewritten + totals.versions + totals.changed > 0) {
    deps.print('');
    deps.print('  Run the dry run again, until it finds 0 to rewrite (the core may have written meanwhile),');
    deps.print('  then start a new full backup: an incremental one does not carry the rewritten rows.');
  }
  try {
    deps.report?.([{ kind: 'end', complete, accountReached: place.username, totals }]);
  } catch (err) {
    // The report is not complete, which a run stopped before keeps saying its own way.
    deps.print('');
    deps.print('  The end of the report was not written: ' + describeError(err));
    if (complete) error = err as Error;
    complete = false;
  }
  return { complete, totals, ...(error != null ? { error } : {}) };
}

async function checkStop (deps: Deps): Promise<void> {
  // A signal is seen in the poll phase of the event loop, and a synchronous
  // engine would never leave one between two rows. One immediate may run before
  // the next poll (when this was called from it); the second runs after it.
  await new Promise((resolve) => setImmediate(() => setImmediate(resolve)));
  if (deps.shouldStop?.() === true) throw new Stopped('interrupted');
}

async function runAccount (deps: Deps, params: Params, user: { userId: string, username: string }, totals: Totals, place: Place): Promise<void> {
  const { userId, username } = user;
  const buckets = new Map<string, { records: number, withToken: number, versions: number, tokens: Set<string> }>();
  const named = new Map<string, { hints: FoundCredential[], eventIds: Set<string> }>();
  const leftovers = new Map<string, number>();
  const notUnderstood: string[] = [];
  const unverified: string[] = [];
  const refused: string[] = [];
  const take = deps.take ?? takeLegacyCollector;
  const dirty: Array<{ id: string, label: string, isVersion: boolean, credentials: number }> = [];
  const found: Array<{ entry: Record<string, unknown>, token: string | null }> = [];
  const account = { seen: 0, trashed: 0, deleted: 0, clean: 0, left: 0, heads: 0, versions: 0 };

  // -- 1. Read. Nothing is written.
  for await (const row of allRows(deps, userId, params.pageSize)) {
    const type = row.type as string;
    const isVersion = row.headId != null;
    const eventId = row.headId ?? row.id;
    const label = eventId + (isVersion ? ' (version row)' : '');
    const state = legacyCollectorState(type, row.streamIds, row.content);
    const key = type + ' [' + state + ']';
    const bucket = buckets.get(key) ?? { records: 0, withToken: 0, versions: 0, tokens: new Set<string>() };
    buckets.set(key, bucket);
    const eventState = row.deleted != null ? 'deleted' : (row.trashed === true ? 'trashed' : 'active');
    if (!isVersion) {
      account.seen++;
      bucket.records++;
      if (eventState === 'deleted') account.deleted++;
      if (eventState === 'trashed') account.trashed++;
    }
    const entry = (kind: string, field: string): Record<string, unknown> =>
      ({ kind, account: { userId, username }, type, eventId, row: isVersion ? 'version' : 'current', eventState, recordState: state, field });

    const taken = take(type, row.content);
    const { cleaned, found: credentials } = taken;
    for (const credential of credentials) {
      bucket.tokens.add(credential.token);
      const n = named.get(credential.token) ?? { hints: [], eventIds: new Set<string>() };
      if (!n.hints.some((h) => sameHint(h, credential))) n.hints.push(credential);
      n.eventIds.add(eventId);
      named.set(credential.token, n);
      found.push({ entry: entry('record', credential.field), token: credential.token });
    }
    const fields = leftoverFields(cleaned ?? row.content, credentials.map((c) => c.token));
    for (const field of fields) {
      leftovers.set(field, (leftovers.get(field) ?? 0) + 1);
      found.push({ entry: entry('notCleaned', field), token: null });
    }
    const odd = endpointNotUnderstood(cleaned ?? row.content);
    if (odd) {
      notUnderstood.push(label);
      found.push({ entry: entry('notUnderstood', 'apiEndpoint'), token: null });
    }
    if (!accountedFor(taken)) {
      refused.push(label);
      found.push({ entry: entry('refused', 'content'), token: null });
      if (!isVersion) account.left++;
      continue;
    }
    if (cleaned == null) {
      if (!isVersion) account[odd || fields.length > 0 ? 'left' : 'clean']++;
      continue;
    }
    if (!integrityFor(deps, row, cleaned).verified) unverified.push(label);
    dirty.push({ id: row.id, label, isVersion, credentials: credentials.length });
    if (isVersion) {
      account.versions++;
      bucket.versions++;
    } else {
      account.heads++;
      bucket.withToken++;
    }
  }

  // -- 2. What the tokens name, and the copies in clientData.
  const copiesOf = copiesReader(deps);
  const targets = new Map<string, NamedAccess>();
  for (const [token, { hints }] of named) targets.set(token, await accessNamedBy(deps, token, hints, named));
  const live = new Map<string, { target: NamedAccess, eventIds: Set<string> }>();
  for (const [token, target] of targets) {
    if (target.state !== 'alive') continue;
    const id = target.ownerUsername + '/' + target.accessId;
    const l = live.get(id) ?? { target, eventIds: new Set<string>() };
    for (const e of (named.get(token) as { eventIds: Set<string> }).eventIds) l.eventIds.add(e);
    live.set(id, l);
  }
  const { copies, unreadable } = await copiesOf({ id: userId, username });

  // -- 3. Report, durable before the first write of the account.
  const entries: Array<Record<string, unknown>> = [];
  for (const { entry, token } of found) {
    if (token == null) { entries.push({ ...entry, namedAccess: null, clientDataCopy: null }); continue; }
    const target = targets.get(token) as NamedAccess;
    let clientDataCopy: boolean | null = null;
    if (target.state !== 'elsewhere' && target.accessId != null) {
      const owner = await copiesOf({ id: target.ownerUserId, username: target.ownerUsername ?? '' });
      // Unknown when the row of that access could not be read.
      clientDataCopy = owner.readIds.has(target.accessId) ? owner.copies.some((c) => c.id === target.accessId) : null;
    }
    entries.push({ ...entry, namedAccess: target, clientDataCopy });
  }
  for (const c of copies) {
    entries.push({
      kind: 'clientData',
      account: { userId, username },
      type: 'request/collector-client-v1',
      accessId: c.id,
      row: c.inHead ? 'current' : 'version',
      versionRows: c.versions,
      field: 'clientData',
      holdsToken: c.holds,
      namedAccess: null,
      access: { type: c.type, state: c.state },
      clientDataCopy: true
    });
  }
  if (entries.length > 0) deps.report?.(entries);

  const lines: string[] = [];
  if (buckets.size > 0) {
    lines.push('records ' + account.seen + ' (trashed ' + account.trashed + ', deleted ' + account.deleted + '), to rewrite ' +
      account.heads + ', version rows to rewrite ' + account.versions);
    for (const [key, b] of sorted(buckets)) {
      const n = { alive: 0, notLive: 0, elsewhere: 0 };
      for (const token of b.tokens) {
        const state = (targets.get(token) as NamedAccess).state;
        n[state === 'alive' || state === 'elsewhere' ? state : 'notLive']++;
      }
      lines.push('  ' + key + ': ' + b.records + ' record(s), ' + b.withToken + ' with a token, ' + b.versions +
        ' version row(s) with a token; tokens naming an access: live ' + n.alive + ', not live ' + n.notLive + ', elsewhere ' + n.elsewhere);
    }
  }
  for (const { target, eventIds } of live.values()) {
    if (target.state === 'elsewhere') continue;
    lines.push('  LIVE access ' + target.ownerUsername + '/' + target.accessId + ' (' + target.type + '), named by event(s) ' + [...eventIds].join(', '));
  }
  for (const [field, n] of sorted(leftovers)) lines.push('  NOT CLEANED: ' + n + ' row(s) hold a credential in field: ' + field);
  for (const id of notUnderstood) lines.push('  NOT UNDERSTOOD: apiEndpoint of event ' + id + ' may still hold a token, check it by hand');
  for (const id of refused) lines.push('  REFUSED: event ' + id + ': the tokens found do not account for what the rewrite would change; left as it is');
  for (const id of unverified) lines.push('  integrity of event ' + id + ' does not verify: kept as stored');
  if (copies.length > 0) {
    lines.push('  accesses whose clientData holds a copy of a request record (not rewritten): ' + copies.length);
    for (const c of copies) {
      lines.push('    access ' + c.id + ' (' + c.type + ', ' + c.state + ')' + (c.holds ? ', with a token' : ', no token') +
        (c.versions > 0 ? ', ' + c.versions + ' version row(s)' + (c.inHead ? '' : ' only') : ''));
    }
  }
  if (unreadable > 0) lines.push('  ' + unreadable + ' access row(s) not checked: their stored token does not open');
  if (lines.length > 0) {
    deps.print('');
    deps.print('  account ' + username);
    for (const line of lines) deps.print('    ' + line);
  }
  totals.seen += account.seen;
  totals.clean += account.clean;
  totals.left += account.left;
  totals.notUnderstood += notUnderstood.length;
  totals.unverified += unverified.length;
  totals.refused += refused.length;
  totals.unreadable += unreadable;
  if (params.dryRun) {
    totals.rewritten += account.heads;
    totals.versions += account.versions;
    return;
  }

  // -- 4. Rewrite.
  for (const { id, label, isVersion, credentials } of dirty) {
    await checkStop(deps);
    place.rowId = id;
    let left = false;
    const written = await deps.events._rewriteRowContent(userId, id, (stored) => {
      left = false; // the callback may run again (a retried transaction)
      const taken = take(stored.type, stored.content);
      const { cleaned, found: now } = taken;
      if (cleaned == null) return null;
      if (!accountedFor(taken) || now.length !== credentials || now.some((c) => !named.has(c.token))) {
        left = true;
        return null;
      }
      return { content: cleaned, integrity: integrityFor(deps, stored, cleaned).value };
    });
    if (written) totals[isVersion ? 'versions' : 'rewritten']++;
    else if (left) {
      totals.changed++;
      deps.print('      LEFT: event ' + label + ' changed since it was reported');
    }
  }
}

async function * allRows (deps: Deps, userId: string, pageSize: number): AsyncGenerator<Row> {
  let afterId: string | null = null;
  for (;;) {
    await checkStop(deps);
    const page: Row[] = await deps.events._getRowsOfTypesPage(userId, LEGACY_COLLECTOR_TYPES, afterId, pageSize);
    for (const row of page) yield row;
    if (page.length < pageSize) return;
    afterId = page[page.length - 1].id;
  }
}

/**
 * The integrity to store with `content`: computed again when the stored value
 * verifies on the row (a version row is hashed under its head's id), any
 * other value as stored.
 */
function integrityFor (deps: Pick<Deps, 'hashEvent'>, row: Row, content: unknown): { value: string | null, verified: boolean } {
  if (row.integrity == null) return { value: null, verified: true };
  const hashed = { ...row, id: row.headId ?? row.id };
  if (deps.hashEvent(hashed) !== row.integrity) return { value: row.integrity, verified: false };
  return { value: deps.hashEvent({ ...hashed, content }), verified: true };
}

function sameHint (a: FoundCredential, b: FoundCredential): boolean {
  return a.endpoint === b.endpoint && a.username === b.username && a.accessId === b.accessId;
}

/**
 * What a token names: an access of an account of this core, or elsewhere
 * (another core, another platform, an account gone). Every place the records
 * give for it is tried; an access found wins over one that is not. A deleted
 * access keeps no token: `deleted` means the account is here and no access of
 * it holds the token any more, with the access id only when the record gives
 * it and it names a deleted access.
 */
async function accessNamedBy (deps: Deps, token: string, hints: FoundCredential[], known: Map<string, unknown>): Promise<NamedAccess> {
  let best: NamedAccess | null = null;
  const consider = (candidate: NamedAccess): void => {
    if (best == null || RANK[candidate.state] > RANK[best.state] ||
        (best.state === 'deleted' && candidate.state === 'deleted' && best.accessId == null) ||
        (best.state === 'elsewhere' && candidate.state === 'elsewhere' && (best.host == null || (best.account == null && candidate.account != null)))) best = candidate;
  };
  const now = Date.now() / 1000;
  for (const hint of hints) {
    consider(elsewhere(hint, known));
    const names = new Set(endpointUsernames(hint.endpoint));
    if (hint.username != null) names.add(hint.username.toLowerCase());
    for (const name of names) {
      const resolved = await deps.resolveName(name);
      if (resolved == null) continue;
      const ownerUsername = await deps.getUsername(resolved.userId) ?? null;
      const owner = { id: resolved.userId, username: ownerUsername ?? name };
      const named = { ownerUserId: resolved.userId, ownerUsername };
      const access = await deps.findAccessByToken(owner, token);
      if (access != null) {
        const state = access.expires != null && access.expires <= now ? 'expired' : 'alive';
        consider({ state, accessId: access.id ?? null, type: access.type ?? null, ...named });
      } else if (isOwnEndpoint(hint.endpoint, name, deps.endpointConfig)) {
        let deleted: AccessRow | null = null;
        if (hint.accessId != null) {
          const base = hint.accessId.split(':')[0]; // `<id>` or `<id>:<serial>`
          const rows = await deps.allAccesses(owner, () => {});
          deleted = rows.find((a) => a != null && a.headId == null && a.deleted != null && a.id === base) ?? null;
        }
        consider({ state: 'deleted', accessId: deleted?.id ?? null, type: deleted?.type ?? null, ...named });
      }
    }
  }
  return best ?? { state: 'elsewhere', host: null, account: null };
}

/**
 * Host and account only, never the endpoint. The account is given for the
 * record's own endpoint only (the path of any other URL may be a secret), and
 * not when it is one of the tokens.
 */
function elsewhere (hint: FoundCredential, known: Map<string, unknown>): NamedAccess {
  const { host, account } = endpointAccount(hint.endpoint);
  const name = hint.isEndpoint ? (hint.username ?? account) : null;
  const isToken = name != null && [...known.keys()].some((t) => t.toLowerCase().includes(name.toLowerCase()) || name.toLowerCase().includes(t.toLowerCase()));
  return { state: 'elsewhere', host, account: name == null || isToken || !ACCOUNT_NAME.test(name) ? null : name };
}

/**
 * The accesses of an account (live, expired, deleted, and their version rows)
 * whose clientData holds a copy of a request record; read once per account.
 */
function copiesReader (deps: Deps): (owner: { id: string, username: string }) => Promise<Copies> {
  const read = new Map<string, Copies>();
  return async (owner) => {
    const before = read.get(owner.id);
    if (before != null) return before;
    let unreadable = 0;
    const now = Date.now() / 1000;
    const rows = (await deps.allAccesses(owner, () => { unreadable++; })).filter((a): a is AccessRow => a != null);
    const heads = new Map(rows.filter((a) => a.headId == null).map((a) => [a.id as string, a]));
    const byHead = new Map<string, Copy>();
    for (const a of rows) {
      const copy = collectorRecordInClientData(a.clientData);
      if (!copy.present) continue;
      const id = (a.headId ?? a.id) as string;
      const head = heads.get(id);
      const state = head == null ? 'no head row' : (head.deleted != null ? 'deleted' : (head.expires != null && head.expires <= now ? 'expired' : 'live'));
      const entry = byHead.get(id) ?? { id, type: head?.type ?? a.type ?? null, state, inHead: false, holds: false, versions: 0 };
      if (a.headId == null) entry.inHead = true; else entry.versions++;
      if (copy.holdsCredential) entry.holds = true;
      byHead.set(id, entry);
    }
    const result = { copies: [...byHead.values()], unreadable, readIds: new Set(heads.keys()) };
    read.set(owner.id, result);
    return result;
  };
}

function sorted<T> (map: Map<string, T>): Array<[string, T]> {
  return [...map].sort(([a], [b]) => (a < b ? -1 : 1));
}

function printTotals (print: (line: string) => void, params: Params, totals: Totals): void {
  const wouldBe = params.dryRun ? ' (would be)' : '';
  print('');
  print('  users scanned          ' + totals.usersDone);
  print('  records seen           ' + totals.seen);
  print('  records rewritten      ' + totals.rewritten + wouldBe);
  print('  version rows rewritten ' + totals.versions + wouldBe);
  print('  already clean          ' + totals.clean);
  print('  nothing to rewrite, not clean (listed above)   ' + totals.left);
  if (!params.dryRun) print('  changed meanwhile, left for the next run       ' + totals.changed);
  print('  refused, tokens do not account for the change  ' + totals.refused);
  print('  apiEndpoint not understood (left as is)        ' + totals.notUnderstood);
  print('  integrity not verifying (kept as stored)       ' + totals.unverified);
  print('  access rows not checked (token does not open)  ' + totals.unreadable);
  if (totals.seen > 0) {
    print('');
    print('  No access is revoked or changed. `elsewhere`: not found on this core (another core or');
    print('  platform, or an account that no longer exists). Once the tokens are removed, a later');
    print('  run cannot list the accesses they name: keep this output (see --report).');
  }
}

export { runLegacyCollectorScrub, integrityFor, describeError };
export type { Deps as LegacyCollectorDeps };
