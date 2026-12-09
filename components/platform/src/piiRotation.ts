/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * Pepper rotation of the platform rows of one account (`piiMode: hashed`), for
 * `bin/platform-pii-rotate.js`. A token is one-way: a row is re-derived under
 * the new pepper only from a value held in clear on the account's home core,
 * which the caller gathers (the username, the account's unique fields, the
 * addresses of its emails container, its aliases).
 *
 * Every row the account owns under its outgoing-pepper username token is
 * visited (the engine's `getAllForUser`), not only the fields of the account
 * object, so the rows of several values under one field (a second address,
 * each alias) are re-keyed too:
 *  - a unique row whose value is known in clear: written again with both
 *    tokens under the new pepper, then the old row deleted. A new-pepper row
 *    held by another account is left alone and counted as a conflict (the old
 *    row is kept);
 *  - a third-party sign-in binding (`sso-<provider>`): the subject is not held
 *    in clear anywhere, so the row cannot be re-derived and would never match
 *    a sign-in again; it is deleted. The user links again at the next sign-in
 *    when the provider's address is a proved address of the account; otherwise
 *    that sign-in is refused until the address is added and proved. Rotating
 *    back to the outgoing pepper does not bring a deleted binding back;
 *  - the account's name -> core row is written under the new pepper only when
 *    one exists under the outgoing or the new pepper (`accountRowsFound` tells
 *    the caller beforehand when nothing does: a wrong outgoing pepper);
 *  - any other unique row with no value in clear: moved to the new username
 *    token with its value as is (kept, counted, never deleted);
 *  - an indexed row: moved to the new username token (its value is not hashed).
 * The name -> core rows of the username and of each alias move to their new
 * tokens. Internal rows (fields starting with `_`) are left as they are, as
 * the rename and delete paths of the platform do.
 *
 * New rows are written before old ones are deleted, and a row already moved is
 * no longer listed under the old token: a second run (or one after a crash)
 * finishes what is left and writes nothing more.
 */

import type { PlatformDB } from '../../../storages/interfaces/platformStorage/PlatformDB.ts';

const USERNAME_FIELD = 'username';
const ALIAS_FIELD = 'alias';
const SIGN_IN_BINDING_PREFIX = 'sso-';

type Hasher = { hashFor: (field: string, value: string) => string };

export type RotationDB = Pick<PlatformDB,
  'getAllForUser' | 'getUsersUniqueField' | 'setUserUniqueField' | 'setUserUniqueFieldIfNotExists' |
  'deleteUserUniqueField' | 'setUserIndexedField' | 'deleteUserIndexedField' |
  'getUserCore' | 'setUserCore' | 'deleteUserCore'>;

export interface AccountClearValues {
  username: string;
  /** Unique values held in clear on the home core, as `{ field, value }` (the email addresses included). */
  uniqueValues: Array<{ field: string, value: string }>;
  /** The account's aliases (minted aliases and former usernames). */
  aliases: string[];
}

export interface AccountRotation {
  /** Name -> core row of the username moved (0 or 1). */
  userCore: number;
  /** Name -> core rows of aliases moved. */
  aliasUserCore: number;
  /** Unique rows re-derived (the username's own row and the addresses included), aliases apart. */
  unique: number;
  /** Alias reservations re-derived. */
  aliases: number;
  /** Indexed rows moved. */
  indexed: number;
  /** Sign-in bindings deleted (cannot be re-derived). */
  signInBindings: number;
  /** Unique rows with no value in clear: moved to the new username token as they are. */
  keptAsIs: number;
  /** Re-derived values already held by another account under the new pepper: old row kept. */
  conflicts: number;
  /** No name -> core row for the username under either pepper: none written. */
  userCoreMissing: number;
}

/**
 * Whether the account holds any platform row (its name -> core row, a unique
 * or indexed row) under the outgoing pepper or under the new one. None under
 * either means the outgoing pepper given is not the one the rows were written
 * with (or the account has no row at all): a rotation must not go on.
 */
export async function accountRowsFound (
  db: Pick<PlatformDB, 'getUserCore' | 'getAllForUser'>,
  hashers: { oldHasher: Hasher, newHasher: Hasher },
  username: string
): Promise<boolean> {
  for (const hasher of [hashers.oldHasher, hashers.newHasher]) {
    const owner = hasher.hashFor(USERNAME_FIELD, username);
    if (await db.getUserCore(owner) != null) return true;
    if ((await db.getAllForUser(owner)).some((entry) => entry.username === owner && entry.field != null)) return true;
  }
  return false;
}

/**
 * Rotate the rows of one account from `oldHasher` to `newHasher`. With
 * `dryRun`, reads only and returns what would be done.
 * @param coreId the core the account's username row points at (this core).
 */
export async function rotateAccountRows (
  db: RotationDB,
  hashers: { oldHasher: Hasher, newHasher: Hasher },
  account: AccountClearValues,
  coreId: string,
  dryRun: boolean
): Promise<AccountRotation> {
  const { oldHasher, newHasher } = hashers;
  const counts = emptyRotation();
  const oldOwner = oldHasher.hashFor(USERNAME_FIELD, account.username);
  const newOwner = newHasher.hashFor(USERNAME_FIELD, account.username);
  if (oldOwner === newOwner) return counts;

  // Name -> core rows: the username's (pointing at this core), each alias's
  // (pointing at the core it names). No row under either pepper: none is
  // written (a wrong outgoing pepper would otherwise end in a row under the
  // new one and nothing else).
  const userCore = await moveUserCore(db, oldOwner, newOwner, coreId, dryRun);
  if (userCore === 'moved') counts.userCore++;
  else if (userCore === 'missing') counts.userCoreMissing++;
  for (const alias of new Set(account.aliases)) {
    const from = oldHasher.hashFor(USERNAME_FIELD, alias);
    const aliasCore = await db.getUserCore(from);
    if (aliasCore == null) continue;
    if (await moveUserCore(db, from, newHasher.hashFor(USERNAME_FIELD, alias), aliasCore, dryRun) === 'moved') counts.aliasUserCore++;
  }

  // Outgoing-pepper value token -> new-pepper value token, per field.
  const rederived = new Map<string, string>();
  const known = (field: string, value: string) => {
    if (typeof value !== 'string' || value === '') return;
    rederived.set(field + '\0' + oldHasher.hashFor(field, value), newHasher.hashFor(field, value));
  };
  known(USERNAME_FIELD, account.username);
  for (const { field, value } of account.uniqueValues) known(field, value);
  for (const alias of account.aliases) known(ALIAS_FIELD, alias);

  for (const entry of await db.getAllForUser(oldOwner)) {
    if (entry.username !== oldOwner || entry.field == null || entry.field.startsWith('_')) continue;
    const field = entry.field;
    if (entry.isUnique !== true) {
      if (!dryRun) {
        await db.setUserIndexedField(newOwner, field, entry.value);
        await db.deleteUserIndexedField(oldOwner, field);
      }
      counts.indexed++;
      continue;
    }
    const newValue = rederived.get(field + '\0' + entry.value);
    if (newValue != null) {
      const held = dryRun
        ? isHeldByAnother(await db.getUsersUniqueField(field, newValue), newOwner)
        : !(await db.setUserUniqueFieldIfNotExists(newOwner, field, newValue));
      if (held) {
        counts.conflicts++;
        continue;
      }
      if (!dryRun) await db.deleteUserUniqueField(field, entry.value);
      if (field === ALIAS_FIELD) counts.aliases++;
      else counts.unique++;
    } else if (field.startsWith(SIGN_IN_BINDING_PREFIX)) {
      if (!dryRun) await db.deleteUserUniqueField(field, entry.value);
      counts.signInBindings++;
    } else {
      if (!dryRun) await db.setUserUniqueField(newOwner, field, entry.value);
      counts.keptAsIs++;
    }
  }
  return counts;
}

function isHeldByAnother (owner: string | null, newOwner: string): boolean {
  return owner != null && owner !== newOwner;
}

/**
 * Point `to` at `coreId` and delete `from`. Nothing to do when `from` holds
 * no row and `to` already points at `coreId` (a finished move: 'done'), nor
 * when neither holds a row ('missing': nothing written).
 */
async function moveUserCore (db: RotationDB, from: string, to: string, coreId: string, dryRun: boolean): Promise<'moved' | 'done' | 'missing'> {
  const fromCore = await db.getUserCore(from);
  const toCore = await db.getUserCore(to);
  if (fromCore == null && toCore == null) return 'missing';
  if (fromCore == null && toCore === coreId) return 'done';
  if (!dryRun) {
    if (toCore !== coreId) await db.setUserCore(to, coreId);
    if (fromCore != null) await db.deleteUserCore(from);
  }
  return 'moved';
}

/** Sum of the per-account counts. */
export function addRotations (total: AccountRotation, one: AccountRotation): AccountRotation {
  for (const key of Object.keys(total) as Array<keyof AccountRotation>) total[key] += one[key];
  return total;
}

/** An empty count. */
export function emptyRotation (): AccountRotation {
  return { userCore: 0, aliasUserCore: 0, unique: 0, aliases: 0, indexed: 0, signInBindings: 0, keptAsIs: 0, conflicts: 0, userCoreMissing: 0 };
}
