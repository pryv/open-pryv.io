/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
import { recordAccountCreated } from './accountCreationAudit.ts';
import { logErrorSummary } from './errorSummary.ts';
import { delegationLimits } from './delegationInvites.ts';
import { registrationClosedBySetup, REGISTRATION_CLOSED_BY_SETUP } from 'business/src/admin/registrationGate.ts';
const require = createRequire(import.meta.url);

/**
 * Shared deps builder for the create-from-delegate account-provisioning path.
 *
 * The target core needs to claim a username platform-wide and create a user
 * through the business repository path, with an OPTIONAL email and an OPTIONAL
 * password (a random unguessable hash when omitted, so the account is reachable
 * only through its delegates until one sets a real password). It must NOT reuse
 * the register / system.createUser params schema — that schema force-appends
 * `email` to `required` (isRequiredInValidation account streams). Instead we
 * build the User and call `repository.insertOne` directly; the domain layer
 * already tolerates a null email.
 *
 * Both the same-core fast path (methods/delegations.ts) and the cross-core
 * system route (routes/system.ts) inject the same provisionAccount/rollbackAccount
 * pair, so the provisioning + rollback semantics stay in one place.
 */

const crypto = require('crypto');
const { getUsersRepository } = require('business/src/users/index.ts');
const { User } = require('business/src/users/index.ts');
const { getPlatform } = require('platform');
const { buildMallForCmc } = require('./cmcMall.ts');
const { selfIdentityHost } = require('./selfIdentityHost.ts');
const { slug } = require('cmc');
const { ready, getLogger } = require('@pryv/boiler');
const { USERNAME_REGEXP_STR } = require('../../schema/helpers.ts');
const Deletion = require('business/src/auth/deletion.ts').default;
const { getStorageLayer } = require('storage');
const errorsFactory = require('errors').factory;
const registrationPolicy = require('business/src/emails/registrationPolicy.ts');
const challenge = require('business/src/emails/challenge.ts');
const emailsContainer = require('business/src/emails/container.ts');
const emailsOperations = require('business/src/emails/operations.ts');
const emailsConstants = require('business/src/emails/constants.ts');
const timestamp = require('unix-timestamp');
const { createVerificationMailer } = require('./verificationMail.ts') as typeof import('./verificationMail.ts');

const logger = getLogger('delegations:accounts');

type ProvisionParams = {
  username: string;
  email?: string;
  password?: string;
  language?: string;
  invitationToken?: string;
  /** The registration email-challenge proof for `email`, where registration requires one. */
  emailProof?: string;
};

/**
 * What became of the address given to the creation: `proved` (primary, proved
 * by code), `asserted` (primary, the platform asks no proof), `pending` (not
 * the account's email until its holder opens the verification link).
 */
type EmailStatus = 'proved' | 'asserted' | 'pending';
type ProvisionResult = { userId: string; emailStatus?: EmailStatus; emailVerificationSent?: boolean };

type ItemLike = { id?: string; data?: { id?: string }; message?: string };

/** Ids answered as a registration answers them. */
const INVITATION_TOKEN_INVALID = 'invitationToken-invalid';
const ITEM_ALREADY_EXISTS = 'item-already-exists';
const FORBIDDEN = 'forbidden';
/** As a registration answers a missing or wrong email proof. */
const EMAIL_NOT_VERIFIED = 'Email address not verified: request a verification code and verify it first.';

/** The conflicting fields an "already exists" error names (`data`), else null. */
function conflictingFields (err: unknown): Record<string, unknown> | null {
  const data = (err as { data?: unknown } | null)?.data;
  if (data == null || typeof data !== 'object' || Array.isArray(data)) return null;
  return data as Record<string, unknown>;
}

/** True when a storage error signals a username / unique-field already exists. */
function isAlreadyExists (err: unknown): boolean {
  const e = err as ItemLike;
  const id = e?.id || e?.data?.id;
  if (id === 'item-already-exists' || id === 'duplicate') return true;
  const msg = String(e?.message || err).toLowerCase();
  return msg.includes('already exists') || msg.includes('duplicate');
}

const USERNAME_RE = new RegExp(USERNAME_REGEXP_STR);

/**
 * Refuse a username a delegate may not create, as the public registration
 * refuses it: the registration pattern (lowercase, as registered names are)
 * with a `delegation-invalid-username` 400, and a reserved name with
 * `delegation-username-taken` 409 (the registration answers a reserved name
 * as taken). Checked on the delegate's core before anything is written, and
 * again on the core that creates the account.
 */
export async function assertDelegatedUsernameAllowed (username: string): Promise<void> {
  const delegation = require('delegation');
  const DelegationErrorIds = delegation.errorIds.DelegationErrorIds;
  const delegationError = delegation.attach.delegationError;
  if (!USERNAME_RE.test(username)) {
    throw delegationError(DelegationErrorIds.INVALID_USERNAME,
      'The requested username does not follow the registration rules', 400, { username });
  }
  const platform = await getPlatform();
  await platform.refreshPlatformNames();
  if (platform.isUsernameReserved(username)) {
    throw delegationError(DelegationErrorIds.USERNAME_TAKEN,
      'The requested username is already taken', 409, { username });
  }
}

/** A random, unguessable password — the passwordless-account marker. */
function randomPassword (): string {
  return crypto.randomBytes(24).toString('base64url');
}

/**
 * Build the { mall, now, self, provisionAccount, rollbackAccount } deps for
 * delegation.handleSystemCreateAccount on THIS core.
 */
export async function buildSystemCreateAccountDeps (): Promise<{
  mall: unknown;
  now: () => number;
  self: { host: string; hostSlug: string };
  provisionAccount: (params: ProvisionParams) => Promise<ProvisionResult>;
  rollbackAccount: (username: string, userId: string, opts?: { invitationToken?: string }) => Promise<void>;
  logFailure: (err: unknown) => void;
}> {
  const config = await ready();
  const mall = await buildMallForCmc();
  const usersRepository = await getUsersRepository();
  const platform = await getPlatform();
  const delegation = require('delegation');
  const DelegationErrorIds = delegation.errorIds.DelegationErrorIds;
  const delegationError = delegation.attach.delegationError;

  const host = selfHost(config);
  const self = { host, hostSlug: slug.slugifyHost(host) };
  const mailer = createVerificationMailer({ config, logger, usersRepository });

  async function provisionAccount (params: ProvisionParams): Promise<ProvisionResult> {
    const username = String(params.username || '').trim();
    if (username.length === 0) {
      throw delegationError(DelegationErrorIds.CREATION_FAILED, 'A username for the new account is required', 400);
    }
    await assertDelegatedUsernameAllowed(username);
    // The address, where registration on THIS core requires a proved one:
    // stored as the account's email only with the proof a registration needs;
    // without it, recorded as pending (it reserves nothing) and a verification
    // link is mailed. Checked before the invitation token is claimed, so a
    // refusal claims nothing. Whatever `followRegistrationPolicy` says: that
    // switch decides who may create accounts, this rule protects the
    // address (as `account.update { email }` does); the ungated way for an
    // operator stays system.createUser.
    const email = typeof params.email === 'string' && params.email.trim() !== '' ? params.email : undefined;
    let mode: 'none' | EmailStatus = email == null ? 'none' : 'asserted';
    if (email != null && await registrationPolicy.isRegistrationVerificationRequired()) {
      if (typeof params.emailProof === 'string' && params.emailProof !== '') {
        if (!(await challenge.checkProof(email, params.emailProof))) {
          throw delegationError(FORBIDDEN, EMAIL_NOT_VERIFIED, 403, { emailVerificationRequired: true });
        }
        mode = 'proved';
      } else {
        // No mail goes to an address another account holds, and none is recorded.
        if (!(await emailsContainer.isRowFreeFor(username, email))) {
          throw delegationError(ITEM_ALREADY_EXISTS, 'An account with this email already exists', 409, { email });
        }
        mode = 'pending';
      }
    }
    // The registration policy of THIS core (the one that creates the
    // account), unless the platform opts out: the invitation token a
    // registration needs here, consumed as a registration consumes it, and
    // given back when the creation fails.
    let tokenClaimed = false;
    const token = String(params.invitationToken ?? '');
    if (delegationLimits(config).followRegistrationPolicy) {
      // Closed while the platform setup is pending, as registration is:
      // checked here too, whatever core or release asked for the account.
      if (await registrationClosedBySetup(config, require('storages').platformDB)) {
        throw delegationError(FORBIDDEN, REGISTRATION_CLOSED_BY_SETUP, 403);
      }
      const claim = await platform.claimInvitationToken(token, username);
      if (claim === 'invalid') throw delegationError(INVITATION_TOKEN_INVALID, 'Invalid invitation token', 400);
      tokenClaimed = claim === 'claimed';
    }
    const giveTokenBack = async () => {
      if (tokenClaimed) await platform.releaseInvitationToken(token, username);
    };
    // Claim the username platform-wide FIRST — the atomic cross-core collision
    // gate (mirrors the registration write order). insertOne's local guard is
    // per-core only, so without this a name hosted on another core would slip
    // through. Single-core also claims a user-core row (registration does too).
    let claimed: boolean;
    try {
      claimed = await platform.setUserCoreIfNotExists(username, platform.coreId);
    } catch (err) {
      await giveTokenBack();
      throw err;
    }
    if (!claimed) {
      await giveTokenBack();
      throw delegationError(DelegationErrorIds.USERNAME_TAKEN,
        'The requested username is already taken', 409, { username });
    }
    let userId: string;
    try {
      const effectivePassword = (typeof params.password === 'string' && params.password.length > 0)
        ? params.password
        : randomPassword();
      const newUser = new User({
        username,
        // A pending address is not the account's email (no platform row).
        email: mode === 'pending' ? undefined : params.email,
        language: params.language,
        password: effectivePassword,
      });
      // withSession=false: no login session / personal access is created — the
      // account is reachable only through its delegates until a real login.
      await usersRepository.insertOne(newUser, false);
      userId = newUser.id as string;
      // The first record of its trail. Never throws; a later roll-back treats
      // the trail as an account deletion does (`audit.onUserDelete`).
      await recordAccountCreated(userId, { source: 'delegation' });
    } catch (err) {
      // insertOne's own compensateFailedInsert already releases the user-core
      // claim when no local user owns the name; release defensively in case the
      // failure happened before that path ran.
      try {
        if (!(await usersRepository.usernameExists(username))) {
          await platform.deleteUserCore(username);
        }
      } catch (_e) { /* best-effort */ }
      await giveTokenBack();
      if (isAlreadyExists(err)) {
        // The conflict names its fields: the username, or another unique
        // value (the email), answered as a registration answers it.
        const fields = conflictingFields(err);
        if (fields != null && !('username' in fields) && Object.keys(fields).length > 0) {
          throw delegationError(ITEM_ALREADY_EXISTS, 'An account with this ' + Object.keys(fields).join(', ') + ' already exists', 409, fields);
        }
        throw delegationError(DelegationErrorIds.USERNAME_TAKEN,
          'The requested username is already taken', 409, { username });
      }
      logFailure(err);
      throw delegationError(DelegationErrorIds.CREATION_FAILED,
        'Could not create the delegated account', 502);
    }

    // The account exists from here: what follows is not a failed insert.
    if (mode === 'proved' && email != null) {
      // Best-effort, as in a registration: the proof expires on its own and
      // consuming it is idempotent; a failed seed leaves the address primary
      // with registration trust (account.get synthesizes the entry).
      try {
        await challenge.consumeProof(email);
      } catch (err) {
        logger.warn('failed to consume the email proof of a controlled-account creation for "' + username + '"',
          err instanceof Error ? err.message : String(err));
      }
      try {
        await emailsContainer.seedInitial(userId, email, undefined,
          { verificationMethod: emailsConstants.METHOD_EMAIL_CODE, verifiedAt: timestamp.now() });
      } catch (err) {
        logger.warn('failed to seed the emails of a controlled account "' + username + '"',
          err instanceof Error ? err.message : String(err));
      }
      return { userId, emailStatus: 'proved' };
    }
    if (mode === 'pending' && email != null) {
      let minted: Array<{ value: string; token: string }>;
      try {
        minted = await emailsOperations.addEmails({ errors: errorsFactory, usersRepository },
          { userId, username, user: { id: userId, username }, accessId: 'system', legacyEmail: null }, [email]);
      } catch (err) {
        // The address was taken since the check, or the store failed: the
        // creation fails as a whole (the roll-back gives the token back).
        await rollbackAccount(username, userId, tokenClaimed ? { invitationToken: token } : undefined);
        if ((err as { id?: unknown } | null)?.id === ITEM_ALREADY_EXISTS) {
          throw delegationError(ITEM_ALREADY_EXISTS, 'An account with this email already exists', 409, { email });
        }
        logFailure(err);
        throw delegationError(DelegationErrorIds.CREATION_FAILED,
          'Could not create the delegated account', 502);
      }
      // A mail that does not go out never fails the creation.
      let sent = 0;
      try {
        sent = await mailer.send({ id: userId, username, ...(params.language != null ? { language: params.language } : {}) }, minted, false);
      } catch (err) {
        logger.warn('verification mail of a controlled account "' + username + '" not sent',
          err instanceof Error ? err.message : String(err));
      }
      return { userId, emailStatus: 'pending', emailVerificationSent: sent > 0 };
    }
    return mode === 'asserted' ? { userId, emailStatus: 'asserted' } : { userId };
  }

  /** A failure, logged by the error's name and codes (never its message, which may quote the password), never answered. */
  function logFailure (err: unknown): void {
    logErrorSummary(logger, 'delegated-account creation failed', err);
  }

  async function rollbackAccount (username: string, userId: string, opts?: { invitationToken?: string }): Promise<void> {
    // Erase the freshly-created account as auth.delete does (platform rows,
    // user-core routing, data, accesses incl. a control access already minted,
    // sessions, files, user directory). Used when a post-creation step (anchor
    // / control mint) fails after the account exists. No relationship
    // teardown: none was established.
    // The invitation token the creation consumed is given back first: the
    // erasure keeps a deleted account's tokens consumed. A no-op for a token
    // this account did not consume. Never logged.
    if (typeof opts?.invitationToken === 'string' && delegationLimits(config).followRegistrationPolicy) {
      await platform.releaseInvitationToken(opts.invitationToken, username);
    }
    try {
      const deletion = new Deletion(null, await getStorageLayer(), config);
      await deletion.eraseAccount({ id: userId, username }, { teardown: false });
    } catch (err) {
      logger.warn('delegated-account rollback failed for "' + username + '"',
        err instanceof Error ? err.message : String(err));
    }
  }

  return { mall, now: nowSeconds, self, provisionAccount, rollbackAccount, logFailure };
}

function nowSeconds (): number { return Math.floor(Date.now() / 1000); }

function selfHost (config: { get: (k: string) => unknown }): string {
  return selfIdentityHost(config);
}
