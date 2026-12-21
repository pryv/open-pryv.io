/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * CMC plugin: the features of a relationship (`chat`, `systemMessaging`,
 * `reach`).
 *
 * The requester offers them (`content.request.features` on the
 * `consent/request-cmc`). `chat` and `systemMessaging` default to true when
 * absent, and the accepter may only narrow them: a `false` on the accept turns
 * a feature off, a `true` never turns on one the offer turned off. `reach` is
 * explicit on both sides: true only when the offer AND the accept say `true`,
 * so an accepting core or application that does not know it never grants it
 * by silence. The server resolves the features on each side from its own copy
 * of the offer and stamps the resolved value everywhere the relationship
 * records it (both relationship accesses, the accept trigger, the delivered
 * accept, the inbox mirror, the relationship record), so every reader sees
 * the same booleans.
 *
 * What the resolved value controls: `chat: false` provisions no per-peer chat
 * stream and no chat permission, and a counterparty's direct chat write is
 * refused; `systemMessaging: false` refuses user alerts / acks (the
 * collectors stream stays, scope requests ride it); `reach: true` lets an
 * application the requesting account authorized obtain short-lived read-only
 * accesses through the consent grant (the relationship reach methods), and
 * makes the accepting core refuse any access created through the grant
 * without a stamp naming who it is for.
 */

type Features = { chat: boolean; systemMessaging: boolean; reach: boolean };

type FeaturesLike = { chat?: unknown; systemMessaging?: unknown; reach?: unknown } | null | undefined;

function isPlainObject (value: unknown): value is Record<string, unknown> {
  return value != null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * The features an offer grants: `chat` and `systemMessaging` true unless the
 * offer's `request.features` sets them to `false`; `reach` true only when it
 * sets it to `true`. Takes the offer's `content` (or anything without a usable
 * `request.features`).
 */
function featuresFromOffer (offerContent: unknown): Features {
  const request = isPlainObject(offerContent) ? offerContent.request : null;
  const features = isPlainObject(request) && isPlainObject(request.features) ? request.features : {};
  return {
    chat: features.chat !== false,
    systemMessaging: features.systemMessaging !== false,
    reach: features.reach === true,
  };
}

/**
 * The relationship's features: the offered ones, narrowed by the accept.
 * `chat` and `systemMessaging`: a pure AND, the accept can turn them off but
 * never on. `reach`: true only when the offer and the accept both say `true`.
 * The result always holds exactly the three booleans.
 */
function resolveFeatures (offered: Features, requested: FeaturesLike): Features {
  const req = isPlainObject(requested) ? requested : {};
  return {
    chat: offered.chat === true && req.chat !== false,
    systemMessaging: offered.systemMessaging === true && req.systemMessaging !== false,
    reach: offered.reach === true && req.reach === true,
  };
}

/** Whether a stored relationship access (or record) carries `reach` (absent reads false). */
function hasReach (features: unknown): boolean {
  return isPlainObject(features) && features.reach === true;
}

export { featuresFromOffer, resolveFeatures, hasReach };
export type { Features };
