/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
import type { MethodContext } from 'business/src/MethodContext.ts';
import type { MethodNext } from './_types.ts';
import { describeVerificationMail, describeMailCapability, isMailKindLive } from 'business/src/emails/mailCapability.ts';
import { autoDeletionConfig, availableActions, availableTriggers } from './helpers/autoDeletionPolicy.ts';
import { portalServiceInfo } from 'business/src/admin/config.ts';
const require = createRequire(import.meta.url);
const { deepMerge } = require('utils');
const { ready, getLogger } = require('@pryv/boiler');
const { getAPIVersion } = require('middleware/src/project_version.ts');
const { normalizeMfaConfig } = require('business/src/mfa/index.ts');

type ServiceInfo = {
  features: { noHF?: boolean } & Record<string, unknown>;
  version?: string;
  [key: string]: unknown;
};

export default function (api: { register: (...args: unknown[]) => void }) {
  api.register('service.info', getServiceInfo);
  async function getServiceInfo (context: MethodContext, params: Record<string, unknown>, result: Record<string, unknown>, next: MethodNext) {
    // Read live from config every call so config mutations after boot
    // (e.g. the `public-url.js` plugin rewriting URLs when `dns.domain`
    // changes, or admin APIs updating `service.*`) are picked up without
    // a process restart. The earlier cache-on-first-call behaviour also
    // leaked service state across tests sharing a single api-server.
    const config = await ready();
    const serviceInfo: ServiceInfo = Object.assign({}, config.get('service') || {});
    // Auto-derive `features.noHF` from cluster.hfsWorkers. lib-js's
    // `Service.supportsHF()` (and any other SDK following the same
    // contract) reads `features.noHF: true` to short-circuit HF-series
    // calls instead of erroring opaquely against a cluster that runs
    // with `cluster.hfsWorkers: 0`. An explicit `service.features.noHF`
    // in config takes precedence: operators can hand-override either way.
    serviceInfo.features = Object.assign({}, serviceInfo.features || {});
    if (serviceInfo.features.noHF === undefined && (config.get('cluster:hfsWorkers') || 0) === 0) {
      serviceInfo.features.noHF = true;
    }
    // Content-query support flag (events.get `content` / `clientData`
    // condition parameters): lets clients pick the content-query path
    // instead of probing for a 400 on older servers.
    if (serviceInfo.features.contentQueries === undefined) {
      serviceInfo.features.contentQueries = true;
    }
    // Active MFA methods, default-method first. `{ methods: [] }` means MFA is
    // off; an older core omits `features.mfa` entirely, so clients distinguish
    // "off" from "unknown" and fall back accordingly. Lets a client (e.g. the
    // account UI) offer only the methods the operator actually enabled rather
    // than advertising SMS on a server with no SMS provider. Method NAMES only,
    // no per-user state, no endpoints/keys.
    if (serviceInfo.features.mfa === undefined) {
      // Guard the normalizer: a malformed services.mfa (e.g. an unknown `mode`)
      // must not break this UNAUTHENTICATED discovery endpoint for every client.
      // On error, OMIT the field (absence means "unknown" per the contract, so
      // clients fall back; `{methods:[]}` would falsely claim "off"). Login
      // still fails loudly on the same misconfig, so the typo is not hidden.
      try {
        const mfaCfg = normalizeMfaConfig(config.get('services:mfa'));
        let methods: string[] = [];
        if (mfaCfg.active === true) {
          const m = (mfaCfg.methods || {}) as Record<string, { active?: boolean }>;
          methods = Object.keys(m)
            .filter((name) => m[name] && m[name].active === true)
            .sort((a, b) => (a === mfaCfg.defaultMethod ? -1 : b === mfaCfg.defaultMethod ? 1 : 0));
        }
        serviceInfo.features.mfa = { methods };
      } catch (err: unknown) {
        getLogger('service-info').warn('Could not derive features.mfa (malformed services.mfa?); omitting it.', { error: (err as Error)?.message });
      }
    }
    // Email verification surface, always advertised so clients can hide what
    // this platform cannot do: `onAccount` = the verification-link flow for
    // addresses on an account is live (flag on, page URL set, mail configured),
    // `atRegistration` = a verified address is required to create an account.
    // `atRegistration` deliberately does NOT consult the mail predicate: boot
    // already refused an incapable config when the gate is on, so the advertised
    // value must equal what registration actually enforces.
    if (serviceInfo.features.emailVerification === undefined) {
      serviceInfo.features.emailVerification = {
        atRegistration: config.get('account:emailVerification:requireAtRegistration') === true,
        onAccount: describeVerificationMail(config).enabled
      };
    }
    // Consent offers that require a verified email: this core refuses to
    // accept one while the account's primary address is not proved. Absent on
    // an older core, which stores the offer's field and ignores it.
    if (serviceInfo.features.cmcRequireVerifiedEmail === undefined) {
      serviceInfo.features.cmcRequireVerifiedEmail = true;
    }
    // Password reset by mail: whether `account.requestPasswordReset` mails a link on
    // this core. The reset request answers the same either way, so this is how
    // an app tells "check your mailbox" from "ask the platform operator".
    if (serviceInfo.features.passwordResetByEmail === undefined) {
      serviceInfo.features.passwordResetByEmail = isMailKindLive(config, 'resetPassword');
    }
    // Account delegation: lets an auth page offer to grant an app access for
    // an account the user controls. Same rule as the flags above: an explicit
    // `service.features.delegation` wins.
    if (serviceInfo.features.delegation === undefined) {
      serviceInfo.features.delegation = config.get('delegation:active') !== false;
    }
    // Access-request poll proof: the challenge methods POST /reg/access takes
    // (`pollChallenge`) and whether this core requires one
    // (`access.requirePollChallenge`). The 201 echo stays the per-request
    // signal (cores of a platform may differ during an upgrade). An explicit
    // `service.features.accessRequestPollChallenge` wins.
    if (serviceInfo.features.accessRequestPollChallenge === undefined) {
      serviceInfo.features.accessRequestPollChallenge = {
        methods: ['S256'],
        required: config.get('access:requirePollChallenge') === true
      };
    }
    // Access-request decide proof: the challenge methods an auth page may
    // claim a request with (`Pryv-Decide-Challenge` on its first read) and
    // whether this core refuses a decision on an unclaimed request
    // (`access.requireDecideProof`). The echo on the claiming read stays the
    // per-request signal. An explicit
    // `service.features.accessRequestDecideProof` wins.
    if (serviceInfo.features.accessRequestDecideProof === undefined) {
      serviceInfo.features.accessRequestDecideProof = {
        methods: ['S256'],
        required: config.get('access:requireDecideProof') === true
      };
    }
    // The managed store (`:_managed:`, platform-controlled per-account streams
    // and events): advertised when this platform turned it on, so an export
    // tool knows to ask for it (it is never part of a default query). Absent
    // otherwise. An explicit `service.features.managedStorage` wins.
    if (serviceInfo.features.managedStorage === undefined && config.get('managedStorage:active') === true) {
      serviceInfo.features.managedStorage = true;
    }
    // Account auto-deletion: what a holder may set on this core. Absent when
    // the operator turned the feature off, and when a holder could set
    // nothing (no action offered, or no own date or period allowed) while no
    // preset applies: "never" alone is not worth showing. `actions` lists
    // `delete` only where self-deletion is allowed (`user-account.delete`),
    // `triggers` leaves `inactivity` out when account use is not recorded.
    if (serviceInfo.features.autoDeletion === undefined) {
      const ad = autoDeletionConfig(config);
      const actions = availableActions(config);
      const settable = actions.length > 0 && ad.userOverride;
      if (ad.enabled && (settable || ad.inactivity.defaultDays != null)) {
        const feature: Record<string, unknown> = {
          triggers: availableTriggers(config),
          actions,
          reminderLeadDays: ad.reminders.leadDays,
          bounds: { minDays: ad.inactivity.minDays, maxDays: ad.inactivity.maxDays, minLeadDays: ad.date.minLeadDays },
          userOverride: ad.userOverride,
          allowUserOptOut: ad.allowUserOptOut,
          mailAvailable: describeMailCapability(config).ok
        };
        // Accounts are suspended this many days before their erasure (absent: erased at the deadline).
        if (ad.suspension.graceDays > 0) feature.suspensionGraceDays = ad.suspension.graceDays;
        serviceInfo.features.autoDeletion = feature;
      }
    }
    // Administration portal: its address and the portal contract of this core,
    // present only when a portal is configured (`portal.site` naming a hosted
    // site with a known topology, or `portal.url`). An explicit
    // `service.portal` wins.
    if (serviceInfo.portal === undefined) {
      const portal = portalServiceInfo(config);
      if (portal != null) serviceInfo.portal = portal;
    }
    // Surface the API version so SDKs can pick the direct-core
    // registration endpoint (>=1.6.0); the legacy fallback POSTs to
    // `/reg/user` via reg.{domain} which round-robins across cores and
    // strands cross-core registrations in PlatformDB.
    try {
      serviceInfo.version = await getAPIVersion();
    } catch (err) { /* non-fatal */ }
    result = deepMerge(result, serviceInfo);
    return next();
  }
}
