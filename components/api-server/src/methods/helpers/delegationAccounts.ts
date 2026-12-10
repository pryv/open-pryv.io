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
const { getStorageLayer, getUserAccountStorage } = require('storage');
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
type ProvisionResult = {
  userId: string;
  emailStatus?: EmailStatus;
  /** What waits for the creation to be committed (proof consumption, verification mail). */
  afterCommit?: () => Promise<{ emailVerificationSent?: boolean }>;
};
/** The namespace of the per-address send slot of the creation mails (in place of an account id). */
const CREATION_MAIL_SLOT = 'delegated-creation';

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

/** As the registration and account.update schemas bound them (schema/helpers.ts). */
const EMAIL_MAX_LENGTH = 300;
const LANGUAGE_MIN_LENGTH = 1;
const LANGUAGE_MAX_LENGTH = 5;
/** Letters, then subtags (`en`, `pt-BR`): the language also names mail templates and is a mail-service URL segment. */
const LANGUAGE_TAG = /^[A-Za-z]+(-[A-Za-z0-9]+)*$/;
/** A registration email proof is a 43-character token; anything much longer is not one. */
const EMAIL_PROOF_MAX_LENGTH = 256;
const INVALID_PARAMETERS_FORMAT = 'invalid-parameters-format';

/**
 * Refuse, with `400 invalid-parameters-format`, an `email`, `emailProof` or
 * `language` that is not a string within the bounds registration applies.
 * The method takes no params schema and the core-to-core route passes the
 * body whole, so both the delegate's core and the creating core check here:
 * a value that is not what the gate checked must never reach the account.
 */
export function assertCreateAccountParams (params: { email?: unknown; emailProof?: unknown; language?: unknown }): void {
  const delegationError = require('delegation').attach.delegationError;
  const refuse = (param: string, rule: string) => {
    throw delegationError(INVALID_PARAMETERS_FORMAT, 'Parameter "' + param + '" must be ' + rule, 400, { param });
  };
  if (params.email != null && (typeof params.email !== 'string' || params.email.length > EMAIL_MAX_LENGTH)) {
    refuse('email', 'a string of at most ' + EMAIL_MAX_LENGTH + ' characters');
  }
  if (params.emailProof != null && (typeof params.emailProof !== 'string' || params.emailProof.length > EMAIL_PROOF_MAX_LENGTH)) {
    refuse('emailProof', 'a string of at most ' + EMAIL_PROOF_MAX_LENGTH + ' characters');
  }
  if (params.language != null && (typeof params.language !== 'string' || !LANGUAGE_TAG.test(params.language) ||
      params.language.length < LANGUAGE_MIN_LENGTH || params.language.length > LANGUAGE_MAX_LENGTH)) {
    refuse('language', 'a language tag of ' + LANGUAGE_MIN_LENGTH + ' to ' + LANGUAGE_MAX_LENGTH + ' characters');
  }
}

/** A random, unguessable password, set when none is given: nobody can sign in with it. */
function randomPassword (): string {
  return crypto.randomBytes(24).toString('base64url');
}

/**
 * Build the { mall, now, self, provisionAccount, rollbackAccount, logFailure } deps for
 * delegation.handleSystemCreateAccount on THIS core.
 */
export async function buildSystemCreateAccountDeps (): Promise<{
  mall: unknown;
  now: () => number;
  self: { host: string; hostSlug: string };
  provisionAccount: (params: ProvisionParams) => Promise<ProvisionResult>;
  rollbackAccount: (username: string, userId: string, opts?: { invitationToken?: string }) => Promise<boolean>;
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
    assertCreateAccountParams(params);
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
        // What the gate checked, nothing else; a pending address is not the
        // account's email (no platform row).
        email: mode === 'pending' ? undefined : email,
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
    // What may not be undone (the proof consumed, a mail sent) waits for the
    // creation to be committed (`afterCommit`, called once the delegation
    // relationship is written): a creation rolled back after this point burns
    // no proof and mails nobody, and a retry does not mail again.
    if (mode === 'proved' && email != null) {
      const proved = email;
      return {
        userId,
        emailStatus: 'proved',
        afterCommit: async () => {
          // Best-effort, as in a registration: the proof expires on its own and
          // consuming it is idempotent; a failed seed leaves the address primary
          // with registration trust (account.get synthesizes the entry).
          try {
            await challenge.consumeProof(proved);
          } catch (err) {
            logger.warn('failed to consume the email proof of a controlled-account creation for "' + username + '"',
              err instanceof Error ? err.message : String(err));
          }
          try {
            await emailsContainer.seedInitial(userId, proved, undefined,
              { verificationMethod: emailsConstants.METHOD_EMAIL_CODE, verifiedAt: timestamp.now() });
          } catch (err) {
            logger.warn('failed to seed the emails of a controlled account "' + username + '"',
              err instanceof Error ? err.message : String(err));
          }
          return {};
        }
      };
    }
    if (mode === 'pending' && email != null) {
      let minted: Array<{ value: string; token: string; code?: string | null }>;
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
      const pending = email;
      const language = params.language;
      return {
        userId,
        emailStatus: 'pending',
        afterCommit: async () => ({ emailVerificationSent: await sendCreationMail(userId, username, pending, language, minted) })
      };
    }
    return mode === 'asserted' ? { userId, emailStatus: 'asserted' } : { userId };
  }

  /**
   * The verification mail of a pending address given to a creation. Besides
   * the budgets of the mail (keyed by the new account, fresh at each
   * creation), one such mail per address per resend cooldown, whatever the
   * account: a delegate creating accounts with the same address does not
   * mail its holder each time. Answers whether the mail went out.
   */
  async function sendCreationMail (userId: string, username: string, email: string, language: string | undefined,
    minted: Array<{ value: string; token: string; code?: string | null }>): Promise<boolean> {
    // The codes of a mail that is not sent die (the mailer does it for the mails it handles).
    const dropCodes = async () => {
      for (const m of minted) if (m.code != null) await emailsOperations.discardCodeQuietly(userId, m.value);
    };
    if (!mailer.isLive()) { await dropCodes(); return false; }
    let reserved: boolean;
    try {
      reserved = await emailsOperations.reserveSendSlot(CREATION_MAIL_SLOT, email);
    } catch (err) {
      logger.warn('verification mail of a controlled account "' + username + '" not sent: ' +
        (err instanceof Error ? err.message : String(err)));
      await dropCodes();
      return false;
    }
    if (!reserved) {
      logger.info('verification mail of a controlled account "' + username + '" not sent: a creation mailed this address recently');
      await dropCodes();
      return false;
    }
    let sent = 0;
    try {
      // A mail that does not go out never fails the creation.
      sent = await mailer.send({ id: userId, username, ...(language != null ? { language } : {}) }, minted, false);
    } catch (err) {
      logger.warn('verification mail of a controlled account "' + username + '" not sent: ' +
        (err instanceof Error ? err.message : String(err)));
    }
    if (sent === 0) await emailsOperations.releaseSendSlot(CREATION_MAIL_SLOT, email).catch(() => {});
    return sent > 0;
  }

  /** A failure, logged by the error's name and codes (never its message, which may quote the password), never answered. */
  function logFailure (err: unknown): void {
    logErrorSummary(logger, 'delegated-account creation failed', err);
  }

  // Used when a post-creation step (anchor / control mint, the pending
  // address) fails after the account exists. Answers whether the account was
  // erased; a failure is logged, never thrown (an erasure that could not
  // start keeps the invitation token consumed: the account stands).
  async function rollbackAccount (username: string, userId: string, opts?: { invitationToken?: string }): Promise<boolean> {
    try {
      return await eraseCreatedAccountOf(config, platform, username, userId, opts ?? {});
    } catch (err) {
      logger.warn('delegated-account rollback failed for "' + username + '"',
        err instanceof Error ? err.message : String(err));
      return false;
    }
  }

  return { mall, now: nowSeconds, self, provisionAccount, rollbackAccount, logFailure };
}

type LimitsConfig = Parameters<typeof delegationLimits>[0];
type InvitationTokens = { releaseInvitationToken: (token: string, username: string) => Promise<unknown> };

/**
 * The trigger of the erasure of an account a delegate created, rolled back
 * in the same request or undone by the delegate: the erasure ledger records
 * it, as any other erasure (the account existed, its name was known).
 */
const CREATION_UNDONE_TRIGGER = 'creation-undone';

/**
 * Erase a freshly-created account as auth.delete does (platform rows,
 * user-core routing, data, accesses incl. its control access, sessions,
 * files, user directory), with no relationship teardown and the trigger
 * `creation-undone` (kept in its record, so an erasure completed by the
 * auto-deletion sweep is recorded under the same word). `confirm`: see
 * `Deletion.eraseAccount`.
 * Answers false when `confirm` refused (nothing erased), throws when the
 * erasure fails. The invitation token the creation consumed is given back
 * once the erasure is recorded as in progress (from then on it is completed,
 * by the auto-deletion sweep if not by this run) and `confirm` agreed, before
 * its first step: those re-assign a deleted account's tokens, which then stay
 * consumed. An erasure that could not start leaves it consumed. A no-op for a
 * token this account did not consume; never logged.
 */
async function eraseCreatedAccountOf (config: LimitsConfig, platform: InvitationTokens, username: string, userId: string,
  opts: { invitationToken?: string; confirm?: () => Promise<boolean> }): Promise<boolean> {
  const deletion = new Deletion(null, await getStorageLayer(), config);
  const token = typeof opts.invitationToken === 'string' && delegationLimits(config).followRegistrationPolicy ? opts.invitationToken : null;
  // Asked only for a new erasure: one that takes over an unfinished record
  // of this account (stale only after longer than the undo window) is never
  // asked, and its token then stays consumed.
  const confirm = async (): Promise<boolean> => {
    if (opts.confirm != null && !(await opts.confirm())) return false;
    if (token != null) await platform.releaseInvitationToken(token, username);
    return true;
  };
  return await deletion.eraseAccount({ id: userId, username }, { teardown: false, trigger: CREATION_UNDONE_TRIGGER, confirm });
}

/** Ids of a read of a stream that does not exist (the account never had one). */
const UNKNOWN_STREAM_IDS: ReadonlySet<string> = new Set(['unknown-referenced-resource', 'unknown-resource']);

type EmailEntryLike = { time?: number; content?: { status?: unknown; verificationMethod?: unknown; verifiedAt?: unknown } };

/** The email entries of the account; none when it never had any. Any other failure throws. */
async function emailEntriesOf (userId: string): Promise<EmailEntryLike[]> {
  try {
    return (await emailsContainer.getRawEvents(userId)) as EmailEntryLike[];
  } catch (err) {
    const e = err as { id?: unknown; data?: { id?: unknown } } | null;
    const id = e?.id ?? e?.data?.id;
    if (typeof id === 'string' && UNKNOWN_STREAM_IDS.has(id)) return [];
    throw err;
  }
}

/**
 * Build the deps of delegation.handleUndoCreation on THIS core: the undo of
 * an account a delegate created and could not record.
 */
export async function buildUndoCreationDeps (): Promise<{
  mall: unknown;
  now: () => number;
  accountUntouched: (userId: string, facts: { controlAccessId: string; activatedAt: number }) => Promise<boolean>;
  eraseCreatedAccount: (username: string, userId: string, opts: { invitationToken?: string; confirm: () => Promise<boolean> }) => Promise<boolean>;
  logger: typeof logger;
}> {
  const config = await ready();
  const mall = await buildMallForCmc();
  const usersRepository = await getUsersRepository();
  const platform = await getPlatform();
  const storageLayer = await getStorageLayer();
  const userAccountStorage = await getUserAccountStorage();
  type AccessRowLike = { id?: string };
  type ReadCb<T> = (err: unknown, value: T) => void;
  const accessesStorage = storageLayer.accesses as {
    find: (user: { id: string }, query: object, options: object, cb: ReadCb<AccessRowLike[]>) => void;
    findDeletionRecords: (user: { id: string }, query: object, options: object, cb: ReadCb<Array<AccessRowLike | null>>) => void;
  };
  const read = <T>(call: (cb: ReadCb<T>) => void): Promise<T> => new Promise((resolve, reject) => {
    call((err, value) => err != null ? reject(err) : resolve(value));
  });

  /**
   * Untouched: every sign-in creates a personal access, every app or delegate
   * token is an access, every data write through the API needs one, so an
   * account that never had any access but its control access (deleted ones
   * included) was used by nobody. A password reset needs no access: its
   * password must still be the creation's. An address proved by its holder
   * (the mailed link or code) is an act of the holder too: proved after the
   * entry was recorded, unlike the one a creation records already proved.
   */
  async function accountUntouched (userId: string, facts: { controlAccessId: string; activatedAt: number }): Promise<boolean> {
    const user = { id: userId };
    const live = (await read<AccessRowLike[]>((cb) => accessesStorage.find(user, {}, { projection: { calls: 0 } }, cb))) ?? [];
    if (live.length !== 1 || live[0]?.id !== facts.controlAccessId) return false;
    const deleted = (await read<Array<AccessRowLike | null>>((cb) => accessesStorage.findDeletionRecords(user, {}, { projection: { calls: 0 } }, cb))) ?? [];
    if (deleted.length > 0) return false;
    // Seconds; the anchor's time is floored, the password's is not.
    const passwordTime: unknown = await userAccountStorage.getCurrentPasswordTime(userId);
    if (typeof passwordTime !== 'number' || !(passwordTime <= facts.activatedAt + 1)) return false;
    for (const entry of await emailEntriesOf(userId)) {
      const c = entry?.content ?? {};
      if (!emailsConstants.isProvedOwnership(c)) continue;
      if (typeof c.verifiedAt !== 'number' || typeof entry.time !== 'number' || c.verifiedAt > entry.time) return false;
    }
    return true;
  }

  async function eraseCreatedAccount (username: string, userId: string, opts: { invitationToken?: string; confirm: () => Promise<boolean> }): Promise<boolean> {
    if (!(await eraseCreatedAccountOf(config, platform, username, userId, opts))) return false;
    if ((await usersRepository.getUserIdForUsername(username)) === userId) {
      throw new Error('the created account still stands after its erasure');
    }
    return true;
  }

  return { mall, now: nowSeconds, accountUntouched, eraseCreatedAccount, logger };
}

function nowSeconds (): number { return Math.floor(Date.now() / 1000); }

function selfHost (config: { get: (k: string) => unknown }): string {
  return selfIdentityHost(config);
}
