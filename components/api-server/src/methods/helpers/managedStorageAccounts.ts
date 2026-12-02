/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import timestamp from 'unix-timestamp';
import { fromCallback, ApiEndpoint } from 'utils';
import { getStorageLayer } from 'storage';
import * as storages from 'storages';
import { getConfigSync } from '@pryv/boiler';
import { getUsersRepository } from 'business/src/users/index.ts';
import { composeWireAccess } from 'business/src/accesses/refs.ts';
import { findRoot, newRootRow, isReservedName, isPlatformAccess, ROOT_NAME } from 'business/src/accesses/platformAccess.ts';
import { reindexAccessNonFatal } from 'platform/src/accessIndex.ts';
import { deleteAccessChain } from './accessDeletion.ts';

/**
 * The managed store, account by account, for the platform owner: whether an
 * account is enabled (holds a root access), its root minted (or the existing
 * one answered) and deleted, and how much it holds there. Shared by the
 * `/system/admin/managed-storage/accounts/*` methods and `bin/admin.js`.
 *
 * Accounts of this core only: the managed data and the platform accesses
 * live on the account's core.
 */

export type ManagedAccount = { id: string; username: string };
export type RootAnswer = { id: string; token: string; apiEndpoint: string };

type NodeCallback = (err: Error | null, result?: unknown) => void;
/** The fields of an access row read here (the row is handed on whole). */
type Row = { id: string; token: string; type?: string; name?: string; deviceName?: string | null; alias?: string | null; deleted?: unknown; clientData?: unknown; createdBy?: string };
type ManagedStoreCounts = { countUserData: (userId: string) => Promise<{ streams: number; events: number }> };

const FIND_OPTIONS = { projection: { calls: 0 } };

/** Whether this core serves the managed store: `managedStorage.active`, and the store mounted at boot. */
export function managedStoreMounted (): boolean {
  return getConfigSync().get('managedStorage:active') === true && storages.managedStore != null;
}

/** The account of this core with this username (lower-cased), or null (unknown here, or of another core). */
export async function localAccount (username: unknown): Promise<ManagedAccount | null> {
  if (typeof username !== 'string' || username.length === 0 || username.length > 100) return null;
  const name = username.toLowerCase();
  const usersRepository = await getUsersRepository();
  let id: string | null = null;
  try {
    id = (await usersRepository.getUserIdForUsername(name)) ?? null;
  } catch {
    id = null;
  }
  return id == null ? null : { id, username: name };
}

async function accessRows (account: ManagedAccount): Promise<Row[]> {
  const storageLayer = await getStorageLayer();
  return (await fromCallback((cb: NodeCallback) => storageLayer.accesses.find(account, {}, FIND_OPTIONS, cb)) ?? []) as Row[];
}

/**
 * The root's answer carries its apiEndpoint, built from `service.api`: a
 * process without it (a tool not loading the service information) cannot
 * answer a root. Raised before anything is written.
 */
export class ServiceApiMissingError extends Error {
  constructor () {
    super('`service.api` is not set in this configuration (neither from `serviceInfoUrl` nor derived from `dnsLess.publicUrl`, ' +
      'or `core.url` and `dns.domain`): the apiEndpoint of the root access cannot be built. Nothing was created.');
    this.name = 'ServiceApiMissingError';
  }
}

function serviceApiFormat (): string {
  const format = getConfigSync().get('service:api');
  if (typeof format !== 'string' || format.length === 0) throw new ServiceApiMissingError();
  return format;
}

function answerOf (row: Row, username: string, apiFormat: string): RootAnswer {
  const wire = composeWireAccess(row as never) as { id: string; token: string; alias?: string | null };
  return { id: wire.id, token: wire.token, apiEndpoint: ApiEndpoint.buildForAccess(wire, username, apiFormat) };
}

/** The account's status: enabled (it holds a root access) and what its managed store holds. */
export async function accountStatus (account: ManagedAccount): Promise<{ enabled: boolean; userId: string; streams: number; events: number }> {
  const root = findRoot(await accessRows(account));
  const counts = await (storages.managedStore as ManagedStoreCounts).countUserData(account.id);
  return { enabled: root != null, userId: account.id, streams: counts.streams, events: counts.events };
}

/**
 * The root cannot be minted: a live access of the account that is no
 * platform access holds the root's name (`platform:root`, type `app`, no
 * device name), the slot of the storage's unique index. Such an access was
 * created before the `platform:` names were reserved.
 */
export class RootNameTakenError extends Error {
  accessId: string;
  constructor (accessId: string) {
    super('the account holds an access named "' + ROOT_NAME + '" (id ' + accessId + ') that is not a platform access, created before ' +
      'the "platform:" names were reserved: it holds the root\'s name. Delete or rename that access, then mint the root.');
    this.name = 'RootNameTakenError';
    this.accessId = accessId;
  }
}

/** A live access holding the root's slot in the unique (name, type, deviceName) index without being the root. */
function rootNameHolder (rows: Row[]): Row | null {
  return rows.find((r) => r.deleted == null && r.name === ROOT_NAME && r.type === 'app' && (r.deviceName ?? null) == null &&
    !isPlatformAccess(r as never)) ?? null;
}

/**
 * Live accesses of the account named `platform:...` (any letter case) that
 * are no platform accesses: names reserved since, held by accesses created
 * before. `blocksRoot` for the one holding the root's name (see
 * `RootNameTakenError`).
 */
export async function reservedNameHolders (account: ManagedAccount): Promise<Array<{ id: string; name: string; blocksRoot: boolean }>> {
  const rows = await accessRows(account);
  const blocker = rootNameHolder(rows);
  return rows
    .filter((r) => r.deleted == null && isReservedName(r.name) && !isPlatformAccess(r as never))
    .map((r) => ({ id: r.id, name: r.name as string, blocksRoot: r === blocker }));
}

/**
 * The account's root access: the existing one, or a new one (`created`).
 * Two concurrent calls create one root: the loser of the insert answers the
 * winner's. Throws `RootNameTakenError` when an access that is no platform
 * access holds the root's name, `ServiceApiMissingError` (before anything is
 * written) when the apiEndpoint cannot be built.
 */
export async function createOrGetRoot (account: ManagedAccount): Promise<{ created: boolean; access: RootAnswer }> {
  const apiFormat = serviceApiFormat();
  const rows = await accessRows(account);
  const existing = findRoot(rows);
  if (existing != null) return { created: false, access: answerOf(existing, account.username, apiFormat) };
  const holder = rootNameHolder(rows);
  if (holder != null) throw new RootNameTakenError(holder.id);
  const storageLayer = await getStorageLayer();
  let inserted: Row;
  try {
    const row = newRootRow(storageLayer.accesses.generateToken(), timestamp.now());
    inserted = await fromCallback((cb: NodeCallback) => storageLayer.accesses.insertOne(account, row, cb)) as Row;
  } catch (err) {
    const after = await accessRows(account);
    const raced = findRoot(after);
    if (raced != null) return { created: false, access: answerOf(raced, account.username, apiFormat) };
    const taken = rootNameHolder(after);
    if (taken != null) throw new RootNameTakenError(taken.id);
    throw err;
  }
  await reindexAccessNonFatal(account.username, inserted as never);
  return { created: true, access: answerOf(inserted, account.username, apiFormat) };
}

/**
 * Deletes the account's root access and every access it created (its
 * children); the managed data stays. Null when the account holds no root.
 */
export async function deleteRoot (account: ManagedAccount): Promise<{ accessDeletion: { id: string }; relatedDeletions: Array<{ id: string }> } | null> {
  const root = findRoot(await accessRows(account));
  if (root == null) return null;
  const outcome = await deleteAccessChain(account, { id: root.id, accessToDelete: root as never });
  return { accessDeletion: { id: root.id }, relatedDeletions: outcome.relatedDeletions as Array<{ id: string }> };
}
