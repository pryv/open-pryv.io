/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import type { ConfigLike } from '@pryv/boiler';
import { factory as errors } from 'errors';
import * as mailing from './mailing.ts';
import * as mailBudgets from './mailBudgets.ts';
import * as emailsContainer from 'business/src/emails/container.ts';
import * as emailsOperations from 'business/src/emails/operations.ts';
import { buildVerifyLink } from 'business/src/emails/verifyLink.ts';
import { describeVerificationMail } from 'business/src/emails/mailCapability.ts';
import { formatVerifyCode } from 'business/src/emails/verificationCode.ts';

/**
 * The verification mail of an account address (an added or resent address,
 * an address given to a controlled-account creation): shared by
 * `account.update` and `delegations.createAccount`, so both apply the same
 * gates in the same order: the mail is live, the per-(account, address) send
 * slot, the per-account daily address budget, then the delivery.
 */

/** The settings the mail transport takes (`services.email`). */
type EmailSettings = Parameters<typeof mailing.sendmailMetered>[1];
type LoggerLike = { info: (msg: string) => void; warn: (msg: string) => void };
type UsersRepositoryLike = { getOnePropertyValue (userId: string, key: string): Promise<unknown> };

/** The account the mail is sent for. `language` undefined: read from the account. */
type MailAccount = { id: string; username: string; language?: string | null };
/** `code`: the short code of the same mail, absent or null when none was minted. */
type Minted = { value: string; token: string; code?: string | null };

export type VerificationMailer = {
  /** Whether the verification mail is switched on and configured on this core. */
  isLive (): boolean;
  /**
   * Mail each minted `{ value, token }`. `fatal` (a resend the holder asked
   * for): a throttled or failed send throws; otherwise it is logged and
   * skipped. Returns the number of mails that went out.
   */
  send (account: MailAccount, minted: Minted[], fatal: boolean): Promise<number>;
};

export function createVerificationMailer (deps: { config: ConfigLike; logger: LoggerLike; usersRepository: UsersRepositoryLike }): VerificationMailer {
  const { config, logger, usersRepository } = deps;
  const getEmail = () => config.get('services:email') as EmailSettings & { verifyEmailTemplate: string };
  const getAuth = () => config.get('auth') as { emailVerificationPageURL: string };

  function isLive (): boolean {
    return describeVerificationMail(config).enabled;
  }

  // Deliver one verification mail. The plaintext token is used only here, to
  // build the link and substitutions; it is never persisted (only its hash is).
  // The REQUIRED_WHEN boot check guarantees `auth.emailVerificationPageURL` is
  // populated when the verification mail is enabled (see buildVerifyLink for
  // what the link carries and why).
  function deliver (recipientEmail: string, username: string, lang: string, token: string, code: string | null): Promise<void> {
    return new Promise((resolve, reject) => {
      const emailSettings = getEmail();
      const pageURL = getAuth().emailVerificationPageURL;
      const verifyLink = buildVerifyLink(pageURL, token, username);
      const recipient = { email: recipientEmail, name: username, type: 'to' };
      const substitutions: Record<string, string> = {
        VERIFY_TOKEN: token,
        VERIFY_URL: pageURL,
        VERIFY_LINK: verifyLink,
        EMAIL: recipientEmail,
        USERNAME: username
      };
      // Set only when a code was minted, so a template's `if VERIFY_CODE` is false otherwise.
      if (code != null) substitutions.VERIFY_CODE = formatVerifyCode(code);
      mailing.sendmailMetered('account', emailSettings, emailSettings.verifyEmailTemplate, recipient, substitutions, lang,
        (err?: Error | null) => (err != null ? reject(err) : resolve()));
    });
  }

  // A code exists only in a mail that went out: every minted code whose mail
  // was not delivered (mail off, throttled, budget, failure, an earlier throw)
  // is discarded, best effort.
  async function send (account: MailAccount, minted: Minted[], fatal: boolean): Promise<number> {
    const delivered = new Set<Minted>();
    try {
      return await sendEach(account, minted, fatal, delivered);
    } finally {
      for (const m of minted) {
        if (m.code != null && !delivered.has(m)) await emailsOperations.discardCodeQuietly(account.id, m.value);
      }
    }
  }

  async function sendEach (account: MailAccount, minted: Minted[], fatal: boolean, delivered: Set<Minted>): Promise<number> {
    if (minted.length === 0) return 0;
    if (!isLive()) return 0;
    const lang = account.language !== undefined
      ? account.language
      : (await usersRepository.getOnePropertyValue(account.id, 'language')) as string | null;
    let sent = 0;
    for (const entry of minted) {
      const { value, token, code } = entry;
      // Persistent per-(account, address) throttle that survives remove/re-add,
      // so an add/remove/re-add loop cannot bomb an arbitrary inbox with
      // platform-branded mail. First send to an address always goes; a repeat
      // within the cooldown is skipped (add) or refused (resend).
      const allowed = await emailsOperations.reserveSendSlot(account.id, value);
      if (!allowed) {
        // A resend (fatal) surfaces the throttle; an add just skips silently.
        if (fatal) {
          throw errors.invalidOperation(
            'Please wait before requesting another verification email.', { email: value });
        }
        logger.info(`verification mail to ${value} throttled (recent send to this address)`);
        continue;
      }
      // One account may send verification mails to only so many different
      // addresses a day (maxEmails bounds the addresses held at once, not an
      // add / remove cycle through new ones).
      const addressRetry = await mailBudgets.reserveVerificationAddress(account.id, value);
      if (addressRetry != null) {
        await emailsOperations.releaseSendSlot(account.id, value);
        if (fatal) {
          throw errors.tooManyAttempts(addressRetry, {
            message: 'Verification emails were sent to too many different addresses of this account today. Please retry later.',
            data: { email: value, reason: 'account-address-limit', retryAfterSeconds: addressRetry }
          });
        }
        logger.info(`verification mail to ${value} not sent: account.emailVerification.addressesPerAccountPerDay reached`);
        continue;
      }
      try {
        await deliver(value, account.username, lang || getEmail().defaultLang || 'en', token, code ?? null);
        delivered.add(entry);
        sent++;
      } catch (err) {
        // No mail went out: clear the per-event send timestamp AND release the
        // persistent throttle slot so the user can retry immediately (a real
        // delivery failure must not strand the address behind the cooldown).
        // Its code dies (see send).
        const ev = await emailsContainer.findRawByValue(account.id, value);
        if (ev != null) await emailsContainer.setContent(account.id, ev, { verificationSentAt: null });
        await emailsOperations.releaseSendSlot(account.id, value);
        if (fatal) throw (mailing.isRecipientRejected(err) ? mailing.recipientRejectedError(value) : err);
        // A failed send is already logged by sendmail, at its own level.
        if (mailing.isLoggedMailFailure(err)) continue;
        // Do not leak the token: log the address and error message only.
        logger.warn(`verification mail to ${value} failed (add): ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    return sent;
  }

  return { isLive, send };
}
