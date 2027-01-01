/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import type { Request, Response, NextFunction, RequestHandler } from 'express';
import { factory as errors } from 'errors';
import isAdminKey from './isAdminKey.ts';
import { PERMISSIONS, STEP_UP_PERMISSIONS } from 'business/src/admin/permissions.ts';
import type { AdminPermission } from 'business/src/admin/permissions.ts';
import { resolveAdminSession, readSetupSession, isStepUpFresh } from 'business/src/admin/sessions.ts';
import type { AdminSession, SetupSession } from 'business/src/admin/sessions.ts';
import type { RoleRow, DeniedPermission } from 'business/src/admin/roles.ts';
import { coreContext } from 'business/src/admin/scopes.ts';
import { readLocalPolicy } from 'business/src/admin/localPolicy.ts';
import { readSetupState } from 'business/src/admin/setupState.ts';
import { readAdminConfig, portalUrl } from 'business/src/admin/config.ts';
import { hashToken } from 'business/src/admin/codes.ts';
import { resolveScriptToken } from 'business/src/admin/tokens.ts';
import type { AdminStore } from 'business/src/admin/store.ts';
import { readPeerAuth, verifyPeerCall, isPeerAuthorization, hostOfUrl } from 'business/src/auth/peerSignature.ts';

/**
 * The authentication gate of the `/system/*` routes.
 *
 * A request authenticates with one of:
 * - the admin key (`Authorization: <auth.adminAccessKey>`), subject to
 *   `auth.adminAccessKeyScope` (`break-glass`: only the routes marked so);
 * - an administrator session (`Authorization: AdminSession <token>`), once
 *   setup is finished: its account's role row gives the permissions on this
 *   core (the grants whose scope covers this core, under this core's
 *   `admin.localPolicy`), checked against the route's; a step-up permission
 *   also needs a recent second factor;
 * - a setup session (`Authorization: SetupSession <token>`), while setup is
 *   pending, on the routes that accept one;
 * - a signed core-to-core call (`Authorization: CorePeer ...`, see
 *   `business/src/auth/peerSignature.ts`), on the routes that accept `peer`:
 *   it holds that route's permission only. With `cluster.peerAuth:
 *   signed-only` the admin key is refused on those routes;
 * - a script token (`Authorization: AdminToken pryv-adm-...`, see
 *   `business/src/admin/tokens.ts`), on the routes that accept `token`, on a
 *   core whose files set `admin.scriptTokens.accept: true`, once setup is
 *   finished, never from a browser (a request with an `Origin` is refused and
 *   gets no CORS header): it holds the permissions listed on it that the
 *   allow-list keeps and its holder's grants give on this core. A step-up
 *   permission is never reached. A known token refused here is recorded
 *   (`onTokenRefused`, with the reason); an unknown value is logged only.
 * Some routes check their own credential (a personal token of the account, a
 * one-time join token) or need none: the gate lets them through.
 *
 * Every refusal answers 404, as an unknown route does (no hint to retry),
 * except a session that holds the permission but lacks the recent second
 * factor: 403 `stepUp`.
 * The resolved subject `{ kind, userId?, permissions, denied }` is set on the
 * request (`req.adminSubject`) and its method context. The admin key and the
 * setup session hold every permission: a local policy binds role holders,
 * not them (the key's reach is `auth.adminAccessKeyScope`).
 *
 * Origin rule: a request that carries an `Origin` and is not authenticated by
 * the admin key is accepted only from the core's own origin, the platform's
 * portal origin (`portal.site` with the topology, or `portal.url`) or one listed in
 * `portal.cors.allowedOrigins`, and gets CORS headers for that origin only;
 * a signed core-to-core call that carries an `Origin` is refused.
 * Admin-key calls and requests without `Origin` keep the API-wide behaviour.
 */

export type AdminSubjectKind = 'key' | 'session' | 'setup' | 'peer' | 'token';

export type AdminSubject = {
  kind: AdminSubjectKind;
  /** The administrator's account (admin session), the holder's (script token). */
  userId?: string;
  permissions: ReadonlySet<AdminPermission>;
  /** Admin session: the permissions of its roles not held on this core, and why (empty for the other kinds). */
  denied: readonly DeniedPermission[];
  /** Admin session: its row, its role row and its id (the token's SHA-256, for audit records; a setup session has the id too). Script token: its holder's role row. */
  session?: AdminSession;
  role?: RoleRow;
  /** Script token: its id (16 hex characters of its hash) and its name. */
  tokenId?: string;
  tokenName?: string;
  sessionId?: string;
  setupSession?: SetupSession;
  /** Signed core-to-core call: the core id the caller names (informative, see peerSignature.ts). */
  peerFrom?: string;
  /** The bearer of a session (to end or renew it). Never logged. */
  token?: string;
  /**
   * Session or setup session: the `Origin` of the request (lower case) when it
   * is not one of this core's own, i.e. accepted because the portal's
   * configuration accepts it.
   */
  portalOrigin?: string;
  /**
   * Session or setup session: the `Origin` of the request (lower case)
   * whenever it carries one, this core's own origins included (a portal
   * served by this core signs in through the trusted applications too).
   */
  requestOrigin?: string;
};

/**
 * What a route under `/system` accepts.
 * - `admin`: a subject of one of `accepts` (default key and session) holding
 *   `permission` (null: any subject of those kinds); `breakGlass` marks the
 *   routes the admin key still reaches with `auth.adminAccessKeyScope: break-glass`.
 * - `public`: no credential. `personal`: the route checks a personal token of
 *   the account. `joinToken`: the route checks a one-time join token.
 */
export type AdminRouteRule =
  | { auth: 'admin'; permission: AdminPermission | null; breakGlass?: boolean; accepts?: readonly AdminSubjectKind[] }
  | { auth: 'public' }
  | { auth: 'personal' }
  | { auth: 'joinToken' };

type ConfigReader = { get: (key: string) => unknown };

export type AdminAuthOptions = {
  /** The rule of the route a request goes to, or null for a path no route serves. */
  rule: (method: string, path: string) => AdminRouteRule | null;
  config: ConfigReader;
  /** The platform store (read at each request). */
  store: () => AdminStore;
  /** Called on each refusal (no header, no body: a near-miss credential must not land in a log). */
  onRefused?: (req: Request, reason: string) => void;
  /**
   * Called, and waited for, when an administrator session holding the
   * route's permission is refused for want of a recent second factor (403
   * `stepUp`), with that session as the subject: the refusal is recorded like
   * other refused administration acts. Must not throw.
   */
  onStepUpRefused?: (req: Request, subject: AdminSubject) => void | Promise<void>;
  /**
   * Called, and waited for, when a known script token is refused (the answer
   * is 404 whatever the reason): the refusal is recorded with the token's id
   * and the reason. Never for a value that names no token. Must not throw.
   */
  onTokenRefused?: (req: Request, refusal: TokenRefusedInfo) => void | Promise<void>;
  now?: () => number;
  /**
   * Further hosts a signed core-to-core call may name as its destination,
   * besides those of `core.url` and `dnsLess.publicUrl` (e.g. the host of the
   * URL the platform maps this core to). Lowercased here; a failure leaves the
   * configured URLs only.
   */
  peerHosts?: () => Iterable<string> | Promise<Iterable<string>>;
};

/**
 * Why the gate refused a known script token: the route does not take one
 * (`route`), it needs a permission the token does not hold here
 * (`permission`), its holder holds no grant (`holder`), this core takes no
 * script token (`core-policy`), it expired, was revoked or lives longer than
 * this core's cap (`ttl-cap`), the request came with an `Origin` (`origin`),
 * or setup is pending (`setup-pending`).
 */
export type TokenRefusalReason = 'route' | 'permission' | 'holder' | 'core-policy' | 'expired' | 'revoked' | 'ttl-cap' | 'origin' | 'setup-pending';
export type TokenRefusedInfo = { tokenId: string; tokenName: string; holder: string; reason: TokenRefusalReason };

type AdminRequest = Request & { adminSubject?: AdminSubject; context?: { adminSubject?: AdminSubject } };

const ALL_PERMISSIONS: ReadonlySet<AdminPermission> = new Set(PERMISSIONS);
const DEFAULT_ACCEPTS: readonly AdminSubjectKind[] = ['key', 'session'];

type Credential =
  | { kind: 'session'; token: string }
  | { kind: 'setup'; token: string }
  | { kind: 'token'; token: string }
  | { kind: 'peer'; value: string }
  | { kind: 'other'; raw: unknown };

const SCHEME_KINDS: Readonly<Record<string, 'session' | 'setup' | 'token'>> = Object.freeze({
  adminsession: 'session',
  setupsession: 'setup',
  admintoken: 'token'
});

/** The credential an `Authorization` header carries (schemes compare case-insensitively). */
export function parseAdminAuthorization (header: unknown): Credential {
  if (typeof header === 'string') {
    const m = /^(AdminSession|SetupSession|AdminToken)\s+(\S+)\s*$/i.exec(header);
    if (m != null) return { kind: SCHEME_KINDS[m[1].toLowerCase()], token: m[2] };
    if (isPeerAuthorization(header)) return { kind: 'peer', value: header };
  }
  return { kind: 'other', raw: header };
}

/**
 * The hosts a signed call to this core may name: those of `core.url`, of
 * `dnsLess.publicUrl` (dnsLess active) on a single core and of `extra`. On a multi-core
 * platform `dnsLess.publicUrl` may be the same on every core: a signature
 * addressed to it would be valid on all of them, so it is left out.
 */
async function ownPeerHosts (config: ConfigReader, extra?: AdminAuthOptions['peerHosts']): Promise<Set<string>> {
  const out = new Set<string>();
  const add = (h: string | null) => { if (h != null) out.add(h); };
  add(hostOfUrl(config.get('core:url')));
  if (config.get('dnsLess:isActive') === true && config.get('core:isSingleCore') !== false) {
    add(hostOfUrl(config.get('dnsLess:publicUrl')));
  }
  if (extra != null) {
    try {
      for (const h of await extra()) add(typeof h === 'string' ? h.toLowerCase() : null);
    } catch {
      // No platform mapping yet: the configured URLs only.
    }
  }
  return out;
}

function originOf (url: unknown): string | null {
  if (typeof url !== 'string' || url === '') return null;
  try {
    const origin = new URL(url).origin;
    return origin === 'null' ? null : origin;
  } catch {
    return null;
  }
}

/**
 * The origins of this core itself: the request's own `Host` (under https and
 * http: behind a TLS proxy that is not a trusted proxy the core sees http
 * while the browser sends `Origin: https://...`; a foreign site cannot share
 * the host either way), `core.url` and, in dnsLess, `dnsLess.publicUrl`.
 * What the built-in setup page is served from.
 */
export function ownOrigins (config: ConfigReader, req?: Request): Set<string> {
  const out = new Set<string>();
  const add = (o: string | null) => { if (o != null) out.add(o.toLowerCase()); };
  if (req != null && typeof req.headers.host === 'string') {
    add(originOf(`https://${req.headers.host}`));
    add(originOf(`http://${req.headers.host}`));
  }
  add(originOf(config.get('core:url')));
  if (config.get('dnsLess:isActive') === true) add(originOf(config.get('dnsLess:publicUrl')));
  return out;
}

/** Whether `origin` (an `Origin` header value) is one of this core's own origins. */
export function isOwnOrigin (config: ConfigReader, req: Request, origin: unknown): boolean {
  return typeof origin === 'string' && origin !== '' && ownOrigins(config, req).has(origin.toLowerCase());
}

/** The origins a portal call is accepted from (the request's own origin included). */
export function allowedPortalOrigins (config: ConfigReader, req?: Request): Set<string> {
  const out = ownOrigins(config, req);
  const add = (o: string | null) => { if (o != null) out.add(o.toLowerCase()); };
  try {
    add(originOf(portalUrl(config)));
    for (const o of readAdminConfig(config).portal.allowedOrigins) add(originOf(o));
  } catch {
    // Invalid administration configuration: the core does not boot with it.
  }
  return out;
}

/** Whether the request's `Origin` (if any) may make a portal call. */
export function isPortalOriginAllowed (config: ConfigReader, req: Request): boolean {
  const origin = req.headers.origin;
  if (origin == null) return true;
  if (typeof origin !== 'string') return false;
  return allowedPortalOrigins(config, req).has(origin.toLowerCase());
}

/**
 * For `commonHeaders`' `ownCors`: true for a `/system` request (not a
 * preflight) that carries an `Origin` and is not authenticated by the admin
 * key; the gate then answers CORS for an allowed origin only.
 */
export function isPortalCorsRequest (config: ConfigReader, req: Request): boolean {
  if (req.method === 'OPTIONS' || req.headers.origin == null) return false;
  if (!/^\/system(\/|$)/i.test(req.path)) return false;
  return !isAdminKey(req.headers.authorization, config.get('auth:adminAccessKey'));
}

function setPortalCors (req: Request, res: Response): void {
  const origin = req.headers.origin;
  if (typeof origin !== 'string') return;
  res.header('Access-Control-Allow-Origin', origin);
  res.header('Access-Control-Expose-Headers', 'API-Version, Retry-After');
  res.vary('Origin');
}

function accepts (rule: { accepts?: readonly AdminSubjectKind[] }, kind: AdminSubjectKind): boolean {
  return (rule.accepts ?? DEFAULT_ACCEPTS).includes(kind);
}

export default function adminAuth (opts: AdminAuthOptions): RequestHandler {
  const now = opts.now ?? Date.now;
  const config = opts.config;

  return async function adminAuthGate (req: AdminRequest, res: Response, next: NextFunction) {
    function refuse (reason: string) {
      opts.onRefused?.(req, reason);
      next(errors.unknownResource());
    }
    function admit (subject: AdminSubject) {
      req.adminSubject = subject;
      if (req.context != null) req.context.adminSubject = subject;
      next();
    }
    /**
     * A script token: every refusal answers 404; one of a known token is
     * recorded with its reason. It reaches only a route that accepts `token`
     * and needs a permission (never a step-up one) the token holds here.
     */
    async function tokenGate (token: string, rule: AdminRouteRule | null): Promise<void> {
      const store = opts.store();
      const adminConfig = readAdminConfig(config);
      const resolved = await resolveScriptToken(store, token, now(),
        { core: coreContext(config), policy: readLocalPolicy(config), maxTtlMs: adminConfig.scriptTokens.maxTtlMs });
      if (resolved == null) return refuse('unknown script token');
      const known = resolved.ok
        ? { tokenId: resolved.token.id, tokenName: resolved.token.name, holder: resolved.token.holder }
        : { tokenId: resolved.id, tokenName: resolved.name, holder: resolved.holder };
      async function refuseToken (reason: TokenRefusalReason): Promise<void> {
        try {
          await opts.onTokenRefused?.(req, { ...known, reason });
        } catch {
          // the refusal is answered whatever its record does
        }
        refuse('script token refused: ' + reason);
      }
      if (!adminConfig.scriptTokens.accept) return await refuseToken('core-policy');
      if (req.headers.origin != null) return await refuseToken('origin');
      if (!resolved.ok) return await refuseToken(resolved.reason);
      if (rule == null || rule.auth !== 'admin' || !accepts(rule, 'token') || rule.permission == null) return await refuseToken('route');
      if ((await readSetupState(store))?.state === 'pending') return await refuseToken('setup-pending');
      if (STEP_UP_PERMISSIONS.has(rule.permission) || !resolved.token.permissions.has(rule.permission)) return await refuseToken('permission');
      admit({
        kind: 'token',
        userId: resolved.token.holder,
        permissions: resolved.token.permissions,
        denied: [],
        role: resolved.token.role,
        tokenId: resolved.token.id,
        tokenName: resolved.token.name
      });
    }
    try {
      const rule = opts.rule(req.method, req.path);
      const credential = parseAdminAuthorization(req.headers.authorization);

      // The admin key: the API-wide behaviour (CORS included), as before sessions.
      if (credential.kind === 'other' && isAdminKey(credential.raw, config.get('auth:adminAccessKey'))) {
        const breakGlass = readAdminConfig(config).adminAccessKeyScope === 'break-glass';
        // A path no route of the table serves: on to the routes (they answer
        // 404), except under break-glass, where the key reaches listed routes only.
        if (rule == null) return breakGlass ? refuse('admin key outside its break-glass scope') : next();
        if (rule.auth !== 'admin') return next();
        if (!accepts(rule, 'key')) return refuse('admin key not accepted on this route');
        if (accepts(rule, 'peer') && readPeerAuth(config).mode === 'signed-only') {
          return refuse('admin key refused on a core-to-core route (cluster.peerAuth: signed-only)');
        }
        if (breakGlass && rule.breakGlass !== true) {
          return refuse('admin key outside its break-glass scope');
        }
        return admit({ kind: 'key', permissions: ALL_PERMISSIONS, denied: [] });
      }

      // A signed core-to-core call: never a browser call, so no origin rule
      // and no CORS; one carrying an Origin is refused.
      if (credential.kind === 'peer') {
        if (rule == null) return refuse('no such route');
        if (rule.auth !== 'admin' || !accepts(rule, 'peer')) return refuse('peer credential not accepted on this route');
        if (req.headers.origin != null) return refuse('peer credential: the request carries an Origin header');
        // The signature covers the path, not a query string: none is accepted,
        // so a handler reading one later cannot be fed an unsigned value.
        if (String(req.originalUrl ?? req.url ?? '').includes('?')) return refuse('peer credential: the request carries a query string');
        const { key } = readPeerAuth(config);
        if (key == null) return refuse('peer credential: no key configured');
        const verdict = verifyPeerCall(credential.value, key, {
          method: req.method,
          path: req.path,
          ownHosts: await ownPeerHosts(config, opts.peerHosts),
          // The JSON parser runs before this gate (expressApp.ts): the body
          // as parsed, serialized as the caller serialized it.
          body: JSON.stringify(req.body ?? {}),
          now: now()
        });
        if ('refused' in verdict) return refuse('peer credential: ' + verdict.refused);
        return admit({
          kind: 'peer',
          permissions: new Set(rule.permission != null ? [rule.permission] : []),
          denied: [],
          peerFrom: verdict.from
        });
      }

      // A script token: never a browser call, so no origin rule and no CORS.
      if (credential.kind === 'token') return await tokenGate(credential.token, rule);

      if (rule == null) return refuse('no such route');
      if (!isPortalOriginAllowed(config, req)) return refuse('origin not allowed');
      if (req.headers.origin != null) setPortalCors(req, res);
      if (rule.auth !== 'admin') return next();
      const origin = req.headers.origin;
      const fromPortal: { portalOrigin?: string; requestOrigin?: string } = typeof origin === 'string' && origin !== ''
        ? { requestOrigin: origin.toLowerCase(), ...(!isOwnOrigin(config, req, origin) ? { portalOrigin: origin.toLowerCase() } : {}) }
        : {};

      const store = opts.store();
      if (credential.kind === 'session') {
        if (!accepts(rule, 'session')) return refuse('admin session not accepted on this route');
        // Administrator sessions open once setup is finished.
        if ((await readSetupState(store))?.state === 'pending') return refuse('setup is pending');
        const at = now();
        const resolved = await resolveAdminSession(store, credential.token, at,
          { core: coreContext(config), policy: readLocalPolicy(config) });
        if (resolved == null) return refuse('unknown or ended admin session');
        const subject: AdminSubject = {
          kind: 'session',
          userId: resolved.session.userId,
          permissions: resolved.permissions,
          denied: resolved.denied,
          session: resolved.session,
          role: resolved.role,
          sessionId: hashToken(credential.token),
          token: credential.token,
          ...fromPortal
        };
        if (rule.permission != null) {
          if (!resolved.permissions.has(rule.permission)) return refuse('permission not held');
          if (STEP_UP_PERMISSIONS.has(rule.permission) &&
              !isStepUpFresh(resolved.session, at, readAdminConfig(config).session.stepUpMs)) {
            try {
              await opts.onStepUpRefused?.(req, subject);
            } catch {
              // the refusal is answered whatever its record does
            }
            return next(errors.forbidden('This act needs a recent second factor: renew it with POST /system/admin/session/step-up, then repeat the request.', { stepUp: true }));
          }
        }
        return admit(subject);
      }
      if (credential.kind === 'setup') {
        if (!accepts(rule, 'setup')) return refuse('setup session not accepted on this route');
        if ((await readSetupState(store))?.state !== 'pending') return refuse('setup is not pending');
        const setupSession = await readSetupSession(store, credential.token);
        if (setupSession == null) return refuse('unknown or ended setup session');
        // The setup code is the operator's proof: while pending, its session acts as the admin key does.
        return admit({ kind: 'setup', permissions: ALL_PERMISSIONS, denied: [], setupSession, sessionId: hashToken(credential.token), token: credential.token, ...fromPortal });
      }
      return refuse('no valid credential');
    } catch (err) {
      next(err);
    }
  } as RequestHandler;
}
