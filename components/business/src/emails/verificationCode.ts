/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * The short code printed in the verification mail of an account address,
 * next to the link: `XXXX-XXXX`, 8 symbols of the registration code's
 * alphabet (40 bits). Accepted by `POST /:username/account/verify-email` with
 * no access token, so its security rests on attempt budgets, not entropy:
 * `account.emailVerification.codeMaxAttempts` wrong tries per code and
 * `codeFailuresPerDay` wrong tries per account and address in a rolling day,
 * after which codes are refused without being compared and new mails carry
 * the link only. A try takes the code's row before comparing (the row is the
 * lock): a try that finds it taken by a parallel one compares nothing, and
 * every compared try is counted.
 *
 * Where it is kept: in the cluster-wide TTL store, one row per (account,
 * address), holding an HMAC of the code under the platform store-key secret.
 * Never on the account's email record: the account's own tokens read that
 * record, and an account that added an address it does not own could search a
 * 40-bit code offline from any plain hash of it. A dump of the platform store
 * alone does not allow that search either (keyed hash).
 *
 * A code exists only for a mail that goes out: none is minted when the
 * verification mail is off or there is no platform store, and the sender
 * discards the code of a mail it did not send.
 */

import * as storages from 'storages';
import { randomBytes } from 'node:crypto';
import { getConfig, getLogger } from '@pryv/boiler';
import { generateCode, normalizeCode } from './challenge.ts';
import { hashEquals } from './tokens.ts';
import { storeKeyHash } from '../auth/storeKeyHash.ts';
import { describeVerificationMail } from './mailCapability.ts';
import * as C from './constants.ts';

export const VERIFY_CODE_LENGTH = 8;
/** A value this short is a code, never a link token (43 characters). */
const CODE_SHAPED_MAX_LENGTH = 16;
const DAY_MS = 24 * 60 * 60 * 1000;
/** Bounds the operator setting cannot leave: the documented brute-force bound holds whatever the config. */
const MAX_ATTEMPTS_CEILING = 20;
const FAILURES_PER_DAY_CEILING = 100;

/** `gen`: the generation of the mail that carried the code (see {@link mintCode}). */
type CodeRow = { codeHash: string; attempts: number; createdAt: number; gen: string };
type StateRow = { value: unknown; expiresAt: number };
type CodeStore = {
  setAccessState: (key: string, value: unknown, expiresAt: number) => Promise<void>;
  setAccessStateIfAbsent: (key: string, value: unknown, expiresAt: number) => Promise<boolean>;
  getAccessState: (key: string) => Promise<StateRow | null>;
  consumeAccessState: (key: string) => Promise<StateRow | null>;
  deleteAccessState: (key: string) => Promise<void>;
};

const logger = getLogger('business:emails:verification-code');

function getStore (): CodeStore | null {
  const db = storages.platformDB as CodeStore | undefined;
  return (db != null && typeof db.consumeAccessState === 'function') ? db : null;
}

/** Display form, as mailed: two groups of four. */
export function formatVerifyCode (code: string): string {
  return code.slice(0, 4) + '-' + code.slice(4);
}

/** True when a value sent as a link token is short enough to be a code instead. */
export function isCodeShaped (raw: unknown): boolean {
  return typeof raw === 'string' && raw.trim().length <= CODE_SHAPED_MAX_LENGTH;
}

/** What a human typed or pasted, as the 8 symbols of a code; null when it cannot be one. */
export function normalizeVerifyCode (raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const code = normalizeCode(raw);
  return code.length === VERIFY_CODE_LENGTH ? code : null;
}

function addressKey (email: string): string {
  return storeKeyHash(email.trim().toLowerCase());
}

function codeKey (userId: string, email: string): string {
  return 'email-verify-code/' + userId + '/' + addressKey(email);
}

function genKey (userId: string, email: string): string {
  return 'email-verify-code-gen/' + userId + '/' + addressKey(email);
}

function failsKey (userId: string, email: string): string {
  return 'email-verify-code-fails/' + userId + '/' + addressKey(email);
}

function codeHash (userId: string, email: string, code: string): string {
  return storeKeyHash('email-verify-code-v1:' + userId + ':' + email.trim().toLowerCase() + ':' + code);
}

function counterOf (row: StateRow | null): number {
  const value = row?.value as { count?: unknown } | undefined;
  return typeof value?.count === 'number' ? value.count : 0;
}

async function positiveInteger (key: string, fallback: number, ceiling: number): Promise<number> {
  const raw = (await getConfig()).get(key);
  const n = typeof raw === 'number' && Number.isFinite(raw) && raw >= 1 ? Math.floor(raw) : fallback;
  return Math.min(n, ceiling);
}

/** Wrong tries one code takes before it is dead (1..20). */
export async function getCodeMaxAttempts (): Promise<number> {
  return await positiveInteger('account:emailVerification:codeMaxAttempts', C.DEFAULT_VERIFY_CODE_MAX_ATTEMPTS, MAX_ATTEMPTS_CEILING);
}

/** Wrong tries per account and address in a rolling day, across codes (1..100). */
export async function getCodeFailuresPerDay (): Promise<number> {
  return await positiveInteger('account:emailVerification:codeFailuresPerDay', C.DEFAULT_VERIFY_CODE_FAILURES_PER_DAY, FAILURES_PER_DAY_CEILING);
}

async function failureBudgetSpent (store: CodeStore, userId: string, email: string): Promise<boolean> {
  return counterOf(await store.getAccessState(failsKey(userId, email))) >= (await getCodeFailuresPerDay());
}

/**
 * Mint the code of a verification mail for (account, address), valid until
 * `expiresAtMs` (the link's expiry): it replaces any earlier code, attempts
 * at 0. Null, and no live code, when there is no platform store or the day's
 * failure budget of the address is spent (the mail then carries the link only).
 *
 * The generation is written first: a try that took the earlier code's row
 * meanwhile finds it outdated and neither compares nor puts it back, so a
 * replaced code never comes back.
 */
export async function mintCode (userId: string, email: string, expiresAtMs: number): Promise<string | null> {
  const store = getStore();
  if (store == null) return null;
  if (await failureBudgetSpent(store, userId, email)) {
    await discardCode(userId, email);
    return null;
  }
  const gen = randomBytes(12).toString('base64url');
  await store.setAccessState(genKey(userId, email), gen, expiresAtMs);
  const code = generateCode(VERIFY_CODE_LENGTH);
  const row: CodeRow = { codeHash: codeHash(userId, email, code), attempts: 0, createdAt: Date.now(), gen };
  await store.setAccessState(codeKey(userId, email), row, expiresAtMs);
  return code;
}

/**
 * {@link mintCode} for a mail about to be sent: null when the verification
 * mail is not live on this core (no mail would carry it), and on any store
 * error (logged; the mail then carries the link only).
 */
export async function mintCodeForMail (userId: string, email: string, expiresAtMs: number): Promise<string | null> {
  try {
    if (!describeVerificationMail(await getConfig()).enabled) return null;
    return await mintCode(userId, email, expiresAtMs);
  } catch (err) {
    logger.warn('verification code not minted (the mail carries the link only): ' +
      (err instanceof Error ? err.message : String(err)));
    return null;
  }
}

/**
 * Try a normalized code against the live code of (account, address). True on
 * a match (the code is then spent). A wrong code costs one attempt on that
 * code and one on the address's daily budget; at the budget, nothing is
 * compared. A try that finds the row taken by a parallel one compares nothing.
 */
export async function tryCode (userId: string, email: string, code: string): Promise<boolean> {
  const store = getStore();
  if (store == null) return false;
  if (await failureBudgetSpent(store, userId, email)) return false;
  const key = codeKey(userId, email);
  const row = await store.consumeAccessState(key);
  if (row == null) return false;
  const value = row.value as CodeRow;
  // A code replaced by a newer mail while this try held it: dead.
  const current = await store.getAccessState(genKey(userId, email));
  if (typeof value?.gen !== 'string' || current?.value !== value.gen) return false;
  if (typeof value.codeHash === 'string' && hashEquals(value.codeHash, codeHash(userId, email, code))) return true;
  // Read-modify-write, as the registration gate's daily counter; the compares
  // of one (account, address) are serialised by the code row.
  const fails = await store.getAccessState(failsKey(userId, email));
  const now = Date.now();
  await store.setAccessState(failsKey(userId, email), { count: counterOf(fails) + 1 }, fails?.expiresAt ?? now + DAY_MS);
  const attempts = (typeof value.attempts === 'number' ? value.attempts : 0) + 1;
  if (attempts < (await getCodeMaxAttempts())) {
    // A code minted meanwhile wins: put back only into an empty slot.
    await store.setAccessStateIfAbsent(key, { ...value, attempts }, row.expiresAt);
  }
  return false;
}

/**
 * The store round trips of a try, against keys that hold nothing: run when no
 * address was tried, so the answer time does not tell whether an address
 * awaits proof on the account (not an exact match, it removes the
 * no-store-call against several-store-calls gap).
 */
export async function probeNothing (userId: string): Promise<void> {
  const store = getStore();
  if (store == null) return;
  await store.getAccessState(failsKey(userId, '-'));
  await store.consumeAccessState(codeKey(userId, '-'));
  await store.getAccessState(genKey(userId, '-'));
}

/** The code of (account, address) dies: proved by link, address removed, mail not sent. */
export async function discardCode (userId: string, email: string): Promise<void> {
  const store = getStore();
  if (store == null) return;
  await store.deleteAccessState(codeKey(userId, email));
  await store.deleteAccessState(genKey(userId, email));
}

/**
 * {@link discardCode} where the flow already succeeded (an address proved or
 * removed, a mail failure to report): a store error is logged, never thrown.
 * A row left behind is harmless (a proved or missing address is never tried,
 * a new mail replaces it).
 */
export async function discardCodeQuietly (userId: string, email: string): Promise<void> {
  try {
    await discardCode(userId, email);
  } catch (err) {
    logger.warn('a verification code was not discarded: ' + (err instanceof Error ? err.message : String(err)));
  }
}
