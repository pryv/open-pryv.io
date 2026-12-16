/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { existsSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import * as storages from 'storages';
import type { ConfigLike } from '@pryv/boiler';
import { accountTrailsRetentionDays, describeAccountTrailsRetention, accountTrailKeeps } from 'audit/src/accountTrailsRetention.ts';
import type { AccountTrailReport, AccountTrailsPassResult, AccountTrailsStorage, PassState } from 'audit/src/accountTrailsRetention.ts';
import { latestCutAllowed, RETENTION_MIN_DAYS, ACCOUNT_PRUNED_METHOD_ID, ACCOUNT_TRAILS_PRUNED_METHOD_ID } from 'audit/src/trailRetention.ts';
import { isPlatformTrail } from 'storages/interfaces/auditStorage/AuditStorage.ts';
import type { DueTrails } from 'storages/interfaces/auditStorage/AuditStorage.ts';
import { pruneAccountTrailsPass } from './accountTrailsPrune.ts';
import { shellTrailPlan, writeShellRecord } from './shellActTrail.ts';

/**
 * `bin/admin.js audit prune-users`: the retention of the accounts' audit
 * trails run by hand, in a process of its own (a first backlog, or one
 * account). The same removal as the daily pass (`pruneAccountTrails`,
 * `trigger: 'cli'`): each cut recorded in the account's trail first, an
 * anchor at the cut, never past the retention (none set: 30 days ago at the
 * latest), never at the same time as the daily pass or another run (the
 * run window of the core). Larger cuts than the pass's (its reads block no
 * server), repeated on a trail until nothing more is due, then the next; no
 * cadence. A file of another OS user is never opened. `--dry-run` counts by
 * time alone and writes nothing.
 */

/** Statements of 1000 records per cut, at most: one record of the cut and one anchor per 100 000 records. */
export const PRUNE_USERS_MAX_BATCHES = 100;
/** Default and largest `--max-minutes`: under the run window of the core (60 minutes). */
export const PRUNE_USERS_MAX_MINUTES = 50;
/** Trail ids per page of the due listing. */
const LISTING_PAGE = 200;
/** Trails named in the dry run, the largest first. */
const LARGEST = 10;

export type PruneUsersArgs = {
  /** The cut asked, seconds since the epoch. */
  before: number;
  /** These trails only (account ids); empty: every due trail. */
  users: string[];
  maxMinutes: number;
  json: boolean;
  dryRun: boolean;
  /** Milliseconds since the epoch. */
  now: number;
};

export type PruneUsersIO = {
  out: (line: string) => void;
  err: (line: string) => void;
  /** The tool's line of the act (log, syslog), once the record of the run is written. */
  announce?: (result: Record<string, unknown>) => Promise<void>;
};

/** Tests: smaller cuts, a clock, another uid for the owner check, other stores. */
export type PruneUsersOverrides = {
  batchSize?: number;
  maxBatches?: number;
  clock?: () => number;
  uid?: number | null;
  storage?: CommandStorage;
  state?: PassState | null;
};

type CommandStorage = AccountTrailsStorage & {
  auditTrailsDueBefore?: (beforeTime: number, afterUserId: string | null, limit: number) => Promise<DueTrails>;
  auditChainTrails?: () => Promise<string[]>;
  existingPathForUser?: (userId: string) => string;
};

type TrailCount = { userId: string; count: number };

const iso = (seconds: number): string => new Date(seconds * 1000).toISOString();

const ownerLine = (userId: string, uid: number, file: string | null): string =>
  `not opened ${userId}: the audit file ${file ?? 'of this account'} belongs to the OS user with uid ${uid}: run this command as that user`;

/** One line per trail cut, refused or left waiting (none for a trail with nothing due). */
function trailLine (r: AccountTrailReport, pathOf: (userId: string) => string | null): string | null {
  switch (r.status) {
    case 'not-opened':
      return ownerLine(r.userId, r.uid ?? -1, pathOf(r.userId));
    case 'unreadable':
      return `failed     ${r.userId}: its audit file could not be read (see the log)`;
    case 'chain-failed': {
      const f = r.chainFailure ?? { reason: 'chain-failed', seq: null };
      if (f.reason === 'seq-gap') {
        return `refused    ${r.userId}: chained records are missing from its audit chain` + (f.seq != null ? ` (first missing seq ${f.seq})` : '') +
          ': removed without a prune anchor, by hand or by a script; the retention never cuts this trail' +
          (r.removed > 0 ? ` (${r.removed} record(s) removed before)` : '');
      }
      return `refused    ${r.userId}: its audit chain fails the check a removal makes first (` +
        (f.reason === 'chain-unreadable' ? 'the audit storage cannot read the chain' : f.reason + (f.seq != null ? ' at seq ' + f.seq : '')) +
        `): verify it, node bin/audit-chain.js verify --user ${r.userId}` + (r.removed > 0 ? ` (${r.removed} record(s) removed before)` : '');
    }
    case 'unrecorded':
    case 'unanchored':
      return `failed     ${r.userId}: ` + (r.status === 'unrecorded'
        ? 'the record of the cut could not be written in its trail, or was not found there once written (see the log)'
        : 'the anchor at the cut could not be stored (see the log)') + (r.removed > 0 ? `; ${r.removed} record(s) removed before` : '; nothing removed');
    case 'failed':
    case 'busy':
    case 'refused':
    case 'unexported':
      return `failed     ${r.userId}: the removal failed (see the log); ${r.removed} record(s) removed`;
    default: {
      const waits = r.waiting != null && r.waiting.count > 0
        ? `${r.waiting.count} record(s) older than the cut wait: chained after ` +
          (r.waiting.gone ? `the chain row at seq ${r.waiting.stopSeq}, whose record is gone (no cut passes it: verify the trail)` : `a record not old enough yet (seq ${r.waiting.stopSeq})`)
        : null;
      if (r.removed > 0) return `cut        ${r.userId}: ${r.removed} record(s) in ${r.visits} cut(s)` + (waits != null ? '; ' + waits : '');
      return waits != null ? `waits      ${r.userId}: ${waits}` : null;
    }
  }
}

/** Whether the store holds a trail of `userId`, without opening it. */
async function holdsTrail (storage: CommandStorage, userId: string, listed: { ids: Set<string> | null }): Promise<boolean> {
  if (typeof storage.existingPathForUser === 'function') {
    try {
      return existsSync(storage.existingPathForUser(userId));
    } catch {
      return false;
    }
  }
  if (typeof storage.auditChainTrails === 'function') {
    if (listed.ids == null) listed.ids = new Set(await storage.auditChainTrails());
    return listed.ids.has(userId);
  }
  return true;
}

/** The uid of the owner of `userId`'s audit file when it is not this process's user (null: same user, or not a file store). */
async function foreignOwner (storage: CommandStorage, userId: string, self: number | null): Promise<number | null> {
  if (typeof storage.existingPathForUser !== 'function' || self == null) return null;
  try {
    const { uid } = await stat(storage.existingPathForUser(userId));
    return uid !== self ? uid : null;
  } catch {
    return null;
  }
}

/**
 * Runs the command; resolves its exit code: 0 done (or nothing due, or
 * stopped on its time), 1 at least one trail refused, failed, not recorded
 * or not opened (the others were handled), 2 the run could not start.
 */
export async function pruneUsersCommand (config: ConfigLike, args: PruneUsersArgs, io: PruneUsersIO, overrides: PruneUsersOverrides = {}): Promise<0 | 1 | 2> {
  const refuse = (message: string): 2 => {
    io.err('admin: ' + message);
    return 2;
  };
  if (config.get('audit:active') !== true) return refuse('this core keeps no account trail: audit is off (audit.active).');
  const storage = overrides.storage ?? (storages.auditStorage as unknown as CommandStorage | null);
  if (storage == null || typeof storage.forUser !== 'function') return refuse('the audit storage of this core cannot remove records of account trails.');
  const store: CommandStorage = storage;
  const problems = describeAccountTrailsRetention(config).problems;
  if (problems.length > 0) return refuse('refused, nothing done: ' + problems.map((p) => p.message).join(' '));
  const retentionDays = accountTrailsRetentionDays(config);
  const allowed = latestCutAllowed(retentionDays, args.now);
  const limitLine = 'the latest cut allowed is ' + iso(allowed) + ' (' +
    (retentionDays != null ? 'audit.accountTrails.retentionDays ' + retentionDays : 'no retention: the last ' + RETENTION_MIN_DAYS + ' days are kept') + ')';
  if (!Number.isFinite(args.before) || args.before > allowed) {
    return refuse('refused, nothing done: --before must be ' + iso(allowed) + ' or earlier: ' + (retentionDays != null
      ? 'audit.accountTrails.retentionDays is ' + retentionDays + ' on this core, and a removal by hand never goes past the retention'
      : 'this core has no retention (audit.accountTrails.retentionDays: null), and a removal by hand keeps the last ' + RETENTION_MIN_DAYS + ' days') + '.');
  }
  const self = overrides.uid !== undefined ? overrides.uid : (typeof process.getuid === 'function' ? process.getuid() : null);
  const pathOf = (userId: string): string | null => {
    if (typeof storage.existingPathForUser !== 'function') return null;
    try {
      return storage.existingPathForUser(userId);
    } catch {
      return null;
    }
  };
  const users = [...new Set(args.users)];
  const held = { ids: null as Set<string> | null };
  for (const userId of users) {
    if (isPlatformTrail(userId)) return refuse(`--user ${userId}: the platform trail is not an account's trail (its removal by hand is audit prune).`);
    if (!(await holdsTrail(storage, userId, held))) return refuse(`--user ${userId}: the audit storage of this core holds no trail of that account.`);
  }
  // Never open a file of another OS user (even a read leaves files the server may then be unable to write).
  const foreign: Array<{ userId: string, uid: number }> = [];
  if (users.length > 0) {
    for (const userId of users) {
      const uid = await foreignOwner(storage, userId, self);
      if (uid != null) foreign.push({ userId, uid });
    }
    if (foreign.length === users.length) {
      for (const f of foreign) io.out(ownerLine(f.userId, f.uid, pathOf(f.userId)));
      return refuse('refused, nothing done: every audit file named belongs to another OS user: run this command as that user.');
    }
  } else if (typeof storage.auditTrailsDueBefore === 'function') {
    const first = await storage.auditTrailsDueBefore(args.before, null, LISTING_PAGE);
    const firstForeign = first.notOpened.filter((t) => !isPlatformTrail(t.userId));
    if (first.due.filter((id) => !isPlatformTrail(id)).length === 0 && firstForeign.length > 0) {
      for (const f of firstForeign) io.out(ownerLine(f.userId, f.uid, pathOf(f.userId)));
      return refuse('refused, nothing done: the audit files listed first belong to another OS user: run this command as that user.');
    }
  } else if (typeof storage.auditChainTrails !== 'function') {
    return refuse('the audit storage of this core cannot list its trails: name them with --user.');
  }
  const sqliteNote = typeof storage.existingPathForUser === 'function' ? '; the audit files keep their size: see the documentation to reclaim the disk' : '';

  if (args.dryRun) return await dryRun();

  // A run that removes: its records must be kept, and it must not overlap the daily pass.
  if (!accountTrailKeeps(config, ACCOUNT_PRUNED_METHOD_ID)) {
    return refuse(`refused, nothing done: audit.storage.filter does not keep ${ACCOUNT_PRUNED_METHOD_ID}, the record a removal writes first in each account's trail.`);
  }
  let plan: ReturnType<typeof shellTrailPlan>;
  try {
    plan = shellTrailPlan(config, ACCOUNT_TRAILS_PRUNED_METHOD_ID);
  } catch (err) {
    plan = { problem: err instanceof Error ? err.message : String(err) };
  }
  if (plan != null && 'problem' in plan) {
    return refuse('refused, nothing done: this run is recorded in the platform trail of this core and this process cannot write it: ' + plan.problem +
      '. Run this tool as the OS user the server runs as (with docker: docker exec --user <that user> ...).');
  }
  const platformDB = storages.platformDB as unknown as Partial<PassState> | null;
  const state = overrides.state !== undefined
    ? overrides.state
    : (typeof platformDB?.setAccessStateIfAbsent === 'function' && typeof platformDB.deleteAccessState === 'function' ? platformDB as PassState : null);
  if (state == null) return refuse('refused, nothing done: the platform store keeps no expiring state, so this run could overlap the daily pass.');
  const reports: AccountTrailReport[] = [];
  const recordPlan = plan;
  const result = await pruneAccountTrailsPass(config, {
    trigger: 'cli',
    before: args.before,
    ...(users.length > 0 ? { users } : {}),
    cadence: false,
    visits: Infinity,
    maxBatches: overrides.maxBatches ?? PRUNE_USERS_MAX_BATCHES,
    ...(overrides.batchSize != null ? { batchSize: overrides.batchSize } : {}),
    budgetMs: args.maxMinutes * 60 * 1000,
    ...(overrides.clock != null ? { clock: overrides.clock } : {}),
    ...(overrides.uid !== undefined ? { uid: overrides.uid } : {}),
    storage,
    state,
    recordPass: async (record) => {
      if (recordPlan == null) return true;
      await writeShellRecord(recordPlan, 'admin-cli', record);
      await io.announce?.({ cutoffTime: record.result.cutoffTime, trails: record.result.trails, removed: record.result.removed, trigger: 'cli' });
      return true;
    },
    onTrail: (r) => {
      reports.push(r);
      if (args.json) return;
      const line = trailLine(r, pathOf);
      if (line != null) io.out(line);
    },
    now: () => args.now
  });
  if (result == null) return refuse('refused, nothing done: the removal could not start (see the log).');
  if (result.status === 'busy') {
    return refuse('refused, nothing done: a removal of this core\'s account trails is running (the daily pass, or another prune-users), ' +
      'or one was stopped before its end: its window expires at most one hour after it started. Try again later.');
  }
  if (result.status === 'refused') return refuse('refused, nothing done: ' + limitLine + '.');
  const troubled = reports.filter((r) => ['chain-failed', 'failed', 'unrecorded', 'unanchored', 'not-opened', 'unreadable', 'busy', 'refused', 'unexported'].includes(r.status));
  const stopped = result.status === 'stopped';
  if (args.json) {
    io.out(JSON.stringify(summaryObject(result, reports, stopped)));
  } else {
    io.out(summaryLine(result, stopped));
  }
  return troubled.length > 0 ? 1 : 0;

  function summaryObject (r: AccountTrailsPassResult, list: AccountTrailReport[], halted: boolean): Record<string, unknown> {
    return {
      cutoffTime: r.cutoffTime,
      stopped: halted,
      visited: r.trails,
      cut: r.cut,
      removed: r.removed,
      refused: r.refused,
      failed: r.failed,
      unrecorded: r.unrecorded,
      waiting: r.waiting,
      notOpened: r.notOpened,
      trails: list.filter((t) => t.removed > 0 || t.status !== 'nothing' || t.waiting != null).map((t) => ({
        userId: t.userId,
        status: t.status,
        removed: t.removed,
        visits: t.visits,
        ...(t.chainFailure != null ? { chainFailure: t.chainFailure } : {}),
        ...(t.waiting != null ? { waiting: t.waiting } : {}),
        ...(t.uid != null ? { uid: t.uid } : {})
      }))
    };
  }

  function summaryLine (r: AccountTrailsPassResult, halted: boolean): string {
    const refused = Object.values(r.refused).reduce((a, n) => a + n, 0);
    return `Removed ${r.removed} record(s) older than ${iso(r.cutoffTime)} from ${r.cut} trail(s) (${r.trails} visited)` +
      (refused > 0 ? `; ${refused} refused` : '') + (r.failed > 0 ? `; ${r.failed} failed` : '') +
      (r.unrecorded > 0 ? `; ${r.unrecorded} not recorded` : '') + (r.waiting > 0 ? `; ${r.waiting} waiting` : '') +
      (r.notOpened > 0 ? `; ${r.notOpened} not opened (another OS user)` : '') +
      (halted ? `; stopped after --max-minutes ${args.maxMinutes}: run it again to go on` : '') + sqliteNote + '.';
  }

  /** Counts by time alone (a record chained after a younger one waits: "at most"), writes nothing, takes no window. */
  async function dryRun (): Promise<0 | 1> {
    const counts: TrailCount[] = [];
    const notOpened = [...foreign];
    const count = async (userId: string): Promise<void> => {
      const trail = await store.forUser(userId);
      if (typeof trail.pruneRange !== 'function') throw new Error('the audit storage of this core cannot remove records of account trails');
      const range = await trail.pruneRange(args.before, Number.MAX_SAFE_INTEGER);
      if (range.count > 0) counts.push({ userId, count: range.count });
    };
    if (users.length > 0) {
      for (const userId of users) if (!foreign.some((f) => f.userId === userId)) await count(userId);
    } else if (typeof store.auditTrailsDueBefore === 'function') {
      let after: string | null = null;
      for (;;) {
        const page: DueTrails = await store.auditTrailsDueBefore(args.before, after, LISTING_PAGE);
        notOpened.push(...page.notOpened.filter((t) => !isPlatformTrail(t.userId)));
        for (const userId of page.due) if (!isPlatformTrail(userId)) await count(userId);
        if (page.next == null) break;
        after = page.next;
      }
    } else {
      for (const userId of await (store.auditChainTrails?.() ?? [])) if (!isPlatformTrail(userId) && (await foreignOwner(store, userId, self)) == null) await count(userId);
    }
    const total = counts.reduce((a, c) => a + c.count, 0);
    const largest = [...counts].sort((a, b) => b.count - a.count || (a.userId < b.userId ? -1 : 1)).slice(0, LARGEST);
    if (args.json) {
      io.out(JSON.stringify({ dryRun: true, cutoffTime: args.before, latestCutAllowed: allowed, atMost: total, trails: counts.length, largest, notOpened }));
    } else {
      io.out('Dry run: nothing removed, nothing recorded.');
      io.out('  cut         ' + iso(args.before) + ' (the records older than this would be removed)');
      io.out('  allowed     ' + limitLine);
      io.out('  records     at most ' + total + ' in ' + counts.length + ' trail(s) (counted by their time: a record chained after a younger one waits)');
      for (const c of largest) io.out('  largest     ' + c.userId + ' ' + c.count);
      for (const f of notOpened) io.out(ownerLine(f.userId, f.uid, pathOf(f.userId)));
    }
    return notOpened.length > 0 ? 1 : 0;
  }
}
