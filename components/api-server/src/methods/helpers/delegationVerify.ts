/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * The checks of a delegation relationship against the other side, as this
 * core makes them (the verdict rules are the plugin's, `delegation/src/verify.ts`):
 *
 *   - on a controlled account (an anchor): does the account behind the
 *     delegate's name still hold the relationship? Asked through the
 *     relationship's notify credential when the delegate lives on another
 *     core, read directly on this one. A delegate found gone has the
 *     relationship's credentials on the controlled account retired; a
 *     confirmed one has the check recorded, with its account id when the
 *     anchor lacks it.
 *   - on a delegate account (a mirror): does the controlled account still
 *     hold it active? Asked through the control credential
 *     (`controlled-side/status`) on another core, read directly on this one.
 *     A relationship ended there turns the mirror `stale`, the rule a token
 *     request already applies.
 *
 * Used at token issuance, by the two lists (after their answer, at most a
 * few relationships a call) and by `bin/admin.js delegation audit-delegates`.
 * Logs carry the relationship id and the verdict, never an endpoint.
 */

import type { Logger } from '@pryv/boiler';
import type { Verdict } from 'delegation/src/verify.ts';
import type { MallLike as DelegationMall, EventLike } from 'delegation/src/store.ts';
import type { AnchorContent } from 'delegation/src/model.ts';
import * as delegation from 'delegation';
import * as cmc from 'cmc';

/** One peer call of a check: bounded, the answer is "unknown" past it. */
const CHECK_TIMEOUT_MS = 3000;
/** A list does not look again at a relationship it looked at within this time (unix seconds): an undecided one is retried after it. */
const UNDECIDED_RETRY_SECONDS = 3600;
/** The relationships whose last look a process keeps. */
const MAX_ATTEMPTS_KEPT = 10_000;

type MallLike = DelegationMall;

type VerifierDeps = {
  mall: MallLike;
  platform: { isSingleCore?: boolean; getUserCore: (username: string) => Promise<string | null> };
  usersRepository: { getUserIdForUsername: (username: string) => Promise<string | null | undefined> };
  /** This core's id (`core.id`); null on a single core. */
  thisCoreId: string | null;
  /** The guarded peer transport (business/src/outbound/peerFetch.ts). */
  fetch: unknown;
  /** Ends a delegate token's session (the token is the session id); absent: the access delete alone. */
  destroySession?: (token: string) => Promise<void>;
  logger: Logger;
  /** Unix seconds. */
  now?: () => number;
};

type AnchorOutcome = { verdict: Verdict; action: 'retired' | 'backfilled' | 'verified' | 'none' };
type MirrorOutcome = { result: 'ended' | 'held' | 'unknown'; reason: string; action: 'stale' | 'verified' | 'none' };

function nowSeconds (): number { return Math.floor(Date.now() / 1000); }

/** A read of an account's delegation records whose streams were never made: it has none. */
function isNoRecordsError (err: unknown): boolean {
  const e = err as { id?: string; data?: { id?: string } } | null;
  const id = e?.id || e?.data?.id;
  return id === 'unknown-referenced-resource' || id === 'unknown-resource';
}

function createDelegationVerifier (deps: VerifierDeps) {
  const { mall, platform, usersRepository, thisCoreId, logger } = deps;
  const now = deps.now ?? nowSeconds;
  const outbound = { fetch: deps.fetch, timeoutMs: CHECK_TIMEOUT_MS, logger };
  // Relationships whose delegate's core does not know the check yet (an
  // older release): said once per relationship and process.
  const routeAbsentSaid = new Set<string>();

  /** Where a name lives on the platform (a lookup failure throws). */
  async function locate (username: string): Promise<{ found: boolean; isSelf: boolean; userId?: string }> {
    if (platform.isSingleCore === true) {
      const id = await usersRepository.getUserIdForUsername(username);
      return { found: id != null, isSelf: true, ...(id != null ? { userId: id } : {}) };
    }
    const coreId = await platform.getUserCore(username);
    if (coreId == null) return { found: false, isSelf: false };
    if (thisCoreId != null && coreId === thisCoreId) {
      const id = await usersRepository.getUserIdForUsername(username);
      return { found: id != null, isSelf: true, ...(id != null ? { userId: id } : {}) };
    }
    return { found: true, isSelf: false };
  }

  /** The record of `kind` of relationship `relId` in account `userId`, as stored (nothing opened); null when there is none. */
  async function storedRecord (kind: 'anchor' | 'mirror', userId: string, relId: string): Promise<EventLike | null> {
    try {
      const rows = kind === 'mirror'
        ? await delegation.store.listMirrorsStored(mall, userId, { relId, limit: 2 })
        : await delegation.store.listAnchorsStored(mall, userId, { relId, limit: 2 });
      return rows[0] ?? null;
    } catch (err) {
      if (isNoRecordsError(err)) return null;
      throw err;
    }
  }

  async function askDelegateSide (notifyApiEndpoint: string): Promise<{ ok: boolean; status: number; body?: unknown }> {
    try {
      const r = await cmc.postToPeer({ apiEndpoint: notifyApiEndpoint, path: 'delegations/delegate-side/status', body: {}, deps: outbound });
      return { ok: r.ok === true, status: typeof r.status === 'number' ? r.status : 0, body: r.body };
    } catch (_e) {
      // An endpoint that does not parse.
      return { ok: false, status: 0 };
    }
  }

  /** The verdict on an anchor's delegate (`content` opened: the notify endpoint is read). */
  async function verifyDelegate (content: Record<string, unknown>): Promise<Verdict> {
    const verdict: Verdict = await delegation.verifyDelegate({
      now,
      locate,
      localMirrorStatus: async (userId: string, relId: string) => ((await storedRecord('mirror', userId, relId))?.content?.status ?? null) as AnchorContent['status'] | null,
      askDelegateSide,
    }, content as unknown as AnchorContent);
    const relId = String(content?.relId ?? '');
    if (verdict.reason === 'route-absent') {
      if (!routeAbsentSaid.has(relId)) {
        routeAbsentSaid.add(relId);
        logger.warn('delegation: the delegate\'s core does not answer the relationship check (an older release?): the delegate is checked by name only', { relId });
      }
    } else if (verdict.verdict === 'gone') {
      logger.info('delegation: the delegate account no longer holds the relationship', { relId, reason: verdict.reason });
    } else {
      logger.debug('delegation: relationship check', { relId, verdict: verdict.verdict, reason: verdict.reason });
    }
    return verdict;
  }

  /**
   * Check an anchor of `bUserId` (opened) and, with `apply`, act on the
   * verdict: `gone` retires the relationship's credentials (the anchor turns
   * stale), `ok` records the check and backfills the delegate's account id.
   */
  async function settleAnchor (bUserId: string, anchor: EventLike, opts: { apply?: boolean } = {}): Promise<AnchorOutcome> {
    const content = (anchor.content ?? {}) as Partial<AnchorContent>;
    const verdict = await verifyDelegate(anchor.content ?? {});
    if (opts.apply === false) return { verdict, action: 'none' };
    if (verdict.verdict === 'gone') {
      const r = await delegation.retireRelationship({ mall, destroySession: deps.destroySession, logger }, { bUserId, anchor });
      logger.info('delegation: the credentials of a relationship whose delegate is gone were retired', {
        relId: content.relId, reason: verdict.reason, retiredChildAccesses: r.retiredChildAccesses, keptConsentGrants: r.keptConsentGrants,
      });
      return { verdict, action: 'retired' };
    }
    if (verdict.verdict === 'ok') {
      const delegate = content.delegate;
      const backfill = delegate != null && delegate.userId == null && verdict.userId != null;
      await delegation.store.updateAnchorContent(mall, bUserId, anchor, {
        delegateVerifiedAt: now(),
        ...(backfill ? { delegate: { ...delegate, userId: verdict.userId } } : {}),
      });
      return { verdict, action: backfill ? 'backfilled' : 'verified' };
    }
    return { verdict, action: 'none' };
  }

  /**
   * Check a mirror of `aUserId` (opened: the control endpoint is read): a
   * relationship the controlled account no longer holds active turns the
   * mirror `stale`; one it holds has the check recorded.
   */
  async function settleMirror (aUserId: string, mirror: EventLike): Promise<MirrorOutcome> {
    const c = (mirror.content ?? {}) as { relId?: string; status?: string; controlled?: { username?: string }; controlApiEndpoint?: string };
    if (c.status !== delegation.STATUS.ACTIVE) return { result: 'unknown', reason: 'not-active', action: 'none' };
    const relId = String(c.relId ?? '');
    let result: MirrorOutcome['result'];
    let reason: string;
    const target = await locate(String(c.controlled?.username ?? ''));
    if (!target.found) {
      result = 'ended'; reason = 'name-free';
    } else if (target.isSelf) {
      const anchorStatus = target.userId == null ? null : (await storedRecord('anchor', target.userId, relId))?.content?.status;
      if (anchorStatus === delegation.STATUS.ACTIVE) { result = 'held'; reason = 'holds-relationship'; } else { result = 'ended'; reason = anchorStatus == null ? 'no-relationship' : 'relationship-' + anchorStatus; }
    } else if (typeof c.controlApiEndpoint !== 'string' || c.controlApiEndpoint === '') {
      result = 'unknown'; reason = 'no-control-endpoint';
    } else {
      let r: { ok: boolean; status?: number; body?: unknown };
      try {
        r = await cmc.postToPeer({ apiEndpoint: c.controlApiEndpoint, path: 'delegations/controlled-side/status', body: {}, deps: outbound });
      } catch (_e) {
        r = { ok: false, status: 0 };
      }
      const errorId = (r.body as { error?: { id?: unknown } } | null | undefined)?.error?.id;
      if (r.ok) { result = 'held'; reason = 'holds-relationship'; } else if (cmc.outbound.isPeerAccessGone(r) || (r.status === 410 && errorId === delegation.DelegationErrorIds.NOT_ACTIVE)) {
        result = 'ended'; reason = r.status === 410 ? 'not-active' : 'credential-refused';
      } else { result = 'unknown'; reason = r.status === 0 ? 'unreachable' : 'peer-' + r.status; }
    }
    if (result === 'ended') {
      await delegation.store.updateMirrorContent(mall, aUserId, mirror, { status: delegation.STATUS.STALE });
      logger.info('delegation: a controlled account no longer holds the relationship: marked stale', { relId, reason });
      return { result, reason, action: 'stale' };
    }
    if (result === 'held') {
      await delegation.store.updateMirrorContent(mall, aUserId, mirror, { controlledVerifiedAt: now() });
      return { result, reason, action: 'verified' };
    }
    logger.debug('delegation: controlled account check', { relId, result, reason });
    return { result, reason, action: 'none' };
  }

  // Accounts whose relationships are being rechecked: a list called again
  // meanwhile starts no second pass.
  const rechecking = new Set<string>();
  // When this process last looked at a relationship (unix seconds). An
  // undecided check writes nothing to the record; without this, the same
  // undecided relationships (a delegate's core unreachable or not upgraded)
  // would fill every pass and those after them would never be checked.
  // Bounded: the oldest entries go first.
  const attempted = new Map<string, number>();
  function noteAttempt (key: string, at: number): void {
    attempted.delete(key);
    attempted.set(key, at);
    while (attempted.size > MAX_ATTEMPTS_KEPT) {
      const oldest = attempted.keys().next().value;
      if (oldest === undefined) break;
      attempted.delete(oldest);
    }
  }

  /**
   * The lists' recheck: the active relationships of `userId` (anchors for
   * `delegates`, mirrors for `controlled`) not checked within
   * RELATIONSHIP_RECHECK_SECONDS, and not looked at by this process within
   * UNDECIDED_RETRY_SECONDS, least recently looked at first, at most
   * RELATIONSHIP_CHECKS_PER_LIST. Each settled as above; a failure is logged
   * and the pass goes on. Returns the number of relationships checked.
   */
  async function recheckRelationships (kind: 'delegates' | 'controlled', userId: string): Promise<number> {
    const key = kind + '/' + userId;
    if (rechecking.has(key)) return 0;
    rechecking.add(key);
    try {
      const recordKind = kind === 'delegates' ? 'anchor' : 'mirror';
      const field = kind === 'delegates' ? 'delegateVerifiedAt' : 'controlledVerifiedAt';
      let stored: EventLike[];
      try {
        stored = (await delegation.store.readAllStored(recordKind, mall, userId, delegation.STATUS.ACTIVE)).events;
      } catch (err) {
        if (isNoRecordsError(err)) return 0;
        throw err;
      }
      const checkedAt = (e: EventLike): number => {
        const v = e.content?.[field];
        return typeof v === 'number' ? v : 0;
      };
      const t = now();
      const before = t - delegation.constants.RELATIONSHIP_RECHECK_SECONDS;
      const retryBefore = t - UNDECIDED_RETRY_SECONDS;
      const attemptKey = (e: EventLike): string => key + '/' + String(e.content?.relId ?? e.id ?? '');
      const lookedAt = (e: EventLike): number => Math.max(checkedAt(e), attempted.get(attemptKey(e)) ?? 0);
      const due = stored.filter((e) => checkedAt(e) <= before && (attempted.get(attemptKey(e)) ?? 0) <= retryBefore)
        .sort((a, b) => lookedAt(a) - lookedAt(b))
        .slice(0, delegation.constants.RELATIONSHIP_CHECKS_PER_LIST);
      for (const row of due) {
        noteAttempt(attemptKey(row), t);
        try {
          const opened = await delegation.store.openRecord(mall, userId, row);
          if (kind === 'delegates') await settleAnchor(userId, opened); else await settleMirror(userId, opened);
        } catch (err) {
          logger.warn('delegation: a relationship check failed (the next list retries it)', {
            relId: row.content?.relId, error: err instanceof Error ? err.name : 'unknown',
          });
        }
      }
      return due.length;
    } finally {
      rechecking.delete(key);
    }
  }

  return { locate, verifyDelegate, settleAnchor, settleMirror, recheckRelationships };
}

type DelegationVerifier = ReturnType<typeof createDelegationVerifier>;

export { createDelegationVerifier, isNoRecordsError, CHECK_TIMEOUT_MS };
export type { DelegationVerifier, VerifierDeps, AnchorOutcome, MirrorOutcome };
