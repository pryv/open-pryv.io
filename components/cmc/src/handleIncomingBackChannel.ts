/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
import type { CmcLogger, CmcAccessLike as AccessLike, MallAccessesLike, MallEventsLike, CmcClientData, CounterpartyRef, VerifyCounterparty } from './_types.ts';
import type { MemberSweep } from './memberSweep.ts';
import type { PeerHostPolicy } from 'business/src/outbound/peerAllowList.ts';

const require = createRequire(import.meta.url);

/**
 * CMC plugin: accepter-side handler for `consent/back-channel-cmc` events
 * arriving on the accepter's `:_cmc:inbox`.
 *
 * Context: handleAccept on the accepter creates the data-grant access
 * with `clientData.cmc.counterparty = {username, host}` but no
 * apiEndpoint / remote stream-ids: the requester hasn't minted the
 * back-channel yet. After handleIncomingAccept on the requester mints
 * it, the requester POSTs `consent/back-channel-cmc` to the accepter's inbox
 * via the data-grant URL (which carries `:_cmc:inbox` create-only
 * specifically for this handshake step). This handler picks that event
 * up, takes the data-grant access the delivery was written with (or, for a
 * delivery without a resolvable writer, the one matching the counterparty
 * and the relationship's scope), checks the delivered endpoint against the
 * counterparty's verified one, and stamps:
 *
 *   clientData.cmc.counterparty.apiEndpoint   (without its token)
 *   clientData.cmc.counterparty.verifiedEndpoint
 *   clientData.cmc.counterparty.remoteChatStreamId
 *   clientData.cmc.counterparty.remoteCollectorStreamId
 *   clientData.cmc.backChannelApiEndpoint     (without its token)
 *   peerEndpoints                             (the token-bearing URL, server-only)
 *
 * After this update, the accepter's chat / system handlers can resolve
 * a remote endpoint to POST to (the requester's back-channel URL on
 * the requester's side), completing the bidirectional channel.
 *
 * The arrival is also the proof that the requester took this grant's
 * accept: any older grant of the same relationship (same role, counterparty
 * and scope; the person accepted twice) is then ended, see replacedGrants.ts.
 */

const C = require('./constants.ts');
const slugMod = require('./slug.ts');
const relationshipKey = require('./relationshipKey.ts');
const peerEndpoints: typeof import('./peerEndpoints.ts') = require('./peerEndpoints.ts');
// Through the module object, so a test standing for an older core can turn
// the rule off at call time (replacedGrants.setOlderPeerForTests).
const replacedGrants: typeof import('./replacedGrants.ts') = require('./replacedGrants.ts');
const counterpartyIdentity: typeof import('./counterpartyIdentity.ts') = require('./counterpartyIdentity.ts');
const peerHostGate: typeof import('./peerHostGate.ts') = require('./peerHostGate.ts');
const { CmcErrorIds } = require('./errorIds.ts');

type Counterparty = {
  username: string;
  host: string;
  apiEndpoint?: string;
  remoteChatStreamId?: string;
  remoteCollectorStreamId?: string;
  verifiedEndpoint?: string;
};
type AccessClientData = { cmc?: CmcClientData; [k: string]: unknown };

type MallLike = { accesses: MallAccessesLike; events?: MallEventsLike };

type BackChannelEventContent = {
  from?: { username?: unknown; host?: unknown };
  apiEndpoint?: unknown;
  remoteChatStreamId?: string;
  remoteCollectorStreamId?: string;
  appCode?: string;
  // The relationship this delivery belongs to. Absent from older senders,
  // in which case the scope is derived from the channel stream-ids above.
  scopeStreamId?: string;
};

type IncomingBackChannelResult =
  | {
    ok: true;
    dataGrantAccessId: string;
    counterparty: { username: string; host: string };
    // The older grants of the same relationship this delivery ended.
    replacedAccessIds?: string[];
  }
  | {
    ok: false;
    reason: string;
    detail?: unknown;
  };

async function handleIncomingBackChannel (params: {
  userId: string;
  event: { type: string; content: BackChannelEventContent; streamIds?: string[]; createdBy?: string };
  deps: {
    mall: MallLike;
    logger?: CmcLogger;
    notifyEventChanged?: (userId: string, event: { id?: string }) => void;
    // A replaced membership is offboarded (its member accesses swept).
    memberSweep?: Partial<Pick<MemberSweep, 'sweepMembership'>>;
    // The identity check for a grant recorded without `verifiedEndpoint`.
    verifyCounterparty?: VerifyCounterparty;
    // Which platforms this one exchanges with (peerHostGate.ts).
    peerPolicy?: PeerHostPolicy;
  };
}): Promise<IncomingBackChannelResult> {
  const { userId, event, deps } = params;

  if (event.type !== C.ET_BACK_CHANNEL) {
    return { ok: false, reason: 'cmc-back-channel-wrong-type', detail: { type: event.type } };
  }

  // Only honour a back-channel delivered on :_cmc:inbox.
  //
  // Dispatch routes this event type by type alone, regardless of the stream it
  // landed on, and `content.from` is server-stamped (by inboxWriteHook) ONLY
  // for inbox writes. On other CMC-writable streams the sender controls `from`
  // outright, so without this gate a peer holding any CMC access can deliver
  // a back-channel claiming to be someone else and have it applied to a
  // relationship that is not theirs, redirecting that relationship's traffic
  // to an endpoint of their choosing.
  //
  // Absent streamIds is tolerated for direct unit-test invocation; every
  // persisted event carries at least one stream, and the retry queue preserves
  // them, so the gate is effective on every live path.
  const streamIds = event.streamIds;
  if (Array.isArray(streamIds) && !streamIds.includes(C.NS_INBOX)) {
    return {
      ok: false,
      reason: 'cmc-back-channel-wrong-stream',
      detail: { streamIds },
    };
  }

  const c: BackChannelEventContent = event.content || {};
  const from = c.from;
  if (from == null || typeof from.username !== 'string' || typeof from.host !== 'string') {
    return { ok: false, reason: 'cmc-back-channel-from-missing' };
  }
  const fromUsername: string = from.username;
  const fromHost: string = from.host;
  const apiEndpoint = c.apiEndpoint;
  if (typeof apiEndpoint !== 'string' || apiEndpoint.length === 0) {
    return { ok: false, reason: 'cmc-back-channel-no-apiendpoint' };
  }
  const remoteChatStreamId = c.remoteChatStreamId;
  const remoteCollectorStreamId = c.remoteCollectorStreamId;

  if (typeof deps.mall.accesses.get !== 'function') {
    return { ok: false, reason: 'cmc-back-channel-mall-no-get' };
  }

  // Find the data-grant access for this delivery. The accepter's
  // data-grant access has a relationship role (clientData.cmc.role
  // 'counterparty', or 'member' on a group account) AND the counterparty
  // {username, host} we're being told about.
  const accesses = await deps.mall.accesses.get(userId, {});

  // Which relationship is this delivery for? The sender names it directly
  // when it is new enough; otherwise its scope is recoverable from the
  // channel stream-ids it is telling us about.
  const deliveryScope: string | null =
    (typeof c.scopeStreamId === 'string' && c.scopeStreamId.length > 0 ? c.scopeStreamId : null) ??
    relationshipKey.scopeOfChannelStream(remoteChatStreamId) ??
    relationshipKey.scopeOfChannelStream(remoteCollectorStreamId);

  // The requester delivers its back-channel THROUGH the grant it received,
  // so the access the delivery was written with is the one to stamp. Bound to
  // it whenever that access is a relationship access (the live path); the
  // identity-and-scope selector stays for a delivery without a resolvable
  // writer (unit invocations, retries of older snapshots). A member's plugin
  // delivers to the group the same way: the membership access is the writer.
  const writerId = typeof event.createdBy === 'string' ? event.createdBy.split(' ')[0] : null;
  const writer = writerId == null ? null : accesses.find((a) => a?.id === writerId) ?? null;
  const writerRole = writer?.clientData?.cmc?.role;
  const chosen: AccessLike | null = (writer != null && typeof writerRole === 'string' && C.RELATIONSHIP_ROLES.includes(writerRole))
    ? writer
    : relationshipKey.selectRelationshipAccess({
      accesses,
      role: C.RELATIONSHIP_ROLES,
      counterparty: { username: fromUsername, hostSlug: slugMod.slugifyHost(fromHost) },
      scopeStreamId: deliveryScope,
      appCode: c.appCode,
      // The peer derived this independently and may have fallen back to
      // 'unknown'; it must not be able to drop the handshake.
      appCodeAuthoritative: false,
      logger: deps.logger,
    });
  if (chosen == null) {
    return {
      ok: false,
      reason: 'cmc-back-channel-data-grant-not-found',
      detail: { from, appCode: c.appCode, scopeStreamId: deliveryScope },
    };
  }

  if (typeof deps.mall.accesses.update !== 'function') {
    return { ok: false, reason: 'cmc-back-channel-mall-no-update' };
  }

  const existingCmc: CmcClientData = chosen.clientData?.cmc || {};
  const existingCp: CounterpartyRef = existingCmc.counterparty || { username: fromUsername, host: fromHost };
  const notAllowed = peerHostGate.peerHostFailure(deps, existingCp.host ?? fromHost, { userId, stage: 'relationship', direction: 'inbound' });
  if (notAllowed != null) return notAllowed;
  // The delivered endpoint must be the one the relationship's counterparty
  // was verified on (counterpartyIdentity.ts): the grant's recorded
  // `verifiedEndpoint`, compared without any call; for a grant recorded
  // before that stamp, the grant's counterparty is verified against the
  // delivered endpoint now. Nothing is stamped or ended otherwise.
  const deliveredEndpoint = counterpartyIdentity.endpointIdentity(apiEndpoint);
  let verifiedEndpoint: string | null = null;
  if (typeof existingCp.verifiedEndpoint === 'string' && existingCp.verifiedEndpoint.length > 0) {
    if (deliveredEndpoint == null || deliveredEndpoint !== counterpartyIdentity.endpointIdentity(existingCp.verifiedEndpoint)) {
      return endpointMismatch(chosen, apiEndpoint, deps.logger);
    }
    verifiedEndpoint = deliveredEndpoint;
  } else {
    const verdict = await counterpartyIdentity.verifyCounterparty(deps, {
      claimed: { username: existingCp.username ?? fromUsername, host: existingCp.host ?? fromHost },
      endpoint: apiEndpoint,
    });
    if (!verdict.ok) {
      if (verdict.reason === 'unavailable') return counterpartyIdentity.failureOf(verdict);
      return endpointMismatch(chosen, apiEndpoint, deps.logger, verdict.cause);
    }
    verifiedEndpoint = verdict.endpointIdentity;
  }
  // `clientData` names the endpoint without its token; the token-bearing URL
  // is the server-only `peerEndpoints` (sealed at rest, never returned).
  const namedEndpoint = peerEndpoints.clientDataEndpoint(apiEndpoint);
  // The identity stays the one recorded on the grant (stamped when the grant
  // was made); the delivery's `from` only selects it.
  const updatedCp: Counterparty = {
    ...existingCp,
    username: existingCp.username ?? fromUsername,
    host: existingCp.host ?? fromHost,
    apiEndpoint: namedEndpoint,
    verifiedEndpoint,
    remoteChatStreamId: remoteChatStreamId ?? existingCp.remoteChatStreamId,
    remoteCollectorStreamId: remoteCollectorStreamId ?? existingCp.remoteCollectorStreamId,
  };
  // A grant minted before the accepter derived its app-code from the offer's
  // origin stream may carry the requester's self-declared app id instead.
  // Realign it when the delivery is bound to its writer and the requester's
  // app-code is the one the grant's own stamped scope already names: the
  // value is then confirmed by this side's record, not taken on trust.
  const ownScope = typeof existingCmc.scopeStreamId === 'string' ? existingCmc.scopeStreamId : null;
  const realignedAppCode = (chosen === writer && typeof c.appCode === 'string' && c.appCode.length > 0 &&
      c.appCode !== existingCmc.appCode && ownScope != null && C.getAppCode(ownScope) === c.appCode)
    ? { appCode: c.appCode }
    : {};
  const updatedClientData: AccessClientData = {
    ...(chosen.clientData || {}),
    cmc: {
      ...existingCmc,
      ...realignedAppCode,
      counterparty: updatedCp,
      backChannelApiEndpoint: namedEndpoint,
    },
  };

  try {
    await deps.mall.accesses.update(userId, {
      id: chosen.id,
      update: {
        clientData: updatedClientData,
        peerEndpoints: peerEndpoints.withPeerEndpoints(chosen, { counterparty: apiEndpoint, backChannel: apiEndpoint }),
      },
    });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      reason: 'cmc-back-channel-update-failed',
      detail: { accessId: chosen.id, message },
    };
  }

  // The requester took THIS grant's accept (its back-channel arrived through
  // it): the older grants of the same relationship are replaced and ended
  // (replacedGrants.ts). Only when the delivery is bound to its writer: the
  // selector fallback is a guess, and a guess never deletes anything.
  let replacedAccessIds: string[] | undefined;
  if (chosen === writer) {
    const replaced = await replacedGrants.endReplacedGrants({
      userId,
      keeper: chosen,
      // Only grants of this same endpoint (the same account) are replaced.
      keeperEndpoint: verifiedEndpoint,
      accesses,
      deps: { mall: deps.mall, logger: deps.logger, notifyEventChanged: deps.notifyEventChanged, memberSweep: deps.memberSweep },
    });
    if (replaced.ended.length > 0) replacedAccessIds = replaced.ended;
    if (replaced.failed.length > 0) {
      // The stamp stands. Retryable: the dispatch queues this delivery and a
      // retry stamps again (idempotent) and ends what is left.
      return {
        ok: false,
        reason: 'cmc-back-channel-replace-failed',
        detail: { dataGrantAccessId: chosen.id, failedAccessIds: replaced.failed.map((f) => f.accessId), endedAccessIds: replaced.ended },
      };
    }
  }

  return {
    ok: true,
    dataGrantAccessId: chosen.id,
    counterparty: { username: updatedCp.username, host: updatedCp.host },
    ...(replacedAccessIds != null ? { replacedAccessIds } : {}),
  };
}

function endpointMismatch (grant: AccessLike, apiEndpoint: string, logger?: CmcLogger, cause?: string): IncomingBackChannelResult {
  const outbound = require('./outbound.ts');
  logger?.warn?.('cmc/handleIncomingBackChannel: a back-channel names another endpoint than the relationship\'s counterparty; refused', {
    dataGrantAccessId: grant.id, cause: cause ?? 'endpoint-mismatch',
  });
  return {
    ok: false,
    reason: CmcErrorIds.BACK_CHANNEL_ENDPOINT_MISMATCH,
    detail: { dataGrantAccessId: grant.id, endpoint: outbound.stripCredentials(apiEndpoint), ...(cause != null ? { cause } : {}) },
  };
}

export {
  handleIncomingBackChannel,
};
