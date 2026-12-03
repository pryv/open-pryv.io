/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * Multiple emails, one change of the primary at a time per account.
 */

import { randomBytes } from 'node:crypto';
import * as storages from 'storages';
import { factory as errors } from 'errors';
import { getLogger } from '@pryv/boiler';

type LockStore = {
  setAccessStateIfAbsent (key: string, value: unknown, expiresAt: number): Promise<boolean>;
  extendAccessStateIfValue (key: string, value: string, expiresAt: number): Promise<boolean>;
  deleteAccessStateIfValue (key: string, value: string): Promise<boolean>;
};

/** A lock not given back (a process that ended) is free again after this. */
const TTL_MS = 30_000;
/** The holder pushes that end away this often, while its work runs. */
const RENEW_EVERY_MS = 5_000;
/** No write starts with less than this left (renewals failing, or a stalled process). */
const MARGIN_MS = 10_000;
/** How long a change waits for the one in progress before it is refused. */
const WAIT_MS = 10_000;
const FIRST_RETRY_MS = 50;
const MAX_RETRY_MS = 500;

function getStore (): LockStore | null {
  const db = storages.platformDB as LockStore | undefined;
  return (db != null && typeof db.setAccessStateIfAbsent === 'function') ? db : null;
}

function refused (): Error {
  return errors.tooManyRequests('Another change of the emails of this account is in progress, please try again.', 5);
}

/**
 * Run `work` while no other change of which address is primary is in progress
 * on the account (platform-store lock, across the workers): the promotion of a
 * proved address, `setPrimary`, `account.update { email }`, `remove` (which
 * refuses the primary), the stamping of an address just proved, and the seeding
 * of the container of an account that predates it. Each reads the state it
 * decides on inside `work`. Not reentrant.
 *
 * A change that waited too long is refused (429). Each retry is a platform
 * write, hence the growing delay. The lock names its holder: only that one
 * renews it, while `work` runs, and gives it back. `work` calls `assertHeld`
 * before its writes: it throws (429) when the lock is lost or about to end.
 * Without a platform store the work runs unlocked (as the send throttle fails
 * open).
 */
async function withPrimaryLock<T> (userId: string, work: (assertHeld: () => void) => Promise<T>): Promise<T> {
  const db = getStore();
  if (db == null) return await work(() => {});
  const key = 'email-promote/' + userId;
  const owner = randomBytes(16).toString('base64url');

  const giveUpAt = Date.now() + WAIT_MS;
  let delay = FIRST_RETRY_MS;
  let heldUntil = Date.now() + TTL_MS;
  while (!(await db.setAccessStateIfAbsent(key, owner, heldUntil))) {
    const left = giveUpAt - Date.now();
    if (left <= 0) throw refused();
    const wait = Math.min(left, delay * (0.5 + Math.random() / 2));
    await new Promise((resolve) => setTimeout(resolve, wait));
    delay = Math.min(delay * 2, MAX_RETRY_MS);
    heldUntil = Date.now() + TTL_MS;
  }

  let lost = false;
  const warn = (what: string, err: unknown) => getLogger('business:emails:lock').warn(
    what + ' of account ' + userId, err instanceof Error ? err.message : String(err));
  const renew = async () => {
    const until = Date.now() + TTL_MS;
    try {
      if (await db.extendAccessStateIfValue(key, owner, until)) heldUntil = until;
      else lost = true;
    } catch (err) {
      warn('failed to renew the email lock', err); // tried again, until the margin is reached
    }
  };
  const renewal = setInterval(renew, RENEW_EVERY_MS);
  renewal.unref();
  try {
    return await work(() => {
      if (lost || Date.now() > heldUntil - MARGIN_MS) throw refused();
    });
  } finally {
    clearInterval(renewal);
    // A failed release must not hide what the work did: the lock ends by itself.
    try {
      await db.deleteAccessStateIfValue(key, owner);
    } catch (err) {
      warn('failed to release the email lock', err);
    }
  }
}

export { withPrimaryLock };
