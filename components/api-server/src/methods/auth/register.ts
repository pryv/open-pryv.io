/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
import type { MethodContext } from 'business/src/MethodContext.ts';
import type { MethodNext } from '../_types.ts';
import type { Platform } from 'platform/src/Platform.ts';
const require = createRequire(import.meta.url);
const commonFns = require('./../helpers/commonFunctions.ts');
const errors = require('errors').factory;
const methodsSchema = require('api-server/src/schema/authMethods.ts');
const Registration = require('business/src/auth/registration.ts').default;
const { getPlatform } = require('platform');
const { hostingKeyOf } = require('platform/src/Platform.ts');
const { setAuditAccessId, AuditAccessIds } = require('audit/src/MethodContextUtils.ts');
const { ready } = require('@pryv/boiler');
const { getStorageLayer } = require('storage');
const { getPasswordRules, getUsersRepository } = require('business').users;
const challenge = require('business/src/emails/challenge.ts');
const policy = require('business/src/emails/registrationPolicy.ts');
const mailing = require('./../helpers/mailing.ts');
const { reserveEmailLookup } = require('../../routes/reg/emailLookupBudget.ts');
const mailBudgets = require('../helpers/mailBudgets.ts');
const { recordAccountCreatedStep } = require('../helpers/accountCreationAudit.ts');
const { readSetupSession } = require('business/src/admin/sessions.ts');
const { coreUrls } = require('utils');
const { registrationClosedBySetup, REGISTRATION_CLOSED_BY_SETUP } = require('business/src/admin/registrationGate.ts');

type RegisterParams = { username?: string; password?: string; email?: string; [k: string]: unknown };
type EmailChallengeParams = { email: string; language?: string };
type EmailChallengeVerifyParams = { email: string; code: string };
type CheckUsernameParams = { username: string };
type CheckUniqueParams = Record<string, string>;
type CoresParams = { username?: string; email?: string };
type HostingsParams = Record<string, unknown>;
type ResultBag = Record<string, unknown> & {
  reserved?: boolean;
  core?: { url: string };
  regions?: Record<string, unknown>;
};

// Match serviceInfo.{register,api,access} convention (slash-terminated).
// Naive `host + 'users'` concatenation in clients/tests would otherwise
// produce `https://single.example.devusers`. coreIdToUrl() normalizes
// internally; this helper covers the two ApiEndpoint.build() fallback
// sites below that bypass it.
function withTrailingSlash (url: string | null | undefined): string | null | undefined {
  if (url == null || url === '') return url;
  return url.endsWith('/') ? url : url + '/';
}

export default async function (api: { register: (...args: unknown[]) => void }) {
  const config = await ready();
  const storageLayer = await getStorageLayer();
  // Pass a lazy getter to Registration instead of a captured slice so
  // the welcome-mail send path reads live `services` config per-use.
  const getServicesSettings = () => config.get('services');
  const usersRepository = await getUsersRepository();
  const passwordRules = await getPasswordRules();
  // REGISTER
  const registration = new Registration(null, storageLayer, getServicesSettings);
  await registration.init();
  const platform: Platform = await getPlatform();

  /**
   * While the platform setup is pending, registration is closed
   * (`setup.registrationWhilePending: closed`, the default) except for a
   * request carrying a setup session (`Authorization: SetupSession <token>`):
   * the setup creates the first administrator's account that way. A request
   * forwarded by another core was checked by the core it landed on.
   */
  async function refuseWhileSetupPending (context: MethodContext & { setupSessionToken?: string | null; registrationForwardedFrom?: string }, _params: RegisterParams, _result: ResultBag, next: MethodNext) {
    try {
      if (context.registrationForwardedFrom != null) return next();
      const db = require('storages').platformDB;
      if (!(await registrationClosedBySetup(config, db))) return next();
      if (context.setupSessionToken != null && (await readSetupSession(db, context.setupSessionToken)) != null) return next();
      next(errors.forbidden(REGISTRATION_CLOSED_BY_SETUP));
    } catch (err) {
      next(errors.unexpectedError(err));
    }
  }

  api.register('auth.register',
    commonFns.refuseGenericDispatch,
    setAuditAccessId(AuditAccessIds.PUBLIC),
    commonFns.getParamsValidation(methodsSchema.register.params),
    commonFns.refuseReservedAppId,
    refuseWhileSetupPending,
    stripServerOwnedFields,
    enforcePasswordRules,
    registration.prepareUserData.bind(registration),
    // Registration email gate: refuse an unproved address BEFORE any cross-core
    // forward, so the landing core never proxies a request the target would reject.
    registration.requireEmailProof.bind(registration),
    // in multi-core mode, if the selected hosting maps
    // to a different core, transparently HTTPS-proxy the POST to the
    // target core and return its response. Atomic on target; clients
    // don't need to re-POST.
    registration.forwardIfCrossCore.bind(registration),
    registration.validateOnPlatform.bind(registration),
    registration.createUser.bind(registration),
    // The first record of the new account's trail (none when another core
    // created it).
    recordAccountCreatedStep('registration'),
    registration.buildResponse.bind(registration),
    registration.sendWelcomeMail.bind(registration));

  // The registration params stay open to the platform's custom account fields,
  // but the new user's id, stored password hash and initial account events are
  // the server's: a public registration never sets them (system.createUser,
  // admin-only, still may).
  function stripServerOwnedFields (_context: MethodContext, params: RegisterParams, _result: ResultBag, next: MethodNext) {
    const p = params as unknown as Record<string, unknown>;
    for (const key of ['id', 'passwordHash', 'events']) delete p[key];
    next();
  }

  async function enforcePasswordRules (_context: MethodContext, params: RegisterParams, _result: ResultBag, next: MethodNext) {
    try {
      await passwordRules.checkNewPassword(null, params.password);
      next();
    } catch (err) {
      return next(err);
    }
  }

  // Username check. Kept without a budget and callable in a batch, unlike the
  // email check: usernames are public by design (every API endpoint holds
  // one), so telling whether one is taken discloses nothing more.
  api.register('auth.usernameCheck',
    setAuditAccessId(AuditAccessIds.PUBLIC),
    commonFns.getParamsValidation(methodsSchema.usernameCheck.params),
    checkUsername);

  // Email / unique field check. Its route counts it in the email-lookup
  // budget; a batch call or socket.io would not, so they are refused.
  api.register('auth.emailCheck',
    commonFns.refuseGenericDispatch,
    setAuditAccessId(AuditAccessIds.PUBLIC),
    commonFns.getParamsValidation(methodsSchema.emailCheck.params),
    checkUniqueField);

  /**
   * Check if username is taken, or reserved (registration would refuse it).
   */
  async function checkUsername (_context: MethodContext, params: CheckUsernameParams, result: ResultBag, next: MethodNext) {
    // the names registration re-reads, at most 10 s old: this check is
    // public and polled per keystroke, and registration re-reads anyway
    await platform.refreshPlatformNames(10_000);
    result.reserved = platform.isUsernameReserved(params.username) ||
      await usersRepository.usernameExistsOnPlatform(params.username);
    if (result.reserved == null) {
      return next(errors.unexpectedError('username reserved cannot be null'));
    }
    next();
  }

  /**
   * Answers `reserved: false` when the value of the unique field (email, ...) is
   * free; a taken value (or a username held on the platform) is refused with
   * `item-already-exists`.
   */
  async function checkUniqueField (_context: MethodContext, params: CheckUniqueParams, result: ResultBag, next: MethodNext) {
    result.reserved = false;
    const field = Object.keys(params)[0];
    if (field === 'username') {
      if (await usersRepository.usernameExistsOnPlatform(params[field])) {
        return next(errors.itemAlreadyExists('user', { username: params[field] }));
      }
    }
    if (await platform.isUniqueValueTaken(field, params[field])) {
      return next(errors.itemAlreadyExists('user', { [field]: params[field] }));
    }
    next();
  }

  // Registration email challenge: issue a one-time code to an address, then
  // exchange a correct code for a short-lived proof that `auth.register`
  // requires. Both are public and inert unless the operator turned the gate on.
  api.register('auth.emailChallenge',
    commonFns.refuseGenericDispatch,
    setAuditAccessId(AuditAccessIds.PUBLIC),
    commonFns.getParamsValidation(methodsSchema.emailChallenge.params),
    requireGateOn,
    refuseTakenAddress,
    createAndMailChallenge);

  api.register('auth.emailChallengeVerify',
    commonFns.refuseGenericDispatch,
    setAuditAccessId(AuditAccessIds.PUBLIC),
    commonFns.getParamsValidation(methodsSchema.emailChallengeVerify.params),
    requireGateOn,
    verifyChallengeCode);

  // Client-facing text for each throttle outcome. The reason is also returned
  // as data so a client can tell "wait a moment" from "come back tomorrow".
  const THROTTLE_MESSAGES: Record<string, string> = {
    cooldown: 'Please wait before requesting another verification code.',
    'daily-limit': 'Too many verification codes were requested for this address today. Please try again later.',
    'failure-budget': 'Too many failed verification attempts for this address. Please try again later.'
  };

  async function requireGateOn (_context: MethodContext, _params: unknown, _result: ResultBag, next: MethodNext) {
    try {
      if (!(await policy.isRegistrationVerificationRequired())) {
        return next(errors.forbidden('Email verification at registration is not enabled on this platform.', { emailVerificationRequired: false }));
      }
      next();
    } catch (err) {
      return next(err);
    }
  }

  // Do not mint a code for an address that already belongs to an account: the
  // challenge only exists to prove an address on the way to creating one.
  // The answer says whether an address has an account: it counts in the
  // email-lookup budget of the client address, as the public lookups do.
  async function refuseTakenAddress (context: MethodContext, params: EmailChallengeParams, _result: ResultBag, next: MethodNext) {
    try {
      const overBudget = await reserveEmailLookup((context as { source?: { ip?: string } }).source?.ip);
      if (overBudget != null) return next(overBudget);
      // In any spelling: no code goes to an address another account holds.
      if (await platform.isUniqueValueTaken('email', params.email)) {
        return next(errors.itemAlreadyExists('user', { email: params.email }));
      }
      next();
    } catch (err) {
      return next(err);
    }
  }

  async function createAndMailChallenge (context: MethodContext, params: EmailChallengeParams, result: ResultBag, next: MethodNext) {
    try {
      // Per client address too: the per-address budgets alone let one caller
      // mail a code to every address of a list.
      const ipRefusal = await mailBudgets.reserveChallengeFromIp((context as { source?: { ip?: string } }).source?.ip);
      if (ipRefusal != null) return next(ipRefusal);
      const outcome = await challenge.createChallenge(params.email);
      if (!outcome.ok) {
        return next(errors.tooManyAttempts(outcome.retryAfterSeconds, {
          message: THROTTLE_MESSAGES[outcome.reason],
          data: { reason: outcome.reason, retryAfterSeconds: outcome.retryAfterSeconds }
        }));
      }
      try {
        await deliverEmailChallenge(params.email, params.language, outcome.code, outcome.expiresAt);
      } catch (err) {
        // The code was minted but never reached the address: release the row
        // and the cooldown slot so the caller can retry immediately.
        await challenge.discardChallenge(params.email);
        if (mailing.isRecipientRejected(err)) return next(mailing.recipientRejectedError(params.email));
        return next(err);
      }
      result.sent = true;
      next();
    } catch (err) {
      return next(err);
    }
  }

  // Deliver one challenge mail. The plaintext code lives only in this call; it
  // is never logged and (unlike the link flow) never put in the subject.
  function deliverEmailChallenge (email: string, lang: string | undefined, code: string, expiresAt: number): Promise<void> {
    return new Promise((resolve, reject) => {
      const emailSettings = config.get('services:email');
      const recipient = { email, name: email, type: 'to' };
      const substitutions = {
        CODE: challenge.formatCode(code),
        EMAIL: email,
        CODE_MAX_AGE_MINUTES: String(Math.max(1, Math.round((expiresAt - Date.now()) / 60000)))
      };
      mailing.sendmailMetered('registration', emailSettings, emailSettings.emailChallengeTemplate || 'email-challenge', recipient, substitutions,
        lang || emailSettings.defaultLang || 'en',
        (err?: Error | null) => (err != null ? reject(err) : resolve()));
    });
  }

  async function verifyChallengeCode (_context: MethodContext, params: EmailChallengeVerifyParams, result: ResultBag, next: MethodNext) {
    try {
      const outcome = await challenge.verifyChallenge(params.email, params.code);
      if (outcome.ok) {
        result.emailProof = outcome.proof;
        return next();
      }
      if (outcome.reason === 'exhausted') {
        return next(errors.tooManyAttempts(undefined, {
          message: 'Too many failed attempts for this code. Request a new code.',
          data: { reason: 'exhausted' }
        }));
      }
      // Same status and message whether no challenge is pending or the code is
      // simply wrong. `attemptsRemaining` still differs (0 when nothing is
      // pending), which clients use to say "expired" rather than "wrong"; that
      // tells an attacker nothing they could not learn by minting a challenge
      // for the address themselves.
      const err = errors.invalidAccessToken('The verification code is invalid or expired.');
      err.data = { attemptsRemaining: outcome.attemptsRemaining };
      return next(err);
    } catch (err) {
      return next(err);
    }
  }

  // Core discovery: find which core hosts a given user
  const { ApiEndpoint } = require('utils');

  // Refused over batch and socket.io, as auth.emailCheck: a lookup by email
  // is counted on its route only.
  api.register('auth.cores',
    commonFns.refuseGenericDispatch,
    setAuditAccessId(AuditAccessIds.PUBLIC),
    coresLookup);

  /**
   * The URL of the core `coreId` holding an account, or null when this core
   * has no usable one for it: no URL, or this core's own URL for another core
   * (a peer this core has not read yet). Read from the platform store on a
   * cache miss.
   */
  async function homeCoreUrl (coreId: string): Promise<string | null> {
    const url = await platform.resolveCoreUrl(coreId);
    return coreId === platform.coreId ? (coreUrls.isUsableCoreUrl(url) ? url : null) : coreUrls.usableOtherCoreUrl(platform, url);
  }
  function noHomeCoreUrl () {
    return errors.apiUnavailable('The core holding this account cannot be reached from this core yet; retry shortly.');
  }

  async function coresLookup (_context: MethodContext, params: CoresParams, result: ResultBag, next: MethodNext) {
    if (params.username == null && params.email == null) {
      return next(errors.invalidParametersFormat('provide "username" or "email" as query parameter'));
    }
    if (params.username != null && params.email != null) {
      return next(errors.invalidParametersFormat('provide only "username" or "email", not both'));
    }

    // This core's own URL (the answer for an address that names no account).
    const selfUrl = () => (withTrailingSlash(platform.coreUrl || ApiEndpoint.build('', null)) || '') as string;

    // By email the answer is a core URL only, never an endpoint naming the
    // account: on a multi-core platform the core of the account holding the
    // address (found in any case, PlatformDB row value: plaintext username in
    // cleartext mode, HMAC token in hashed mode); otherwise (unknown address,
    // a single core) this core. Which account holds an address is answered by
    // the username recovery routes only.
    if (params.email != null) {
      const owner = await platform.getUniqueValueOwner('email', params.email);
      if (owner != null && !platform.isSingleCore) {
        const ownerCoreId = platform.piiModeIsHashed
          ? await platform.getUserCoreByPreHashedUsername(owner)
          : await platform.getUserCore(owner);
        if (ownerCoreId != null) {
          const url = await homeCoreUrl(ownerCoreId);
          if (url == null) return next(noHomeCoreUrl());
          result.core = { url };
          return next();
        }
      }
      result.core = { url: selfUrl() };
      return next();
    }

    // The checks above guarantee a username here.
    const username = params.username!;
    // Multi-core: look up which core hosts this user via shared PlatformDB.
    if (!platform.isSingleCore) {
      const userCoreId = await platform.getUserCore(username);
      if (userCoreId != null) {
        const url = await homeCoreUrl(userCoreId);
        if (url == null) return next(noHomeCoreUrl());
        result.core = { url };
        return next();
      }
      // User not in PlatformDB: unknown
      return next(errors.unknownResource('user', username));
    }

    // Single-core: check local users_index.
    if (!(await usersRepository.usernameExists(username))) {
      return next(errors.unknownResource('user', username));
    }
    result.core = { url: ApiEndpoint.build(username, null) };
    next();
  }

  // Hostings: available cores (regions/zones/hostings hierarchy)
  api.register('auth.hostings',
    setAuditAccessId(AuditAccessIds.PUBLIC),
    hostingsLookup);

  async function hostingsLookup (_context: MethodContext, _params: HostingsParams, result: ResultBag, next: MethodNext) {
    try {
      const configHostings = config.get('hostings') as { regions?: Record<string, unknown> } | undefined;
      const allCores = await platform.getAllCoreInfos();

      // Build hosting → available core URL map
      const hostingCores: Record<string, Array<{ id: string; [k: string]: unknown }>> = {};
      for (const core of allCores) {
        if (core.available === false) continue;
        const h = hostingKeyOf(core);
        if (!hostingCores[h]) hostingCores[h] = [];
        hostingCores[h].push(core);
      }

      if (configHostings != null && configHostings.regions != null) {
        // Use configured hierarchy, enrich with availability from PlatformDB
        type Hosting = { available?: boolean, availableCore?: string };
        type Zone = { hostings?: Record<string, Hosting> };
        type Region = { zones?: Record<string, Zone> };
        const regions: Record<string, Region> = JSON.parse(JSON.stringify(configHostings.regions));
        for (const region of Object.values(regions)) {
          for (const zone of Object.values(region.zones || {})) {
            for (const [hKey, hosting] of Object.entries(zone.hostings || {})) {
              // The first core of the hosting this core has a usable URL for
              // (never an empty URL, nor this core's own for another core);
              // none: the hosting is not available from here for now.
              let availableCore = '';
              for (const core of hostingCores[hKey] || []) {
                const url = await homeCoreUrl(core.id);
                if (url != null) { availableCore = url; break; }
              }
              hosting.available = availableCore !== '';
              hosting.availableCore = availableCore;
            }
          }
        }
        result.regions = regions;
      } else {
        // Auto-generate minimal hierarchy for single-core / unconfigured
        const selfUrl = withTrailingSlash(platform.coreUrl || ApiEndpoint.build('', null));
        result.regions = {
          default: {
            name: 'Default',
            zones: {
              default: {
                name: 'Default',
                hostings: {
                  default: {
                    name: 'Default',
                    available: true,
                    availableCore: selfUrl
                  }
                }
              }
            }
          }
        };
      }
      next();
    } catch (err) {
      return next(errors.unexpectedError(err));
    }
  }
}
