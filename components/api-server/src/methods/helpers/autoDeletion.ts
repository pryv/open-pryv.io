/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { getLogger } from '@pryv/boiler';
import type { ConfigLike } from '@pryv/boiler';
import { getStorageLayer, getUserAccountStorage } from 'storage';
import { store as delegationStore, STATUS as DELEGATION_STATUS } from 'delegation';
import { describeMailCapability, isMailKindSwitchedOn } from 'business/src/emails/mailCapability.ts';
import type { MailKind } from 'business/src/emails/mailCapability.ts';
import { isStoredEmailHeldElsewhere, isEmailHeldByAnother } from 'business/src/emails/heldAddress.ts';
import type { EmailRowsIndex } from 'business/src/emails/heldAddress.ts';
import { listViews as listEmailViews } from 'business/src/emails/container.ts';
import { isProvedOwnership } from 'business/src/emails/constants.ts';
import { getPlatform } from 'platform';
import { getUsersRepository } from 'business/src/users/index.ts';
import type { AutoDeletionConfig } from 'business/src/autoDeletion/config.ts';
import { createAutoDeletionState } from 'business/src/autoDeletion/state.ts';
import type { Setting, Bookkeeping, AccountStorage } from 'business/src/autoDeletion/state.ts';
import { effectivePolicy, evaluate, nextReminderAt, DAY_SECONDS } from 'business/src/autoDeletion/deadline.ts';
import type { Policy, Evaluation } from 'business/src/autoDeletion/deadline.ts';
import { activityOf } from 'business/src/accesses/accountActivity.ts';
import type { AccountActivity } from 'business/src/accesses/accountActivity.ts';
import { buildMallForCmc } from './cmcMall.ts';
import { sendmail, isLoggedMailFailure, isRecipientRejected, isRecipientDeferred, isTemplateMissing, mailLanguage } from './mailing.ts';
import { availableActions, availableTriggers, autoDeletionConfig } from './autoDeletionPolicy.ts';

/**
 * What `account.getAutoDeletion` / `account.setAutoDeletion` need to know
 * about one account (its activity, whether it can receive mail, whether an
 * operator preset covers it), the view they answer, and the confirmation
 * mail sent on every change of the setting.
 */

const logger = getLogger('methods:accountAutoDeletion');

type UserRef = { id: string; username: string };
type AccessRow = {
  type?: string;
  lastUsed?: number | null;
  clientData?: { cmc?: { role?: unknown } | null; delegation?: { kind?: unknown } | null } | null;
};
type EmailSettings = Parameters<typeof sendmail>[0] & {
  defaultLang?: string;
};

export type MailState = 'available' | 'no-email' | 'not-configured';

export type AccountFacts = {
  activity: AccountActivity;
  email: string | null;
  /** Another account holds `email` on the platform (`mail` is then `no-email`). */
  emailHeld?: boolean;
  language: string | null;
  mail: MailState;
  /** The account has an email address and the core can send mail. */
  notifiable: boolean;
  /** A group account: it has member accesses. */
  isGroup: boolean;
  /** Under a delegation: it has an active delegate. */
  isControlled: boolean;
  /** An operator preset covers this account (plain account that can receive mail). */
  presetApplies: boolean;
  /** Account use is recorded (`accessTracking.isActive`): an inactivity schedule can run. */
  inactivityMeasurable: boolean;
  /** The holder may delete the account themselves (`user-account.delete` lists `personalToken`). */
  selfDeletionAllowed: boolean;
};

export async function getState () {
  return createAutoDeletionState(await getUserAccountStorage() as unknown as AccountStorage);
}

async function findAccesses (user: UserRef): Promise<AccessRow[]> {
  const accesses = (await getStorageLayer()).accesses;
  return await new Promise((resolve, reject) => {
    accesses.find(user, {}, null, (err: Error | null, rows: AccessRow[]) => err != null ? reject(err) : resolve(rows ?? []));
  });
}

/** True when the account has an active delegate; an unreadable state counts as controlled. */
async function hasActiveDelegate (userId: string): Promise<boolean> {
  try {
    const mall = await buildMallForCmc();
    // One active anchor is enough: read by status, nothing opened.
    const anchors = await delegationStore.listAnchorsStored(mall as unknown as Parameters<typeof delegationStore.listAnchorsStored>[0], userId,
      { status: DELEGATION_STATUS.ACTIVE, limit: 1 });
    return anchors.length > 0;
  } catch (err) {
    logger.warn(`auto-deletion: delegation state of user ${userId} not readable, counted as controlled: ${err instanceof Error ? err.message : String(err)}`);
    return true;
  }
}

/**
 * `now` (pryv seconds) is the clock activity is read against; the sweep passes its own.
 * `emailRows` (the sweep): the email rows read once for the pass
 * (`Platform.getUniqueValueIndex`), so that, in cleartext mode, the held
 * check of each account is not one scan of the email rows; null in hashed
 * mode (one exact read per account) and when not given.
 */
export async function loadAccountFacts (config: ConfigLike, user: UserRef, now?: number, emailRows?: () => Promise<EmailRowsIndex | null>): Promise<AccountFacts> {
  const accesses = await findAccesses(user);
  const account = await (await getUsersRepository()).getUserById(user.id) as { email?: unknown; language?: unknown } | null;
  const email = typeof account?.email === 'string' && account.email !== '' ? account.email : null;
  const language = typeof account?.language === 'string' && account.language !== '' ? account.language : null;
  const mailOk = describeMailCapability(config).ok;
  // An address another account holds is not this account's inbox: the
  // account counts as one without an address (blocked "no-email", no preset).
  // A failed lookup throws: the account is not judged on a guess.
  const emailHeld = mailOk && email != null && await isEmailHeldByAnother(await getPlatform(), user.username, email, emailRows != null ? await emailRows() : null);
  const mail: MailState = !mailOk ? 'not-configured' : (email == null || emailHeld) ? 'no-email' : 'available';
  const isGroup = accesses.some((a) => a?.type === 'shared' && a.clientData?.cmc?.role === 'member');
  const isControlled = await hasActiveDelegate(user.id);
  const notifiable = mail === 'available';
  return {
    activity: activityOf(accesses, now, { countApps: autoDeletionConfig(config).inactivity.countAppUse }),
    email,
    emailHeld,
    language,
    mail,
    notifiable,
    isGroup,
    isControlled,
    presetApplies: notifiable && !isGroup && !isControlled,
    inactivityMeasurable: availableTriggers(config).includes('inactivity'),
    selfDeletionAllowed: availableActions(config).includes('delete')
  };
}

export type Schedule = { policy: Policy | null; evaluation: Evaluation };

export function computeSchedule (config: AutoDeletionConfig, setting: Setting | null, facts: AccountFacts, prev: Bookkeeping | null, now: number): Schedule {
  const policy = effectivePolicy(setting, config, facts.presetApplies);
  // Suspended: the schedule is the stored one (use of the account no longer
  // moves it; only a reactivation, which recomputes it from scratch, does).
  if (prev?.suspended != null) return { policy, evaluation: { bookkeeping: prev, reminder: null, due: false } };
  const evaluation = evaluate({
    policy,
    activity: facts.activity,
    prev,
    now,
    config,
    notifiable: facts.notifiable,
    acknowledgedNoReminders: setting?.acknowledgedNoReminders === true,
    inactivityMeasurable: facts.inactivityMeasurable
  });
  return { policy, evaluation };
}

/** The answer of `account.getAutoDeletion` (times in pryv seconds). */
export function buildView (opts: {
  config: ConfigLike;
  adConfig: AutoDeletionConfig;
  setting: Setting | null;
  facts: AccountFacts;
  prev: Bookkeeping | null;
  schedule: Schedule;
  now: number;
  /** The account's own username (the view is answered to its own sessions). */
  username?: string;
}): Record<string, unknown> {
  const { config, adConfig, setting, facts, prev, schedule, now } = opts;
  const { policy } = schedule;
  const b = schedule.evaluation.bookkeeping;
  const effective: Record<string, unknown> = policy == null
    ? { source: 'none', mode: 'never', action: 'delete' }
    : { source: policy.source, mode: policy.mode, action: policy.action };
  if (policy?.mode === 'date') effective.date = policy.date;
  if (policy?.mode === 'inactivity') effective.inactivityDays = policy.inactivityDays;

  const floor = prev?.lastActivity?.max ?? null;
  const at = facts.activity.at;
  const max = at == null ? floor : (floor == null ? at : Math.max(floor, at));
  return {
    ...(opts.username != null ? { username: opts.username } : {}),
    effective,
    setting,
    lastActivity: {
      personal: facts.activity.personal,
      app: facts.activity.app,
      delegate: facts.activity.delegate,
      max,
      by: facts.activity.by
    },
    deadline: b?.deadline ?? null,
    deleteAt: b?.deleteAt ?? b?.deadline ?? null,
    deadlineReason: b?.deadlineReason ?? null,
    nextReminderAt: nextReminderAt(policy, b, adConfig, now),
    remindersSent: (b?.reminders.sent ?? []).filter((s) => s.skipped !== true).map((s) => ({ leadDays: s.leadDays, at: s.at })),
    blocked: b?.blocked ?? null,
    mail: facts.mail,
    bounds: { minDays: adConfig.inactivity.minDays, maxDays: adConfig.inactivity.maxDays, minLeadDays: adConfig.date.minLeadDays },
    userOverride: adConfig.userOverride,
    allowUserOptOut: adConfig.allowUserOptOut,
    actions: availableActions(config),
    // Suspended before its erasure: locked until `eraseAt` unless reactivated.
    suspended: prev?.suspended != null,
    suspendedAt: prev?.suspended?.at ?? null,
    eraseAt: prev?.suspended?.eraseAt ?? null
  };
}

function joinUrl (base: string, path: string): string {
  return base.endsWith('/') ? base + path : base + '/' + path;
}

export function formatInstant (seconds: number, lang: string): string {
  const locale = lang === 'fr' ? 'fr-FR' : 'en-GB';
  return new Date(seconds * 1000).toLocaleString(locale, {
    year: 'numeric', month: 'long', day: 'numeric', hour: '2-digit', minute: '2-digit', timeZone: 'UTC', timeZoneName: 'short'
  });
}

/**
 * Template variables of the confirmation. Mail templates only test locals, so
 * the trigger comes both as `TRIGGER` and as one flag per value.
 */
export function confirmationSubstitutions (config: ConfigLike, user: UserRef, schedule: Schedule, lang: string, now: number): Record<string, string> {
  const { policy } = schedule;
  const b = schedule.evaluation.bookkeeping;
  const scheduled = policy != null && policy.mode !== 'never' && b != null;
  const deleteAt = scheduled ? (b.deleteAt ?? b.deadline) : null;
  const trigger = scheduled ? policy.mode : 'none';
  const accountApp = config.get('service:account');
  const accountAppUrl = typeof accountApp === 'string' ? accountApp : '';
  // A deletion with a grace: the account is suspended at the deadline and
  // erased `graceDays` later (the date shown is from the deadline: a pass
  // suspends it at the deadline or shortly after).
  const graceDays = autoDeletionConfig(config).suspension.graceDays;
  const suspension = scheduled && policy.action === 'delete' && graceDays > 0;
  return {
    USERNAME: user.username,
    DEADLINE: deleteAt != null ? formatInstant(deleteAt, lang) : '',
    SUSPENSION: suspension ? 'true' : '',
    GRACE_DAYS: suspension ? String(graceDays) : '',
    ERASE_DATE: suspension && deleteAt != null ? formatInstant(deleteAt + graceDays * DAY_SECONDS, lang) : '',
    // A suspension lifted (`account.reactivate`, or a change of policy); `DATE_CLEARED`: the holder's past date removed.
    REACTIVATED: '',
    DATE_CLEARED: '',
    DAYS_LEFT: deleteAt != null ? String(Math.max(0, Math.ceil((deleteAt - now) / DAY_SECONDS))) : '',
    TRIGGER: trigger,
    SCHEDULED: scheduled ? 'true' : '',
    TRIGGER_DATE: trigger === 'date' ? 'true' : '',
    TRIGGER_INACTIVITY: trigger === 'inactivity' ? 'true' : '',
    INACTIVITY_DAYS: trigger === 'inactivity' ? String(policy!.inactivityDays) : '',
    ACTION: scheduled ? policy.action : '',
    ACCOUNT_APP_URL: accountAppUrl,
    EXPORT_URL: accountAppUrl !== '' ? joinUrl(accountAppUrl, 'account/data') : ''
  };
}

/**
 * The auto-deletion mails: the mail class (its switch is
 * `services.email.send<Class>`, see `mailSwitchKey`), the template key under
 * `services.email` and the default template name.
 */
export const AUTO_DELETION_MAILS = Object.freeze({
  scheduled: { flag: 'accountDeletionScheduled', templateKey: 'accountDeletionScheduledTemplate', template: 'account-deletion-scheduled' },
  reminder: { flag: 'accountDeletionReminder', templateKey: 'accountDeletionReminderTemplate', template: 'account-deletion-reminder' },
  blocked: { flag: 'accountDeletionBlocked', templateKey: 'accountDeletionBlockedTemplate', template: 'account-deletion-blocked' },
  // The account suspended before its erasure, then the day before it.
  suspended: { flag: 'accountSuspended', templateKey: 'accountSuspendedTemplate', template: 'account-suspended' }
} satisfies Record<string, { flag: MailKind; templateKey: string; template: string }>);
export type AutoDeletionMail = keyof typeof AUTO_DELETION_MAILS;
export type MailOutcome = 'sent' | 'off' | 'rejected' | 'no-template' | 'failed';

/**
 * Send one auto-deletion mail to the account's address (or to `to`: another
 * proved address of the account, a reminder's copy). `off`: the mail is
 * switched off, or the account cannot receive mail. `rejected`: the mail
 * server refused (or deferred) this recipient, or the account's own address
 * is held by another account. `no-template`: this core has no template for
 * the mail (in the account's language nor the default one), a gap in its
 * template set, not an outage: not sent, never recorded as sent. `failed`:
 * any other failure, the transport's. Never throws: a failure is logged.
 * `refusal`, when given, is told whether a `rejected` holds for good
 * (`permanent`: the mail server rejected the address, or another account
 * holds it) or is a deferral (`temporary`: the mail server asked to try
 * later).
 */
export async function sendAutoDeletionMail (config: ConfigLike, kind: AutoDeletionMail, user: UserRef, facts: AccountFacts,
  substitutionsFor: (lang: string) => Record<string, string>, to?: { email: string },
  refusal?: (kind: 'permanent' | 'temporary') => void): Promise<MailOutcome> {
  const mail = AUTO_DELETION_MAILS[kind];
  let template: string = mail.template;
  let lang = '';
  try {
    const emailSettings = config.get('services:email') as EmailSettings | null | undefined;
    if (emailSettings == null) return 'off';
    // The account's own address held by another account (`loadAccountFacts`,
    // or found at the send): a notice not given, never one switched off, so
    // it is not recorded as given (`rejected`: retried, logged once by the
    // sweep). A failed lookup is a failed send, retried. The live lookup runs
    // after the switched-off cases, so a mail that would not be sent anyway
    // does not read the platform.
    if (to == null && facts.emailHeld === true) {
      refusal?.('permanent');
      return 'rejected';
    }
    if (to == null && (!facts.notifiable || facts.email == null)) return 'off';
    if (to != null && (facts.mail === 'not-configured' || to.email === '')) return 'off';
    if (!isMailKindSwitchedOn(emailSettings, mail.flag)) return 'off';
    if (to == null && await isStoredEmailHeldElsewhere(user.username, facts.email, `auto-deletion ${kind} mail`, logger)) {
      refusal?.('permanent');
      return 'rejected';
    }
    lang = facts.language || emailSettings.defaultLang || 'en';
    const configured = (emailSettings as Record<string, unknown>)[mail.templateKey];
    if (typeof configured === 'string' && configured !== '') template = configured;
    const recipient = to != null ? { email: to.email, name: to.email, type: 'to' } : { email: facts.email as string, name: user.username, type: 'to' };
    await new Promise<void>((resolve, reject) => {
      sendmail(emailSettings, template, recipient, substitutionsFor(lang), lang,
        (err?: Error | null) => (err != null ? reject(err) : resolve()));
    });
    return 'sent';
  } catch (err: unknown) {
    if (isTemplateMissing(err)) {
      logger.warn(`auto-deletion ${kind} mail for user "${user.username}" not sent: no mail template "${template}" in language "${mailLanguage(lang)}" nor in the default language ` +
        '(add it with bin/mail.js templates set); not recorded as sent, so what it announces waits for it');
      return 'no-template';
    }
    if (!isLoggedMailFailure(err)) {
      logger.warn(`auto-deletion ${kind} mail for user "${user.username}" not sent: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (isRecipientRejected(err)) {
      refusal?.('permanent');
      return 'rejected';
    }
    if (isRecipientDeferred(err)) {
      refusal?.('temporary');
      return 'rejected';
    }
    return 'failed';
  }
}

/**
 * The account's other addresses a reminder is copied to: those whose
 * ownership was proved (a mailed link or code, or the operator), never a
 * pending or a merely asserted one, nor the primary (`primary`, in any case),
 * nor an address in `exclude` (addresses never copied).
 */
export async function reminderCopyAddresses (userId: string, primary: string | null, exclude: Array<string | null | undefined> = []): Promise<string[]> {
  const seen = new Set<string>();
  for (const address of [primary, ...exclude]) {
    if (typeof address === 'string') seen.add(address.trim().toLowerCase());
  }
  const out: string[] = [];
  for (const view of await listEmailViews(userId, primary)) {
    if (view.primary || !isProvedOwnership(view) || typeof view.value !== 'string') continue;
    const key = view.value.trim().toLowerCase();
    if (key === '' || seen.has(key)) continue;
    seen.add(key);
    out.push(view.value);
  }
  return out;
}

/**
 * Copies of a reminder to the account's other proved addresses
 * (`reminderCopyAddresses`), each one not held by another account. Best
 * effort: the notice is the primary's; a copy not sent is logged, never
 * retried, and a transport failure ends the copies of this reminder. Returns
 * how many went out. Never throws. `exclude`: addresses never copied (see
 * `reminderCopyAddresses`).
 */
export async function sendReminderCopies (config: ConfigLike, user: UserRef, facts: AccountFacts,
  substitutionsFor: (lang: string) => Record<string, string>, exclude: Array<string | null | undefined> = [],
  kind: 'reminder' | 'suspended' = 'reminder'): Promise<number> {
  let addresses: string[];
  try {
    addresses = await reminderCopyAddresses(user.id, facts.email, exclude);
  } catch (err: unknown) {
    logger.warn(`auto-deletion reminder copies for user "${user.username}" not sent: addresses not readable: ${err instanceof Error ? err.message : String(err)}`);
    return 0;
  }
  let sent = 0;
  for (const email of addresses) {
    try {
      if (await isStoredEmailHeldElsewhere(user.username, email, 'auto-deletion reminder copy', logger)) continue;
    } catch (err: unknown) {
      logger.warn(`auto-deletion reminder copy for user "${user.username}" not sent: ${err instanceof Error ? err.message : String(err)}`);
      continue;
    }
    const outcome = await sendAutoDeletionMail(config, kind, user, facts, substitutionsFor, { email });
    if (outcome === 'sent') sent++;
    // Not reported to the sweep: the pass's mail-down state is the primary
    // mails' (the next account's primary finds a failed transport itself).
    if (outcome === 'failed' || outcome === 'off' || outcome === 'no-template') break;
  }
  return sent;
}

/**
 * Send the confirmation of a setting change; true when it went out. Never
 * throws: a failure is logged and the change stands. `extra`: more template
 * variables (an administrator's change: `BY_OPERATOR`, `OPERATOR_REASON`).
 */
export async function sendConfirmation (config: ConfigLike, user: UserRef, facts: AccountFacts, schedule: Schedule, now: number,
  extra: Record<string, string> = {}): Promise<boolean> {
  return await sendAutoDeletionMail(config, 'scheduled', user, facts,
    (lang) => ({ ...confirmationSubstitutions(config, user, schedule, lang, now), BY_OPERATOR: '', OPERATOR_REASON: '', ...extra })) === 'sent';
}
