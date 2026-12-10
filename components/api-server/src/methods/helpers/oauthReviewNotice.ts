/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { getLogger } from '@pryv/boiler';
import type { ConfigLike } from '@pryv/boiler';
import { createId as cuid } from '@paralleldrive/cuid2';
import { ErrorIds } from 'errors';
import { getMall } from 'mall';
import { describeMailCapability, isMailKindSwitchedOn } from 'business/src/emails/mailCapability.ts';
import { getUsersRepository } from 'business/src/users/index.ts';
import { isStoredEmailHeldElsewhere } from 'business/src/emails/heldAddress.ts';
import { appStreamId, PORTAL_APP_ID } from 'oauth2/src/developer/apps.ts';
import { sendmail, isLoggedMailFailure } from './mailing.ts';
import { createMallEventChangeNotifier } from './eventChangeNotifications.ts';

/**
 * What a reviewer's decision about a developer's application, or about a
 * publisher, leaves in the developer's own account, when the act runs on
 * that account's home core (another core holds no data of the account: the
 * decision stands, nothing is written in the account, no mail is sent):
 *
 * - an event of the developer space: `oauth-app/decision` on the app's
 *   stream (`:_cmc:apps:pryv-platform-portal:<clientId>`, read by its team),
 *   or `oauth-publisher/decision` on the developer space's stream;
 * - one mail to the account (template `oauth-review-decision`, switch
 *   `services.email.sendOauthReviewDecision`).
 *
 * Both carry the act, the resulting status or level and the reviewer's reason
 * (addressed to the developer), never who reviewed. Best effort: a failure is
 * logged and never undoes the decision. The caller records the decision
 * first; the mail is waited for at most NOTICE_MAIL_WAIT_MS (past it the
 * answer says `mail: false` and the send goes on, logged).
 *
 * A decision event is a notice, not the record: anyone holding the stream
 * (the team) may write events of that type there. A genuine one has
 * `createdBy` and `modifiedBy` both `system` (no access writes that value);
 * the authoritative state is the client row (`oauthApps.get`) and the
 * account's audit trail. A stream is created only under an existing parent:
 * an account without `:_cmc:apps` gets no event (logged).
 */

const logger = getLogger('methods:oauthReviewNotice');
const notifyStoredEventChange = createMallEventChangeNotifier(logger);

export const APP_DECISION_EVENT_TYPE = 'oauth-app/decision';
export const PUBLISHER_DECISION_EVENT_TYPE = 'oauth-publisher/decision';
/** The stream of the developer space in an account (the parent of its app streams). */
export const DEVELOPER_SPACE_STREAM_ID = ':_cmc:apps:' + PORTAL_APP_ID;
const TEMPLATE = 'oauth-review-decision';
/** How long a decision's answer waits for its mail (the send goes on past it). */
export const NOTICE_MAIL_WAIT_MS = 3000;

/** What a decision notice says. */
export type ReviewNotice = {
  subject: 'app' | 'publisher';
  /** The act: approve, approveSubmission, rejectSubmission, unvalidate, suspend, resume; publisher: decide. */
  act: string;
  clientId?: string;
  appName?: string | null;
  /** The status after the act (a client's or the publisher's). */
  status: string;
  /** A client's level after the act. */
  level?: string;
  reason: string | null;
  /** A rejected submission whose content was already applied (it stays live). */
  applied?: boolean;
};

/** What was left in the account. */
export type NoticeOutcome = { event: boolean; mail: boolean };

type SendFn = typeof sendmail;
type EmailSettings = Parameters<typeof sendmail>[0] & { oauthReviewDecisionTemplate?: string };

/**
 * The account's username when it is an account of this core, else null (its
 * home core is another one). A lookup error goes through (never read as
 * "not on this core").
 */
export async function localUsernameOf (userId: string | undefined | null): Promise<string | null> {
  if (typeof userId !== 'string' || userId.length === 0) return null;
  return (await (await getUsersRepository()).getUsernameForUserId(userId)) ?? null;
}

/**
 * The stream `id` of the account, created under `parentId` when absent;
 * false (nothing created) when the parent is absent. Another stream of the
 * same name under that parent is not taken for it (the create is refused).
 */
export async function ensureDeveloperStream (userId: string, id: string, parentId: string, name: string, createdBy: string, now: number = Date.now()): Promise<boolean> {
  const mall = await getMall();
  if (await mall.streams.getOneWithNoChildren(userId, id) != null) return true;
  if (await mall.streams.getOneWithNoChildren(userId, parentId) == null) return false;
  const seconds = now / 1000;
  try {
    await mall.streams.create(userId, { id, name, parentId, created: seconds, createdBy, modified: seconds, modifiedBy: createdBy });
  } catch (err) {
    if ((err as { id?: string } | null)?.id !== ErrorIds.ItemAlreadyExists) throw err;
    // Created meanwhile (then it is there), or a sibling holds the name (then it is not).
    if (await mall.streams.getOneWithNoChildren(userId, id) == null) throw err;
  }
  return true;
}

/** The words of the decision, as the mail says it. */
export function decisionWords (notice: ReviewNotice): string {
  if (notice.subject === 'publisher') {
    return ({ validated: 'validated', suspended: 'suspended', pending: 'waiting for a review', none: 'not validated' } as Record<string, string>)[notice.status] ?? notice.status;
  }
  return ({
    approve: 'approved as it stands (App Validated)',
    approveSubmission: 'your submission is approved (App Validated)',
    rejectSubmission: 'your submission is rejected',
    unvalidate: 'its app review is withdrawn',
    suspend: 'suspended',
    resume: 'resumed'
  } as Record<string, string>)[notice.act] ?? notice.act;
}

/** The template flag of each app act, and below of each publisher status (see `decisionFlags`). */
const ACT_FLAGS: Record<string, string> = {
  approve: 'ACT_APPROVE',
  approveSubmission: 'ACT_APPROVE_SUBMISSION',
  rejectSubmission: 'ACT_REJECT_SUBMISSION',
  unvalidate: 'ACT_UNVALIDATE',
  suspend: 'ACT_SUSPEND',
  resume: 'ACT_RESUME'
};
const STATUS_FLAGS: Record<string, string> = {
  validated: 'STATUS_VALIDATED',
  suspended: 'STATUS_SUSPENDED',
  pending: 'STATUS_PENDING',
  none: 'STATUS_NONE'
};

/** One flag per act and per publisher status, `'true'` for the notice's own ('' for the others). */
export function decisionFlags (notice: ReviewNotice): Record<string, string> {
  const flags: Record<string, string> = {};
  for (const [act, name] of Object.entries(ACT_FLAGS)) flags[name] = notice.subject === 'app' && notice.act === act ? 'true' : '';
  for (const [status, name] of Object.entries(STATUS_FLAGS)) flags[name] = notice.subject === 'publisher' && notice.status === status ? 'true' : '';
  return flags;
}

/**
 * The decision event in the account (its streams created when absent); false when it is not written
 * (the account has no `:_cmc:apps` stream, or a write failed), logged.
 */
async function writeNoticeEvent (user: { id: string; username: string }, notice: ReviewNotice, now: number): Promise<boolean> {
  const userId = user.id;
  try {
    if (!await ensureDeveloperStream(userId, DEVELOPER_SPACE_STREAM_ID, ':_cmc:apps', 'Developer space', 'system', now)) {
      logger.warn('review decision taken, but the developer\'s account has no :_cmc:apps stream: no notice event written');
      return false;
    }
    let streamId = DEVELOPER_SPACE_STREAM_ID;
    if (notice.subject === 'app' && typeof notice.clientId === 'string') {
      streamId = appStreamId(notice.clientId);
      await ensureDeveloperStream(userId, streamId, DEVELOPER_SPACE_STREAM_ID, notice.clientId, 'system', now);
    }
    const seconds = now / 1000;
    const mall = await getMall();
    const eventId = cuid();
    await mall.events.create(userId, {
      id: eventId,
      streamIds: [streamId],
      type: notice.subject === 'app' ? APP_DECISION_EVENT_TYPE : PUBLISHER_DECISION_EVENT_TYPE,
      time: seconds,
      content: {
        act: notice.act,
        ...(notice.clientId != null ? { clientId: notice.clientId } : {}),
        status: notice.status,
        ...(notice.level != null ? { level: notice.level } : {}),
        ...(notice.reason != null ? { reason: notice.reason } : {}),
        ...(notice.applied === true ? { applied: true } : {}),
        at: now
      },
      created: seconds,
      createdBy: 'system',
      modified: seconds,
      modifiedBy: 'system'
    });
    // No API call announces it: the account's listeners (the team's scoped
    // subscriptions and webhooks on the app stream included) are told here.
    notifyStoredEventChange(user, eventId); // never rejects
    return true;
  } catch (err) {
    logger.warn('review decision taken, but its notice in the developer\'s account was not written', { error: String((err as Error)?.message ?? err) });
    return false;
  }
}

/** The decision mail to the account (never to an address another account holds now); whether it went out. */
export async function mailNotice (config: ConfigLike, user: { id: string; username: string }, notice: ReviewNotice,
  deps: { send?: SendFn } = {}): Promise<boolean> {
  try {
    const emailSettings = config.get('services:email') as EmailSettings | null | undefined;
    if (emailSettings == null || !describeMailCapability(config).ok) return false;
    if (!isMailKindSwitchedOn(emailSettings, 'oauthReviewDecision')) return false;
    const account = await (await getUsersRepository()).getUserByUsername(user.username);
    const email = account?.email;
    if (typeof email !== 'string' || email === '') return false;
    if (await isStoredEmailHeldElsewhere(user.username, email, 'review decision notice', logger)) return false;
    const flag = (b: boolean) => (b ? 'true' : '');
    const substitutions: Record<string, string> = {
      USERNAME: user.username,
      SERVICE_NAME: String(config.get('service:name') ?? ''),
      PUBLISHER: flag(notice.subject === 'publisher'),
      APP_NAME: notice.appName ?? '',
      CLIENT_ID: notice.clientId ?? '',
      ACT: notice.act,
      STATUS: notice.status,
      LEVEL: notice.level ?? '',
      DECISION: decisionWords(notice),
      REASON: notice.reason ?? '',
      APPLIED: flag(notice.applied === true),
      // The template words the decision itself, in its language, on these
      // flags (a template may only test a value, not compare it).
      ...decisionFlags(notice)
    };
    const lang = account.language || emailSettings.defaultLang || 'en';
    const send = deps.send ?? sendmail;
    await new Promise<void>((resolve, reject) => {
      send(emailSettings, emailSettings.oauthReviewDecisionTemplate || TEMPLATE,
        { email, name: user.username, type: 'to' }, substitutions, lang,
        (err?: Error | null) => (err != null ? reject(err) : resolve()));
    });
    return true;
  } catch (err) {
    // A failed send is already logged by sendmail, at its own level.
    if (!isLoggedMailFailure(err)) {
      logger.warn('review decision notice mail not sent: ' + (err instanceof Error ? err.message : String(err)));
    }
    return false;
  }
}

/**
 * The notice of a decision in the account `userId`, when it is an account of
 * this core (else nothing: `{ event: false, mail: false }`). The mail is
 * waited for at most `mailWaitMs`: past it, `mail: false` is answered and the
 * send goes on in the background (its failure logged by the send itself).
 */
export async function noticeDecision (config: ConfigLike, userId: string | undefined | null, notice: ReviewNotice,
  deps: { send?: SendFn; now?: number; mailWaitMs?: number } = {}): Promise<NoticeOutcome> {
  let username: string | null;
  try {
    username = await localUsernameOf(userId);
  } catch (err) {
    logger.warn('review decision taken, but its account could not be looked up: no notice', { error: String((err as Error)?.message ?? err) });
    return { event: false, mail: false };
  }
  if (username == null) return { event: false, mail: false };
  const now = deps.now ?? Date.now();
  const event = await writeNoticeEvent({ id: userId as string, username }, notice, now);
  const sending = mailNotice(config, { id: userId as string, username }, notice, deps);
  let timer: NodeJS.Timeout | undefined;
  const waited = await Promise.race([
    sending,
    new Promise<'late'>((resolve) => { timer = setTimeout(() => resolve('late'), deps.mailWaitMs ?? NOTICE_MAIL_WAIT_MS); })
  ]);
  clearTimeout(timer);
  if (waited === 'late') {
    logger.info('review decision mail still being sent after ' + (deps.mailWaitMs ?? NOTICE_MAIL_WAIT_MS) + ' ms: answered as not sent, the send goes on');
    sending.then((sent) => logger.info('review decision mail sent late: ' + (sent ? 'delivered to the transport' : 'not sent')), () => {});
    return { event, mail: false };
  }
  return { event, mail: waited };
}
