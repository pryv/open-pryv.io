/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
import type { IncomingHttpHeaders } from 'node:http';
import { clientIp } from 'middleware/src/clientIp.ts';
import type { CanReadEventAccess } from 'business/src/accesses/canReadEvent.ts';
const require = createRequire(import.meta.url);
const { canReadEvent } = require('business/src/accesses/canReadEvent.ts');
const { isHiddenFrom } = require('business/src/streams/hiddenRegions.ts') as typeof import('business/src/streams/hiddenRegions.ts');
const { isComputableEventId } = require('business/src/accesses/computableEventIds.ts') as typeof import('business/src/accesses/computableEventIds.ts');

const { fromCallback } = require('utils');
const { LRUCache: LRU } = require('lru-cache');
const logger = require('@pryv/boiler').getLogger('metadata_cache');
const storage = require('storage');
const MethodContext = require('business').MethodContext;
const errors = require('errors').factory;
const { SeriesRowType } = require('business').types;
const { seriesNamespace, accountSeriesNamespaces, gatherAccountSeries } = require('business/src/series/namespace.ts');
const { pubsub } = require('messages');
const { getMall } = require('mall');
// A single HFS server will keep at maximum this many credentials in cache.
const LRU_CACHE_SIZE = 10000;
// Credentials will be cached for at most this many ms.
const LRU_CACHE_MAX_AGE_MS = 1000 * 60 * 5; // 5 mins
// Series repository handle: only dropMeasurement and renameDatabase are reached from here.
type SeriesRepoLike = {
  connection: {
    dropMeasurement: (...args: unknown[]) => unknown;
    renameDatabase: (from: string, to: string) => Promise<void> | void;
  }
};
/** Holds metadata related to series for some time so that we don't have to
 * compile it every time we store data in the server.
 *
 * Caches the metadata of a series per `username/eventId/accessToken`, with
 * the keys listed per event and per token so an event update drops them.
 * */
class MetadataCache {
  loader: MetadataLoader;
  // Stores:
  //  - username/eventId -> [accessTokens]
  //  - accessToken -> [username/eventId/accessToken, ...]
  //  - username/eventId/accessToken -> SeriesMetadataImpl
  cache: InstanceType<typeof LRU>;

  series: SeriesRepoLike;

  mall: unknown;

  config: { get: (key: string) => unknown };

  // Removers for the listeners added to the process-wide `pubsub.series`.
  unsubscribers: Array<() => void> = [];

  // Bumped by every invalidation: a load that started before one is returned
  // but not cached, as it may hold the metadata from before the change.
  invalidations: number = 0;
  constructor (series: SeriesRepoLike, metadataLoader: MetadataLoader, config: { get: (key: string) => unknown }) {
    this.loader = metadataLoader;
    this.series = series;
    this.config = config;
    // Cap the entry age to the operator client-revoke SLA. A cache HIT returns
    // the cached metadata WITHOUT re-authenticating (the MISS path's loader is
    // what runs the client-revoke check), so a 5-min TTL would let a revoked
    // oauth token keep writing HF series long past oauth.clientRevokeCheckSeconds.
    // Bounding the TTL makes an entry expire (and thus re-auth + re-check)
    // within the revoke window (30 s when the setting is absent).
    let revokeMs = 30_000;
    const configuredRevoke = Number(config.get('oauth:clientRevokeCheckSeconds'));
    if (Number.isFinite(configuredRevoke) && configuredRevoke > 0) revokeMs = configuredRevoke * 1000;
    const options = {
      max: LRU_CACHE_SIZE,
      ttl: Math.min(LRU_CACHE_MAX_AGE_MS, revokeMs)
    };
    this.cache = new LRU(options);
    // messages
    this.subscribeToNotifications();
  }

  async init () {
    this.mall = await getMall();
  }

  // transport messages
  // Points written before a username change stay under the former name, an
  // alias of the account: drop the measurement under every name it holds.
  async dropSeries (usernameEvent: UsernameEvent) {
    const measurement = 'event.' + usernameEvent.event.id;
    try {
      let namespaces = [seriesNamespace(usernameEvent.username)];
      const usersIndex = await storage.getUsersLocalIndex();
      const userId = await usersIndex.getUserId(usernameEvent.username);
      if (userId != null) {
        namespaces = await accountSeriesNamespaces(usersIndex, userId, usernameEvent.username);
      }
      for (const namespace of namespaces) {
        await this.series.connection.dropMeasurement(measurement, namespace);
      }
    } catch (err: unknown) {
      logger.error('Could not drop the series of a deleted event', err);
    }
  }

  invalidateEvent (usernameEvent: UsernameEvent) {
    this.invalidations++;
    const cache = this.cache;
    const eventKey = usernameEvent.username + '/' + usernameEvent.event.id;
    const cachedTokenListForEvent = cache.get(eventKey) as string[] | undefined;
    if (cachedTokenListForEvent != null) {
      cachedTokenListForEvent.forEach((token: string) => {
        cache.delete(eventKey + '/' + token);
      });
    }
  }

  // A username change moves the account's series under the new name: forget
  // every entry addressed by, or holding the namespace of, the former name,
  // or the next write through it would land under that name again.
  // The core moves the series when it emits the change, but until this
  // message arrives a write through the former name still uses the cached
  // namespace and lands under it, after that move: gather once more here,
  // where every write that used the forgotten entries is behind us (a write
  // already in flight at this moment can still land under the former name;
  // it is gathered at the next username change, or by
  // bin/gather-former-series.js).
  forgetUsername (change: { username: string; newUsername?: string }) {
    this.invalidations++;
    const prefix = change.username + '/';
    for (const [key, value] of this.cache.entries()) {
      const holdsName = value instanceof SeriesMetadataImpl && value.userName === change.username;
      if (holdsName || String(key).startsWith(prefix)) this.cache.delete(key);
    }
    if (change.newUsername != null) this.gatherSeries(change.newUsername); // never rejects
  }

  /**
   * The account's former-name namespaces merged into its username's, the
   * username read now (renamed again since, it is the latest name); a failure
   * is logged, never raised.
   */
  async gatherSeries (newUsername: string): Promise<void> {
    try {
      const usersIndex = await storage.getUsersLocalIndex();
      const userId = await usersIndex.getUserId(newUsername);
      if (userId == null) return; // not served here
      const username = await usersIndex.getUsername(userId);
      if (username == null) return;
      await gatherAccountSeries(this.series.connection, usersIndex, userId, username);
    } catch (err: unknown) {
      logger.error(`Could not gather the series of the former names of "${newUsername}"`, err);
    }
  }

  subscribeToNotifications () {
    this.unsubscribers.push(
      pubsub.series.onAndGetRemovable(pubsub.SERIES_UPDATE_EVENTID_USERNAME, this.invalidateEvent.bind(this)),
      pubsub.series.onAndGetRemovable(pubsub.SERIES_DELETE_EVENTID_USERNAME, this.dropSeries.bind(this)),
      pubsub.series.onAndGetRemovable(pubsub.SERIES_USERNAME_CHANGED, this.forgetUsername.bind(this))
    );
  }

  /**
   * Stops listening to `pubsub.series`. `pubsub` is a process-wide singleton,
   * so a cache that is dropped without this keeps receiving (and acting on)
   * series updates and deletions.
   */
  close () {
    for (const unsubscribe of this.unsubscribers) unsubscribe();
    this.unsubscribers = [];
  }

  // cache logic
  // `clientIp` is not part of the cache key: the cached value is the series
  // metadata, which does not depend on who asks from where.
  async forSeries (userName: string, eventId: string, accessToken: string, clientIp: string | null = null) {
    const cache = this.cache;
    const key = [userName, eventId, accessToken].join('/');
    // to make sure we update the tokenList "recently used info" cache we also get eventKey
    const eventKey = [userName, eventId].join('/');
    // Read (not used here) so the per-event and per-token lists stay as
    // recently used as the entries they list, and are not evicted first.
    cache.get(eventKey);
    cache.get(accessToken);
    const cachedValue = cache.get(key);
    if (cachedValue != null) {
      logger.debug(`Using cached credentials for ${userName} / ${eventId}.`);
      return cachedValue;
    }
    const invalidationsBefore = this.invalidations;
    const newValue = await this.loader.forSeries(userName, eventId, accessToken, clientIp);
    // Invalidated while loading: the value may predate the change.
    if (this.invalidations !== invalidationsBefore) return newValue;
    // The lists are read after the load, with no await before they are
    // written: two loads of the same event close together each add their
    // token, neither overwrites the other's.
    const cachedTokenListForEvent = cache.get(eventKey) as string[] | undefined;
    if (cachedTokenListForEvent == null) {
      cache.set(eventKey, [accessToken]);
    } else if (!cachedTokenListForEvent.includes(accessToken)) {
      cache.set(eventKey, cachedTokenListForEvent.concat(accessToken));
    }
    const cachedEventListForTokens = cache.get(accessToken) as string[] | undefined;
    if (cachedEventListForTokens == null) {
      cache.set(accessToken, [key]);
    } else if (!cachedEventListForTokens.includes(key)) {
      cache.set(accessToken, cachedEventListForTokens.concat(key));
    }
    cache.set(key, newValue);
    return newValue;
  }
}
/** Loads metadata related to a series from the main database.
 */
class MetadataLoader {
  storage: unknown;

  mall: unknown;

  async init (mall: unknown, _logger: unknown) {
    this.mall = mall;
    this.storage = await storage.getStorageLayer();
  }

  forSeries (userName: string, eventId: string, accessToken: string, clientIp: string | null = null) {
    const storage = this.storage;
    const mall = this.mall;
    // Retrieve Access (including accessLogic). The source ip is left out
    // when the caller has no request to take it from.
    const contextSource: { name: string; ip?: string } = { name: 'hf' };
    if (clientIp != null) contextSource.ip = clientIp;
    const customAuthStep = null;
    const methodContext = new MethodContext(contextSource, userName, accessToken, customAuthStep);
    return fromCallback(async (returnValueCallback: (err: unknown, value?: unknown) => void) => {
      try {
        await methodContext.init();
        await methodContext.retrieveExpandedAccess(storage);
        const user = methodContext.user;
        const event = await (mall as { events: { getOne: (userId: string, eventId: string) => Promise<unknown> } }).events.getOne(user.id, eventId);
        const access = methodContext.access;
        // Because we called retrieveExpandedAccess above.
        if (access == null) { throw new Error('AF: access != null'); }
        // Because user was retrieved above.
        if (user == null) { throw new Error('AF: user != null'); }
        if (event == null) { return returnValueCallback(errors.unknownResource('event', eventId)); }
        // An event of a hidden region answers as a missing one, for reads and
        // writes alike (no existence oracle, no point written there).
        const streamIds = (event as { streamIds?: unknown }).streamIds;
        if (Array.isArray(streamIds) && streamIds.some((streamId: unknown) => isHiddenFrom(access, streamId))) {
          return returnValueCallback(errors.unknownResource('event', eventId));
        }
        // An id a caller can compute answers as a missing event to an access
        // that cannot read it (a 403, or the trashed refusal of a write,
        // would tell that it exists).
        if (isComputableEventId(eventId) && !(await canReadEvent(access, event as { streamIds?: string[] | null }))) {
          return returnValueCallback(errors.unknownResource('event', eventId));
        }
        const serieMetadata = new SeriesMetadataImpl(access, user, event as EventModel, methodContext.getTrackingAuthorId());
        serieMetadata.init().then(() => {
          returnValueCallback(null, serieMetadata);
        }, (error: unknown) => {
          returnValueCallback(error, serieMetadata);
        });
      } catch (err) {
        returnValueCallback(mapErrors(err));
      }
    });
    function mapErrors (err: unknown): Error {
      if (!(err instanceof Error)) { return new Error(String(err)); }
      // else
      return err;
    }
  }
}
/** Metadata on a series, obtained from querying the main database.
 *
 * NOTE Instances of this class get stored in RAM for some time. This is the
 *  reason why we don't store everything about the event and the user here,
 *  only things that we subsequently need for our operations.
 */
class SeriesMetadataImpl {
  permissions!: { write: boolean; read: boolean };

  userName: string;

  eventId: string;

  eventType: string;

  time: number;

  trashed: boolean;

  deleted: number | null;

  _access: AccessModel;

  _event: EventModel;

  /** Who writes through this series: the access id (plus caller id), never the credential. */
  authorId: string;
  constructor (access: AccessModel, user: UserModel, event: EventModel, authorId: string) {
    this._access = access;
    this.authorId = authorId;
    this._event = event;
    this.userName = user.username;
    this.eventId = event.id;
    this.time = event.time;
    this.eventType = event.type;
    this.trashed = event.trashed;
    this.deleted = event.deleted;
  }

  async init () {
    this.permissions = await definePermissions(this._access, this._event);
  }

  isTrashedOrDeleted () {
    return this.trashed || this.deleted != null;
  }

  canWrite () {
    return this.permissions.write;
  }

  canRead () {
    return this.permissions.read;
  }

  namespaceAndName () {
    return [seriesNamespace(this.userName), `event.${this.eventId}`];
  }

  // Return the InfluxDB row type for the given event.
  produceRowType (repo: { lookup (type: string): InstanceType<typeof SeriesRowType> & { isSeries: () => boolean; setSeriesMeta: (m: unknown) => void } }) {
    const type = repo.lookup(this.eventType);

    // NOTE: the instanceof check here serves to make the type system happy
    // about the value we return. If duck-typing via 'isSeries' is ever
    // needed, you'll need a different way of providing the same static
    // guarantee (think interfaces...).
    if (!type.isSeries() || !(type instanceof SeriesRowType)) { throw errors.invalidOperation("High Frequency data can only be stored in events whose type starts with 'series:'."); }
    type.setSeriesMeta(this);
    return type;
  }
}
async function definePermissions (access: AccessModel, event: EventModel) {
  const streamIds = event.streamIds;
  const permissions = {
    write: false,
    read: false
  };
  const streamIdsLength = streamIds.length;
  for (let i = 0; i < streamIdsLength && !permissions.write; i++) {
    if (await access.canCreateEventsOnStream(streamIds[i])) { permissions.write = true; }
  }
  // same exclusions as events.get
  permissions.read = await canReadEvent(access, event);
  return permissions;
}
/**
 * Client ip of an HF request, resolved the same way the API server's method
 * context resolves it: `X-Forwarded-For` only from a trusted proxy (the core's
 * own HFS dispatcher reaches this worker over loopback), else the socket peer.
 */
function requestClientIp (req: { headers: IncomingHttpHeaders; socket?: { remoteAddress?: string } }): string | null {
  return clientIp(req);
}

export { MetadataLoader, MetadataCache, requestClientIp, SeriesMetadataImpl };

type UsernameEvent = {
  username: string;
  event: {
    id: string;
  };
};
type AccessModel = CanReadEventAccess & {
  canCreateEventsOnStream(streamId: string): Promise<boolean>;
};
type EventModel = {
  id: string;
  streamIds: string[];
  type: string;
  time: number;
  trashed: boolean;
  deleted: number | null;
};
type UserModel = {
  id: string;
  username: string;
};
