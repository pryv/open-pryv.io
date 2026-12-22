/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
import type { UserStorage } from '../../../../storages/interfaces/baseStorage/UserStorage.ts';
import type { Webhook as WebhookType } from './Webhook.ts';
import type { ManagingAccessStorage } from '../accesses/managingAccess.ts';
const require = createRequire(import.meta.url);
const { fromCallback } = require('utils');
const timestamp = require('unix-timestamp');
const cache = require('cache').default;
const { managingAccessBase } = require('../accesses/refs.ts');
const { isFeatureForbidden } = require('../accesses/permissionSet.ts');
const { deepMerge } = require('utils');
const Webhook = require('./Webhook.ts').default;
const AccessLogic = require('../accesses/AccessLogic.ts').default;
const { childClipOn, attachResolvedManagingAccess } = require('../accesses/managingAccess.ts') as typeof import('../accesses/managingAccess.ts');
const { getUsersRepository } = require('business/src/users/index.ts');
const config = require('@pryv/boiler').getConfigUnsafe(true);

type NodeCallback<T = unknown> = (err: unknown, value?: T) => void;
type User = { id: string; username: string };
type AccessLike = { id: string; isApp: () => boolean; isPersonal: () => boolean };

type WebhooksStorageLike = UserStorage;
type AccessesStorageLike = UserStorage;

/**
 * Repository of all Webhooks in this Pryv.io instance.
 */
class Repository {
  storage: WebhooksStorageLike;
  accessesStorage: AccessesStorageLike | undefined;
  constructor (webhooksStorage: WebhooksStorageLike, eventsStorage?: unknown, accessesStorage?: AccessesStorageLike) {
    this.storage = webhooksStorage;
    this.accessesStorage = accessesStorage;
  }

  /**
   * Returns all webhooks in a Map of username to that account's webhooks
   * (accounts without any are left out).
   */
  async getAll () {
    const usersRepository = await getUsersRepository();
    const users = await usersRepository.getAllUsersIdAndName();
    const allWebhooks = new Map();
    await Promise.all(users.map((u: User) => retrieveWebhooks.call(this, u)));
    return allWebhooks;
    async function retrieveWebhooks (this: Repository, user: User) {
      const webhooksQuery = {};
      const webhooksOptions = {};
      const webhooks: unknown[] = await fromCallback((cb: NodeCallback<unknown[]>) => this.storage.find(user, webhooksQuery, webhooksOptions, cb));
      const userWebhooks: WebhookType[] = [];
      webhooks.forEach((w: unknown) => {
        userWebhooks.push(initWebhook(user, this, w as Record<string, unknown>));
      });
      if (userWebhooks.length > 0) {
        allWebhooks.set(user.username, userWebhooks);
      }
    }
  }

  /**
   * Return webhooks for a given User and Access.
   * Personal access: returns all webhooks
   * App or shared access: those created by the access (as getOne / update /
   * delete allow)
   */
  async get (user: User, access: AccessLike) {
    const query: Record<string, unknown> = {};
    const options: Record<string, unknown> = {};
    if (!access.isPersonal()) {
      query.accessId = { $eq: access.id };
    }
    const webhooks: unknown[] = await fromCallback((cb: NodeCallback<unknown[]>) => this.storage.find(user, query, options, cb));
    const webhookObjects: WebhookType[] = [];
    webhooks.forEach((w: unknown) => {
      const webhook = initWebhook(user, this, w as Record<string, unknown>);
      webhookObjects.push(webhook);
    });
    return webhookObjects;
  }

  /**
   * Returns a webhook for a user, fetched by its id
   */
  async getById (user: User, webhookId: string) {
    const query = {
      id: { $eq: webhookId }
    };
    const options = {};
    const webhook = await fromCallback((cb: NodeCallback) => this.storage.findOne(user, query, options, cb));
    if (webhook == null) { return null; }
    return initWebhook(user, this, webhook);
  }

  /**
   * Inserts a webhook for a user
   */
  async insertOne (user: User, webhook: { forStorage: () => Record<string, unknown> }) {
    await fromCallback((cb: NodeCallback) => this.storage.insertOne(user, webhook.forStorage(), cb));
  }

  /**
   * Updates certain fields of a webhook for a user
   */
  async updateOne (user: User, update: Record<string, unknown>, webhookId: string) {
    // Never on a deletion record: a rotation or a run racing a delete must not
    // write a secret or run data back onto the tombstone.
    const query = { id: webhookId, deleted: null };
    await fromCallback((cb: NodeCallback) => this.storage.updateOne(user, query, update, cb));
  }

  /**
   * Deletes a webhook for a user, given the webhook's id
   */
  async deleteOne (user: User, webhookId: string) {
    await fromCallback((cb: NodeCallback) => this.storage.delete(user, { id: webhookId }, cb));
  }

  /**
   * Deletes all webhooks for a user.
   */
  async deleteForUser (user: User) {
    await fromCallback((cb: NodeCallback) => this.storage.delete(user, {}, cb));
  }

  /**
   * Deletes all webhooks attached to a given access. Used by the
   * `accesses.delete` cascade.
   */
  async deleteByAccess (user: User, accessId: string) {
    await fromCallback((cb: NodeCallback) => this.storage.delete(user, { accessId }, cb));
  }

  /**
   * Whether a webhook may still fire for this access: it exists, is not
   * deleted, has not expired and, for a shared access without expiry, its
   * managing app access has not expired (the rule applied at authentication).
   * An access carrying `webhooks: forbidden` (possibly added after its
   * webhooks were created) is not usable either; only its own entries count.
   * With `accesses.childClip: enforce`, a shared access is judged with its
   * managing access as it is now (see `accesses/managingAccess.ts`): not
   * usable once that access has expired or was deleted (it was no personal
   * access), whatever its own expiry, nor while that access forbids
   * `webhooks`.
   * Defensive: true when no accessesStorage was wired (never deactivate by mistake).
   */
  async accessIsUsable (user: User, accessId: string): Promise<boolean> {
    if (this.accessesStorage == null) return true;
    const access = await this._findAccess(user, accessId);
    if (access == null || access.deleted != null) return false;
    if (isFeatureForbidden(access.permissions, 'webhooks')) return false;
    const now = timestamp.now();
    if (childClipOn()) {
      if (access.expires != null && now > access.expires) return false;
      const logic = await this._clippedLogic(user, access);
      return logic != null && logic.canUseWebhooks();
    }
    if (access.expires != null) return now <= access.expires;
    if (access.type !== 'shared' || typeof access.createdBy !== 'string' || access.createdBy === 'system') return true;
    let base: string;
    try {
      base = managingAccessBase(access.createdBy);
    } catch {
      return true;
    }
    const managing = await this._findAccess(user, base);
    return managing == null || managing.expires == null || now <= managing.expires;
  }

  /**
   * The access as it is now, permissions loaded (the cached access logic, or
   * one built from storage); null when it is gone or deleted. For the
   * delivery-time check of managed-store changes (Webhook `admit`). With
   * `accesses.childClip: enforce`, limited by its managing access (null when
   * refused, as in `accessIsUsable`).
   */
  async accessLogicOf (user: User, accessId: string): Promise<InstanceType<typeof AccessLogic> | null> {
    if (this.accessesStorage == null) return null;
    const found = await this._findAccess(user, accessId);
    if (found == null || found.deleted != null) return null;
    if (childClipOn()) return await this._clippedLogic(user, found);
    const logic = found instanceof AccessLogic ? found : new AccessLogic(user.id, found as Record<string, unknown>);
    // Switched off while this (cached) access was limited: unlimited again.
    if (logic.isClipped()) logic.attachManagingAccess(null);
    await logic.loadPermissions();
    return logic;
  }

  /**
   * @private The access as an AccessLogic, loaded, with its managing access
   * attached (`accesses.childClip: enforce`); null when that one refuses it.
   */
  async _clippedLogic (user: User, found: object): Promise<InstanceType<typeof AccessLogic> | null> {
    const logic = found instanceof AccessLogic ? found : new AccessLogic(user.id, found as Record<string, unknown>);
    await logic.loadPermissions();
    const storage = { accesses: this.accessesStorage } as unknown as ManagingAccessStorage;
    return await attachResolvedManagingAccess(user, logic, { storage, useCache: true });
  }

  /** @private An access from the access cache, else from storage. */
  async _findAccess (user: User, accessId: string): Promise<{ deleted?: unknown; expires?: number | null; type?: string; createdBy?: unknown; permissions?: unknown; token?: string } | null> {
    const cached = cache.getAccessLogicForId(user.id, accessId);
    if (cached != null) return cached;
    return await fromCallback((cb: NodeCallback) =>
      this.accessesStorage!.findOne(user, { id: accessId }, {}, cb));
  }
}
export default Repository;
export { Repository };
function initWebhook (user: User, repository: Repository, webhook: Record<string, unknown>): WebhookType {
  return new Webhook(deepMerge({
    webhooksRepository: repository,
    user
  }, webhook, {
    // A setting of this core, not stored with the webhook (see forStorage()).
    runsSize: config.get('webhooks:runsSize')
  }));
}
