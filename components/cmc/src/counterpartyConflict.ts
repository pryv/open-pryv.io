/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * CMC plugin: one counterparty per slug on an account.
 *
 * A counterparty is named in stream ids and relationship keys by its slug,
 * `<username>--<host slug>` (slug.ts), which drops a port and maps every `.`
 * of the host to `-`: `bob@clinic.example.com`, `bob@clinic-example.com` and
 * `bob@clinic.example.com:8443` share one. Two such identities related to one
 * account would share its per-peer chat and collector streams, its
 * relationship selection and its relationship records.
 *
 * Before a NEW relationship is created (accepter side: the accept trigger;
 * requester side: the incoming accept), the verified counterparty is checked
 * against the account's live relationships (any scope) and the per-peer
 * streams of the scope. A relationship of another exact identity with the same
 * slug refuses it (`cmc-counterparty-identity-conflict`). Identities are
 * compared exactly (`counterpartyIdentity.sameIdentity`: user name lower
 * case, host lower case, port kept). One exemption: the same account under
 * another spelling, when the existing relationship was verified on the very
 * endpoint the new identity was just verified on.
 *
 * A relationship that is not new (this identity already holds one in this
 * scope: a re-delivery, a retry, a re-accept) is never refused here, which
 * also keeps two counterparties that shared a slug before this check existed
 * working in the scopes they hold (a warn line names their accesses).
 *
 * The per-peer streams carry the identity they belong to
 * (`clientData.cmc.counterparty`, written by anchorStreams.ts): it outlives
 * the relationship, and the create of the collectors leaf is the lock between
 * two concurrent accepts. A leaf made before the stamp existed is judged by
 * the relationship record of its scope, else taken on first use.
 *
 * Nothing is written here.
 */

import * as C from './constants.ts';
import { CmcErrorIds } from './errorIds.ts';
import { SEPARATOR, counterpartySlug, slugifyHost } from './slug.ts';
import { scopeOfAccess } from './relationshipKey.ts';
import { recordIdOf } from './relationshipRecord.ts';
import { sameIdentity, recordedEndpointIdentity, endpointIdentity } from './counterpartyIdentity.ts';
import type { CmcAccessLike, CmcLogger, MallAccessesLike, MallEventsLike, MallStreamsLike } from './_types.ts';

type Identity = { username: string; host: string };
type ConflictCause = 'live-relationship' | 'anchor-stream' | 'relationship-record' | 'own-identity';
// `write`: the per-peer leaves are stamped with this identity when they carry
// none; `keep`: left as they are (another identity with a live relationship
// shares the slug and the scope).
type StampMode = 'write' | 'keep';
type ConflictVerdict =
  // `vouchedFor`: the spellings of this account (same slug) whose relationship
  // was verified on the endpoint this identity was just verified on; a leaf
  // stamped with one of them is this account's.
  | { ok: true; isNew: boolean; vouchedFor: Identity[]; stamp: StampMode }
  | { ok: false; reason: string; detail: Record<string, unknown> };

type ConflictMall = {
  accesses: Partial<Pick<MallAccessesLike, 'get'>>;
  events?: Partial<Pick<MallEventsLike, 'getOne'>> | null;
  streams?: Partial<Pick<MallStreamsLike, 'getOneWithNoChildren'>> | null;
};

// How many record ids of one (scope, slug) exist (relationshipRecord: the id
// and its suffixes `_1` to `_3`).
const RECORD_IDS = 4;

/** The slug a stored counterparty names, or null when it cannot be computed. */
function slugOfStored (cp: { username: string; host: string }): string | null {
  try {
    return cp.username.toLowerCase() + SEPARATOR + slugifyHost(cp.host);
  } catch (_e) {
    return null;
  }
}

/** The identity a per-peer stream is stamped with, or null. */
function streamStampOf (stream: unknown): Identity | null {
  const cp = (stream as { clientData?: { cmc?: { counterparty?: { username?: unknown; host?: unknown } } } } | null)?.clientData?.cmc?.counterparty;
  if (typeof cp?.username !== 'string' || typeof cp?.host !== 'string') return null;
  return { username: cp.username, host: cp.host };
}

/**
 * Whether `counterparty` may get a relationship in `scopeStreamId` on this
 * account, as far as its slug goes. `accesses`: the account's accesses when
 * the caller already read them. `scopeStreamId` null: the accepter side
 * without a resolvable scope (no per-peer stream is involved).
 */
async function checkCounterpartyConflict (params: {
  userId: string;
  counterparty: Identity;
  verifiedEndpoint: string | null;
  selfIdentity: Identity | null;
  scopeStreamId: string | null;
  accesses?: CmcAccessLike[];
  deps: { mall: ConflictMall; logger?: CmcLogger };
}): Promise<ConflictVerdict> {
  const { userId, counterparty, selfIdentity, scopeStreamId, deps } = params;
  const { mall, logger } = deps;
  // An identity that cannot be slugged throws, as it does on the paths that
  // follow (the caller's existing behaviour).
  const slug = counterpartySlug(counterparty);
  const verifiedEndpoint = endpointIdentity(params.verifiedEndpoint);

  const refuse = (cause: ConflictCause, logExtra: Record<string, unknown> = {}): ConflictVerdict => {
    logger?.warn?.('cmc/counterpartyConflict: refused, another counterparty of this account has the same slug', {
      userId, cause, slug, scopeStreamId, ...logExtra,
    });
    return {
      ok: false,
      reason: CmcErrorIds.COUNTERPARTY_IDENTITY_CONFLICT,
      detail: { cause, counterparty: { username: counterparty.username, host: counterparty.host }, scopeStreamId },
    };
  };
  const checkFailed = (what: string, err?: unknown): ConflictVerdict => {
    logger?.warn?.('cmc/counterpartyConflict: the check could not be made', {
      userId, what, error: err == null ? null : String((err as Error)?.message || err),
    });
    return { ok: false, reason: CmcErrorIds.COUNTERPARTY_CONFLICT_CHECK_FAILED, detail: { cause: what } };
  };

  // This account's own slug under another spelling (an exact self is the
  // caller's: `cmc-self-accept-forbidden`).
  if (selfIdentity != null && slugOfStored(selfIdentity) === slug && !sameIdentity(counterparty, selfIdentity)) {
    return refuse('own-identity');
  }

  let accesses = params.accesses;
  if (accesses == null) {
    if (typeof mall.accesses?.get !== 'function') return checkFailed('accesses-unreadable');
    try {
      accesses = await mall.accesses.get(userId, {});
    } catch (err: unknown) {
      return checkFailed('accesses-unreadable', err);
    }
  }
  if (!Array.isArray(accesses)) return checkFailed('accesses-unreadable');

  // The relationships with this slug: this identity's (`mine`: exactly it, or
  // the same account vouched by its endpoint) and another identity's
  // (`foreign`). The slug is tested first: an exact identity under another
  // slug (`h.` and `h`: the trailing dot is kept in the slug) shares no stream
  // and no key with this one, so it never makes this relationship "not new".
  const mine: CmcAccessLike[] = [];
  const foreign: CmcAccessLike[] = [];
  // The spellings that vouched for this identity (same slug, same endpoint).
  const vouchedFor: Identity[] = [];
  for (const acc of accesses) {
    const cmc = acc?.clientData?.cmc;
    if (typeof cmc?.role !== 'string' || !C.RELATIONSHIP_ROLES.includes(cmc.role)) continue;
    const cp = cmc.counterparty;
    if (typeof cp?.username !== 'string' || typeof cp?.host !== 'string') continue;
    if (slugOfStored({ username: cp.username, host: cp.host }) !== slug) continue;
    if (sameIdentity(cp, counterparty)) { mine.push(acc); continue; }
    const recorded = recordedEndpointIdentity(acc);
    if (verifiedEndpoint != null && recorded != null && recorded === verifiedEndpoint) {
      mine.push(acc);
      vouchedFor.push({ username: cp.username, host: cp.host });
      continue;
    }
    foreign.push(acc);
  }
  // A stamp that names this identity, or a spelling that vouched for it.
  const isOwnStamp = (stamp: Identity): boolean => sameIdentity(stamp, counterparty) || vouchedFor.some((v) => sameIdentity(stamp, v));

  const inScope = (a: CmcAccessLike): boolean => scopeStreamId != null && scopeOfAccess(a) === scopeStreamId;
  const isNew = scopeStreamId != null ? !mine.some(inScope) : mine.length === 0;

  if (foreign.length > 0) {
    if (mine.length > 0) {
      logger?.warn?.('cmc/counterpartyConflict: two counterparties of this account share a slug', {
        userId, slug, accessIds: [...mine, ...foreign].map((a) => a.id),
      });
    }
    if (isNew) return refuse('live-relationship', { foreignAccessIds: foreign.map((a) => a.id) });
  }
  if (!isNew) return { ok: true, isNew: false, vouchedFor, stamp: foreign.some(inScope) ? 'keep' : 'write' };

  // A new relationship: the per-peer streams of the scope, when they exist,
  // must be this identity's. (The stream and event readers are optional in
  // the mall view only for unit fakes: a core's mall always has them. The
  // per-peer leaves are checked again, against a fresh read, when they are
  // provisioned.)
  if (scopeStreamId != null && typeof mall.streams?.getOneWithNoChildren === 'function') {
    let legacyJudged = false;
    for (const streamId of [C.collectorStreamUnder(scopeStreamId, slug), C.chatStreamUnder(scopeStreamId, slug)]) {
      let stream: unknown;
      try {
        stream = await mall.streams.getOneWithNoChildren(userId, streamId);
      } catch (err: unknown) {
        return checkFailed('streams-unreadable', err);
      }
      if (stream == null || (stream as { deleted?: unknown }).deleted != null) continue;
      const stamp = streamStampOf(stream);
      if (stamp != null) {
        if (!isOwnStamp(stamp)) return refuse('anchor-stream');
        continue;
      }
      // A leaf made before the stamp existed: the relationship records of the
      // scope tell whose it was.
      if (legacyJudged) continue;
      legacyJudged = true;
      const legacy = await recordEvidence(mall, userId, scopeStreamId, counterparty);
      if (legacy === 'unreadable') return checkFailed('records-unreadable');
      if (legacy === 'other') return refuse('relationship-record');
      if (legacy === 'none' && mine.length === 0) {
        logger?.info?.('cmc/counterpartyConflict: legacy channel stream taken on first use', { userId, slug, scopeStreamId });
      }
    }
  }
  return { ok: true, isNew: true, vouchedFor, stamp: 'write' };
}

/**
 * What the relationship records of (scope, slug) say: `self` when one names
 * this identity, `other` when only other identities are named, `none` when
 * there is no record (or no reader).
 */
async function recordEvidence (mall: ConflictMall, userId: string, scopeStreamId: string, counterparty: Identity): Promise<'self' | 'other' | 'none' | 'unreadable'> {
  const getOne = mall.events?.getOne;
  if (typeof getOne !== 'function') return 'none';
  let other = false;
  for (let n = 0; n < RECORD_IDS; n++) {
    const id = recordIdOf(scopeStreamId, counterparty, n);
    if (id == null) return 'none';
    let event: Record<string, unknown> | null;
    try {
      event = await getOne.call(mall.events, userId, id);
    } catch (_e) {
      return 'unreadable';
    }
    if (event == null || event.type !== C.ET_RELATIONSHIP || event.deleted != null) continue;
    if (!Array.isArray(event.streamIds) || !event.streamIds.includes(scopeStreamId)) continue;
    const named = (event.content as { counterparty?: { username?: unknown; host?: unknown } } | null)?.counterparty;
    if (typeof named?.username !== 'string' || typeof named?.host !== 'string') continue;
    if (sameIdentity(named, counterparty)) return 'self';
    other = true;
  }
  return other ? 'other' : 'none';
}

export { checkCounterpartyConflict, streamStampOf };
export type { ConflictVerdict, ConflictCause, StampMode };
