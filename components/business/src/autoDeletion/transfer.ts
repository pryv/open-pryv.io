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
 * is tried again this long after it was made. A mail that certainly did not go
 * out (the transport down, no template, the mail kind off) is not left marked:
 * it is tried again at the next pass.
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
 * The beneficiary's mail whose links are live, whatever key they were made
 * under: `claim` for an open or claimed transfer whose claim mail went out and
 * whose window has not ended (the claim link, and the decline link while
 * open), `named` for a transfer not open yet whose notice at setup went out
 * (the decline link). An open transfer whose first claim mail has not gone out
 * yet while its notice at setup did holds that notice's decline link
 * (`first: true`): the first claim mail, made under the key in effect, renews
 * it. `keyId`: the link key the mail was made with (absent on records written
 * before it was kept).
 */
export function liveLinkMail (record: TransferRecord, now: number): { kind: 'claim' | 'named'; keyId: string | undefined; first?: true } | null {
  if (record.status === 'open' || record.status === 'claimed') {
    if (record.endsAt != null && now >= record.endsAt) return null;
    if ((record.claimMailsSent?.length ?? 0) > 0) return { kind: 'claim', keyId: record.claimMailKeyId };
    if (record.status === 'open' && record.namedAt != null) return { kind: 'claim', keyId: record.namedKeyId, first: true };
    return null;
  }
  if (record.status === 'named' && record.namedAt != null) return { kind: 'named', keyId: record.namedKeyId };
  return null;
}

/**
 * The live mail (`liveLinkMail`) whose links were made under another link key
 * than `keyId` (the one in effect), ignoring any mark. A record that does not
 * say which key counts as made under another key.
 */
function mailWithOtherKey (record: TransferRecord, keyId: string, now: number): { kind: 'claim' | 'named'; first?: true } | null {
  const live = liveLinkMail(record, now);
  return live == null || live.keyId === keyId ? null : live;
}

/**
 * The mail to send once more so that no link the beneficiary holds depends on
 * a former key root (see `mailWithOtherKey`), or null: none, already done for
 * this link key, marked less than `LINK_RENEWAL_RETRY_SECONDS` ago, or the
 * first claim mail not gone out yet (it goes out as a claim mail).
 */
export function linkRenewalDue (record: TransferRecord, keyId: string, now: number): 'claim' | 'named' | null {
  const mail = mailWithOtherKey(record, keyId, now);
  if (mail == null || mail.first === true) return null;
  const mark = record.linkRenewal;
  if (mark != null && mark.keyId === keyId && (mark.doneAt != null || now - mark.at < LINK_RENEWAL_RETRY_SECONDS)) return null;
  return mail.kind;
}

/** Whether the transfer still waits for that mail (due, marked and not done, or its first claim mail not out yet). */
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
