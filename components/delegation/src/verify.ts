/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * Account-delegation plugin: does the account behind a delegate's name still
 * hold the relationship?
 *
 * A username can be freed (the account deleted) and registered again by
 * another account. What proves the relationship is held by the account it was
 * opened with is not the name but the relationship's own records on the
 * delegate's side: its record of the controlled account (the mirror, keyed by
 * the relationship id) and the notify access, which exist only in that
 * account and are erased with it. So the controlled account's core asks:
 *
 *   - delegate on the same core: the mirror of the relationship, read
 *     directly in the account that holds the name now (and, when the anchor
 *     recorded the delegate's account id, that id compared);
 *   - delegate on another core: `delegations/delegate-side/status`, called
 *     with the relationship's notify credential. An account that does not
 *     hold that credential (a later holder of the name) refuses it with
 *     `invalid-access-token`; the original account answers the mirror's
 *     status and its id.
 *
 * Verdicts: `ok` (held: `userId` is the delegate account's id), `gone` (not
 * held: the caller retires what the relationship left on the controlled
 * account), `unknown` (no answer that settles it: an unreachable or older
 * core, an odd answer). `unknown` never changes anything.
 *
 * Pure module: the lookups and the peer call arrive via injected deps.
 */

import * as C from './constants.ts';
import type { AnchorContent, DelegationStatus } from './model.ts';

type Verdict = {
  verdict: 'ok' | 'gone' | 'unknown';
  /** Why, for the logs and the operator report (never a credential). */
  reason: string;
  /** The delegate account's id, when the delegate's side answered it. */
  userId?: string;
};

type PeerAnswer = { ok: boolean; status: number; body?: unknown };

type VerifyDeps = {
  /** Unix seconds. */
  now: () => number;
  /**
   * Where the name lives: not found (free on the platform), on this core
   * (with the id of the account holding it), or on another core. A lookup
   * failure throws: it is never read as "gone".
   */
  locate: (username: string) => Promise<{ found: boolean; isSelf: boolean; userId?: string }>;
  /** The status of the mirror of `relId` in the account `userId` of this core; null when there is none. */
  localMirrorStatus: (userId: string, relId: string) => Promise<DelegationStatus | null>;
  /**
   * `delegations/delegate-side/status` on the delegate's core, sent with the
   * notify endpoint. Never throws for a peer answer (a transport failure is
   * an answer with status 0).
   */
  askDelegateSide: (notifyApiEndpoint: string) => Promise<PeerAnswer>;
};

/** The error id of a peer answer: `{ error: { id } }` (an API error body) or `{ id }`. */
function peerErrorId (body: unknown): unknown {
  const b = body as { id?: unknown; error?: { id?: unknown } } | null | undefined;
  return b?.error?.id ?? b?.id;
}

const MIRROR_STATUSES: ReadonlySet<string> = new Set([C.STATUS.ACTIVE, C.STATUS.INVITE, C.STATUS.STALE, 'none']);

/**
 * Within the grace after activation, a missing or stale record on the
 * delegate's side is not judged: an accept or a creation in flight.
 */
function withinGrace (anchor: AnchorContent, now: number): boolean {
  const since = typeof anchor.activatedAt === 'number' ? anchor.activatedAt : (typeof anchor.requestedAt === 'number' ? anchor.requestedAt : null);
  return since != null && now - since < C.DELEGATE_VERIFY_GRACE_SECONDS;
}

/** The verdict read from the delegate side's answer: the mirror's status and the account's id. */
function readMirror (anchor: AnchorContent, status: string | null, userId: string | undefined, now: number): Verdict {
  const recorded = anchor.delegate?.userId;
  if (recorded != null && userId != null && recorded !== userId) return { verdict: 'gone', reason: 'other-account' };
  if (status === C.STATUS.ACTIVE || status === C.STATUS.INVITE) {
    return { verdict: 'ok', reason: 'holds-relationship', ...(userId != null ? { userId } : {}) };
  }
  if (withinGrace(anchor, now)) return { verdict: 'unknown', reason: 'within-grace' };
  return { verdict: 'gone', reason: 'no-relationship' };
}

/**
 * The verdict on the delegate of an anchor (see the module header). Only an
 * `active` anchor has a delegate to verify; any other status answers
 * `unknown`.
 */
async function verifyDelegate (deps: VerifyDeps, anchor: AnchorContent): Promise<Verdict> {
  if (anchor == null || anchor.status !== C.STATUS.ACTIVE) return { verdict: 'unknown', reason: 'not-active' };
  const name = String(anchor.delegate?.username ?? '');
  if (name.length === 0) return { verdict: 'unknown', reason: 'no-delegate' };
  const relId = String(anchor.relId ?? '');
  const now = deps.now();

  const target = await deps.locate(name);
  if (!target.found) return { verdict: 'gone', reason: 'name-free' };

  if (target.isSelf) {
    if (target.userId == null) return { verdict: 'gone', reason: 'name-free' };
    if (anchor.delegate?.userId != null && anchor.delegate.userId !== target.userId) {
      return { verdict: 'gone', reason: 'other-account' };
    }
    return readMirror(anchor, await deps.localMirrorStatus(target.userId, relId), target.userId, now);
  }

  const endpoint = anchor.notifyApiEndpoint;
  if (typeof endpoint !== 'string' || endpoint.length === 0) return { verdict: 'unknown', reason: 'no-notify-endpoint' };
  const answer = await deps.askDelegateSide(endpoint);
  if (answer.ok) {
    const body = answer.body as { status?: unknown; userId?: unknown } | null | undefined;
    const status = typeof body?.status === 'string' ? body.status : null;
    const userId = typeof body?.userId === 'string' && body.userId.length > 0 ? body.userId : undefined;
    if (status == null || !MIRROR_STATUSES.has(status) || userId == null) return { verdict: 'unknown', reason: 'malformed-answer' };
    return readMirror(anchor, status, userId, now);
  }
  // The notify access does not exist on the account that answers to the
  // name: the account the relationship was opened with is gone, or dropped
  // the relationship.
  if ((answer.status === 401 || answer.status === 403) && peerErrorId(answer.body) === 'invalid-access-token') {
    return { verdict: 'gone', reason: 'credential-refused' };
  }
  if (answer.status === 404) return { verdict: 'unknown', reason: 'route-absent' };
  return { verdict: 'unknown', reason: answer.status === 0 ? 'unreachable' : 'peer-' + answer.status };
}

/**
 * The delegate side's answer to `delegate-side/status`: the status of the
 * mirror the notify credential names (`none` when there is none) and the
 * account's id. Read only.
 */
function mirrorStatusAnswer (mirrorStatus: string | null | undefined, userId: string): { status: string; userId: string } {
  const status = mirrorStatus != null && MIRROR_STATUSES.has(mirrorStatus) ? mirrorStatus : 'none';
  return { status, userId };
}

export { verifyDelegate, mirrorStatusAnswer };
export type { Verdict, VerifyDeps, PeerAnswer };
