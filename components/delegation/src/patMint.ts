/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * Account-delegation plugin: delegate PAT (personal access token) mint.
 *
 * Two functions, one per side of the same-platform relationship:
 *
 *   handleIssueToken: runs on the CONTROLLED account's core (B), authenticated
 *     by the forge-protected `control` marker access. It mints a session-backed
 *     personal-class access exactly the way the login flow does: reuse (or
 *     generate) a session keyed on the login appId, then create-or-update the
 *     `type:'personal'` access whose token IS that session id. The only
 *     difference from a genuine login is the forge-protected
 *     `clientData.delegation` stamp that marks the token as a delegate PAT; the
 *     token is otherwise a full owner-equivalent personal token. Idempotent:
 *     re-issue reuses the same access (create-or-update keyed on {name,
 *     type:personal}), never a second, and answers its token while that
 *     token's session lives; a token whose session ended is rotated to a new
 *     session.
 *
 *   getToken: runs on the DELEGATE's core (A), gated on a personal token of A
 *     that is not itself a delegated session (no chains: the host refuses a
 *     delegate token of A with `delegation-chain-not-allowed`). It
 *     loads the mirror's control endpoint SERVER-SIDE (the control token never
 *     reaches A's client) and calls handleIssueToken on B (same-core direct
 *     dispatch or cross-core postToPeer). It returns the PAT + B's apiEndpoint to
 *     A's client (the product: A's client then talks to B's core directly).
 *
 * Pure module: the session mint and all storage arrive via injected deps, so the
 * whole mint is unit-testable with a fake mall and a fake session generator.
 */

import * as C from './constants.ts';
import { DelegationErrorIds } from './errorIds.ts';
import * as store from './store.ts';
import type { MallLike, AccessRow } from './store.ts';
import type { AnchorContent, MirrorContent } from './model.ts';
import type { Verdict } from './verify.ts';
import { delegationError } from './delegationError.ts';
import { retireRelationship } from './detach.ts';

/**
 * Refresh the delegate token marker of the access. An access deleted
 * meanwhile (a detach racing this issue: the update is refused with
 * `unknown-resource`) answers `delegation-creation-failed` (502), what an
 * issue that could not provision the token answers.
 */
async function refreshMarker (mall: MallLike, userId: string, accessId: string, delegation: Record<string, unknown>): Promise<AccessRow> {
  try {
    return await store.updateAccessFields(mall, userId, accessId, { clientData: { delegation } });
  } catch (err) {
    if ((err as { id?: unknown } | null)?.id === 'unknown-resource') {
      throw delegationError(DelegationErrorIds.CREATION_FAILED,
        'Could not provision the delegate token endpoint', 502);
    }
    throw err;
  }
}

// ------------------------------------------------------------------ deps shapes

type IssueTokenDeps = {
  mall: MallLike;
  now: () => number;
  /**
   * Reuse-or-generate a session for {username, appId, userId} and return its
   * id: the exact login-flow `sessionsStorage.getMatching(...) else
   * generate(...)` behaviour, injected so this module stays free of
   * storage-layer imports. The returned id becomes the PAT token.
   */
  mintSession: (username: string, appId: string, userId: string) => Promise<string>;
  /**
   * Whether a session is alive (exists, not expired): a PAT whose token's
   * session lives keeps it (another client of the delegate holds it), as a
   * login keeps a live token. Absent → the stored token is treated as ended
   * whenever the mint answers another id.
   */
  sessionAlive?: (sessionId: string) => Promise<boolean>;
  /**
   * End a session: the one this issue minted when another token is answered
   * (a live stored token, a concurrent issue that won), so no live session is
   * left that no access carries. Best effort. Absent → nothing ended.
   */
  destroySession?: (sessionId: string) => Promise<void>;
  logger?: { warn: (msg: string, ...rest: unknown[]) => void };
  /**
   * Whether the account behind the anchor's delegate name still holds the
   * relationship (see verify.ts): `gone` retires the relationship's
   * credentials on the controlled account and nothing is issued; `ok` records
   * the check (and the delegate's account id when the anchor lacks it);
   * `unknown` changes nothing. A lookup failure must throw, never answer
   * `gone`. Absent → no check.
   */
  verifyDelegate?: (anchor: AnchorContent) => Promise<Verdict>;
};

type PeerResult = { ok: boolean; status: number; body: unknown };

type GetTokenDeps = {
  mall: MallLike;
  now: () => number;
  /**
   * Call the controlled-side `issueToken` for a relationship. The api-server
   * wires this to a same-core direct dispatch or a cross-core `postToPeer` to
   * the control endpoint; either way it returns `{ token, apiEndpoint }` on
   * success (peer 401/403 `invalid-access-token` or 410
   * `delegation-not-active` → the mirror is stale).
   */
  callControl: (controlApiEndpoint: string, relId: string) => Promise<PeerResult>;
};

// ============================================================ B-side: mint

/**
 * The login appId that names both the session and the personal access for a
 * delegate. Deterministic per (delegate username, delegate hostSlug) so
 * re-issue always resolves the SAME session + access. Its prefix is reserved
 * (`isReservedAppId`): no sign-in or registration of the account may name it.
 */
function delegateAppId (delegate: { username: string; hostSlug: string }): string {
  return C.DELEGATE_APP_ID_PREFIX + delegate.username + '@' + delegate.hostSlug;
}

/**
 * handleIssueToken: mint (or refresh) the delegate PAT on the controlled
 * account. See the module header. Authorization (kind `control` marker + relId)
 * is enforced by the calling method's marker gate; here we additionally require
 * the anchor to be present and active; when the caller can name the delegate
 * it authenticated as, that it matches the anchor's recorded delegate; and
 * (when `delegateGone` is given) that the delegate account still exists.
 */
async function handleIssueToken (deps: IssueTokenDeps, params: {
  bUserId: string;
  bUsername: string;
  relId: string;
  /** The delegate username the caller authenticated as (control marker on the
   * cross-core path; A's own identity on the same-core path). Verified against
   * the anchor when the account id does not decide. */
  expectDelegateUsername?: string;
  /** The delegate account id the caller acts for (same-core path). When the
   * anchor records one too, the id decides and the name is not compared. */
  expectDelegateUserId?: string;
}): Promise<{ token: string; apiEndpoint: string }> {
  const { mall, now } = deps;

  const anchor = await store.findAnchorByRelId(mall, params.bUserId, params.relId);
  if (anchor == null) {
    throw delegationError(DelegationErrorIds.NOT_ACTIVE,
      'This delegation relationship is not active', 410);
  }
  const content = anchor.content as AnchorContent;
  if (content.status !== C.STATUS.ACTIVE) {
    throw delegationError(DelegationErrorIds.NOT_ACTIVE,
      'This delegation relationship is not active', 410);
  }

  // The delegate identity is taken from the forge-protected anchor, never from
  // caller input, so the PAT's appId + marker can never carry a caller-chosen
  // identity. When the caller names the delegate it authenticated as, verify it:
  // by the account id when both sides know it (the relationship is bound to the
  // account, not its name: a delegate that changed its username keeps it),
  // otherwise by the name.
  const delegate = content.delegate;
  if (delegate?.userId != null && params.expectDelegateUserId != null) {
    if (delegate.userId !== params.expectDelegateUserId) {
      throw delegationError(DelegationErrorIds.DELEGATE_MISMATCH,
        'The delegate identity does not match this delegation relationship', 403);
    }
  } else if (params.expectDelegateUsername != null &&
      delegate?.username?.toLowerCase() !== params.expectDelegateUsername.toLowerCase()) {
    throw delegationError(DelegationErrorIds.DELEGATE_MISMATCH,
      'The delegate identity does not match this delegation relationship', 403);
  }

  // The control credential outlives nothing it was issued for: when the
  // account behind the delegate name no longer holds the relationship
  // (deleted, its name free or taken by another account) no token is issued,
  // the relationship's credentials on this account are retired and the
  // anchor turns stale, which tells the owner. The owner's detach then
  // reviews the consent grants the delegate gave.
  const verdict = deps.verifyDelegate != null ? await deps.verifyDelegate(content) : null;
  if (verdict?.verdict === 'gone') {
    await retireRelationship({ mall, destroySession: deps.destroySession, logger: deps.logger }, { bUserId: params.bUserId, anchor });
    throw delegationError(DelegationErrorIds.NOT_ACTIVE,
      'The delegate account of this delegation relationship no longer exists', 410);
  }
  // A confirmed delegate: the check is recorded, and the account id when the
  // anchor was written without it (with the bookkeeping below).
  const verifiedPatch: Partial<AnchorContent> = {};
  if (verdict?.verdict === 'ok') {
    verifiedPatch.delegateVerifiedAt = now();
    if (delegate.userId == null && verdict.userId != null) verifiedPatch.delegate = { ...delegate, userId: verdict.userId };
  }

  const appId = delegateAppId(delegate);
  const token = await deps.mintSession(params.bUsername, appId, params.bUserId);

  const clientDataDelegation = {
    kind: C.CLIENTDATA_KIND.DELEGATE_PAT,
    relId: params.relId,
    delegate: { username: delegate.username, hostSlug: delegate.hostSlug },
  };

  // Create-or-update the personal access keyed on {name: appId, type: personal},
  // mirroring the login flow, including the duplicate-race recovery (a
  // concurrent issue between the lookup and the insert collides on the storage
  // (type, name) uniqueness; re-look-up and adopt its token).
  let pat = await store.findAccessByNameType(mall, params.bUserId, appId, 'personal');
  if (pat == null) {
    try {
      pat = await store.mintPersonalAccess(mall, params.bUserId, {
        name: appId, token, clientDataDelegation,
      });
    } catch (err) {
      if (isDuplicateErr(err)) {
        pat = await store.findAccessByNameType(mall, params.bUserId, appId, 'personal');
      }
      if (pat == null) throw err;
      assertDelegatePat(pat);
      // The concurrent issue's token is the live one: keep it, refresh the marker.
      pat = await refreshMarker(mall, params.bUserId, pat.id, clientDataDelegation);
    }
  } else {
    // Existing PAT whose token is not the session this issue resolved. The
    // session mint reuses a live session of the same account and appId, but
    // two issues racing after the old session ended may each have generated
    // one, so the stored token is checked as a login does: alive → kept (a
    // client of the delegate holds it); ended → rotated to this issue's
    // session (compare-and-set: a concurrent issue that rotated first wins and
    // its token is answered). Then the marker is refreshed. The generic access
    // update never writes a token; the rotation is its own narrow path, for a
    // delegate PAT only.
    assertDelegatePat(pat);
    if (pat.token !== token) {
      if (typeof pat.token !== 'string' || pat.token === '') {
        throw delegationError(DelegationErrorIds.CREATION_FAILED,
          'Could not provision the delegate token endpoint', 502);
      }
      const storedAlive = deps.sessionAlive != null && await deps.sessionAlive(pat.token);
      if (!storedAlive) pat = await store.rotateDelegatePatToken(mall, params.bUserId, pat.id, pat.token, token);
    }
    pat = await refreshMarker(mall, params.bUserId, pat.id, clientDataDelegation);
  }

  // What is answered is what the stored access holds: the endpoint and the
  // token are read from the same row, so they never disagree.
  if (pat?.apiEndpoint == null || typeof pat.token !== 'string' || pat.token === '') {
    throw delegationError(DelegationErrorIds.CREATION_FAILED,
      'Could not provision the delegate token endpoint', 502);
  }
  // This issue's own session is answered to nobody: end it, so it can never be
  // handed to a later issue (and rotated over the live token).
  if (pat.token !== token && deps.destroySession != null) {
    try {
      await deps.destroySession(token);
    } catch (err) {
      deps.logger?.warn?.('delegation: the unused session of a token issue could not be ended: ' + String((err as Error)?.message || err));
    }
  }

  // Anchor bookkeeping: last issuance time + the PAT access id (recorded only:
  // the detach finds the PAT, and its backing session, by its marker).
  // The relationship may have ended while this issue ran (a cancel or detach
  // deleted the anchor after the read above and swept before the mint; a
  // check elsewhere found the delegate gone and retired it, the anchor now
  // `stale`): the token is then removed here, never answered, so no delegate
  // token outlives its relationship. The write merges onto the anchor as
  // stored, so it never turns a retired one active again; the anchor is read
  // once more after it.
  let ended = false;
  try {
    await store.updateAnchorContent(mall, params.bUserId, anchor, {
      lastTokenIssuedAt: now(),
      patAccessId: pat.id,
      ...verifiedPatch,
    });
  } catch (err) {
    if (await store.findAnchorByRelId(mall, params.bUserId, params.relId) != null) throw err;
    ended = true;
  }
  if (!ended) {
    const current = await store.findAnchorByRelId(mall, params.bUserId, params.relId);
    ended = current == null || (current.content as AnchorContent).status !== C.STATUS.ACTIVE;
  }
  if (ended) {
    if (deps.destroySession != null) {
      try { await deps.destroySession(pat.token); } catch (_e) { /* the access delete below is the authoritative kill */ }
    }
    await store.deleteAccessById(mall, params.bUserId, pat.id);
    throw delegationError(DelegationErrorIds.NOT_ACTIVE,
      'This delegation relationship is not active', 410);
  }

  return { token: pat.token, apiEndpoint: pat.apiEndpoint };
}

// ============================================================ A-side: wrapper

/**
 * getToken: A-side wrapper. Loads the mirror's control endpoint server-side and
 * issues the PAT on B. On a peer 401/403 `invalid-access-token` (the control
 * access no longer exists: the relationship was torn down on B), or a 410
 * `delegation-not-active` (B holds no active record of it), the mirror is
 * flipped to `stale` and `delegation-not-active` is surfaced. Any other
 * refusal answers `delegation-delivery-failed` (503) and changes nothing.
 */
async function getToken (deps: GetTokenDeps, params: {
  aUserId: string;
  controlledUsername: string;
}): Promise<{ token: string; apiEndpoint: string }> {
  const { mall } = deps;
  // The active relationship wins over a stale leftover or a pending invite of the same name.
  const mirror = await store.findMirrorByControlled(mall, params.aUserId, params.controlledUsername,
    [C.STATUS.ACTIVE, C.STATUS.STALE, C.STATUS.INVITE]);
  if (mirror == null) {
    throw delegationError(DelegationErrorIds.NOT_FOUND,
      'No delegation relationship with "' + params.controlledUsername + '"', 404);
  }
  const content = mirror.content as MirrorContent;
  if (content.status !== C.STATUS.ACTIVE || content.controlApiEndpoint == null) {
    throw delegationError(DelegationErrorIds.NOT_ACTIVE,
      'This delegation relationship is not active', 410);
  }

  let peer: PeerResult;
  try {
    peer = await deps.callControl(content.controlApiEndpoint, content.relId);
  } catch {
    // The caller (A's client) gets no detail of the failure: what the control
    // call throws may quote the control endpoint (its token) or an internal
    // error. The host logs the detail (see callControl in the api-server).
    throw delegationError(DelegationErrorIds.DELIVERY_FAILED,
      'Could not reach the controlled account core to issue a token', 503);
  }

  if (!peer.ok) {
    const peerBody = peer.body as { id?: unknown; error?: { id?: unknown } } | null | undefined;
    const peerErrorId = peerBody?.error?.id ?? peerBody?.id;
    const credentialGone = (peer.status === 401 || peer.status === 403) && peerErrorId === 'invalid-access-token';
    const endedOnPeer = peer.status === 410 && peerErrorId === DelegationErrorIds.NOT_ACTIVE;
    if (credentialGone || endedOnPeer) {
      // The control credential is gone on B, or B answers the relationship
      // ended (its record gone, or its delegate account found gone): mark stale.
      // Only these two answers: a stale mirror reads, on B's side, as "the
      // delegate no longer holds it" and retires the relationship there, so
      // any other refusal (a suspended account, an identity mismatch, a
      // forbidden call) leaves the mirror as it is.
      await store.updateMirrorContent(mall, params.aUserId, mirror, { status: C.STATUS.STALE });
      throw delegationError(DelegationErrorIds.NOT_ACTIVE,
        'This delegation relationship is no longer active on the controlled account', 410,
        { peerStatus: peer.status });
    }
    throw delegationError(DelegationErrorIds.DELIVERY_FAILED,
      'The controlled account core did not issue a token', 503, { peerStatus: peer.status });
  }

  const body = (peer.body ?? {}) as { token?: string; apiEndpoint?: string };
  if (body.token == null || body.apiEndpoint == null) {
    throw delegationError(DelegationErrorIds.DELIVERY_FAILED,
      'The controlled account core returned an incomplete token response', 502);
  }
  return { token: body.token, apiEndpoint: body.apiEndpoint };
}

// ------------------------------------------------------------------ helpers

/**
 * The personal access named after the delegate must be a delegate PAT: an
 * unmarked one (a sign-in of the account with that app id) is neither
 * rotated nor stamped with the marker.
 */
function assertDelegatePat (pat: { clientData?: unknown }): void {
  const kind = (pat.clientData as { delegation?: { kind?: unknown } } | null | undefined)?.delegation?.kind;
  if (kind !== C.CLIENTDATA_KIND.DELEGATE_PAT) {
    throw delegationError(DelegationErrorIds.CREATION_FAILED,
      'An access of the delegate token\'s name exists that is not a delegate token', 409);
  }
}

/** Duplicate/uniqueness-violation classifier (personal access (type,name)). */
function isDuplicateErr (err: unknown): boolean {
  const e = err as { id?: string; isDuplicate?: boolean; data?: { id?: string }; message?: string };
  if (e?.isDuplicate === true) return true;
  const id = e?.id || e?.data?.id;
  if (id === 'item-already-exists' || id === 'duplicate') return true;
  const msg = String(e?.message || err).toLowerCase();
  return msg.includes('already exists') || msg.includes('duplicate');
}

export { handleIssueToken, getToken, delegateAppId };
export type { IssueTokenDeps, GetTokenDeps, PeerResult };
