/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * OAuth2 glue for token introspection (`POST /oauth2/introspect`, RFC 7662):
 *
 *   - `introspectAccess`: the session as the home core sees it, re-read from
 *     this core's storage: live, unexpired, and its consent grant (when it
 *     names one) still live; null otherwise.
 *   - `coreUrlFor`: the public URL of a core, for the wrong-core answers
 *     (null when the platform has no usable url for it).
 */

import type { DataGrant, GlueEnv } from './types.ts';
import { ApiEndpoint, coreUrls } from 'utils';
import { getPlatform } from 'platform';

/** The session glue introspection reads through (see sessions.ts). */
type SessionReads = {
  resolveUsername: (userId: string) => Promise<string | null>;
  findOAuthSessionAccess: (userId: string, username: string, accessId: string, clientId: string) => Promise<DataGrant | null>;
  readDataGrantHead: (userId: string, username: string, dataGrantAccessId: string) => Promise<DataGrant>;
  grantSubject: (grant: DataGrant, userId: string) => { subject: string; aliased: boolean; grantState?: unknown };
  storedSessionPermissions: (permissions: Array<Record<string, unknown>> | null | undefined) => Array<Record<string, unknown>>;
};

export function createIntrospect (_env: GlueEnv, sessions: SessionReads) {
  async function introspectAccess ({ userId, accessId, clientId, dataGrantAccessId }: {
    userId: string; accessId: string; clientId: string; dataGrantAccessId?: string;
  }): Promise<{
    permissions: Array<Record<string, unknown>>;
    created: number;
    expires: number;
    subject: string | null;
    aliased: boolean;
    grantState?: unknown;
    apiBase: string;
    dpopJkt?: string;
    subjectCreated?: number;
    launch?: { context: unknown; reach?: { id: string } };
    accessExchange?: boolean;
  } | null> {
    const username = await sessions.resolveUsername(userId);
    if (username == null) return null;
    const access = await sessions.findOAuthSessionAccess(userId, username, accessId, clientId);
    const now = Date.now() / 1000;
    if (access == null || access.deleted != null || typeof access.expires !== 'number' || access.expires <= now) return null;
    let subject: string | null = null;
    let aliased = false;
    let grantState: unknown;
    // The account's API base URL, without any credential: built on the
    // grant's alias when it has one, so an aliased grant never names the user.
    let apiBaseName = username;
    // The session row names its grant (authoritative over the index row's
    // copy), as at the token exchange.
    const grantId = access.clientData?.oauth?.dataGrantId ?? dataGrantAccessId;
    if (grantId != null) {
      try {
        const s = sessions.grantSubject(await sessions.readDataGrantHead(userId, username, grantId), userId);
        subject = s.subject;
        aliased = s.aliased;
        grantState = s.grantState;
        if (s.aliased) apiBaseName = s.subject;
      } catch (err: unknown) {
        if ((err as { code?: string } | null)?.code === 'data-grant-revoked') return null;
        throw err;
      }
    }
    return {
      // The same echo input as at the code exchange and at refresh: the
      // stored row, canonical, without the session's selfRevoke override.
      permissions: sessions.storedSessionPermissions(access.permissions),
      created: typeof access.created === 'number' ? access.created : 0,
      expires: access.expires,
      subject,
      aliased,
      grantState,
      apiBase: ApiEndpoint.build(apiBaseName, undefined),
      ...(typeof access.clientData?.dpop?.jkt === 'string' ? { dpopJkt: access.clientData.dpop.jkt } : {}),
      ...(typeof access.clientData?.oauth?.exchange?.subjectCreated === 'number' ? { subjectCreated: access.clientData.oauth.exchange.subjectCreated } : {}),
      // The session's launch context (a derived session carries its subject's).
      ...(access.clientData?.oauth?.launch != null && typeof access.clientData.oauth.launch === 'object'
        ? { launch: access.clientData.oauth.launch }
        : {}),
      // A session from a shared-access exchange (its client's role is checked).
      ...(access.clientData?.oauth?.accessExchange === true ? { accessExchange: true } : {}),
    };
  }

  /** Null when the platform has no usable url for that core (none, or this core's own). */
  async function coreUrlFor (coreId: string): Promise<string | null> {
    return coreUrls.usableCoreUrlOf(await getPlatform(), coreId);
  }

  return { introspectAccess, coreUrlFor };
}
