/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * OAuth2: token exchange (RFC 8693) of a shared access.
 *
 * A registry client registered with `canExchangeAccess` (confidential, with
 * an audience list) presents the token of a plain shared access
 * (`subject_token_type=urn:pryv:params:oauth:token-type:access`), the name the
 * access is used at (`subject_account`: the username, or the access's alias),
 * one of its own audiences (`resource`) and a scope in the installed grammar,
 * and gets a read-only session of the same account issued for that resource:
 * what the scope and the access both cover, through the stream tree, at
 * `read` at most (`create-only` gives nothing), no feature allowed
 * (`webhooks`, `secretSharing`, `accessCreation` always forbidden), for at
 * most the client's `accessExchangeTTL` and never past the access's expiry.
 * The session is bound to the access as an OAuth session is bound to its
 * consent grant (`clientData.oauth.dataGrantId`, marked `accessExchange`):
 * deleting the access, its expiry, or an owner update of its permissions or
 * expiry ends it. One session per (access, resource, scope), reused while it
 * lives; at most `MAX_SESSIONS_PER_ACCESS` live per access.
 *
 * Checks, in order (nothing is written before the last step): the caller's
 * authentication (done before this branch), its role and status, the request
 * shape, `resource` against the caller's audiences (`invalid_target`, before
 * any account lookup), `subject_account` through the platform (unknown:
 * `invalid_grant`; another core: 421 `wrong_core`), then on the home core the
 * access by token in that account, live and used at that name (one answer
 * for every failure: `invalid_grant`), the account's suspension, the kind of
 * the access (a shared access carrying no server-owned marker; an alias for a
 * pairwise caller), a per-user `resource` against the account's names, the
 * caller's revoke epoch at the leader, the scope (`invalid_scope`), the
 * permissions left (`invalid_scope` when none), the lifetime left
 * (`invalid_grant` under two seconds), the response parts (hooks), then the
 * session, its index row, the audit and the answer.
 */

import type { PlatformDB } from '../../../../storages/interfaces/platformStorage/PlatformDB.ts';
import type { ExtPermission } from '../extension.ts';
import type { OAuthClient } from '../storage.ts';
import * as storage from '../storage.ts';
import { audit } from '../audit.ts';
import { isRegistryClient, clientUnavailable } from '../clientRegistry.ts';
import { issuerFromConfig } from '../issuer.ts';
import { prepareRegistryResponse } from '../responseHooks.ts';
import type { RegistryResponseParts } from '../responseHooks.ts';
import { matchAudience, withinResourceCap } from '../resourceIndicator.ts';
import type { AudienceMatch } from '../resourceIndicator.ts';
import type { PlatformRoutedLabel } from '../audienceAccount.ts';
import { AUDIENCE_ACCOUNT_MISMATCH, labelNamesAccount } from '../audienceAccount.ts';
import { accessExchangeTTL } from '../clientLifetimes.ts';
import { resolveRequestedScope, CORE_SCOPE_TOKENS } from '../scopeGrammar.ts';
import { indexSession } from '../sessionIndex.ts';
import { logServerError } from '../serverLog.ts';
import { SUBJECT_BINDING_ACCOUNT_RE } from '../launchState.ts';
import { ACCESS_TOKEN_TYPE } from './exchangeCaller.ts';
import type { ExchangeCaller } from './exchangeCaller.ts';

/** The subject token type of this branch: the token of a shared access. */
export const ACCESS_SUBJECT_TOKEN_TYPE = 'urn:pryv:params:oauth:token-type:access';

/** Live sessions one shared access may back (all callers, resources and scopes together). */
export const MAX_SESSIONS_PER_ACCESS = 16;

/** Features a session minted here never holds, whatever the caller's registration. */
export const ACCESS_EXCHANGE_FORBIDDEN_FEATURES: readonly string[] = Object.freeze(['webhooks', 'secretSharing', 'accessCreation']);

/**
 * The `clientData` keys a server component owns on an access: a shared access
 * carrying any of them follows its own lifecycle and lineage rules, which
 * this path does not, so it is not exchanged.
 */
export const SERVER_OWNED_MARKERS: readonly string[] = Object.freeze(['oauth', 'cmc', 'delegation', 'managedStorage', 'dpop']);

/** Shortest lifetime issued, in milliseconds (`expires_in` is at least 1). */
const MIN_LIFETIME_MS = 2000;

/** Where `subject_account` lives: this core (its account and how it was named), another core, or nowhere (null). */
export type SubjectAccount =
  | { kind: 'local'; userId: string; isCanonical: boolean }
  | { kind: 'remote'; coreId: string };

export type ResolveSubjectAccount = (name: string) => Promise<SubjectAccount | null>;

/** The shared access as its home core sees it. */
export type SubjectAccess = {
  username: string;
  /** The access's base id. */
  accessId: string;
  type: string;
  alias: string | null;
  /** Seconds; the earlier of its own expiry and its managing access's, null when neither has one. */
  expires: number | null;
  /** Its stream and feature permissions, as stored. */
  permissions: ExtPermission[];
  /** The server-owned `clientData` keys it carries (see `SERVER_OWNED_MARKERS`). */
  markers: string[];
  /** The account's former usernames it still holds (a per-user `resource` may name one). */
  formerUsernames?: string[];
  /** The account's API base URL, no credential in it (the alias when aliased). */
  apiBase: string;
  /**
   * The version of the access this view was read at (opaque: its permissions
   * and own expiry). The session is minted only while the access is still at
   * it, so a change made meanwhile never leaves a session wider than the access.
   */
  version: string;
};

/**
 * The access a token names in an account, null when there is none live (not
 * found, deleted, expired, its managing access expired) or when it may not
 * be used at `name` (alias-bound addressing, as at the data API).
 */
export type ReadSubjectAccess = (params: { userId: string; token: string; name: string; isCanonical: boolean }) => Promise<SubjectAccess | null>;

/**
 * The tree-aware meet of `requested` with `held` (the access's permissions,
 * capped at `read`) on the account's stream tree. `hasReach` is false when no
 * stream is left above `none`.
 */
export type MeetWithSubject = (params: {
  userId: string; subjectAccessId: string; held: ExtPermission[]; requested: ExtPermission[];
}) => Promise<{ permissions: ExtPermission[]; hasReach: boolean }>;

/**
 * Find or mint the session of (access, resource, scope) for the caller: a
 * live one, created after `notBefore`, is reused (its expiry moved forward,
 * never earlier); an expired one, or one created at or before `notBefore`,
 * is replaced. Throws with `code: 'subject-inactive'` when the access is gone,
 * or no longer at `subjectVersion` (before or right after the insert),
 * `code: 'too-many-sessions'` when it already backs `maxSessions` live
 * sessions (counted again after the insert).
 */
export type IssueAccessSession = (params: {
  userId: string;
  username: string;
  clientId: string;
  subjectAccessId: string;
  /** The access's version the permissions were computed from (`SubjectAccess.version`). */
  subjectVersion: string;
  audience: string;
  grammarTokens: string[];
  /** The session's permissions (without the session's own selfRevoke). */
  permissions: ExtPermission[];
  /** Upper bound of the expiry (ms since epoch). */
  expiresAt: number;
  notBefore: number | null;
  maxSessions: number;
  /**
   * Called on a first mint, right after the insert: false when the
   * permissions computed again now differ from `permissions` (a stream moved
   * between the meet and the insert, which changes what the access reaches
   * without changing its version). The new session is then deleted
   * (`subject-inactive`); a throw deletes it too.
   */
  stillMet?: () => Promise<boolean>;
}) => Promise<{ accessId: string; accessToken: string; expires: number; reused: boolean }>;

export type AccessExchangeDeps = {
  config: { get (key: string): unknown };
  platform: PlatformDB;
  resolveSubjectAccount: ResolveSubjectAccount;
  readSubjectAccess: ReadSubjectAccess;
  meetWithSubject: MeetWithSubject;
  issueAccessSession: IssueAccessSession;
  coreUrlFor?: (coreId: string) => string | null | Promise<string | null>;
  isPlatformRoutedLabel?: PlatformRoutedLabel;
  isAccountSuspended?: (userId: string) => Promise<boolean>;
};

export type AccessExchangeParams = {
  subject_token?: unknown;
  subject_account?: unknown;
  requested_token_type?: unknown;
  actor_token?: unknown;
  actor_token_type?: unknown;
  scope?: unknown;
  resource?: unknown;
  audience?: unknown;
  subject_token_resource?: unknown;
};

type Refusal = { ok: false; status: number; error: string; description?: string; extra?: Record<string, unknown> };
type Outcome = { ok: true; body: Record<string, unknown> } | Refusal;

const NOT_ACTIVE = 'subject token is not active';
const NOT_EXCHANGEABLE = 'this access cannot be exchanged';
const FAILED = 'failed to issue the token';

export async function handleAccessExchange (deps: AccessExchangeDeps, params: AccessExchangeParams, authenticated: ExchangeCaller): Promise<Outcome> {
  const { clientId, atLeader, callerFromLeader } = authenticated;
  let caller: OAuthClient = authenticated.caller;
  // Never the token nor the account name.
  const refuse = async (reason: string, refusal: Refusal): Promise<Refusal> => {
    await audit('oauth.token.access_exchange_refused', { clientId, reason });
    return refusal;
  };
  const inactive = (reason: string): Promise<Refusal> =>
    refuse(reason, { ok: false, status: 400, error: 'invalid_grant', description: NOT_ACTIVE });

  // 2. The caller's role and status (not its regions, as for the other exchange).
  const entitlement = notEntitled(caller);
  if (entitlement != null) return await refuse('not-entitled', entitlement);

  // 3. The request.
  const shape = requestShapeRefusal(params);
  if (shape != null) return await refuse('request-shape', shape);
  const token = params.subject_token as string;
  const name = (params.subject_account as string).toLowerCase();
  const resource = params.resource as string;
  const scope = params.scope as string;

  // 4. The target: one of the caller's own audiences, before any account is
  //    looked up (a confused deputy learns nothing about the account).
  const audienceOf = (client: OAuthClient): AudienceMatch | null => {
    const list = client.allowedAudiences ?? [];
    return withinResourceCap(resource, list) ? matchAudience(resource, list) : null;
  };
  const foreign: Refusal = { ok: false, status: 400, error: 'invalid_target', description: 'the requested resource is not one this client is registered for' };
  let matched = audienceOf(caller);
  if (matched == null) return await refuse('foreign-audience', foreign);

  // 5. The account the name designates, through the platform.
  let account: SubjectAccount | null;
  try {
    account = await deps.resolveSubjectAccount(name);
  } catch (err: unknown) {
    logServerError('access exchange: subject account lookup failed', err);
    return { ok: false, status: 500, error: 'server_error', description: FAILED };
  }
  if (account == null) return await inactive('subject-inactive');
  if (account.kind === 'remote') {
    if (typeof deps.coreUrlFor !== 'function') return await inactive('wrong-core');
    const coreUrl = await deps.coreUrlFor(account.coreId);
    return await refuse('wrong-core', { ok: false, status: 421, error: 'wrong_core', extra: coreUrl != null ? { coreUrl } : {} });
  }
  const userId = account.userId;

  // 6. The access on its home core: live and used at that name.
  let subject: SubjectAccess | null;
  try {
    subject = await deps.readSubjectAccess({ userId, token, name, isCanonical: account.isCanonical });
  } catch (err: unknown) {
    logServerError('access exchange: subject access read failed', err);
    return { ok: false, status: 500, error: 'server_error', description: FAILED };
  }
  if (subject == null) return await inactive('subject-inactive');

  // 7. A suspended account.
  if (deps.isAccountSuspended != null && await deps.isAccountSuspended(userId)) return await inactive('account-suspended');

  // 8. The kind of access, then the per-user resource against the account.
  if (subject.type !== 'shared' || subject.markers.some((m) => SERVER_OWNED_MARKERS.includes(m))) {
    return await refuse('subject-kind', { ok: false, status: 400, error: 'invalid_grant', description: NOT_EXCHANGEABLE });
  }
  const aliased = typeof subject.alias === 'string' && subject.alias.length > 0;
  if (caller.subjectType === 'pairwise' && !aliased) {
    return await refuse('subject-not-aliased', { ok: false, status: 400, error: 'invalid_grant', description: NOT_EXCHANGEABLE });
  }
  // The names a per-user `resource` may name: those the access is used at.
  // An aliased access: its alias only (its holder knows the account by that
  // name alone; accepting the username would let it confirm a guess). A plain
  // one: the username and the former usernames the account still holds.
  const names = aliased
    ? { username: subject.alias as string }
    : { username: subject.username, formerUsernames: subject.formerUsernames ?? [] };
  if (matched.label != null && !labelNamesAccount(matched.label, names, deps.isPlatformRoutedLabel)) {
    return await inactive(AUDIENCE_ACCOUNT_MISMATCH);
  }

  // 9. The caller's revoke epoch, read at the leader; a caller ever revoked
  //    is decided on its row as the leader holds it (its role, audiences and
  //    lifetimes from here on).
  const notBefore = await storage.getRevokedAt(deps.platform, clientId);
  if (notBefore != null && !callerFromLeader) {
    const leader = await atLeader(caller);
    if (leader.row == null) return { ok: false, status: 401, error: 'invalid_client', description: 'client authentication failed' };
    const current = leader.row;
    const currentEntitlement = notEntitled(current);
    if (currentEntitlement != null) return await refuse('not-entitled', currentEntitlement);
    const currentMatch = audienceOf(current);
    if (currentMatch == null) return await refuse('foreign-audience', foreign);
    if (currentMatch.label != null && !labelNamesAccount(currentMatch.label, names, deps.isPlatformRoutedLabel)) {
      return await inactive(AUDIENCE_ACCOUNT_MISMATCH);
    }
    if (current.subjectType === 'pairwise' && !aliased) {
      return await refuse('subject-not-aliased', { ok: false, status: 400, error: 'invalid_grant', description: NOT_EXCHANGEABLE });
    }
    caller = current;
    matched = currentMatch;
  }

  // 10. The scope, in the caller's grammar, within its registered scope.
  const resolved = resolveRequestedScope(caller, scope);
  if (!resolved.ok) return await refuse('scope-refused', { ok: false, status: 400, error: 'invalid_scope', description: resolved.description });

  // 11. The permissions: what the scope asks, at `read`, met with what the
  //     access holds (capped at `read`, `create-only` a mask) through the
  //     stream tree; then the features no such session holds.
  const meetParams = {
    userId,
    subjectAccessId: subject.accessId,
    held: heldPermissions(subject.permissions),
    requested: requestedPermissions(resolved.offer.permissions),
  };
  let met: { permissions: ExtPermission[]; hasReach: boolean };
  try {
    met = await deps.meetWithSubject(meetParams);
  } catch (err: unknown) {
    logServerError('access exchange: permissions could not be computed', err);
    return { ok: false, status: 500, error: 'server_error', description: FAILED };
  }
  if (!met.hasReach) {
    return await refuse('no-reach', { ok: false, status: 400, error: 'invalid_scope', description: 'the requested scope and this access have no stream in common' });
  }
  const minted = withForbiddenFeatures(met.permissions);

  // 12. The lifetime: the caller's exchange lifetime, never past the access's expiry.
  const now = Date.now();
  const bound = now + accessExchangeTTL(deps.config, caller) * 1000;
  const expiresAt = subject.expires != null ? Math.min(subject.expires * 1000, bound) : bound;
  if (expiresAt - now < MIN_LIFETIME_MS) return await inactive('subject-inactive');

  // 13. The response parts (hooks included), before anything is written.
  const audience = matched.audience;
  const subjectId = aliased ? subject.alias as string : userId;
  const issuer = issuerFromConfig(deps.config);
  let parts: RegistryResponseParts;
  try {
    parts = await prepareRegistryResponse({
      client: caller,
      grantType: 'access-exchange',
      issuer,
      config: deps.config,
      coreTokens: [],
      grammarTokens: resolved.grammarTokens,
      permissions: minted,
      subject: subjectId,
      aliased,
      audience,
    });
  } catch (err: unknown) {
    logServerError('access exchange: registry token response failed', err);
    return { ok: false, status: 500, error: 'server_error', description: FAILED };
  }

  // 14. The session (found or minted), its index row, the audit, the answer.
  let issued: { accessId: string; accessToken: string; expires: number; reused: boolean };
  try {
    issued = await deps.issueAccessSession({
      userId,
      username: subject.username,
      clientId,
      subjectAccessId: subject.accessId,
      subjectVersion: subject.version,
      audience,
      grammarTokens: resolved.grammarTokens,
      permissions: minted,
      expiresAt,
      notBefore,
      maxSessions: MAX_SESSIONS_PER_ACCESS,
      // The meet computed again after a first insert: a stream move whose
      // end of sessions listed them before this one existed leaves it cut on
      // the tree before the move otherwise.
      stillMet: async () => {
        const again = await deps.meetWithSubject(meetParams);
        return again.hasReach && permissionSetKey(withForbiddenFeatures(again.permissions)) === permissionSetKey(minted);
      },
    });
  } catch (err: unknown) {
    const code = (err as { code?: string } | null)?.code;
    if (code === 'subject-inactive') return await inactive('subject-inactive');
    if (code === 'too-many-sessions') {
      return await refuse('too-many-sessions', { ok: false, status: 400, error: 'invalid_request', description: 'too many sessions for this access' });
    }
    logServerError('access exchange: session failed', err);
    return { ok: false, status: 500, error: 'server_error', description: FAILED };
  }
  const coreId = String(deps.config.get('core:id') ?? 'single');
  // Written at every exchange: its lifetime follows the session's.
  await indexSession(deps.platform, issued.accessToken, {
    userId,
    accessId: issued.accessId,
    clientId,
    coreId,
    expiresAt: issued.expires * 1000,
    dataGrantAccessId: subject.accessId,
    coreTokens: [],
    grammarTokens: resolved.grammarTokens,
    audience,
  });
  // A per-user resource names the account: the audit row records the
  // caller's list entry it matched (the `{username}` template) instead.
  const auditedAudience = matched.label == null
    ? audience
    : ((caller.allowedAudiences ?? []).find((e) => matchAudience(resource, [e])?.label != null) ?? null);
  await audit('oauth.token.access_exchanged', {
    clientId,
    userId,
    subjectAccessId: subject.accessId,
    accessId: issued.accessId,
    ...(auditedAudience != null ? { audience: auditedAudience } : {}),
    grantedScope: parts.scopeTokens,
    reused: issued.reused,
  });
  // Core members last: a static extra cannot replace them.
  return {
    ok: true,
    body: {
      ...parts.extra,
      access_token: issued.accessToken,
      issued_token_type: ACCESS_TOKEN_TYPE,
      token_type: 'Bearer',
      expires_in: Math.max(1, Math.floor(issued.expires - Date.now() / 1000)),
      scope: parts.scopeTokens.join(' '),
      api_base: subject.apiBase,
    },
  };
}

/** Why `client` may not exchange a shared access (its role, its status), or null. */
function notEntitled (client: OAuthClient): Refusal | null {
  if (!isRegistryClient(client) || client.canExchangeAccess !== true) {
    return { ok: false, status: 400, error: 'unauthorized_client', description: 'client is not registered for access exchange' };
  }
  const unavailable = clientUnavailable(client, null);
  if (unavailable != null) return { ok: false, status: 400, error: 'unauthorized_client', description: unavailable.description };
  return null;
}

/** The request parameters this branch accepts, or the refusal. */
function requestShapeRefusal (params: AccessExchangeParams): Refusal | null {
  const invalid = (description: string): Refusal => ({ ok: false, status: 400, error: 'invalid_request', description });
  if (params.actor_token != null || params.actor_token_type != null) return invalid('actor tokens are not supported');
  if (params.audience != null) return invalid('audience is not supported on this exchange: name the target with resource');
  if (params.subject_token_resource != null) return invalid('subject_token_resource is not supported on this exchange');
  if (typeof params.subject_token !== 'string' || params.subject_token === '') return invalid('subject_token is required');
  if (typeof params.subject_account !== 'string' || params.subject_account === '') return invalid('subject_account is required');
  if (!SUBJECT_BINDING_ACCOUNT_RE.test(params.subject_account)) return invalid('subject_account is not an account name');
  if (params.requested_token_type != null && params.requested_token_type !== ACCESS_TOKEN_TYPE) {
    return invalid('requested_token_type must be ' + ACCESS_TOKEN_TYPE);
  }
  if (Array.isArray(params.resource)) return { ok: false, status: 400, error: 'invalid_target', description: 'one resource per request' };
  if (params.resource != null && typeof params.resource !== 'string') return invalid('resource must be a string');
  if (typeof params.resource !== 'string' || params.resource === '') return invalid('resource is required');
  if (params.scope != null && typeof params.scope !== 'string') return invalid('scope must be a string');
  const tokens = typeof params.scope === 'string' ? params.scope.split(/\s+/).filter((t) => t !== '') : [];
  if (tokens.length === 0) return { ok: false, status: 400, error: 'invalid_scope', description: 'scope is required' };
  const core = tokens.filter((t) => CORE_SCOPE_TOKENS.includes(t));
  if (core.length > 0) return { ok: false, status: 400, error: 'invalid_scope', description: core.join(', ') + ' is not available on this exchange' };
  return null;
}

/** Stream levels that can read: capped at `read` in what an exchanged session may hold. */
const READING_LEVELS = ['read', 'contribute', 'manage'];

/**
 * What the access holds, as the ceiling of the session: each stream level
 * capped at `read`; `none` kept (a mask); `create-only` (which cannot read)
 * and any other level turned into a `none` mask, so the stream tree never
 * lends it a parent's reach. Feature entries kept as they are, the forced
 * streams of an access migrated from v1 (or of one created by such an access)
 * included: the session reads inside them too.
 */
export function heldPermissions (permissions: ExtPermission[]): ExtPermission[] {
  const out: ExtPermission[] = [];
  for (const p of permissions ?? []) {
    if (typeof p?.streamId === 'string') {
      out.push({ streamId: p.streamId, level: READING_LEVELS.includes(p.level as string) ? 'read' : 'none' });
    } else if (p?.feature === 'forcedStreams' && Array.isArray(p.streams)) {
      out.push({ feature: 'forcedStreams', streams: p.streams.filter((s: unknown) => typeof s === 'string') });
    } else if (typeof p?.feature === 'string' && typeof p.setting === 'string') {
      out.push({ feature: p.feature, setting: p.setting });
    }
  }
  return out;
}

/**
 * What the scope asks, as a request to meet: each stream it may read at
 * `read`; a level that cannot read (`create-only`, `none`, any other) as a
 * `none` mask, so a write-only scope never mints reach; no feature allowed
 * (a `forbidden` one kept).
 */
export function requestedPermissions (permissions: ExtPermission[]): ExtPermission[] {
  const out: ExtPermission[] = [];
  for (const p of permissions ?? []) {
    if (typeof p?.streamId === 'string') {
      out.push({ streamId: p.streamId, level: READING_LEVELS.includes(p.level as string) ? 'read' : 'none' });
    } else if (typeof p?.feature === 'string' && p.setting === 'forbidden') {
      out.push({ feature: p.feature, setting: 'forbidden' });
    }
  }
  return out;
}

/** `permissions` with `ACCESS_EXCHANGE_FORBIDDEN_FEATURES` forbidden (and no other entry for them). */
export function withForbiddenFeatures (permissions: ExtPermission[]): ExtPermission[] {
  return permissions
    .filter((p) => !(typeof p.feature === 'string' && ACCESS_EXCHANGE_FORBIDDEN_FEATURES.includes(p.feature)))
    .concat(ACCESS_EXCHANGE_FORBIDDEN_FEATURES.map((feature) => ({ feature, setting: 'forbidden' })));
}

/** A key equal for two permission lists holding the same entries, in any order (an entry's keys in any order). */
export function permissionSetKey (permissions: ExtPermission[]): string {
  const canonical = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(canonical);
    if (v != null && typeof v === 'object') {
      return Object.keys(v as Record<string, unknown>).sort().map((k) => [k, canonical((v as Record<string, unknown>)[k])]);
    }
    return v;
  };
  return (permissions ?? []).map((p) => JSON.stringify(canonical(p))).sort().join('\n');
}
