/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * The walks of `bin/keys.js rekey-envelopes` over the stored envelopes of
 * this core's accounts: the account-transfer identities (account field
 * `autoDeletionTransferIdentity`, `walkTransferIdentities`) and the TOTP
 * secrets (`profile` item `private`, field `data.mfa.totp.secret`):
 * each envelope is tried under the key in effect, then the previous one; one
 * under the previous key is opened and sealed again under the key in effect
 * in this process (the clear secret never leaves it), the new envelope is
 * opened again before anything is written, and the write is conditional on
 * the stored envelope (a re-enrolment or another change meanwhile is kept).
 * Only that one field is set: the replay guard and the recovery codes are
 * left as they are. The walk is stateless: a row already under the key in
 * effect is skipped, so an interrupted run is simply run again.
 *
 * No key, envelope nor clear secret is returned: counts, and the ids of the
 * accounts whose envelope opens under neither key.
 */

import { timingSafeEqual } from 'node:crypto';
import { decrypt, encrypt } from '../acme/AtRestEncryption.ts';
import { IDENTITY_FIELD, identityContext } from '../autoDeletion/state.ts';

type Cb<T> = (err: Error | null, result?: T) => void;
type UserRef = { id: string; username?: string };

/** The profile storage calls the walk uses (both engines have them). */
export type TotpProfileStorage = {
  findOne (user: UserRef, query: { id: string }, options: null, cb: Cb<unknown>): void;
  compareAndSetJson (user: UserRef, query: { id: string }, guards: Array<{ path: string[]; eq?: string }>, sets: Array<{ path: string[]; value: unknown }>, cb: Cb<boolean>): void;
};

export const TOTP_PROFILE_ID = 'private';
export const TOTP_SECRET_PATH = ['data', 'mfa', 'totp', 'secret'];

export type EnvelopeClass = 'current' | 'previous' | 'neither';

/** Under which key an envelope is: the key in effect, the previous one, or neither. */
export function classifyEnvelope (envelope: string, keys: { current: Buffer; previous: Buffer | null }, context: string = ''): EnvelopeClass {
  try {
    decrypt(envelope, keys.current, context);
    return 'current';
  } catch { /* not under the key in effect */ }
  if (keys.previous != null) {
    try {
      decrypt(envelope, keys.previous, context);
      return 'previous';
    } catch { /* under neither */ }
  }
  return 'neither';
}

/**
 * The envelope `envelope` (under `from`) sealed again under `to`, after
 * checking that the new one opens under `to` to the same clear value; throws
 * when `envelope` does not open under `from` or the check fails (nothing is
 * then to be written). `seal` (tests) replaces the sealing.
 */
export function resealEnvelope (envelope: string, from: Buffer, to: Buffer, context: string = '', seal: SealFn = encrypt): string {
  const clear = decrypt(envelope, from, context);
  let back: Buffer | null = null;
  try {
    const next = seal(clear, to, context);
    back = decrypt(next, to, context);
    if (back.length !== clear.length || !timingSafeEqual(back, clear)) throw new Error('the re-sealed envelope does not open to the same value');
    return next;
  } finally {
    clear.fill(0);
    back?.fill(0);
  }
}

/** The sealing of `resealEnvelope` (`encrypt`; replaced in tests). */
export type SealFn = (clear: Buffer, key: Buffer, context: string) => string;

export type EnvelopeWalkResult = {
  /** Accounts read. */
  accounts: number;
  /** Envelopes found under the key in effect (not written). */
  current: number;
  /** Envelopes found under the previous key (in a count: left to re-seal). */
  previous: number;
  /** Envelopes sealed again and written (0 in a count or a dry run). */
  resealed: number;
  /** Envelopes that changed between the read and the write (kept as the core wrote them). */
  changedMeanwhile: number;
  /** Accounts whose envelope opens under neither key (ids only). */
  unopened: string[];
  /** Accounts that could not be read or written (ids and errors, never a value). */
  failed: Array<{ userId: string; error: string }>;
  /** Accounts not read because the walk was stopped (`stopAfter`). */
  stopped: boolean;
};

function secretOf (item: unknown): string | null {
  const totp = (item as { data?: { mfa?: { totp?: { secret?: unknown } } } } | null)?.data?.mfa?.totp;
  return typeof totp?.secret === 'string' && totp.secret.length > 0 ? totp.secret : null;
}

function call<T> (fn: (cb: Cb<T>) => void): Promise<T> {
  return new Promise((resolve, reject) => fn((err, res) => err != null ? reject(err) : resolve(res as T)));
}

/**
 * Walks the TOTP secrets of `users`. `mode`: `count` reads only (`previous`
 * counts the envelopes left); `dry-run` also re-seals in memory, writes
 * nothing; `run` writes each re-sealed envelope with a compare-and-set on the
 * stored one. `beforeWrite` (tests) runs between the read and the write of a
 * row; `stopAfter` (tests) stops after that many accounts; `seal` (tests)
 * replaces the sealing of `resealEnvelope`.
 */
export async function walkTotpSecrets (opts: {
  profileStorage: TotpProfileStorage;
  users: UserRef[];
  keys: { current: Buffer; previous: Buffer | null };
  mode: 'count' | 'dry-run' | 'run';
  onProgress?: (accounts: number) => void;
  beforeWrite?: (user: UserRef) => Promise<void>;
  stopAfter?: number;
  seal?: SealFn;
}): Promise<EnvelopeWalkResult> {
  const { profileStorage, keys, mode } = opts;
  const res: EnvelopeWalkResult = { accounts: 0, current: 0, previous: 0, resealed: 0, changedMeanwhile: 0, unopened: [], failed: [], stopped: false };
  const read = async (user: UserRef): Promise<string | null> =>
    secretOf(await call((cb: Cb<unknown>) => profileStorage.findOne(user, { id: TOTP_PROFILE_ID }, null, cb)));
  for (const user of opts.users) {
    if (opts.stopAfter != null && res.accounts >= opts.stopAfter) {
      res.stopped = true;
      break;
    }
    res.accounts++;
    if (opts.onProgress != null && res.accounts % 1000 === 0) opts.onProgress(res.accounts);
    try {
      const envelope = await read(user);
      if (envelope == null) continue;
      const cls = classifyEnvelope(envelope, keys);
      if (cls === 'current') { res.current++; continue; }
      if (cls === 'neither') { res.unopened.push(user.id); continue; }
      if (mode === 'count') { res.previous++; continue; }
      const next = resealEnvelope(envelope, keys.previous as Buffer, keys.current, '', opts.seal);
      if (mode === 'dry-run') { res.previous++; continue; }
      if (opts.beforeWrite != null) await opts.beforeWrite(user);
      const written = await call((cb: Cb<boolean>) => profileStorage.compareAndSetJson(user, { id: TOTP_PROFILE_ID },
        [{ path: TOTP_SECRET_PATH, eq: envelope }], [{ path: TOTP_SECRET_PATH, value: next }], cb));
      if (written) {
        res.resealed++;
        continue;
      }
      // The row changed meanwhile: written by the core (under the key in effect), or gone. Read it once more.
      res.changedMeanwhile++;
      const again = await read(user);
      if (again == null) continue;
      const clsAgain = classifyEnvelope(again, keys);
      if (clsAgain === 'current') res.current++;
      else if (clsAgain === 'previous') res.previous++;
      else res.unopened.push(user.id);
    } catch (err) {
      res.failed.push({ userId: user.id, error: (err as Error)?.message ?? String(err) });
    }
  }
  return res;
}

/** The account storage calls the identity walk uses (both engines have them). */
export type IdentityAccountStorage = {
  getAccountField (userId: string, field: string): Promise<unknown>;
  rewriteAccountFieldValue (userId: string, field: string, expected: unknown, next: unknown): Promise<boolean>;
};

/**
 * Walks the account-transfer identities of `users` (account field
 * `autoDeletionTransferIdentity`, an envelope bound to the account id), as
 * `walkTotpSecrets` walks the TOTP secrets: the same modes, counts and test
 * hooks. A re-sealed envelope is written in place, conditional on the stored
 * one (`rewriteAccountFieldValue`: same time and author, no new version), so
 * an identity the holder changed meanwhile is kept.
 */
export async function walkTransferIdentities (opts: {
  accountStorage: IdentityAccountStorage;
  users: UserRef[];
  keys: { current: Buffer; previous: Buffer | null };
  mode: 'count' | 'dry-run' | 'run';
  onProgress?: (accounts: number) => void;
  beforeWrite?: (user: UserRef) => Promise<void>;
  stopAfter?: number;
  seal?: SealFn;
}): Promise<EnvelopeWalkResult> {
  const { accountStorage, keys, mode } = opts;
  const res: EnvelopeWalkResult = { accounts: 0, current: 0, previous: 0, resealed: 0, changedMeanwhile: 0, unopened: [], failed: [], stopped: false };
  const read = async (user: UserRef): Promise<string | null> => {
    const v = await accountStorage.getAccountField(user.id, IDENTITY_FIELD);
    return typeof v === 'string' && v.length > 0 ? v : null;
  };
  for (const user of opts.users) {
    if (opts.stopAfter != null && res.accounts >= opts.stopAfter) {
      res.stopped = true;
      break;
    }
    res.accounts++;
    if (opts.onProgress != null && res.accounts % 1000 === 0) opts.onProgress(res.accounts);
    try {
      const envelope = await read(user);
      if (envelope == null) continue;
      const context = identityContext(user.id);
      const cls = classifyEnvelope(envelope, keys, context);
      if (cls === 'current') { res.current++; continue; }
      if (cls === 'neither') { res.unopened.push(user.id); continue; }
      if (mode === 'count') { res.previous++; continue; }
      const next = resealEnvelope(envelope, keys.previous as Buffer, keys.current, context, opts.seal);
      if (mode === 'dry-run') { res.previous++; continue; }
      if (opts.beforeWrite != null) await opts.beforeWrite(user);
      if (await accountStorage.rewriteAccountFieldValue(user.id, IDENTITY_FIELD, envelope, next)) {
        res.resealed++;
        continue;
      }
      // Changed meanwhile: written by the core (under the key in effect), or erased. Read it once more.
      res.changedMeanwhile++;
      const again = await read(user);
      if (again == null) continue;
      const clsAgain = classifyEnvelope(again, keys, context);
      if (clsAgain === 'current') res.current++;
      else if (clsAgain === 'previous') res.previous++;
      else res.unopened.push(user.id);
    } catch (err) {
      res.failed.push({ userId: user.id, error: (err as Error)?.message ?? String(err) });
    }
  }
  return res;
}
