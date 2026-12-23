/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * OAuth2 glue: session accesses, written and read storage-direct on this
 * core (the user is gone at /token time, so no MethodContext is available).
 *
 * Shared mint path `mintAccessDirect`, used by:
 *   - the session minted at /oauth2/authorize/accept (grants.ts), under the
 *     consent grant just created or updated through the API
 *   - mintRefreshedAccess (refresh_token grant: the chain is bound to the
 *     durable data-grant, re-read at every rotation)
 *   - mintClientAccess (client_credentials grant: no end-user; the app
 *     account IS the principal; secret verified by the grant)
 *   - issueDerivedSession (token exchange: the subject session's reach,
 *     under the same grant)
 *   - issueAccessSession (token exchange of a shared access: the requested
 *     scope met with the access, read-only, bound to the access)
 *   - issueBoundSession (client_credentials of a client bound to one
 *     account: a short session under that account's grant)
 * All are safe storage-direct inserts (no widening of authority: scope,
 * user, permission shape all server-controlled).
 *
 * Also: the code-exchange read-back (`resolveAccess`), the orphan removal
 * (`revokeAccessLocal`, shared with the master's sweep as
 * `revokeOAuthSessionLocal` in methods/helpers/oauthSessionRemoval.ts), the
 * DPoP binding (`bindAccessDpop`), the user id /
 * username resolution and the subject a registry client sees.
 */

import type { DataGrant, GlueEnv, OAuthLineage } from './types.ts';
// Use @paralleldrive/cuid2 (a production dependency): the codebase migrated off
// the old `cuid`, which is a devDependency and is pruned by `--omit=dev` builds.
import { createId as cuid } from '@paralleldrive/cuid2';
import { parseAccessRef, managingAccessBase } from 'business/src/accesses/refs.ts';
import { accessMayBeAddressedAs } from 'business/src/accesses/aliasAddressing.ts';
import { INHERITED_RESTRICTION_FEATURES } from 'business/src/accesses/permissionSet.ts';
import AccessLogic from 'business/src/accesses/AccessLogic.ts';
import { childClipOn, resolveManagingAccess } from 'business/src/accesses/managingAccess.ts';
import type { ManagingAccessStorage, ManagingResolution } from 'business/src/accesses/managingAccess.ts';
import { getPlatform } from 'platform';
import { createHash } from 'node:crypto';
import cache from 'cache';
import { pubsub, USERNAME_BASED_ACCESSES_CHANGED } from 'messages';
import { fromCallback, ApiEndpoint } from 'utils';
import { getUsersLocalIndex } from 'storage';
import { formerUsernames } from 'business/src/series/namespace.ts';
import { isAddressAliasShape } from 'business/src/users/aliasShape.ts';
import { bindableAddressAliases, consentAddressAliases } from '../../methods/helpers/addressAliases.ts';
import { canonicalStreamId } from 'mall/src/helpers/storeDataUtils.ts';
import {
  withSessionSelfRevoke, accessesRepo, samePermissionKeys, comparablePermissionKey, SESSION_NAME_PREFIX, DERIVED_DEVICE_PREFIX, ACCESS_EXCHANGE_DEVICE_PREFIX,
  CLIENT_CREDENTIALS_DEVICE_PREFIX, REGISTRY_GRANT_PREFIX, REGISTRY_GRANT_DEVICE, validLineage, lineageOfConsentGrant,
} from './types.ts';
import { notifyScopedAccessChange } from '../../methods/helpers/accessDeletion.ts';
import { findOAuthSessionAccessIn, revokeOAuthSessionLocal } from '../../methods/helpers/oauthSessionRemoval.ts';
import type { SessionRef } from '../../methods/helpers/oauthSessionRemoval.ts';
import { deleteAccessChainRecorded } from '../../methods/helpers/accessWriteAudit.ts';
import { effectiveSessionPermissions, effectiveChildPermissions, withForcedStreams } from '../../methods/helpers/oauthSessionReconcile.ts';
import { reindexAccessNonFatal } from 'platform/src/accessIndex.ts';
import { getExtension, frozenGrantState } from 'oauth2/src/extension.ts';
import { getClient as getOAuthClient, issuedBeforeClientRevoke } from 'oauth2/src/storage.ts';
import { validatedClientStamp } from 'oauth2/src/clientValidation.ts';
import type { ClientStamp } from 'oauth2/src/clientMetadataId.ts';
import * as storages from 'storages';
import { isDeepStrictEqual } from 'node:util';

/** What a derived session (token exchange) is derived from (`subjectCreated`: seconds). */
type DerivedFrom = { subjectClientId: string; subjectAccessId: string; subjectCreated?: number };
/** The launch context of an authorization, as a session records it. */
type SessionLaunch = { context: unknown; reach?: { id: string } };

/** The launch context a stored session row records, or undefined. */
function launchOfRow (access: DataGrant | null | undefined): SessionLaunch | undefined {
  const launch = access?.clientData?.oauth?.launch;
  return launch != null && typeof launch === 'object' ? launch : undefined;
}

export function createSessions (env: GlueEnv) {
  const { storageLayer } = env;

  // Live head row of the durable data-grant, or a typed throw when the
  // consent has been revoked. Storage keeps the head row queryable by
  // the composite ref's base id (serial bumps rotate the wire id only).
  async function readDataGrantHead (userId: string, username: string, dataGrantAccessId: string): Promise<DataGrant> {
    const accessesRepository = accessesRepo(storageLayer, 'readDataGrantHead');
    const base = parseAccessRef(dataGrantAccessId).base;
    const head: DataGrant | null = await new Promise((resolve, reject) => {
      accessesRepository.findOne({ id: userId, username }, { id: base }, null,
        (err: unknown, found: DataGrant | null) => (err != null ? reject(err) : resolve(found)));
    });
    // Not rounded: `expires` carries sub-second precision, and a "now" rounded
    // down to the second would keep a just-expired grant alive up to 1 s.
    const nowSeconds = Date.now() / 1000;
    if (head == null || head.deleted != null ||
        (typeof head.expires === 'number' && head.expires <= nowSeconds)) {
      const revoked = new Error('consent data-grant revoked or expired') as Error & { code: string };
      revoked.code = 'data-grant-revoked';
      throw revoked;
    }
    return head;
  }

  // A session access names the consent data-grant it was minted under, so
  // deleting that grant deletes the session with it (accessDeletion.ts)
  // instead of leaving it valid until its own expiry, and carries its chain's
  // consent (`chain`: what the user granted, as the refresh row holds it), so
  // a change of the grant re-cuts it to what its next refresh would mint
  // (oauthSessionReconcile.ts). Written only here; accesses.update refuses to
  // change it. A session minted for a resource server records it
  // (`audience`: the data API refuses such a session while
  // `oauth:audienceBoundSessions` is on); a derived session records the
  // subject session it was exchanged for (`exchange`). A session of an
  // authorization that carried a verified launch records its context
  // (`launch`), as every session minted from it (refresh, exchange) does.
  // Every session records its lineage (`lineage`, required: the CMC namespace
  // is closed to a `registry` one, see cmc ANCHOR_REGION).
  function sessionClientData (dataGrantAccessId: string, chainPermissions: Array<Record<string, unknown>>, lineage: OAuthLineage, dpopJkt?: string,
    more: { audience?: string; exchange?: DerivedFrom; client?: ClientStamp | null; launch?: SessionLaunch; accessExchange?: boolean; clientCredentials?: boolean } = {}): Record<string, unknown> {
    if (validLineage(lineage) == null) throw new Error('sessionClientData: a session of a grant needs its lineage');
    return {
      oauth: {
        dataGrantId: parseAccessRef(dataGrantAccessId).base,
        chain: chainOf(chainPermissions),
        lineage,
        ...(typeof more.audience === 'string' && more.audience.length > 0 ? { audience: more.audience } : {}),
        // A session obtained by exchanging a shared access (`dataGrantId` names that access).
        ...(more.accessExchange === true ? { accessExchange: true } : {}),
        // A session a client bound to one account obtained by client_credentials (`dataGrantId`: that account's grant).
        ...(more.clientCredentials === true ? { clientCredentials: true } : {}),
        ...(more.launch != null
          ? { launch: { context: more.launch.context ?? null, ...(more.launch.reach != null ? { reach: { id: more.launch.reach.id } } : {}) } }
          : {}),
        ...(more.client != null ? { client: more.client } : {}),
        ...(more.exchange != null
          ? {
              exchange: {
                subjectClientId: more.exchange.subjectClientId,
                subjectAccessId: more.exchange.subjectAccessId,
                ...(typeof more.exchange.subjectCreated === 'number' ? { subjectCreated: more.exchange.subjectCreated } : {}),
              },
            }
          : {}),
      },
      ...(dpopJkt != null ? { dpop: { jkt: dpopJkt } } : {}),
    };
  }

  // The row `id` names (deleted or not), or null when it cannot be read.
  async function rowForLineage (userId: string, username: string, id: unknown): Promise<DataGrant | null> {
    if (typeof id !== 'string' || id.length === 0) return null;
    const accessesRepository = accessesRepo(storageLayer, 'oauth2.lineage');
    try {
      return await fromCallback((cb: (e: unknown, r: DataGrant | null) => void) =>
        accessesRepository.findOne({ id: userId, username }, { id: parseAccessRef(id).base }, null, cb));
    } catch {
      return null;
    }
  }

  /**
   * The lineage of a session of an exchanged access `row`: the row's own when
   * it records one; for a row of OAuth lineage written before the lineage
   * existed, that of the consent grant its `dataGrantId` names (`registry`
   * when it cannot be read); `access` for a row not of OAuth lineage.
   */
  async function lineageOfExchangedAccess (userId: string, username: string, row: DataGrant): Promise<OAuthLineage> {
    const oauth = row.clientData?.oauth;
    if (oauth == null || typeof oauth !== 'object') return 'access';
    const own = validLineage(oauth.lineage);
    if (own != null) return own;
    const grant = await rowForLineage(userId, username, oauth.dataGrantId);
    return grant == null ? 'registry' : lineageOfConsentGrant(grant);
  }

  /**
   * The lineage of a session derived from `subject` (token exchange): the
   * subject's own when it records one; else, for a subject written before
   * the lineage existed, that of what its `dataGrantId` names (its consent
   * grant, or the access it was exchanged for).
   */
  async function lineageOfDerivedSession (userId: string, username: string, subject: DataGrant): Promise<OAuthLineage> {
    const oauth = subject.clientData?.oauth;
    const own = validLineage(oauth?.lineage);
    if (own != null) return own;
    const named = await rowForLineage(userId, username, oauth?.dataGrantId);
    if (named == null) return 'registry';
    return oauth?.accessExchange === true ? await lineageOfExchangedAccess(userId, username, named) : lineageOfConsentGrant(named);
  }

  // The chain's consent as stored: lexicon fields only (no consent or display
  // annotation, no display name), and never the session's selfRevoke override.
  function chainOf (permissions: Array<Record<string, unknown>>): Array<Record<string, unknown>> {
    const out: Array<Record<string, unknown>> = [];
    for (const p of permissions ?? []) {
      if (typeof p?.streamId === 'string' && typeof p.level === 'string') out.push({ streamId: canonicalStreamId(p.streamId), level: p.level });
      else if (typeof p?.feature === 'string' && typeof p.setting === 'string') out.push({ feature: p.feature, setting: p.setting });
    }
    return out;
  }

  // One spelling per stream in what a session row stores, notifies and
  // indexes (`:local:a` is `a`), as accesses.create writes it.
  function canonicalPermissions (permissions: Array<Record<string, unknown>>): Array<Record<string, unknown>> {
    return permissions.map((p) => (typeof p?.streamId === 'string' ? { ...p, streamId: canonicalStreamId(p.streamId) } : p));
  }

  // What a session holds, as its STORED row says it, without the session's
  // selfRevoke override: the one input of the scope echo at the code
  // exchange, at refresh and at introspection (never the code row's consent,
  // never the loaded access view, which adds the audit and account entries).
  function storedSessionPermissions (permissions: Array<Record<string, unknown>> | null | undefined): Array<Record<string, unknown>> {
    return canonicalPermissions((permissions ?? []).filter((p) => p?.feature !== 'selfRevoke'));
  }

  async function mintAccessDirect ({ userId, username, clientId, permissions: rawPermissions, expiresAt, dpopJkt, dataGrantAccessId, chainPermissions, lineage, alias, audience, deviceName, exchange, launch, accessExchange, clientCredentials }: {
    userId: string;
    username: string;
    clientId: string;
    permissions: Array<Record<string, unknown>>;
    expiresAt: number;
    dpopJkt?: string;
    dataGrantAccessId?: string;
    /** Required with `dataGrantAccessId`: the chain's consent (see sessionClientData). */
    chainPermissions?: Array<Record<string, unknown>>;
    /** Required with `dataGrantAccessId`: the session's lineage (see sessionClientData). */
    lineage?: OAuthLineage;
    /**
     * The grant's alias, when the grant is aliased: the session carries it
     * (its apiEndpoint, access-info and the only name it may be used at are
     * the alias, never the username). Held by the grant: deleting a session
     * releases nothing while the grant or another session still holds it.
     */
    alias?: string | null;
    /** A session of a grant: the resource server the authorization named. */
    audience?: string;
    /** The row's device name; default: a fresh `oauth-session-<cuid>`. */
    deviceName?: string;
    /** A session of a grant: the subject session it is derived from (token exchange). */
    exchange?: DerivedFrom;
    /** A session of a grant: the launch context of its authorization. */
    launch?: SessionLaunch;
    /** A session obtained by exchanging the shared access `dataGrantAccessId` names. */
    accessExchange?: boolean;
    /** A session a client bound to one account obtained by client_credentials, under the grant `dataGrantAccessId`. */
    clientCredentials?: boolean;
  }): Promise<{ accessId: string; accessToken: string; apiEndpoint: string }> {
    if (typeof username !== 'string' || username.length === 0) {
      throw new Error('mintAccessDirect: username required');
    }
    if (dataGrantAccessId != null && !Array.isArray(chainPermissions)) {
      throw new Error('mintAccessDirect: a session of a grant needs its chain permissions');
    }
    if (dataGrantAccessId != null && validLineage(lineage) == null) {
      throw new Error('mintAccessDirect: a session of a grant needs its lineage');
    }
    if (dataGrantAccessId == null && (audience != null || exchange != null || launch != null || accessExchange === true || clientCredentials === true)) {
      throw new Error('mintAccessDirect: an audience, an exchange or a launch belongs to a session of a grant');
    }
    const permissions = canonicalPermissions(rawPermissions);
    // A session of a grant (not a derived one) is stamped with the client's
    // display fields, as the client row says now.
    const client = dataGrantAccessId != null && exchange == null ? await clientStampOf(clientId) : null;
    const accessesRepository = accessesRepo(storageLayer, 'mintAccessDirect');
    // Millisecond precision, like every other access (timestamp.now()): the
    // client-revoke check compares `created` with a revoke epoch in ms, so a
    // time rounded down to the second would put a session minted just after a
    // revoke (same second) before it, and refuse it as revoked.
    const now = Date.now() / 1000;
    const newToken = accessesRepository.generateToken();
    const newAccessRow: Record<string, unknown> = {
      type: 'app',
      name: SESSION_NAME_PREFIX + clientId,
      deviceName: deviceName ?? 'oauth-session-' + cuid(),
      token: newToken,
      permissions,
      created: now,
      createdBy: 'system',
      modified: now,
      modifiedBy: 'system',
      expires: Math.floor(expiresAt / 1000),
      ...(typeof alias === 'string' && alias.length > 0 ? { alias } : {}),
      // Sender-constrained sessions carry the key thumbprint the
      // resource layer checks the per-request proof against.
      ...(dataGrantAccessId != null
        ? {
            clientData: sessionClientData(dataGrantAccessId, chainPermissions!, lineage!, dpopJkt, {
              ...(audience != null ? { audience } : {}),
              ...(exchange != null ? { exchange } : {}),
              ...(launch != null ? { launch } : {}),
              ...(accessExchange === true ? { accessExchange: true } : {}),
              ...(clientCredentials === true ? { clientCredentials: true } : {}),
              client,
            }),
          }
        : (dpopJkt != null ? { clientData: { dpop: { jkt: dpopJkt } } } : {})),
    };
    const minted: { accessId: string; accessToken: string; apiEndpoint: string } = await new Promise((resolve, reject) => {
      accessesRepository.insertOne({ id: userId, username }, newAccessRow,
        (err: unknown, newAccess: { id?: unknown; token?: unknown } | null) => {
          if (err != null) return reject(err);
          if (newAccess == null || typeof newAccess.id !== 'string' || typeof newAccess.token !== 'string') {
            return reject(new Error('mintAccessDirect: accesses.insertOne returned no usable access'));
          }
          resolve({
            accessId: newAccess.id,
            accessToken: newAccess.token,
            // Same builder accesses.create uses: the alias when the row has one.
            apiEndpoint: ApiEndpoint.buildForAccess({ alias: newAccessRow.alias as string | undefined, token: newAccess.token }, username),
          });
        });
    });
    // What accesses.create does after its insert: the access-change
    // notifications (coarse and scoped) and the breach-scope index row.
    pubsub.notifications.emit(username, USERNAME_BASED_ACCESSES_CHANGED);
    notifyScopedAccessChange(username, { id: minted.accessId, type: 'app', permissions }, 'create');
    await reindexAccessNonFatal(username, { ...newAccessRow, id: minted.accessId });
    return minted;
  }

  // ---------------------------------------------------------------------
  // The server-owned `clientData.oauth` of a consent grant (accesses.create
  // and accesses.update refuse it) is written storage-direct, merged into the
  // rest of clientData, with the integrity hash recomputed. `change` returns
  // the new `oauth` sub-object, or null to leave the row untouched.
  // ---------------------------------------------------------------------
  async function updateGrantOauth (userId: string, username: string, grantId: string, caller: string,
    change: (oauth: Record<string, unknown>) => Record<string, unknown> | null): Promise<void> {
    const accessesRepository = accessesRepo(storageLayer, caller);
    const user = { id: userId, username };
    const base = parseAccessRef(grantId).base;
    const grant = await fromCallback((cb: (e: unknown, r: DataGrant | null) => void) =>
      accessesRepository.findOne(user, { id: base }, null, cb));
    if (grant == null) throw new Error(caller + ': grant not found: ' + grantId);
    const existing: Record<string, unknown> = (grant.clientData != null && typeof grant.clientData === 'object')
      ? { ...grant.clientData }
      : {};
    const oauth = change({ ...((existing.oauth as Record<string, unknown> | undefined) ?? {}) });
    if (oauth == null) return;
    await fromCallback((cb: (e: unknown, r?: unknown) => void) =>
      accessesRepository.updateOne(user, { id: base },
        { clientData: { ...existing, oauth }, modified: Date.now() / 1000 }, cb));
    cache.unsetUserData(userId);
  }

  // setGrantOf: stamp `clientData.oauth.grantOf` on a registry client's
  // consent grant.
  async function setGrantOf (userId: string, username: string, grantId: string, clientId: string): Promise<void> {
    await updateGrantOauth(userId, username, grantId, 'oauth2.setGrantOf', (oauth) => ({ ...oauth, grantOf: clientId, lineage: 'registry' }));
  }

  // The display stamp of the client (`clientData.oauth.client`): a
  // metadata-document client's name, host and url, or the name an operator
  // registered with `origin: 'operator'` (`'developer'` for a developer's
  // client), and the client's validation level at that moment, from its row
  // as it stands; null when the row is gone. A snapshot: what the account app
  // names the connected app by, the row key (`oauth:url~…`,
  // `oauth:<clientId>`) being no name.
  async function clientStampOf (clientId: string): Promise<ClientStamp | null> {
    const platform = storages.platformDB as Parameters<typeof getOAuthClient>[0] | null | undefined;
    if (platform == null) return null;
    return validatedClientStamp(platform, env.config, await getOAuthClient(platform, clientId));
  }

  // setGrantClient: stamp (again, at each consent) a client's grant with its
  // display fields; written only when they changed.
  async function setGrantClient (userId: string, username: string, grantId: string, clientId: string): Promise<void> {
    const stamp = await clientStampOf(clientId);
    if (stamp == null) return;
    await updateGrantOauth(userId, username, grantId, 'oauth2.setGrantClient', (oauth) =>
      (isDeepStrictEqual(oauth.client, stamp) ? null : { ...oauth, client: stamp }));
  }

  // setGrantState: the grant's state after a consent, under the extension's
  // name in `clientData.oauth.extensionData` (on the grant only, never on a
  // session). Replaces the previous one; `undefined` removes it. Not written
  // when unchanged.
  async function setGrantState (userId: string, username: string, grantId: string, name: string, value: unknown): Promise<void> {
    await updateGrantOauth(userId, username, grantId, 'oauth2.setGrantState', (oauth) => {
      const current = (oauth.extensionData != null && typeof oauth.extensionData === 'object')
        ? { ...(oauth.extensionData as Record<string, unknown>) }
        : {};
      if (isDeepStrictEqual(current[name], value)) return null;
      if (value === undefined) delete current[name];
      else current[name] = value;
      const next = { ...oauth };
      if (Object.keys(current).length === 0) delete next.extensionData;
      else next.extensionData = current;
      return next;
    });
  }

  // The state the installed extension stored on `grant`, if any.
  function grantStateOf (grant: DataGrant): unknown {
    const name = getExtension()?.name;
    if (name == null) return undefined;
    const data = grant.clientData?.oauth?.extensionData;
    if (data == null || typeof data !== 'object' || !Object.prototype.hasOwnProperty.call(data, name)) return undefined;
    return frozenGrantState(data[name]);
  }

  // ---------------------------------------------------------------------
  // resolveAccountUserId: App account's username → its userId. Needed
  // by client_credentials to target the app's own per-user storage.
  // ---------------------------------------------------------------------
  async function resolveAccountUserId (username: string): Promise<string | null> {
    if (typeof username !== 'string' || username.length === 0) return null;
    const usersIndex = await getUsersLocalIndex();
    const id = await usersIndex.getUserId(username);
    return typeof id === 'string' && id.length > 0 ? id : null;
  }

  // ---------------------------------------------------------------------
  // resolveAccountName: a launch bound by account name. The account the name
  // designates on this core now, as the request router resolves it from the
  // local users index: the current username, an alias of an access, an
  // address alias (held or not), a former username the account still holds.
  // Null for an unknown name; a lookup failure rejects (never a pass).
  // ---------------------------------------------------------------------
  async function resolveAccountName (name: string): Promise<string | null> {
    if (typeof name !== 'string' || name.length === 0) return null;
    const usersIndex = await getUsersLocalIndex();
    const id = (await usersIndex.resolveName(name.toLowerCase()))?.userId;
    return typeof id === 'string' && id.length > 0 ? id : null;
  }

  // ---------------------------------------------------------------------
  // resolveUsername: userId → canonical username, from this core's local
  // index. OAuth2 code / refresh rows carry the user id only (PlatformDB is
  // replicated and must not hold usernames); null when the user is gone.
  // ---------------------------------------------------------------------
  async function resolveUsername (userId: string): Promise<string | null> {
    if (typeof userId !== 'string' || userId.length === 0) return null;
    const usersIndex = await getUsersLocalIndex();
    const name = await usersIndex.getUsername(userId);
    return typeof name === 'string' && name.length > 0 ? name : null;
  }

  // ---------------------------------------------------------------------
  // addressAliasesOf: the names, other than the current username, a consent
  // of `clientId` may bind in a per-user OAuth resource
  // (`https://<name>.<domain>/...`): the account's address aliases no access
  // holds, and the one this client's grant holds (a re-authorization at the
  // same address); from this core's users index, never from the request. An
  // address alias another grant holds, an access's alias and a former
  // username are none of them.
  // ---------------------------------------------------------------------
  async function addressAliasesOf (userId: string, clientId?: string): Promise<string[]> {
    const username = await resolveUsername(userId);
    if (username == null) return [];
    return await bindableAddressAliases({ id: userId, username }, clientId ?? null);
  }

  // consentAddressAliasesOf: the same, plus the account's address aliases
  // another access holds (the owner's consent screen names that case).
  async function consentAddressAliasesOf (userId: string, clientId?: string): Promise<{ bindable: string[]; held: string[] }> {
    const username = await resolveUsername(userId);
    if (username == null) return { bindable: [], held: [] };
    return await consentAddressAliases({ id: userId, username }, clientId ?? null);
  }

  // ---------------------------------------------------------------------
  // formerUsernamesOf: the usernames the account had before a rename and
  // still holds (a renamed account keeps its former name as an alias, so its
  // former address keeps routing to it), from this core's users index: the
  // aliases minus the minted ones (`r-` or `a-` shape: an access's alias, an
  // address alias, never a username) and minus
  // the current username (the series helper's reading of the same index).
  // Read by the token exchange only: an authorization made at a former
  // address keeps exchanging; a new consent there is refused. Residual (fails
  // closed): a username of the exact minted shape, registered before that
  // shape was refused, is taken for an access alias once it is a former name,
  // so a chain made at that address stops exchanging after the rename.
  // ---------------------------------------------------------------------
  async function formerUsernamesOf (userId: string, username: string): Promise<string[]> {
    return await formerUsernames(await getUsersLocalIndex(), userId, username);
  }

  // ---------------------------------------------------------------------
  // Refresh: the chain is bound to the durable data-grant; re-read it
  // (revoked → typed throw the grant maps to invalid_grant) and mint from
  // its CURRENT permissions (scope-updates propagate).
  // ---------------------------------------------------------------------
  async function mintRefreshedAccess ({ userId, username, clientId, expiresAt, dataGrantAccessId, permissions, jkt, audience, launch }: {
    userId: string;
    username: string;
    clientId: string;
    scope: string[];
    expiresAt: number;
    dataGrantAccessId?: string;
    permissions?: Array<Record<string, unknown>>;
    jkt?: string;
    audience?: string;
    launch?: SessionLaunch;
  }): Promise<{ accessId: string; accessToken: string; apiEndpoint: string; permissions: Array<Record<string, unknown>>; subject: string; aliased: boolean; grantState?: unknown }> {
    if (dataGrantAccessId == null || !Array.isArray(permissions) || permissions.length === 0) {
      const revoked = new Error('refresh chain carries no consent data-grant binding') as Error & { code: string };
      revoked.code = 'data-grant-revoked';
      throw revoked;
    }
    const dataGrant = await readDataGrantHead(userId, username, dataGrantAccessId);
    // Session grant ∩ data-grant's CURRENT permissions, stream by stream,
    // completed with the stream tree: consent narrowing propagates on refresh
    // (a stream narrowed from `contribute` to `read` is kept at `read`),
    // widening needs a fresh consent, and the grant's forbidden features
    // always reach the session.
    const { permissions: effective, hasReach } =
      await effectiveSessionPermissions(userId, dataGrant as Record<string, unknown>, permissions);
    if (!hasReach) {
      const revoked = new Error('consent no longer covers any of this grant\'s permissions') as Error & { code: string };
      revoked.code = 'data-grant-revoked';
      throw revoked;
    }
    // Session selfRevoke override AFTER the intersection: the intersection
    // compares the chain's granted subset against the data-grant verbatim;
    // the override only shapes the minted session row.
    const minted = await mintAccessDirect({
      userId,
      username,
      clientId,
      permissions: withSessionSelfRevoke(effective),
      expiresAt,
      dataGrantAccessId,
      chainPermissions: permissions,
      lineage: lineageOfConsentGrant(dataGrant),
      alias: dataGrant.alias,
      ...(jkt != null ? { dpopJkt: jkt } : {}),
      ...(audience != null ? { audience } : {}),
      // The chain's launch (from its refresh row: the session it backed may be gone).
      ...(launch != null ? { launch } : {}),
    });
    // The scope echo reads what the session row stores (minus the override).
    return { ...minted, ...grantSubject(dataGrant, userId), permissions: storedSessionPermissions(effective) };
  }

  // ---------------------------------------------------------------------
  // The id a registry client sees for the user: the user's stable internal
  // id (never the username), or the alias of the consent data-grant when the
  // grant is aliased. Null when the grant is gone.
  // ---------------------------------------------------------------------
  // With it, the grant's state (registry clients; advisory, see the oauth2
  // extension contract).
  function grantSubject (grant: DataGrant, userId: string): { subject: string; aliased: boolean; grantState?: unknown } {
    const aliased = typeof grant.alias === 'string' && grant.alias.length > 0;
    return { subject: aliased ? grant.alias as string : userId, aliased, grantState: grantStateOf(grant) };
  }

  async function resolveGrantSubject ({ userId, username, dataGrantAccessId }: {
    userId: string; username: string; dataGrantAccessId: string;
  }): Promise<{ subject: string; aliased: boolean; grantState?: unknown } | null> {
    try {
      const head = await readDataGrantHead(userId, username, dataGrantAccessId);
      return grantSubject(head, userId);
    } catch (err: unknown) {
      if ((err as { code?: string } | null)?.code === 'data-grant-revoked') return null;
      throw err;
    }
  }

  // ---------------------------------------------------------------------
  // bindAccessDpop: stamp the DPoP key thumbprint onto the access that
  // was pre-minted at /authorize/accept (the proof only appears at
  // /token). Storage-direct read-merge-update so other clientData
  // survives, then cluster-wide cache invalidation: the resource layer
  // must see the binding on the very next request. Only the client's own
  // session access is bound, as the other session paths read it.
  // ---------------------------------------------------------------------
  async function bindAccessDpop ({ userId, username, accessId, clientId, jkt }: {
    userId: string; username: string; accessId: string; clientId: string; jkt: string;
  }): Promise<void> {
    const accessesRepository = accessesRepo(storageLayer, 'oauth2.bindAccessDpop');
    const user = { id: userId, username };
    const access = await findOAuthSessionAccess(userId, username, accessId, clientId);
    if (access == null) throw new Error('oauth2.bindAccessDpop: no session access of this client: ' + accessId);
    const existingClientData: Record<string, unknown> = (access.clientData != null && typeof access.clientData === 'object')
      ? { ...access.clientData }
      : {};
    // Pass `modified` so the integrity-aware updateOne recomputes the
    // tamper-evidence hash over the post-update row itself (it skips the
    // recompute when `modified` is absent): hand-computing the hash here
    // would have to replicate the storage layer's canonicalization.
    await fromCallback((cb: (e: unknown, r?: unknown) => void) =>
      accessesRepository.updateOne(user, { id: accessId },
        { clientData: { ...existingClientData, dpop: { jkt } }, modified: Date.now() / 1000 }, cb));
    cache.unsetUserData(userId);
    pubsub.notifications.emit(username, USERNAME_BASED_ACCESSES_CHANGED);
  }

  // ---------------------------------------------------------------------
  // resolveAccess / revokeAccessLocal: the authorization_code exchange
  // reads back the access pre-minted at /accept (the code row carries its
  // id, not its token, since the platform store is replicated to every
  // core), and deletes it when the exchange fails after the code was
  // consumed (the refresh grant deletes a session it could not hand over the
  // same way). Storage-direct on this core, which is the issuing core.
  // ---------------------------------------------------------------------
  async function findOAuthSessionAccess (userId: string, username: string, accessId: string, clientId: string): Promise<DataGrant | null> {
    return await findOAuthSessionAccessIn(storageLayer, userId, username, accessId, clientId);
  }

  async function resolveAccess ({ userId, username, accessId, clientId }: {
    userId: string; username: string; accessId: string; clientId: string;
  }): Promise<{ accessToken: string; apiEndpoint: string; permissions: Array<Record<string, unknown>>; launch?: SessionLaunch } | null> {
    const access = await findOAuthSessionAccess(userId, username, accessId, clientId);
    if (access == null || access.deleted != null || typeof access.token !== 'string') return null;
    if (typeof access.expires === 'number' && access.expires <= Date.now() / 1000) return null;
    const launch = launchOfRow(access);
    // Same builder accesses.create uses, so the exchange returns what /accept minted.
    return {
      accessToken: access.token,
      apiEndpoint: ApiEndpoint.buildForAccess(access as { alias?: string | null; token?: string }, username),
      permissions: storedSessionPermissions(access.permissions),
      ...(launch != null ? { launch } : {}),
    };
  }

  async function revokeAccessLocal (params: SessionRef): Promise<boolean> {
    return await revokeOAuthSessionLocal(storageLayer, params);
  }

  // ---------------------------------------------------------------------
  // retireSession: a refresh rotation retires the session its chain backed
  // until then. The row expires `oauth:refreshRetireGraceSeconds` from now
  // (clamped to [0, accessTokenTTL]) instead of living out its lifetime:
  // requests in flight finish, and what the session created survives as on
  // a natural expiry (no deletion, no history, no notification). Skipped for
  // a row already gone or expiring within the grace.
  // ---------------------------------------------------------------------
  async function retireSession ({ userId, username, accessId, clientId }: {
    userId: string; username: string; accessId: string; clientId: string;
  }): Promise<boolean> {
    const access = await findOAuthSessionAccess(userId, username, accessId, clientId);
    if (access == null || access.deleted != null) return false;
    const until = Math.floor(Date.now() / 1000) + retireGraceSeconds();
    if (typeof access.expires === 'number' && access.expires <= until) return false;
    const accessesRepository = accessesRepo(storageLayer, 'oauth2.retireSession');
    // `modified` makes the integrity-aware updateOne recompute the row hash.
    await fromCallback((cb: (e: unknown, r?: unknown) => void) =>
      accessesRepository.updateOne({ id: userId, username }, { id: accessId }, { expires: until, modified: Date.now() / 1000 }, cb));
    // The access cache validates on `expires`: drop the cached copy.
    cache.unsetUserData(userId);
    return true;
  }

  function retireGraceSeconds (): number {
    const ttl = Number(env.config.get('oauth:accessTokenTTL') ?? 3600);
    const raw = Number(env.config.get('oauth:refreshRetireGraceSeconds') ?? 60);
    const grace = Number.isFinite(raw) ? raw : 60;
    return Math.min(Math.max(0, Math.floor(grace)), Number.isFinite(ttl) ? ttl : 3600);
  }

  // ---------------------------------------------------------------------
  // Token exchange (RFC 8693). The subject session is re-read on its home
  // core (live, not itself derived, its grant live); the derived session is
  // a session of the same grant, named after the resource server, one per
  // (subject session, resource server): the identity (type, name,
  // deviceName) is unique among rows not deleted (expired ones included), so
  // a repeated exchange finds it and answers its token while it lives, and of
  // two concurrent first exchanges the second insert fails on the slot and
  // reuses the first's row. An expired row, or one created at or before the
  // resource server's revoke epoch, is deleted and replaced: an expired
  // credential is never brought back.
  // ---------------------------------------------------------------------
  async function liveSubjectRow (userId: string, username: string, accessId: string, clientId: string): Promise<DataGrant | null> {
    const access = await findOAuthSessionAccess(userId, username, accessId, clientId);
    if (access == null || access.deleted != null || typeof access.token !== 'string') return null;
    if (typeof access.expires !== 'number' || access.expires <= Date.now() / 1000) return null;
    const oauth = access.clientData?.oauth;
    if (typeof oauth?.dataGrantId !== 'string' || oauth.exchange != null) return null;
    return access;
  }

  async function readSubjectSession ({ userId, accessId, clientId, dataGrantAccessId }: {
    userId: string; accessId: string; clientId: string; dataGrantAccessId?: string;
  }): Promise<{
    username: string;
    created: number;
    expires: number;
    permissions: Array<Record<string, unknown>>;
    subject: string;
    aliased: boolean;
    grantState?: unknown;
    apiBase: string;
    addressAliases: string[];
    formerUsernames: string[];
    launch?: SessionLaunch;
    accessExchange?: boolean;
  } | null> {
    const username = await resolveUsername(userId);
    if (username == null) return null;
    const access = await liveSubjectRow(userId, username, accessId, clientId);
    if (access == null) return null;
    let grant: DataGrant;
    try {
      // The session row names its grant (authoritative over the index row's copy).
      grant = await readDataGrantHead(userId, username, access.clientData?.oauth?.dataGrantId ?? dataGrantAccessId!);
    } catch (err: unknown) {
      if ((err as { code?: string } | null)?.code === 'data-grant-revoked') return null;
      throw err;
    }
    const s = grantSubject(grant, userId);
    const launch = launchOfRow(access);
    // A session from a shared-access exchange: its client's role is checked
    // by the exchange, and an aliased access is addressed by its alias,
    // whatever its shape (a per-user resource was bound to it at the mint).
    const accessExchange = access.clientData?.oauth?.accessExchange === true;
    return {
      ...(launch != null ? { launch } : {}),
      ...(accessExchange ? { accessExchange: true } : {}),
      username,
      created: typeof access.created === 'number' ? access.created : 0,
      expires: access.expires as number,
      permissions: storedSessionPermissions(access.permissions),
      ...s,
      // No credential in it; the alias when the grant is aliased.
      apiBase: ApiEndpoint.build(s.aliased ? s.subject : username, undefined),
      // The address alias the grant adopted, if any: its sessions' address.
      addressAliases: s.aliased && (isAddressAliasShape(s.subject) || accessExchange) ? [s.subject] : [],
      formerUsernames: await formerUsernamesOf(userId, username),
    };
  }

  async function findDerivedSession (userId: string, username: string, clientId: string, subjectAccessId: string): Promise<DataGrant | null> {
    const accessesRepository = accessesRepo(storageLayer, 'oauth2.findDerivedSession');
    // Live head rows (not deleted), expired ones included: an expired row
    // still holds the identity slot.
    const row = await fromCallback((cb: (e: unknown, r: DataGrant | null) => void) =>
      accessesRepository.findOne({ id: userId, username },
        { type: 'app', name: SESSION_NAME_PREFIX + clientId, deviceName: DERIVED_DEVICE_PREFIX + subjectAccessId }, null, cb));
    if (row == null || row.deleted != null || typeof row.token !== 'string') return null;
    if (row.clientData?.oauth?.exchange?.subjectAccessId !== subjectAccessId) return null;
    return row;
  }

  // The derived row follows its subject on reuse: the subject's permissions
  // when a re-cut changed them in between, and a later expiry (never an
  // earlier one, so a lagging exchange never shortens a token another
  // instance holds; never past the bound, which is at most the subject's).
  // The webhooks of the row are not re-scoped here: this runs only when a
  // re-cut raced the exchange, and the re-cut rewrites the row (webhooks
  // included) itself.
  async function touchDerivedSession (userId: string, username: string, row: DataGrant, subject: DataGrant, expiresAt: number): Promise<number> {
    const update: Record<string, unknown> = {};
    const subjectPermissions = canonicalPermissions(subject.permissions ?? []);
    const permissionsChanged = !samePermissionKeys(row.permissions ?? [], subjectPermissions);
    if (permissionsChanged) update.permissions = subjectPermissions;
    const current = typeof row.expires === 'number' ? row.expires : 0;
    const expires = Math.max(current, Math.floor(expiresAt / 1000));
    if (expires > current) update.expires = expires;
    if (Object.keys(update).length === 0) return current;
    const modified = Date.now() / 1000;
    const accessesRepository = accessesRepo(storageLayer, 'oauth2.touchDerivedSession');
    // `modified` makes the integrity-aware updateOne recompute the row hash.
    await fromCallback((cb: (e: unknown, r?: unknown) => void) =>
      accessesRepository.updateOne({ id: userId, username }, { id: row.id }, { ...update, modified }, cb));
    // The access cache validates on `expires` and holds the permissions.
    cache.unsetUserData(userId);
    // The breach-scope index row carries the expiry too.
    await reindexAccessNonFatal(username, { id: row.id, type: 'app', expires, modified });
    if (permissionsChanged) {
      notifyScopedAccessChange(username, { id: row.id, type: 'app', permissions: subjectPermissions as Array<{ streamId?: string }> }, 'update');
      pubsub.notifications.emit(username, USERNAME_BASED_ACCESSES_CHANGED);
    }
    return expires;
  }

  /**
   * A found derived row may be answered again: alive, and made after the
   * resource server's revoke epoch and its clock margin (the data API refuses
   * a session within it).
   */
  function reusableDerived (row: DataGrant, notBefore: number | null): boolean {
    if (typeof row.expires !== 'number' || row.expires <= Date.now() / 1000) return false;
    return notBefore == null || (typeof row.created === 'number' && !issuedBeforeClientRevoke(row.created * 1000, notBefore));
  }

  function subjectInactive (): Error {
    const gone = new Error('the subject session is no longer live') as Error & { code: string };
    gone.code = 'subject-inactive';
    return gone;
  }

  async function issueDerivedSession ({ userId, username, clientId, subjectAccessId, subjectClientId, expiresAt, notBefore }: {
    userId: string; username: string; clientId: string; subjectAccessId: string; subjectClientId: string; expiresAt: number; notBefore: number | null;
  }): Promise<{ accessId: string; accessToken: string; expires: number; reused: boolean }> {
    const user = { id: userId, username };
    const subject = await liveSubjectRow(userId, username, subjectAccessId, subjectClientId);
    if (subject == null) throw subjectInactive();
    let row = await findDerivedSession(userId, username, clientId, subjectAccessId);
    if (row != null && !reusableDerived(row, notBefore)) {
      // Expired, or made before the resource server's revoke epoch: deleted
      // as any session is (its index row ends, what it created goes with it),
      // which frees the slot for a new one.
      await deleteAccessChainRecorded(user, { id: row.id }, { source: 'oauth2', cause: 'derived-session-replaced' });
      row = null;
    }
    if (row == null) {
      const oauth = subject.clientData!.oauth!;
      const launch = launchOfRow(subject);
      const lineage = await lineageOfDerivedSession(userId, username, subject);
      let minted: { accessId: string; accessToken: string } | null = null;
      try {
        // The subject's reach exactly (its stored permissions, the session
        // selfRevoke override re-applied), under the same grant and chain,
        // with its alias; no audience (it is meant for the data API), no
        // DPoP binding. The subject's creation is recorded: the data API
        // compares the subject client's revoke epoch with it.
        minted = await mintAccessDirect({
          userId,
          username,
          clientId,
          permissions: withSessionSelfRevoke(subject.permissions ?? []),
          expiresAt,
          dataGrantAccessId: oauth.dataGrantId!,
          chainPermissions: Array.isArray(oauth.chain) ? oauth.chain : storedSessionPermissions(subject.permissions),
          lineage,
          alias: subject.alias,
          deviceName: DERIVED_DEVICE_PREFIX + subjectAccessId,
          exchange: { subjectClientId, subjectAccessId, ...(typeof subject.created === 'number' ? { subjectCreated: subject.created } : {}) },
          // The subject's launch: the derived session carries its authority.
          ...(launch != null ? { launch } : {}),
        });
      } catch (err: unknown) {
        // A concurrent first exchange won the slot: reuse its row.
        if (!isDuplicateSlot(err)) throw err;
        row = await findDerivedSession(userId, username, clientId, subjectAccessId);
        if (row == null || !reusableDerived(row, notBefore)) throw err;
      }
      if (minted != null) {
        // The subject read again: a deletion of the subject, or a re-cut of
        // its grant, that ran between the check above and the insert has not
        // seen the new row. Gone: the new row goes too. Re-cut: the new row
        // follows the subject.
        const after = await liveSubjectRow(userId, username, subjectAccessId, subjectClientId);
        if (after == null) {
          await deleteAccessChainRecorded(user, { id: minted.accessId }, { source: 'oauth2', cause: 'subject-session-gone' });
          throw subjectInactive();
        }
        const fresh: DataGrant = {
          id: minted.accessId,
          token: minted.accessToken,
          permissions: canonicalPermissions(withSessionSelfRevoke(subject.permissions ?? [])),
          expires: Math.floor(expiresAt / 1000),
        };
        const expires = await touchDerivedSession(userId, username, fresh, after, expiresAt);
        return { accessId: minted.accessId, accessToken: minted.accessToken, expires, reused: false };
      }
    }
    const expires = await touchDerivedSession(userId, username, row!, subject, expiresAt);
    return { accessId: row!.id, accessToken: row!.token as string, expires, reused: true };
  }

  function isDuplicateSlot (err: unknown): boolean {
    const isDuplicateIndex = (err as { isDuplicateIndex?: unknown } | null)?.isDuplicateIndex;
    return typeof isDuplicateIndex === 'function' && isDuplicateIndex.call(err, 'deviceName') === true;
  }

  // ---------------------------------------------------------------------
  // Token exchange of a shared access. The account a name designates (the
  // platform says which core serves it; this core's users index which
  // account, and whether the name is its username), the access by token in
  // that account (the lookup the data API makes, with its expiry and
  // alias-bound addressing rules), the permission meet on the account's
  // stream tree, and the session: one per (access, caller, resource, scope),
  // bound to the access through `dataGrantId` and marked `accessExchange`.
  // ---------------------------------------------------------------------
  async function resolveSubjectAccount (name: string): Promise<
    { kind: 'local'; userId: string; isCanonical: boolean } | { kind: 'remote'; coreId: string } | null
  > {
    if (typeof name !== 'string' || name.length === 0) return null;
    const platform = await getPlatform();
    if (!platform.isSingleCore) {
      const coreId = await platform.getUserCore(name);
      if (coreId != null && coreId !== platform.coreId) return { kind: 'remote', coreId };
    }
    const resolved = await (await getUsersLocalIndex()).resolveName(name);
    if (resolved == null || typeof resolved.userId !== 'string' || resolved.userId.length === 0) return null;
    return { kind: 'local', userId: resolved.userId, isCanonical: resolved.isCanonical };
  }

  async function readSubjectAccess ({ userId, token, name, isCanonical }: {
    userId: string; token: string; name: string; isCanonical: boolean;
  }): Promise<{
    username: string;
    accessId: string;
    type: string;
    alias: string | null;
    expires: number | null;
    permissions: Array<Record<string, unknown>>;
    markers: string[];
    formerUsernames: string[];
    apiBase: string;
    version: string;
  } | null> {
    const username = await resolveUsername(userId);
    if (username == null || typeof token !== 'string' || token.length === 0) return null;
    const accessesRepository = accessesRepo(storageLayer, 'oauth2.readSubjectAccess');
    const user = { id: userId, username };
    const access = await fromCallback((cb: (e: unknown, r: DataGrant | null) => void) =>
      accessesRepository.findOne(user, { token }, null, cb));
    if (access == null || access.deleted != null || typeof access.type !== 'string') return null;
    const now = Date.now() / 1000;
    if (typeof access.expires === 'number' && access.expires <= now) return null;
    // A token presented at a name it may not be used at is no token here.
    if (!accessMayBeAddressedAs(access, { name, isCanonical })) return null;
    // An access created by another one never outlives it (the data API
    // refuses it once its managing access expired): its expiry is the earlier.
    let expires = typeof access.expires === 'number' ? access.expires : null;
    if (access.type === 'shared' && childClipOn()) {
      // `accesses.childClip: enforce`: the managing access the data API limits
      // it to decides (for one created through an OAuth session, the consent
      // grant, whatever the session's own expiry): refused as the data API
      // refuses it, and never past that access's expiry. The limit itself
      // applies when the permissions are met (`meetWithSubject`).
      const resolution = await resolveSubjectManager(user, access);
      if (resolution.kind === 'expired' || resolution.kind === 'orphan') return null;
      const managerExpires = resolution.kind === 'managed' ? (resolution.manager as unknown as { expires?: unknown }).expires : null;
      if (typeof managerExpires === 'number') expires = expires == null ? managerExpires : Math.min(expires, managerExpires);
    } else {
      const managingBase = typeof access.createdBy === 'string' && access.createdBy !== 'system' ? managingBaseOf(access.createdBy) : null;
      if (access.type === 'shared' && managingBase != null) {
        const managing = await fromCallback((cb: (e: unknown, r: DataGrant | null) => void) =>
          accessesRepository.findOne(user, { id: managingBase }, null, cb));
        if (managing != null && typeof managing.expires === 'number') {
          if (managing.expires <= now) return null;
          expires = expires == null ? managing.expires : Math.min(expires, managing.expires);
        }
      }
    }
    const clientData = access.clientData != null && typeof access.clientData === 'object' ? access.clientData as Record<string, unknown> : {};
    const alias = typeof access.alias === 'string' && access.alias.length > 0 ? access.alias : null;
    return {
      username,
      accessId: parseAccessRef(access.id).base,
      type: access.type,
      alias,
      expires,
      permissions: canonicalPermissions(access.permissions ?? []),
      markers: Object.keys(clientData).filter((k) => clientData[k] != null),
      formerUsernames: await formerUsernamesOf(userId, username),
      // No credential in it; the alias when the access is aliased.
      apiBase: ApiEndpoint.build(alias ?? username, undefined),
      version: accessVersion(access),
    };
  }

  /**
   * What a session minted from a shared access depends on: its permissions
   * (levels included) and its own expiry, as one comparable string (not
   * `modified`: a write that changes neither must not refuse an exchange). A
   * forced streams entry is keyed by its streams, as `samePermissionKeys` does.
   */
  function accessVersion (access: DataGrant): string {
    const keys = canonicalPermissions(access.permissions ?? []).map((p) => comparablePermissionKey(p as Record<string, unknown>)).sort();
    return JSON.stringify({ permissions: keys, expires: typeof access.expires === 'number' ? access.expires : null });
  }

  function managingBaseOf (createdBy: string): string | null {
    try {
      return managingAccessBase(createdBy);
    } catch {
      return null;
    }
  }

  async function meetWithSubject ({ userId, subjectAccessId, held, requested }: {
    userId: string; subjectAccessId: string; held: Array<Record<string, unknown>>; requested: Array<Record<string, unknown>>;
  }): Promise<{ permissions: Array<Record<string, unknown>>; hasReach: boolean }> {
    // The access as the "grant" of a created child: a requested stream below
    // one it holds is kept, its narrower entries below are appended, its
    // forbidden restrictions and its forced streams reach the session.
    const subject = { id: subjectAccessId, type: 'shared', permissions: canonicalPermissions(held) };
    if (!childClipOn()) return await effectiveChildPermissions(userId, subject, canonicalPermissions(requested));
    return await meetWithLimitedSubject(userId, subject, canonicalPermissions(requested));
  }

  /**
   * `meetWithSubject` with `accesses.childClip: enforce`: the access as it is
   * used, limited by its managing access as it is now (a level the managing
   * access no longer holds, its narrower entries, the restrictions it hands
   * down). At mint only: the session lives at most the exchange lifetime at
   * that reach, and an update of the managing access ends it.
   */
  async function meetWithLimitedSubject (userId: string, subject: { id: string; type: string; permissions: Array<Record<string, unknown>> },
    requested: Array<Record<string, unknown>>): Promise<{ permissions: Array<Record<string, unknown>>; hasReach: boolean }> {
    const username = await resolveUsername(userId);
    const row = username == null ? null : await liveSharedAccess({ id: userId, username }, subject.id);
    if (row == null) return { permissions: [], hasReach: false };
    const resolution = await resolveSubjectManager({ id: userId, username: username as string }, row);
    if (resolution.kind === 'expired' || resolution.kind === 'orphan') return { permissions: [], hasReach: false };
    if (resolution.kind !== 'managed') return await effectiveChildPermissions(userId, subject, requested);
    const manager = resolution.manager;
    // The restrictions the managing access hands down, as the subject's own;
    // the default-deny reach only while the managing access holds it.
    const handedDown = INHERITED_RESTRICTION_FEATURES
      .filter((feature) => manager._featureSetting(feature) === 'forbidden')
      .map((feature) => ({ feature, setting: 'forbidden' }));
    const own = subject.permissions.filter((p) => !(p.feature === 'relationshipReach' && !manager.canReachRelationships()));
    const limited = { ...subject, permissions: own.concat(handedDown) };
    const logic = new AccessLogic(userId, limited);
    await logic.loadPermissions();
    logic.attachManagingAccess(manager);
    const met = await effectiveChildPermissions(userId, limited, requested, logic);
    if (met.hasReach) {
      // The forced streams of every managing access up the chain too (the
      // subject's own are already carried): the session reads inside all of
      // them, as the shared access does when used directly (its managing
      // access limited in turn by its own). Then the managing access's
      // narrower entries (mutates `met.permissions`).
      met.permissions = withForcedStreams(met.permissions, ...managingChainPermissions(manager));
      await manager.inheritCarveOuts({ permissions: met.permissions as never });
    }
    return met;
  }

  /**
   * The permissions of `manager` and of each access it is limited by in turn
   * (`getManagingAccess`, attached by the resolver, which follows at most
   * three accesses), nearest first; a loop is followed once.
   */
  function managingChainPermissions (manager: InstanceType<typeof AccessLogic>): Array<Array<Record<string, unknown>>> {
    const out: Array<Array<Record<string, unknown>>> = [];
    const seen = new Set<unknown>();
    for (let m: InstanceType<typeof AccessLogic> | null = manager; m != null && !seen.has(m); m = m.getManagingAccess()) {
      seen.add(m);
      out.push((m.permissions ?? []) as unknown as Array<Record<string, unknown>>);
    }
    return out;
  }

  /** The managing access of a shared access being exchanged (`accesses/managingAccess.ts`). */
  async function resolveSubjectManager (user: { id: string; username: string }, row: DataGrant): Promise<ManagingResolution> {
    return await resolveManagingAccess(user, row as Parameters<typeof resolveManagingAccess>[1],
      { storage: storageLayer as unknown as ManagingAccessStorage, useCache: true });
  }

  /**
   * The live (not deleted, not expired) shared access `accessId`, or null. Its
   * managing access's expiry is not read again here: `accesses.update` refuses
   * to bring a managing access's expiry before its children's, so it cannot
   * move below what `readSubjectAccess` folded in.
   */
  async function liveSharedAccess (user: { id: string; username: string }, accessId: string): Promise<DataGrant | null> {
    const accessesRepository = accessesRepo(storageLayer, 'oauth2.liveSharedAccess');
    const access = await fromCallback((cb: (e: unknown, r: DataGrant | null) => void) =>
      accessesRepository.findOne(user, { id: accessId }, null, cb));
    if (access == null || access.deleted != null || access.type !== 'shared') return null;
    if (typeof access.expires === 'number' && access.expires <= Date.now() / 1000) return null;
    return access;
  }

  /** The slot of a session: one per (access, resource, scope) for a caller. */
  function accessExchangeDevice (subjectAccessId: string, audience: string, grammarTokens: string[]): string {
    const digest = createHash('sha256').update(audience + '\n' + [...grammarTokens].sort().join(' ')).digest('base64url').slice(0, 22);
    return ACCESS_EXCHANGE_DEVICE_PREFIX + subjectAccessId + ':' + digest;
  }

  function isAccessExchangeOf (row: DataGrant | null | undefined, subjectAccessId: string): boolean {
    const oauth = row?.clientData?.oauth;
    return row?.type === 'app' && oauth?.accessExchange === true && oauth.dataGrantId === subjectAccessId;
  }

  async function issueAccessSession ({ userId, username, clientId, subjectAccessId, subjectVersion, audience, grammarTokens, permissions, expiresAt, notBefore, maxSessions, stillMet }: {
    userId: string;
    username: string;
    clientId: string;
    subjectAccessId: string;
    subjectVersion: string;
    audience: string;
    grammarTokens: string[];
    permissions: Array<Record<string, unknown>>;
    expiresAt: number;
    notBefore: number | null;
    maxSessions: number;
    stillMet?: () => Promise<boolean>;
  }): Promise<{ accessId: string; accessToken: string; expires: number; reused: boolean }> {
    const user = { id: userId, username };
    const accessesRepository = accessesRepo(storageLayer, 'oauth2.issueAccessSession');
    // The access must still be at the version the permissions were computed
    // from: a change since (an owner narrowing, a managed one) is refused,
    // and the caller's next exchange is cut to the access as it now stands.
    const atVersion = (access: DataGrant | null): access is DataGrant => access != null && accessVersion(access) === subjectVersion;
    const subject = await liveSharedAccess(user, subjectAccessId);
    if (!atVersion(subject)) throw subjectInactive();
    const deviceName = accessExchangeDevice(subjectAccessId, audience, grammarTokens);
    const find = async (): Promise<DataGrant | null> => {
      const row = await fromCallback((cb: (e: unknown, r: DataGrant | null) => void) =>
        accessesRepository.findOne(user, { type: 'app', name: SESSION_NAME_PREFIX + clientId, deviceName }, null, cb));
      return row != null && row.deleted == null && typeof row.token === 'string' && isAccessExchangeOf(row, subjectAccessId) ? row : null;
    };
    // What the row holds: the session's selfRevoke override re-applied.
    const rowPermissions = withSessionSelfRevoke(permissions);
    let row = await find();
    if (row != null && !reusableDerived(row, notBefore)) {
      // Expired, or made before the caller's revoke epoch: deleted as any
      // session is, which frees the slot.
      await deleteAccessChainRecorded(user, { id: row.id }, { source: 'oauth2', cause: 'access-exchange-replaced' });
      row = null;
    }
    if (row == null) {
      // The live sessions of the access, oldest first.
      const liveSessions = async (): Promise<DataGrant[]> => {
        const all = await fromCallback((cb: (e: unknown, r: DataGrant[] | null) => void) => accessesRepository.find(user, {}, null, cb));
        const now = Date.now() / 1000;
        return (all ?? []).filter((a) => isAccessExchangeOf(a, subjectAccessId) && !(typeof a.expires === 'number' && a.expires <= now))
          .sort((a, b) => ((a.created ?? 0) - (b.created ?? 0)) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
      };
      const tooMany = (): Error => Object.assign(new Error('too many sessions for this access'), { code: 'too-many-sessions' });
      if ((await liveSessions()).length >= maxSessions) throw tooMany();
      const lineage = await lineageOfExchangedAccess(userId, username, subject);
      let minted: { accessId: string; accessToken: string } | null = null;
      try {
        // Read-only, issued for the resource, with the access's alias; the
        // chain is what was minted (no refresh ever re-cuts it).
        minted = await mintAccessDirect({
          userId,
          username,
          clientId,
          permissions: rowPermissions,
          expiresAt,
          dataGrantAccessId: subjectAccessId,
          chainPermissions: permissions,
          lineage,
          alias: subject.alias,
          audience,
          deviceName,
          accessExchange: true,
        });
      } catch (err: unknown) {
        // A concurrent first exchange won the slot: reuse its row.
        if (!isDuplicateSlot(err)) throw err;
        row = await find();
        if (row == null || !reusableDerived(row, notBefore)) throw err;
      }
      if (minted != null) {
        // The access read again: deleted, expired or changed between the check
        // above and the insert, the new session goes (the deletion or the
        // owner's update has not seen it).
        if (!atVersion(await liveSharedAccess(user, subjectAccessId))) {
          await deleteAccessChainRecorded(user, { id: minted.accessId }, { source: 'oauth2', cause: 'subject-access-changed' });
          throw subjectInactive();
        }
        // The permissions computed again: a stream moved between the meet and
        // the insert (the move's end of the account's exchanged sessions
        // listed them before this one existed) leaves the access at its
        // version but changes what it reaches; the new session goes.
        let met: boolean;
        try {
          met = stillMet == null || await stillMet();
        } catch (err: unknown) {
          await deleteAccessChainRecorded(user, { id: minted.accessId }, { source: 'oauth2', cause: 'subject-access-changed' });
          throw err;
        }
        if (!met) {
          await deleteAccessChainRecorded(user, { id: minted.accessId }, { source: 'oauth2', cause: 'stream-moved' });
          throw subjectInactive();
        }
        // Counted again, the new session among them: past the bound, the new
        // session goes, whatever its `created` (stamped before the insert, so
        // not the order of the inserts). Concurrent first exchanges may all
        // refuse themselves; none stays past the bound.
        const live = await liveSessions();
        if (live.length > maxSessions && live.some((a) => a.id === minted!.accessId)) {
          await deleteAccessChainRecorded(user, { id: minted.accessId }, { source: 'oauth2', cause: 'access-exchange-replaced' });
          throw tooMany();
        }
        return { accessId: minted.accessId, accessToken: minted.accessToken, expires: Math.floor(expiresAt / 1000), reused: false };
      }
    }
    // Reused: the permissions of this exchange (the stream tree may have moved
    // since), a later expiry (never an earlier one), and the chain with the
    // permissions (a derived session copies it).
    const expires = await touchDerivedSession(userId, username, row!, { id: subjectAccessId, permissions: rowPermissions }, expiresAt);
    await refreshChain(user, row!, permissions);
    return { accessId: row!.id, accessToken: row!.token as string, expires, reused: true };
  }

  /** The stored `clientData.oauth.chain` of a session brought to `permissions`, when it differs. */
  async function refreshChain (user: { id: string; username: string }, row: DataGrant, permissions: Array<Record<string, unknown>>): Promise<void> {
    const chain = chainOf(permissions);
    const current = Array.isArray(row.clientData?.oauth?.chain) ? row.clientData!.oauth!.chain! : [];
    if (samePermissionKeys(current, chain)) return;
    const clientData = { ...(row.clientData ?? {}), oauth: { ...(row.clientData?.oauth ?? {}), chain } };
    await fromCallback((cb: (e: unknown, r?: unknown) => void) =>
      accessesRepo(storageLayer, 'oauth2.refreshChain').updateOne(user, { id: row.id }, { clientData, modified: Date.now() / 1000 }, cb));
    cache.unsetUserData(user.id);
  }

  // ---------------------------------------------------------------------
  // client_credentials of a registry client bound to one account. The bound
  // account's live registry grant (found by its identity, as a consent finds
  // it), the session's permissions (the meet a refresh uses), and the
  // session: one per (grant, scope), an ordinary session of the grant
  // (`dataGrantId`, its chain, the client's one audience) marked
  // `clientCredentials`, answered again while it has more than `reuseMinMs`
  // left and holds what this issuance computed; replaced otherwise.
  // ---------------------------------------------------------------------
  async function liveRegistryGrantRow (user: { id: string; username: string }, query: Record<string, unknown>): Promise<DataGrant | null> {
    const grant = await fromCallback((cb: (e: unknown, r: DataGrant | null) => void) =>
      accessesRepo(storageLayer, 'oauth2.liveRegistryGrantRow').findOne(user, query, null, cb));
    if (grant == null || grant.deleted != null || grant.type !== 'app') return null;
    if (typeof grant.expires === 'number' && grant.expires <= Date.now() / 1000) return null;
    return grant;
  }

  async function readBoundGrant ({ userId, username, clientId }: { userId: string; username: string; clientId: string }): Promise<{
    grantId: string;
    username: string;
    created: number;
    permissions: Array<Record<string, unknown>>;
    subject: string;
    aliased: boolean;
    grantState?: unknown;
    version: string;
  } | null> {
    const grant = await liveRegistryGrantRow({ id: userId, username },
      { type: 'app', name: REGISTRY_GRANT_PREFIX + clientId, deviceName: REGISTRY_GRANT_DEVICE });
    if (grant == null) return null;
    return {
      grantId: parseAccessRef(grant.id).base,
      username,
      created: typeof grant.created === 'number' ? grant.created : 0,
      permissions: canonicalPermissions(grant.permissions ?? []),
      ...grantSubject(grant, userId),
      version: accessVersion(grant),
    };
  }

  async function meetWithGrant ({ userId, grant, requested }: {
    userId: string; grant: { grantId: string; permissions: Array<Record<string, unknown>> }; requested: Array<Record<string, unknown>>;
  }): Promise<{ permissions: Array<Record<string, unknown>>; hasReach: boolean }> {
    return await effectiveSessionPermissions(userId,
      { id: grant.grantId, type: 'app', permissions: canonicalPermissions(grant.permissions) }, canonicalPermissions(requested));
  }

  /** The slot of a session: one per (grant, scope) for the client. */
  function boundSessionDevice (grantId: string, grammarTokens: string[]): string {
    const digest = createHash('sha256').update([...grammarTokens].sort().join(' ')).digest('base64url').slice(0, 22);
    return CLIENT_CREDENTIALS_DEVICE_PREFIX + grantId + ':' + digest;
  }

  function isBoundSessionOf (row: DataGrant | null | undefined, grantId: string): boolean {
    const oauth = row?.clientData?.oauth;
    return row?.type === 'app' && oauth?.clientCredentials === true && oauth.dataGrantId === grantId;
  }

  async function issueBoundSession ({ userId, username, clientId, grantId, grantVersion, audience, grammarTokens, chain, permissions, expiresAt, notBefore, reuseMinMs, maxSessions }: {
    userId: string;
    username: string;
    clientId: string;
    grantId: string;
    grantVersion: string;
    audience: string;
    grammarTokens: string[];
    chain: Array<Record<string, unknown>>;
    permissions: Array<Record<string, unknown>>;
    expiresAt: number;
    notBefore: number | null;
    reuseMinMs: number;
    maxSessions: number;
  }): Promise<{ accessId: string; accessToken: string; expires: number; reused: boolean }> {
    const user = { id: userId, username };
    const accessesRepository = accessesRepo(storageLayer, 'oauth2.issueBoundSession');
    // The grant must still be at the version the permissions were computed
    // from: a change since (an owner narrowing, a re-consent) is refused, and
    // the client's next request is cut to the grant as it now stands.
    const atVersion = (grant: DataGrant | null): grant is DataGrant => grant != null && accessVersion(grant) === grantVersion;
    const grant = await liveRegistryGrantRow(user, { id: grantId });
    if (!atVersion(grant)) throw grantInactive();
    // The scope's slot: every row of it carries this device name plus a
    // generation, so a row short of time runs to its own expiry while the
    // next one is minted beside it.
    const slot = boundSessionDevice(grantId, grammarTokens);
    const slotOf = (row: DataGrant): string | null => {
      const name = typeof row.deviceName === 'string' ? row.deviceName : '';
      const end = name.lastIndexOf(':');
      return end > 0 ? name.slice(0, end) : null;
    };
    const byAge = (a: DataGrant, b: DataGrant): number => ((a.created ?? 0) - (b.created ?? 0)) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
    // The rows of this grant type under the grant, oldest first (expired ones included).
    const rowsOfGrant = async (): Promise<DataGrant[]> => {
      const all = await fromCallback((cb: (e: unknown, r: DataGrant[] | null) => void) => accessesRepository.find(user, {}, null, cb));
      return (all ?? []).filter((a) => a.deleted == null && typeof a.token === 'string' && a.name === SESSION_NAME_PREFIX + clientId && isBoundSessionOf(a, grantId))
        .sort(byAge);
    };
    const live = (row: DataGrant): boolean => typeof row.expires === 'number' && row.expires * 1000 > Date.now();
    // What the row holds: the session's selfRevoke override re-applied.
    const rowPermissions = withSessionSelfRevoke(permissions);
    // Made after the client's revoke epoch and holding what was just computed:
    // a row that is not (a narrowed grant, a revoked registration) is deleted.
    const current = (row: DataGrant): boolean =>
      (notBefore == null || (typeof row.created === 'number' && !issuedBeforeClientRevoke(row.created * 1000, notBefore))) &&
      samePermissionKeys(row.permissions ?? [], canonicalPermissions(rowPermissions));
    // Answered again: current, with more than `reuseMinMs` left (the expiry is not moved).
    const reusable = (row: DataGrant): boolean => live(row) && current(row) && (row.expires as number) * 1000 - Date.now() > reuseMinMs;
    const answer = (row: DataGrant, reused: boolean) => ({ accessId: row.id, accessToken: row.token as string, expires: row.expires as number, reused });
    const inSlot = (await rowsOfGrant()).filter((r) => slotOf(r) === slot);
    const found = inSlot.find(reusable);
    if (found != null) return answer(found, true);
    // Expired, or no longer current: deleted as any session is. A current
    // row short of time is left to its expiry (its holder was told it lives
    // until then).
    for (const r of inSlot.filter((x) => !live(x) || !current(x))) {
      await deleteAccessChainRecorded(user, { id: r.id }, { source: 'oauth2', cause: 'client-credentials-replaced' });
    }
    // The bound: at most `maxSessions` scopes with a live row per grant (a
    // scope may hold two rows while one runs out), oldest slot first.
    const liveSlots = async (): Promise<string[]> => {
      const slots: string[] = [];
      for (const r of (await rowsOfGrant()).filter(live)) {
        const s = slotOf(r);
        if (s != null && !slots.includes(s)) slots.push(s);
      }
      return slots;
    };
    const tooMany = (): Error => Object.assign(new Error('too many sessions for this client'), { code: 'too-many-sessions' });
    const before = await liveSlots();
    if (!before.includes(slot) && before.length >= maxSessions) throw tooMany();
    // Issued for the client's one resource server, with the grant's alias;
    // the chain is what the scope asked (a change of the grant re-cuts it).
    const minted = await mintAccessDirect({
      userId,
      username,
      clientId,
      permissions: rowPermissions,
      expiresAt,
      dataGrantAccessId: grantId,
      chainPermissions: chain,
      // A client bound to one account is a registry client.
      lineage: 'registry',
      alias: grant.alias,
      audience,
      deviceName: slot + ':' + cuid(),
      clientCredentials: true,
    });
    // The grant read again: deleted or changed between the check above and
    // the insert, the new session goes (the deletion or the owner's update
    // has not seen it).
    if (!atVersion(await liveRegistryGrantRow(user, { id: grantId }))) {
      await deleteAccessChainRecorded(user, { id: minted.accessId }, { source: 'oauth2', cause: 'grant-changed' });
      throw grantInactive();
    }
    const after = await rowsOfGrant();
    // Of concurrent first requests of the same scope, the oldest reusable
    // row is answered to all; the others' rows go.
    const winner = after.filter((r) => slotOf(r) === slot).find(reusable);
    if (winner != null && winner.id !== minted.accessId) {
      await deleteAccessChainRecorded(user, { id: minted.accessId }, { source: 'oauth2', cause: 'client-credentials-replaced' });
      return answer(winner, true);
    }
    // Counted again: of concurrent first requests of other scopes, the
    // scopes past the bound (the newest) go.
    if ((await liveSlots()).indexOf(slot) >= maxSessions) {
      await deleteAccessChainRecorded(user, { id: minted.accessId }, { source: 'oauth2', cause: 'client-credentials-replaced' });
      throw tooMany();
    }
    return { accessId: minted.accessId, accessToken: minted.accessToken, expires: Math.floor(expiresAt / 1000), reused: false };
  }

  function grantInactive (): Error {
    return Object.assign(new Error('the grant is no longer live, or changed'), { code: 'grant-inactive' });
  }

  async function mintClientAccess ({ userId, username, clientId, expiresAt }: {
    userId: string; username: string; clientId: string; scope: string[]; expiresAt: number;
  }): Promise<{ accessId: string; accessToken: string; apiEndpoint: string }> {
    // SECURITY POSTURE (by design, not a scope leak): client_credentials
    // acts as the app ITSELF on the app's OWN account (the client row's `accountUserId`),
    // which the app already fully controls by owning it. The minted access is
    // therefore `*/manage` on that one account: NOT an end-user's data and
    // NOT cross-account. The `scope` argument is DELIBERATELY ignored here:
    // for this grant the registered scope tokens are opaque advertisement
    // labels (subset-checked in the grant handler), they do NOT restrict the
    // minted authority. Operators who need a sandboxed server-to-server token
    // (least privilege below the account owner) should provision a separate,
    // narrowly-scoped account rather than expect `scope` to constrain this
    // grant.
    return mintAccessDirect({
      userId,
      username,
      clientId,
      permissions: [{ streamId: '*', level: 'manage' }],
      expiresAt,
    });
  }

  return {
    readDataGrantHead,
    sessionClientData,
    mintAccessDirect,
    setGrantOf,
    setGrantClient,
    setGrantState,
    resolveAccountUserId,
    resolveAccountName,
    resolveUsername,
    addressAliasesOf,
    consentAddressAliasesOf,
    mintRefreshedAccess,
    resolveGrantSubject,
    bindAccessDpop,
    resolveAccess,
    revokeAccessLocal,
    retireSession,
    storedSessionPermissions,
    findOAuthSessionAccess,
    grantSubject,
    mintClientAccess,
    readSubjectSession,
    issueDerivedSession,
    resolveSubjectAccount,
    readSubjectAccess,
    meetWithSubject,
    issueAccessSession,
    readBoundGrant,
    meetWithGrant,
    issueBoundSession,
  };
}
