/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import * as nodeFs from 'node:fs';
import * as nodePath from 'node:path';
import type { ResultBag } from './_types.ts';
import { ready, getLogger } from '@pryv/boiler';
import { factory as errors } from 'errors';
import * as storages from 'storages';
import { localStorePrepareOptions, localStorePrepareQuery } from 'storage/src/localStoreEventQueries.ts';
import { PLATFORM_TRAIL_USER_ID } from 'storages/interfaces/auditStorage/AuditStorage.ts';
import { createHash, createHmac } from 'node:crypto';
import { accountNameHash, scrubAccountNames, HASH_KEY_ID_FIELD } from 'business/src/admin/accountNames.ts';
import { ledgerKey } from 'business/src/erasureLedger/index.ts';
import { getUsersRepository } from 'business/src/users/index.ts';
import { wrap, auditAs, recordAdminAct } from './helpers/adminAudit.ts';
import type { AdminAuditContext, AdminTarget } from './helpers/adminAudit.ts';
import type { AdminSubject } from 'middleware/src/adminAuth.ts';
import type { AdminPermission } from 'business/src/admin/permissions.ts';

/**
 * Methods of the administration audit trail (routes in routes/system-admin-audit.ts, method ids declared in
 * audit/src/apiMethods/adminAudit.ts). Audit steps: methods/helpers/adminAudit.ts.
 *
 * `system.audit.get`: the platform trail of this core, the stored records of
 * the audited calls without an account of this core (administration acts),
 * most recent first. Filters: `fromTime` / `toTime` (seconds), `methodId`
 * (read by the storage), `subject` (an administrator's user id, a script
 * token's holder included, `admin-key`, `setup`, `cli` or `admin-token`: every
 * script token), `target` (a value the act names) and `targetUsername`
 * (an account name, matched by its keyed hash, never echoed; it needs
 * `users:read` besides the route's `audit:read`) applied before the page is
 * cut (`readPlatformTrail`); `hasMore` says whether matching records may
 * follow; `skip` is bounded (a deeper read narrows `toTime`). No aggregation across cores:
 * each core answers for its own trail.
 *
 * Reads are recorded in the trail they read (`system.audit.read`, not the
 * method's own id, which stays unrecorded): once per subject (an
 * administrator session, the admin key, the setup session) and filter set
 * (`methodId`, `subject`, `target`, `targetUsername`) per hour on this core,
 * the first read of the window, so paging and refreshing add nothing. The
 * record holds who read and the filters, never the results nor a time range
 * (the window covers every range read with the same filters); an account the
 * filters name is recorded by its id when it is an account of this core, else
 * by the keyed hash of the value, and a `targetUsername` by its keyed hash
 * only. The window is held in the platform's expiring state
 * (`admin-trail-read/<core>/<digest>`, the digest keyed like the name hashes),
 * so it holds across the workers of the core. A record that cannot be written
 * releases its window: the next read of the same reader and filters records it.
 */

export const AUDIT_READ_DEFAULT_LIMIT = 100;
export const AUDIT_READ_MAX_LIMIT = 1000;
/** `skip` at most (a deeper page is reached by narrowing the time range: `toTime`). */
export const AUDIT_READ_MAX_SKIP = 10000;
/** Records read at most to answer one filtered page (in storage reads of AUDIT_READ_SCAN_BATCH records). */
export const AUDIT_READ_SCAN_MAX = 20000;
const AUDIT_READ_SCAN_BATCH = 1000;
const PARAMS = new Set(['fromTime', 'toTime', 'methodId', 'subject', 'target', 'targetUsername', 'limit', 'skip']);
const METHOD_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;
const FILTER_MAX = 256;
/** What a `targetUsername` search needs besides the route's `audit:read`. */
export const TARGET_USERNAME_PERMISSION: AdminPermission = 'users:read';

type TrailEvent = { id?: string; time?: number; content?: { record?: { subject?: { userId?: unknown; via?: unknown }; target?: unknown } } };

function numberParam (value: unknown): number | null {
  if (value == null) return null;
  const n = value === '' ? NaN : Number(value);
  return Number.isFinite(n) ? n : NaN;
}

/** Whether the record names `subject` as who acted. */
function actedBy (event: TrailEvent, subject: string): boolean {
  const s = event.content?.record?.subject;
  if (s == null) return false;
  if (s.userId === subject) return true;
  return (subject === 'admin-key' || subject === 'setup' || subject === 'cli' || subject === 'admin-token') && s.via === subject;
}

/** Whether the record names `target` as (one of the values of) the object of the act. */
function actedOn (event: TrailEvent, target: string): boolean {
  const t = event.content?.record?.target;
  if (t == null || typeof t !== 'object') return t === target;
  return Object.values(t as Record<string, unknown>).some((v) => v === target);
}

/** Whether the record names, as the object of the act, the account whose name has the keyed hash `nameHash`. */
function actedOnName (event: TrailEvent, nameHash: string): boolean {
  const t = event.content?.record?.target as Record<string, unknown> | undefined;
  if (t == null || typeof t !== 'object') return false;
  return t.usernameHash === nameHash || t.delegateUsernameHash === nameHash;
}

/**
 * Whether the record names an account, as the object of the act, by a name
 * hash made with another key than `keyId` (`hashKeyId`): a search by name
 * with the current key cannot tell whether it is the account searched.
 */
function namedUnderOtherKey (event: TrailEvent, keyId: string): boolean {
  const t = event.content?.record?.target as Record<string, unknown> | undefined;
  if (t == null || typeof t !== 'object') return false;
  if (typeof t.usernameHash !== 'string' && typeof t.delegateUsernameHash !== 'string') return false;
  return t[HASH_KEY_ID_FIELD] !== keyId;
}

type TrailStorage = { forUser: (id: string) => Promise<{ getEvents: (p: unknown) => Promise<TrailEvent[]> }>; acceptsPlatformTrail?: () => boolean };
/**
 * `targetUsername`: the records whose target names this username, matched by
 * its keyed hash (the trail never holds the name); the caller checks that a
 * key is available (`accountNameHash`). `namedUnderOtherKey` (tools only,
 * not a parameter of the route): the records naming an account by a name
 * hash made with another key than this one (`hashKeyId`).
 */
export type TrailQuery = {
  fromTime?: number | null;
  toTime?: number | null;
  methodId?: string;
  subject?: string;
  target?: string;
  targetUsername?: string;
  namedUnderOtherKey?: string;
  limit: number;
  skip: number;
};

/** Whether this audit storage keeps the platform trail. */
export function keepsPlatformTrail (storage: unknown): storage is TrailStorage {
  return storage != null && (storage as TrailStorage).acceptsPlatformTrail?.() === true;
}

/**
 * For a tool that reads the trail from a shell (bin/admin.js,
 * bin/breach-scope.js): whether opening it from this process could leave a
 * file the server cannot write. With a storage of one file per account
 * (SQLite): `absent` when the trail was never written on this core (opening
 * it would create it, owned by the shell's user; `creatable` when the closest
 * existing directory above it belongs to this user), `otherOwner` when its
 * file belongs to another OS user (its journal files would not). Null when
 * the trail can be opened (and always for a database server).
 */
export function trailFileProblem (storage: unknown): { absent: true; creatable: boolean } | { otherOwner: number; path: string } | null {
  const pathOf = (storage as { existingPathForUser?: (id: string) => string }).existingPathForUser;
  if (typeof pathOf !== 'function') return null;
  const file = pathOf.call(storage, PLATFORM_TRAIL_USER_ID);
  const uid = typeof process.getuid === 'function' ? process.getuid() : null;
  const ownerOf = (p: string): number | null => {
    try { return nodeFs.statSync(p).uid; } catch { return null; }
  };
  const owner = ownerOf(file);
  if (owner != null) return uid != null && uid !== owner ? { otherOwner: owner, path: file } : null;
  let dir = nodePath.dirname(file);
  let dirOwner = ownerOf(dir);
  while (dirOwner == null && nodePath.dirname(dir) !== dir) {
    dir = nodePath.dirname(dir);
    dirOwner = ownerOf(dir);
  }
  return { absent: true, creatable: uid == null || dirOwner === uid };
}

/**
 * For a tool that writes a record in the trail from a shell (bin/admin.js):
 * why this process could not write it, or should not (a message), or null
 * when it can. Besides `trailFileProblem`: an existing file, or the directory
 * that holds it and its journal files, this process cannot write.
 */
export function trailWriteProblem (storage: unknown): string | null {
  const problem = trailFileProblem(storage);
  if (problem != null && 'otherOwner' in problem) return `the trail ${problem.path} belongs to the OS user with uid ${problem.otherOwner}`;
  if (problem != null && !problem.creatable) return 'the trail does not exist yet and its directory belongs to another OS user';
  if (problem != null) return null;
  const pathOf = (storage as { existingPathForUser?: (id: string) => string }).existingPathForUser;
  if (typeof pathOf !== 'function') return null;
  const file = pathOf.call(storage, PLATFORM_TRAIL_USER_ID);
  for (const p of [file, nodePath.dirname(file)]) {
    try {
      nodeFs.accessSync(p, nodeFs.constants.W_OK);
    } catch {
      return `this OS user cannot write ${p}`;
    }
  }
  return null;
}

export type TrailPage = { events: TrailEvent[]; hasMore: boolean; scanLimitReached?: true; scannedToTime?: number };

/**
 * The records of the platform trail, most recent first (validated query):
 * what `system.audit.get` answers, also read by `bin/admin.js audit tail`.
 * `skip` and `limit` count matching records: with a `subject`, `target` or
 * `targetUsername` filter the trail is read in batches and filtered before the page is cut,
 * over at most AUDIT_READ_SCAN_MAX records. When that limit stops the scan
 * before the page is full: `scanLimitReached` and `scannedToTime`, the time of
 * the last record scanned; the next read continues with `toTime` =
 * `scannedToTime` and `skip: 0`. `toTime` is inclusive: records sharing that
 * time come again, the client drops by `id` those it already has.
 * `hasMore`: matching records may follow this page.
 */
export async function readPlatformTrail (storage: TrailStorage, q: TrailQuery): Promise<TrailPage> {
  const query = localStorePrepareQuery({
    streams: q.methodId != null ? [[{ any: ['action-' + q.methodId] }]] : undefined,
    fromTime: q.fromTime ?? null,
    toTime: q.toTime ?? null
  });
  const nameHash = q.targetUsername == null ? null : accountNameHash(q.targetUsername)?.hash;
  if (nameHash === undefined) throw new Error('no key to hash account names on this core');
  const trail = await storage.forUser(PLATFORM_TRAIL_USER_ID);
  const read = async (skip: number, limit: number) => await trail.getEvents({ query, options: localStorePrepareOptions({ sortAscending: false, skip, limit }) });
  const otherKey = q.namedUnderOtherKey;
  const matches = (e: TrailEvent) => (q.subject == null || actedBy(e, q.subject)) && (q.target == null || actedOn(e, q.target)) &&
    (nameHash == null || actedOnName(e, nameHash)) && (otherKey == null || namedUnderOtherKey(e, otherKey));
  if (q.subject == null && q.target == null && nameHash == null && otherKey == null) {
    const rows = await read(q.skip, q.limit + 1);
    return { events: rows.slice(0, q.limit), hasMore: rows.length > q.limit };
  }
  const wanted = q.skip + q.limit + 1;
  const found: TrailEvent[] = [];
  // A record written between two batches shifts the rest down: the next
  // batch reads one record again (never skips one). Kept once.
  const seen = new Set<string>();
  let scanned = 0;
  let ended = false;
  let lastTime: number | undefined;
  while (found.length < wanted && scanned < AUDIT_READ_SCAN_MAX) {
    const size = Math.min(AUDIT_READ_SCAN_BATCH, AUDIT_READ_SCAN_MAX - scanned);
    const batch = await read(scanned, size);
    scanned += batch.length;
    for (const e of batch) {
      if (typeof e.id === 'string') {
        if (seen.has(e.id)) continue;
        seen.add(e.id);
      }
      if (matches(e)) found.push(e);
    }
    if (batch.length > 0 && typeof batch[batch.length - 1].time === 'number') lastTime = batch[batch.length - 1].time;
    if (batch.length < size) { ended = true; break; } // the end of the trail
  }
  const page = found.slice(q.skip, q.skip + q.limit);
  const cut = !ended && found.length < wanted;
  if (!cut) return { events: page, hasMore: found.length > q.skip + q.limit };
  return lastTime != null
    ? { events: page, hasMore: true, scanLimitReached: true, scannedToTime: lastTime }
    : { events: page, hasMore: true, scanLimitReached: true };
}

// ------------------------------------------------------------- reads recorded

/** The record of the trail reads (see the header). */
export const TRAIL_READ_METHOD_ID = 'system.audit.read';
/** One record per subject and filter set in this window, on a core. */
export const TRAIL_READ_WINDOW_MS = 60 * 60 * 1000;
const TRAIL_READ_STATE_PREFIX = 'admin-trail-read/';

type TrailReadFilters = { methodId?: string; subject?: string; target?: string; targetUsername?: string };
type ConfigReader = { get: (key: string) => unknown };
type ExpiringState = {
  setAccessStateIfAbsent: (key: string, value: unknown, expiresAt: number) => Promise<boolean>;
  deleteAccessState: (key: string) => Promise<void>;
};

/** Who reads, for the window: the session (by its hashed token), or the kind of subject. */
function readerOf (subject: AdminSubject | undefined): string {
  if (subject == null) return 'none';
  if ((subject.kind === 'session' || subject.kind === 'setup') && subject.sessionId != null) return subject.kind + ':' + subject.sessionId;
  if (subject.kind === 'token' && subject.tokenId != null) return 'token:' + subject.tokenId;
  return subject.kind;
}

/**
 * The window's state key: a digest of the reader and the filters, keyed with
 * the account-name key when there is one (a name in the filters is never
 * kept in a form a word list can test).
 */
function windowKey (config: ConfigReader, reader: string, filters: TrailReadFilters): string {
  const material = JSON.stringify([reader, filters.methodId ?? null, filters.subject ?? null, filters.target ?? null,
    filters.targetUsername == null ? null : filters.targetUsername.toLowerCase()]);
  let digest: string;
  try {
    digest = createHmac('sha256', ledgerKey(config).key).update('trail-read:' + material).digest('hex');
  } catch {
    digest = createHash('sha256').update('trail-read:' + material).digest('hex');
  }
  const coreId = (config.get('core:id') as string) || 'single';
  return TRAIL_READ_STATE_PREFIX + coreId + '/' + digest;
}

/**
 * Records a read of the platform trail when it is the first of its reader
 * and filter set in the window (see the header). Best-effort: a failure is
 * logged, the read goes on, and the window is released so that the next read
 * of the same reader and filters writes the record.
 */
async function recordTrailRead (config: ConfigReader, context: AdminAuditContext & Record<string, unknown>, filters: TrailReadFilters): Promise<void> {
  const logger = getLogger('system-admin');
  const store = storages.platformDB as unknown as ExpiringState;
  let reservedKey: string | null = null;
  let written = false;
  try {
    const key = windowKey(config, readerOf(context.adminSubject), filters);
    const now = Date.now();
    if (!await store.setAccessStateIfAbsent(key, { at: now }, now + TRAIL_READ_WINDOW_MS)) return;
    reservedKey = key;
    // What the record names: an account of this core by its id, any other
    // `target` value by its keyed hash, a `targetUsername` by its keyed hash.
    const target: AdminTarget = {};
    const query: Record<string, unknown> = {};
    if (filters.methodId != null) query.methodId = filters.methodId;
    if (filters.subject != null) query.subject = filters.subject;
    if (filters.target != null) {
      const users = await getUsersRepository();
      if (await users.getUsernameForUserId(filters.target) != null) {
        target.userId = filters.target;
        query.target = filters.target;
      } else {
        query.targetHash = accountNameHash(filters.target, config)?.hash ?? true;
      }
    }
    if (filters.targetUsername != null) {
      target.username = filters.targetUsername;
      query.username = filters.targetUsername;
    }
    // A copy of the call's context: the call itself stays unrecorded.
    const recordContext = Object.assign(Object.create(Object.getPrototypeOf(context)), context) as AdminAuditContext & Record<string, unknown>;
    recordContext.access = null;
    recordContext.auditIntegrityPayload = undefined;
    await new Promise<void>((resolve) => auditAs('subject')(recordContext, {}, {} as ResultBag, () => resolve()));
    recordContext.originalQuery = scrubAccountNames(query, config);
    // `recordAdminAct` logs its own failure.
    written = await recordAdminAct(recordContext, TRAIL_READ_METHOD_ID, Object.keys(target).length > 0 ? { target } : {});
  } catch (err) {
    logger.error('the record of a platform trail read was not written', err);
  }
  if (reservedKey != null && !written) {
    try {
      await store.deleteAccessState(reservedKey);
    } catch (err) {
      logger.error('the window of an unrecorded platform trail read was not released (reads with these filters stay unrecorded for up to an hour)', err);
    }
  }
}

export default async function (systemAPI: { register: (...args: unknown[]) => void }): Promise<void> {
  const config = await ready();

  systemAPI.register('system.audit.get',
    wrap(async function getPlatformTrail (context: { adminSubject?: AdminSubject }, params: Record<string, unknown>, result: ResultBag) {
      const unknownParams = Object.keys(params).filter((k) => !PARAMS.has(k));
      if (unknownParams.length > 0) return errors.invalidParametersFormat('Unknown parameter(s): ' + unknownParams.join(', ') + '.', { parameters: unknownParams });
      const fromTime = numberParam(params.fromTime);
      const toTime = numberParam(params.toTime);
      if (Number.isNaN(fromTime) || Number.isNaN(toTime)) return errors.invalidParametersFormat('`fromTime` and `toTime` must be times in seconds since the epoch.', { fromTime: params.fromTime, toTime: params.toTime });
      const limit = params.limit == null ? AUDIT_READ_DEFAULT_LIMIT : numberParam(params.limit)!;
      if (!Number.isInteger(limit) || limit < 1 || limit > AUDIT_READ_MAX_LIMIT) return errors.invalidParametersFormat(`\`limit\` must be a whole number from 1 to ${AUDIT_READ_MAX_LIMIT}.`, { limit: params.limit });
      const skip = params.skip == null ? 0 : numberParam(params.skip)!;
      if (!Number.isInteger(skip) || skip < 0 || skip > AUDIT_READ_MAX_SKIP) {
        return errors.invalidParametersFormat(`\`skip\` must be a whole number from 0 to ${AUDIT_READ_MAX_SKIP} (narrow the time range with \`toTime\` to read further).`, { skip: params.skip });
      }
      if (params.methodId != null && (typeof params.methodId !== 'string' || !METHOD_ID_RE.test(params.methodId))) {
        return errors.invalidParametersFormat('`methodId` must be a method id (letters, digits, `.`, `_`, `-`).', { methodId: params.methodId });
      }
      for (const key of ['subject', 'target']) {
        const v = params[key];
        if (v != null && (typeof v !== 'string' || v.length === 0 || v.length > FILTER_MAX)) {
          return errors.invalidParametersFormat(`\`${key}\` must be a text of 1 to ${FILTER_MAX} characters.`, { [key]: v });
        }
      }
      // A username is never echoed: neither its value in an error nor in the answer.
      const targetUsername = params.targetUsername;
      if (targetUsername != null && (typeof targetUsername !== 'string' || targetUsername.length === 0 || targetUsername.length > FILTER_MAX)) {
        return errors.invalidParametersFormat(`\`targetUsername\` must be a text of 1 to ${FILTER_MAX} characters.`);
      }
      // A search by name tells whether an account of that name was acted on:
      // it needs the permission to read accounts too (the route needs `audit:read`).
      if (targetUsername != null && context.adminSubject?.permissions.has(TARGET_USERNAME_PERMISSION) !== true) {
        return errors.forbidden(`Searching the trail by \`targetUsername\` needs the \`${TARGET_USERNAME_PERMISSION}\` permission on this core: search by the account id with \`target\` instead.`,
          { permission: TARGET_USERNAME_PERMISSION });
      }

      const storage = storages.auditStorage;
      if (config.get('audit:active') !== true || !keepsPlatformTrail(storage)) {
        return errors.apiUnavailable('This core keeps no platform trail: audit is off, or its audit storage does not keep the trail.');
      }
      if (typeof targetUsername === 'string' && accountNameHash(targetUsername, config) == null) {
        return errors.apiUnavailable('This core has no key to hash account names (accountErasure.ledger.hmacKey, auth.keyRoot or auth.adminAccessKey): the trail cannot be searched by username.');
      }
      const filters: TrailReadFilters = {
        methodId: typeof params.methodId === 'string' ? params.methodId : undefined,
        subject: typeof params.subject === 'string' ? params.subject : undefined,
        target: typeof params.target === 'string' ? params.target : undefined,
        targetUsername: typeof targetUsername === 'string' ? targetUsername : undefined
      };
      await recordTrailRead(config, context as AdminAuditContext & Record<string, unknown>, filters);
      const page = await readPlatformTrail(storage, { ...filters, fromTime, toTime, limit, skip });
      result.auditEvents = page.events;
      result.limit = limit;
      result.skip = skip;
      result.hasMore = page.hasMore;
      if (page.scanLimitReached === true) {
        result.scanLimitReached = true;
        if (page.scannedToTime != null) result.scannedToTime = page.scannedToTime;
      }
    })
  );
}
