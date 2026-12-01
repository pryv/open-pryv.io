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
import { findRoot, newRootRow } from 'business/src/accesses/platformAccess.ts';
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
type Row = { id: string; token: string; type?: string; alias?: string | null; deleted?: unknown; clientData?: unknown; createdBy?: string };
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

function answerOf (row: Row, username: string): RootAnswer {
  const wire = composeWireAccess(row as never) as { id: string; token: string; alias?: string | null };
  return { id: wire.id, token: wire.token, apiEndpoint: ApiEndpoint.buildForAccess(wire, username) };
}

/** The account's status: enabled (it holds a root access) and what its managed store holds. */
export async function accountStatus (account: ManagedAccount): Promise<{ enabled: boolean; userId: string; streams: number; events: number }> {
  const root = findRoot(await accessRows(account));
  const counts = await (storages.managedStore as ManagedStoreCounts).countUserData(account.id);
  return { enabled: root != null, userId: account.id, streams: counts.streams, events: counts.events };
}

/**
 * The account's root access: the existing one, or a new one (`created`).
 * Two concurrent calls create one root: the loser of the insert answers the
 * winner's.
 */
export async function createOrGetRoot (account: ManagedAccount): Promise<{ created: boolean; access: RootAnswer }> {
  const existing = findRoot(await accessRows(account));
  if (existing != null) return { created: false, access: answerOf(existing, account.username) };
  const storageLayer = await getStorageLayer();
  let inserted: Row;
  try {
    const row = newRootRow(storageLayer.accesses.generateToken(), timestamp.now());
    inserted = await fromCallback((cb: NodeCallback) => storageLayer.accesses.insertOne(account, row, cb)) as Row;
  } catch (err) {
    const raced = findRoot(await accessRows(account));
    if (raced != null) return { created: false, access: answerOf(raced, account.username) };
    throw err;
  }
  await reindexAccessNonFatal(account.username, inserted as never);
  return { created: true, access: answerOf(inserted, account.username) };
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
