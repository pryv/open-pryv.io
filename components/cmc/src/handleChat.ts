/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
import type { CmcLogger, FetchLike, CmcAccessLike as AccessLike } from './_types.ts';
import { retryAfterOf } from './outbound.ts';
import type { PeerHostPolicy } from 'business/src/outbound/peerAllowList.ts';

const require = createRequire(import.meta.url);

/**
 * CMC plugin — handleChat entry point.
 *
 * Triggered when an app writes `message/chat-cmc` to its OWN per-counterparty
 * chat stream:
 *
 *   :_cmc:apps:<app-code>:[<user-path>:]chats:<counterparty-slug>
 *
 * The handler:
 *   1. Parses the trigger stream-id (chatOrchestration.parseChatStreamId).
 *   2. Resolves the user's counterparty-access for this (appCode,
 *      counterparty) pair.
 *   3. Reads remote apiEndpoint + remoteChatStreamId off the access's
 *      clientData.cmc.counterparty (stamped at acceptance time).
 *   4. POSTs message/chat-cmc to the peer's chats stream via outbound.
 *
 * Same shape as handleSystemEvent. Kept separate so future divergence
 * (e.g. chats may need local read-receipt sentinels; system messages
 * don't) is a localised change.
 */

const C = require('./constants.ts');
const chatOrch = require('./chatOrchestration.ts');
const relationshipKey = require('./relationshipKey.ts');
const peerEndpoints: typeof import('./peerEndpoints.ts') = require('./peerEndpoints.ts');
const peerHostGate: typeof import('./peerHostGate.ts') = require('./peerHostGate.ts');
const { CmcErrorIds } = require('./errorIds.ts');
const { forwardedSentByOf }: { forwardedSentByOf: (v: unknown) => ForwardedSentBy | null } = require('./hooks.ts');

type Counterparty = { username: string; host: string };
type ForwardedSentBy = Counterparty | { pseudonym: string };

type ChatHandlerResult =
  | {
    ok: true;
    eventType: string;
    remoteEventId?: string;
  }
  | {
    ok: false;
    reason: string;
    detail?: Record<string, unknown>;
  };

type ChatContent = { content?: unknown; [k: string]: unknown };
type ParsedChatStreamId = {
  appCode: string;
  // The per-request scope prefix — the relationship's identity. Returned by
  // parseChatStreamId all along; it simply used to be discarded here.
  scopeStreamId: string;
  counterpartySlug: string;
  counterparty: { username: string; hostSlug: string; [k: string]: unknown };
  [k: string]: unknown;
};
type DeliveryResult = { ok: boolean; status?: number; reason?: string; retryAfterMs?: number; body?: { event?: { id?: string; [k: string]: unknown } } & Record<string, unknown> };

/** A 400 `invalid-parameters-format` answer (the content refused by the peer's event-type validation). */
function isContentFormatRefusal (delivery: DeliveryResult): boolean {
  if (delivery.ok || delivery.status !== 400) return false;
  const error = (delivery.body as { error?: { id?: unknown } } | undefined)?.error;
  return error?.id === 'invalid-parameters-format';
}

/**
 * Handle a `message/chat-cmc` trigger event.
 */
async function handleChat (params: {
  userId: string;
  triggerEvent: { id?: string; type: string; content: ChatContent; streamIds?: string[] };
  selfIdentity: Counterparty;
  deps: {
    mall: { accesses: { get: (userId: string, params?: Record<string, unknown>) => Promise<AccessLike[]> } };
    fetch: FetchLike;
    timeoutMs?: number;
    logger?: CmcLogger;
    peerPolicy?: PeerHostPolicy;
  };
}): Promise<ChatHandlerResult> {
  const { userId, triggerEvent, selfIdentity, deps } = params;

  if (triggerEvent.type !== C.ET_CHAT) {
    return { ok: false, reason: 'cmc-handler-wrong-type', detail: { type: triggerEvent.type } };
  }

  // Pick the chat stream from the trigger's streamIds.
  const streamIds = Array.isArray(triggerEvent.streamIds) ? triggerEvent.streamIds : [];
  let parsed: ParsedChatStreamId | null = null;
  for (const sid of streamIds) {
    parsed = chatOrch.parseChatStreamId(sid);
    if (parsed != null) break;
  }
  if (parsed == null) {
    return { ok: false, reason: 'cmc-chat-stream-not-chat', detail: { streamIds } };
  }

  // Resolve the counterparty access. Match on (username, slugifyHost(host),
  // appCode) — the access's stored hostSlug must round-trip from the live host.
  const accessesList = await deps.mall.accesses.get(userId, {});
  // Resolve by the relationship's scope, not by (peer, appCode): the trigger
  // arrived on `<scope>:chats:<peer>`, so the scope says which of this peer's
  // relationships this message belongs to. Same selector the inbound
  // back-channel matcher uses, so the two cannot disagree about which grant
  // serves a relationship.
  const chosen: AccessLike | null = relationshipKey.selectRelationshipAccess({
    accesses: accessesList,
    counterparty: parsed.counterparty,
    scopeStreamId: parsed.scopeStreamId,
    appCode: parsed.appCode,
    logger: deps.logger,
  });
  if (chosen == null) {
    // A chat addressed to a member of the group: no chat channel exists
    // toward a membership access in this release.
    const member = relationshipKey.selectRelationshipAccess({
      accesses: accessesList,
      role: C.ROLE_MEMBER,
      counterparty: parsed.counterparty,
      scopeStreamId: parsed.scopeStreamId,
      appCode: parsed.appCode,
    });
    if (member != null) {
      return { ok: false, reason: CmcErrorIds.MEMBER_CHANNEL_NOT_SUPPORTED, detail: { accessId: member.id } };
    }
    return {
      ok: false,
      reason: 'cmc-chat-counterparty-access-not-found',
      detail: {
        appCode: parsed.appCode,
        counterpartySlug: parsed.counterpartySlug,
      }
    };
  }

  const cmc = chosen.clientData?.cmc;

  // Nothing is delivered to a platform the operator's list excludes.
  const notAllowed = peerHostGate.peerHostFailure(deps, cmc?.counterparty?.host, { userId, stage: 'relationship', direction: 'outbound' });
  if (notAllowed != null) return notAllowed;

  // Features gating — the offer's negotiated `features.chat` is the
  // relationship's binding contract ("an access is a contract that
  // MUST be true"). When the counterparty access carries
  // `clientData.cmc.features.chat === false`, the send is rejected so
  // the documented feature flag isn't a silent no-op. Absent / `true`
  // → permit (default-permit on omission to match offer-side default).
  if (cmc?.features?.chat === false) {
    return { ok: false, reason: 'cmc-chat-disabled', detail: { accessId: chosen.id } };
  }

  const remoteApiEndpoint: string | undefined = peerEndpoints.peerEndpointOf(chosen, 'counterparty');
  const remoteChatStreamId: string | undefined = cmc?.counterparty?.remoteChatStreamId;
  if (typeof remoteApiEndpoint !== 'string' || remoteApiEndpoint.length === 0) {
    return { ok: false, reason: 'cmc-chat-no-remote-apiendpoint', detail: { accessId: chosen.id } };
  }
  if (typeof remoteChatStreamId !== 'string' || remoteChatStreamId.length === 0) {
    return { ok: false, reason: 'cmc-chat-no-remote-chat-stream', detail: { accessId: chosen.id } };
  }

  // Body shape mirrors chatOrchestration.deliverChatToPeer but we pass the
  // full payload through so apps can attach metadata (attachments, etc.).
  const content = triggerEvent.content?.content;
  // A member's reply relayed as the group: what the group discloses of who
  // wrote it travels with it, as recorded on the stored message when it was
  // written (stamped on this core from the membership and the group's
  // setting, never client-supplied): the account, a pseudonym, or nothing.
  // A retry delivers the same, whatever the setting says now.
  const sentBy = forwardedSentByOf(triggerEvent.content?.sentBy);
  let delivery: DeliveryResult;
  try {
    const deliver = (withSentBy: ForwardedSentBy | null) => chatOrch.deliverChatToPeer({
      remoteApiEndpoint,
      remoteChatStreamId,
      content,
      selfIdentity,
      sentBy: withSentBy,
      deps,
    });
    delivery = await deliver(sentBy);
    // A peer core that validates the content against an event-type catalogue
    // older than the pseudonym (a release before the receiving-side check,
    // before the catalogue that carries it is published) refuses `{ pseudonym }`
    // as an invalid content: sent once more without `sentBy`, the message
    // arrives unattributed (never with more than the group's setting allows).
    if (sentBy != null && 'pseudonym' in sentBy && isContentFormatRefusal(delivery)) {
      deps.logger?.info?.('cmc/handleChat: the peer refused the pseudonym; sent again without sentBy', { status: delivery.status });
      delivery = await deliver(null);
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, reason: 'cmc-handler-delivery-threw', detail: { message } };
  }

  if (!delivery.ok) {
    const detail: { status?: number; peerReason?: string; retryAfterMs?: number } = { status: delivery.status, peerReason: delivery.reason };
    // A 408 / 429 with Retry-After: the retry queue waits at least that long.
    const retryAfterMs = retryAfterOf(delivery);
    if (retryAfterMs != null) detail.retryAfterMs = retryAfterMs;
    return {
      ok: false,
      reason: delivery.reason === 'refused' ? CmcErrorIds.HANDLER_DESTINATION_REFUSED : 'cmc-handler-delivery-failed',
      detail,
    };
  }

  return {
    ok: true,
    eventType: triggerEvent.type,
    remoteEventId: delivery.body?.event?.id,
  };
}

export {
  handleChat,
};
