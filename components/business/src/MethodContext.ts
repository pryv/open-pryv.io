/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
import type { HttpHeaders } from './types/public.ts';
import type { Mall } from 'mall/src/types.ts';
import type { AddressedName } from './accesses/aliasAddressing.ts';
import { accessMayBeAddressedAs } from './accesses/aliasAddressing.ts';
const require = createRequire(import.meta.url);
const { fromCallback } = require('utils');
const timestamp = require('unix-timestamp');
const AccessLogic = require('./accesses/AccessLogic.ts').default;
const { managingAccessBase } = require('./accesses/refs.ts');
const { resolveManagingAccess, childClipOn } = require('./accesses/managingAccess.ts') as typeof import('./accesses/managingAccess.ts');
const APIError = require('errors').APIError;
const errors = require('errors').factory;
const { getUsersRepository } = require('business/src/users/index.ts');
const { getMall } = require('mall');
const cache = require('cache').default;
const { DummyTracing } = require('tracing');
const AUTH_SEPARATOR = ' ';
const ACCESS_TYPE_PERSONAL = 'personal';
/** Longest revocation lag a setting may introduce (`oauth.clientRevokeCheckSeconds`). */
const REVOCATION_LAG_MAX_SECONDS = 300;

class MethodContext {
  source: ContextSource;
  user: UserDef;
  // Populated lazily by retrieveAccess*; consumers must guard against null.
  access: InstanceType<typeof AccessLogic> | null;
  /**
   * Id of the access that was loaded but refused by a later check (expired
   * session, DPoP, revoked client, custom auth step). `access` is cleared on
   * that failure; the audit trail and the `Pryv-Access-Id` header still name it.
   */
  failedAccessId: string | null;
  accessToken: string | null;
  callerId: string | null;
  /**
   * Request headers, read by the custom auth function and by the DPoP proof
   * check (`dpop` header).
   */
  headers: HttpHeaders;
  /**
   * API method id, e.g. "events.get"
   */
  methodId: string | null;
  originalQuery: Record<string, unknown> | undefined;
  /**
   * Custom auth function, if one was configured.
   */
  customAuthStepFn: CustomAuthFunction | null;
  mall: Mall | null;
  /** Audit payload landed by api-server steps (events and accesses created,
   *  accesses updated or deleted; the system admin methods put their admin
   *  attribution here too, through their own context type) and recorded by
   *  the audit component as `content.record`. `accessId` / `related`: the
   *  access an update or a deletion was about, and what was deleted with it. */
  auditIntegrityPayload?: { key?: string; integrity?: string; accessId?: string; related?: string[] };
  /** Breach-scope audit enrichment (read methods): count of records returned,
   *  a flag when the streamed drain aborted mid-count, and the streams the read
   *  was SCOPED to (post-expansion resolved set). Landed by events.get (and
   *  events.getOne) and consumed by the audit component (content.recordCount /
   *  scopedStreamIds); reset before each call of a reused context (batch,
   *  socket.io). events.get sets `recordCount` to 0 when its read starts, so
   *  its absence means "not a read", not "read that returned nothing". */
  auditRecordCount?: number;
  auditRecordCountIncomplete?: boolean;
  auditScopedStreamIds?: string[];
  /** Total resolved scope size, always present when scopedStreamIds is set:
   *  survives id-list capping and the `['*']` all-streams sentinel. */
  auditScopedStreamCount?: number;
  /** Raw Authorization header value, landed by the auth.delete route and
   *  checked against auth.adminAccessKey by the deletion chain. */
  authorizationHeader?: string;
  /** Files of a multipart upload, as written by the upload parser. Landed only
   *  by the REST events.create / events.update routes and consumed (then
   *  cleared) by those methods. Method params never carry upload descriptors. */
  uploadedFiles?: UploadedFile[];
  _tracing: unknown;
  /**
   * When true, events.get takes its `streams` parameter as an array or object,
   * not only as a JSON string. Set by callBatch, socket.io and the stream
   * query helpers that call events.get internally.
   */
  acceptStreamsQueryNonStringified: boolean | undefined;

  /**
   * Authorization scheme the caller used, when one was recognized.
   * 'dpop' ⇒ the token came as `Authorization: DPoP <token>`; null for
   * Bearer/bare/query auth (getAuth strips Bearer upstream on the http
   * path). Drives the sender-constrained-token checks.
   */
  authScheme: 'dpop' | null;
  /**
   * The client-facing request line a DPoP proof must cover, set by the
   * http transports (initContext). Transports that cannot carry a
   * per-request proof (socket.io, hfs) leave it null, so a DPoP-bound
   * access FAILS CLOSED there by construction.
   */
  requestSignatureTarget: { htm: string; htu: string } | null;
  /**
   * Set true once the request authenticated via a valid file
   * `readToken` (HMAC over fileId + access.token). That HMAC is itself a
   * server-issued possession proof for a single-file attachment read, so
   * it substitutes for a DPoP proof on the attachment-download path:
   * a `<img src>` / drag-drop / download GET cannot carry a DPoP header.
   * Scoped to that capability only; never set for a general API call.
   */
  readTokenAuthenticated: boolean;

  /**
   * Set on a revalidation copy, and by the server-side loaders that need the
   * stored row (a webhook's access, the OAuth 2 and `/reg` access loaders):
   * the access (and its managing access) is read from storage, never from
   * the access cache, which this worker may hold stale after a missed
   * invalidation.
   */
  bypassAccessCache?: boolean;

  /**
   * The name the request addressed the account by, set by `init`; the
   * access loaded from the request's credential must be usable at it (see
   * `accesses/aliasAddressing.ts`). Null before `init`.
   */
  addressedName: AddressedName | null;

  /**
   * Set by a server-side caller that loads an access by its token on behalf
   * of no request (a webhook's own access): no name was addressed, so the
   * alias-bound addressing rule does not apply.
   */
  skipAddressBinding?: boolean;

  /**
   * Set by the generic dispatchers while they run a call whose method id came
   * from the client: 'batch' for an inner call of callBatch, 'socket.io' for a
   * socket message. Absent on a call reached through its own HTTP route.
   * Methods that take credentials instead of a token refuse to run when set.
   */
  genericDispatch?: 'batch' | 'socket.io';

  /**
   * Set when the account is suspended before its erasure and this call is one
   * it still answers (`autoDeletion/suspensionGate.ts`): `holder`, `sign-in`
   * or `peer-write`. Such a call is not use of the account (no `lastUsed`),
   * and a peer write is held to its notices. Null otherwise.
   */
  allowedWhileSuspended?: 'holder' | 'sign-in' | 'peer-write' | null;

  /**
   * Most items one result stream may drain into memory for this call, below
   * the API-wide ceiling. Set by callBatch to what remains of its total budget.
   */
  resultArrayLimit?: number;

  constructor (source: ContextSource, username: string, auth: string | null, customAuthStepFn: CustomAuthFunction | null, headers: HttpHeaders, query: Record<string, unknown>, tracing: unknown) {
    this.source = source;
    this.user = { id: null, username };
    this.mall = null;
    this.access = null;
    this.failedAccessId = null;
    this.customAuthStepFn = customAuthStepFn;
    this.accessToken = null;
    this.callerId = null;
    this.headers = headers;
    this.methodId = null;
    this.authScheme = null;
    this.requestSignatureTarget = null;
    this.readTokenAuthenticated = false;
    this.addressedName = null;
    // Only a string is a credential, whatever the transport handed over (an
    // array from a repeated form field, an object from a bracketed query key):
    // anything else leaves the call without a token.
    if (typeof auth === 'string') { this.parseAuth(auth); }
    this.originalQuery = structuredClone(query);
    // No credential in what the audit trail records (`content.query`, see
    // audit/src/Audit.ts). `auth` is this call's own token. `token` is the one
    // an app asks an access to carry (auth request, accesses.create,
    // accesses.checkApp): those callers send it in the body, which is not
    // recorded, so this is a guard for a caller that puts it in the query
    // string rather than a fix for an observed leak. `readToken` is the
    // attachment link credential: an attachment read refused or failed before
    // the route replaces the query is audited with it otherwise. `blindedValue`
    // is an external id's claim credential: no route takes it in a query, so
    // this is a guard for a client that puts it there. `code` (an email
    // verification code, taken in the body) likewise.
    if (this.originalQuery?.auth) { delete this.originalQuery.auth; }
    if (this.originalQuery?.code) { delete this.originalQuery.code; }
    if (this.originalQuery?.token) { delete this.originalQuery.token; }
    if (this.originalQuery?.readToken) { delete this.originalQuery.readToken; }
    if (this.originalQuery?.blindedValue) { delete this.originalQuery.blindedValue; }
    this._tracing = tracing;
  }

  get tracing () {
    if (this._tracing == null) {
      this._tracing = new DummyTracing();
    }
    return this._tracing;
  }

  set tracing (tracing) {
    this._tracing = tracing;
  }

  /**
   * Extracts access token and optional caller id from the given auth string,
   * assigning to `this.accessToken` and `this.callerId`.
   */
  parseAuth (auth: string) {
    // RFC 9449 scheme: `DPoP <token>`. Recognized here (not in getAuth)
    // so every transport that hands a header getAuth left as is (it strips
    // Bearer and decodes Basic only) to a MethodContext sees the scheme.
    // Auth-scheme names compare case-insensitively (RFC 9110 §11.1).
    if (/^dpop /i.test(auth)) {
      this.authScheme = 'dpop';
      auth = auth.substring(5).trim();
    }
    this.accessToken = auth;
    // Sometimes, the auth string will look like this:
    //    'TOKEN CALLERID'
    // (where the ' ' in the middle is AUTH_SEPARATOR)
    const sepIndex = auth.indexOf(AUTH_SEPARATOR);
    if (sepIndex > 0) {
      // found, not at the start
      this.accessToken = auth.substring(0, sepIndex);
      this.callerId = auth.substring(sepIndex + 1);
    }
  }

  /**
   * Loads the mall, resolves the addressed name to the account (user id and
   * canonical username) and records it in `addressedName`. Throws
   * unknownResource when no account has that name.
   */
  async init () {
    this.mall = await getMall();
    const usersRepository = await getUsersRepository();
    // Resolve the addressed name (primary username OR a routable alias) to the
    // userId, then pin `username` to the CANONICAL primary username, never the
    // alias. Keeps username-keyed concerns (pubsub, cache, apiEndpoint for
    // non-aliased accesses) correct when a request is addressed by alias.
    // The canonical name is read from storage only for a name that is not it
    // (an alias): the common path stays one cache hit.
    const addressedName = this.user.username;
    const resolved = await usersRepository.resolveUsername(addressedName);
    if (resolved == null) { throw errors.unknownResource('user', addressedName); }
    this.addressedName = { name: addressedName, isCanonical: resolved.isCanonical };
    this.user = {
      id: resolved.userId,
      username: resolved.username
    };
  }

  /**
   * Retrieves the context's access from its token (auth in constructor)
   *
   * If the context's access is already set, the initial step is skipped. This
   * allows callers to implement custom retrieval logic if needed (e.g. using a
   * read token for attached files).
   *
   * This function throws/rejects for various reasons; but it will always throw
   * a subclass of APIError.
   *
   */
  async retrieveExpandedAccess (storage: StorageLike, { touchSession = true }: { touchSession?: boolean } = {}) { // storage layer; not modelled
    try {
      if (this.access == null) { await this.retrieveAccessFromToken(storage); }
      const access = this.access;
      if (access == null) { throw new Error('AF: this.access != null'); }
      // Operator-revoked DPoP keys: reject any access bound to a revoked key
      // thumbprint (jkt), cluster-wide within the cache TTL. Runs BEFORE the
      // proof check so a revoked key pays no ES256 verify and writes no jti
      // replay rows. Same shared choke point as the binding check, so it
      // covers every transport.
      await this.checkDpopKeyNotRevoked();
      // Sender-constrained (DPoP) accesses: enforce proof-of-possession
      // for EVERY expansion, whatever the transport. Must run at this
      // shared choke point: moving it to an http-only path would let a
      // bound token be replayed over socket.io/hfs.
      await this.checkDpopBinding();
      // Operator-revoked OAuth clients: reject a live oauth-session access
      // whose client was revoked, even before the token expires. Same choke
      // point as DPoP so it covers every transport.
      await this.checkClientNotRevoked();
      // A session minted for a resource server is that resource server's to
      // exchange, not a credential for this API (when the core says so).
      this.checkAudienceBinding();
      // Check if the session is valid.
      await this.checkSessionValid(storage);
      // An account suspended before its erasure: locked for every access,
      // on every transport. Once the credential is known valid (an unknown
      // or expired token keeps its own answer), before the custom step and
      // the session touch (a refused call neither runs nor extends them).
      await this.checkAccountNotSuspended();
      // Perform the custom auth step.
      const customAuthStep = this.customAuthStepFn;
      if (customAuthStep != null) { await this.performCustomAuthStep(customAuthStep); }
      // Keep the session alive only once every check passed: a call the
      // custom auth step refuses does not extend it. A re-validation is not
      // activity and passes `touchSession: false`.
      if (touchSession) this.touchSession(storage);
      // Load the streams we can access (once per access object: a cached
      // access shares its first load with every later request).
      if (!access.isPersonal()) { await access.loadPermissions(); }
      this.failedAccessId = null;
    } catch (err) {
      // An access that failed any check above is not usable by a later step
      // that ignores this error (e.g. the account deletion route). Its id is
      // kept for the audit trail and the response header.
      this.failedAccessId = this.access?.id ?? null;
      this.access = null;
      if (err != null && !(err instanceof APIError)) {
        throw errors.unexpectedError(err);
      }
      // assert: err instanceof APIError
      throw err;
    }
  }

  /**
   * Re-reads the access from storage (never from the access cache) and runs
   * every expansion check on a copy of this context. `this.access` is replaced
   * only once the fresh access passed them all, so calls sharing this context
   * never see it unset. Throws like retrieveExpandedAccess. Does not keep the
   * session alive: a periodic re-validation is not activity, so an idle open
   * socket lets its personal session expire.
   */
  async refreshExpandedAccessFromStorage (storage: StorageLike) {
    const fresh: MethodContext = Object.assign(Object.create(Object.getPrototypeOf(this)), this, {
      access: null,
      bypassAccessCache: true
    });
    await fresh.retrieveExpandedAccess(storage, { touchSession: false });
    this.access = fresh.access;
  }

  /**
   * Reads the access matching `query` from storage into `this.access` and
   * the access cache. Throws invalidAccessToken (403) when there is none.
   */
  async _retrieveAccess (storage: StorageLike, query: Record<string, unknown>) {
    // Capture the cache-invalidation epoch BEFORE the storage read (this also
    // starts following the user's invalidations): if a concurrent unset (local
    // or cross-process synchro) lands during the await, setAccessLogic will skip
    // re-inserting this now-stale AccessLogic. `this.access`
    // stays the request's own fresh read (authoritative for this request).
    const cacheEpoch = cache.getAccessLogicEpoch(this.user.id);
    const access = await fromCallback((cb: NodeCallback) => storage.accesses.findOne(this.user, query, null, cb));
    if (access == null) { throw errors.invalidAccessToken('Cannot find access from token.', 403); }
    this.access = new AccessLogic(this.user.id, access);
    cache.setAccessLogic(this.user.id, this.access, cacheEpoch);
  }

  /**
   * Loads `this.access` from `this.accessToken` (access cache first, unless
   * `bypassAccessCache`), then checks the addressed name and the expiry, and
   * applies the managing access (`attachManagingAccess`).
   */
  async retrieveAccessFromToken (storage: StorageLike) { // storage layer
    const token = this.accessToken;
    if (token == null) {
      throw errors.invalidAccessToken('The access token is missing: expected an ' +
                '"Authorization" header or an "auth" query string parameter.');
    }
    this.access = this.bypassAccessCache ? null : cache.getAccessLogicForToken(this.user.id, token);
    if (this.access == null) {
      // not cached: read from storage
      await this._retrieveAccess(storage, { token });
    }
    // Before any other check: a token presented at a name it may not be used
    // at must answer like an unknown token, not like an expired one.
    this.checkAddressedName();
    this.checkAccessValid(this.access);
    await this.attachManagingAccess(storage);
  }

  /**
   * Throws forbidden when the given access has expired. Called by
   * `retrieveAccessFromToken` and `retrieveAccessFromId` after every load.
   */
  checkAccessValid (access: { type?: string; expires?: number | null; deleted?: unknown } | null) {
    if (access == null) return;
    const now = timestamp.now();
    if (access.expires != null && now > access.expires) { throw errors.forbidden('Access has expired.'); }
  }

  /**
   * Alias-bound addressing (`accesses/aliasAddressing.ts`): refuses the
   * loaded access when the request addressed the account by a name this
   * access may not be used at. The refusal is the unknown-token answer, and
   * the access is dropped from the context first, so neither the body nor
   * the `Pryv-Access-Id` header tells it apart from a token of another
   * account. No-op for a server-side load (`skipAddressBinding`). Without a
   * recorded name (a context whose `init` did not run) it fails closed for an
   * aliased access, which may be used at its alias only.
   */
  checkAddressedName () {
    const access = this.access;
    if (access == null || this.skipAddressBinding === true) return;
    const addressed = this.addressedName;
    if (addressed == null) {
      const alias = (access as { alias?: unknown }).alias;
      if (access.type === 'personal' || typeof alias !== 'string' || alias.length === 0) return;
    } else if (accessMayBeAddressedAs(access, addressed)) {
      return;
    }
    this.access = null;
    throw errors.invalidAccessToken('Cannot find access from token.', 403);
  }

  /**
   * The managing access of the loaded access, at use time. With
   * `accesses.childClip: off` (the default) only the expiry rule of
   * `checkManagingAccessExpiry`. With `enforce`, a shared access is limited
   * to what its managing access holds now (`accesses/managingAccess.ts`,
   * `AccessLogic.attachManagingAccess`), and refused once that access has
   * expired or was deleted (it was no personal access), whatever its own
   * expiry: the same answer as an expired access, whichever the reason, so
   * the answer tells nothing of the managing access's state. Called by
   * `retrieveAccessFromToken` and `retrieveAccessFromId` after every load.
   */
  async attachManagingAccess (storage: StorageLike) {
    const access = this.access;
    if (access == null) return;
    if (!childClipOn()) {
      // Switched off while this (cached) access was limited: unlimited again.
      if (access.isClipped()) access.attachManagingAccess(null);
      return await this.checkManagingAccessExpiry(storage);
    }
    const resolution = await resolveManagingAccess(this.user, access, { storage, useCache: this.bypassAccessCache !== true });
    if (resolution.kind === 'expired' || resolution.kind === 'orphan') {
      throw errors.forbidden('Access has expired.');
    }
    access.attachManagingAccess(resolution.kind === 'managed' ? resolution.manager : null);
  }

  /**
   * A shared access without expiry stops working with its managing app
   * access: once that app access has expired, so has this one. Covers
   * accesses created before the expiry chain treated "no expiry" as outliving
   * the managing access (the write rules now keep new ones within it).
   */
  async checkManagingAccessExpiry (storage: StorageLike) {
    const access = this.access as { type?: string; expires?: number | null; createdBy?: unknown; _noManagingAccess?: boolean } | null;
    if (access == null || access.type !== 'shared' || access.expires != null || typeof access.createdBy !== 'string') return;
    // minted by the platform, or already found to have no managing access row
    if (access.createdBy === 'system' || access._noManagingAccess === true) return;
    let base: string;
    try {
      base = managingAccessBase(access.createdBy);
    } catch {
      return;
    }
    let managing = this.bypassAccessCache ? null : cache.getAccessLogicForId(this.user.id, base);
    if (managing == null) {
      const cacheEpoch = cache.getAccessLogicEpoch(this.user.id);
      const row = await fromCallback((cb: NodeCallback) => storage.accesses.findOne(this.user, { id: base }, null, cb));
      if (row == null) {
        // remembered on the cached access: no lookup on its next requests
        access._noManagingAccess = true;
        return;
      }
      managing = new AccessLogic(this.user.id, row);
      cache.setAccessLogic(this.user.id, managing, cacheEpoch);
    }
    if (managing.expires != null && timestamp.now() > managing.expires) {
      throw errors.forbidden('Access has expired.');
    }
  }

  /**
   * Enforce DPoP (RFC 9449) sender constraint. An access carrying a
   * `clientData.dpop.jkt` binding is only usable with a valid DPoP
   * proof signed by the bound key, covering THIS request (htm/htu) and
   * THIS token (ath), with a single-use jti. An unbound access
   * presented under the `DPoP` scheme is refused too: the token kind
   * is fixed at issuance. Every refusal is the same uniform 403 (no
   * oracle); reasons never leave the server.
   */
  async checkDpopBinding () {
    // A validated file readToken is itself the possession proof for the
    // attachment-download capability (see readTokenAuthenticated): that
    // GET cannot carry a DPoP header, so the HMAC substitutes.
    if (this.readTokenAuthenticated) return;
    const boundJkt = (this.access as { clientData?: { dpop?: { jkt?: unknown } } } | null)?.clientData?.dpop?.jkt;
    const refused = () => {
      const err = errors.invalidAccessToken('DPoP proof verification failed.', 403);
      // Emitted as a WWW-Authenticate challenge by the http error layer.
      err.httpHeaders = { 'WWW-Authenticate': 'DPoP algs="ES256", error="invalid_token"' };
      return err;
    };
    if (typeof boundJkt !== 'string') {
      if (this.authScheme === 'dpop') throw refused();
      return;
    }
    const proofHeader = (this.headers as Record<string, unknown> | null)?.dpop;
    const target = this.requestSignatureTarget;
    if (proofHeader == null || target == null || this.accessToken == null) throw refused();
    // Lazy requires: only sender-constrained requests pay for these, and
    // business stays load-order-independent from the oauth2 component.
    const { verifyDPoPProof, DPoPProofError, dpopJtiBurnUntil } = require('oauth2/src/dpop.ts');
    const { markDPoPJtiUsed } = require('oauth2/src/storage.ts');
    const platform = require('storages').platformDB;
    if (platform == null) throw errors.unexpectedError(new Error('platform storage unavailable for DPoP validation'));
    let clockSkewSeconds = 120;
    try {
      const configured = require('@pryv/boiler').getConfigSync().get('oauth:dpop:clockSkewSeconds');
      if (configured != null) clockSkewSeconds = Number(configured);
    } catch { /* config not booted (unit contexts): keep the default */ }
    let verified;
    try {
      verified = await verifyDPoPProof(Array.isArray(proofHeader) ? null : proofHeader, {
        htm: target.htm,
        htu: target.htu,
        accessToken: this.accessToken,
        clockSkewSeconds,
      });
    } catch (err) {
      if (err instanceof DPoPProofError) throw refused();
      throw err;
    }
    if (verified.jkt !== boundJkt) throw refused();
    const fresh = await markDPoPJtiUsed(platform, verified.jkt, verified.jti, dpopJtiBurnUntil(verified.iat, clockSkewSeconds));
    if (!fresh) throw refused();
  }

  /**
   * Reject an access bound to an operator-revoked DPoP key thumbprint, so a
   * `revoke-key <jkt>` reaches live tokens within the cache TTL, instead of
   * waiting out their ~1 h TTL. Presence (blocklist) semantics: any token bound
   * to a tombstoned jkt is dead regardless of when it was minted (a jkt is the
   * key itself, not a re-assignable name: see oauth2/src/storage.ts
   * revokeDpopKey).
   *
   * Unlike checkDpopBinding, this does NOT skip `readTokenAuthenticated`: the
   * revoke needs no proof, so an attachment-download GET minted under a
   * revoked-key session is refused too (only the key's OWN downloads: a
   * non-revoked key's readToken still short-circuits in checkDpopBinding).
   *
   * Fail-open when the platform store is unavailable (e.g. unit contexts): the
   * revoke is a bounded-SLA control, not an availability gate. A process that
   * never read the revoked keys (started while the store did not answer)
   * refuses instead: it has no last known set to keep.
   */
  async checkDpopKeyNotRevoked () {
    const boundJkt = (this.access as { clientData?: { dpop?: { jkt?: unknown } } } | null)?.clientData?.dpop?.jkt;
    if (typeof boundJkt !== 'string') return;
    const platform = require('storages').platformDB;
    if (platform == null) return;
    // Clamp the configured TTL: a non-numeric value would make the cache's
    // `now - loadedAt > NaN` always false (never refresh → revoke never takes
    // effect); a non-positive value would refresh on every request.
    let ttlSeconds = 30;
    try {
      const configured = Number(require('@pryv/boiler').getConfigSync().get('oauth:dpop:keyRevokeCheckSeconds'));
      if (Number.isFinite(configured) && configured > 0) ttlSeconds = configured;
    } catch { /* config not booted (unit contexts): keep the default */ }
    const { isKeyRevoked } = require('oauth2/src/revokedKeysCache.ts');
    if (await isKeyRevoked(platform, boundJkt, ttlSeconds)) {
      // Uniform 403 IDENTICAL to checkDpopBinding's refusal: a mere token-bearer
      // (no private key) must not be able to distinguish "operator-revoked key"
      // from "bad proof". A distinct message here would leak revoke status and
      // break the DPoP layer's no-oracle posture.
      const err = errors.invalidAccessToken('DPoP proof verification failed.', 403);
      err.httpHeaders = { 'WWW-Authenticate': 'DPoP algs="ES256", error="invalid_token"' };
      throw err;
    }
  }

  /**
   * Reject an OAuth-session access (`name = 'oauth:<clientId>'`) whose client
   * an operator has revoked, so a `revoke` reaches live tokens within the
   * cache TTL, instead of waiting out the ~1 h access-token TTL.
   * Non-oauth accesses and non-revoked clients pass untouched, unless the
   * client is suspended or under review (`checkClientActive`).
   *
   * TRANSPORT COVERAGE: this runs on every REQUEST-authenticated call
   * (HTTP, batch, readToken-attachment). A socket.io connection authenticates
   * once at handshake; the per-worker re-validation sweep (socket-io/index.ts,
   * every `oauth:clientRevokeCheckSeconds`, at most 300 s) re-runs this and
   * disconnects the socket on failure. An HFS series metadata-cache hit skips
   * it; the cache entry lifetime is capped to the same setting.
   *
   * Fail-open when the platform store is unavailable (e.g. unit contexts): the
   * revoke is a bounded-SLA control, not an availability gate. Blocking every
   * oauth session during a platform hiccup would be worse than the ≤TTL window.
   * A process that never read the revoked clients (started while the store
   * did not answer) refuses instead: it has no last known set to keep.
   */
  async checkClientNotRevoked () {
    const access = this.access as { name?: unknown; created?: unknown; clientData?: { oauth?: { exchange?: { subjectClientId?: unknown; subjectCreated?: unknown } } } } | null;
    const name = access?.name;
    if (typeof name !== 'string' || !name.startsWith('oauth:')) return;
    const clientId = name.slice('oauth:'.length);
    if (clientId.length === 0) return;
    const platform = require('storages').platformDB;
    if (platform == null) return;
    await this.checkOAuthClient(platform, clientId, access?.created);
    // A derived session (token exchange) carries the authorization of the
    // client the subject token was issued to: that client must not be
    // revoked, suspended or under review either. Its revoke epoch is compared
    // with the subject session's creation (the authorization the derived
    // session carries), not with the derived session's own.
    const exchange = access?.clientData?.oauth?.exchange;
    const subjectClientId = exchange?.subjectClientId;
    if (typeof subjectClientId === 'string' && subjectClientId.length > 0 && subjectClientId !== clientId) {
      await this.checkOAuthClient(platform, subjectClientId, typeof exchange?.subjectCreated === 'number' ? exchange.subjectCreated : access?.created);
    }
  }

  /** The revoke epoch and status check of `checkClientNotRevoked`, for one client. */
  async checkOAuthClient (platform: unknown, clientId: string, created: unknown) {
    // Clamp the configured TTL: a non-numeric value would make the cache's
    // `now - loadedAt > NaN` always false (never refresh → revoke never takes
    // effect); a non-positive value would refresh on every request.
    // At most REVOCATION_LAG_MAX_SECONDS (the boot check warns above it).
    let ttlSeconds = 30;
    try {
      const configured = Number(require('@pryv/boiler').getConfigSync().get('oauth:clientRevokeCheckSeconds'));
      if (Number.isFinite(configured) && configured > 0) ttlSeconds = Math.min(configured, REVOCATION_LAG_MAX_SECONDS);
    } catch { /* config not booted (unit contexts): keep the default */ }
    const { getRevokedAt } = require('oauth2/src/revokedClientsCache.ts');
    const { issuedBeforeClientRevoke } = require('oauth2/src/storage.ts');
    const revokedAt = await getRevokedAt(platform, clientId, ttlSeconds);
    // Token epoch: a revoke kills tokens minted at or before `revokedAt`
    // plus its clock margin (the one comparison of the grants, the token
    // exchange and introspection); tokens minted after (e.g. after a
    // re-registration) survive. `created` is unix SECONDS; `revokedAt` is ms.
    // When `created` is missing (shouldn't happen for a minted oauth access),
    // fail safe = treat as revoked.
    if (revokedAt != null) {
      const createdMs = typeof created === 'number' ? created * 1000 : 0;
      if (issuedBeforeClientRevoke(createdMs, revokedAt)) {
        throw errors.invalidAccessToken('The application access has been revoked.', 403);
      }
    }
    // Suspended or under review: refused while so, within the same TTL.
    await this.checkClientActive(clientId, ttlSeconds);
  }

  /**
   * Refuse an OAuth session minted for a resource server (its server-owned
   * `clientData.oauth.audience`: the authorization named an `aud` /
   * `resource`) while `oauth:audienceBoundSessions` is true: such a token is
   * meant for that resource server, which exchanges it (token exchange) for
   * a session of its own; presented here by whoever holds it, it is refused
   * like an invalid token, on every transport (shared choke point). On by
   * default; `false` keeps such a token usable. A session without the field
   * (minted before it existed, or for no resource server, or a derived
   * session) is never refused here. The `catch` below only covers unit
   * contexts with no booted configuration, never a running core, which always
   * has the default configuration loaded.
   */
  checkAudienceBinding () {
    const audience = (this.access as { clientData?: { oauth?: { audience?: unknown } } } | null)?.clientData?.oauth?.audience;
    if (typeof audience !== 'string' || audience.length === 0) return;
    let enforced = false;
    try {
      // `true` or the string `true` (an environment variable); the boot refuses any other value.
      const { audienceBoundSessions } = require('oauth2/src/audienceBinding.ts');
      enforced = audienceBoundSessions(require('@pryv/boiler').getConfigSync());
    } catch { /* config not booted (unit contexts): not enforced */ }
    if (!enforced) return;
    const err = errors.invalidAccessToken('The access token is bound to a resource server: that resource server exchanges it for its own token.', 403);
    err.httpHeaders = { 'WWW-Authenticate': 'Bearer error="invalid_token"' };
    throw err;
  }

  /**
   * Reject an OAuth-session access whose client is suspended or under review
   * (`bin/oauth-client.js suspend`, a vetted change not approved): within the
   * same TTL as a revoke (`oauth:clientRevokeCheckSeconds`), one platform
   * read per client and TTL. Both states are reversible: the session is not
   * ended, it works again once the client is active. A client without a row
   * passes here (a revoke is `checkClientNotRevoked`'s). Same transport
   * coverage and fail-open rule as `checkClientNotRevoked`.
   */
  async checkClientActive (clientId: string, ttlSeconds: number) {
    const platform = require('storages').platformDB;
    if (platform == null) return;
    const { getClientStatus } = require('oauth2/src/revokedClientsCache.ts');
    const status = await getClientStatus(platform, clientId, ttlSeconds);
    if (status == null || status === 'active') return;
    throw errors.invalidAccessToken(status === 'suspended'
      ? 'The application access is suspended.'
      : 'The application access is under review.', 403);
  }

  /**
   * Refuse (`account-suspended`, 403) any call of an account suspended before
   * its erasure (`autoDeletion/suspensionGate.ts`), except the few methods its
   * holder needs to reactivate it, on their own HTTP route, and the notices
   * and tear-downs other accounts send it. A call let through is marked
   * (`allowedWhileSuspended`): it is not use of the account. The erasure
   * date is given to the account's personal accesses only. A failed read of
   * the state fails the call.
   */
  async checkAccountNotSuspended () {
    this.allowedWhileSuspended = null;
    const userId = this.user?.id;
    if (userId == null) throw errors.unexpectedError(new Error('access expansion without an account'));
    const { suspensionOf, suspendedCallKind } = require('./autoDeletion/suspensionGate.ts');
    const suspension = await suspensionOf(userId);
    if (suspension == null) return;
    const kind = suspendedCallKind(this);
    if (kind != null) {
      this.allowedWhileSuspended = kind;
      return;
    }
    throw errors.accountSuspended(this.access?.type === ACCESS_TYPE_PERSONAL ? suspension.eraseAt : undefined);
  }

  /**
   * Loads an access by id (access cache first) or throws. On success, assigns
   * `this.access` and `this.accessToken`, after the addressed-name, expiry
   * and managing-access expiry checks.
   */
  async retrieveAccessFromId (storage: StorageLike, accessId: string) {
    this.access = cache.getAccessLogicForId(this.user.id, accessId);
    if (this.access == null) {
      await this._retrieveAccess(storage, { id: accessId });
    }
    this.checkAddressedName();
    this.accessToken = this.access.token;
    this.checkAccessValid(this.access);
    await this.attachManagingAccess(storage);
    return this.access;
  }

  /**
   * Loads the session and checks it belongs to this account (personal
   * sessions only). Does not touch it: see `touchSession`.
   */
  async checkSessionValid (storage: StorageLike) { // storage layer
    const access = this.access;
    if (access == null) { throw new Error('AF: access != null'); }
    // Only 'personal' tokens expire - if it is not personal, abort.
    if (access.type !== ACCESS_TYPE_PERSONAL) { return; }
    // assert: type === 'personal'
    const token = access.token;
    const session = await fromCallback((cb: NodeCallback) => storage.sessions.get(token, cb)) as { username?: unknown; userId?: unknown } | null;
    if (session == null) { throw errors.invalidAccessToken('Access session has expired.', 403); }
    // Sessions opened since user ids are recorded name their account directly.
    if (typeof session.userId === 'string' && session.userId !== this.user?.id) {
      throw errors.invalidAccessToken('Access session does not belong to this account.', 403);
    }
    // A session naming no account at all (neither user id nor username) cannot
    // be bound to this one.
    if (typeof session.userId !== 'string' && typeof session.username !== 'string') {
      throw errors.invalidAccessToken('Access session does not belong to this account.', 403);
    }
    // A personal access is only as good as a session opened for this same
    // account: a session of another user (or a token set on the access by
    // other means) does not make it valid. A session keeps the username it
    // was opened under, so after a username change it is matched through the
    // users index, which still resolves the former name (kept as an alias).
    const sessionUsername = session.username;
    if (typeof sessionUsername === 'string' && this.user?.username != null && sessionUsername !== this.user.username) {
      const { getUsersLocalIndex } = require('storage');
      const usersIndex = await getUsersLocalIndex();
      const sessionUserId = await usersIndex.getUserId(sessionUsername);
      if (sessionUserId == null || sessionUserId !== this.user.id) {
        throw errors.invalidAccessToken('Access session does not belong to this account.', 403);
      }
    }
  }

  /**
   * Keeps the session of a personal access alive (not awaited). Called once
   * the access passed every check, the custom auth step included.
   */
  touchSession (storage: StorageLike) {
    const access = this.access;
    if (access == null || access.type !== ACCESS_TYPE_PERSONAL) { return; }
    storage.sessions.touch(access.token, () => null);
  }

  /**
   * Runs the custom auth step. An error it passes to its callback rejects
   * with invalidAccessToken; a synchronous throw rejects with
   * unexpectedError (a server failure, not an auth failure).
   */
  performCustomAuthStep (customAuthStep: CustomAuthFunction) {
    return new Promise<void>((resolve, reject) => {
      try {
        customAuthStep(this, (err: Error | null | undefined) => {
          if (err != null) { reject(errors.invalidAccessToken(`Custom auth step failed: ${err.message}`)); }
          resolve();
        });
      } catch (err) {
        // If the custom auth step throws a synchronous exception, then we dont
        // simply log an auth failure, but rather a server failure:
        const msg = err instanceof Error ? err.message : String(err);
        reject(errors.unexpectedError(`Custom auth step threw synchronously: ${msg}`));
      }
    });
  }

  /**
   * The stream `streamId` of this account, without its children.
   * @param streamId in-store id, or a fully scoped id when `storeId` is null
   * @param storeId the store, or null when `streamId` is fully scoped
   */
  async streamForStreamId (streamId: string, storeId: string | null) {
    return await this.mall!.streams.getOneWithNoChildren(this.user.id as string, streamId, storeId);
  }

  initTrackingProperties (item: { created?: number; createdBy?: string; modified?: number; modifiedBy?: string; [k: string]: unknown }, authorOverride?: string | null) {
    item.created = timestamp.now();
    item.createdBy = authorOverride || this.getTrackingAuthorId();
    return this.updateTrackingProperties(item, authorOverride);
  }

  updateTrackingProperties (updatedData: { modified?: number; modifiedBy?: string; [k: string]: unknown }, authorOverride?: string | null) {
    updatedData.modified = timestamp.now();
    updatedData.modifiedBy = authorOverride || this.getTrackingAuthorId();
    return updatedData;
  }

  /**
   * Returns the authorId, formed by the access id and the callerId.
   */
  getTrackingAuthorId () {
    const access = this.access;
    if (access == null) { throw new Error('Access needs to be retrieved first.'); }
    let authorId = access.id;
    if (this.callerId != null) {
      authorId += AUTH_SEPARATOR + this.callerId;
    }
    return authorId;
  }
}
export default MethodContext;
export { MethodContext };
export type { CustomAuthFunction, CustomAuthFunctionCallback, StorageLike, UploadedFile };
/** One multipart upload as described by the upload parser (multer). */
type UploadedFile = {
  path: string;
  originalname: string;
  mimetype: string;
  size?: number;
  integrity?: string;
};
type CustomAuthFunctionCallback = (err: Error | null | undefined) => void;
type CustomAuthFunction = (ctx: MethodContext, cb: CustomAuthFunctionCallback) => void;
type NodeCallback<T = unknown> = (err: unknown, value?: T) => void;

// The last four are calls the server makes in-process, for a flow: no client
// connection made them, so no address (`ip: null`).
type ContextSourceName = 'http' | 'socket.io' | 'hf' | 'test' | 'local-delivery' | 'credential-handoff' | 'sso' | 'oauth2';
type ContextSource = {
  name: ContextSourceName;
  ip?: string | null;
};
type UserDef = {
  id: string | undefined | null;
  username: string;
};
type StorageLike = {
  accesses: {
    findOne: (user: UserDef, query: Record<string, unknown>, opts: unknown, cb: NodeCallback) => void;
    findDeletionRecords: (user: UserDef, query: Record<string, unknown>, opts: unknown, cb: NodeCallback) => void;
  };
  sessions: { get: (token: string, cb: NodeCallback) => void; touch: (token: string, cb: NodeCallback) => void };
};
