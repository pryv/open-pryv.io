/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * Account-delegation plugin: create-from-delegate orchestration.
 *
 * A brand-new controlled account (B) is created directly by a delegate (A),
 * active at birth with no consent handshake (the immediate/no-consent path,
 * distinct from the B-initiated attach handshake). Two functions, one per side
 * of the same-platform relationship:
 *
 *   createAccount: runs on the DELEGATE's core (A), gated on A's personal
 *     token. It refuses a missing username or A's own (the host applies the
 *     registration rules before, the target core again), picks the target core
 *     (the `core` param, validated against the platform core list; default =
 *     A's own core), pre-provisions the A-side notify access (its endpoint is
 *     the teardown mirror-sync channel), then calls the target core's system
 *     endpoint. On success it writes A's immediately-active mirror. The relId is
 *     minted on A and echoed by the target (the same discipline the invite path
 *     uses, B minting the relId there), so the notify marker can carry it before
 *     the round trip.
 *
 *   handleSystemCreateAccount: runs on the TARGET core (B's core), reached
 *     cross-core behind the `/system/*` gate (or in-process on the same-core
 *     fast path). It claims the username platform-wide, creates the user
 *     through the business repository path (optional email, optional
 *     password → random unguessable hash), mints the control access, writes
 *     the immediately-active anchor, and returns the control endpoint. Any
 *     failure once the account is created rolls the whole account back
 *     (release the claim + delete the user) so a half-created account never
 *     lingers; a failure inside the creation is undone by the creation itself.
 *
 *   handleUndoCreation: runs on the TARGET core too, reached with the control
 *     access the creation minted (or in-process on the same core), when A
 *     could not record the account it created: erases that account while it
 *     is still exactly what the creation left (see the function).
 *
 * Pure module: the account provisioning (platform claim + repository insert), its
 * rollback, all storage, and the cross-core delivery arrive via injected deps, so
 * the whole flow is unit-testable with fakes and no api-server / business imports.
 */

import * as C from './constants.ts';
import { DelegationErrorIds } from './errorIds.ts';
import * as store from './store.ts';
import type { MallLike } from './store.ts';
import type { AnchorContent, MirrorContent } from './model.ts';
import { DelegationError, delegationError } from './attach.ts';

// ------------------------------------------------------------------ deps shapes

type Identity = { host: string; hostSlug: string };
type PeerResult = { ok: boolean; status: number; body: unknown };

/** Resolution of the target core for a create-from-delegate request. */
type CoreResolution = {
  isSelf: boolean;       // does the target core host on THIS core?
  hostSlug: string;      // target core host slug (stamped into the mirror)
  host: string;
  coreBaseUrl?: string;  // set when cross-core
};

/**
 * What became of the address given to the creation: `proved` (the account's
 * email, proved by code), `asserted` (the account's email, the platform asks
 * no proof), `pending` (not the account's email until its holder opens the
 * verification link).
 */
type EmailStatus = 'proved' | 'asserted' | 'pending';

/** The account-provisioning result on the target core. */
type ProvisionResult = {
  userId: string;
  emailStatus?: EmailStatus;
  emailVerificationSent?: boolean;
  /**
   * What may not be undone (a proof consumed, a mail sent): called once the
   * relationship is written, never for a creation rolled back. Its outcome is
   * merged into the answer; its failure does not fail the creation.
   */
  afterCommit?: () => Promise<{ emailVerificationSent?: boolean }>;
};

/** Params the target core needs to claim + create the account. */
type ProvisionParams = {
  username: string;
  email?: string;
  password?: string;
  language?: string;
  /** The invitation token, where the creating core's registration needs one. */
  invitationToken?: string;
  /** The registration email-challenge proof for `email`, where the creating core requires one. */
  emailProof?: string;
};

/** Ids of the target core's refusals answered to the delegate as they are (registration ids). */
const INVITATION_TOKEN_INVALID = 'invitationToken-invalid';
const ITEM_ALREADY_EXISTS = 'item-already-exists';
const FORBIDDEN = 'forbidden';
const EMAIL_NOT_VERIFIED = 'Email address not verified: request a verification code and verify it first.';

function isEmailStatus (v: unknown): v is EmailStatus {
  return v === 'proved' || v === 'asserted' || v === 'pending';
}

/** The email outcome fields of an answer, only those well formed (a peer's answer is not trusted further). */
function emailOutcome (body: { emailStatus?: unknown; emailVerificationSent?: unknown }): { emailStatus?: EmailStatus; emailVerificationSent?: boolean } {
  return {
    ...(isEmailStatus(body.emailStatus) ? { emailStatus: body.emailStatus } : {}),
    ...(typeof body.emailVerificationSent === 'boolean' ? { emailVerificationSent: body.emailVerificationSent } : {}),
  };
}

type CreateAccountDeps = {
  mall: MallLike;
  now: () => number;
  idGen: () => string;
  self: Identity;        // acting (A) core identity
  /**
   * Validate the requested `core` param against the platform core registry and
   * resolve it to a target. `undefined`/empty → A's own core. Unknown core →
   * throws DelegationError(delegation-unknown-core, 400).
   */
  resolveTargetCore: (core: string | undefined) => Promise<CoreResolution>;
  /**
   * Deliver the create-account request to the target core: same-core dispatches
   * directly to handleSystemCreateAccount; cross-core posts to
   * `/system/delegation/create-account` with the core-to-core credential.
   */
  callCreateAccount: (target: CoreResolution, payload: CreateAccountPayload) => Promise<PeerResult>;
  /**
   * Remove the account the target core created, when this account could not
   * record it (its mirror write failed twice). `controlApiEndpoint` is the
   * control endpoint the target core answered: held in memory only, the
   * mirror that would have kept it was not written. Answers true once the
   * account is gone, false when it is not removed (it then stays with its
   * relationship). A throw counts as false. Absent: nothing is removed.
   */
  undoCreatedAccount?: (target: CoreResolution, created: CreatedAccount) => Promise<boolean>;
};

/** The account a creation made on the target core, as the delegate's core knows it. */
type CreatedAccount = { username: string; relId: string; controlApiEndpoint: string; invitationToken?: string };

type SystemCreateAccountDeps = {
  mall: MallLike;
  now: () => number;
  self: Identity;        // acting (B) core identity; its hostSlug is echoed to A
  /**
   * Claim the username platform-wide and create the user through the business
   * repository path. Throws a DelegationError: delegation-invalid-username
   * (400), delegation-username-taken (409) on a name conflict, the
   * registration refusals answered as they are (invitationToken-invalid,
   * forbidden, item-already-exists, invalid-parameters-format), or
   * delegation-creation-failed (502) on any other creation failure (releasing
   * its own claim first).
   */
  provisionAccount: (params: ProvisionParams) => Promise<ProvisionResult>;
  /**
   * Roll a just-created account fully back (release the platform username claim
   * AND delete the user's data) when a post-creation step (anchor/control mint)
   * fails, and give back the invitation token it consumed once its erasure
   * has started. Best-effort; never throws through the caller's error.
   */
  rollbackAccount: (username: string, userId: string, opts?: { invitationToken?: string }) => Promise<unknown>;
  /**
   * Record an unexpected failure of the provisioning (its detail is not
   * answered to the calling core). The host removes credentials before logging.
   */
  logFailure?: (err: unknown) => void;
};

// ------------------------------------------------------------------- payloads

type CreateAccountPayload = {
  relId: string;
  username: string;
  email?: string;
  password?: string;
  language?: string;
  invitationToken?: string;
  emailProof?: string;
  delegate: { username: string; hostSlug: string; userId?: string };
  notifyApiEndpoint?: string;
};

type CreateAccountResponse = {
  controlApiEndpoint: string;
  relId: string;
  controlledHostSlug: string;
  emailStatus?: EmailStatus;
  emailVerificationSent?: boolean;
};

// ------------------------------------------------------------------ error type

/** Duck-typed guard for a DelegationError crossing the injected-dep boundary. */
function isDelegationErr (e: unknown): e is DelegationError {
  return e != null && typeof (e as { id?: unknown }).id === 'string' &&
    typeof (e as { httpStatus?: unknown }).httpStatus === 'number';
}

// ============================================================ A-side: create

/**
 * createAccount: A creates a brand-new controlled account, active at birth.
 * On a delivery/creation failure answered by the target core the
 * pre-provisioned notify access is swept so A is left with no dangling
 * half-relationship. A failure writing A's mirror after the target created
 * the account is tried once more, then answered 502 (see `writeMirror`); the
 * account is then removed through `undoCreatedAccount` when the host can, and
 * the notify access with it.
 */
async function createAccount (deps: CreateAccountDeps, params: {
  aUserId: string;
  aUsername: string;
  username: string;
  email?: string;
  password?: string;
  core?: string;
  language?: string;
  invitationToken?: string;
  emailProof?: string;
}): Promise<{ delegation: Record<string, unknown>; apiEndpoint?: string; emailStatus?: EmailStatus; emailVerificationSent?: boolean }> {
  const { mall, now, idGen, self } = deps;
  const username = String(params.username || '').trim();
  if (username.length === 0) {
    throw delegationError(DelegationErrorIds.UNKNOWN_USERNAME, 'A username for the new account is required', 400);
  }
  if (username.toLowerCase() === params.aUsername.toLowerCase()) {
    throw delegationError(DelegationErrorIds.SELF_NOT_ALLOWED, 'An account may not delegate to itself', 400);
  }

  // Validate + resolve the target core (throws delegation-unknown-core on a bad
  // `core` param). Default = A's own core.
  const target = await deps.resolveTargetCore(params.core);

  const relId = idGen();

  // Pre-provision the A-side notify access: its endpoint is handed to the target
  // core and stored on B's anchor for the teardown mirror-sync channel.
  await store.ensureParents(mall, params.aUserId);
  const notify = await store.mintMarkerAccess(mall, params.aUserId, {
    name: '__deleg-ntf-' + relId.substring(0, 8),
    clientDataDelegation: { kind: C.CLIENTDATA_KIND.NOTIFY, relId },
    expires: null,
  });
  const notifyApiEndpoint = notify.apiEndpoint;

  const payload: CreateAccountPayload = {
    relId,
    username,
    email: params.email,
    password: params.password,
    language: params.language,
    delegate: { username: params.aUsername, hostSlug: self.hostSlug, userId: params.aUserId },
    notifyApiEndpoint,
  };
  if (typeof params.invitationToken === 'string') payload.invitationToken = params.invitationToken;
  if (typeof params.emailProof === 'string') payload.emailProof = params.emailProof;

  let peer: PeerResult;
  try {
    peer = await deps.callCreateAccount(target, payload);
  } catch {
    // No detail in the answer: the call carries the notify endpoint, the new
    // account's password, invitation token and email proof, which what it throws may
    // quote. The host logs it.
    await sweepNotify(mall, params.aUserId, relId);
    throw delegationError(DelegationErrorIds.CREATION_FAILED,
      'Could not reach the target core to create the delegated account', 502);
  }
  if (!peer.ok) {
    await sweepNotify(mall, params.aUserId, relId);
    throw mapCreateFailure(peer);
  }

  const body = (peer.body ?? {}) as Partial<CreateAccountResponse>;
  if (body.controlApiEndpoint == null) {
    await sweepNotify(mall, params.aUserId, relId);
    throw delegationError(DelegationErrorIds.CREATION_FAILED,
      'The target core returned an incomplete create response', 502);
  }
  const controlledHostSlug = body.controlledHostSlug ?? target.hostSlug;
  const activatedAt = now();

  const mirrorContent: MirrorContent = {
    relId,
    controlled: { username, hostSlug: controlledHostSlug },
    status: C.STATUS.ACTIVE,
    origin: C.ORIGIN.CREATED,
    controlApiEndpoint: body.controlApiEndpoint,
    requestedAt: activatedAt,
    activatedAt,
  };
  try {
    await writeMirror(mall, params.aUserId, mirrorContent, now);
  } catch (err) {
    const created: CreatedAccount = {
      username,
      relId,
      controlApiEndpoint: body.controlApiEndpoint,
      ...(typeof params.invitationToken === 'string' ? { invitationToken: params.invitationToken } : {}),
    };
    if (!(await undoCreated(deps, target, created))) throw err;
    // The account is gone: the notify access its anchor named serves nothing.
    try { await sweepNotify(mall, params.aUserId, relId); } catch (_e) { /* found by no relationship, harmless */ }
    throw delegationError(DelegationErrorIds.CREATION_FAILED,
      'The account "' + username + '" could not be recorded by this account and was not kept', 502);
  }

  return {
    delegation: {
      relId,
      controlled: { username, hostSlug: controlledHostSlug },
      status: C.STATUS.ACTIVE,
      activatedAt,
    },
    // Absent when no email was given, or when the creating core runs an
    // earlier release.
    ...emailOutcome(body),
  };
}

/**
 * Write A's mirror of an account the target core has already created. A
 * failed write is tried once more (unless the first one landed after all):
 * the account and its relationship exist on the target, and without the
 * mirror this account cannot reach it. A second failure answers
 * `delegation-creation-failed` (502) without the storage detail; unless the
 * host then removes the account (see createAccount), the notify access is
 * kept, the new account's anchor names it (its owner can end the
 * relationship).
 */
async function writeMirror (mall: MallLike, aUserId: string, content: MirrorContent, now: () => number): Promise<void> {
  try {
    await store.createMirror(mall, aUserId, content, now);
    return;
  } catch (_first) { /* tried once more below */ }
  try {
    if (await store.findMirrorByRelId(mall, aUserId, content.relId) != null) return;
    await store.createMirror(mall, aUserId, content, now);
  } catch (_second) {
    throw delegationError(DelegationErrorIds.CREATION_FAILED,
      'The account "' + content.controlled.username + '" was created but this account could not record it', 502);
  }
}

/** Whether the host removed the created account; a throw counts as not removed. */
async function undoCreated (deps: CreateAccountDeps, target: CoreResolution, created: CreatedAccount): Promise<boolean> {
  if (deps.undoCreatedAccount == null) return false;
  try {
    return (await deps.undoCreatedAccount(target, created)) === true;
  } catch (_e) {
    return false;
  }
}

/** Map a non-ok create-account peer response to the right DelegationError. */
function mapCreateFailure (peer: PeerResult): DelegationError {
  const body = (peer.body ?? {}) as { id?: string; data?: unknown; error?: { id?: string; data?: unknown } };
  const bodyId = body?.error?.id || body?.id;
  if (bodyId === INVITATION_TOKEN_INVALID) {
    return delegationError(INVITATION_TOKEN_INVALID, 'Invalid invitation token', 400);
  }
  // The email proof given for the address is not valid on the creating core.
  if (bodyId === FORBIDDEN && peer.status === 403) {
    const raw = body?.error?.data ?? body?.data;
    if (raw != null && typeof raw === 'object' && (raw as { emailVerificationRequired?: unknown }).emailVerificationRequired === true) {
      return delegationError(FORBIDDEN, EMAIL_NOT_VERIFIED, 403, { emailVerificationRequired: true });
    }
  }
  // Registration closed on the creating core (its setup is pending).
  if (bodyId === FORBIDDEN && peer.status === 403) {
    return delegationError(FORBIDDEN, 'Registration opens once the platform setup is finished.', 403);
  }
  // A unique account value (the email) held by another account: the field
  // names come back, as a registration answers them.
  if (bodyId === ITEM_ALREADY_EXISTS) {
    const raw = body?.error?.data ?? body?.data;
    const data = raw != null && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : undefined;
    const fields = data != null && Object.keys(data).length > 0 ? Object.keys(data).join(', ') : 'value';
    return delegationError(ITEM_ALREADY_EXISTS, 'An account with this ' + fields + ' already exists', 409, data);
  }
  if (peer.status === 409 || bodyId === DelegationErrorIds.USERNAME_TAKEN) {
    return delegationError(DelegationErrorIds.USERNAME_TAKEN,
      'The requested username is already taken', 409);
  }
  if (bodyId === DelegationErrorIds.INVALID_USERNAME) {
    return delegationError(DelegationErrorIds.INVALID_USERNAME,
      'The requested username does not follow the registration rules', 400);
  }
  if (bodyId === DelegationErrorIds.UNKNOWN_CORE) {
    return delegationError(DelegationErrorIds.UNKNOWN_CORE,
      'The target core is unknown to this platform', 400);
  }
  return delegationError(DelegationErrorIds.CREATION_FAILED,
    'The target core could not create the delegated account', 502, { peerStatus: peer.status });
}

async function sweepNotify (mall: MallLike, aUserId: string, relId: string): Promise<void> {
  const notify = await store.findMarkerAccess(mall, aUserId, relId, C.CLIENTDATA_KIND.NOTIFY);
  if (notify != null) await store.deleteAccessById(mall, aUserId, notify.id);
}

// ==================================================== target core: provision

/**
 * handleSystemCreateAccount: runs on B's core. Claims + creates the account,
 * then mints the control access and writes the immediately-active anchor. On any
 * failure AFTER the account exists, the whole account is rolled back (claim +
 * user data) so no orphaned account survives.
 *
 * The relId is A-minted and carried in the payload; it is echoed back so A can
 * confirm the relationship it opened. The delegate identity stamped into the
 * control marker and the anchor comes from the payload's `delegate` (A's own
 * verified identity on A's core), never re-derived here.
 */
async function handleSystemCreateAccount (deps: SystemCreateAccountDeps, payload: CreateAccountPayload): Promise<CreateAccountResponse> {
  const { mall, now, self } = deps;
  const relId = String(payload.relId || '').trim();
  if (relId.length === 0) {
    throw delegationError(DelegationErrorIds.CREATION_FAILED, 'A relationship id is required', 400);
  }
  const delegate = payload.delegate;
  if (delegate?.username == null) {
    throw delegationError(DelegationErrorIds.CREATION_FAILED, 'A delegate identity is required', 400);
  }

  // 1. Claim the username platform-wide + create the user (optional email,
  //    optional password → random hash). Throws what provisionAccount throws
  //    (username-taken, creation-failed, the registration refusals).
  const provisioned = await deps.provisionAccount({
    username: payload.username,
    email: payload.email,
    password: payload.password,
    language: payload.language,
    ...(typeof payload.invitationToken === 'string' ? { invitationToken: payload.invitationToken } : {}),
    // Passed as received: the host refuses a value that is not a string.
    ...(payload.emailProof != null ? { emailProof: payload.emailProof } : {}),
  });
  const userId = provisioned.userId;

  // 2. Provision the delegation substrate on B: control access + active anchor.
  //    Any failure here rolls the freshly-created account fully back.
  let controlApiEndpoint: string;
  try {
    await store.ensureParents(mall, userId);

    const control = await store.mintMarkerAccess(mall, userId, {
      name: '__deleg-ctl-' + relId.substring(0, 8),
      clientDataDelegation: {
        kind: C.CLIENTDATA_KIND.CONTROL,
        relId,
        delegate: { username: delegate.username, hostSlug: delegate.hostSlug },
      },
      expires: null,
    });
    if (control.apiEndpoint == null) {
      throw delegationError(DelegationErrorIds.CREATION_FAILED, 'The control access has no reachable endpoint', 502);
    }

    const activatedAt = now();
    // The delegate's account id, when its core reports it (an older core does
    // not): recorded on the anchor only, never in the control marker.
    const anchorDelegate: AnchorContent['delegate'] = { username: delegate.username, hostSlug: delegate.hostSlug };
    if (typeof delegate.userId === 'string' && delegate.userId.length > 0) anchorDelegate.userId = delegate.userId;
    const anchorContent: AnchorContent = {
      relId,
      delegate: anchorDelegate,
      status: C.STATUS.ACTIVE,
      origin: C.ORIGIN.CREATED,
      requestedAt: activatedAt,
      activatedAt,
      notifyApiEndpoint: payload.notifyApiEndpoint,
      controlAccessId: control.id,
    };
    await store.createAnchor(mall, userId, anchorContent, now);
    controlApiEndpoint = control.apiEndpoint;
  } catch (err) {
    // Roll the whole account back: release the platform claim + delete the user
    // data. Best-effort: the original failure must surface.
    try {
      await deps.rollbackAccount(payload.username, userId,
        typeof payload.invitationToken === 'string' ? { invitationToken: payload.invitationToken } : undefined);
    } catch (_e) { /* surface original */ }
    if (isDelegationErr(err)) throw err;
    // The detail is logged by the host, never answered: it may quote the
    // notify endpoint (a credential on the delegate's account) or an internal error.
    try { deps.logFailure?.(err); } catch (_e) { /* surface the answer */ }
    throw delegationError(DelegationErrorIds.CREATION_FAILED,
      'Could not provision the delegation relationship for the new account', 502);
  }

  // 3. Committed: what may not be undone (a proof consumed, a mail sent).
  let committed: { emailVerificationSent?: boolean } = {};
  if (provisioned.afterCommit != null) {
    try {
      committed = await provisioned.afterCommit();
    } catch (err) {
      try { deps.logFailure?.(err); } catch (_e) { /* the account stands */ }
    }
  }
  return { controlApiEndpoint, relId, controlledHostSlug: self.hostSlug, ...emailOutcome({ ...provisioned, ...committed }) };
}

// ================================================ target core: undo creation

type UndoCreationDeps = {
  mall: MallLike;
  now: () => number;
  /**
   * Whether the account is exactly what its creation left: no access but the
   * control access `controlAccessId` ever (deleted ones included), its
   * password as set by the creation (not changed after `activatedAt`), no
   * address proved by its holder. A read that fails throws: never "untouched".
   */
  accountUntouched: (bUserId: string, facts: { controlAccessId: string; activatedAt: number }) => Promise<boolean>;
  /**
   * Erase the account as a rolled-back creation is erased, asking `confirm`
   * once the erasure is recorded as in progress, before its first step (the
   * invitation token the creation consumed is given back only once `confirm`
   * agreed). Answers true once the account is gone, false when `confirm`
   * refused (nothing erased). Throws when the erasure fails or the account
   * still stands after it.
   */
  eraseCreatedAccount: (bUsername: string, bUserId: string, opts: { invitationToken?: string; confirm: () => Promise<boolean> }) => Promise<boolean>;
  logger?: { info?: (msg: string, ...rest: unknown[]) => void };
};

type UndoCreationParams = {
  bUserId: string;
  bUsername: string;
  /** The relationship id of the calling control access's marker. */
  relId: string;
  /** The delegate the calling control access names (its marker), or the caller on the same core. */
  delegate: { username?: string; hostSlug?: string; userId?: string };
  /** The id of the calling control access (on the same core: the one the anchor names). */
  controlAccessId: string;
  /** The relationship id the caller names, when it does: must be the marker's. */
  requestedRelId?: unknown;
  /** The invitation token the creation consumed, given back with the account. */
  invitationToken?: unknown;
};

/** One answer for every refusal that depends on what the account's holder did. */
const UNDO_REFUSED = 'This account can no longer be removed by its creation';

/**
 * handleUndoCreation: runs on the controlled account's core, called with the
 * control access a creation minted, when the delegate's core could not record
 * the account it created. The account is erased, as a creation rolled back,
 * only while it is exactly what the creation left: its relationship active,
 * made by that creation (`origin: created`, this control access, this
 * delegate), the only one of the account, at most
 * `UNDO_CREATION_WINDOW_SECONDS` old, no delegate token ever issued, and the
 * account untouched by anyone (see `accountUntouched`). The checks run again
 * once the erasure is recorded as in progress, before anything goes, so a
 * sign-in between the two checks keeps the account. Nothing that uses the
 * account reads that record: an act after the second check (milliseconds
 * before the erasure's first step) is lost with the account, as for any
 * erasure (`auth.delete`, the auto-deletion sweep). Every refusal that
 * depends on the account's state answers the same `forbidden`.
 */
async function handleUndoCreation (deps: UndoCreationDeps, params: UndoCreationParams): Promise<{ undone: true }> {
  const { mall, now } = deps;
  const refused = () => delegationError(FORBIDDEN, UNDO_REFUSED, 403);
  const relId = String(params.relId || '');
  if (relId === '' || (params.requestedRelId != null && params.requestedRelId !== relId)) throw refused();

  async function check (): Promise<void> {
    const anchor = await store.findAnchorByRelId(mall, params.bUserId, relId);
    const content = anchor?.content as AnchorContent | undefined;
    if (anchor == null || content == null || content.status !== C.STATUS.ACTIVE) {
      throw delegationError(DelegationErrorIds.NOT_ACTIVE, 'This delegation relationship is not active', 410);
    }
    if (content.origin !== C.ORIGIN.CREATED) throw refused();
    if (typeof content.controlAccessId !== 'string' || content.controlAccessId !== params.controlAccessId) throw refused();
    const delegate = content.delegate;
    const delegateName = String(delegate?.username ?? '').toLowerCase();
    // Both named: two absent names or hosts are no match.
    if (delegateName === '' || typeof delegate?.hostSlug !== 'string' || delegate.hostSlug === '' ||
        delegateName !== String(params.delegate.username ?? '').toLowerCase() ||
        delegate.hostSlug !== params.delegate.hostSlug ||
        (delegate?.userId != null && params.delegate.userId != null && delegate.userId !== params.delegate.userId)) {
      throw delegationError(DelegationErrorIds.DELEGATE_MISMATCH,
        'The delegate identity does not match this delegation relationship', 403);
    }
    // No delegate token was ever issued (each issue records both).
    if (content.lastTokenIssuedAt != null || content.patAccessId != null) throw refused();
    // The account's only relationship.
    const anchors = await store.listAnchorsStored(mall, params.bUserId, { limit: 2 });
    if (anchors.length !== 1 || anchors[0].id !== anchor.id) throw refused();
    const activatedAt = content.activatedAt;
    if (typeof activatedAt !== 'number' || !Number.isFinite(activatedAt)) throw refused();
    const age = now() - activatedAt;
    if (age < 0 || age > C.UNDO_CREATION_WINDOW_SECONDS) throw refused();
    if (!(await deps.accountUntouched(params.bUserId, { controlAccessId: content.controlAccessId, activatedAt }))) throw refused();
  }

  await check();
  // Checked again once the erasure is recorded as in progress: what refuses
  // then keeps the account, and is answered.
  let recheckFailure: unknown = null;
  const erased = await deps.eraseCreatedAccount(params.bUsername, params.bUserId, {
    ...(typeof params.invitationToken === 'string' ? { invitationToken: params.invitationToken } : {}),
    confirm: async () => {
      try {
        await check();
        return true;
      } catch (err) {
        recheckFailure = err;
        return false;
      }
    },
  });
  if (!erased) {
    if (recheckFailure != null) throw recheckFailure;
    throw new Error('the created account was not erased');
  }
  try {
    deps.logger?.info?.('delegation: creation undone at its delegate\'s request', {
      relId, username: params.bUsername, delegate: String(params.delegate.username) + '@' + String(params.delegate.hostSlug),
    });
  } catch (_e) { /* the account is gone */ }
  return { undone: true };
}

export { createAccount, handleSystemCreateAccount, handleUndoCreation };
export type {
  CreateAccountDeps,
  CreatedAccount,
  UndoCreationDeps,
  UndoCreationParams,
  SystemCreateAccountDeps,
  CreateAccountPayload,
  CreateAccountResponse,
  CoreResolution,
  ProvisionParams,
  ProvisionResult,
  EmailStatus,
};
