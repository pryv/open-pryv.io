/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { isInProcessSmtpMissing } from 'business/src/emails/mailCapability.ts';
import { stableStringify } from 'business/src/effectiveConfig/redact.ts';
import { mailTemplateRules } from 'business/src/emails/sensitiveTemplates.ts';
import { meterCallerMail } from './mailBudgets.ts';
import type { MailClass } from './mailBudgets.ts';
const require = createRequire(import.meta.url);
const errors = require('errors').factory;
const { getLogger, getConfigSync } = require('@pryv/boiler');
const logger = getLogger('methods:helpers:mailing');

// Client-facing message for any mail-delivery failure. The diagnostic
// detail (mail-service URL, upstream HTTP status, transport errors) is
// operator-only: it is logged, never returned (the reset-password
// endpoint relays this error message to unauthenticated callers).
const GENERIC_SENDMAIL_ERROR = 'Sending email failed. Please try again later or contact support.';

// Every failure `sendmail` reports through its callback has already been
// logged here, once, at the level it deserves: a recipient the SMTP server
// refused (user input) or deferred (a temporary refusal) is a warning,
// anything else (transport down, template missing, PlatformDB not ready, bad
// settings) is an error. The returned error
// carries this mark so that a caller sending in the background (the response
// already went out) does not log it a second time. A global symbol, so the
// mark is seen whichever way this module was loaded.
const LOGGED_MAIL_FAILURE = Symbol.for('pryv.mailing.failureLogged');

function markLogged<E extends Error> (err: E): E {
  Object.defineProperty(err, LOGGED_MAIL_FAILURE, { value: true, enumerable: false });
  return err;
}

/**
 * True when `err` is a mail failure `sendmail` already logged. A caller that
 * cannot hand the error to the client (a background send) skips its own log
 * for it; a caller that answers the client with it changes nothing.
 */
export function isLoggedMailFailure (err: unknown): boolean {
  return err != null && typeof err === 'object' && (err as { [LOGGED_MAIL_FAILURE]?: boolean })[LOGGED_MAIL_FAILURE] === true;
}

// Set on the error `sendmail` reports when the SMTP server rejected the
// recipient address (see recipientRefusal). The error itself stays the generic
// one, so a caller that must not tell the address apart (password reset) is
// unchanged; a caller whose own input the address is answers a 400 instead.
const RECIPIENT_REJECTED = Symbol.for('pryv.mailing.recipientRejected');

/**
 * True when `err` is a `sendmail` failure caused by the SMTP server rejecting
 * the recipient address (a permanent refusal, not a temporary deferral).
 */
export function isRecipientRejected (err: unknown): boolean {
  return err != null && typeof err === 'object' && (err as { [RECIPIENT_REJECTED]?: boolean })[RECIPIENT_REJECTED] === true;
}

// Set on the error `sendmail` reports when the SMTP server deferred the
// recipient (a temporary refusal of that address, not a transport failure).
const RECIPIENT_DEFERRED = Symbol.for('pryv.mailing.recipientDeferred');

/** True when `err` is a `sendmail` failure caused by the SMTP server deferring the recipient. */
export function isRecipientDeferred (err: unknown): boolean {
  return err != null && typeof err === 'object' && (err as { [RECIPIENT_DEFERRED]?: boolean })[RECIPIENT_DEFERRED] === true;
}

// Set on the error `sendmail` reports when this core has no template for the
// mail (in-process delivery): a gap in the template set, not a transport
// failure. The error itself stays the generic one.
const TEMPLATE_MISSING = Symbol.for('pryv.mailing.templateMissing');

/** True when `err` is a `sendmail` failure caused by a missing template (neither in the language asked nor the default one). */
export function isTemplateMissing (err: unknown): boolean {
  return err != null && typeof err === 'object' && (err as { [TEMPLATE_MISSING]?: boolean })[TEMPLATE_MISSING] === true;
}

/**
 * The client-facing answer for a recipient address the SMTP server rejected,
 * on a request where the address is the caller's own input.
 */
export function recipientRejectedError (email: string): Error {
  return errors.invalidParametersFormat('The mail server refused this email address. Please check it.',
    { email, reason: 'recipient-rejected' });
}

type SmtpErrorLike = { code?: unknown; command?: unknown; responseCode?: unknown };

/**
 * How the SMTP server refused the recipient, or null when it did not.
 * nodemailer reports a refused RCPT TO (the only recipient, or all of them)
 * as `code: 'EENVELOPE'`, `command: 'RCPT TO'`, with the server's reply in
 * the message and its code in `responseCode`:
 * - a 5xx reply (e.g. "550 5.1.2 Domain not found") is `'rejected'`: the
 *   address itself is refused, user input;
 * - a 4xx reply (greylisting "450 4.7.1", mailbox full "452") is
 *   `'deferred'`: the server asks to try again later. Nothing here sends a
 *   mail twice, so the mail is not delivered.
 * A refusal without a reply code reads as `'rejected'`. A refused MAIL FROM,
 * a refused DATA or a connection failure is not about the recipient and
 * stays a transport failure (null).
 */
export function recipientRefusal (err: unknown): 'rejected' | 'deferred' | null {
  if (err == null || typeof err !== 'object') return null;
  const e = err as SmtpErrorLike;
  if (e.code !== 'EENVELOPE' || e.command !== 'RCPT TO') return null;
  const replyCode = typeof e.responseCode === 'number' ? e.responseCode : NaN;
  return replyCode >= 400 && replyCode < 500 ? 'deferred' : 'rejected';
}

/**
 * `sendmail` for the mails a caller makes the platform send (registration
 * code, welcome, verification, password reset): counted in this core's hourly
 * mail breaker of `mailClass` first (`services.email.maxPerHour`, see
 * mailBudgets.ts). Past it
 * the callback gets a 429 too-many-requests, already logged.
 * A throw from `sendmail`, or from the callback when it is called on a
 * breaker refusal, is caught and logged here (it would otherwise be an
 * unhandled rejection, which ends the worker); the callback still gets an
 * error if it was not called yet. `sendmail` itself logs a throw from the
 * callback on its own paths.
 */
export const sendmailMetered = function (mailClass: MailClass, emailSettings: EmailSettings, template: string, recipient: Recipient, subs: Substitutions, lang: string, callback: MailCallback): void {
  let called = false;
  const once: MailCallback = (err, res) => {
    if (called) return;
    called = true;
    return callback(err, res);
  };
  meterCallerMail(mailClass)
    .catch(() => null)
    .then((refusal: Error | null) => {
      if (refusal != null) return once(markLogged(refusal));
      sendmail(emailSettings, template, recipient, subs, lang, once);
    })
    .catch((err: unknown) => {
      logger.error('Sending email failed: ' + (err instanceof Error ? (err.stack ?? err.message) : String(err)));
      if (!called) once(markLogged(errors.unexpectedError(err)));
    });
};

/** A language tag (`en`, `fr`, `pt-BR`, `zh-Hant`): letters, then subtags of letters and digits. */
const LANGUAGE_TAG = /^[A-Za-z]{1,8}(-[A-Za-z0-9]{1,8})*$/;

/** `lang` when it is a language tag, else the default language (`en` without one). */
export function mailLanguage (lang: unknown, defaultLang?: string): string {
  if (typeof lang === 'string' && LANGUAGE_TAG.test(lang)) return lang;
  return typeof defaultLang === 'string' && LANGUAGE_TAG.test(defaultLang) ? defaultLang : 'en';
}

/**
 * Sends one mail through `services.email.method`: Mandrill, the mail
 * microservice, or the in-process `mail` component (an unknown method is an
 * error). The callback gets every failure already logged (see
 * isLoggedMailFailure); on the in-process path with no SMTP host set, the mail
 * is skipped and the callback gets no error. A throw from the callback is
 * logged (`guardedCallback`).
 */
export const sendmail = function (emailSettings: EmailSettings, template: string, recipient: Recipient, subs: Substitutions, requestedLang: string, givenCallback: MailCallback): void {
  const callback = guardedCallback(givenCallback);
  // The language comes from account data: it names a template, and is a path
  // segment of the mail-service URL, so anything but a language tag is
  // replaced by the default (it could otherwise walk that URL elsewhere).
  const lang = mailLanguage(requestedLang, emailSettings.defaultLang);
  const mailingMethod = emailSettings.method;
  switch (mailingMethod) {
    case 'in-process':
      // In-process delivery: renders Pug templates pulled from PlatformDB
      // and ships via the configured SMTP / sendmail transport. No HTTP
      // boundary, no shared-key auth. First call in the worker process
      // lazy-initialises the `mail` component (master seeds templates but
      // doesn't init the delivery pipeline per-worker).
      _sendmailInProcess(emailSettings, template, recipient, subs, lang, callback);
      break;
    case 'microservice':
      {
        let url: string;
        try {
          url = new URL(template + '/' + lang, emailSettings.url).toString();
        } catch (err) {
          // A malformed services.email.url: reported through the callback,
          // never thrown at a caller that sends in the background. The error
          // is the one a request answering with it gave before (an unexpected
          // error wrapping the URL error), so its client text is unchanged.
          logger.error('Sending email failed, invalid mail-service URL: ' + (err instanceof Error ? err.message : String(err)));
          callback(markLogged(errors.unexpectedError(err)));
          return;
        }
        const data: MicroserviceData = {
          key: emailSettings.key,
          to: recipient,
          substitutions: subs
        };
        _sendmail(url, data, callback);
      }
      break;
    case 'mandrill':
      {
        const url = emailSettings.url;
        const subsArray: MandrillSubstitution[] = [];
        for (const key of Object.keys(subs)) {
          subsArray.push({
            name: key,
            content: subs[key]
          });
        }
        const data: MandrillData = {
          key: emailSettings.key,
          template_name: template,
          template_content: [],
          message: {
            to: [recipient],
            global_merge_vars: subsArray,
            tags: [template]
          }
        };
        // Unset: Mandrill's account default (the boot warns about it).
        if (emailSettings.mergeLanguage === 'handlebars' || emailSettings.mergeLanguage === 'mailchimp') {
          data.message.merge_language = emailSettings.mergeLanguage;
        }
        _sendmail(url, data, callback);
      }
      break;
    default: {
      logger.error('Sending email failed: missing or invalid services.email.method (' + String(mailingMethod) + ')');
      callback(markLogged(errors.unexpectedError('Missing or invalid email method.')));
    }
  }
};

/**
 * The caller's callback, called from promise handlers on every path: a throw
 * from it (or the rejection of the promise it returns) is logged, never left
 * as an unhandled rejection, which ends the worker.
 */
function guardedCallback (callback: MailCallback): MailCallback {
  const report = (e: unknown) => logger.error('The callback of a mail send failed: ' + (e instanceof Error ? (e.stack ?? e.message) : String(e)));
  return (err, res) => {
    try {
      const returned = callback(err, res) as unknown;
      if (returned != null && typeof (returned as Promise<unknown>).catch === 'function') (returned as Promise<unknown>).catch(report);
    } catch (e) {
      report(e);
    }
  };
}

/**
 * Route a send through the in-process `mail` component, initialising it in
 * this worker while it is not active (with no SMTP host set, the mail is
 * skipped instead). Errors reach the callback marked as logged, like on the
 * HTTP paths; whether a failure fails the request is the caller's choice.
 */
/** The settings the in-process mail component of this process was started with (a digest, kept in memory), null: not started here. */
let mailDigest: string | null = null;
/** The state of the mail component that `mailDigest` describes (another one: started elsewhere in this process). */
let mailStarted: unknown = null;
/** Whether this helper started the component `mailStarted` names (false: one started elsewhere in this process, adopted). */
let mailOwned = false;
/** Starts, restarts and closings of the mail component, one at a time. */
let mailChain: Promise<unknown> = Promise.resolve();
/**
 * Sends holding the mail component: counted from the moment a sender is told
 * the component is ready (in the same step, so a restart queued behind it
 * sees it) until its send ends. A restart waits for them, at most MAIL_DRAIN_MS.
 */
let mailInFlight = 0;
const MAIL_DRAIN_MS = 30 * 1000;
/**
 * Set while this helper starts the component (`mail.init` in progress): the
 * component may already read as active with its new state, which is neither
 * adopted as "started elsewhere" nor used, so a sender queues behind the start.
 */
let mailStarting = false;

function mailSettingsDigest (emailSettings: { smtp?: unknown; from?: unknown; defaultLang?: unknown }): string {
  return createHash('sha256').update(stableStringify({ smtp: emailSettings.smtp ?? null, from: emailSettings.from ?? null, defaultLang: emailSettings.defaultLang ?? null })).digest('hex');
}

type InProcessSettings = { smtp?: Record<string, unknown>; from?: unknown; defaultLang?: unknown };

/** Follows the component as it is now: closed elsewhere, forgotten; started elsewhere in this process (not by this helper), adopted as matching `digest`. */
function followMailState (mail: { isActive: () => boolean; _internal?: { state?: unknown } }, digest: string): void {
  // A start of this helper in progress: its state is not one started elsewhere.
  if (mailStarting) return;
  const current = mail._internal?.state ?? null;
  if (!mail.isActive() || current == null) {
    mailDigest = null;
    mailStarted = null;
    mailOwned = false;
  } else if (current !== mailStarted) {
    mailStarted = current;
    mailDigest = digest;
    mailOwned = false;
  }
}

/**
 * Whether the component in place may take a send with these settings: it was
 * started with them, or (no SMTP host given) it was started elsewhere in this
 * process, which is then used as it is (a test, a tool).
 */
function usable (mail: { isActive: () => boolean }, digest: string, missing: boolean): boolean {
  if (mailStarting) return false;
  return mail.isActive() && (mailDigest === digest || (missing && !mailOwned));
}

/**
 * Takes the in-process mail component of this process for one send, started
 * with `emailSettings` (its SMTP transport, sender and default language):
 * started at the first send, and started again when those settings changed
 * since (a row of the platform store, or the files after a reload), once the
 * sends in progress on it ended. So a changed SMTP credential is used by the
 * next mail without a restart of the workers. With no SMTP host, a component
 * this helper started is closed (a removed host or credential is not used
 * again) and false is answered: mail is not configured. On true the caller
 * holds the component (counted in `mailInFlight`) and must release it.
 */
async function acquireInProcessMail (emailSettings: InProcessSettings): Promise<boolean> {
  const mail = _internal.mailComponent ?? require('mail');
  const digest = mailSettingsDigest(emailSettings);
  const missing = isInProcessSmtpMissing({ ...emailSettings, method: 'in-process' });
  followMailState(mail, digest);
  // Counted in the step that decides, before anything else runs: a restart queued meanwhile waits for this send.
  if (usable(mail, digest, missing)) { mailInFlight++; return true; }
  if (missing && !mail.isActive() && !mailStarting) return false;
  const run = mailChain.then(async () => {
    followMailState(mail, digest);
    if (usable(mail, digest, missing)) { mailInFlight++; return true; }
    if (mail.isActive()) {
      const until = Date.now() + MAIL_DRAIN_MS;
      // The sends in progress end on their own (other async calls): wait for them, at most MAIL_DRAIN_MS.
      for (;;) {
        if (mailInFlight === 0 || Date.now() >= until) break;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      await mail.close();
      mailDigest = null;
      mailStarted = null;
      mailOwned = false;
      logger.info(missing
        ? 'the SMTP host was removed: the mail component is closed (no mail is sent until a host is set)'
        : 'the mail transport settings changed: the mail component starts again with them');
    }
    // No SMTP host: mail is not configured (the boot warns once).
    if (missing) return false;
    const platformDB = require('storages').platformDB;
    if (!platformDB || typeof platformDB.getAllMailTemplates !== 'function') {
      throw errors.unexpectedError('in-process mail: PlatformDB is not initialised: storages.init() must run before any sendmail call.');
    }
    mailStarting = true;
    try {
      await mail.init({
        getAllMailTemplates: platformDB.getAllMailTemplates.bind(platformDB),
        smtp: emailSettings.smtp,
        from: emailSettings.from,
        defaultLang: typeof emailSettings.defaultLang === 'string' && emailSettings.defaultLang !== '' ? emailSettings.defaultLang : 'en',
        rules: () => mailTemplateRules(getConfigSync())
      });
    } finally {
      mailStarting = false;
    }
    mailDigest = digest;
    mailStarted = mail._internal?.state ?? null;
    mailOwned = true;
    mailInFlight++;
    return true;
  });
  mailChain = run.catch(() => {});
  return await run;
}

/**
 * Runs `send` on the in-process mail component of this process, started
 * (again) with `emailSettings` when needed (see acquireInProcessMail), and
 * counted while in progress (a restart waits for it). Answers
 * `{ sent: false }` without calling `send` when mail is not configured (no
 * SMTP host).
 */
export async function withInProcessMail<T> (emailSettings: InProcessSettings, send: () => Promise<T>): Promise<{ sent: true; result: T } | { sent: false }> {
  if (!await acquireInProcessMail(emailSettings)) return { sent: false };
  try {
    return { sent: true, result: await send() };
  } finally {
    mailInFlight--;
  }
}

function _sendmailInProcess (emailSettings: EmailSettings, template: string, recipient: Recipient, subs: Substitutions, lang: string, callback: MailCallback): void {
  (async () => {
    const mail = require('mail');
    // No SMTP host: mail is not configured (the boot warns once). The send
    // is skipped like a switched-off mail class, not reported as a failure.
    // (A component started elsewhere in this process without a host is used as it is.)
    const done = await withInProcessMail<MailResponse>(emailSettings, () => mail.send({
      type: template,
      lang,
      recipient,
      substitutions: subs
    }));
    if (!done.sent) {
      logger.debug('Mail not configured (services.email.smtp.host is not set): ' + template + ' mail not sent');
      return null;
    }
    return done.result;
  })().then(
    (res) => callback(null, res),
    (err) => {
      if (err && err.id === 'unknown-resource') {
        const message = 'in-process mail: no template found for ' + template + '/' + lang;
        logger.error('Sending email failed (in-process): ' + message);
        const failure = markLogged(errors.unexpectedError(message));
        Object.defineProperty(failure, TEMPLATE_MISSING, { value: true, enumerable: false });
        return callback(failure);
      }
      // Transport/config errors can carry internal detail (SMTP host,
      // connection failures): same operator-only rule as parseError.
      const detail = err instanceof Error ? err.message : String(err);
      const refusal = recipientRefusal(err);
      if (refusal === 'rejected') {
        // The address the account gave was refused (unknown domain or
        // mailbox): user input, not a fault of this server. The message
        // carries the SMTP server's reply.
        logger.warn('Sending email failed (in-process): ' + template + ' mail, recipient rejected: ' + detail);
        const failure = markLogged(errors.unexpectedError(GENERIC_SENDMAIL_ERROR));
        Object.defineProperty(failure, RECIPIENT_REJECTED, { value: true, enumerable: false });
        return callback(failure);
      } else if (refusal === 'deferred') {
        // A temporary refusal (greylisting, mailbox full): not a fault of
        // this server either, but the mail is lost, nothing re-sends it.
        logger.warn('Sending email failed (in-process): ' + template + ' mail, recipient deferred by the SMTP server (temporary), not sent and not retried: ' + detail);
        const failure = markLogged(errors.unexpectedError(GENERIC_SENDMAIL_ERROR));
        Object.defineProperty(failure, RECIPIENT_DEFERRED, { value: true, enumerable: false });
        return callback(failure);
      } else {
        logger.error('Sending email failed (in-process): ' + template + ' mail: ' + detail);
      }
      return callback(markLogged(errors.unexpectedError(GENERIC_SENDMAIL_ERROR)));
    }
  );
}
type MailResponse = { ok: boolean; status: number; body: unknown };

/**
 * Ceiling on one HTTP send (Mandrill, mail microservice), answer body
 * included: past it the send is a logged failure, never a hang. The
 * in-process path bounds each SMTP wait the same (mail
 * emailTemplatesDelivery.ts, unless `services.email.smtp` sets its own).
 */
const MAIL_HTTP_TIMEOUT_MS = 30 * 1000;

/**
 * Exposed for tests: the ceiling `_sendmail` applies; `mailComponent`, the
 * in-process mail component the helper starts (null: the `mail` package), so a
 * test can hold a start in progress.
 */
export const _internal: { httpTimeoutMs: number; mailComponent: unknown } = { httpTimeoutMs: MAIL_HTTP_TIMEOUT_MS, mailComponent: null };

function _sendmail (url: string, data: MicroserviceData | MandrillData, cb: MailCallback): void {
  fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
    signal: AbortSignal.timeout(_internal.httpTimeoutMs)
  }).then(async (res) => {
    let body: unknown = null;
    try { body = await res.json(); } catch (_) { /* non-JSON response */ }
    if (!res.ok) return cb(parseError(url, null, { ok: res.ok, status: res.status, body }));
    cb(null, { ok: res.ok, status: res.status, body });
  }, (err: Error) => {
    cb(parseError(url, err, null));
  });
}
function parseError (url: string, err: Error | null, res: MailResponse | null): Error {
  let detail: string;
  // 1. Mail service answered with an error payload
  if (res != null && res.body != null && typeof res.body === 'object' && 'error' in res.body && (res.body as { error: unknown }).error != null) {
    detail = 'mail-service answered with the following error:\n' + String((res.body as { error: unknown }).error);
  } else {
    // 2. HTTP-layer failure (fetch reject or non-2xx without error body)
    const errorMsg = err != null ? err.message : `HTTP ${res?.status ?? 'unknown'}`;
    let hint = '';
    if (err != null && err.name === 'TimeoutError') {
      hint = `No answer within ${_internal.httpTimeoutMs} ms: `;
    } else if (errorMsg.match(/certificate/i)) {
      hint = 'Trying to do SSL but certificates are invalid: ';
    } else if (errorMsg.match(/not found|ENOTFOUND|ECONNREFUSED/i)) {
      hint = 'Endpoint seems unreachable: ';
    }
    detail = `could not reach mail-service at: ${url}.\n${hint}${errorMsg}`;
  }
  logger.error('Sending email failed, ' + detail);
  return markLogged(errors.unexpectedError(GENERIC_SENDMAIL_ERROR));
}

type MailCallback = (error?: Error | null, res?: MailResponse | null) => unknown;
type Recipient = {
  email: string;
  name: string;
  type: string | undefined | null;
};
type EmailSettings = {
  method: EmailMethod;
  url: string;
  key: string;
  welcomeTemplate: string;
  resetPasswordTemplate: string;
  smtp?: { host?: string; [k: string]: unknown };
  from?: string;
  defaultLang?: string;
  mergeLanguage?: string | null;
};
type EmailMethod = 'mandrill' | 'microservice' | 'in-process';
type MandrillData = {
  key: string;
  template_name: string;
  template_content: Array<string>;
  message: MandrillMessage;
};
type MandrillMessage = {
  to: Recipient[];
  global_merge_vars: Array<MandrillSubstitution>;
  tags: Array<string>;
  merge_language?: 'handlebars' | 'mailchimp';
};
type MandrillSubstitution = {
  name: string;
  content: string;
};
type MicroserviceData = {
  key: string;
  to: Recipient;
  substitutions: Substitutions;
};
type Substitutions = {
  [x: string]: string;
};
