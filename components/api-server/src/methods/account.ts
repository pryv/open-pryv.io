/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
import type { MethodNext as Next, ResultBag } from './_types.ts';
import type { MethodContext as BaseMethodContext } from 'business/src/MethodContext.ts';
import * as storages from 'storages';
import type { PlatformDB } from '../../../../storages/interfaces/platformStorage/PlatformDB.ts';
import { renameTesterEverywhere } from 'oauth2/src/developer/lifecycle.ts';
import { setCoreEventChangeObserver, coreEventChanged, countCoreEventWrites } from 'business/src/notifications/coreEventChanges.ts';
import { coreEventChangeNotifier } from './helpers/eventChangeNotifications.ts';
import type { NotifiedEvent } from './helpers/eventChangeNotifications.ts';

const require = createRequire(import.meta.url);
const { fromCallback } = require('utils');
const { isMailKindSwitchedOn } = require('business/src/emails/mailCapability.ts');
const { createVerificationMailer } = require('./helpers/verificationMail.ts') as typeof import('./helpers/verificationMail.ts');

/** The user business object loaded from the users repository: the slice
 *  this pipeline touches. */
type UserBusinessLike = {
  id: string;
  username: string;
  email?: string;
  language?: string;
  getLegacyAccount: () => unknown;
  [k: string]: unknown;
};

// Scratchpad fields the account middleware chain stashes on the context,
// named and typed (populated mid-chain, hence all optional).
type MethodContext = BaseMethodContext & {
  resetToken?: string;
  userBusiness?: UserBusinessLike;
  passwordResetRequest?: import('storages/interfaces/baseStorage/PasswordResetRequests.ts').PasswordResetDoc;
  // Multi-email scratchpad, populated mid-chain by account.update.
  emailsOperations?: { add?: string[]; remove?: string[]; setPrimary?: string; resend?: string[] };
  previousEmail?: string | null;
  // account.update wrote fields and leaves the coarse signal to its `emails` operations (one per call).
  eventsChangedPending?: boolean;
};

type EmailsUserContext = {
  userId: string;
  username: string;
  user: unknown;
  accessId: string;
  legacyEmail: string | null;
};

const errors = require('errors').factory;
const { isAccessAlias } = require('business/src/accesses/aliasAddressing.ts') as typeof import('business/src/accesses/aliasAddressing.ts');
const commonFns = require('./helpers/commonFunctions.ts');
const { accountQuotasView, readAccountLimits } = require('./helpers/accountQuotas.ts') as typeof import('./helpers/accountQuotas.ts');
const mailing = require('./helpers/mailing.ts');
const methodsSchema = require('../schema/accountMethods.ts');

const { ready, getLogger } = require('@pryv/boiler');
const logger = getLogger('methods:account');
const { pubsub } = require('messages');
const { getStorageLayer } = require('storage');
const { getPlatform } = require('platform');

const { setAuditAccessId, AuditAccessIds } = require('audit/src/MethodContextUtils.ts');

const { ErrorMessages } = require('errors/src/ErrorMessages.ts');
const ErrorIds = require('errors').ErrorIds;
const { getUsersRepository, UserRepositoryOptions, getPasswordRules } = require('business/src/users/index.ts');
const accountStreams = require('business/src/system-streams/index.ts');
const emailsContainer = require('business/src/emails/container.ts');
const { isStoredEmailHeldElsewhere } = require('business/src/emails/heldAddress.ts') as typeof import('business/src/emails/heldAddress.ts');
const emailsOperations = require('business/src/emails/operations.ts');
const registrationPolicy = require('business/src/emails/registrationPolicy.ts');
const { isAddressProved } = require('business/src/emails/status.ts');
const { isCodeShaped } = require('business/src/emails/verificationCode.ts');
const { reservePasswordReset } = require('business/src/auth/passwordResetThrottle.ts');
const { normalizePasswordAttempts } = require('business/src/auth/passwordAttempts.ts');
const { passwordIpRefusal, countPasswordIpFailure } = require('business/src/auth/passwordIpThrottle.ts');
const { reserveAccountEmailLookups } = require('../routes/reg/emailLookupBudget.ts') as typeof import('../routes/reg/emailLookupBudget.ts');
const { createAccountAttemptThrottle } = require('./helpers/accountAttemptThrottle.ts') as typeof import('./helpers/accountAttemptThrottle.ts');
const cache = require('cache').default;
const timestamp = require('unix-timestamp');
const { tombstoneAccessesNonFatal } = require('platform/src/accessIndex.ts');
const { storedWebhookIds, signalWebhooksRenamed } = require('business/src/webhooks/accountSignals.ts') as typeof import('../../../business/src/webhooks/accountSignals.ts');

export default async function (api: { register: (...args: unknown[]) => void }) {
  const config = await ready();
  // Lazy getters instead of slice captures. Each call reads the current
  // config singleton via `.get()`: config.set() and injectTestConfig()
  // reach this factory's request handlers without a restart, and a
  // plugin or override that adds a key after factory init becomes
  // visible at request time. The boot-time REQUIRED_WHEN check
  // guarantees the keys this factory depends on are populated and
  // validated by the time `ready()` resolves.
  const getAuth = () => config.get('auth');
  const getEmail = () => config.get('services:email');
  const storageLayer = await getStorageLayer();
  const passwordResetRequestsStorage = storageLayer.passwordResetRequests;
  const sessionsStorage = storageLayer.sessions;
  const accessesStorage = storageLayer.accesses;
  const platform = await getPlatform();
  const passwordRules = await getPasswordRules();
  const requireTrustedAppFn = commonFns.getTrustedAppCheck(getAuth);

  const usersRepository = await getUsersRepository();
  // The account fields and the emails container are events the core writes
  // from the business layer (here, at registration, through the verification
  // mails): each write sends the scoped signal an events API write sends
  // (matched against scopes bound to an access that reads the stream); the
  // methods below send the coarse one, once per call. One notifier per
  // process: the last set up wins.
  const notifyCoreEventChange = coreEventChangeNotifier((userId: string) => usersRepository.getUsernameForUserId(userId), logger);
  setCoreEventChangeObserver((userId, event, changeType) => notifyCoreEventChange(userId, event as NotifiedEvent, changeType));
  const passwordTally = createAccountAttemptThrottle({
    profileStorage: storageLayer.profile,
    field: 'passwordThrottle',
    label: 'password',
    attemptNoun: 'password',
    logger
  });
  const passwordAttemptsCfg = () => normalizePasswordAttempts(config.get('auth:passwordAttempts'));

  // RETRIEVAL

  api.register(
    'account.get',
    commonFns.basicAccessAuthorizationCheck,
    commonFns.getParamsValidation(methodsSchema.get.params),
    addUserBusinessToContext,
    async function (context: MethodContext, _params: unknown, result: ResultBag, next: Next) {
      try {
        // Invariant: addUserBusinessToContext ran earlier in this chain.
        const account = context.userBusiness!.getLegacyAccount() as Record<string, unknown>;
        // Multi-email record. Falls back to synthesizing the array from the
        // legacy field for users whose container has not been seeded yet.
        account.emails = await emailsContainer.listViews(
          context.user.id, account.email as string | null);
        try {
          const quotas = await accountQuotasView(context.user.id!, readAccountLimits((key: string) => config.get(key)));
          if (quotas != null) account.quotas = quotas;
        } catch (err) {
          // a figure that cannot be counted now: the account is answered without it
          logger.warn('account.get: the quotas could not be counted: ' + (err as Error).message);
        }
        result.account = account;
        next();
      } catch (err) {
        return next(errors.unexpectedError(err));
      }
    }
  );

  // UPDATE

  api.register(
    'account.update',
    commonFns.basicAccessAuthorizationCheck,
    commonFns.getParamsValidation(methodsSchema.update.params),
    splitEmailsOperations,
    validateThatAllFieldsAreEditable,
    countEmailLookups,
    refuseUnprovedLegacyEmail,
    writeAccountFields,
    applyEmailsOperations,
    addUserBusinessToContext,
    buildResultData
  );

  // Pull the `emails` operations object out of the legacy field update so the
  // legacy steps below only ever see real account fields (email, language).
  // The value is applied by applyEmailsOperations, after the legacy swap.
  function splitEmailsOperations (context: MethodContext, params: { update: Record<string, unknown> }, _result: ResultBag, next: Next) {
    if (Object.prototype.hasOwnProperty.call(params.update, 'emails')) {
      context.emailsOperations = params.update.emails as MethodContext['emailsOperations'];
      delete params.update.emails;
    }
    next();
  }

  function validateThatAllFieldsAreEditable (_context: MethodContext, params: { update: Record<string, unknown> }, _result: ResultBag, next: Next) {
    const accountMap = accountStreams.accountMap;
    for (const streamId of Object.keys(params.update)) {
      const streamIdWithPrefix = accountStreams.toStreamId(streamId);
      if (!accountMap[streamIdWithPrefix]?.isEditable) {
        // an unknown field, or one that is not editable
        return next(errors.invalidOperation(ErrorMessages[ErrorIds.ForbiddenToEditNoneditableAccountFields], { field: streamId }));
      }
    }
    next();
  }

  // A new address, added or set through the legacy field, is refused when
  // another account holds it: that answer is an email lookup, counted before
  // anything is checked (see emailLookupBudget.ts). The account's own current
  // address asks nothing.
  async function countEmailLookups (context: MethodContext, params: { update: Record<string, unknown> }, _result: ResultBag, next: Next) {
    try {
      let addresses = Array.isArray(context.emailsOperations?.add) ? context.emailsOperations.add.length : 0;
      if (Object.prototype.hasOwnProperty.call(params.update, 'email') &&
          params.update.email !== await usersRepository.getOnePropertyValue(context.user.id, 'email')) addresses++;
      if (addresses === 0) return next();
      next(await reserveAccountEmailLookups(context.user.id as string, addresses) ?? undefined);
    } catch (err) {
      next(err);
    }
  }

  // When registration requires a proved email, the legacy `update.email` field
  // must not install an unproved address as the primary (it would take the
  // address's uniqueness row with no proof). The address must first be proved
  // on the account: add it, verify it, then make it primary.
  async function refuseUnprovedLegacyEmail (context: MethodContext, params: { update: Record<string, unknown> }, _result: ResultBag, next: Next) {
    if (!Object.prototype.hasOwnProperty.call(params.update, 'email')) return next();
    try {
      if (!(await registrationPolicy.isRegistrationVerificationRequired())) return next();
      const value = params.update.email as string;
      const current = await usersRepository.getOnePropertyValue(context.user.id, 'email');
      if (value === current) return next();
      if (await isAddressProved(context.user.id, value)) return next();
      return next(errors.invalidOperation(
        'This platform requires a verified email address: add the address with `emails.add`, ' +
        'verify it, then make it primary with `emails.setPrimary`.', { email: value }));
    } catch (err) {
      return next(err);
    }
  }

  // CHANGE PASSWORD

  api.register(
    'account.changePassword',
    commonFns.basicAccessAuthorizationCheck,
    commonFns.getParamsValidation(methodsSchema.changePassword.params),
    verifyOldPassword,
    enforcePasswordRules,
    addUserBusinessToContext,
    setPassword,
    revokeAfterPasswordChange
  );

  // Pending reset tokens and the account's other personal sessions end with
  // the old password; the caller's own session is kept.
  async function revokeAfterPasswordChange (context: MethodContext, _params: unknown, _result: ResultBag, next: Next) {
    try {
      const keepId = context.access?.isPersonal() ? context.access.token : null;
      await destroyAllResetRequests(context.user.username);
      await removePersonalSessions(context, keepId);
    } catch (err) {
      return next(errors.unexpectedError(err));
    }
    next();
  }

  async function verifyOldPassword (context: MethodContext, params: { oldPassword: string }, _result: ResultBag, next: Next) {
    try {
      // The old password counts on the account's password tally, like a
      // sign-in (and on the caller's address budget): a stolen token must not
      // make it a password oracle.
      const attempts = passwordAttemptsCfg();
      const ip = context.source?.ip;
      const ipErr = await passwordIpRefusal(ip, attempts.perIp);
      if (ipErr) return next(ipErr);
      const user = { id: context.user.id as string, username: context.user.username };
      const outcome = await passwordTally.reserveAndCheck(user, attempts,
        () => usersRepository.checkUserPassword(context.user.id, params.oldPassword));
      if (outcome.error) return next(outcome.error);
      if (!outcome.valid) {
        await countPasswordIpFailure(ip, attempts.perIp);
        return next(errors.invalidOperation('The given password does not match.'));
      }
      await passwordTally.clearIfAny(user);
      next();
    } catch (err) {
      return next(err);
    }
  }

  async function enforcePasswordRules (context: MethodContext, params: { newPassword: string }, _result: ResultBag, next: Next) {
    try {
      await passwordRules.checkCurrentPasswordAge(context.user.id);
      await passwordRules.checkNewPassword(context.user.id, params.newPassword);
      next();
    } catch (err) {
      return next(err);
    }
  }

  // CHANGE USERNAME

  // Operator-configurable cap on how many times a user may change their
  // username (default 2). The previous username(s) stay routable as aliases.
  const getUsernameChangeLimit = () => {
    const limit = getAuth()?.usernameChangeLimit;
    return Number.isInteger(limit) ? limit : 2;
  };

  api.register(
    'account.changeUsername',
    commonFns.basicAccessAuthorizationCheck,
    commonFns.getParamsValidation(methodsSchema.changeUsername.params),
    requirePersonalAccess,
    changeUsername,
    addUserBusinessToContext,
    async function buildChangeUsernameResult (context: MethodContext, _params: unknown, result: ResultBag, next: Next) {
      // Invariant: addUserBusinessToContext ran earlier in this chain.
      result.account = context.userBusiness!.getLegacyAccount();
      next();
    }
  );
  // account.changeUsername is an authenticated personal-token action; it is
  // audited automatically under the caller's access (no setAuditAccessId,
  // which is for unauthenticated flows like password reset).

  api.register(
    'account.usernameChanges',
    commonFns.basicAccessAuthorizationCheck,
    commonFns.getParamsValidation(methodsSchema.usernameChanges.params),
    requirePersonalAccess,
    async function (context: MethodContext, _params: unknown, result: ResultBag, next: Next) {
      try {
        const limit = getUsernameChangeLimit();
        const used = await usersRepository.getUsernameChangeCount(context.user.id);
        result.usernameChangesUsed = used;
        result.usernameChangesLimit = limit;
        result.usernameChangesRemaining = Math.max(0, limit - used);
        next();
      } catch (err) {
        return next(errors.unexpectedError(err));
      }
    }
  );

  function requirePersonalAccess (context: MethodContext, _params: unknown, _result: ResultBag, next: Next) {
    if (!context.access.isPersonal()) {
      return next(errors.forbidden('Changing the username requires a personal access token.'));
    }
    next();
  }

  async function changeUsername (context: MethodContext, params: { newUsername: string }, result: ResultBag, next: Next) {
    try {
      const userId = context.user.id;
      const oldUsername = context.user.username;
      const newUsername = params.newUsername.toLowerCase();

      if (newUsername === oldUsername) {
        return next(errors.invalidOperation('The new username is identical to the current one.'));
      }
      // Enforce the operator's change limit.
      const limit = getUsernameChangeLimit();
      const used = await usersRepository.getUsernameChangeCount(userId);
      if (used >= limit) {
        return next(errors.invalidOperation(
          'Username change limit reached.',
          { usernameChangesUsed: used, usernameChangesLimit: limit }
        ));
      }
      // Reserved words and hosted-site names (mirrors registration).
      await platform.refreshPlatformNames();
      if (platform.isUsernameReserved(newUsername)) {
        return next(errors.invalidOperation('This username is reserved.', { newUsername }));
      }
      // Availability: reject if the name resolves to ANY user platform-wide:
      // primary or alias on THIS core (local index, `usernameExists` falls
      // back to the alias index) OR, on multi-core, hosted on ANOTHER core
      // (the shared `user-core/` map). Without the cross-core arm a rename to a
      // name held on a different core would slip past this gate; changeUsername
      // then atomically claims the name as the backstop, but this returns the
      // friendly error first. Single-core reduces to the local check. A
      // former username of this account is an alias of it, so renaming back
      // to it is refused as taken, on purpose: the name keeps addressing the
      // accesses issued under it.
      if (await usersRepository.usernameExistsOnPlatform(newUsername)) {
        return next(errors.itemAlreadyExists('user', { username: newUsername }));
      }

      // Steps that did not complete (the change stands): reported in the
      // result, always present, empty when every step completed.
      const warnings = await usersRepository.changeUsername(userId, oldUsername, newUsername, context.access.id);

      // Keep the context coherent for the downstream result builders.
      context.user.username = newUsername;
      // Sockets opened before the change listen under the former name, those
      // opened since under the new one.
      pubsub.notifications.emit(oldUsername, pubsub.USERNAME_BASED_ACCOUNT_CHANGED);
      pubsub.notifications.emit(newUsername, pubsub.USERNAME_BASED_ACCOUNT_CHANGED);
      // The webhooks service listens under the username: move them.
      try {
        // Invariant: the access check resolved the account, so userId is set.
        signalWebhooksRenamed(oldUsername, newUsername, await storedWebhookIds(storageLayer.webhooks, userId!));
      } catch (err) {
        // The rename stands; the service picks the new name up at its next start.
        logger.warn('Could not move the webhooks of a renamed account', err);
        warnings.push({ step: 'webhooks', message: 'The webhooks of the account could not be moved to the new username: they run again under it at the next start of the webhooks service.' });
      }
      // The tester lists of developers' OAuth applications name usernames: move it there.
      try {
        await renameTesterEverywhere(storages.platformDB as PlatformDB, oldUsername, newUsername);
      } catch (err) {
        logger.warn('Could not move a renamed account in the testers of OAuth applications', err);
        warnings.push({ step: 'oauth-testers', message: 'The account could not be moved to its new username in the tester lists of OAuth applications: their owners list it again.' });
      }
      result.usernameChangesRemaining = Math.max(0, limit - (used + 1));
      result.warnings = warnings;
      next();
    } catch (err) {
      const id = (err as { id?: string } | null)?.id;
      if (id === ErrorIds.ItemAlreadyExists || id === ErrorIds.InvalidOperation) {
        return next(err);
      }
      return next(errors.unexpectedError(err));
    }
  }

  // REQUEST PASSWORD RESET

  api.register(
    'account.requestPasswordReset',
    commonFns.refuseGenericDispatch,
    commonFns.getParamsValidation(methodsSchema.requestPasswordReset.params),
    requireTrustedAppFn,
    refuseAtAccessAlias,
    throttlePasswordResetRequest,
    generatePasswordResetRequest,
    addUserBusinessToContext,
    sendPasswordResetMail,
    setAuditAccessId(AuditAccessIds.PASSWORD_RESET_REQUEST)
  );

  // Addressed by the alias of an access (`/<alias>/account/...`): refused with
  // one fixed answer, before the throttle counts it, so the holder of an alias
  // cannot send password-reset mails to the account's owner.
  function refuseAtAccessAlias (context: MethodContext, _params: unknown, _result: ResultBag, next: Next) {
    if (context.addressedName != null && isAccessAlias(context.addressedName)) {
      return next(errors.invalidOperation('A password reset cannot be requested at the alias of an access; use the account\'s username.'));
    }
    next();
  }

  async function throttlePasswordResetRequest (context: MethodContext, _params: unknown, _result: ResultBag, next: Next) {
    let outcome;
    try {
      outcome = await reservePasswordReset(context.user.id as string, context.source?.ip);
    } catch (err) {
      return next(errors.unexpectedError(err));
    }
    if (!outcome.ok) {
      return next(errors.tooManyAttempts(outcome.retryAfterSeconds, {
        message: 'Too many password reset requests. Please try again later.'
      }));
    }
    next();
  }

  function generatePasswordResetRequest (context: MethodContext, _params: unknown, _result: ResultBag, next: Next) {
    const username = context.user.username;
    if (username == null) {
      return next(new Error('AF: username is not empty.'));
    }
    passwordResetRequestsStorage.generate(username, function (err: Error | null, token: string) {
      if (err) {
        return next(errors.unexpectedError(err));
      }
      context.resetToken = token;
      next();
    });
  }

  async function addUserBusinessToContext (context: MethodContext, _params: unknown, _result: ResultBag, next: Next) {
    try {
      const usersRepository = await getUsersRepository();
      context.userBusiness = await usersRepository.getUserByUsername(context.user.username);
      if (!context.userBusiness) { return next(errors.unknownResource('user', context.user.username)); }
    } catch (err) {
      return next(err);
    }
    next();
  }

  async function setPassword (context: MethodContext, params: { newPassword: string }, _result: ResultBag, next: Next) {
    try {
      const usersRepository = await getUsersRepository();
      // Invariant: addUserBusinessToContext ran earlier in this chain.
      await usersRepository.setUserPassword(context.userBusiness!.id, params.newPassword, 'system');
      pubsub.notifications.emit(context.user.username, pubsub.USERNAME_BASED_ACCOUNT_CHANGED);
    } catch (err) {
      return next(err);
    }
    next();
  }

  async function sendPasswordResetMail (context: MethodContext, _params: unknown, _result: ResultBag, next: Next) {
    // Skip this step if reset mail is deactivated.
    const emailSettings = getEmail();
    if (!isMailKindSwitchedOn(emailSettings, 'resetPassword')) return next();
    // Invariant: addUserBusinessToContext ran earlier in this chain.
    const account = context.userBusiness!;
    // No primary email (an account created without one, or whose only
    // address still awaits verification): there is no inbox to send the reset
    // to. Answered as a sent mail is.
    if (typeof account.email !== 'string' || account.email.trim() === '') return next();
    // An address the platform reserves for another account (it changed hands,
    // e.g. since the backup this account was restored from) is not this
    // account's inbox: the reset link would hand the account to its holder.
    // Answered with the same status and body as a sent mail; it answers
    // sooner (no delivery round trip). The row holder is trusted whether or
    // not it proved the address. A failed lookup sends nothing.
    try {
      if (await isStoredEmailHeldElsewhere(account.username, account.email, 'Password reset mail', logger)) return next();
    } catch (err) {
      return next(errors.unexpectedError(err));
    }
    // The REQUIRED_WHEN boot check guarantees `auth.passwordResetPageURL`
    // is populated when the reset-password email feature is enabled
    // (boot exits with code 1 otherwise). No request-time fallback:
    // boot is the right place to catch missing config, not the
    // per-request mail path.
    const passwordResetPageURL = getAuth().passwordResetPageURL;
    // Invariant: generatePasswordResetRequest ran earlier in this chain.
    // The page URL may already carry a query (e.g. `pryvServiceInfoUrl`): pick
    // the separator, as for the verification link. The username follows the
    // token so the page can show which account is being reset.
    const separator = passwordResetPageURL.includes('?') ? '&' : '?';
    const resetLink = passwordResetPageURL + separator + 'resetToken=' + encodeURIComponent(context.resetToken!) +
      '&username=' + encodeURIComponent(account.username);
    const recipient = {
      email: account.email,
      name: account.username,
      type: 'to'
    };
    const substitutions = {
      USERNAME: account.username,
      RESET_TOKEN: context.resetToken,
      RESET_URL: passwordResetPageURL,
      RESET_LINK: resetLink
    };
    mailing.sendmailMetered('account', emailSettings, emailSettings.resetPasswordTemplate, recipient, substitutions, account.language, next);
  }

  // EMAIL VERIFICATION

  // The verification mail (gates, budgets, delivery), shared with the
  // controlled-account creation.
  const verificationMailer = createVerificationMailer({ config, logger, usersRepository });

  api.register(
    'account.verifyEmail',
    commonFns.refuseGenericDispatch,
    commonFns.getParamsValidation(methodsSchema.verifyEmail.params),
    requireTrustedAppFn,
    addUserBusinessToContext,
    async function verifyEmailToken (context: MethodContext, params: { token?: string; code?: string; email?: string }, result: ResultBag, next: Next) {
      const hasToken = typeof params.token === 'string';
      const hasCode = typeof params.code === 'string';
      if (hasToken === hasCode) {
        return next(errors.invalidParametersFormat('Exactly one of "token" (from the link) or "code" (from the email) is expected.'));
      }
      try {
        // Invariant: addUserBusinessToContext ran earlier; userBusiness.id is
        // the path user's id. Both checks are scoped to this user's own
        // not-yet-proved entries, so a token or code minted for another
        // account cannot match here. A short value sent as `token` is the code
        // (a link token has 43 characters): a client posting what the holder
        // pasted works with either.
        const presented = hasCode ? params.code! : (isCodeShaped(params.token) ? params.token! : null);
        const value = presented != null
          ? await emailsOperations.verifyCode(context.userBusiness!.id, presented, context.userBusiness!.username, params.email)
          : await emailsOperations.verifyToken(context.userBusiness!.id, params.token!, context.userBusiness!.username);
        if (value == null) {
          // One uniform failure for unknown / expired / already-verified /
          // spent: no oracle on which case occurred.
          return next(errors.invalidAccessToken(presented != null
            ? 'The verification code is invalid or expired.'
            : 'The verification token is invalid or expired.'));
        }
        // An account with no primary email takes its first proved address as
        // primary: what lets its password reset reach the holder, with nobody
        // signed in to call emails.setPrimary.
        let promoted = false;
        try {
          promoted = await emailsOperations.promoteToPrimaryIfNone({ errors, usersRepository }, {
            userId: context.userBusiness!.id,
            username: context.userBusiness!.username,
            user: { id: context.userBusiness!.id, username: context.userBusiness!.username },
            accessId: UserRepositoryOptions.SYSTEM_USER_ACCESS_ID,
            legacyEmail: null
          }, value);
        } catch (err) {
          // The address is proved; the account can still make it primary itself.
          logger.warn('a proved email could not be made the primary one of "' + context.userBusiness!.username + '"', err);
        }
        result.email = value;
        if (promoted) {
          result.primary = true;
          pubsub.notifications.emit(context.userBusiness!.username, pubsub.USERNAME_BASED_ACCOUNT_CHANGED);
        }
        // The entry changed, and with a primary entry the account email's
        // `verification/email` event: the writes sent their scoped signals.
        pubsub.notifications.emit(context.userBusiness!.username, pubsub.USERNAME_BASED_EVENTS_CHANGED);
        next();
      } catch (err) {
        return next(errors.unexpectedError(err));
      }
    },
    setAuditAccessId(AuditAccessIds.EMAIL_VERIFICATION_TOKEN)
  );

  // RESET PASSWORD

  api.register(
    'account.resetPassword',
    commonFns.refuseGenericDispatch,
    commonFns.getParamsValidation(methodsSchema.resetPassword.params),
    consumeResetToken,
    requireTrustedAppFn,
    enforcePasswordRules,
    addUserBusinessToContext,
    setPassword,
    revokeAfterPasswordReset,
    setAuditAccessId(AuditAccessIds.PASSWORD_RESET_TOKEN)
  );

  // Single use: the token is consumed before any later check, so a refused
  // attempt (password rules) requires a new token.
  function consumeResetToken (context: MethodContext, params: { resetToken: string }, _result: ResultBag, next: Next) {
    const username = context.user.username;
    if (username == null) {
      return next(new Error('AF: username is not empty.'));
    }
    passwordResetRequestsStorage.consume(params.resetToken, username, function (err: Error | null, reqData: import('storages/interfaces/baseStorage/PasswordResetRequests.ts').PasswordResetDoc | null) {
      if (err) {
        return next(errors.unexpectedError(err));
      }
      if (!reqData) {
        return next(errors.invalidAccessToken('The reset token is invalid or expired'));
      }
      context.passwordResetRequest = reqData;
      next();
    });
  }

  // The singular fields: platform rows, account, then the emails container. A
  // change of `email` is one change of the primary: the three steps run under
  // the lock the other ones take.
  async function writeAccountFields (context: MethodContext, params: { update: Record<string, unknown> }, _result: ResultBag, next: Next) {
    if (Object.keys(params.update).length === 0) return next();
    let written = false;
    const write = async (assertHeld: () => void) => {
      const prepared = await platformOperations(context, params);
      assertHeld();
      await platform.updateUser(context.user.username, prepared);
      await updateAccount(context, params);
      written = true;
      await syncLegacyEmailToContainer(context, params);
    };
    let failure: unknown = null;
    try {
      if (Object.prototype.hasOwnProperty.call(params.update, 'email')) {
        await emailsOperations.withPrimaryLock(context.user.id as string, write);
      } else {
        await write(() => {});
      }
    } catch (err) {
      failure = err;
    }
    // The coarse signal goes once per call, after the call's last write: here,
    // unless the `emails` operations of the same call write next (they send it).
    if (written) {
      if (failure == null && context.emailsOperations != null) context.eventsChangedPending = true;
      else pubsub.notifications.emit(context.user.username, pubsub.USERNAME_BASED_EVENTS_CHANGED);
    }
    if (failure != null) return next(failure);
    next();
  }

  async function platformOperations (context: MethodContext, params: { update: Record<string, unknown> }): Promise<Array<Record<string, unknown>>> {
    const accountMap = accountStreams.accountMap;
    const operations: Array<Record<string, unknown>> = [];
    for (const [key, value] of Object.entries(params.update)) {
      const previousValue = await usersRepository.getOnePropertyValue(context.user.id, key);
      // Stash the previous email so the container sync knows the old primary.
      if (key === 'email') { context.previousEmail = (previousValue as string | null) ?? null; }
      operations.push({
        action: 'update',
        key,
        value,
        previousValue,
        isUnique: accountMap[accountStreams.toStreamId(key)].isUnique,
        isActive: true
      });
    }
    return operations;
  }

  async function updateAccount (context: MethodContext, params: { update: Record<string, unknown> }): Promise<void> {
    const accessId = context.access?.id
      ? context.access.id
      : UserRepositoryOptions.SYSTEM_USER_ACCESS_ID;
    await usersRepository.updateOne(context.user, params.update, accessId);
    pubsub.notifications.emit(context.user.username, pubsub.USERNAME_BASED_ACCOUNT_CHANGED);
    // Account fields are events too, one per field (its id is the field
    // name): the scoped signal per field here, the coarse one once per call
    // (see writeAccountFields). A new primary's `verification/email` event is
    // told by the emails container write that follows.
    for (const field of Object.keys(params.update)) coreEventChanged(context.user.id as string, { id: field });
  }

  // A completed reset leaves no previously issued personal credential valid:
  // other reset tokens, every personal session and every personal access.
  async function revokeAfterPasswordReset (context: MethodContext, _params: unknown, _result: ResultBag, next: Next) {
    try {
      await destroyAllResetRequests(context.user.username);
      await removePersonalSessions(context, null);
      await deletePersonalAccesses(context);
    } catch (err) {
      return next(errors.unexpectedError(err));
    }
    next();
  }

  async function destroyAllResetRequests (username: string): Promise<void> {
    await fromCallback((cb: (err?: unknown) => void) => passwordResetRequestsStorage.destroyAllForUser(username, cb));
  }

  // Sessions carry the user id; older ones only the username.
  async function removePersonalSessions (context: MethodContext, keepId: string | null): Promise<void> {
    for (const query of [{ userId: context.user.id }, { username: context.user.username }]) {
      await fromCallback((cb: (err?: unknown) => void) => (keepId != null
        ? sessionsStorage.removeAllExcept(query, keepId, cb)
        : sessionsStorage.remove(query, cb)));
    }
  }

  async function deletePersonalAccesses (context: MethodContext): Promise<void> {
    const rows = await fromCallback((cb: (err?: unknown, res?: unknown) => void) =>
      accessesStorage.find(context.user, { type: 'personal' }, {}, cb)) as Array<{ id: string; token: string } | null>;
    const accesses = rows.filter((a): a is { id: string; token: string } => a != null);
    if (accesses.length === 0) return;
    await fromCallback((cb: (err?: unknown) => void) =>
      accessesStorage.delete(context.user, { $or: accesses.map((a) => ({ id: a.id })) }, cb));
    for (const access of accesses) cache.unsetAccessLogic(context.user.id, access);
    await tombstoneAccessesNonFatal(context.user.username, accesses, timestamp.now());
    pubsub.notifications.emit(context.user.username, pubsub.USERNAME_BASED_ACCESSES_CHANGED);
  }

  // Build the user context the emails operations share. Reads the current
  // legacy primary from storage so seeding is reliable even for pre-seed users.
  async function emailsContext (context: MethodContext): Promise<EmailsUserContext> {
    const accessId = context.access?.id
      ? context.access.id
      : UserRepositoryOptions.SYSTEM_USER_ACCESS_ID;
    const legacyEmail = await usersRepository.getOnePropertyValue(context.user.id, 'email');
    return {
      userId: context.user.id as string,
      username: context.user.username as string,
      user: context.user,
      accessId,
      legacyEmail: (legacyEmail as string | null) ?? null
    };
  }

  // After the legacy email swap, mirror the change into the multi-email
  // container (promote/create the new primary, keep the old one as verified).
  async function syncLegacyEmailToContainer (context: MethodContext, params: { update: Record<string, unknown> }): Promise<void> {
    if (!Object.prototype.hasOwnProperty.call(params.update, 'email')) return;
    const oldValue = context.previousEmail ?? null;
    const newValue = params.update.email as string;
    const ctx = await emailsContext(context);
    ctx.legacyEmail = oldValue; // seed from the pre-change primary if needed
    await emailsOperations.reconcileLegacyPrimaryChange(
      { errors, usersRepository }, ctx, oldValue, newValue);
  }

  // Apply the `emails` operations object, in the order add, setPrimary, remove,
  // resend. add and resend each mint a token and send a verification mail; a
  // send failure on ADD is logged but not fatal (the row/event are committed;
  // resend recovers), while a resend send failure surfaces (the user asked for
  // it). The plaintext tokens never leave this method.
  async function applyEmailsOperations (context: MethodContext, _params: unknown, _result: ResultBag, next: Next) {
    const ops = context.emailsOperations;
    if (ops == null) return next();
    // Each write of the container's events sent its scoped signal; the writes
    // are counted for the coarse one.
    const tally = { writes: 0 };
    let failure: unknown = null;
    try {
      await countCoreEventWrites(tally, async () => {
        const ctx = await emailsContext(context);
        const deps = { errors, usersRepository };
        if (Array.isArray(ops.add) && ops.add.length > 0) {
          const minted = await emailsOperations.addEmails(deps, ctx, ops.add);
          await sendVerificationMails(context, minted, false);
        }
        if (ops.setPrimary != null) {
          const changed = await emailsOperations.setPrimary(deps, ctx, ops.setPrimary);
          if (changed) {
            // Keep the loaded user coherent so the result reflects the new primary.
            (context.user as Record<string, unknown>).email = ops.setPrimary;
            pubsub.notifications.emit(context.user.username, pubsub.USERNAME_BASED_ACCOUNT_CHANGED);
          }
        }
        if (Array.isArray(ops.remove) && ops.remove.length > 0) {
          await emailsOperations.removeEmails(deps, ctx, ops.remove);
        }
        if (Array.isArray(ops.resend) && ops.resend.length > 0) {
          const minted = [];
          for (const value of ops.resend) {
            minted.push(await emailsOperations.resendVerification(deps, ctx, value));
          }
          await sendVerificationMails(context, minted, true);
        }
      });
    } catch (err) {
      failure = err;
    }
    // The coarse signal, once per call and after its last write: when this
    // call wrote (an `add` refused midway wrote, then rolled back) or its
    // fields were written before; none for an operation refused before any
    // write (a resend inside the cooldown, an unknown address).
    if (tally.writes > 0 || context.eventsChangedPending === true) {
      pubsub.notifications.emit(context.user.username, pubsub.USERNAME_BASED_EVENTS_CHANGED);
    }
    if (failure != null) return next(failure);
    next();
  }

  // Send verification mails for freshly minted { value, token } pairs. On the
  // ADD path (`fatal=false`) a delivery failure is logged and swallowed; on the
  // RESEND path (`fatal=true`) it is thrown so the caller sees it.
  async function sendVerificationMails (context: MethodContext, minted: Array<{ value: string; token: string }>, fatal: boolean): Promise<void> {
    await verificationMailer.send({ id: context.user.id as string, username: context.user.username as string }, minted, fatal);
  }

  async function buildResultData (context: MethodContext, params: { update: Record<string, unknown> }, result: ResultBag, next: Next) {
    Object.keys(params.update).forEach((key: string) => {
      (context.user as Record<string, unknown>)[key] = params.update[key];
    });
    // Invariant: addUserBusinessToContext ran earlier in this chain.
    const account = context.userBusiness!.getLegacyAccount() as Record<string, unknown>;
    try {
      account.emails = await emailsContainer.listViews(context.user.id, account.email as string | null);
    } catch (err) {
      return next(errors.unexpectedError(err));
    }
    result.account = account;
    next();
  }
}
