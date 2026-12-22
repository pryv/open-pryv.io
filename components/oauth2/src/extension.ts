/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * OAuth2: operator-installed extension (`customExtensions:oauthExtension`).
 *
 * An extension supplies a whole-scope grammar for registry clients (clients
 * with no app account behind them: registered by the operator or a
 * developer, or derived from a client metadata document) and may add
 * fields to the token response. The core keeps every OAuth mechanic; the
 * extension only maps its scope vocabulary to Pryv permissions and adds
 * domain fields.
 *
 * The module the operator points at exports a factory:
 *
 *   module.exports = function (host: { apiVersion, options, logger }) {
 *     return { apiVersion: 1, name, scopeGrammar: { parse, echo, supported?, grantState? },
 *              tokenResponse?, idTokenClaims?, introspectionClaims?, claimsSupported? };
 *   };
 *
 * `idTokenClaims` adds claims to the OpenID Connect id_token (code exchange
 * with `openid` granted; it may not set a claim the core owns) and
 * `claimsSupported` lists them in the OpenID Connect discovery document.
 * `introspectionClaims` adds members to the introspection answer of a
 * registry client's session (it may not set a member the core answers).
 *
 * `scopeGrammar.grantState` (optional) computes the grant's state: one
 * JSON-serialisable value per grant (or `undefined` for none), computed at
 * every consent (the first and each re-authorization) once the grant's
 * permissions are final, and REPLACING the previous one; never recomputed at
 * a refresh nor when the account owner narrows the grant. At most
 * `GRANT_STATE_MAX_BYTES` (16 KiB) of JSON. Over the bound, unserialisable,
 * throwing or not settling in time: an extension error, the consent answers
 * `server_error` and the grant is left as it was. The core stores it on the
 * grant (written by the server only) and hands it back as `grantState` to
 * `echo` and to every response hook. It is advisory: `permissions` in each
 * context is the live truth (the owner may have narrowed the grant since),
 * so an echo or a claim derived from the state must be intersected with
 * `permissions`; the echo is checked against `permissions` only.
 *
 * Versioning: an integer `apiVersion`. Adding an optional hook or an optional
 * context field does not bump it; changing a context field's meaning, a return
 * shape or a reserved-key list does. A mismatch fails the boot. A context the
 * core adds later (the token exchange, the introspection of a derived token)
 * may reserve further keys in that context only (`EXCHANGE_RESERVED_KEYS`);
 * `RESERVED_KEYS` is the contract of the existing contexts and changes only
 * with the version.
 *
 * Grammar rules the core enforces (a violation is a contract error: the
 * request answers `invalid_scope` and the server logs it):
 *   - `parse` must be pure and deterministic in (scope string, client,
 *     launch): the consent offer is not carried in the signed state but
 *     re-derived at /accept and pinned by a digest.
 *   - at most one permission entry per stream (after canonicalisation:
 *     `a` and `:local:a` are the same stream);
 *   - no `defaultName` / `name` on a permission (consent must never create
 *     a stream; they are removed and logged);
 *   - `echo` answers the scope string that, parsed by this grammar as a
 *     request, names what the minted permissions hold: it may name tokens
 *     the client did not request (a narrowed token, a per-stream token, a
 *     marker that expands to no permission), it may never claim a stream or
 *     a level the permissions do not hold (an extension error,
 *     `server_error`), and it should not leave held reach unnamed (logged).
 *     The core parses the echoed string whole, with `purpose: 'request'`, so
 *     the request rules above apply to it; a stream entry is held only by an
 *     entry on the same stream (no inheritance through the stream tree, a
 *     stream held at `none` is not held), a feature entry by the same entry
 *     (a `forbidden` one always passes). At most 1000 tokens, never a core
 *     token (`openid`, `offline_access`: the core adds them). Its context
 *     tells whether the subject is an alias (`aliased`).
 *
 * Entry keys name an entry of the consent screen: `s|<streamId>|<level>` for
 * a stream entry and `f|<feature>|<setting>` for a feature entry, or the
 * level-less `s|<streamId>` and `f|<feature>`, which name the entry whatever
 * level or setting the screen shows it at (a held entry the composition
 * joins to another level, or one outside the request). The consent UI looks
 * up the exact key first, then the level-less one. The stream id is matched
 * literally: use the spelling the grammar puts in its permissions.
 *
 * `entryLabels` (optional, display only, passed through to the consent UI
 * unchanged): keyed by entry keys, each value a localised text
 * `{ [languageCode]: string }`.
 *
 * `entryGroups` (optional, display only; absent, not `null`): an ordered
 * array of `{ key, label, entries }`, the order being the display order of
 * the groups (inside a group, entries are shown in the order of the offer's
 * `permissions`, not of `entries`);
 * `key` an opaque string of 1 to 64 characters, unique in the offer; `label`
 * a localised text (at most 16 languages, each at most 200 characters);
 * `entries` entry keys (each at most 300 characters). At most 64 groups and
 * 1000 entry keys across them; an entry key in two groups (or twice in one)
 * is a contract error. Keys may name entries that are not in the offer (a
 * group lists its whole membership, so a held entry outside the request
 * falls into it on a re-consent); an entry of the offer no group names is
 * shown ungrouped. Other members of a group are dropped. Grouping is part
 * of the digests; it never removes an entry from the screen, and the
 * consent answer (`grantedPermissions`) stays a flat list.
 *
 * The whole offer (permissions, texts, labels, groups) is bounded to
 * `MAX_SYNTH_OFFER_BYTES` (256 KiB) of canonical JSON; over it, or not JSON,
 * a contract error. Character limits count UTF-16 code units.
 *
 * These checks run on EVERY parse: the request, the registered scope
 * (`purpose: 'max'`: a failure refuses every request of the client, and the
 * boot check warns) and the echo (a failure comes after the consent: the
 * code exchange, a refresh or an introspection answers `server_error`). The
 * `max` offer is never shown and is the largest: emit no display members
 * (labels, groups, texts) for `purpose: 'max'`.
 *
 * `verifyLaunch` (optional): verifies the `launch` parameter of a registry
 * client's authorization request. Without it the parameter is ignored. It
 * answers `{ ok: true, context, burnId, exp, subjectBinding?, reach?,
 * display? }` or `{ ok: false, description }`:
 *   - `context`: any JSON value, at most `MAX_LAUNCH_CONTEXT_BYTES` (2048)
 *     bytes of JSON; stored on the sessions of the authorization (and on
 *     their refresh rows) and handed back to `parse`, `echo` and every
 *     response hook as `launch.context`;
 *   - `burnId`: 1 to 256 characters, the launch's one-use key: one consent
 *     per `burnId`, platform-wide;
 *   - `exp`: Unix seconds (an integer), after now and at most a day ahead;
 *     the consent is refused from then on. It is the launch's own end: the
 *     same launch gets the same `exp`, and a launch past it is refused by
 *     the hook (the core keeps a used `burnId` for a day at least);
 *   - `subjectBinding`: only that account may consent with the launch, in
 *     one of two forms: `{ salt, digest }` (salt 16 to 128 characters,
 *     digest = base64url(SHA-256(salt || internal user id))), or
 *     `{ account }` (1 to 100 characters of `[A-Za-z0-9-]`, any case: a name
 *     of the account's address, its username or an alias, as in its API
 *     endpoint; resolved by the core at each check);
 *   - `reach` (`{ id }`, 1 to 128 characters of `[A-Za-z0-9_-]`): stored
 *     with the context; the relationship reach methods hold the sessions
 *     of the authorization (and the accesses they create) to that one
 *     roster id;
 *   - `display`: texts by language for the consent screen (at most 8
 *     languages, 300 characters each), given to a signed-in, bound account
 *     only.
 * The whole answer is at most `MAX_LAUNCH_BLOCK_BYTES` (4096) bytes of JSON.
 * A refusal's description reaches the app (cut to 200 characters): keep it
 * generic. A hook that throws, does not settle in time or answers out of
 * these bounds fails the request (`server_error`): a bound is never
 * truncated.
 *
 * Hooks that may be asynchronous are bounded by
 * `oauth:extensionHookTimeoutMs` (default 5000): a hook that does not settle
 * in time is a hook failure.
 */

import type { OAuthClient } from './storage.ts';
import type { LaunchContext, VerifiedLaunch } from './launchState.ts';
import {
  MAX_LAUNCH_CONTEXT_BYTES, MAX_LAUNCH_BLOCK_BYTES, MAX_BURN_ID_LENGTH, MAX_LAUNCH_LIFETIME_SECONDS,
  LAUNCH_DISPLAY_BOUNDS, LAUNCH_REACH_ID_RE, SUBJECT_BINDING_SALT_BOUNDS, SUBJECT_BINDING_DIGEST_RE, SUBJECT_BINDING_ACCOUNT_RE,
} from './launchState.ts';
import { logServerError } from './serverLog.ts';

export type { LaunchContext, VerifiedLaunch } from './launchState.ts';

/** Contract versions this core supports. */
export const SUPPORTED_API_VERSIONS = [1];
/** The version the core announces to the factory. */
export const HOST_API_VERSION = 1;

/** A granular permission entry (accesses.create lexicon, consent annotations allowed). */
export type ExtPermission = Record<string, unknown>;

/** A client as the extension sees it: nothing secret crosses over, nor the operator trail. */
export type ClientView = Omit<OAuthClient, 'clientSecretHash' | 'previousSecretHash' | 'jwks' | 'statusLog'>;

/** Consent offer synthesised by the grammar from a scope string. */
export type SynthOffer = {
  permissions: ExtPermission[];
  allowUserChoice?: boolean;
  /**
   * The app asks for a pseudonym: the grant gets a routable alias (`r-` + 8
   * characters, one per user and client), which is the subject the app sees;
   * every session of the grant carries that alias and is used at it only
   * (`https://<alias>.<domain>/`), and the account's username reaches the app
   * in no answer. Always set by the core for a `pairwise` client. Absent /
   * false: the subject is the user's stable internal id.
   */
  randomAlias?: boolean;
  title?: Record<string, string>;
  description?: Record<string, string>;
  consent?: Record<string, string>;
  /** Display labels per entry, see the key format above. */
  entryLabels?: Record<string, Record<string, string>>;
  /** Display groups of entries, in display order, see above. */
  entryGroups?: EntryGroup[];
};

/** A display group of consent entries (see `entryGroups` above). */
export type EntryGroup = {
  key: string;
  label: Record<string, string>;
  /** Entry keys, see the key format above. */
  entries: string[];
};

export type ParseResult =
  | { ok: true; tokens: string[]; offer: SynthOffer }
  | { ok: false; description: string };

/**
 * Context handed to the response hooks. `subject` is the user's stable
 * internal id (never the username; not routable: it does not address the
 * account), or, for a pseudonymous grant (`aliased: true`), the grant's alias
 * (routable: the session is used at it). `scopeTokens` are the GRANTED tokens:
 * the core tokens granted plus the grammar's echo over the minted permissions
 * (never what was requested but not granted).
 */
export type HookCtx = {
  clientId: string;
  client: ClientView;
  subject: string | null;
  /** Whether `subject` is the grant's alias (optional context field). */
  aliased?: boolean;
  /**
   * The grant's state, as `scopeGrammar.grantState` computed it at the last
   * consent (optional context field; `undefined` when there is none).
   * Advisory: `permissions` is authoritative.
   */
  grantState?: unknown;
  /**
   * `authorization_code`, `refresh_token`, `token-exchange` (see `actor`),
   * `access-exchange` (the token exchange of a shared access: `clientId` and
   * `client` are the caller, `audience` the resource the session is issued
   * for, no actor; its response reserves the exchange's keys too),
   * `client_credentials` (a client bound to one account, under that
   * account's grant: no user present, no launch, `audience` its one resource
   * server) or `introspection`.
   */
  grantType: string;
  scopeTokens: string[];
  permissions: ExtPermission[];
  issuer: string;
  /**
   * The resource server the authorization named (`aud`, or its RFC 8707
   * spelling `resource`); absent when none (optional context field).
   */
  audience?: string;
  /**
   * Token exchange (RFC 8693): the resource server that exchanged the
   * client's token and holds the derived one (optional context field). Set
   * with `grantType: 'token-exchange'` and at the introspection of a derived
   * token; `clientId`, `client`, the subject and the scope are then the
   * subject token's client and grant.
   */
  actor?: { clientId: string };
  /**
   * The launch context of the authorization the session comes from, as
   * `verifyLaunch` answered it (optional context field; deeply frozen;
   * absent when the authorization carried none).
   */
  launch?: LaunchContext;
};

/** What `verifyLaunch` answers (see the contract above). */
export type VerifyLaunchResult =
  | ({ ok: true } & VerifiedLaunch)
  | { ok: false; description: string };

export type OAuthExtension = {
  apiVersion: number;
  name: string;
  scopeGrammar: {
    /**
     * `launch` (optional context field): the verified launch context of the
     * request, with `purpose: 'request'` only (never for `'max'`).
     */
    parse (scopeString: string, ctx: { client: ClientView; purpose: 'request' | 'max'; launch?: LaunchContext }): ParseResult;
    /**
     * The scope tokens naming what `permissions` (the minted session's)
     * hold, `requestedTokens` being the grammar tokens of the request. Parsed
     * again by `parse` as a request and checked against `permissions`: may
     * name unrequested tokens, may never claim reach not held (see the
     * contract rules above). `aliased` (optional context field): the
     * subject is the grant's alias, so the echo may name the grammar's
     * pseudonym marker, e.g. for a `pairwise` client that did not ask for one.
     */
    echo (ctx: { permissions: ExtPermission[]; requestedTokens: string[]; client: ClientView; aliased?: boolean; grantState?: unknown; launch?: LaunchContext }): string[];
    supported? (): string[];
    /**
     * The grant's state after a consent: `permissions` are the grant's final
     * permissions, `requestedTokens` the grammar tokens of the request. See
     * the contract above (bound, replacement, advisory).
     */
    grantState? (ctx: { permissions: ExtPermission[]; requestedTokens: string[]; client: ClientView }): unknown;
  };
  tokenResponse? (ctx: HookCtx): object | Promise<object>;
  idTokenClaims? (ctx: HookCtx): object | Promise<object>;
  introspectionClaims? (ctx: HookCtx): object | Promise<object>;
  /** Verifies a registry client's `launch` parameter (see the contract above). */
  verifyLaunch? (ctx: { launch: string; client: ClientView; issuer: string }): VerifyLaunchResult | Promise<VerifyLaunchResult>;
  claimsSupported?: string[];
};

export type HookName = 'tokenResponse' | 'idTokenClaims' | 'introspectionClaims';

/** Keys a hook may not set: the core owns them. */
export const RESERVED_KEYS: Record<HookName, string[]> = {
  tokenResponse: ['access_token', 'token_type', 'expires_in', 'refresh_token', 'scope', 'id_token', 'apiEndpoint'],
  idTokenClaims: ['iss', 'sub', 'aud', 'exp', 'iat', 'nonce', 'auth_time', 'azp'],
  introspectionClaims: ['active', 'scope', 'client_id', 'exp', 'iat', 'sub', 'iss', 'token_type', 'aud', 'cnf', 'api_base', 'permissions'],
};

/**
 * Keys reserved in the contexts added after the lists above, in that context
 * only (passed to `runHook` as its extra reserved list).
 */
export const EXCHANGE_RESERVED_KEYS = {
  /** The token exchange's response (of a session token or of a shared access token). */
  tokenResponse: ['api_base', 'issued_token_type'],
  /** The introspection of a derived token. */
  introspectionClaims: ['act'],
};

const HOOK_NAMES: HookName[] = ['tokenResponse', 'idTokenClaims', 'introspectionClaims'];

/** Default bound on an asynchronous hook, in milliseconds. */
export const DEFAULT_HOOK_TIMEOUT_MS = 5000;

let current: OAuthExtension | null = null;
let hookTimeoutMs = DEFAULT_HOOK_TIMEOUT_MS;
// Bumped at every install: memoised grammar answers key on it.
let generation = 0;

/**
 * Validate an object returned by an extension factory. Throws with a message
 * naming the first contract violation.
 */
export function validateExtension (ext: unknown): OAuthExtension {
  if (ext == null || typeof ext !== 'object') throw new Error('oauth extension: factory must return an object');
  const e = ext as Record<string, unknown>;
  if (!Number.isInteger(e.apiVersion) || !SUPPORTED_API_VERSIONS.includes(e.apiVersion as number)) {
    throw new Error(`oauth extension: apiVersion ${String(e.apiVersion)} not supported by this core (supported: ${SUPPORTED_API_VERSIONS.join(', ')})`);
  }
  if (typeof e.name !== 'string' || e.name.length === 0) throw new Error('oauth extension: name must be a non-empty string');
  const g = e.scopeGrammar as Record<string, unknown> | null | undefined;
  if (g == null || typeof g !== 'object') throw new Error('oauth extension: scopeGrammar is required');
  if (typeof g.parse !== 'function') throw new Error('oauth extension: scopeGrammar.parse must be a function');
  if (typeof g.echo !== 'function') throw new Error('oauth extension: scopeGrammar.echo must be a function');
  if (g.supported != null && typeof g.supported !== 'function') throw new Error('oauth extension: scopeGrammar.supported must be a function');
  if (g.grantState != null && typeof g.grantState !== 'function') throw new Error('oauth extension: scopeGrammar.grantState must be a function');
  for (const h of HOOK_NAMES) {
    if (e[h] != null && typeof e[h] !== 'function') throw new Error(`oauth extension: ${h} must be a function`);
  }
  if (e.verifyLaunch != null && typeof e.verifyLaunch !== 'function') throw new Error('oauth extension: verifyLaunch must be a function');
  if (e.claimsSupported != null &&
      (!Array.isArray(e.claimsSupported) || e.claimsSupported.some((c) => typeof c !== 'string'))) {
    throw new Error('oauth extension: claimsSupported must be an array of strings');
  }
  return ext as OAuthExtension;
}

/**
 * Call an extension factory and validate what it returns. A throwing factory
 * or an invalid contract throws: the caller fails the boot.
 */
export function createExtension (
  factory: unknown,
  host: { options?: unknown; logger?: unknown }
): OAuthExtension {
  if (typeof factory !== 'function') throw new Error('oauth extension: module must export a factory function');
  let ext: unknown;
  try {
    ext = factory({ apiVersion: HOST_API_VERSION, options: host.options ?? {}, logger: host.logger });
  } catch (err: unknown) {
    throw new Error('oauth extension: factory failed: ' + ((err as Error)?.message ?? String(err)));
  }
  return validateExtension(ext);
}

/**
 * Install (or clear, with null) the extension for this process.
 * `opts.hookTimeoutMs`: bound on each asynchronous hook (positive number;
 * anything else keeps the default).
 */
export function setExtension (ext: OAuthExtension | null, opts: { hookTimeoutMs?: number } = {}): void {
  current = ext == null ? null : validateExtension(ext);
  generation++;
  const t = Number(opts.hookTimeoutMs);
  hookTimeoutMs = Number.isFinite(t) && t > 0 ? t : DEFAULT_HOOK_TIMEOUT_MS;
}

export function getExtension (): OAuthExtension | null {
  return current;
}

/** Changes whenever an extension is installed or cleared. */
export function extensionGeneration (): number {
  return generation;
}

/** Test-only: clear the installed extension and the hook bound. */
export function _resetForTests (): void {
  current = null;
  generation++;
  hookTimeoutMs = DEFAULT_HOOK_TIMEOUT_MS;
}

/**
 * Await a hook's answer, bounded by the configured timeout. A timeout
 * rejects like a throwing hook; the hook's own late settlement is ignored.
 */
async function withHookTimeout (name: string, value: unknown): Promise<unknown> {
  if (value == null || typeof (value as { then?: unknown }).then !== 'function') return value;
  const pending = Promise.resolve(value);
  // A hook that settles after the timeout must not surface as an
  // unhandled rejection.
  pending.catch(() => {});
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`oauth extension hook ${name} timed out after ${hookTimeoutMs} ms`)), hookTimeoutMs);
  });
  try {
    return await Promise.race([pending, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** The client as handed to the extension: secrets removed. */
export function toClientView (client: OAuthClient): ClientView {
  const { clientSecretHash: _secret, previousSecretHash: _previous, jwks: _jwks, statusLog: _log, ...view } = client;
  return view;
}

/**
 * Run an optional response hook. Returns the extra fields (empty when the hook
 * is absent). Throws when the hook throws, does not settle within the hook
 * timeout, returns a non-object, or sets a key the core owns: the caller
 * answers `server_error`.
 */
export async function runHook (name: HookName, ctx: HookCtx, extraReserved: readonly string[] = []): Promise<Record<string, unknown>> {
  const ext = current;
  const hook = ext?.[name];
  if (typeof hook !== 'function') return {};
  let out: unknown;
  try {
    out = await withHookTimeout(name, (hook as (c: HookCtx) => unknown).call(ext, ctx));
  } catch (err: unknown) {
    logServerError(`oauth extension ${ext!.name}: ${name} failed`, err);
    throw new Error(`oauth extension hook ${name} failed`);
  }
  if (out == null) return {};
  if (typeof out !== 'object' || Array.isArray(out)) {
    throw new Error(`oauth extension hook ${name} must return an object`);
  }
  const reserved = [...RESERVED_KEYS[name], ...extraReserved].filter((k) => Object.prototype.hasOwnProperty.call(out, k));
  if (reserved.length > 0) {
    const err = new Error(`oauth extension hook ${name} sets reserved key(s): ${reserved.join(', ')}`);
    logServerError(`oauth extension ${ext!.name}: reserved key collision`, err);
    throw err;
  }
  return out as Record<string, unknown>;
}

/** Bound on a grant's state, in bytes of its JSON form. */
export const GRANT_STATE_MAX_BYTES = 16 * 1024;

/**
 * The grant's state after a consent, from `scopeGrammar.grantState`:
 * `{ name, value }`, `name` being the extension's (the key the state is
 * stored under) and `value` the state as its JSON round trip gives it
 * (`undefined`: no state). Without an extension or without the hook, no
 * state. Throws (an extension error, the caller answers `server_error`) when
 * the hook throws, does not settle within the hook timeout, or answers a
 * value that is not JSON-serialisable or whose JSON exceeds
 * `GRANT_STATE_MAX_BYTES`; the size is logged.
 */
export async function computeGrantState (ctx: {
  permissions: ExtPermission[]; requestedTokens: string[]; client: ClientView;
}): Promise<{ name: string | null; value: unknown }> {
  const ext = current;
  const hook = ext?.scopeGrammar.grantState;
  if (ext == null) return { name: null, value: undefined };
  if (typeof hook !== 'function') return { name: ext.name, value: undefined };
  let out: unknown;
  try {
    out = await withHookTimeout('grantState', hook.call(ext.scopeGrammar, ctx));
  } catch (err: unknown) {
    logServerError(`oauth extension ${ext.name}: grantState failed`, err);
    throw new Error('oauth extension hook grantState failed');
  }
  if (out === undefined) return { name: ext.name, value: undefined };
  let json: string | undefined;
  try {
    json = JSON.stringify(out);
  } catch (err: unknown) {
    const e = new Error(`oauth extension hook grantState answered a value that is not JSON-serialisable: ${(err as Error)?.message ?? String(err)}`);
    logServerError(`oauth extension ${ext.name}: grantState refused`, e);
    throw e;
  }
  if (typeof json !== 'string') {
    const e = new Error(`oauth extension hook grantState answered a value that is not JSON-serialisable (${typeof out})`);
    logServerError(`oauth extension ${ext.name}: grantState refused`, e);
    throw e;
  }
  const size = Buffer.byteLength(json);
  if (size > GRANT_STATE_MAX_BYTES) {
    const e = new Error(`oauth extension hook grantState answered ${size} bytes of JSON, over the bound of ${GRANT_STATE_MAX_BYTES}`);
    logServerError(`oauth extension ${ext.name}: grantState refused`, e);
    throw e;
  }
  return { name: ext.name, value: frozenGrantState(JSON.parse(json)) };
}

/**
 * A grant state as the hooks get it: deeply frozen, so the echo and the
 * hooks of one request all see the state as stored (one hook cannot change
 * what the next one reads).
 */
export function frozenGrantState<T> (value: T): T {
  if (value != null && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const v of Object.values(value as Record<string, unknown>)) frozenGrantState(v);
    Object.freeze(value);
  }
  return value;
}

/** Whether the installed extension verifies launches (without it, `launch` is ignored). */
export function hasVerifyLaunch (): boolean {
  return typeof current?.verifyLaunch === 'function';
}

/**
 * A launch context as the grammar and the hooks get it: a deeply frozen copy
 * (the stored value is never handed out, so no hook can change what the next
 * one reads). Undefined when there is none.
 */
export function frozenLaunch (launch: LaunchContext | null | undefined): LaunchContext | undefined {
  if (launch == null || typeof launch !== 'object') return undefined;
  const copy = JSON.parse(JSON.stringify({
    context: launch.context ?? null,
    ...(launch.reach != null && typeof launch.reach.id === 'string' ? { reach: { id: launch.reach.id } } : {}),
  })) as LaunchContext;
  return frozenGrantState(copy);
}

/**
 * Run `verifyLaunch` on a `launch` request parameter. Answers the verified
 * block (its JSON round trip, deeply frozen; members outside the contract
 * dropped) or the extension's refusal. Throws (the caller answers
 * `server_error`) when there is no such hook, when it throws or does not
 * settle within the hook timeout, or when its answer is out of contract
 * (shape, a bound, not JSON); the violation is logged.
 */
export async function runVerifyLaunch (
  ctx: { launch: string; client: ClientView; issuer: string },
  nowSeconds: number = Math.floor(Date.now() / 1000)
): Promise<{ ok: true; launch: VerifiedLaunch } | { ok: false; description: string }> {
  const ext = current;
  const hook = ext?.verifyLaunch;
  if (ext == null || typeof hook !== 'function') throw new Error('oauth extension: no verifyLaunch hook installed');
  let out: unknown;
  try {
    out = await withHookTimeout('verifyLaunch', hook.call(ext, ctx));
  } catch (err: unknown) {
    logServerError(`oauth extension ${ext.name}: verifyLaunch failed`, err);
    throw new Error('oauth extension hook verifyLaunch failed');
  }
  const refuse = (why: string): never => {
    const e = new Error('oauth extension hook verifyLaunch answered out of contract: ' + why);
    logServerError(`oauth extension ${ext.name}: verifyLaunch refused`, e);
    throw e;
  };
  if (out == null || typeof out !== 'object' || Array.isArray(out)) return refuse('not an object');
  const r = out as Record<string, unknown>;
  if (r.ok === false) {
    if (typeof r.description !== 'string') return refuse('a refusal needs a description string');
    return { ok: false, description: r.description };
  }
  if (r.ok !== true) return refuse('ok must be true or false');
  const jsonSize = (v: unknown, what: string): number => {
    let json: string | undefined;
    try {
      json = JSON.stringify(v);
    } catch (err: unknown) {
      return refuse(`${what} is not JSON: ${(err as Error)?.message ?? String(err)}`);
    }
    if (typeof json !== 'string') return refuse(`${what} is not JSON`);
    return Buffer.byteLength(json);
  };
  if (r.context === undefined) return refuse('context is required');
  const contextSize = jsonSize(r.context, 'context');
  if (contextSize > MAX_LAUNCH_CONTEXT_BYTES) return refuse(`context is ${contextSize} bytes of JSON, over ${MAX_LAUNCH_CONTEXT_BYTES}`);
  if (typeof r.burnId !== 'string' || r.burnId.length === 0 || r.burnId.length > MAX_BURN_ID_LENGTH) {
    return refuse(`burnId must be a string of 1 to ${MAX_BURN_ID_LENGTH} characters`);
  }
  if (!Number.isInteger(r.exp)) return refuse('exp must be an integer (Unix seconds)');
  const exp = r.exp as number;
  if (exp <= nowSeconds) return refuse('exp is not in the future');
  if (exp > nowSeconds + MAX_LAUNCH_LIFETIME_SECONDS) return refuse(`exp is more than ${MAX_LAUNCH_LIFETIME_SECONDS} seconds ahead`);
  const block: VerifiedLaunch = { context: r.context, burnId: r.burnId, exp };
  if (r.subjectBinding !== undefined) {
    const b = r.subjectBinding as Record<string, unknown> | null;
    if (b == null || typeof b !== 'object' || Array.isArray(b)) return refuse('subjectBinding must be an object');
    // One form only: `{ account }`, or `{ salt, digest }`.
    if ('account' in b) {
      if ('salt' in b || 'digest' in b) return refuse('subjectBinding must be { account } or { salt, digest }, not both');
      if (typeof b.account !== 'string' || !SUBJECT_BINDING_ACCOUNT_RE.test(b.account)) {
        return refuse('subjectBinding.account must be 1 to 100 characters of [A-Za-z0-9-]');
      }
      block.subjectBinding = { account: b.account.toLowerCase() };
    } else {
      const S = SUBJECT_BINDING_SALT_BOUNDS;
      if (typeof b.salt !== 'string' || b.salt.length < S.min || b.salt.length > S.max) {
        return refuse(`subjectBinding.salt must be a string of ${S.min} to ${S.max} characters`);
      }
      if (typeof b.digest !== 'string' || !SUBJECT_BINDING_DIGEST_RE.test(b.digest)) {
        return refuse('subjectBinding.digest must be 43 base64url characters');
      }
      block.subjectBinding = { salt: b.salt, digest: b.digest };
    }
  }
  if (r.reach !== undefined) {
    const reach = r.reach as Record<string, unknown> | null;
    if (reach == null || typeof reach !== 'object' || Array.isArray(reach) ||
        typeof reach.id !== 'string' || !LAUNCH_REACH_ID_RE.test(reach.id)) {
      return refuse('reach must be { id } with 1 to 128 characters of [A-Za-z0-9_-]');
    }
    block.reach = { id: reach.id };
  }
  if (r.display !== undefined) {
    const d = r.display as Record<string, unknown> | null;
    const B = LAUNCH_DISPLAY_BOUNDS;
    if (d == null || typeof d !== 'object' || Array.isArray(d)) return refuse('display must be an object');
    const entries = Object.entries(d);
    if (entries.length > B.languages) return refuse(`display has more than ${B.languages} languages`);
    if (entries.some(([, text]) => typeof text !== 'string' || text.length > B.length)) {
      return refuse(`display texts must be strings of at most ${B.length} characters`);
    }
    block.display = Object.fromEntries(entries) as Record<string, string>;
  }
  const blockSize = jsonSize(block, 'the answer');
  if (blockSize > MAX_LAUNCH_BLOCK_BYTES) return refuse(`the answer is ${blockSize} bytes of JSON, over ${MAX_LAUNCH_BLOCK_BYTES}`);
  return { ok: true, launch: frozenGrantState(JSON.parse(JSON.stringify(block)) as VerifiedLaunch) };
}
