/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * Transfer of an account to a beneficiary, the pure part: the links mailed to
 * the beneficiary and when the claim window needs something (a re-sent claim
 * mail, its end). Time comes in as `now`; nothing is read or written here.
 *
 * A link is an HMAC of (kind, account id, salt) under the core's link key: the
 * record keeps the salt only, so a re-sent link is the same link and a
 * database dump holds no usable link. A new salt (a new transfer) invalidates
 * every earlier link.
 */

import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { DAY_SECONDS } from './deadline.ts';
import type { TransferRecord } from './state.ts';

export type LinkKind = 'claim' | 'decline';

/** Days after the window opened when the claim mail is sent again. */
export const CLAIM_RESEND_DAYS: readonly number[] = Object.freeze([30, 60]);

export function newSalt (): string {
  return randomBytes(16).toString('base64url');
}

export function deriveLinkToken (key: Buffer, kind: LinkKind, userId: string, salt: string): string {
  return createHmac('sha256', key).update(kind + ':' + userId + ':' + salt).digest('base64url');
}

/** Constant-time check of a token against the one this record's salt gives. */
export function linkTokenMatches (key: Buffer, kind: LinkKind, userId: string, salt: string | undefined, token: unknown): boolean {
  if (salt == null || typeof token !== 'string' || token.length === 0 || token.length > 200) return false;
  const expected = Buffer.from(deriveLinkToken(key, kind, userId, salt));
  const given = Buffer.from(token);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/**
 * After a change of the key root, a beneficiary's mail is sent once more when
 * its links were made under another link key than the one in effect: a mark
 * not done (a mail refused, or a pass stopped between the mark and the send)
 * is tried again this long after it was made.
 */
export const LINK_RENEWAL_RETRY_SECONDS = DAY_SECONDS;

/**
 * A short id of a link key, recorded with the mails made with it: 16 hex
 * characters of an HMAC under the key (a label no link uses), never the key.
 */
export function linkKeyId (key: Buffer): string {
  return createHmac('sha256', key).update('account-transfer-link-key-id').digest('hex').slice(0, 16);
}

/**
 * Which of the beneficiary's mails holds links made under another link key
 * than `keyId` (the one in effect), ignoring any mark: `claim` for an open or
 * claimed transfer whose last claim mail was (the claim link, and the decline
 * link while open), `named` for a transfer not open yet whose notice at setup
 * was (the decline link). A record that does not say which key (written before
 * it was kept) counts as made under another key.
 */
function mailWithOtherKey (record: TransferRecord, keyId: string, now: number): 'claim' | 'named' | null {
  if (record.status === 'open' || record.status === 'claimed') {
    if ((record.claimMailsSent?.length ?? 0) === 0) return null;
    if (record.endsAt != null && now >= record.endsAt) return null;
    return record.claimMailKeyId === keyId ? null : 'claim';
  }
  if (record.status === 'named' && record.namedAt != null) return record.namedKeyId === keyId ? null : 'named';
  return null;
}

/**
 * The mail to send once more so that no link the beneficiary holds depends on
 * a former key root (see `mailWithOtherKey`), or null: none, already done for
 * this link key, or marked less than `LINK_RENEWAL_RETRY_SECONDS` ago.
 */
export function linkRenewalDue (record: TransferRecord, keyId: string, now: number): 'claim' | 'named' | null {
  const kind = mailWithOtherKey(record, keyId, now);
  if (kind == null) return null;
  const mark = record.linkRenewal;
  if (mark != null && mark.keyId === keyId && (mark.doneAt != null || now - mark.at < LINK_RENEWAL_RETRY_SECONDS)) return null;
  return kind;
}

/** Whether the transfer still waits for that mail (due, or marked and not done). */
export function linkRenewalWaiting (record: TransferRecord, keyId: string, now: number): boolean {
  if (mailWithOtherKey(record, keyId, now) == null) return false;
  return !(record.linkRenewal?.keyId === keyId && record.linkRenewal.doneAt != null);
}

/** The claim mail to send now: `initial` when none was, `resend` when a re-send is due, else null. */
export function claimMailDue (record: TransferRecord, now: number): 'initial' | 'resend' | null {
  if (record.status !== 'open' || record.openedAt == null) return null;
  const sent = record.claimMailsSent ?? [];
  if (sent.length === 0) return 'initial';
  if (record.endsAt != null && now >= record.endsAt) return null;
  const resendsDue = CLAIM_RESEND_DAYS.filter((d) => record.openedAt! + d * DAY_SECONDS <= now).length;
  return sent.length - 1 < resendsDue ? 'resend' : null;
}

/** The claim window is over: the owner's fallback applies (a bound claim not yet accepted included). */
export function windowEnded (record: TransferRecord, now: number): boolean {
  return (record.status === 'open' || record.status === 'claimed') && record.endsAt != null && now >= record.endsAt;
}

/** A link to a page of the account app: `base` may carry a query of its own (kept). */
export function accountAppLink (base: string, page: string, params: Record<string, string>): string {
  const [path, query] = base.split('?', 2);
  const url = (path.endsWith('/') ? path : path + '/') + page;
  const own = new URLSearchParams(query ?? '');
  for (const [k, v] of Object.entries(params)) own.set(k, v);
  return url + '?' + own.toString();
}
