/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * OAuth2 glue: `revokeChain`, the collapse of a refresh chain on detected
 * refresh-token reuse, without a MethodContext: delete the durable
 * data-grant + all live oauth session accesses for (user, client) + their
 * descendants through the accesses.delete teardown, invalidate the access
 * cache cluster-wide, then best-effort notify the counterparty app. And
 * `revokeSession`, the deletion of one session on the client's own
 * revocation (RFC 7009) of its access token or of the refresh token backing
 * it: that chain ends, the consent grant and the client's other sessions stay.
 */

import type { DataGrant, GlueEnv } from './types.ts';
import * as oauth2 from 'oauth2';
import { peerFetch } from 'business/src/outbound/peerFetch.ts';
import { parseAccessRef } from 'business/src/accesses/refs.ts';
import cache from 'cache';
import { pubsub, USERNAME_BASED_ACCESSES_CHANGED } from 'messages';
import { fromCallback } from 'utils';
// The teardown accesses.delete uses (webhooks, aliases, index, scrub, cache).
import { accessChainIds, releaseAliasesIfUnused } from '../../methods/helpers/accessDeletion.ts';
import { deleteAccessChainRecorded, recordAccessWrite } from '../../methods/helpers/accessWriteAudit.ts';
// CMC back-channel revoke notify: pure DI HTTP sender, no MethodContext needed.
import * as cmc from 'cmc';
import * as cmcRelationshipKey from 'cmc/src/relationshipKey.ts';
import * as cmcPeerEndpoints from 'cmc/src/peerEndpoints.ts';
import { selfIdentityHost } from '../../methods/helpers/selfIdentityHost.ts';
import { accessesRepo } from './types.ts';

const cmcOutbound = cmc.outbound;
const REUSE = { source: 'oauth2', cause: 'refresh-token-reuse' } as const;

/** The session glue revokeSession needs (see sessions.ts). */
type SessionLookup = {
  resolveUsername: (userId: string) => Promise<string | null>;
  findOAuthSessionAccess: (userId: string, username: string, accessId: string, clientId: string) => Promise<DataGrant | null>;
};

export function createRevoke (env: GlueEnv, sessions?: SessionLookup) {
  const { config, storageLayer, logger } = env;

  // ---------------------------------------------------------------------
  // revokeSession: RFC 7009 revocation by the client of an access token, or
  // of the refresh token backing the session. The session is deleted through
  // the accesses.delete teardown, which also ends its refresh chain.
  // Resolves to whether a session was deleted.
  // ---------------------------------------------------------------------
  async function revokeSession ({ userId, accessId, clientId }: {
    userId: string; accessId: string; clientId: string;
  }): Promise<boolean> {
    if (sessions == null) throw new Error('oauth2.revokeSession: session lookup not wired');
    const username = await sessions.resolveUsername(userId);
    if (username == null) return false;
    const access = await sessions.findOAuthSessionAccess(userId, username, accessId, clientId);
    if (access == null || access.deleted != null) return false;
    const outcome = await deleteAccessChainRecorded({ id: userId, username }, { id: accessId }, { source: 'oauth2', cause: 'client-revocation' });
    return outcome.deleted;
  }

  async function revokeChain ({ userId, username, clientId, dataGrantAccessId }: {
    userId: string; username: string; clientId: string; dataGrantAccessId?: string;
  }): Promise<void> {
    const accessesRepository = accessesRepo(storageLayer, 'oauth2.revokeChain');
    const user = { id: userId, username };

    // 1. Read the data-grant head BEFORE deleting (need clientData.cmc for the
    //    notify). Raw null-tolerant findOne, NOT readDataGrantHead, which throws
    //    on exactly the deleted/expired state a revoke must tolerate.
    let dataGrant: DataGrant | null = null;
    if (dataGrantAccessId != null) {
      const base = parseAccessRef(dataGrantAccessId).base;
      dataGrant = await fromCallback((cb: (e: unknown, r: DataGrant | null) => void) =>
        accessesRepository.findOne(user, { id: base }, null, cb));
    }

    // 2. Delete through the teardown accesses.delete uses (accessDeletion.ts):
    //    webhooks stopped, aliases released, breach-scope index tombstoned,
    //    credential URLs scrubbed, cache busted per token. The data-grant goes
    //    first and takes the sessions minted under it with their sub-accesses
    //    (a stolen session can mint shared sub-accesses; leaving them alive =
    //    incomplete revoke); then any live session of this client still left
    //    (minted under another grant of the client, or before sessions named
    //    their grant), with its own sub-accesses.
    // The aliases the chain holds (a pseudonymous grant and its sessions carry
    // one), released once their last holder is gone: the teardown does it,
    // and so does the end of this function, for a chain the bare fallback
    // below soft-deleted.
    const aliases: string[] = typeof dataGrant?.alias === 'string' ? [dataGrant.alias] : [];
    if (dataGrant != null && typeof dataGrant.id === 'string' && dataGrant.deleted == null) await deleteOrForce(dataGrant);
    for (const session of await liveSessions()) {
      if (typeof session.alias === 'string') aliases.push(session.alias);
      await deleteOrForce(session);
    }
    try {
      await releaseAliasesIfUnused(user, aliases);
    } catch (err: unknown) {
      logger.warn('oauth2.revokeChain: the chain\'s aliases could not be released', err);
    }

    async function liveSessions (): Promise<DataGrant[]> {
      const sessions: DataGrant[] = (await fromCallback((cb: (e: unknown, r: DataGrant[] | null) => void) =>
        accessesRepository.find(user, { type: 'app', name: 'oauth:' + clientId, deleted: null }, null, cb))) ?? [];
      return sessions.filter((s) => typeof s.id === 'string');
    }
    // A failing side effect (a webhook store error) must not leave the chain
    // alive: fall back to the bare soft-delete of the whole chain (the access,
    // what it manages, the grant's sessions and what they created).
    async function deleteOrForce (access: DataGrant): Promise<void> {
      const id = access.id;
      try {
        await deleteAccessChainRecorded(user, { id }, REUSE);
      } catch (err: unknown) {
        logger.warn('oauth2.revokeChain: teardown of ' + id + ' failed, soft-deleting its chain bare', err);
        // Gone already: deleteAccessChainRecorded recorded it, a late side effect failed.
        const live = await fromCallback((cb: (e: unknown, r: DataGrant | null) => void) =>
          accessesRepository.findOne(user, { id }, null, cb));
        let ids = [id];
        try { ids = await accessChainIds(user, id); } catch (readErr: unknown) {
          logger.warn('oauth2.revokeChain: could not read the chain of ' + id + ', soft-deleting it alone', readErr);
        }
        for (const chainId of ids) {
          await fromCallback((cb: (e: unknown, r?: unknown) => void) => accessesRepository.delete(user, { id: chainId }, cb));
        }
        if (live != null) await recordAccessWrite(userId, 'accesses.deleted', { ...REUSE, access, related: ids });
      }
    }

    // 3. Cache invalidation (MANDATORY): the cache validates a token on `expires`
    //    only, never `deleted`, so soft-deleted rows keep validating from cache.
    //    unsetUserData clears every access-logic for the user cluster-wide,
    //    covering a row the bare fallback above deleted.
    cache.unsetUserData(userId);
    pubsub.notifications.emit(username, USERNAME_BASED_ACCESSES_CHANGED);
    await oauth2.emitAudit('oauth.token.revoked', { clientId, userId, reason: 'refresh-token reuse detected' });

    // 5. CMC back-channel notify (best-effort). The peer ENFORCES an inbound
    //    revoke it accepts (handleIncomingRevoke tears down the back-channel
    //    access it holds), which is what a user-initiated revoke does too: the
    //    data-grant deleted above held this side's only pointer to that access.
    //    apiEndpoint is null until the app completed the back-channel handshake
    //    → skip quietly; delivery failure never rolls back.
    const cmcCd = dataGrant?.clientData?.cmc;
    // The token-bearing endpoint is the grant's server-only `peerEndpoints`
    // (read before the deletion above).
    const apiEndpoint = cmcPeerEndpoints.peerApiEndpointOf(dataGrant as unknown as Parameters<typeof cmcPeerEndpoints.peerApiEndpointOf>[0]);
    if (dataGrant != null && typeof apiEndpoint === 'string' && apiEndpoint.length > 0) {
      // Same content as a user-initiated revoke (cmc handleRevoke): `accessId`
      // is required by the revoke content schema and `reason` is a localized
      // object, so the peer's inbox accepts the write; the correlation ids let
      // the peer match THIS relationship.
      const revokeContent: Record<string, unknown> = {
        accessId: dataGrant.id,
        from: { username, host: selfHost(username) },
        reason: { en: 'Refresh-token reuse was detected; this consent was revoked.' },
      };
      for (const key of ['appCode', 'offerEventId', 'acceptEventId', 'inviteEventId'] as const) {
        const value = (cmcCd as Record<string, unknown> | undefined)?.[key];
        if (typeof value === 'string') revokeContent[key] = value;
      }
      const revokedScope = cmcRelationshipKey.scopeOfAccess(dataGrant as unknown as Parameters<typeof cmcRelationshipKey.scopeOfAccess>[0]);
      if (typeof revokedScope === 'string') revokeContent.scopeStreamId = revokedScope;
      try {
        // postToPeer returns a discriminated union: it does NOT throw on an HTTP
        // or network failure, so check the result explicitly (the catch only sees
        // apiEndpoint-parse throws). Best-effort: a failed notify never rolls back.
        const delivery = await cmcOutbound.postToPeer({
          apiEndpoint,
          path: 'events',
          body: { streamIds: [':_cmc:inbox'], type: 'consent/revoke-cmc', content: revokeContent },
          deps: { fetch: peerFetch, timeoutMs: 15000, logger },
        });
        if (delivery != null && delivery.ok === false) {
          logger.warn('oauth2.revokeChain: CMC revoke notify not delivered', delivery);
        }
      } catch (err: unknown) { logger.warn('oauth2.revokeChain: CMC revoke notify failed', err); }
    } else {
      logger.debug('oauth2.revokeChain: data-grant has no counterparty apiEndpoint, CMC notify skipped');
    }
  }

  // Self-identity host for the CMC notify `from`, derived like
  // cmcSelfIdentityFor. The per-user `{username}` template (DNS-per-user
  // deploys) resolves to the real name, not a literal placeholder.
  function selfHost (username: string): string {
    return selfIdentityHost(config, username);
  }

  return { revokeChain, revokeSession };
}
