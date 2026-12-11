/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
import type { Logger } from '@pryv/boiler';
import type { EventMatchQuery } from 'utils';
import type { Subscriber, ScopedSignal, ManagedSignalAccess } from '../notifications/NotificationEngine.ts';
const require = createRequire(import.meta.url);
const { deepMerge } = require('utils');
const notificationEngine = require('../notifications/NotificationEngine.ts').default;
const { accessAdmitsManagedSignal } = require('../notifications/NotificationEngine.ts');

function pick<T extends object> (obj: T, keys: string[]): Partial<T> {
  const out: Partial<T> = {};
  for (const k of keys) if (k in obj) (out as Record<string, unknown>)[k] = (obj as Record<string, unknown>)[k];
  return out;
}
const { createId: cuid } = require('@paralleldrive/cuid2');
const timestamp = require('unix-timestamp');
const { pubsub } = require('messages');
const { postWebhook, describeCallFailure } = require('./destination.ts');

class Webhook {
  id;

  accessId;

  url;

  state;

  runs;

  lastRun;

  runsSize;

  runCount;

  failCount;

  currentRetries;

  maxRetries;

  minIntervalMs;

  created;

  createdBy;

  modified;

  modifiedBy;

  messageBuffer;

  timeout: ReturnType<typeof setTimeout> | null;

  isSending;

  user: User;

  repository: WebhooksRepository | null;

  apiVersion!: string | null;

  serial!: string | null;

  logger!: Logger | null;

  pubsubTurnOffListener!: (() => void) | null;

  // Optional named-scope map. Each entry carries the user-facing `kind`/`query`
  // plus the `prepared` (access-bound, expanded) query the engine matches.
  scopes: WebhookScopes | null;

  // Signing secret of the calls (see ./destination.ts signatureHeader). Null
  // for a webhook created before signing existed and never rotated since.
  // Never exposed by forApi(), never put in a pubsub payload or a log line.
  secret: string | null;

  // Set when the stored secret does not open (damaged, another key): unlike a
  // webhook created before signing (`secret: null` too), it must never call
  // unsigned. Read-time only, never stored; cleared by a new secret.
  secretUnreadable: boolean;

  engineSubscriber!: Subscriber | null;

  // A refused destination is logged once, not on every retry.
  destinationRefusalLogged: boolean;

  // Set by stop(): this copy sends, retries and writes nothing more (the
  // service runs a fresh copy loaded from storage, see stop()).
  stopped: boolean;
  constructor (params: WebhookCtorParams) {
    this.id = params.id || cuid();
    this.accessId = params.accessId;
    this.url = params.url;
    this.runCount = params.runCount || 0;
    this.failCount = params.failCount || 0;
    this.runs = params.runs || [];
    this.lastRun = params.lastRun || { status: 0, timestamp: 0 };
    this.state = params.state || 'active';
    this.currentRetries = params.currentRetries || 0;
    this.maxRetries = params.maxRetries || 5;
    this.minIntervalMs = params.minIntervalMs || 5000;
    this.created = params.created;
    this.createdBy = params.createdBy;
    this.modified = params.modified;
    this.modifiedBy = params.modifiedBy;
    this.user = params.user;
    this.repository = params.webhooksRepository;
    this.messageBuffer = params.messageBuffer || new Set();
    this.timeout = null;
    this.isSending = false;
    this.runsSize = params.runsSize || 50;
    this.scopes = params.scopes || null;
    this.secret = params.secret || null;
    this.secretUnreadable = params.secretUnreadable === true;
    this.engineSubscriber = null;
    this.destinationRefusalLogged = false;
    this.stopped = false;
  }

  startListenting (username: string) {
    if (this.pubsubTurnOffListener != null) {
      throw new Error('Cannot listen twice');
    }
    if (this.scopes != null && Object.keys(this.scopes).length > 0) {
      // Scoped webhook: match standing scopes via the notification engine and
      // deliver only the matched scope keys (no ids/content). The keys are
      // buffered through the same `send` throttling/retry path.
      this.engineSubscriber = {
        id: this.id,
        scopes: Object.entries(this.scopes).map(([key, s]) => ({ key, kind: s.kind as 'events' | 'streams' | 'accesses', query: s.prepared })),
        deliver: (keys: string[]) => { for (const key of keys) this.send(key); },
        // A change of the managed store: the webhook's access as it is now
        // (the user policy may have narrowed it since the scopes were prepared).
        admit: async (payload: ScopedSignal) => {
          const access = await this.repository?.accessLogicOf?.(this.user, this.accessId);
          return await accessAdmitsManagedSignal(access, payload);
        }
      };
      notificationEngine.register(username, this.engineSubscriber);
      this.pubsubTurnOffListener = () => {
        if (this.engineSubscriber != null) notificationEngine.unregister(username, this.engineSubscriber);
        this.engineSubscriber = null;
      };
      return;
    }
    // Unfiltered webhook: legacy coarse behaviour, fire on every change.
    this.pubsubTurnOffListener = pubsub.notifications.onAndGetRemovable(username, (payload: { eventName: string; [k: string]: unknown }) => {
      this.send(payload.eventName);
    });
  }

  /**
   * Send the message with the throttling and retry mechanics - to use in webhooks service
   */
  async send (message: WebhookMessage, isRescheduled?: boolean) {
    if (this.stopped || this.state === 'inactive') { return; }
    // Whatever its state says (an API reactivation included): no unsigned call.
    if (this.secretUnreadable) { return; }
    // Fire-time access-validity check: self-heal orphan webhooks whose
    // access was revoked (including those created before the cascade delete
    // logic shipped) or has expired.
    if (this.repository != null && typeof this.repository.accessIsUsable === 'function') {
      if (!(await this.repository.accessIsUsable(this.user, this.accessId))) {
        if (this.stopped) return;
        this.state = 'inactive';
        await makeUpdate(['state'], this);
        return;
      }
    }
    if (isRescheduled != null && isRescheduled === true) {
      this.timeout = null;
    }
    if (this.stopped) return;
    this.messageBuffer.add(message);
    if (tooSoon.call(this) || this.isSending) { return reschedule.call(this, message); }
    this.isSending = true;
    let status: number = 0;
    const sentBuffer = Array.from(this.messageBuffer);
    this.messageBuffer.clear();
    try {
      const res = await this.makeCall(sentBuffer);
      status = res.status;
    } catch (e: unknown) {
      const err = e as { response?: { status?: number }; kind?: string };
      if (err.response != null) {
        status = err.response.status ?? 0;
      } else {
        status = 0;
      }
      if ((err.kind === 'refused' || err.kind === 'invalid-url') && !this.destinationRefusalLogged) {
        this.destinationRefusalLogged = true;
        warn(this, 'Webhook ' + this.id + ' not called, destination not accepted: ' + describeCallFailure(e));
      }
    }
    log(this, 'Webhook ' + this.id + ' run with status ' + status);
    this.isSending = false;
    // Stopped while the call was under way (deleted, or reloaded after a
    // rotation or a scope change): its outcome is not recorded and it is not
    // retried; the running copy now is the one loaded from storage.
    if (this.stopped) return;
    if (hasError(status)) {
      this.failCount++;
      this.currentRetries++;
      sentBuffer.forEach((m: WebhookMessage) => {
        this.messageBuffer.add(m);
      });
      if (this.currentRetries > this.maxRetries) {
        this.state = 'inactive';
      }
    } else {
      this.currentRetries = 0;
      this.destinationRefusalLogged = false;
    }
    this.runCount++;
    this.lastRun = { status, timestamp: timestamp.now() };
    this.addRun(this.lastRun);
    await makeUpdate(['lastRun', 'runs', 'runCount', 'failCount', 'currentRetries', 'state'], this);
    if (hasError(status)) {
      handleRetry.call(this, message);
    }
    function hasError (status: number) {
      return status < 200 || status >= 300;
    }
    function handleRetry (this: Webhook, message: WebhookMessage) {
      if (this.state === 'inactive') {
        return;
      }
      reschedule.call(this, message);
    }
    function reschedule (this: Webhook, message: WebhookMessage) {
      if (this.stopped || this.timeout != null) { return; }
      const delay = this.minIntervalMs * (this.currentRetries || 1);
      this.timeout = setTimeout(() => {
        return this.send(message, true);
      }, delay);
    }
    function tooSoon (this: Webhook) {
      const now = timestamp.now();
      if ((now - this.lastRun.timestamp) * 1000 < this.minIntervalMs) {
        return true;
      } else {
        return false;
      }
    }
  }

  /**
   * Only make the HTTP call, without throttling, retry or run record (used by
   * `send` and by the webhooks.test API method).
   * The destination is checked at call time (see ./destination.ts); a failed
   * call rejects with a WebhookCallError, with `response.status` set when the
   * receiver answered. A webhook whose stored secret does not open rejects
   * with a plain Error, without calling.
   */
  async makeCall (messages: WebhookMessage[]): Promise<{ status: number }> {
    if (this.secretUnreadable) {
      throw new Error('the stored signing secret of webhook ' + this.id + ' does not open: not called unsigned (rotate its secret)');
    }
    return await postWebhook(this.url, {
      messages,
      meta: {
        apiVersion: this.apiVersion,
        serverTime: timestamp.now(),
        serial: this.serial
      }
    }, undefined, this.secret);
  }

  /**
   * Stop this copy for good: no more sends, retries or writes, also for a
   * call under way when it is stopped. The service stops a copy when its
   * webhook is deleted or reloaded from storage (rotated secret, changed
   * scopes, renamed account). The messages this copy still holds (buffered
   * for a retry or a throttled send, or in the call under way) are dropped,
   * not handed to the reloaded copy: they are change signals, and the next
   * change notifies the receiver again.
   */
  stop () {
    this.stopped = true;
    if (this.timeout != null) {
      clearTimeout(this.timeout);
      this.timeout = null;
    }
    if (this.pubsubTurnOffListener != null) {
      this.pubsubTurnOffListener();
      this.pubsubTurnOffListener = null;
    }
  }

  addRun (run: Run) {
    this.runs.unshift(run);
    // By length: runs stored under a larger runsSize are cut to this one.
    if (this.runs.length > this.runsSize) this.runs.length = this.runsSize;
  }

  async save () {
    if (this.repository == null) {
      throw new Error('repository not set for Webhook object.');
    }
    await this.repository.insertOne(this.user, this);
  }

  async update (fieldsToUpdate: Partial<Webhook>) {
    const fields = Object.keys(fieldsToUpdate);
    const replacesScopes = 'scopes' in fieldsToUpdate;
    const scopes = fieldsToUpdate.scopes;
    deepMerge(this, fieldsToUpdate);
    // A new secret (rotation) makes it readable again.
    if (typeof fieldsToUpdate.secret === 'string') this.secretUnreadable = false;
    if (!replacesScopes) return await makeUpdate(fields, this);
    // `scopes` replaces the whole map. The store merges a map into the stored
    // one (a null value removes a key), so the stored keys not in the new map
    // are sent as null.
    this.scopes = scopes ?? {};
    const stored = this.repository == null ? null : await this.repository.getById(this.user, this.id);
    const removed: Record<string, null> = {};
    for (const key of Object.keys(stored?.scopes ?? {})) if (!(key in this.scopes)) removed[key] = null;
    await makeUpdate(fields, this, { scopes: Object.assign(removed, this.scopes) });
  }

  async delete () {
    if (this.repository == null) {
      throw new Error('repository not set for Webhook object.');
    }
    await this.repository.deleteOne(this.user, this.id);
  }

  getMessageBuffer () {
    return Array.from(this.messageBuffer);
  }

  forStorage () {
    // Only persist `scopes` when the webhook is actually scoped: an unfiltered
    // webhook must not carry a `scopes: null` field (SQLite serializes the whole
    // object into its JSON `data` column, which would then differ from a
    // pre-feature record).
    const fields = [
      'id',
      'accessId',
      'url',
      'state',
      'runCount',
      'failCount',
      'lastRun',
      'runs',
      'currentRetries',
      'maxRetries',
      'minIntervalMs',
      'created',
      'createdBy',
      'modified',
      'modifiedBy'
    ];
    if (this.scopes != null) fields.push('scopes'); // stored with the `prepared` query for matching
    if (this.secret != null) fields.push('secret'); // same reason: no `secret: null` on unsigned records
    return pick(this, fields);
  }

  forApi () {
    const out = pick(this, [
      'id',
      'accessId',
      'url',
      'state',
      'runCount',
      'failCount',
      'lastRun',
      'runs',
      'currentRetries',
      'maxRetries',
      'minIntervalMs',
      'created',
      'createdBy',
      'modified',
      'modifiedBy'
    ]) as Record<string, unknown>;
    // Expose only the user-facing { kind, query } per scope, never the
    // internal `prepared` (access-bound, expanded) form.
    if (this.scopes != null) {
      const publicScopes: Record<string, { kind: string; query: unknown }> = {};
      for (const [key, s] of Object.entries(this.scopes)) publicScopes[key] = { kind: s.kind, query: s.query };
      out.scopes = publicScopes;
    }
    // Whether the calls are signed; the secret itself is never in this view.
    out.signed = this.secret != null;
    return out;
  }

  /**
   * The API view plus the signing secret: only for the results of the methods
   * that mint it (webhooks.create, webhooks.rotateSecret).
   */
  forApiWithSecret () {
    const out = this.forApi();
    if (this.secret != null) out.secret = this.secret;
    return out;
  }

  setApiVersion (version: string) {
    this.apiVersion = version;
  }

  setSerial (serial: string) {
    this.serial = serial;
  }

  setLogger (logger: Logger) {
    this.logger = logger;
  }
}
export default Webhook;
export { Webhook };
function log (webhook: Webhook, msg: string) {
  if (webhook.logger == null) { return; }
  webhook.logger.info(msg);
}
function warn (webhook: Webhook, msg: string) {
  if (webhook.logger == null) { return; }
  webhook.logger.warn(msg);
}
async function makeUpdate (fields: string[] | null, webhook: Webhook, overrides: Record<string, unknown> = {}) {
  if (webhook.repository == null) {
    throw new Error('repository not set for Webhook object.');
  }
  let update;
  if (fields == null) {
    update = webhook.forStorage();
  } else {
    update = pick(webhook.forStorage(), fields);
  }
  await webhook.repository.updateOne(webhook.user, Object.assign(update, overrides), webhook.id);
}

type Run = {
  status: number;
  timestamp: number;
};
type WebhookState = 'active' | 'inactive';
type User = { id: string; username: string };
type WebhookMessage = string;
type WebhooksRepository = {
  accessIsUsable?: (user: User, accessId: string) => Promise<boolean>;
  accessLogicOf?: (user: User, accessId: string) => Promise<ManagedSignalAccess | null>;
  insertOne (user: User, webhook: Webhook): Promise<unknown>;
  updateOne (user: User, update: Record<string, unknown>, id: string): Promise<unknown>;
  deleteOne (user: User, id: string): Promise<unknown>;
  getById (user: User, id: string): Promise<{ scopes?: WebhookScopes | null } | null>;
};
type WebhookCtorParams = {
  id?: string;
  accessId: string;
  url: string;
  state?: WebhookState;
  runs?: Run[];
  lastRun?: Run;
  runsSize?: number;
  runCount?: number;
  failCount?: number;
  currentRetries?: number;
  maxRetries?: number;
  minIntervalMs?: number;
  created?: number;
  createdBy?: string;
  modified?: number;
  modifiedBy?: string;
  user: User;
  webhooksRepository: WebhooksRepository | null;
  messageBuffer?: Set<WebhookMessage>;
  scopes?: WebhookScopes | null;
  secret?: string | null;
  /** From storage: the stored secret did not open (never stored itself). */
  secretUnreadable?: boolean;
};
type WebhookScope = { kind: string; query: unknown; prepared: EventMatchQuery };
type WebhookScopes = Record<string, WebhookScope>;
