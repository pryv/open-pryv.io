/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * OAuth2 glue: shapes and small pure helpers shared by the glue modules
 * (`grants.ts`, `sessions.ts`, `revoke.ts`, `introspect.ts`) and the mount
 * (`../oauth2.ts`).
 */

import type { Permission } from 'business/src/types/public.ts';
import { permissionKey } from 'business/src/accesses/permissionSet.ts';

/** Registry clients: identity of the durable consent record (one per user and client). */
export const REGISTRY_GRANT_PREFIX = 'oauth-grant:';
export const REGISTRY_GRANT_DEVICE = 'oauth-grant';
/** The name of every access minted for a client (sessions, client_credentials): this prefix and the client id. */
export const SESSION_NAME_PREFIX = 'oauth:';
/**
 * The device name of a derived session (token exchange): this prefix and the
 * subject session's id, so (type, name, deviceName) is one row per subject
 * session and resource server.
 */
export const DERIVED_DEVICE_PREFIX = 'oauth-exchange:';
/**
 * The device name of a session obtained by exchanging a shared access: this
 * prefix, the access's base id and a digest of (resource, scope), so (type,
 * name, deviceName) is one row per access, caller, resource and scope.
 */
export const ACCESS_EXCHANGE_DEVICE_PREFIX = 'oauth-access-exchange:';
/**
 * The device name of a session a client bound to one account obtained by
 * `client_credentials`: this prefix, the grant's base id and a digest of the
 * scope's grammar tokens, so (type, name, deviceName) is one row per grant
 * and scope.
 */
export const CLIENT_CREDENTIALS_DEVICE_PREFIX = 'oauth-client-credentials:';

/**
 * Structural view of the members this module touches on a business
 * MethodContext (the runtime value comes from `require('business')`, which
 * is untyped through the createRequire shim). Modelling the used surface
 * keeps the wiring off `any` without importing the full class type.
 */
export type Ctx = {
  methodId: string | null;
  user: { id: string; username: string };
  access: unknown;
  /** Read the access from storage rather than from the access cache. */
  bypassAccessCache?: boolean;
  init: () => Promise<void>;
  retrieveExpandedAccess: (storage: unknown) => Promise<void>;
};

/** The API-method result shape this module reads (method-dependent, partial). */
export type OAuthMethodResult = {
  access?: DataGrant & { token?: unknown; apiEndpoint?: unknown };
  accesses?: DataGrant[];
  event?: { id?: unknown; content?: Record<string, unknown> };
};

/** Run an API method on an already-authenticated context. */
export type ApiRead = (context: Ctx, methodId: string, params: Record<string, unknown>) => Promise<OAuthMethodResult>;
/** The same, recorded in the audit log, except the refusals the caller expects. */
export type ApiWrite = (context: Ctx, methodId: string, params: Record<string, unknown>, options?: { expectedErrorIds?: string[] }) => Promise<OAuthMethodResult>;

/** The signed CMC offer material an /accept carries (see the oauth2 component). */
export type CmcOffer = {
  offerName: string;
  capabilityUrl: string;
  capabilityId: string | null;
  offerEventId: string | null;
  permissions: Array<Record<string, unknown>>;
};

/** A data-grant (or session) access row, as read back from accesses.get / findOne. */
export type DataGrant = {
  id: string;
  type?: string;
  name?: string;
  deviceName?: string | null;
  alias?: string | null;
  created?: number;
  createdBy?: unknown;
  token?: unknown;
  permissions?: Array<Record<string, unknown>>;
  deleted?: unknown;
  expires?: number | null;
  // Widened vs the narrow role/offer view: reuse-detection reads the CMC
  // counterparty back-channel address off the data-grant to notify the app.
  clientData?: {
    oauth?: {
      grantOf?: string;
      dataGrantId?: string;
      chain?: Array<Record<string, unknown>>;
      /** A registry grant's state, by extension name (written at each consent). */
      extensionData?: Record<string, unknown>;
      /** A session minted for a resource server (`aud` / `resource`): that resource server. */
      audience?: string;
      /** A derived session (token exchange): the subject session and its client. */
      exchange?: { subjectClientId?: string; subjectAccessId?: string; subjectCreated?: number };
      /**
       * A session obtained by exchanging a shared access (`dataGrantId` names
       * that access): an owner update of the access deletes it rather than
       * re-cutting it, and a purge of its client leaves the access alone.
       */
      accessExchange?: boolean;
      /**
       * A session a client bound to one account obtained by
       * `client_credentials`, under that account's grant (`dataGrantId`).
       */
      clientCredentials?: boolean;
      /**
       * The launch context of the authorization a session comes from (and of
       * an access such a session created): follows the session's authority
       * wherever it is copied.
       */
      launch?: { context: unknown; reach?: { id: string } };
      /**
       * The access's lineage (server-owned): `registry` (under a registry
       * client's consent), `cmc` (under an app-account client's cmc consent)
       * or `access` (an access-exchange session of an access not itself of
       * OAuth lineage). Absent on a row written before it existed.
       */
      lineage?: string;
    };
    dpop?: { jkt?: string };
    cmc?: {
      role?: string;
      offerEventId?: string;
      acceptEventId?: string;
      counterparty?: { apiEndpoint?: string };
      backChannelApiEndpoint?: string;
    }
  };
};

/** The storage-layer accesses repository surface the glue calls directly. */
export type AccessesRepo = {
  findOne: (user: { id: string; username: string }, query: Record<string, unknown>, opts: unknown, cb: (err: unknown, found: DataGrant | null) => void) => void;
  find: (user: { id: string; username: string }, query: Record<string, unknown>, opts: unknown, cb: (err: unknown, found: DataGrant[] | null) => void) => void;
  delete: (user: { id: string; username: string }, query: Record<string, unknown>, cb: (err: unknown) => void) => void;
  insertOne: (user: { id: string; username: string }, row: Record<string, unknown>, cb: (err: unknown, created: { id?: unknown; token?: unknown } | null) => void) => void;
  updateOne: (user: { id: string; username: string }, query: Record<string, unknown>, update: Record<string, unknown>, cb: (err: unknown) => void) => void;
  generateToken: () => string;
};

/** What every glue module receives from the mount. */
export type GlueEnv = {
  config: { get (key: string): unknown };
  storageLayer: unknown;
  logger: { warn: (...a: unknown[]) => void; debug: (...a: unknown[]) => void; info: (...a: unknown[]) => void };
  apiRead: ApiRead;
  apiWrite: ApiWrite;
};

/** The lineage an OAuth-lineage access records (`clientData.oauth.lineage`, see DataGrant). */
export type OAuthLineage = 'registry' | 'cmc' | 'access';

/** `value` when it is one of the three lineages, else null. */
export function validLineage (value: unknown): OAuthLineage | null {
  return value === 'registry' || value === 'cmc' || value === 'access' ? value : null;
}

/**
 * The lineage of the sessions of a consent grant: `registry` for a registry
 * client's grant (`clientData.oauth.grantOf`), `cmc` for an app-account
 * client's cmc consent grant (a counterparty grant without `grantOf`), and
 * `registry` for anything else (closed: such a session reads nothing under
 * the CMC namespace).
 */
export function lineageOfConsentGrant (row: DataGrant | null | undefined): OAuthLineage {
  const grantOf = row?.clientData?.oauth?.grantOf;
  if (typeof grantOf === 'string') return 'registry';
  if (row?.clientData?.cmc?.role === 'counterparty') return 'cmc';
  return 'registry';
}

/**
 * Session-credential selfRevoke override, applied at every session-access
 * mint (accept-time pre-mint, refresh-rotation re-mint, token-exchange
 * derived session). The offer's
 * `selfRevoke` feature binds the DURABLE consent capability (the data-grant),
 * not the ephemeral session credential: a client may always revoke its own
 * token, and the server itself relies on that to delete a pre-minted access
 * whose authorization code dies unexchanged. Any inherited `selfRevoke` entry
 * is replaced with an explicit allow; all other permissions pass through
 * verbatim. The data-grant keeps the offer's feature permissions untouched.
 * Other feature entries (e.g. `webhooks: forbidden`) bind the session
 * credential too, on purpose: only `selfRevoke` is overridden here.
 */
export function withSessionSelfRevoke (permissions: Array<Record<string, unknown>>): Array<Record<string, unknown>> {
  return permissions
    .filter((p) => p.feature !== 'selfRevoke')
    .concat([{ feature: 'selfRevoke', setting: 'allowed' }]);
}

/**
 * The comparison key of one permission entry: `permissionKey`, except a
 * `forcedStreams` entry, keyed by its sorted streams (it has no setting).
 */
export function comparablePermissionKey (p: Record<string, unknown>): string {
  return p?.feature === 'forcedStreams' && Array.isArray(p.streams)
    ? 'f|forcedStreams|' + JSON.stringify([...p.streams].sort())
    : permissionKey(p as unknown as Permission);
}

/**
 * Whether two permission sets hold the same entries (order and display names
 * ignored). A set whose duplicate entries a merge collapsed compares as
 * changed, so the merge result is written. A `forcedStreams` entry is
 * compared by its streams (`comparablePermissionKey`).
 */
export function samePermissionKeys (a: Array<Record<string, unknown>>, b: Array<Record<string, unknown>>): boolean {
  const ka: string[] = a.map(comparablePermissionKey);
  const kb = new Set<string>(b.map(comparablePermissionKey));
  return ka.length === kb.size && new Set(ka).size === kb.size && ka.every((k) => kb.has(k));
}

/** The storage-layer accesses repository, or a throw naming the caller. */
export function accessesRepo (storageLayer: unknown, caller: string): AccessesRepo {
  const repo = (storageLayer as { accesses?: AccessesRepo })?.accesses;
  if (repo == null) throw new Error(caller + ': storageLayer.accesses unavailable');
  return repo;
}
