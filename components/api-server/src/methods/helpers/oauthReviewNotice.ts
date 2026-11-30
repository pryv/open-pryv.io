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
import { appStreamId, PORTAL_APP_ID } from 'oauth2/src/developer/apps.ts';
import { sendmail, isLoggedMailFailure } from './mailing.ts';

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
 * logged and never undoes the decision.
 */

const logger = getLogger('methods:oauthReviewNotice');

export const APP_DECISION_EVENT_TYPE = 'oauth-app/decision';
export const PUBLISHER_DECISION_EVENT_TYPE = 'oauth-publisher/decision';
/** The stream of the developer space in an account (the parent of its app streams). */
export const DEVELOPER_SPACE_STREAM_ID = ':_cmc:apps:' + PORTAL_APP_ID;
const TEMPLATE = 'oauth-review-decision';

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
};

/** What was left in the account. */
export type NoticeOutcome = { event: boolean; mail: boolean };

type SendFn = typeof sendmail;
type EmailSettings = Parameters<typeof sendmail>[0] & { oauthReviewDecisionTemplate?: string };

/** The account's username when it is an account of this core, else null (its home core is another one). */
export async function localUsernameOf (userId: string | undefined | null): Promise<string | null> {
  if (typeof userId !== 'string' || userId.length === 0) return null;
  try {
    return (await (await getUsersRepository()).getUsernameForUserId(userId)) ?? null;
  } catch {
    return null;
  }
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

async function createStreamIfAbsent (userId: string, id: string, parentId: string, name: string): Promise<void> {
  const mall = await getMall();
  const seconds = Date.now() / 1000;
  try {
    await mall.streams.create(userId, { id, name, parentId, created: seconds, createdBy: 'system', modified: seconds, modifiedBy: 'system' });
  } catch (err) {
    if ((err as { id?: string } | null)?.id !== ErrorIds.ItemAlreadyExists) throw err;
  }
}

/** The decision event in the account (its streams created when absent). */
async function writeNoticeEvent (userId: string, notice: ReviewNotice, now: number): Promise<boolean> {
  try {
    await createStreamIfAbsent(userId, DEVELOPER_SPACE_STREAM_ID, ':_cmc:apps', 'Developer space');
    let streamId = DEVELOPER_SPACE_STREAM_ID;
    if (notice.subject === 'app' && typeof notice.clientId === 'string') {
      streamId = appStreamId(notice.clientId);
      await createStreamIfAbsent(userId, streamId, DEVELOPER_SPACE_STREAM_ID, notice.clientId);
    }
    const seconds = now / 1000;
    const mall = await getMall();
    await mall.events.create(userId, {
      id: cuid(),
      streamIds: [streamId],
      type: notice.subject === 'app' ? APP_DECISION_EVENT_TYPE : PUBLISHER_DECISION_EVENT_TYPE,
      time: seconds,
      content: {
        act: notice.act,
        ...(notice.clientId != null ? { clientId: notice.clientId } : {}),
        status: notice.status,
        ...(notice.level != null ? { level: notice.level } : {}),
        ...(notice.reason != null ? { reason: notice.reason } : {}),
        at: now
      },
      created: seconds,
      createdBy: 'system',
      modified: seconds,
      modifiedBy: 'system'
    });
    return true;
  } catch (err) {
    logger.warn('review decision taken, but its notice in the developer\'s account was not written', { error: String((err as Error)?.message ?? err) });
    return false;
  }
}

/** The decision mail to the account; whether it went out. */
export async function mailNotice (config: ConfigLike, user: { id: string; username: string }, notice: ReviewNotice,
  deps: { send?: SendFn } = {}): Promise<boolean> {
  try {
    const emailSettings = config.get('services:email') as EmailSettings | null | undefined;
    if (emailSettings == null || !describeMailCapability(config).ok) return false;
    if (!isMailKindSwitchedOn(emailSettings, 'oauthReviewDecision')) return false;
    const account = await (await getUsersRepository()).getUserByUsername(user.username);
    const email = account?.email;
    if (typeof email !== 'string' || email === '') return false;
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
      REASON: notice.reason ?? ''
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
 * this core (else nothing: `{ event: false, mail: false }`).
 */
export async function noticeDecision (config: ConfigLike, userId: string | undefined | null, notice: ReviewNotice,
  deps: { send?: SendFn; now?: number } = {}): Promise<NoticeOutcome> {
  const username = await localUsernameOf(userId);
  if (username == null) return { event: false, mail: false };
  const now = deps.now ?? Date.now();
  const event = await writeNoticeEvent(userId as string, notice, now);
  const mail = await mailNotice(config, { id: userId as string, username }, notice, deps);
  return { event, mail };
}
