/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * Account API methods of the developer space: the OAuth applications an
 * account registers and its publisher row (routes in routes/oauthApps.ts,
 * method ids declared in audit/src/apiMethods/oauthApps.ts, logic in
 * oauth2/src/developer/).
 *
 *   oauthApps.list           the account's applications
 *   oauthApps.get            one of them
 *   oauthApps.create         a new application (its secret answered once)
 *   oauthApps.submit         a draft event of the app's stream, applied or held for review
 *   oauthApps.withdraw       the review request taken back
 *   oauthApps.delete         the application, its tokens void everywhere
 *   oauthApps.rotateSecret   a new secret, answered once
 *   oauthApps.setTesters     the testers (usernames), replace-all
 *   oauthPublisher.get       the account's publisher row, the terms and policy in force
 *   oauthPublisher.request   ask for a publisher validation, accept the current terms
 *
 * The account's personal token or a delegate's token only (an app or shared
 * token, a group membership included, answers 403): team members write
 * drafts, tester proposals and thread messages with the events API, the
 * server acts on them only when the owner or a delegate submits. Every
 * method answers "unavailable" unless `oauth.clientRegistration.mode` is
 * `delegated` (read at each call). Acts are recorded in the account's trail.
 */

import type { MethodNext as Next, ResultBag } from './_types.ts';
import type { MethodContext as BaseMethodContext } from 'business/src/MethodContext.ts';
import { factory as errors, APIError } from 'errors';
import { ready, getLogger } from '@pryv/boiler';
import * as storages from 'storages';
import type { PlatformDB } from '../../../../storages/interfaces/platformStorage/PlatformDB.ts';
import { requirePersonalAccess } from './helpers/commonFunctions.ts';
import {
  listApps, getApp, createApp, submitApp, withdrawApp, deleteApp, rotateAppSecret, setAppTesters, PORTAL_APP_ID
} from 'oauth2/src/developer/apps.ts';
import type { DeveloperActor, DraftEvent } from 'oauth2/src/developer/apps.ts';
import { getPublisherOf, requestPublisher } from 'oauth2/src/developer/publisher.ts';
import { deleteDeveloperAccount } from 'oauth2/src/developer/lifecycle.ts';
import { DeveloperError } from 'oauth2/src/developer/errors.ts';
import { developerTerms } from 'oauth2/src/developer/config.ts';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

type Api = { register: (...args: unknown[]) => void };
type MethodContext = BaseMethodContext & {
  access?: { id?: string; isPersonal?: () => boolean; clientData?: { delegation?: { kind?: string; delegate?: { username?: string; hostSlug?: string } } } | null } | null;
};
type Params = Record<string, unknown>;

/** The event type of a publisher's acceptance of the developer terms, in its own account. */
export const AGREEMENT_EVENT_TYPE = 'oauth-publisher/agreement';
/** The stream of the developer space in a publisher's account (the parent of its app streams). */
export const PUBLISHER_STREAM_ID = ':_cmc:apps:' + PORTAL_APP_ID;

function toApiError (err: unknown): Error {
  if (err instanceof APIError) return err;
  if (err instanceof DeveloperError) {
    if (err.code === 'unavailable') return errors.unavailableMethod(err.message);
    if (err.code === 'unknown-client') return errors.unknownResource('application', undefined);
    if (err.code === 'too-many-apps' || err.code === 'too-many-creations') {
      const retry = typeof err.data.retryAfterSeconds === 'number' ? err.data.retryAfterSeconds : 24 * 3600;
      return errors.tooManyAttempts(retry, { message: err.message, data: { id: err.code, ...err.data } });
    }
    return new APIError(err.code, err.message, { httpStatus: err.httpStatus, data: err.data });
  }
  return errors.unexpectedError(err);
}

/** The account acting, and the delegate when the token is a delegate's (its marker, forge-protected). */
function actorOf (context: MethodContext): DeveloperActor {
  const marker = context.access?.clientData?.delegation;
  const delegate = marker?.kind === 'delegate-pat' && typeof marker.delegate?.username === 'string'
    ? { username: marker.delegate.username, ...(typeof marker.delegate.hostSlug === 'string' ? { hostSlug: marker.delegate.hostSlug } : {}) }
    : null;
  return { userId: context.user.id as string, username: context.user.username as string, delegate };
}

export default async function (api: Api): Promise<void> {
  const config = await ready();
  const logger = getLogger('methods:oauthApps');
  const platform = (): PlatformDB => storages.platformDB as PlatformDB;
  const deps = () => ({ platform: platform(), config });
  const { getMall } = require('mall');

  /** A draft event of the account, read on this core (never through another account's access). */
  async function readDraft (userId: string, eventId: string): Promise<DraftEvent | null> {
    const mall = await getMall();
    try {
      const event = await mall.events.getOne(userId, eventId);
      return event ?? null;
    } catch {
      return null;
    }
  }

  async function usernameExists (username: string): Promise<boolean> {
    const { getPlatform } = require('platform');
    const p = await getPlatform();
    try {
      return (await p.getUserCore(username)) != null;
    } catch {
      return false;
    }
  }

  /** The acceptance of the terms, as an event of the publisher account (best effort: logged when it fails). */
  async function recordAgreement (context: MethodContext, agreement: { version: string; acceptedAt: number }, by: string): Promise<void> {
    try {
      const mall = await getMall();
      const userId = context.user.id as string;
      const accessId = context.access?.id ?? 'system';
      const seconds = agreement.acceptedAt / 1000;
      try {
        await mall.streams.create(userId, {
          id: PUBLISHER_STREAM_ID,
          name: 'Developer space',
          parentId: ':_cmc:apps',
          created: seconds,
          createdBy: accessId,
          modified: seconds,
          modifiedBy: accessId,
        });
      } catch { /* already there */ }
      const terms = developerTerms(config);
      await mall.events.create(userId, {
        id: require('@paralleldrive/cuid2').createId(),
        streamIds: [PUBLISHER_STREAM_ID],
        type: AGREEMENT_EVENT_TYPE,
        time: seconds,
        content: { version: agreement.version, url: terms?.url ?? null, acceptedAt: agreement.acceptedAt, by },
        created: seconds,
        createdBy: accessId,
        modified: seconds,
        modifiedBy: accessId,
      });
    } catch (err) {
      logger.warn('developer terms accepted, but their record in the publisher account was not written', { error: String((err as Error)?.message ?? err) });
    }
  }

  function method (id: string, run: (context: MethodContext, params: Params, result: ResultBag) => Promise<void>) {
    api.register(id,
      requirePersonalAccess,
      async function (context: MethodContext, params: Params, result: ResultBag, next: Next) {
        try {
          await run(context, params ?? {}, result);
          next();
        } catch (err) {
          next(toApiError(err));
        }
      });
  }

  method('oauthApps.list', async (context, _params, result) => {
    result.apps = await listApps(deps(), actorOf(context));
  });

  method('oauthApps.get', async (context, params, result) => {
    result.app = await getApp(deps(), actorOf(context), params.clientId);
  });

  method('oauthApps.create', async (context, params, result) => {
    const out = await createApp(deps(), actorOf(context), params);
    result.app = out.app;
    if (out.clientSecret != null) result.clientSecret = out.clientSecret;
  });

  method('oauthApps.submit', async (context, params, result) => {
    const actor = actorOf(context);
    const out = await submitApp(deps(), actor, params as never, (eventId) => readDraft(actor.userId, eventId));
    result.app = out.app;
    result.applied = out.applied;
    result.pending = out.pending;
  });

  method('oauthApps.withdraw', async (context, params, result) => {
    const out = await withdrawApp(deps(), actorOf(context), params.clientId);
    result.app = out.app;
    result.withdrawn = out.withdrawn;
  });

  method('oauthApps.delete', async (context, params, result) => {
    result.deleted = await deleteApp(deps(), actorOf(context), params.clientId);
  });

  method('oauthApps.rotateSecret', async (context, params, result) => {
    const out = await rotateAppSecret(deps(), actorOf(context), params.clientId, params.keepPreviousSeconds);
    result.app = out.app;
    result.clientSecret = out.clientSecret;
  });

  method('oauthApps.setTesters', async (context, params, result) => {
    const out = await setAppTesters(deps(), actorOf(context), params.clientId, params.testers, usernameExists);
    result.app = out.app;
  });

  method('oauthPublisher.get', async (context, _params, result) => {
    Object.assign(result, await getPublisherOf(deps(), actorOf(context)));
  });

  method('oauthPublisher.request', async (context, params, result) => {
    const actor = actorOf(context);
    const out = await requestPublisher(deps(), actor, params);
    if (out.agreement != null) {
      await recordAgreement(context, out.agreement, actor.delegate != null ? 'delegate:' + actor.delegate.username : 'owner');
    }
    result.publisher = out.publisher;
    result.terms = out.terms;
    result.policy = out.policy;
    result.limits = out.limits;
  });

  // The account's applications go with it (see oauth2/src/developer/lifecycle.ts).
  const { setDeletionTeardownStep } = require('business/src/auth/deletionTeardown.ts');
  setDeletionTeardownStep('oauth-developer-apps', async (account: { id: string; username: string }) => {
    const { purgeClientGrants } = require('./helpers/oauthGrantPurge.ts');
    const report = await deleteDeveloperAccount(platform(), account, purgeClientGrants);
    if (report.failed.length > 0) {
      logger.warn('account deletion: some of its OAuth applications could not be removed', { userId: account.id, failed: report.failed });
    }
  });
}
