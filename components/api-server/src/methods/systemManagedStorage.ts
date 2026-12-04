/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import type { ResultBag } from './_types.ts';
import { auditAs, inActorTrail, setAuditDetails, wrap } from './helpers/adminAudit.ts';
import type { AdminAuditContext } from './helpers/adminAudit.ts';
import { managedStoreMounted, localAccount, accountStatus, createOrGetRoot, deleteRoot, RootNameTakenError, ServiceApiMissingError } from './helpers/managedStorageAccounts.ts';
import type { ManagedAccount } from './helpers/managedStorageAccounts.ts';
import { managedStorage, retainedOf, viewOf, listRetainedRecords, retainedStreams, retainedEvents, inStoreStreamId, isUserIdForm } from './helpers/managedStorageRetained.ts';
import type { RetentionRecord, RetainedEventsQuery } from 'storages/interfaces/managedStorage/ManagedStorage.ts';
import { ledgerKey, usernameHash } from 'business/src/erasureLedger/index.ts';
import { getConfigSync } from '@pryv/boiler';
import { factory as errors } from 'errors';

/**
 * Methods of the managed store, account side (routes in
 * routes/system-admin-managed-storage.ts, entries in
 * routes/systemRoutes/managedStorage.ts, method ids declared in
 * audit/src/apiMethods/managedStorage.ts):
 *
 *   system.managedStorage.getAccount   managedStorage:read    `{ enabled, userId, streams, events }`
 *   system.managedStorage.createRoot   managedStorage:write   the account's root access (created, or the existing one)
 *   system.managedStorage.deleteRoot   managedStorage:write   the root and its children deleted; the data stays
 *
 * Retained data (the managed data of erased accounts, kept on this core):
 *
 *   system.managedStorage.listRetained        managedStorage:read    `{ retained: [view], total }` (oldest erasure first; `limit`, `skip`)
 *   system.managedStorage.lookupRetained      managedStorage:read    by `userId`, or `username` (the ledger's keyed hash): `{ retained: [view] }`
 *   system.managedStorage.getRetainedStreams  managedStorage:read    `{ streams }` (the tree, trashed included)
 *   system.managedStorage.getRetainedEvents   managedStorage:read    `{ events }` (any state but deleted)
 *   system.managedStorage.deleteRetained      managedStorage:delete  purges the data and its record
 *
 * A view is `{ userId, deletedAt, retainedAt, coreId, usernameHash,
 * usernameHashKeyId, origin, deletedAtSource, streams, events }` (counts of
 * live streams and events; `origin` `orphan` and `deletedAtSource` `ledger` |
 * `adoption` for data adopted by the orphan pass, both null otherwise).
 * An id that is a live account of this core is never retained data (an
 * account restored over data retained under its id): 404, as an unknown id.
 *
 * `managedStorage:write` and `managedStorage:delete` need a recent second
 * factor from an administrator session (the /system gate checks it). Every
 * call is recorded in the platform trail with the account (its id and the
 * keyed hash of its name), never a token nor event content. An account of
 * another core, an unknown one, and every call while this core does not
 * mount the managed store answer 404, as the other account routes
 * (DELETE /system/users/:username) do.
 */

/** Page sizes (default and most) of the listing and of the events read. */
const DEFAULT_LIMIT = 200;
const MAX_LIST_LIMIT = 1000;
const DEFAULT_EVENTS_LIMIT = 1000;
const MAX_EVENTS_LIMIT = 10000;
const EVENTS_PARAMS = ['userId', 'streams', 'types', 'fromTime', 'toTime', 'limit', 'skip', 'sortAscending'];

type Context = AdminAuditContext;

export default async function (systemAPI: { register: (...args: unknown[]) => void }): Promise<void> {
  /** The account the call names, recorded as the act's target; or the refusal. */
  async function accountOf (context: Context, params: Record<string, unknown>): Promise<ManagedAccount | Error> {
    const extra = Object.keys(params).filter((k) => k !== 'username');
    if (extra.length > 0) return errors.invalidParametersFormat('Unknown parameter(s): ' + extra.join(', ') + '.', { parameters: extra });
    if (!managedStoreMounted()) return errors.unknownResource();
    const username = typeof params.username === 'string' && params.username.length <= 256 ? params.username : undefined;
    const account = await localAccount(username);
    if (account == null) {
      if (username != null) setAuditDetails(context, { target: { username } }, { lookUpAccount: false });
      return errors.unknownResource('user', username);
    }
    setAuditDetails(context, { target: { userId: account.id, username: account.username } }, { lookUpAccount: false });
    return account;
  }

  systemAPI.register('system.managedStorage.getAccount',
    auditAs('subject'),
    wrap(async (context: Context, params, result: ResultBag) => {
      const account = await accountOf(context, params);
      if (account instanceof Error) return account;
      Object.assign(result, await accountStatus(account));
    }));

  systemAPI.register('system.managedStorage.createRoot',
    auditAs('subject'),
    wrap(async (context: Context, params, result: ResultBag) => {
      const account = await accountOf(context, params);
      if (account instanceof Error) return account;
      let minted;
      try {
        minted = await createOrGetRoot(account);
      } catch (err) {
        // An access the holder made before the name was reserved: the caller
        // is an administrator, naming it tells the holder nothing.
        if (err instanceof RootNameTakenError) return errors.invalidOperation(err.message, { accessId: err.accessId });
        // A core without `service.api`: refused before anything is written.
        if (err instanceof ServiceApiMissingError) return errors.invalidOperation(err.message);
        throw err;
      }
      const { created, access } = minted;
      setAuditDetails(context, { diff: { created }, result: { accessId: access.id } });
      result.userId = account.id;
      result.access = access;
    }),
    inActorTrail());

  systemAPI.register('system.managedStorage.deleteRoot',
    auditAs('subject'),
    wrap(async (context: Context, params, result: ResultBag) => {
      const account = await accountOf(context, params);
      if (account instanceof Error) return account;
      const deleted = await deleteRoot(account);
      if (deleted == null) return errors.unknownResource('root access');
      setAuditDetails(context, { result: { accessId: deleted.accessDeletion.id, related: deleted.relatedDeletions.map((r) => r.id) } });
      result.userId = account.id;
      result.accessDeletion = deleted.accessDeletion;
      result.relatedDeletions = deleted.relatedDeletions;
    }),
    inActorTrail());

  // ------------------------------------------------------------ retained data

  /** Refuses unknown parameters, and every call while the store is not mounted (404). */
  function checkCall (params: Record<string, unknown>, allowed: string[]): Error | null {
    const extra = Object.keys(params).filter((k) => !allowed.includes(k));
    if (extra.length > 0) return errors.invalidParametersFormat('Unknown parameter(s): ' + extra.join(', ') + '.', { parameters: extra });
    if (!managedStoreMounted()) return errors.unknownResource();
    return null;
  }

  /** The record the call names by `userId`, recorded as the act's target; or the refusal (404). */
  async function recordOf (context: Context, params: Record<string, unknown>, allowed: string[]): Promise<RetentionRecord | Error> {
    const refused = checkCall(params, allowed);
    if (refused != null) return refused;
    const userId = params.userId;
    if (isUserIdForm(userId)) setAuditDetails(context, { target: { userId } }, { lookUpAccount: false });
    const record = await retainedOf(userId);
    if (record == null) return errors.unknownResource('retained data', isUserIdForm(userId) ? userId : undefined);
    if (typeof record.usernameHash === 'string') setAuditDetails(context, { target: { userId: record.userId, usernameHash: record.usernameHash } }, { lookUpAccount: false });
    return record;
  }

  systemAPI.register('system.managedStorage.listRetained',
    auditAs('subject'),
    wrap(async (_context: Context, params, result: ResultBag) => {
      const refused = checkCall(params, ['limit', 'skip']);
      if (refused != null) return refused;
      const limit = params.limit == null ? DEFAULT_LIMIT : Number(params.limit);
      if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIST_LIMIT) return errors.invalidParametersFormat(`\`limit\` must be a whole number from 1 to ${MAX_LIST_LIMIT}.`, { limit: params.limit });
      const skip = params.skip == null ? 0 : Number(params.skip);
      if (!Number.isInteger(skip) || skip < 0) return errors.invalidParametersFormat('`skip` must be a whole number >= 0.', { skip: params.skip });
      const records = await listRetainedRecords();
      const page = records.slice(skip, skip + limit);
      const retained = [];
      for (const record of page) retained.push(await viewOf(record));
      result.retained = retained;
      result.total = records.length;
    }),
    inActorTrail());

  systemAPI.register('system.managedStorage.lookupRetained',
    auditAs('subject'),
    wrap(async (context: Context, params, result: ResultBag) => {
      const refused = checkCall(params, ['userId', 'username']);
      if (refused != null) return refused;
      const byId = typeof params.userId === 'string' && params.userId.length > 0;
      const byName = typeof params.username === 'string' && params.username.length > 0 && params.username.length <= 256;
      if (byId === byName) return errors.invalidParametersFormat('Give exactly one of `userId` or `username` (a non-empty string).');
      let records: RetentionRecord[];
      if (byId) {
        const record = await retainedOf(params.userId);
        if (isUserIdForm(params.userId)) setAuditDetails(context, { target: { userId: params.userId } }, { lookUpAccount: false });
        records = record == null ? [] : [record];
      } else {
        // The name is matched by the ledger's keyed hash, under the current key only.
        let key;
        try {
          key = ledgerKey(getConfigSync());
        } catch (err) {
          return errors.invalidOperation('Retained data cannot be looked up by username on this core: ' + (err as Error).message + '. Look it up by `userId`.');
        }
        const hash = usernameHash(key, params.username as string);
        setAuditDetails(context, { target: { usernameHash: hash } }, { lookUpAccount: false });
        records = (await listRetainedRecords()).filter((r) => r.usernameHash === hash && r.usernameHashKeyId === key.keyId);
      }
      if (records.length === 0) return errors.unknownResource('retained data');
      const retained = [];
      for (const record of records) retained.push(await viewOf(record));
      result.retained = retained;
    }),
    inActorTrail());

  systemAPI.register('system.managedStorage.getRetainedStreams',
    auditAs('subject'),
    wrap(async (context: Context, params, result: ResultBag) => {
      const record = await recordOf(context, params, ['userId']);
      if (record instanceof Error) return record;
      result.streams = await retainedStreams(record.userId);
    }),
    inActorTrail());

  systemAPI.register('system.managedStorage.getRetainedEvents',
    auditAs('subject'),
    wrap(async (context: Context, params, result: ResultBag) => {
      const refused = checkCall(params, EVENTS_PARAMS);
      if (refused != null) return refused;
      const query = eventsQueryOf(params);
      if (query instanceof Error) return query;
      const record = await recordOf(context, params, EVENTS_PARAMS);
      if (record instanceof Error) return record;
      result.events = await retainedEvents(record.userId, query);
    }),
    inActorTrail());

  systemAPI.register('system.managedStorage.deleteRetained',
    auditAs('subject'),
    wrap(async (context: Context, params, result: ResultBag) => {
      const record = await recordOf(context, params, ['userId']);
      if (record instanceof Error) return record;
      const view = await viewOf(record);
      await managedStorage().purgeUser(record.userId);
      setAuditDetails(context, { result: { deletedAt: record.deletedAt, streams: view.streams, events: view.events } });
      result.retainedDeletion = { userId: record.userId };
    }),
    inActorTrail());
}

/** A list parameter: an array, a JSON array in a string (query string), or one value. */
function listParam (value: unknown): unknown[] | null {
  if (value == null) return null;
  if (Array.isArray(value)) return value;
  if (typeof value === 'string' && value.trim().startsWith('[')) {
    try {
      const parsed = JSON.parse(value);
      return Array.isArray(parsed) ? parsed : [value];
    } catch {
      return [value];
    }
  }
  return [value];
}

function numberParam (value: unknown): number | null | undefined {
  if (value == null) return null;
  const n = typeof value === 'number' ? value : (typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN);
  return Number.isFinite(n) ? n : undefined;
}

/** The store query of a retained-events read (stream ids given as the API shows them), or the refusal. */
function eventsQueryOf (params: Record<string, unknown>): RetainedEventsQuery | Error {
  const query: RetainedEventsQuery = {};
  const streams = listParam(params.streams);
  if (streams != null) {
    const ids: string[] = [];
    for (const s of streams) {
      const id = typeof s === 'string' ? inStoreStreamId(s) : null;
      if (id == null) return errors.invalidParametersFormat('`streams` must list stream ids of the managed store (`:_managed:...`).', { streams: params.streams });
      ids.push(id);
    }
    // The store root among them: the whole store, no stream filter.
    if (ids.length > 0 && !ids.includes('*')) query.streams = ids;
  }
  const types = listParam(params.types);
  if (types != null) {
    if (!types.every((t) => typeof t === 'string' && t.length > 0 && t.length <= 300)) return errors.invalidParametersFormat('`types` must list event types.', { types: params.types });
    query.types = types as string[];
  }
  for (const key of ['fromTime', 'toTime'] as const) {
    const n = numberParam(params[key]);
    if (n === undefined) return errors.invalidParametersFormat(`\`${key}\` must be a time in seconds since the epoch.`, { [key]: params[key] });
    if (n != null) query[key] = n;
  }
  const limit = numberParam(params.limit);
  if (limit === undefined || (limit != null && (!Number.isInteger(limit) || limit < 1 || limit > MAX_EVENTS_LIMIT))) {
    return errors.invalidParametersFormat(`\`limit\` must be a whole number from 1 to ${MAX_EVENTS_LIMIT}.`, { limit: params.limit });
  }
  query.limit = limit ?? DEFAULT_EVENTS_LIMIT;
  const skip = numberParam(params.skip);
  if (skip === undefined || (skip != null && (!Number.isInteger(skip) || skip < 0))) return errors.invalidParametersFormat('`skip` must be a whole number >= 0.', { skip: params.skip });
  if (skip != null) query.skip = skip;
  if (params.sortAscending != null) {
    if (params.sortAscending !== true && params.sortAscending !== false && params.sortAscending !== 'true' && params.sortAscending !== 'false') {
      return errors.invalidParametersFormat('`sortAscending` must be true or false.', { sortAscending: params.sortAscending });
    }
    query.sortAscending = params.sortAscending === true || params.sortAscending === 'true';
  }
  return query;
}
