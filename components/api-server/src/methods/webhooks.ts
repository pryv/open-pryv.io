/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
import type { MethodNext as Next, ResultBag } from './_types.ts';
import type { MethodContext as BaseMethodContext } from 'business/src/MethodContext.ts';

const require = createRequire(import.meta.url);
const timestamp = require('unix-timestamp');

type MethodContext = BaseMethodContext & {
  [key: string]: unknown;
};
type WebhookInstance = {
  id: string;
  url: string;
  accessId: string;
  minIntervalMs?: number;
  forApi (): Record<string, unknown>;
  forApiWithSecret (): Record<string, unknown>;
  save (): Promise<unknown>;
  update (data: Record<string, unknown>): Promise<unknown>;
  delete (): Promise<unknown>;
  makeCall (args: unknown[]): Promise<unknown>;
};
type DuplicateError = Error & { isDuplicateIndex (field: string): boolean };
type AccessLike = { id: string; isPersonal (): boolean };

const errors = require('errors').factory;
const { APIError } = require('errors');

const commonFns = require('./helpers/commonFunctions.ts');
const webhookSchema = require('../schema/webhook.ts').default;
const methodsSchema = require('../schema/webhooksMethods.ts');

const Webhook = require('business').webhooks.Webhook;
const WebhooksRepository = require('business').webhooks.Repository;
const { webhookUrlProblem, describeCallFailure, generateWebhookSecret } = require('business').webhooks.destination;
const { prepareWebhookScopes, contextForAccess, reloadRunningWebhook } = require('./helpers/webhookScopes.ts');
const { reserveWebhookTestCall } = require('business/src/webhooks/testThrottle.ts') as typeof import('../../../business/src/webhooks/testThrottle.ts');
const { readWebhookLimits, webhookCountProblem, webhookScopesProblem } = require('./helpers/webhookLimits.ts') as typeof import('./helpers/webhookLimits.ts');

const { pubsub } = require('messages');
const { getLogger, ready } = require('@pryv/boiler');
const { getStorageLayer } = require('storage');
const delegation = require('delegation');
const { managingAccessBase } = require('business/src/accesses/refs.ts');
const { withoutUrlUserinfo } = require('business/src/accesses/credentialUrls.ts');

export default async function produceWebhooksApiMethods (api: { register: (...args: unknown[]) => void }) {
  const config = await ready();
  // Lazy getter instead of slice capture.
  const getWebhooks = () => config.get('webhooks');
  const storageLayer = await getStorageLayer();
  const logger = getLogger('methods:webhooks');

  const webhooksRepository = new WebhooksRepository(storageLayer.webhooks, storageLayer.events, storageLayer.accesses);

  // RETRIEVAL

  api.register(
    'webhooks.get',
    commonFns.getParamsValidation(methodsSchema.get.params),
    findAccessibleWebhooks
  );

  async function findAccessibleWebhooks (context: MethodContext, params: Record<string, unknown>, result: ResultBag, next: Next) {
    const currentAccess = context.access;
    try {
      const webhooks = await webhooksRepository.get(context.user, currentAccess);
      const wires = [];
      for (const webhook of webhooks) wires.push(await forApi(context, webhook));
      result.webhooks = wires;
    } catch (error) {
      return next(errors.unexpectedError(error));
    }
    next();
  }

  // A delegated personal access (account delegation) sees the credentials of
  // the webhooks of its own accesses only: a webhook URL usually carries the
  // receiver's secret, and the owner's are not handed to a delegate (the
  // same rule as for the owner's access tokens). Such a caller gets the url
  // reduced to scheme, host and path: user part, query and fragment removed.
  async function forApi (context: MethodContext, webhook: WebhookInstance): Promise<Record<string, unknown>> {
    const wire = webhook.forApi() as Record<string, unknown>;
    if (await mayShowWebhookCredentials(context, webhook)) return wire;
    if (typeof wire.url === 'string') wire.url = withoutUrlSecrets(wire.url);
    return wire;
  }

  async function mayShowWebhookCredentials (context: MethodContext, webhook: WebhookInstance): Promise<boolean> {
    const caller = context.access;
    if (caller == null || caller.type !== 'personal' || delegation.isGenuineLoginAccess(caller)) return true;
    if (webhook.accessId === caller.id) return true;
    if (createdByBase((webhook as { createdBy?: unknown }).createdBy) === caller.id) return true;
    // the webhook of an access the delegate created
    const access = await webhooksRepository._findAccess(context.user, webhook.accessId);
    return access != null && createdByBase((access as { createdBy?: unknown }).createdBy) === caller.id;
  }

  // The id of the access `createdBy` names (`<id>` or `<id> <callerId>`), null
  // when it names none (the platform, or a malformed value).
  function createdByBase (createdBy: unknown): string | null {
    if (typeof createdBy !== 'string' || createdBy === 'system') return null;
    try {
      return managingAccessBase(createdBy);
    } catch {
      return null;
    }
  }

  function withoutUrlSecrets (url: string): string {
    try {
      const u = new URL(url);
      return u.protocol + '//' + u.host + u.pathname;
    } catch {
      return withoutUrlUserinfo(url);
    }
  }

  api.register(
    'webhooks.getOne',
    commonFns.getParamsValidation(methodsSchema.get.params),
    findWebhook
  );

  async function findWebhook (context: MethodContext, params: Record<string, unknown>, result: ResultBag, next: Next) {
    const user = context.user;
    const currentAccess = context.access;
    const webhookId = params.id;
    try {
      const webhook = await webhooksRepository.getById(user, webhookId);
      if (webhook == null) {
        return next(errors.unknownResource('webhook', params.id));
      }
      if (!isWebhookInScope(webhook, currentAccess)) {
        return next(errors.forbidden('The webhook was not created by this access.'));
      }
      result.webhook = await forApi(context, webhook);
    } catch (error) {
      return next(errors.unexpectedError(error));
    }
    next();
  }

  // CREATION

  api.register(
    'webhooks.create',
    commonFns.basicAccessAuthorizationCheck,
    commonFns.getParamsValidation(methodsSchema.create.params),
    createWebhook,
    bootWebhook
  );

  async function createWebhook (context: MethodContext, params: Record<string, unknown>, result: ResultBag, next: Next) {
    const urlProblem = webhookUrlProblem(params.url);
    if (urlProblem != null) {
      return next(errors.invalidParametersFormat(urlProblem, [{ param: 'url', message: urlProblem }]));
    }
    const limits = readWebhookLimits((key: string) => config.get(key));
    const scopesProblem = webhookScopesProblem(limits, params.scopes);
    if (scopesProblem != null) {
      return next(errors.invalidParametersFormat('Invalid parameters: ' + scopesProblem + '.', [{ param: 'scopes', message: scopesProblem }]));
    }
    if (limits.maxPerAccess > 0 || limits.maxPerUser > 0) {
      try {
        const existing = await webhooksRepository.get(context.user, { id: context.access.id, isPersonal: () => true });
        const countProblem = webhookCountProblem(limits, existing, context.access.id);
        if (countProblem != null) return next(errors.invalidOperation('Webhook limit: ' + countProblem + '.'));
      } catch (e) {
        return next(errors.unexpectedError(e));
      }
    }
    let scopes;
    try {
      if (params.scopes != null) scopes = await prepareWebhookScopes(context, params.scopes);
    } catch (e) {
      return next(e);
    }
    // The params schema admits only `url` and `scopes`; every other field is
    // set by the server.
    const tracking = context.initTrackingProperties({});
    const settings = getWebhooks();
    const webhook = new Webhook({
      url: params.url,
      scopes,
      created: tracking.created,
      createdBy: tracking.createdBy,
      modified: tracking.modified,
      modifiedBy: tracking.modifiedBy,
      user: context.user,
      accessId: context.access.id,
      webhooksRepository,
      runsSize: settings.runsSize,
      minIntervalMs: settings.minIntervalMs,
      maxRetries: settings.maxRetries,
      // Signs every call; returned once, in this result.
      secret: generateWebhookSecret()
    });

    try {
      await webhook.save();
      result.webhook = webhook.forApiWithSecret();
    } catch (error: unknown) {
      // Expecting a duplicate error
      if ((error as DuplicateError).isDuplicateIndex('url')) {
        return next(errors.itemAlreadyExists('webhook', { url: params.url }));
      }
      return next(errors.unexpectedError(error));
    }

    return next();
  }

  async function bootWebhook (context: MethodContext, params: Record<string, unknown>, result: ResultBag, next: Next) {
    // The id only: the result carries the secret, and a pubsub payload may
    // cross processes. The webhooks service loads the webhook from storage.
    const id = (result.webhook as { id: string }).id;
    pubsub.webhooks.emit(pubsub.WEBHOOKS_CREATE, { username: context.user.username, webhook: { id } });
    return next();
  }

  // SECRET ROTATION

  api.register(
    'webhooks.rotateSecret',
    commonFns.basicAccessAuthorizationCheck,
    commonFns.getParamsValidation(methodsSchema.rotateSecret.params),
    rotateWebhookSecret
  );

  // Replaces the signing secret at once (no overlap window) and returns the
  // new one; also gives a webhook created before signing its first secret.
  async function rotateWebhookSecret (context: MethodContext, params: Record<string, unknown>, result: ResultBag, next: Next) {
    const user = context.user;
    const webhookId = params.id;
    try {
      const webhook = await webhooksRepository.getById(user, webhookId);
      if (webhook == null) {
        return next(errors.unknownResource('webhook', params.id));
      }
      if (!isWebhookInScope(webhook, context.access)) {
        return next(errors.forbidden('The webhook was not created by this app access.'));
      }
      // A caller that may not see the webhook's credentials may not take its secret.
      if (!(await mayShowWebhookCredentials(context, webhook))) {
        return next(errors.forbidden('This access may not see the credentials of this webhook.'));
      }
      const update: Record<string, unknown> = { secret: generateWebhookSecret() };
      context.updateTrackingProperties(update);
      await webhook.update(update);
      result.webhook = webhook.forApiWithSecret();
      // The running copy signs with the previous secret.
      reloadRunningWebhook(user.username, { id: webhook.id });
    } catch (e) {
      return next(errors.unexpectedError(e));
    }
    next();
  }

  // UPDATE

  api.register(
    'webhooks.update',
    commonFns.basicAccessAuthorizationCheck,
    commonFns.getParamsValidation(methodsSchema.update.params),
    commonFns.catchForbiddenUpdate(webhookSchema('update'), false, logger),
    applyPrerequisitesForUpdate,
    updateWebhook,
    reactivateWebhook
  );

  function applyPrerequisitesForUpdate (context: MethodContext, params: { update: Record<string, unknown> }, result: ResultBag, next: Next) {
    context.updateTrackingProperties(params.update);
    next();
  }

  async function updateWebhook (context: MethodContext, params: { id: string; update: Record<string, unknown> }, result: ResultBag, next: Next) {
    const user = context.user;
    const currentAccess = context.access;
    const update = params.update;
    const webhookId = params.id;
    if (update.state === 'active') {
      update.currentRetries = 0;
    }
    const scopesProblem = webhookScopesProblem(readWebhookLimits((key: string) => config.get(key)), update.scopes);
    if (scopesProblem != null) {
      return next(errors.invalidParametersFormat('Invalid parameters: ' + scopesProblem + '.', [{ param: 'update.scopes', message: scopesProblem }]));
    }
    try {
      const webhook = await webhooksRepository.getById(user, webhookId);
      if (webhook == null) {
        return next(errors.unknownResource('webhook', params.id));
      }
      if (!isWebhookInScope(webhook, currentAccess)) {
        return next(errors.forbidden('The webhook was not created by this app access.'));
      }
      if (!(await mayChangeWebhook(context, webhook))) return next(delegateRefusal());
      // Its stored signing secret does not open: it makes no call, so an
      // activation would be a success that does nothing.
      if (update.state === 'active' && webhook.secretUnreadable) {
        return next(errors.invalidOperation('The signing secret of this webhook cannot be read: rotate it (webhooks.rotateSecret) to activate the webhook.'));
      }
      const scopesChanged = 'scopes' in update;
      if (scopesChanged) {
        // Bound to the webhook's own access, also when its owner (personal
        // token) makes the call.
        let scopesContext = context;
        if (currentAccess.id !== webhook.accessId) {
          const access = await webhooksRepository._findAccess(user, webhook.accessId);
          if (access == null || access.deleted != null) return next(errors.invalidOperation('The access of this webhook is deleted.'));
          scopesContext = await contextForAccess(context.source, user.username, access.token, storageLayer);
        }
        const prepared = await prepareWebhookScopes(scopesContext, update.scopes);
        update.scopes = prepared ?? {};
        webhook.scopes = update.scopes; // replace the whole map (deepMerge would merge)
      }
      await webhook.update(update);
      result.webhook = await forApi(context, webhook);
      // The running copy was built from the previous scopes.
      if (scopesChanged) reloadRunningWebhook(user.username, { id: webhook.id });
    } catch (e) {
      // A refused scope (or access) is answered as is, as on create.
      return next(e instanceof APIError ? e : errors.unexpectedError(e));
    }
    next();
  }

  async function reactivateWebhook (context: MethodContext, params: Record<string, unknown>, result: ResultBag, next: Next) {
    // Only an activation reloads the running copy (a reload drops the messages
    // it holds for a retry or a throttled send).
    if ((params.update as { state?: unknown } | undefined)?.state !== 'active') return next();
    // The id only, like the other webhook messages (no URL on pubsub).
    pubsub.webhooks.emit(pubsub.WEBHOOKS_ACTIVATE, { username: context.user.username, webhook: { id: (result.webhook as { id: string }).id } });
    return next();
  }

  // DELETION

  api.register(
    'webhooks.delete',
    commonFns.getParamsValidation(methodsSchema.del.params),
    deleteAccess,
    turnOffWebhook
  );

  async function deleteAccess (context: MethodContext, params: Record<string, unknown>, result: ResultBag, next: Next) {
    const user = context.user;
    const currentAccess = context.access;
    const webhookId = params.id;
    try {
      const webhook = await webhooksRepository.getById(user, webhookId);
      if (webhook == null) {
        return next(errors.unknownResource('webhook', params.id));
      }
      if (!isWebhookInScope(webhook, currentAccess)) {
        return next(errors.forbidden('The webhook was not created by this app access.'));
      }
      if (!(await mayChangeWebhook(context, webhook))) return next(delegateRefusal());
      await webhook.delete();
      result.webhookDeletion = {
        id: webhook.id,
        deleted: timestamp.now()
      };
    } catch (e) {
      return next(errors.unexpectedError(e));
    }
    next();
  }

  async function turnOffWebhook (context: MethodContext, params: Record<string, unknown>, result: ResultBag, next: Next) {
    const username = context.user.username;
    const webhookId = params.id;
    pubsub.webhooks.emit(pubsub.WEBHOOKS_DELETE, {
      username,
      webhook: {
        id: webhookId
      }
    });
    return next();
  }

  // TEST

  api.register(
    'webhooks.test',
    commonFns.basicAccessAuthorizationCheck,
    commonFns.getParamsValidation(methodsSchema.test.params),
    testWebhook
  );

  async function testWebhook (context: MethodContext, params: Record<string, unknown>, result: ResultBag, next: Next) {
    const TEST_MESSAGE = 'test';
    const user = context.user;
    const currentAccess = context.access;
    const webhookId = params.id;
    let webhook: WebhookInstance | null = null;
    try {
      webhook = await webhooksRepository.getById(user, webhookId);
      if (webhook == null) {
        return next(errors.unknownResource('webhook', params.id));
      }
      if (!isWebhookInScope(webhook, currentAccess)) {
        return next(errors.forbidden('The webhook was not created by this app access.'));
      }
      if (!(await mayChangeWebhook(context, webhook))) return next(delegateRefusal());
      // Same pace as the deliveries: one test call per minIntervalMs.
      // Invariant: the access check resolved the account, so user.id is set.
      const retryAfterSeconds = await reserveWebhookTestCall(user.id!, webhook.id, webhook.minIntervalMs);
      if (retryAfterSeconds != null) {
        return next(errors.tooManyAttempts(retryAfterSeconds, {
          message: 'This webhook was tested less than its minimum interval ago. Please try again later.'
        }));
      }
    } catch (error) {
      return next(errors.unexpectedError(error));
    }
    // Assigned + null-checked in the try above; failures returned via next().
    const checkedWebhook = webhook!;
    try {
      await checkedWebhook.makeCall([TEST_MESSAGE]);
    } catch (e) {
      // Same answer whatever the failure (refused destination, connection
      // error, timeout, non-2xx); the reason is logged here only.
      logger.info(`webhooks.test ${checkedWebhook.id} failed: ${describeCallFailure(e)}`);
      const shownUrl = (await mayShowWebhookCredentials(context, checkedWebhook)) ? checkedWebhook.url : withoutUrlSecrets(checkedWebhook.url);
      return next(errors.unknownReferencedResource('webhook', 'url', shownUrl));
    }
    result.webhook = await forApi(context, checkedWebhook);
    next();
  }

  /**
   * Whether the access may change (update, delete, test, rotate the secret of) a webhook it may see: a
   * delegated personal access only the webhooks of its own accesses (as for their credentials), so a
   * delegate cannot point the owner's webhooks elsewhere; every other caller each webhook in scope.
   */
  async function mayChangeWebhook (context: MethodContext, webhook: WebhookInstance): Promise<boolean> {
    return await mayShowWebhookCredentials(context, webhook);
  }

  function delegateRefusal () {
    return errors.forbidden('A delegated access may change only the webhooks it created.');
  }

  /**
   * Whether the access may see the webhook: a personal access (a delegate's included) any webhook of
   * the account, any other access only the webhooks bound to it (`accessId`, the access that created them).
   * A delegate's changes are narrowed further (`mayChangeWebhook`).
   */
  function isWebhookInScope (webhook: WebhookInstance, access: AccessLike): boolean {
    if (access.isPersonal()) { return true; }
    return access.id === webhook.accessId;
  }
}
