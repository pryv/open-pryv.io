/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
import type { Logger } from '@pryv/boiler';
import type { MethodContext, CustomAuthFunction } from 'business/src/MethodContext.ts';
import type { EventMatchQuery } from 'utils';
import type { RawScopeQuery } from '../methods/helpers/scopeQueryUtils.ts';
import type { Subscriber } from 'business/src/notifications/NotificationEngine.ts';
const require = createRequire(import.meta.url);
const errorHandling = require('errors').errorHandling;
const errors = require('errors').factory;
const { APIError } = require('errors');
const commonMeta = require('../methods/helpers/setCommonMeta.ts');
const { fromCallback } = require('utils');
const { loneSurrogatePath, loneSurrogateMessage } = require('utils').loneSurrogates;
const { USERNAME_REGEXP_STR } = require('../schema/helpers.ts');
const { pubsub } = require('messages');
const { parseAccessRef } = require('business/src/accesses/refs.ts');
const notificationEngine = require('business').notificationEngine;
const { accessAdmitsManagedSignal } = require('business/src/notifications/NotificationEngine.ts');
const { prepareScopeQuery, prepareAccessScopeQuery } = require('../methods/helpers/scopeQueryUtils.ts');
// socket messages reserved for the scoped-subscription protocol: handled
// inline instead of being dispatched to the API as method calls (the wildcard
// '*' handler would otherwise treat them as unknown methods).
const SUBSCRIPTION_OPS = new Set(['subscribe', 'unsubscribe', 'getSubscriptions']);
(async () => {
  await commonMeta.loadSettings();
})();
const { getAPIVersion } = require('middleware/src/project_version.ts');
const { initRootSpan } = require('tracing');
const { getConfig, getConfigSync } = require('@pryv/boiler');
const { getUsersRepository } = require('business/src/users/index.ts');

/**
 * Per-worker socket.io ceilings and their defaults (`socketIO.<name>`; 0 in
 * the config turns one off). Without them, one token could hold any number of
 * sockets, run any number of calls at once on each, and register any number
 * of notification scopes.
 */
const SOCKET_IO_LIMIT_DEFAULTS = Object.freeze({
  maxConnectionsPerAccess: 20,
  maxConnectionsPerUser: 100,
  maxInflightCallsPerConnection: 16,
  maxScopesPerConnection: 100
});
type SocketIOLimitName = keyof typeof SOCKET_IO_LIMIT_DEFAULTS;
/** Longest scope key accepted: keys are echoed in every notification. */
const MAX_SCOPE_KEY_LENGTH = 256;
/**
 * Access changes revalidate every connection of a namespace with a storage
 * read; within this window, further changes cost one more pass at its end.
 */
const REVALIDATION_WINDOW_MS = 1000;
/**
 * Calls on a connection keep a personal session alive like HTTP requests do,
 * with at most one session write per connection in this interval. The
 * periodic re-validation does not, so an idle socket lets its session expire.
 */
const SESSION_TOUCH_INTERVAL_MS = 60_000;

/**
 * A ceiling's current value, read at each use so a configuration change
 * applies to the next connection or call.
 */
function socketIOLimit (name: SocketIOLimitName): number {
  try {
    const value = getConfigSync().get('socketIO:' + name);
    if (typeof value === 'number' && Number.isInteger(value) && value >= 0) return value;
  } catch { /* config not ready: keep the default */ }
  return SOCKET_IO_LIMIT_DEFAULTS[name];
}

/**
 * Prepare a scope's raw query by its kind, the same way at subscription and
 * on every later re-preparation (an `accesses` scope keeps its `accessIds`
 * and gets a streams filter only when it asked for one).
 */
async function prepareScopeByKind (context: MethodContext, kind: string, query: RawScopeQuery): Promise<EventMatchQuery> {
  if (kind === 'events' || kind === 'streams') return await prepareScopeQuery(context, query);
  if (kind === 'accesses') return await prepareAccessScopeQuery(context, query);
  throw errors.invalidRequestStructure(`scope kind '${kind}' is not yet supported`);
}

function tooManyRequestsData (message: string) {
  return commonMeta.setCommonMeta({ error: errorHandling.getPublicErrorData(errors.tooManyRequests(message)) });
}

// Socket.io calls were historically NOT audited (only the HTTP result.onEnd
// path fires audit). That leaves a compromised access's websocket activity out
// of the application audit trail, which the breach-scope tool depends on. Wire
// audit here, resolved once and memoised (audit:active is boot-fixed config).
let socketAuditPromise: Promise<{ active: boolean; audit: { validApiCall: (c: unknown, r: unknown) => Promise<void>; errorApiCall: (c: unknown, e: unknown) => Promise<void> } | null }> | null = null;
function getSocketAudit () {
  if (socketAuditPromise == null) {
    socketAuditPromise = (async () => {
      const config = await getConfig();
      const active = config.get('audit:active') === true;
      return { active, audit: active ? require('audit').default : null };
    })();
  }
  return socketAuditPromise;
}
// Manages contexts for socket-io. A NamespaceContext is created when the first
// client connects to a namespace and dropped when its last client leaves.
// Keyed by namespace object, not name: socket.io can release a namespace while
// a socket is still in its handshake and create a new object under the same
// name, and each live object needs its own context.
//

class Manager {
  contexts: Map<SocketNamespace, NamespaceContext>;

  logger: Logger;

  io: SocketServer;

  api: Api;

  storageLayer: unknown;

  customAuthStepFn: CustomAuthFunction | null;

  apiVersion: string | null;

  hostname: string;

  // Connections held (or being set up) in this worker, per access (by the
  // base of its id, so every serial of one access counts together) and per
  // account (by user id).
  connectionsPerAccess: Map<string, number>;

  connectionsPerUser: Map<string, number>;
  constructor (logger: Logger, io: SocketServer, api: Api, storageLayer: unknown, customAuthStepFn: CustomAuthFunction | null) {
    this.logger = logger;
    this.io = io;
    this.api = api;
    this.contexts = new Map();
    this.storageLayer = storageLayer;
    this.customAuthStepFn = customAuthStepFn;
    this.apiVersion = null;
    this.hostname = require('os').hostname();
    this.connectionsPerAccess = new Map();
    this.connectionsPerUser = new Map();
  }

  // Take a connection slot for an authenticated handshake. Taken during the
  // handshake, before the socket connects, so concurrent handshakes cannot
  // all pass the check. Returns the function giving the slot back (acting
  // once however often it is called), or null when the access or the account
  // is at its ceiling.
  reserveConnectionSlot (accessId: string, userId: string): (() => void) | null {
    const accessKey = parseAccessRef(accessId).base;
    const maxPerAccess = socketIOLimit('maxConnectionsPerAccess');
    const maxPerUser = socketIOLimit('maxConnectionsPerUser');
    if (maxPerAccess > 0 && (this.connectionsPerAccess.get(accessKey) ?? 0) >= maxPerAccess) return null;
    if (maxPerUser > 0 && (this.connectionsPerUser.get(userId) ?? 0) >= maxPerUser) return null;
    // Counted even while a ceiling is off, so turning it on counts right.
    addToCount(this.connectionsPerAccess, accessKey, 1);
    addToCount(this.connectionsPerUser, userId, 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      addToCount(this.connectionsPerAccess, accessKey, -1);
      addToCount(this.connectionsPerUser, userId, -1);
    };
  }

  // Returns true if the `candidate` could be a username on a lexical level.
  //
  looksLikeUsername (candidate: string): boolean {
    const reUsername = new RegExp(USERNAME_REGEXP_STR);
    const lowercasedUsername = candidate.toLowerCase(); // for retro-compatibility
    return reUsername.test(lowercasedUsername);
  }

  // Extracts the username from the given namespace name: its last path
  // segment (a trailing '/' ignored), as given. Returns null if that segment
  // does not look like a username.
  //
  //    manager.extractUsername('/foobar') // => 'foobar'
  //
  extractUsername (namespaceName: string): string | null {
    const ns = cleanNS(namespaceName);
    if (!ns.startsWith('/')) { return null; }
    // assert: namespaceName[0] === '/'
    const candidate = ns.slice(1);
    if (!this.looksLikeUsername(candidate)) { return null; }
    return candidate;
    /**
     * Takes the last field of the NS path
     *
     */
    function cleanNS (namespace: string): string {
      let cleaned = '' + namespace;
      // remove eventual trailing "/"
      if (cleaned.slice(-1) === '/') { cleaned = cleaned.slice(0, -1); }
      // get last element of path
      const s = cleaned.lastIndexOf('/');
      if (s > 0) {
        cleaned = cleaned.slice(s);
      }
      return cleaned;
    }
  }

  // The context of the namespace `socketNs` a socket just connected to.
  //
  // Contexts are keyed by namespace OBJECT (`/alice` and `/alice/alice` are
  // two namespaces of one user, each needing its own notifications), and
  // dropped when their last connection leaves. Not by name: socket.io
  // releases a namespace once its last connected socket leaves, even while
  // another socket of it is still in the handshake; that socket then joins
  // the released object, and the next connection gets a new object under the
  // same name. Both objects hold live sockets, so each keeps its own context
  // (a context keyed by name would follow the newer object and leave the
  // older one's sockets without notifications).
  //
  // The context listens to the notifications of `username`, the account's
  // canonical username as the handshake resolved it: the namespace may name
  // the account by an alias, while every notification is emitted under the
  // canonical username. A context already open on that namespace for
  // another account (an alias released and reassigned meanwhile) is not
  // joined.
  //
  // Everything after the first await runs without yielding to I/O, so a
  // disconnect cannot interleave between the lookup and the caller's
  // `onConnect`.
  async ensureInitNamespace (socketNs: SocketNamespace, username: string): Promise<NamespaceContext> {
    await initAsyncProps.call(this);
    let context = this.contexts.get(socketNs);
    if (typeof context === 'undefined') {
      context = new NamespaceContext(username, socketNs, this.api, this.logger, this.apiVersion, this.hostname, this.storageLayer, this);
      this.contexts.set(socketNs, context);
    } else if (context.username !== username) {
      throw new Error(`namespace '${socketNs.name}' is open for another account`);
    }
    await context.open();
    return context;
    /**
     * putting this here because putting it above requires rendering too much code async. I'm sorry.
     */
    async function initAsyncProps (this: Manager) {
      if (this.apiVersion == null) { this.apiVersion = await getAPIVersion(); }
    }
  }

  // Fan the client-revoke sweep out over every open namespace.
  //
  // The per-namespace method below is the single implementation, and pubsub
  // drives it directly on an access change. This manager-level entry
  // point exists for the periodic sweep in `index.ts`, which is the backstop
  // for the case where that notification never arrives: after a broker loss,
  // an access can be revoked with no `accessesChanged` reaching this worker,
  // and an already-open socket authenticates once at handshake, so nothing
  // else would ever re-check it.
  revalidateConnections (): void {
    for (const context of this.contexts.values()) {
      context.revalidateConnections();
    }
  }

  // Forget the context of a namespace whose last connection left (only if it
  // is still the one registered for that namespace).
  dropContext (context: NamespaceContext): void {
    if (this.contexts.get(context.socketNs) === context) this.contexts.delete(context.socketNs);
  }
}

class NamespaceContext {
  username: string | null;

  socketNs: SocketNamespace;

  api: Api;

  logger: Logger;

  apiVersion: string | null;

  hostname: string;

  connections: Map<string, Connection>;

  pubsubRemover: PubsubRemover | null;

  storageLayer: unknown;

  manager: Manager | null;
  constructor (username: string | null, socketNs: SocketNamespace, api: Api, logger: Logger, apiVersion: string | null, hostname: string, storageLayer: unknown, manager: Manager | null = null) {
    this.username = username;
    this.socketNs = socketNs;
    this.api = api;
    this.logger = logger;
    this.connections = new Map();
    this.pubsubRemover = null;
    this.apiVersion = apiVersion;
    this.hostname = hostname;
    this.storageLayer = storageLayer;
    this.manager = manager;
  }

  // When the last revalidation pass started (performance.now() ms), and the
  // pass scheduled at the end of the current window, if any.
  lastRevalidationAt: number = -Infinity;

  revalidationTimer: ReturnType<typeof setTimeout> | null = null;

  // An access change (narrow / revoke / delete) may invalidate live
  // connections. Re-validate each: a revoked/deleted token drops the socket; a
  // narrowed token has its now-forbidden scopes pruned.
  //
  // Each pass reads every connection's access from storage, so a burst of
  // access changes must not trigger one pass each: a pass runs at once when
  // none ran in the last REVALIDATION_WINDOW_MS, otherwise a single pass is
  // scheduled at the end of that window (covering every change until then).
  revalidateConnections (): void {
    if (this.revalidationTimer != null) return;
    const wait = this.lastRevalidationAt + REVALIDATION_WINDOW_MS - performance.now();
    if (wait <= 0) {
      this.runRevalidation();
      return;
    }
    this.revalidationTimer = setTimeout(() => {
      this.revalidationTimer = null;
      this.runRevalidation();
    }, wait);
    this.revalidationTimer.unref(); // must not keep the worker alive
  }

  private runRevalidation (): void {
    this.lastRevalidationAt = performance.now();
    for (const conn of this.connections.values()) {
      conn.revalidate(this.storageLayer).catch((err: unknown) => this.logger.warn('scoped-notification revalidate failed', err));
    }
  }

  reprepareConnections (): void {
    for (const conn of this.connections.values()) {
      if (!conn.hasScopes()) continue;
      conn.reprepareScopes().catch((err: unknown) => this.logger.warn('scoped-notification re-prepare failed', err));
    }
  }

  // Adds a connection to the namespace. This produces a `Connection` instance
  // and stores it in (our) namespace.
  //
  addConnection (socket: SocketLike, _methodContext?: MethodContext) {
    // This will represent state that we keep for every connection.
    const connection = new Connection(this.logger, socket, this, socket.methodContext, this.api, this.apiVersion, this.hostname, this.storageLayer);
    // Permanently store the connection in this namespace.
    this.storeConnection(connection);
    socket.once('disconnect', () => {
      this.onDisconnect(connection).catch((err: unknown) => {
        this.logger.error('socket.io: disconnect handling failed', err);
      });
    });
    connection.init();
  }

  storeConnection (conn: Connection) {
    const connMap = this.connections;
    connMap.set(conn.key(), conn);
  }

  deleteConnection (conn: Connection) {
    const connMap = this.connections;
    connMap.delete(conn.key());
  }

  async open () {
    // If we've already got an active subscription, leave it be.
    if (this.pubsubRemover != null) { return; }
    this.pubsubRemover = pubsub.notifications.onAndGetRemovable(this.username, this.messageFromPubSub.bind(this));
  }

  messageFromPubSub (payload: PubsubPayload) {
    // Structured payloads carry both an event type and data fields:
    // forward the entire payload alongside the socket event name.
    // Legacy string payloads stay arg-less for back-compat with
    // existing SDK consumers (eventsChanged / accessesChanged /
    // streamsChanged listeners called without args today).
    if (payload != null && typeof payload === 'object' && typeof payload.type === 'string') {
      const message = messageMap[payload.type];
      if (message === 'accessUpdated') {
        this.emitAccessUpdated(payload);
        this.revalidateConnections();
      } else if (message != null) {
        this.socketNs.emit(message, payload);
      } else {
        this.logger.debug('Unknown structured payload', payload);
      }
      return;
    }
    if (payload === pubsub.USERNAME_BASED_ACCOUNT_CHANGED) {
      this.disconnectIfRenamed().catch((err: unknown) => this.logger.warn('socket.io: username change check failed', err));
      return;
    }
    const message = pubsubMessageToSocket(payload);
    if (message != null) {
      this.emitCoarse(message);
      if (message === 'accessesChanged') this.revalidateConnections();
      // Scopes are resolved to a set of streams: a stream created, moved or
      // deleted changes that set (e.g. a new child of a watched stream).
      if (message === 'streamsChanged') this.reprepareConnections();
    } else {
      this.logger.debug('Unknown payload', payload);
    }
  }

  // The account changed (the notification is sent under the former and the
  // new name on a username change). Every connection of this context holds a
  // method context, and this context a subscription, made under the username
  // of the handshake: once the account has another username they would act
  // and listen under a name that is no longer its own, and stay silent.
  // Disconnect them (the client reconnects, by either name) and forget the
  // context.
  async disconnectIfRenamed (): Promise<void> {
    const first = this.connections.values().next().value;
    const userId = first?.methodContext.user?.id;
    if (userId == null) return;
    const usersRepository = await getUsersRepository();
    const current = await usersRepository.getUsernameForUserId(userId);
    if (current === this.username) return;
    this.logger.info(`Namespace ${this.socketNs.name}: the account's username changed, disconnecting ${this.connections.size} socket(s)`);
    for (const conn of [...this.connections.values()]) {
      try { conn.socket.disconnect(); } catch { /* already gone */ }
    }
    this.manager?.dropContext(this);
    await this.close();
  }

  // `accessUpdated` names an access and its new serial: only the connections
  // authenticated with that access receive it (the others get the coarse
  // `accessesChanged` emitted with it).
  emitAccessUpdated (payload: PubsubPayload) {
    let base: string;
    try {
      base = parseAccessRef(String((payload as { accessId?: unknown }).accessId)).base;
    } catch (err) {
      this.logger.debug('accessUpdated without a valid access id', payload);
      return;
    }
    for (const conn of this.connections.values()) {
      const accessId = conn.methodContext.access?.id;
      if (accessId != null && parseAccessRef(accessId).base === base) conn.socket.emit('accessUpdated', payload);
    }
  }

  // Emit a legacy coarse signal (eventsChanged / streamsChanged / accessesChanged).
  // Connections that registered at least one scope opt out of the broadcast:
  // they receive the unified `notificationsChanged` from the engine instead, so
  // they never double-fire. When no connection is scoped, the fast namespace
  // broadcast is used unchanged.
  emitCoarse (message: string) {
    let hasScoped = false;
    for (const conn of this.connections.values()) {
      if (conn.hasScopes()) { hasScoped = true; break; }
    }
    if (!hasScoped) {
      this.socketNs.emit(message);
      return;
    }
    for (const conn of this.connections.values()) {
      if (!conn.hasScopes()) conn.socket.emit(message);
    }
  }

  // Closes down resources associated with this namespace context.
  //
  async close () {
    if (this.revalidationTimer != null) {
      clearTimeout(this.revalidationTimer);
      this.revalidationTimer = null;
    }
    if (this.pubsubRemover == null) { return; }
    this.pubsubRemover();
    this.pubsubRemover = null;
  }

  // ------------------------------------------------------------ event handlers
  // Called when a new socket connects to the namespace `socketNs`.
  //
  onConnect (socket: SocketLike) {
    const logger = this.logger;
    const namespaceName = socket.nsp.name;
    logger.info(`New client connected on namespace '${namespaceName}' (context ${this.socketNs.name})`);

    // Attached to the socket by the handshake authentication (index.ts).
    const methodContext = socket.methodContext;
    if (methodContext == null) {
      logger.warn('AF: onNsConnect received handshake w/o method context.');
      return;
    }
    this.addConnection(socket, methodContext);
  }

  // Called when the underlying socket-io socket disconnects.
  //
  async onDisconnect (conn: Connection) {
    const logger = this.logger;
    const namespace = this.socketNs;
    // Tear down any scoped-notification subscriptions this connection held.
    conn.teardownScopes();
    // Remove the connection from our connection list.
    this.deleteConnection(conn);
    const remaining = this.connections.size;
    logger.info(`Namespace ${namespace.name}: socket disconnect (${remaining} conns remain).`);
    if (remaining > 0) { return; }
    // assert: We're the last connected socket in this namespace.
    logger.info(`Namespace ${namespace.name} closing down, cleaning up resources`);
    // socket.io deletes the namespace once its last socket leaves; forget this
    // context too, before anything else yields, so the next connection builds
    // a context bound to the new namespace.
    this.manager?.dropContext(this);
    // Namespace doesn't have any connections left, stop notifying.
    await this.close();
  }
}

class Connection {
  socket: SocketLike;

  methodContext: MethodContext;

  api: Api;

  logger: Logger;

  apiVersion: string | null;

  hostname: string;

  // Scoped-notification subscriptions held by this connection (key -> scope).
  scopes: Map<string, { kind: string; rawQuery: RawScopeQuery; prepared: EventMatchQuery }>;

  subscriber: Subscriber | null;

  storageLayer: unknown;

  // Calls running on this connection (see onMethodCall).
  inflightCalls = 0;

  // When a call last kept the session alive (the handshake did, at connection).
  lastSessionTouchAt = performance.now();
  constructor (logger: Logger, socket: SocketLike, namespaceContext: NamespaceContext, methodContext: MethodContext, api: Api, apiVersion: string | null, hostname: string, storageLayer: unknown) {
    this.socket = socket;
    this.methodContext = methodContext;
    this.api = api;
    this.logger = logger;
    this.apiVersion = apiVersion;
    this.hostname = hostname;
    this.scopes = new Map();
    this.subscriber = null;
    this.storageLayer = storageLayer;
  }

  hasScopes (): boolean {
    return this.scopes.size > 0;
  }

  // Re-resolve this connection's access (after an access change, or on the
  // periodic sweep). Any failure (token revoked, deleted or expired, session
  // ended, client revoked, or the read itself failing) drops the connection,
  // so a revoked token does not keep working on an open socket. A
  // surviving-but-narrowed token has its now-forbidden scopes pruned.
  async revalidate (storageLayer: unknown): Promise<void> {
    // Read from storage, not the access cache: this sweep is the backstop for
    // a worker that missed an invalidation, whose cache may still be stale.
    try {
      await this.methodContext.refreshExpandedAccessFromStorage(storageLayer as Parameters<MethodContext['refreshExpandedAccessFromStorage']>[0]);
    } catch (err) {
      this.teardownScopes();
      this.socket.disconnect();
      return;
    }
    await this.reprepareScopes();
  }

  // Resolve every scope again (permissions and stream tree as they are now).
  // Coalesced: a burst of changes while one pass runs costs one more pass.
  private reprepareRunning = false;
  private reprepareAgain = false;
  async reprepareScopes (): Promise<void> {
    if (this.reprepareRunning) { this.reprepareAgain = true; return; }
    this.reprepareRunning = true;
    try {
      do {
        this.reprepareAgain = false;
        for (const [key, s] of [...this.scopes]) {
          try {
            s.prepared = await prepareScopeByKind(this.methodContext, s.kind, s.rawQuery);
          } catch (err) {
            // Out of permission (or its stream gone): drop it. Any other
            // failure keeps the scope as it was until the next pass.
            if (err instanceof APIError) this.scopes.delete(key);
          }
        }
      } while (this.reprepareAgain);
    } finally {
      this.reprepareRunning = false;
    }
    this.syncSubscriber();
  }

  // Unregister from the engine and drop all scopes (on disconnect, a failed re-validation or the last unsubscribe).
  teardownScopes (): void {
    if (this.subscriber != null) {
      notificationEngine.unregister(this.methodContext.user.username, this.subscriber);
      this.subscriber = null;
    }
    this.scopes.clear();
  }

  // Register with the engine (once) and keep its scope array in sync.
  private syncSubscriber (): void {
    if (this.scopes.size === 0) {
      this.teardownScopes();
      return;
    }
    if (this.subscriber == null) {
      this.subscriber = {
        id: this.socket.id,
        scopes: [],
        deliver: (keys: string[]) => this.socket.emit('notificationsChanged', { keys }),
        // A change of the managed store: the socket's access as it is now
        // (the user policy may have narrowed it since the scopes were prepared).
        admit: (payload) => accessAdmitsManagedSignal(this.methodContext.access, payload)
      };
      notificationEngine.register(this.methodContext.user.username, this.subscriber);
    }
    this.subscriber.scopes = [...this.scopes.entries()].map(([key, s]) => ({ key, kind: s.kind as 'events' | 'streams' | 'accesses', query: s.prepared }));
  }

  // Dispatch a scoped-subscription protocol message.
  async onSubscriptionOp (op: string, payload: unknown, callback: SocketCallback): Promise<void> {
    try {
      if (op === 'getSubscriptions') {
        return callback(null, { scopes: this.scopesForDisplay() });
      }
      if (op === 'unsubscribe') {
        this.removeScopes(payload);
        return callback(null, { ok: true, keys: [...this.scopes.keys()] });
      }
      // `subscribe` does not go through the API's call dispatcher, so the
      // input check every method call gets is applied here.
      const surrogatePath = loneSurrogatePath(payload);
      if (surrogatePath != null) throw errors.invalidParametersFormat(loneSurrogateMessage(surrogatePath));
      await this.addScopes(payload); // op === 'subscribe'
      return callback(null, { ok: true, keys: [...this.scopes.keys()] });
    } catch (err) {
      return callback(commonMeta.setCommonMeta({ error: errorHandling.getPublicErrorData(err) }));
    }
  }

  private scopesForDisplay (): Record<string, { kind: string; query: RawScopeQuery }> {
    const out: Record<string, { kind: string; query: RawScopeQuery }> = {};
    for (const [key, s] of this.scopes) out[key] = { kind: s.kind, query: s.rawQuery };
    return out;
  }

  private removeScopes (payload: unknown): void {
    const p = (payload ?? {}) as { key?: string; keys?: string[]; all?: boolean };
    if (p.all === true) this.scopes.clear();
    else if (Array.isArray(p.keys)) for (const k of p.keys) this.scopes.delete(k);
    else if (p.key != null) this.scopes.delete(p.key);
    this.syncSubscriber();
  }

  // All or nothing: the scopes of one `subscribe` are added together once
  // every one of them is prepared.
  private async addScopes (payload: unknown): Promise<void> {
    const specs = normalizeScopePayload(payload);
    for (const { key } of specs) {
      if (String(key).length > MAX_SCOPE_KEY_LENGTH) {
        throw errors.invalidParametersFormat(`A scope key is limited to ${MAX_SCOPE_KEY_LENGTH} characters.`);
      }
    }
    // Checked before preparing anything (each scope costs permission and
    // stream-tree work), and again before adding, as another `subscribe` of
    // this connection may have added scopes meanwhile.
    this.checkRoomForScopes(specs);
    const prepared: Array<{ key: string; kind: string; rawQuery: RawScopeQuery; prepared: EventMatchQuery }> = [];
    for (const { key, kind, query } of specs) {
      const preparedQuery = await prepareScopeByKind(this.methodContext, kind, query);
      prepared.push({ key, kind, rawQuery: query, prepared: preparedQuery });
    }
    this.checkRoomForScopes(specs);
    for (const s of prepared) this.scopes.set(s.key, { kind: s.kind, rawQuery: s.rawQuery, prepared: s.prepared });
    this.syncSubscriber();
  }

  // Refuse a `subscribe` that would take this connection past
  // `socketIO.maxScopesPerConnection` (replacing a key it holds adds none).
  // invalid-operation rather than too-many-requests: retrying cannot help,
  // only unsubscribing first.
  private checkRoomForScopes (specs: Array<{ key: string }>): void {
    const max = socketIOLimit('maxScopesPerConnection');
    if (max === 0) return;
    const added = new Set(specs.map((s) => s.key).filter((key) => !this.scopes.has(key))).size;
    if (this.scopes.size + added > max) {
      throw errors.invalidOperation(`A connection holds at most ${max} subscription scopes; unsubscribe some first.`);
    }
  }

  // This should be used as a key when storing the connection inside a Map.
  key (): string {
    return this.socket.id;
  }

  init () {
    // socketio-wildcard hands the '*' listener the packet only; the reply
    // function, when the client asked for one, is the packet's last element.
    // The listener's promise is caught here: a failure while handling one
    // message costs that client its answer, never the process.
    this.socket.on('*', (callData: unknown) => {
      this.onMethodCall(callData as CallData).catch((err: unknown) => {
        this.logger.error('socket.io: handling a call failed', err);
      });
    });
  }

  // ------------------------------------------------------------ event handlers
  // Called when the socket wants to call a Pryv IO method.
  //
  async onMethodCall (callData: CallData) {
    if (!callData || !callData.data || callData.data.length !== 3) {
      return;
    }
    const apiMethod = callData.data[0];
    const params = callData.data[1];
    // The third element comes from the client: it is a function only when the
    // client requested an acknowledgement; any other value gets no reply.
    const ack: unknown = callData.data[2];
    const callback: SocketCallback = typeof ack === 'function' ? ack as SocketCallback : noReply;
    // Messages are dispatched as they arrive, without waiting for earlier
    // ones: past `socketIO.maxInflightCallsPerConnection` running calls, a new
    // one is answered at once without running. Counted before anything
    // awaits, so messages arriving back to back see each other's count.
    const maxInflight = socketIOLimit('maxInflightCallsPerConnection');
    if (maxInflight > 0 && this.inflightCalls >= maxInflight) {
      return callback(tooManyRequestsData(`At most ${maxInflight} calls run at once on one connection; wait for an answer before sending more.`));
    }
    this.inflightCalls++;
    this.touchSessionOnActivity();
    try {
      // Scoped-subscription protocol messages are handled inline, not
      // dispatched to the API (the wildcard '*' handler catches every
      // emitted event).
      if (SUBSCRIPTION_OPS.has(apiMethod)) {
        return await this.onSubscriptionOp(apiMethod, params, callback);
      }
      return await this.runMethodCall(apiMethod, params, callback);
    } finally {
      this.inflightCalls--;
    }
  }

  // A call is activity: keep the personal session alive, at most once per
  // SESSION_TOUCH_INTERVAL_MS (see there).
  touchSessionOnActivity (): void {
    const now = performance.now();
    if (now - this.lastSessionTouchAt < SESSION_TOUCH_INTERVAL_MS) return;
    this.lastSessionTouchAt = now;
    this.methodContext.touchSession(this.storageLayer as Parameters<MethodContext['touchSession']>[0]);
  }

  async runMethodCall (apiMethod: string, params: unknown, callback: SocketCallback) {
    // Calls on one connection can run at the same time. Each gets its own
    // context layered over the connection's (which keeps the account, the
    // access and their refreshes): what a call writes (method id, tracing,
    // audit enrichment) stays its own, so one call's audit row or usage count
    // never carries another call's method.
    const methodContext = Object.create(this.methodContext) as MethodContext;
    const tracing = initRootSpan('socket.io', {
      apiVersion: this.apiVersion,
      hostname: this.hostname
    }) as { finishSpan: (n: string) => void; setError: (n: string, err: unknown) => void };
    methodContext.tracing = tracing;
    const api = this.api;
    const logger = this.logger;
    methodContext.methodId = apiMethod;
    // The method id comes from the client: methods that take credentials
    // instead of a token refuse to run on this transport.
    methodContext.genericDispatch = 'socket.io';

    const userName = methodContext.user.username;
    // Accept streamQueries in JSON format for socket.io
    methodContext.acceptStreamsQueryNonStringified = true;
    // Shadow the breach-scope audit enrichment: only a read sets it, and a
    // value left on the connection's context must not show on this call's row.
    methodContext.auditRecordCount = undefined;
    methodContext.auditRecordCountIncomplete = undefined;
    methodContext.auditScopedStreamIds = undefined;
    methodContext.auditScopedStreamCount = undefined;
    try {
      const result = await fromCallback((cb: NodeCallback) => api.call(methodContext, params, cb));
      if (result == null) { throw new Error('AF: either err or result must be non-null'); }
      const obj = await fromCallback((cb: NodeCallback) => result.toObject(cb));
      // Audit the successful call. toObject has drained the result, so streamed
      // reads have finished counting. Best-effort: a bad audit event must not
      // break the socket response (mirrors the HTTP post-response semantics).
      try {
        const sa = await getSocketAudit();
        if (sa.active && sa.audit != null) await sa.audit.validApiCall(methodContext, result);
      } catch (auditErr) {
        logger.error('[socket.io audit] validApiCall failed for ' + apiMethod, auditErr);
      }
      // good ending
      tracing.finishSpan('socket.io');
      // remove tracing for next call
      methodContext.tracing = null;
      return callback(null, commonMeta.setCommonMeta(obj));
    } catch (err) {
      errorHandling.logError(err, {
        url: `socketIO/${userName}`,
        method: apiMethod,
        body: params
      }, logger);
      // Audit the failed call too (the HTTP error middleware does this for HTTP;
      // sockets never had it). Best-effort: must not mask the original error.
      try {
        const sa = await getSocketAudit();
        if (sa.active && sa.audit != null) await sa.audit.errorApiCall(methodContext, err);
      } catch (auditErr) {
        logger.error('[socket.io audit] errorApiCall failed for ' + apiMethod, auditErr);
      }
      // bad ending
      tracing.setError('socket.io', err);
      tracing.finishSpan('socket.io');
      return callback(commonMeta.setCommonMeta({
        error: errorHandling.getPublicErrorData(err)
      }));
    }
    // NOT REACHED
  }
}
const messageMap: Record<string, string> = {};
messageMap[pubsub.USERNAME_BASED_EVENTS_CHANGED] = 'eventsChanged';
messageMap[pubsub.USERNAME_BASED_ACCESSES_CHANGED] = 'accessesChanged';
messageMap[pubsub.USERNAME_BASED_STREAMS_CHANGED] = 'streamsChanged';
messageMap[pubsub.ACCESS_UPDATED] = 'accessUpdated';
function pubsubMessageToSocket (payload: unknown): string | undefined {
  const key = typeof payload === 'object' ? JSON.stringify(payload) : (payload as string);
  return messageMap[key];
}

// Normalize the client `subscribe` payload into a flat list of scope specs.
// Accepts a single `{ key, kind?, query }` or a bulk `{ scopes: { key -> { kind?, query } } }`.
function normalizeScopePayload (payload: unknown): Array<{ key: string; kind: string; query: RawScopeQuery }> {
  const p = (payload ?? {}) as { key?: string; kind?: string; query?: RawScopeQuery; scopes?: Record<string, { kind?: string; query?: RawScopeQuery }> };
  if (p.scopes != null && typeof p.scopes === 'object') {
    return Object.entries(p.scopes).map(([key, v]) => ({ key, kind: v.kind ?? 'events', query: v.query ?? {} }));
  }
  if (p.key != null) {
    return [{ key: p.key, kind: p.kind ?? 'events', query: p.query ?? {} }];
  }
  throw errors.invalidRequestStructure('subscribe requires { key, query } or { scopes: { key: { query } } }');
}
/** `delta` added to the count of `key`; a count back to 0 is forgotten. */
function addToCount (counts: Map<string, number>, key: string, delta: number): void {
  const next = (counts.get(key) ?? 0) + delta;
  if (next > 0) counts.set(key, next);
  else counts.delete(key);
}
export default Manager;
export { Manager, NamespaceContext };

// Local types for the socket-io plumbing this module wraps. Kept minimal:
// only the surface area Manager / NamespaceContext / Connection actually use.
type SocketNamespace = {
  name: string;
  emit (event: string, ...args: unknown[]): void;
};
type SocketServer = {
  of (namespacePattern: string): SocketNamespace;
};
type SocketLike = {
  id: string;
  nsp: { name: string };
  methodContext: MethodContext;
  on (event: string, listener: (...args: unknown[]) => unknown): unknown;
  once (event: string, listener: (...args: unknown[]) => unknown): unknown;
  emit (event: string, ...args: unknown[]): unknown;
  disconnect (): unknown;
};
type Api = {
  call (context: MethodContext, params: unknown, cb: (err: Error | null, result?: unknown) => void): void;
};
type NodeCallback<T = unknown> = (err: Error | null | undefined, value?: T) => void;
type SocketCallback = (err: Error | null | undefined, result?: unknown) => void;
type CallData = { data: [string, unknown, unknown?] };
/** Reply used when the client sent no acknowledgement function. */
function noReply (): void {}
type PubsubPayload = { type?: string; [key: string]: unknown } | string | null;
type PubsubRemover = () => void;
