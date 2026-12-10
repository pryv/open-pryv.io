/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

const { getLogger, getConfig } = require('@pryv/boiler');
const { LRUCache: LRU } = require('lru-cache');

type SynchroModule = {
  setCache (cache: unknown): void;
  registerListenerForUserId (userId: string): void;
  touchListener (userId: string): void;
  isFollowing (userId: string): boolean;
  isFollowingNames (): boolean;
  removeListenerForUserId (userId: string): void;
  unsetUser (username: string | null, userId?: string | null): void;
  unsetUserData (userId: string): void;
  unsetAccessLogic (userId: string, accessLogic: { id: string }): void;
};

const _caches: Record<string, InstanceType<typeof LRU>> = {};
const MAX_PER_CACHE_SIZE = 2000; // maximum elements for each cache (namespace)
const MAX_USERNAMES = 20000; // name -> userId entries (usernames and aliases)
const DEFAULT_MAX_AGE_SECONDS = 60;
const MAX_MAX_AGE_SECONDS = 300;
// Returned by the epoch getters while this process does not yet follow the
// user (subscription not confirmed by the broker): no epoch ever equals it, so
// the fill that captured it is not kept.
const NOT_FOLLOWED = -1;
// Max age of every cached entry (accesses, streams, name -> userId). Bounds how
// long a worker that missed an invalidation message can serve stale data.
let maxAgeMs = DEFAULT_MAX_AGE_SECONDS * 1000;
// Invariant: isSynchroActive === true implies synchro != null (both set
// together in loadConfiguration): the `synchro!` uses below rely on it.
let synchro: SynchroModule | null = null;
let isActive = false;
let isSynchroActive = false;
// False while the pub/sub broker connection is down: invalidations sent in the
// meantime are lost, so reads miss and nothing is cached until it is back.
let isTrusted = true;
const logger = getLogger('cache');
const debug: Record<string, (...args: unknown[]) => void> = {};
for (const key of ['set', 'get', 'unset', 'clear']) {
  const logg = logger.getLogger(key);
  debug[key] = function () {
    logg.debug(...arguments);
  };
}
/**
 * name (username or alias) -> { id: userId, primary: the name is the
 * account's canonical username }. One entry for both, so they are evicted and
 * busted together.
 */
type UserNameEntry = { id: string; primary: boolean };
let userIdForUsername = newUsernameMap();
function newUsernameMap () {
  return new LRU({ max: MAX_USERNAMES, ttl: maxAgeMs });
}
function getNameSpace (namespace: string) {
  if (namespace == null) { console.log('XXXX', new Error('Null namespace')); }
  return (_caches[namespace] ||
        (_caches[namespace] = new LRU({
          max: MAX_PER_CACHE_SIZE,
          ttl: maxAgeMs
        })));
}
function set (namespace: string, key: string, value: unknown) {
  if (!isActive || !isTrusted) { return; }
  if (key == null) { throw new Error('Null key for' + namespace); }
  getNameSpace(namespace).set(key, value);
  debug.set(namespace, key);
  return value;
}
function unset (namespace: string, key: string) {
  if (!isActive) { return; }
  if (key == null) { throw new Error('Null key for' + namespace); }
  getNameSpace(namespace).delete(key);
  debug.unset(namespace, key);
}
function get (namespace: string, key: string) {
  if (!isActive || !isTrusted) { return null; }
  if (key == null) { throw new Error('Null key for' + namespace); }
  debug.get(namespace, key);
  return getNameSpace(namespace).get(key);
}
function clear (namespace?: string) {
  if (namespace == null) {
    // clear all
    for (const ns of Object.keys(_caches)) {
      debug.clear(ns);
      delete _caches[ns];
    }
    debug.clear('userIdForUsername');
    userIdForUsername.clear();
    _resetEpochs();
  } else {
    delete _caches[namespace];
  }
  loadConfiguration(); // reload configuration
  debug.clear(namespace);
}
// Every in-flight fill captured an epoch below the new floor, so none of them
// can insert after this (the counters are monotonic, never reset).
function _resetEpochs () {
  accessLogicEpochByUserId.clear();
  accessLogicEpochFloor = ++accessLogicEpochCounter;
  streamsEpochByKey.clear();
  streamsEpochFloor = ++streamsEpochCounter;
  userNamesEpoch++;
}
/**
 * The cache follows `userId` (listener registered and confirmed by the broker).
 * Always true when there is no cross-process synchro to wait for.
 */
function _isFollowed (userId: string): boolean {
  return !isSynchroActive || synchro!.isFollowing(userId);
}
/**
 * Broker connection lost: stop serving and filling until it is back.
 */
function setUntrusted () {
  if (isTrusted) { logger.warn('pub/sub connection lost: caching suspended'); }
  isTrusted = false;
}
/**
 * Broker connection restored: drop everything cached before or during the gap
 * (invalidations sent then were lost), fence the fills in flight, resume.
 */
function flushAfterReconnect () {
  for (const ns of Object.keys(_caches)) { _caches[ns].clear(); }
  userIdForUsername.clear();
  _resetEpochs();
  isTrusted = true;
  logger.info('pub/sub connection restored: caches flushed');
}
function getMaxAgeMs (): number {
  return maxAgeMs;
}
// --------------- Users ---------------//
// Name-map "unset epoch": the set-after-unset fence of the accesses and streams
// caches, for name -> userId. Any name bust (rename, alias removal, deletion,
// here or in another process) moves it, so a lookup whose storage read straddles
// one does not re-cache the old mapping. One counter for the whole map: name
// busts are rare, an extra miss after one is cheap.
let userNamesEpoch = 0;
/** Called before the storage read whose result goes to setUserId. */
function getUserIdEpoch (): number {
  if (isSynchroActive && !synchro!.isFollowingNames()) return NOT_FOLLOWED;
  return userNamesEpoch;
}
function getUserId (username: string) {
  if (!isActive || !isTrusted) { return; }
  debug.get('user-id', username);
  return (userIdForUsername.get(username) as UserNameEntry | undefined)?.id;
}
/**
 * @param primary - `username` is the account's canonical username (not an
 *   alias): lets {@link isCanonicalUsername} answer without a storage read.
 * @param expectedEpoch - from {@link getUserIdEpoch}, captured before the read.
 */
function setUserId (username: string, userId: string, primary = false, expectedEpoch?: number) {
  if (!isActive || !isTrusted) { return; }
  if (expectedEpoch != null && expectedEpoch !== userNamesEpoch) { return; }
  debug.set('user-id', username, userId);
  userIdForUsername.set(username, { id: userId, primary });
}
/** True when `username` is cached as the canonical username of its account. */
function isCanonicalUsername (username: string): boolean {
  if (!isActive || !isTrusted) { return false; }
  return (userIdForUsername.get(username) as UserNameEntry | undefined)?.primary === true;
}
/**
 * Busts a name (username or alias). When notifying, the message is sent even
 * when this process does not know the name, with the userId when it does, so
 * processes holding only the other half of the mapping still clear it.
 */
function unsetUser (username: string, notifyOtherProcesses = true) {
  if (!isActive) { return; }
  userNamesEpoch++;
  debug.unset('user-id', username);
  const userId = (userIdForUsername.peek(username, { allowStale: true }) as UserNameEntry | undefined)?.id;
  if (notifyOtherProcesses && isSynchroActive) { synchro!.unsetUser(username, userId); }
  userIdForUsername.delete(username);
  if (userId != null) { _unsetUserLocal(userId); }
}
/**
 * Busts everything held for a userId (data and every name pointing to it), in
 * every process. Used on account deletion, where names may be unknown here.
 */
function unsetUserById (userId: string, notifyOtherProcesses = true) {
  if (!isActive) { return; }
  userNamesEpoch++;
  debug.unset('user-id', userId);
  if (notifyOtherProcesses && isSynchroActive) { synchro!.unsetUser(null, userId); }
  _unsetUserLocal(userId);
}
function _unsetUserLocal (userId: string) {
  const names = [];
  for (const [name, entry] of userIdForUsername.entries() as Iterable<[string, UserNameEntry]>) {
    if (entry.id === userId) { names.push(name); }
  }
  for (const name of names) { userIdForUsername.delete(name); }
  unsetUserData(userId, false);
}
function unsetUserData (userId: string, notifyOtherProcesses = true) {
  if (!isActive) { return; }
  // The listener is kept: this user is still followed, so a bust sent before
  // the next fill is not missed.
  // notify user data delete
  if (notifyOtherProcesses && isSynchroActive) {
    synchro!.unsetUserData(userId);
  }
  _unsetStreams(userId, 'local'); // for now we hardcode local streams
  _clearAccessLogics(userId);
  unset(NS.ACCOUNT_SUSPENSION, userId);
}
/** The user's listener is gone: drop its data here (other processes keep theirs). */
function dropUserLocal (userId: string) {
  unsetUserData(userId, false);
}
// --------------- Streams ---------------//
// Per-(user, store) "streams unset epoch": the same set-after-unset fence as the
// access-logic epoch below, for the streams cache. A producer captures the epoch
// on a cache miss before its storage read and passes it back to setStreams, which
// skips re-inserting a now-stale stream tree if an invalidation (local unset or a
// cross-process synchro bust) moved it meanwhile. Monotonic counter, same ABA-safe
// reasoning as the access epoch.
let streamsEpochCounter = 0;
let streamsEpochFloor = 0;
const streamsEpochByKey = new Map<string, number>();
function _streamsEpochKey (userId: string, storeId: string): string {
  return storeId + ' ' + userId;
}
/**
 * Called before a storage read whose result goes to setStreams. Also starts
 * following the user, so an invalidation sent during the read is received.
 */
function getStreamsEpoch (userId: string, storeId = 'local'): number {
  _followUser(userId);
  if (!_isFollowed(userId)) return NOT_FOLLOWED;
  return streamsEpochByKey.get(_streamsEpochKey(userId, storeId)) ?? streamsEpochFloor;
}
function _peekStreamsEpoch (userId: string, storeId: string): number {
  return streamsEpochByKey.get(_streamsEpochKey(userId, storeId)) ?? streamsEpochFloor;
}
function _followUser (userId: string) {
  if (isActive && isSynchroActive) { synchro!.registerListenerForUserId(userId); }
}
function _bumpStreamsEpoch (userId: string, storeId: string): void {
  streamsEpochByKey.set(_streamsEpochKey(userId, storeId), ++streamsEpochCounter);
}
// Streams writes in progress in this process, per user. A write commits in the
// database before its invalidation runs here: in between, a read that started
// before the commit could put its older tree over the one of a read that
// started after it, and hide the new stream from a caller that has already seen
// it. No fill is kept while a write is in progress (writes of another process
// are only covered by their invalidation message). For the same reason no tree
// is served meanwhile: the one cached before the write is still there until its
// invalidation, while a storage read already returns the new stream, so a
// caller that saw the stream through such a read was then answered without it.
const streamsWritesByUserId = new Map<string, number>();
/**
 * To call before a write of the user's streams; answers the function to call
 * once the write is over, after its invalidation (more than one call is harmless).
 */
function streamsWriteStarted (userId: string): () => void {
  streamsWritesByUserId.set(userId, (streamsWritesByUserId.get(userId) ?? 0) + 1);
  let over = false;
  return () => {
    if (over) return;
    over = true;
    const left = streamsWritesByUserId.get(userId)! - 1;
    if (left > 0) streamsWritesByUserId.set(userId, left); else streamsWritesByUserId.delete(userId);
  };
}
function getStreams (userId: string, storeId = 'local') {
  if (streamsWritesByUserId.has(userId)) return null;
  const streams = get(NS.STREAMS_FOR_USERID + storeId, userId);
  if (streams != null && isSynchroActive) synchro!.touchListener(userId);
  return streams;
}
function setStreams (userId: string, storeId = 'local', streams?: unknown, expectedEpoch?: number) {
  if (!isActive) { return; }
  // set-after-unset fence: skip the insert if an invalidation bumped the epoch
  // since the caller captured it (a stale read must not re-poison the cache).
  if (expectedEpoch != null && expectedEpoch !== _peekStreamsEpoch(userId, storeId)) { return; }
  if (expectedEpoch != null && streamsWritesByUserId.has(userId)) { return; }
  _followUser(userId);
  set(NS.STREAMS_FOR_USERID + storeId, userId, streams);
}
function _unsetStreams (userId: string, storeId = 'local') {
  _bumpStreamsEpoch(userId, storeId);
  unset(NS.STREAMS_FOR_USERID + storeId, userId);
}
function unsetStreams (userId: string, _storeId = 'local') {
  unsetUserData(userId);
}
// --------------- Access Logic -----------//
// Per-user "access-logic unset epoch": a fence against a set-after-unset race.
// A caller that reads an access from storage and then calls setAccessLogic can
// have a concurrent invalidation (a local unset, or a cross-process synchro
// bust) land during its await, so its continuation would re-insert a stale
// AccessLogic. Callers capture the epoch BEFORE the read and pass it back to
// setAccessLogic, which skips the insert when the epoch moved. The counter is
// globally monotonic (never reset), so an epoch captured before a clear()/LRU
// eviction can never match a later read, making both safe by construction. The
// map holds one small entry per user ever invalidated (or whose listener was
// evicted) since boot: unbounded but tiny, no eviction needed.
let accessLogicEpochCounter = 0;
let accessLogicEpochFloor = 0;
const accessLogicEpochByUserId = new Map<string, number>();
/**
 * Called before a storage read whose result goes to setAccessLogic. Also
 * starts following the user, so an invalidation sent during the read is
 * received (and moves the epoch) instead of being missed.
 */
function getAccessLogicEpoch (userId: string): number {
  _followUser(userId);
  if (!_isFollowed(userId)) return NOT_FOLLOWED;
  return _peekAccessLogicEpoch(userId);
}
function _peekAccessLogicEpoch (userId: string): number {
  return accessLogicEpochByUserId.get(userId) ?? accessLogicEpochFloor;
}
function _bumpAccessLogicEpoch (userId: string): void {
  accessLogicEpochByUserId.set(userId, ++accessLogicEpochCounter);
}
// A user's cached accesses, by token and by id. Both keys come from requests
// (Authorization header, read tokens), so they are Map keys: a plain object
// would answer `constructor` / `__proto__` with its prototype's members, and
// would turn an insert under `__proto__` into a prototype swap that `delete`
// never undoes.
type CachedAccessLogic = { id: string; token: string };
type AccessLogicsOfUser = { tokens: Map<string, CachedAccessLogic>; ids: Map<string, CachedAccessLogic> };
function getAccessLogicsOfUser (userId: string): AccessLogicsOfUser | null {
  return (get(NS.ACCESS_LOGICS_FOR_USERID, userId) as AccessLogicsOfUser | undefined) ?? null;
}
function _getAccessLogicsOnHit (userId: string): AccessLogicsOfUser | null {
  const accessLogics = getAccessLogicsOfUser(userId);
  if (accessLogics != null && isSynchroActive) synchro!.touchListener(userId);
  return accessLogics;
}
function getAccessLogicForToken (userId: string, token: string) {
  if (!isActive) { return null; }
  const accessLogics = _getAccessLogicsOnHit(userId);
  if (accessLogics == null) { return null; }
  return accessLogics.tokens.get(token) ?? null;
}
function getAccessLogicForId (userId: string, accessId: string) {
  if (!isActive) { return null; }
  const accessLogics = _getAccessLogicsOnHit(userId);
  if (accessLogics == null) { return null; }
  return accessLogics.ids.get(accessId) ?? null;
}
/** `token` is optional: the invalidation message between processes carries the
 *  access id only, the token is found in this process's own map. */
function unsetAccessLogic (userId: string, accessLogic: { id: string; token?: string | null }, notifyOtherProcesses = true) {
  if (!isActive) { return; }
  // Bump BEFORE the `accessLogics == null` early return: the invalidation is
  // semantic and must fence an in-flight read even when nothing is cached here
  // (entry evicted, or never cached in this worker).
  _bumpAccessLogicEpoch(userId);
  // notify others to unset
  if (notifyOtherProcesses && isSynchroActive) { synchro!.unsetAccessLogic(userId, accessLogic); }
  // perform unset
  const accessLogics = getAccessLogicsOfUser(userId);
  if (accessLogics == null) { return; }
  const cachedToken = accessLogics.ids.get(accessLogic.id)?.token;
  if (cachedToken != null) accessLogics.tokens.delete(cachedToken);
  if (accessLogic.token != null) accessLogics.tokens.delete(accessLogic.token);
  accessLogics.ids.delete(accessLogic.id);
}
function _clearAccessLogics (userId: string) {
  _bumpAccessLogicEpoch(userId);
  unset(NS.ACCESS_LOGICS_FOR_USERID, userId);
}
function setAccessLogic (userId: string, accessLogic: { id: string; token: string }, expectedEpoch?: number) {
  if (!isActive) { return; }
  // set-after-unset fence: skip the insert if an invalidation bumped the epoch
  // since the caller captured it (a stale read must not re-poison the cache).
  if (expectedEpoch != null && expectedEpoch !== _peekAccessLogicEpoch(userId)) { return; }
  if (!isTrusted) { return; }
  _followUser(userId);
  let accessLogics = getAccessLogicsOfUser(userId);
  if (accessLogics == null) {
    accessLogics = {
      tokens: new Map(),
      ids: new Map()
    };
    set(NS.ACCESS_LOGICS_FOR_USERID, userId, accessLogics);
  }
  // The same access under a new token: its previous token no longer resolves.
  const previousToken = accessLogics.ids.get(accessLogic.id)?.token;
  if (previousToken != null && previousToken !== accessLogic.token && accessLogics.tokens.get(previousToken)?.id === accessLogic.id) {
    accessLogics.tokens.delete(previousToken);
  }
  accessLogics.tokens.set(accessLogic.token, accessLogic);
  accessLogics.ids.set(accessLogic.id, accessLogic);
}
// --------------- Account suspension -----------//
// Whether the account is suspended before its erasure (auto-deletion), read
// at every access expansion. Busted with the rest of the user's data
// (`unsetUserData`, in every process) and fenced like the access logics: the
// caller captures `getAccessLogicEpoch` before its storage read.
type CachedSuspension = { suspension: unknown };
/** The cached answer (`suspension` null: not suspended), or null when not cached. */
function getAccountSuspension (userId: string): CachedSuspension | null {
  if (!isActive) { return null; }
  const cached = get(NS.ACCOUNT_SUSPENSION, userId) as CachedSuspension | undefined;
  if (cached == null) { return null; }
  if (isSynchroActive) synchro!.touchListener(userId);
  return cached;
}
function setAccountSuspension (userId: string, suspension: unknown, expectedEpoch: number) {
  if (!isActive) { return; }
  if (expectedEpoch !== _peekAccessLogicEpoch(userId)) { return; }
  _followUser(userId);
  set(NS.ACCOUNT_SUSPENSION, userId, { suspension });
}
// ---------------
const NS = {
  USERID_BY_USERNAME: 'USERID_BY_USERNAME',
  STREAMS_FOR_USERID: 'STREAMS',
  ACCESS_LOGICS_FOR_USERID: 'ACCESS_LOGICS_BY_USERID',
  ACCOUNT_SUSPENSION: 'ACCOUNT_SUSPENSION'
};
const cache = {
  clear,
  getUserId,
  getUserIdEpoch,
  setUserId,
  isCanonicalUsername,
  unsetUser,
  unsetUserById,
  unsetUserData,
  dropUserLocal,
  setUntrusted,
  flushAfterReconnect,
  getMaxAgeMs,
  setStreams,
  getStreams,
  getStreamsEpoch,
  streamsWriteStarted,
  unsetStreams,
  getAccessLogicForId,
  getAccessLogicForToken,
  getAccessLogicEpoch,
  unsetAccessLogic,
  setAccessLogic,
  getAccountSuspension,
  setAccountSuspension,
  loadConfiguration,
  /** Whether caching is on, as last read by `loadConfiguration` (false until it ran). */
  get isActive (): boolean { return isActive; },
  NS
};
/**
 * Awaits boiler's full config then activates the cache + wires the
 * cluster-wide synchro. Runs as a fire-and-forget at module-bottom so
 * every consumer of `require('cache')` sees the same eventually-active
 * instance, and sees the SAME view across the api-server forked-child and
 * mocha-parent processes (they both await the full config before flipping
 * `isActive`, instead of capturing a partial snapshot at module load).
 *
 * Cache ops short-circuit on `!isActive`, so the brief async window
 * between module load and `loadConfiguration` resolving is safe: they
 * just no-op.
 *
 * `cache.clear()` (used by test helpers after mutating config) also reloads
 * asynchronously but does not return the promise: a test that needs the
 * post-reload state awaits `cache.loadConfiguration()` itself.
 */
async function loadConfiguration () {
  const config = await getConfig();
  // could be true/false or 1/0 if launched from command line
  isActive = !!config.get('caching:isActive');
  const maxAgeSeconds = Number(config.get('caching:accessMaxAgeSeconds') ?? DEFAULT_MAX_AGE_SECONDS);
  if (Number.isFinite(maxAgeSeconds) && maxAgeSeconds > 0) {
    // At most 300 s: a worker that missed an invalidation serves a revoked
    // access for up to this long (the boot check warns above it).
    maxAgeMs = Math.max(1, Math.round(Math.min(maxAgeSeconds, MAX_MAX_AGE_SECONDS) * 1000));
  } else {
    // 0 would mean "no expiry" to the LRU: never accept it silently
    logger.warn('caching:accessMaxAgeSeconds must be a positive number, using ' + DEFAULT_MAX_AGE_SECONDS);
    maxAgeMs = DEFAULT_MAX_AGE_SECONDS * 1000;
  }
  if (userIdForUsername.ttl !== maxAgeMs) {
    // max age changed: entries built with the previous one are dropped
    userIdForUsername = newUsernameMap();
    for (const ns of Object.keys(_caches)) { delete _caches[ns]; }
  }
  // Synchro (cross-process cache invalidation) is deliberately ALWAYS ON: with
  // forked API workers, a cache bust in one process MUST propagate to the
  // others, so there is no safe "off" state and no config gate.
  isSynchroActive = true;
  synchro = require('./synchro.ts');
  synchro!.setCache(cache);
}
loadConfiguration().catch((err) => {
  // observability shim already swallows boot failures with a stderr
  // message; do the same here so a config-misconfig doesn't kill the
  // master process. Cache stays inactive, ops no-op.
  process.stderr.write('[cache] loadConfiguration at boot failed: ' + (err.message || err) + '\n');
});

export default cache;
export { cache };
