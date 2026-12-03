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
 * `account.emailVerification.codeMaxAttempts` wrong tries per code (exact
 * under parallel requests: consume-then-reinstall, the row is the lock) and
 * `codeFailuresPerDay` wrong tries per account and address in a rolling day,
 * after which codes are refused without being compared and new mails carry
 * the link only.
 *
 * Where it is kept: in the cluster-wide TTL store, one row per (account,
 * address), holding an HMAC of the code under the platform store-key secret.
 * Never on the account's email record: the account's own tokens read that
 * record, and an account that added an address it does not own could search a
 * 40-bit code offline from any plain hash of it. A dump of the platform store
 * alone does not allow that search either (keyed hash).
 *
 * Without a platform store, no code is minted (the mail carries the link only).
 */

import * as storages from 'storages';
import { getConfig } from '@pryv/boiler';
import { generateCode, normalizeCode } from './challenge.ts';
import { hashEquals } from './tokens.ts';
import { storeKeyHash } from '../auth/storeKeyHash.ts';
import * as C from './constants.ts';

export const VERIFY_CODE_LENGTH = 8;
/** A value this short is a code, never a link token (43 characters). */
const CODE_SHAPED_MAX_LENGTH = 16;
const DAY_MS = 24 * 60 * 60 * 1000;

type CodeRow = { codeHash: string; attempts: number; createdAt: number };
type StateRow = { value: unknown; expiresAt: number };
type CodeStore = {
  setAccessState: (key: string, value: unknown, expiresAt: number) => Promise<void>;
  setAccessStateIfAbsent: (key: string, value: unknown, expiresAt: number) => Promise<boolean>;
  getAccessState: (key: string) => Promise<StateRow | null>;
  consumeAccessState: (key: string) => Promise<StateRow | null>;
  deleteAccessState: (key: string) => Promise<void>;
};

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

async function positiveInteger (key: string, fallback: number): Promise<number> {
  const raw = (await getConfig()).get(key);
  return typeof raw === 'number' && Number.isFinite(raw) && raw >= 1 ? Math.floor(raw) : fallback;
}

/** Wrong tries one code takes before it is dead (1..20). */
export async function getCodeMaxAttempts (): Promise<number> {
  const n = await positiveInteger('account:emailVerification:codeMaxAttempts', C.DEFAULT_VERIFY_CODE_MAX_ATTEMPTS);
  return Math.min(n, 20);
}

/** Wrong tries per account and address in a rolling day, across codes. */
export async function getCodeFailuresPerDay (): Promise<number> {
  return await positiveInteger('account:emailVerification:codeFailuresPerDay', C.DEFAULT_VERIFY_CODE_FAILURES_PER_DAY);
}

async function failureBudgetSpent (store: CodeStore, userId: string, email: string): Promise<boolean> {
  return counterOf(await store.getAccessState(failsKey(userId, email))) >= (await getCodeFailuresPerDay());
}

/**
 * Mint the code of a verification mail for (account, address), valid until
 * `expiresAtMs` (the link's expiry): it replaces any earlier code, attempts
 * at 0. Null, and no live code, when there is no platform store or the day's
 * failure budget of the address is spent (the mail then carries the link only).
 */
export async function mintCode (userId: string, email: string, expiresAtMs: number): Promise<string | null> {
  const store = getStore();
  if (store == null) return null;
  if (await failureBudgetSpent(store, userId, email)) {
    await store.deleteAccessState(codeKey(userId, email));
    return null;
  }
  const code = generateCode(VERIFY_CODE_LENGTH);
  const row: CodeRow = { codeHash: codeHash(userId, email, code), attempts: 0, createdAt: Date.now() };
  await store.setAccessState(codeKey(userId, email), row, expiresAtMs);
  return code;
}

/**
 * Try a normalized code against the live code of (account, address). True on
 * a match (the code is then spent). A wrong code costs one attempt on that
 * code and one on the address's daily budget; at the budget, nothing is
 * compared.
 */
export async function tryCode (userId: string, email: string, code: string): Promise<boolean> {
  const store = getStore();
  if (store == null) return false;
  if (await failureBudgetSpent(store, userId, email)) return false;
  const key = codeKey(userId, email);
  // Consume first: the row is the lock, so of parallel tries each counts.
  const row = await store.consumeAccessState(key);
  if (row == null) return false;
  const value = row.value as CodeRow;
  if (typeof value?.codeHash === 'string' && hashEquals(value.codeHash, codeHash(userId, email, code))) return true;
  // Read-modify-write, as the registration gate's daily counter: a soft cap.
  const fails = await store.getAccessState(failsKey(userId, email));
  const now = Date.now();
  await store.setAccessState(failsKey(userId, email), { count: counterOf(fails) + 1 }, fails?.expiresAt ?? now + DAY_MS);
  const attempts = (typeof value?.attempts === 'number' ? value.attempts : 0) + 1;
  if (attempts < (await getCodeMaxAttempts())) {
    // A code minted meanwhile (a resend) wins: put back only into an empty slot.
    await store.setAccessStateIfAbsent(key, { ...value, attempts }, row.expiresAt);
  }
  return false;
}

/** The code of (account, address) dies: proved by link, address removed, mail not sent. */
export async function discardCode (userId: string, email: string): Promise<void> {
  const store = getStore();
  if (store == null) return;
  await store.deleteAccessState(codeKey(userId, email));
}
