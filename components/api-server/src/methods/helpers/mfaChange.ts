/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { getLogger } from '@pryv/boiler';
import type { ConfigLike } from '@pryv/boiler';
import { createId as cuid } from '@paralleldrive/cuid2';
import timestamp from 'unix-timestamp';
import { describeMailCapability, isMailKindSwitchedOn } from 'business/src/emails/mailCapability.ts';
import { getUsersRepository } from 'business/src/users/index.ts';
import { isStoredEmailHeldElsewhere } from 'business/src/emails/heldAddress.ts';
import { clearMfaSignIn } from 'business/src/admin/sessions.ts';
import type { LocalKv } from 'business/src/admin/sessions.ts';
import { clearSecondFactorOf, revokeSessionsOf } from 'business/src/admin/roles.ts';
import type { AdminStore } from 'business/src/admin/store.ts';
import * as storages from 'storages';
import { clientFor as clusterKvClientFor } from 'messages/src/cluster_kv.ts';
import { sendmail, isLoggedMailFailure } from './mailing.ts';

/**
 * What an MFA change leaves behind besides the change itself: an e-mail
 * notice to the account's address, and an audit row in the account's own
 * trail. Shared by the MFA methods and the admin reset (system.deactivateMfa).
 * Both are best-effort: a failure is logged, never surfaced, so neither can
 * fail or block the change.
 */

const logger = getLogger('methods:mfa');

type UserRef = { id: string; username: string };
type EmailSettings = Parameters<typeof sendmail>[0] & {
  mfaChangeTemplate?: string;
};

/** What the e-mail notice reports. */
export type MfaChange = 'enrolled' | 'replaced' | 'deactivated' | 'recovered' | 'deactivatedByAdmin';

/** One template flag per change: 'true' for the change that happened, '' otherwise. */
const CHANGE_FLAGS: Record<MfaChange, string> = {
  enrolled: 'MFA_ENROLLED',
  replaced: 'MFA_REPLACED',
  deactivated: 'MFA_DEACTIVATED',
  recovered: 'MFA_RECOVERED',
  deactivatedByAdmin: 'MFA_DEACTIVATED_BY_ADMIN'
};

/**
 * Send the notice of an MFA change, off the response path. Sent only when
 * mail is configured, the class is not switched off and the account's address
 * is not held by another account; a failure is logged without the address.
 */
export function notifyMfaChange (config: ConfigLike, user: UserRef, change: MfaChange): void {
  sendMfaChangeNotice(config, user, change).catch((err: unknown) => {
    // A failed send is already logged by sendmail, at its own level.
    if (isLoggedMailFailure(err)) return;
    logger.warn(`MFA change notice (${change}) for user "${user.username}" not sent: ${err instanceof Error ? err.message : String(err)}`);
  });
}

async function sendMfaChangeNotice (config: ConfigLike, user: UserRef, change: MfaChange): Promise<void> {
  const emailSettings = config.get('services:email') as EmailSettings | null | undefined;
  if (emailSettings == null || !describeMailCapability(config).ok) return;
  if (!isMailKindSwitchedOn(emailSettings, 'mfaChange')) return;
  const account = await (await getUsersRepository()).getUserByUsername(user.username);
  const email = account?.email;
  if (typeof email !== 'string' || email === '') return;
  if (await isStoredEmailHeldElsewhere(user.username, email, `MFA change notice (${change})`, logger)) return;
  const substitutions: Record<string, string> = { USERNAME: user.username, MFA_CHANGE: change };
  for (const [kind, flag] of Object.entries(CHANGE_FLAGS)) substitutions[flag] = kind === change ? 'true' : '';
  const lang = account.language || emailSettings.defaultLang || 'en';
  await new Promise<void>((resolve, reject) => {
    sendmail(emailSettings, emailSettings.mfaChangeTemplate || 'mfa-change',
      { email, name: user.username, type: 'to' }, substitutions, lang,
      (err?: Error | null) => (err != null ? reject(err) : resolve()));
  });
}

/**
 * The account's second factor was removed (mfa.deactivate, mfa.recover,
 * system.deactivateMfa): the sign-ins it proved count no more. The stamp of
 * its latest second-factor sign-in on this core is dropped, its open
 * administrator sessions end (the role row's `sessionsRevokedAt`, as
 * `bin/admin.js` revokes them), and a session opened from an earlier stamp
 * reads no second factor (`secondFactorClearedAt`). Best-effort: a failure is
 * logged, never surfaced.
 */
export async function forgetSecondFactor (userId: string): Promise<void> {
  try {
    await clearMfaSignIn(clusterKvClientFor() as LocalKv, { userId });
  } catch (err) {
    logger.warn(`second-factor stamp of user id "${userId}" not cleared: ${err instanceof Error ? err.message : String(err)}`);
  }
  const db = storages.platformDB as AdminStore;
  const now = Date.now();
  try {
    await clearSecondFactorOf(db, userId, now);
  } catch (err) {
    logger.warn(`administrator sessions of user id "${userId}" not marked without a second factor: ${err instanceof Error ? err.message : String(err)}`);
  }
  try {
    await revokeSessionsOf(db, userId, now);
  } catch (err) {
    logger.warn(`administrator sessions of user id "${userId}" not ended: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** Audit actions of MFA changes made outside the account's own session. */
export type MfaAuditAction = 'mfa.recovered' | 'mfa.deactivatedByAdmin';

/**
 * Audit row of an MFA change, in the account's own trail. The method calls
 * that make these changes (mfa.recover, system.deactivateMfa) are audited
 * without a user (their caller holds no access of the account), so without
 * this row the account's trail would not show its second factor was removed.
 * The record carries the change only, no personal data.
 */
export async function auditMfaChange (config: ConfigLike, userId: string, action: MfaAuditAction, record: Record<string, unknown> = {}): Promise<void> {
  try {
    if (config.get('audit:active') !== true) return;
    // Loaded on demand: the audit singleton must not be pulled in before the
    // storages have initialised it.
    const auditSingleton = (await import('audit')).default;
    const C = auditSingleton.CONSTANTS;
    const now = timestamp.now();
    await auditSingleton.eventForUser(userId, {
      id: cuid(),
      createdBy: 'system',
      modifiedBy: 'system',
      streamIds: [C.ACTION_STREAM_ID_PREFIX + action],
      time: now,
      endTime: now,
      created: now,
      modified: now,
      trashed: false,
      type: 'audit-log/mfa',
      content: { action, source: { name: 'mfa' }, record }
    }, action);
  } catch (err) {
    logger.error(`MFA audit row "${action}" not written`, err);
  }
}
