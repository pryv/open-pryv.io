/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { isDeepStrictEqual } from 'node:util';
import type { ResultBag } from './_types.ts';
import { allowedPortalOrigins } from 'middleware/src/adminAuth.ts';
import type { AdminSubject } from 'middleware/src/adminAuth.ts';
import { auditAs, wrap } from './helpers/adminAudit.ts';
import {
  schema, keyDef, configPath, isValidKeyName, valueErrors, listEntries, getEntry, setEntry, unsetEntry, currentRev, coresBehind,
  notAppliedRows, configStoreSettings, isPinnedLocal, UnknownKeyError, InvalidValueError, RevisionMovedError, SOURCE_LABEL,
  restartPending, listHistory, historyReadChange, revertProblem, crossCheckProblems, readerWith, seed, seedCandidate, LengthenOnlyError, lengthenOnlyRefusal,
  operatorLocal, rowNotApplied, listCoreEntries, notAppliedCoreRows, isValidCoreId, BOOT_REQUIRED_KEYS,
  secretOf, rowLoadable, writeSealer, SecretKeyError, secretView
} from 'business/src/platformConfig/index.ts';
import type { ScopedConfig, Entry, KeyDef, KvStore, NotApplied, UpdatedBy, WriteOptions, FloorOrder } from 'business/src/platformConfig/index.ts';
import { askMaster } from './helpers/workersRestart.ts';
import { hostingsChange, inUseData } from './helpers/hostingsChange.ts';
import { heldSiteNames, heldSiteNamesMessage } from './helpers/hostedSiteNames.ts';
import type { HostingsChange } from './helpers/hostingsChange.ts';
import { closedOf, closedInFiles, joined, availableFrom } from 'business/src/admin/coreAvailability.ts';
import type { CoreInfo } from '../../../../storages/interfaces/platformStorage/PlatformDB.ts';
import { holdsPlatformPermission, isKeyLike, STEP_UP_MESSAGE } from './helpers/ownerGate.ts';
import {
  ifRevParam, validateOnlyParam, forceParam, bootRequiredRefusal, extraParams, revMoved, writeOptionsFor, updatedByOf as sharedUpdatedByOf,
  stepUpMissing as sharedStepUpMissing, auditValue as sharedAuditValue, recordAct as sharedRecordAct, valueRefusal,
  secretWriteRefusal, secretKeyRefusal, secretEntryView, destinationGuard, clearBoundSecrets, clearedFields, guardDryRun, clearSecretsParam
} from './helpers/platformConfigShared.ts';
import type { DestinationGuard } from './helpers/platformConfigShared.ts';
import { reloadAfterWrite, coreIdOf } from 'business/src/platformConfig/boot.ts';
import { keyRootChangeDeclared, keyRootChangeWriteMessage, KEY_ROOT_CHANGE_WRITE_REFUSED_ID, KEY_ROOT_CHANGE_FORCED_WARNING } from 'business/src/keys/keyRootGuard.ts';
import type { KeyRootKv } from 'business/src/keys/keyRootGuard.ts';
import { isPermission } from 'business/src/admin/permissions.ts';
import { PORTAL_APP_ID } from 'business/src/admin/portalDefaults.ts';
import { parseTrustedApps, isTrustedApp } from 'business/src/auth/trustedApps.ts';
import { normalizeMfaConfig } from 'business/src/mfa/index.ts';
import { lockdownView, lockdownRefusal, lockdownKeyRefusal, lockdownPermissionRefusal } from 'business/src/admin/lockdown.ts';
import { factory as errors, APIError } from 'errors';
import { ready, getLogger } from '@pryv/boiler';
import * as storages from 'storages';
import { platform } from 'platform';
import { getUsersRepository } from 'business/src/users/index.ts';
import { SIGNING_KEYS_KEY, rowKeysRecord } from 'business/src/platformConfig/signingKeysRow.ts';

/**
 * Methods of the platform-wide configuration held in the platform store
 * (routes in routes/system-admin-config.ts, method ids declared in
 * audit/src/apiMethods/platformConfig.ts). The /system gate checked
 * `config:read` / `config:write`; a write of a key marked sensitive or
 * stepUp also needs a recent second factor from an administrator session,
 * and a write of a key of another capability than `config` needs
 * `<capability>:write` from a grant at scope `platform` (a key's reach is
 * the whole platform).
 *
 * This core's switch (`platform.configStore`): a key it pins to its files
 * (`localOnly`) cannot be written through it (403 `platform-config-pinned`);
 * removing the row stays possible, as it gives no added power (the same
 * holder can remove it through any other core) and the pin still protects
 * what this core reads; a core that ignores the store still writes it for
 * the others. `ifRev` (PUT body, DELETE query): the write is made only while
 * the platform revision is that one, else 409 `platform-config-rev-moved`.
 *
 * `coresBehind`: the cores whose last record is an older revision, the
 * cores to restart for a key read at boot; the record is the last any
 * process of a core wrote, not a proof that every process reloaded. A core
 * that ignores the store or pins a key records its revision too: one not
 * listed behind may still not apply a key (its own list route tells).
 *
 * A row of a key this release does not know (a stale row, or a key of a
 * newer release during an upgrade) is removed under `config:write` and
 * `config:security` (the owner) with a recent second factor: its capability
 * and whether a newer release marks it owner-only cannot be known here, and
 * refusing would leave a stale row no one can remove through this release.
 *
 * Audit: each write is recorded without a user, with the key and the values
 * before and after (fingerprints for a sensitive key). Reads are not audited.
 *
 * A key marked `ownerOnly` also needs `config:security` (owner only, from a
 * grant at scope platform). A write is refused when the key's `crossCheck`
 * (the boot checks of its area) finds a problem with the value applied that
 * it does not find without it (400 `platform-config-cross-check`).
 * `validateOnly: true` (PUT body, or query; method
 * `system.platformConfig.validate`, not recorded by the audit): every check
 * of a write, nothing written, no second factor asked (`stepUp` in the answer
 * says whether the write needs one). The body is the form clients use: a
 * core that does not know the parameter refuses it there, where it would
 * ignore it in the query and write.
 *
 * Lockout guard: a write of a key marked `portalOrigin` (`portal.site`,
 * `portal.url`, `portal.cors.allowedOrigins`), or the removal of its row, is
 * refused (409 `would-lock-out`) when this core would then no longer accept
 * the origin the request itself comes from. Not for the admin key (bound to
 * no origin) nor a page of this core's own origin (always accepted). It
 * speaks for this core: another core accepts by its own files and rows.
 * Two more cases answer `would-lock-out`: a value of `auth.trustedApps` that
 * no longer trusts the portal from the origin of the request (a session or a
 * setup session; the removal of the row: checked on this core's own files),
 * and a write of `admin.session.requireMfa` or `services.mfa.active` (whose
 * row requires a second factor of administrators wherever it applies) by an
 * administrator session whose sign-in did not pass one. These guards keep an
 * administrator from locking themselves out; they are no barrier against an
 * owner session in other hands (a request without an `Origin` header skips
 * the first): the owner permission, the second factor, the audit and the
 * history are.
 *
 * Sign-in policy keys (`floor` in the answer): a row laxer than the value
 * this core's operator set is not applied here (`notApplied`, `clampedBy:
 * { local }`); `localFloor` is that value, row or not. A write is not
 * refused for it: the row is valid for the other cores. The dry run says
 * whether this core would apply the value (`wouldApplyHere`). A write of
 * `auth.trustedApps` answers `warnings` for the sign-in pages it no longer
 * trusts.
 *
 * A key that only lengthens (`lengthenOnly`, the erasure ledger's
 * retention): a write that lowers its row in force, or the removal of the
 * row, is refused (409 `platform-config-lengthen-only`, `data.current`: the
 * row's value); the dry run answers the same. No parameter of these routes
 * lifts it: only `bin/platform-config.js --shorten-ledger-retention`, from a
 * core's shell (`WriteOptions.allowShortening`, never set here).
 *
 * A key the boot checks require (`BOOT_REQUIRED_KEYS`: the service fields,
 * the trusted applications, the reset and verification pages): the removal
 * of its row answers 409 `core-config-boot-required` (`data.key`) unless
 * `force: true` (DELETE `?force=true`): the cores whose files lack the line
 * lose the value at once. A removal asked with `force: true` (any key) has
 * `force: true` in its audit record, beside `key`, `before`, `after`.
 *
 * The hostings hierarchy (`hostings`, one row replacing the files' value
 * whole): a write, the dry run, the removal of the row or a seed after which
 * a core's hosting or an active administrator grant's scope would no longer
 * be in the hierarchy this core reads is refused (409
 * `platform-config-in-use`, `data`: the cores and grants, 20 of each at most,
 * with their totals). The first row (no row yet: a write or a seed) is
 * judged against every core, whatever this core's files say (hostingsGuard.ts
 * `firstRow`). OAuth clients and publishers restricted to a region it
 * drops are counted in `warnings`, not refused. Only `bin/platform-config.js
 * --allow-orphans` lifts the refusal.
 *
 * The hosted sites (`hostedSites`, an object row merged with each core's
 * sites by name): a write, or the dry run, naming a site whose name an
 * account, a core id, a name a core answers itself or a DNS record already
 * holds is refused (409 `hosted-site-name-in-use`, `data.names`: each
 * `{ name, heldBy }`, `heldBy` one of `account`, `core`, `dns-name`).
 *
 * Seed (`system.platformConfig.seed`, body `{ keys }`): copies this core's
 * local values of the keys into the store where no row exists, under the
 * lockdown, permission, owner and pin refusals of a write of each key and
 * always a recent second factor; nothing is written when one key is refused.
 * The cross-checks and the lockout guard of the portal's origins are not
 * run: what this core reads does not change. The two guards that speak for
 * the other cores are: the value of `auth.trustedApps` the seed would write
 * must trust the portal calling, and a session without a second factor may
 * not seed an `adminMfa` key (409 `would-lock-out`, nothing written); a
 * trusted-apps value written answers its `warnings`. A value the schema
 * refuses, or the default of the release, is skipped.
 *
 * `restartPending` / `hostRestartPending` (list): the cores to restart for a
 * change of a key read at boot, by their workers (`POST
 * /system/admin/core/restart-workers` on each) or on their host.
 *
 * History (`system.platformConfig.history`): the last changes, newest first,
 * each change with `revertible` or `notRevertible` (why); a revert is the
 * `before` value written back through PUT (or DELETE when it is null), with
 * the same checks.
 *
 * Workers restart (`system.coreWorkers.restart`, `cores:write` and a recent
 * second factor): the master of this core replaces its API and HFS workers
 * one at a time (business/src/workerRollingRestart.ts); the answer comes at
 * once, the state is read with `system.coreWorkers.get`.
 *
 * The OpenID Connect signing keys (`oauth.signingKeys`): a PUT is refused
 * (409 `oauth-signing-keys-use-acts`, after the lockdown, permission and pin
 * refusals; nothing of the value is read) since no route takes a private key:
 * the acts of methods/systemAdminOauthKeys.ts rotate them. Its dry run
 * answers (with a warning that the write is refused); the removal of the row
 * stays, its audit record carries the kids and thumbprints it held (`keys`).
 */

type Context = {
  adminSubject?: AdminSubject;
  access?: { id?: string } | null;
  auditIntegrityPayload?: unknown;
};

/**
 * How a key this release does not know is handled (step-up, audit, history):
 * as a sensitive, owner-only one of capability `config`. Owner-only: during
 * an upgrade, a later release may mark the key so; removing its row through a
 * core of this release must not need less.
 */
const UNKNOWN_KEY_DEF: KeyDef = Object.freeze({ schema: {}, appliesAt: 'restart', sensitive: true, ownerOnly: true, capability: 'config' });

/** The acts that rotate the signing keys, named by the refusal of their generic write. */
const SIGNING_KEYS_ACT_PATHS = Object.freeze(['generate', 'promote', 'retire'].map((a) => '/system/admin/oauth/signing-keys/' + a));
const SIGNING_KEYS_PUT_WARNING = `a write of "${SIGNING_KEYS_KEY}" through this route is refused (oauth-signing-keys-use-acts): ` +
  'rotate the keys with POST /system/admin/oauth/signing-keys/generate, /promote and /retire';

/** A seed always asks a recent second factor, whatever its keys. */
const SEED_DEF: KeyDef = Object.freeze({ schema: {}, appliesAt: 'live', sensitive: false, stepUp: true, capability: 'config' });

export default async function (systemAPI: { register: (...args: unknown[]) => void }): Promise<void> {
  const config: ScopedConfig = await ready();
  const logger = getLogger('system-platform-config');
  const db = (): KvStore => storages.platformDB as KvStore;

  /** The keys this core's lockdown marks read-only (directly or through their capability). */
  function lockedOf (key: string, def: KeyDef): boolean {
    const view = lockdownView(config);
    if (view == null) return false;
    return view.platformConfig.readonly.includes(key) || view.capabilities[def.capability] != null;
  }

  /**
   * One key as this core sees it. A row the schema accepts but this core
   * does not apply (ignored, pinned, or refused by the key's checks here,
   * `rowsNotApplied`) shows its `value` with `source: local` and
   * `notApplied` (why).
   */
  function entryView (key: string, def: KeyDef, entry: Entry | null, rowsNotApplied: ReadonlyMap<string, NotApplied>): Record<string, unknown> {
    const path = configPath(key);
    const loadable = entry != null && entryLoadable(key, entry);
    const settings = configStoreSettings(config);
    const notApplied = entry != null && loadable ? rowsNotApplied.get(key) ?? null : null;
    const applied = loadable && notApplied == null;
    if (secretOf(def) != null) {
      // A secret: never its value (secretEntryView), whatever this core reads.
      return secretEntryView(config, 'platform', key, def, entry, entry != null ? rowsNotApplied.get(key) ?? null : null, {
        key,
        source: applied ? SOURCE_LABEL : 'local',
        appliesAt: def.appliesAt,
        sensitive: def.sensitive,
        stepUp: true,
        capability: def.capability,
        ownerOnly: def.ownerOnly === true,
        early: def.early === true,
        locked: lockedOf(key, def),
        pinnedLocal: isPinnedLocal(settings, key)
      });
    }
    const out: Record<string, unknown> = {
      key,
      effective: config.get(path),
      source: applied ? SOURCE_LABEL : 'local',
      appliesAt: def.appliesAt,
      sensitive: def.sensitive,
      stepUp: def.sensitive || def.stepUp === true,
      capability: def.capability,
      ownerOnly: def.ownerOnly === true,
      early: def.early === true,
      locked: lockedOf(key, def),
      pinnedLocal: isPinnedLocal(settings, key)
    };
    // A sign-in policy key: which way is stricter, and this core's own minimum (its operator's value).
    if (def.floor != null) {
      out.floor = floorView(def.floor);
      const local = operatorLocal(config, path);
      if (local !== undefined) out.localFloor = { value: local };
    }
    if (entry != null && loadable) {
      out.value = entry.value;
      out.updatedAt = entry.updatedAt;
      out.updatedBy = entry.updatedBy;
      if (notApplied != null) {
        out.notApplied = notApplied.detail;
        if (notApplied.reason === 'floor') out.clampedBy = { local: notApplied.local };
      } else {
        const local = config.getLocal(path);
        if (local !== undefined && !isDeepStrictEqual(local, entry.value)) out.localOverride = { value: local };
      }
    }
    return out;
  }

  function floorView (order: FloorOrder): Record<string, unknown> {
    return order.stricter === 'lower' && order.zeroIsOff === true ? { stricter: 'lower', zeroIsOff: true } : { stricter: order.stricter };
  }

  /**
   * A key of another capability than `config` also needs `<capability>:write`,
   * from a grant at scope `platform` (the row reaches every core; a grant
   * scoped to a region gives `oauthClients:write` for that region's clients
   * only). A key marked `ownerOnly` needs `config:security` the same way. The
   * admin key and the setup session hold every permission.
   */
  function capabilityRefusal (key: string, def: KeyDef, subject: AdminSubject | undefined) {
    const owner = def.ownerOnly === true ? platformPermissionRefusal(key, 'config:security', subject) : null;
    if (owner != null || def.capability === 'config') return owner;
    return platformPermissionRefusal(key, def.capability + ':write', subject);
  }

  /** `permission` held from a grant at scope platform (the admin key and the setup session hold every one). */
  function platformPermissionRefusal (key: string, permission: string, subject: AdminSubject | undefined) {
    const message = `Writing "${key}" also needs the permission "${permission}" from a role granted at scope platform.`;
    return isPermission(permission) && holdsPlatformPermission(subject, permission) ? null : errors.forbidden(message, { permission });
  }

  /** The options of a write: `ifRev`, and the keyed fingerprint of a sensitive value for the history (as the audit shows it). */
  const writeOptions = (ifRev?: number): WriteOptions => writeOptionsFor(config, ifRev);

  function pinnedRefusal (key: string) {
    if (!isPinnedLocal(configStoreSettings(config), key)) return null;
    return new APIError('platform-config-pinned',
      `This core takes "${key}" from its own files (platform.configStore.localOnly): it is not written through this core. ` +
      'Write it through another core, or remove the row.',
      { httpStatus: 403, data: { key } });
  }

  /**
   * The lockout guard: `changes` to the rows (undefined: the row removed)
   * after which this core would refuse the origin of this very request.
   */
  async function lockoutRefusal (subject: AdminSubject | undefined, changes: ReadonlyMap<string, unknown>) {
    const origin = subject?.portalOrigin;
    const keys = [...changes.keys()].filter((key) => keyDef(key)?.portalOrigin === true);
    if (origin == null || keys.length === 0) return null;
    if (allowedPortalOrigins(await readerWith(config, db(), changes)).has(origin)) return null;
    return new APIError('would-lock-out',
      `This request comes from ${origin}, which the portal's settings would no longer accept with this change of "${keys.join('", "')}": ` +
      'first add it to portal.cors.allowedOrigins, or open the portal from an address that stays accepted, then repeat the request.',
      { httpStatus: 409, data: { key: keys[0], origin } });
  }

  /**
   * The in-use guard of the hostings hierarchy: `changes` to the `hostings`
   * row after which a core's hosting (`core.hosting`, of every core-info row)
   * or an active administrator grant's scope would no longer be in the
   * hierarchy this core reads (409 `platform-config-in-use`); see
   * business/src/platformConfig/hostingsGuard.ts. The API never lifts it
   * (`bin/platform-config.js --allow-orphans` does, from a core's shell).
   * Answers the change's report (its warnings: OAuth clients and publishers
   * restricted to a region it drops) when it is not refused.
   */
  async function hostingsInUseCheck (changes: ReadonlyMap<string, unknown>): Promise<{ refusal: APIError | null; change: HostingsChange | null }> {
    const change = await hostingsChange(config, db() as Parameters<typeof hostingsChange>[1], changes, coreIdOf(config));
    if (change == null || change.message == null) return { refusal: null, change };
    return {
      refusal: new APIError('platform-config-in-use', change.message, { httpStatus: 409, data: inUseData(change.inUse) }),
      change
    };
  }

  /**
   * A value of `hostedSites` naming a site whose name the platform already
   * uses (an account, a core id, a name a core answers itself, a DNS record):
   * 409 `hosted-site-name-in-use`, `data.names` (each `{ name, heldBy }`).
   * Checked at write and in the dry run; a core's boot leaves out a row site
   * its own checks refuse (an account created meanwhile).
   */
  async function siteNamesRefusal (key: string, value: unknown) {
    if (key !== 'hostedSites' || value == null || typeof value !== 'object' || Array.isArray(value)) return null;
    const usersRepository = await getUsersRepository();
    const held = await heldSiteNames(Object.keys(value), {
      usernameExistsOnPlatform: (name: string) => usersRepository.usernameExistsOnPlatform(name),
      getAllCoreInfos: () => platform.getAllCoreInfos(),
      getAllDnsRecords: () => platform.getAllDnsRecords()
    });
    if (held.length === 0) return null;
    return new APIError('hosted-site-name-in-use', heldSiteNamesMessage(held), { httpStatus: 409, data: { key, names: held } });
  }

  /**
   * Lockout guard of the trusted applications: a write of `auth.trustedApps`
   * by an administrator session (or a setup session) whose request carries an
   * origin is refused when the value no longer trusts the portal from that
   * origin. Checked on the value written itself, not on what this core reads
   * (the row is for every core, and the administrator's next sign-in is on
   * their home core); the removal of the row, on this core's own value (its
   * files). Not for the admin key (bound to no origin).
   */
  function trustedAppsRefusal (subject: AdminSubject | undefined, changes: ReadonlyMap<string, unknown>) {
    const key = 'auth.trustedApps';
    if (!changes.has(key)) return null;
    const origin = subject?.requestOrigin;
    // Any subject but the admin key (bound to no origin): a new kind is guarded too.
    if (origin == null || subject == null || subject.kind === 'key') return null;
    const candidate = changes.get(key);
    const value = candidate === undefined ? config.getLocal(configPath(key)) : candidate;
    if (isTrustedApp(parseTrustedApps(value).apps, PORTAL_APP_ID, origin)) return null;
    return new APIError('would-lock-out',
      `This portal (${PORTAL_APP_ID} from ${origin}) would no longer be allowed to sign in with this change of "${key}": ` +
      'keep an entry for it, then repeat the request.',
      { httpStatus: 409, data: { key, origin, appId: PORTAL_APP_ID } });
  }

  /**
   * Lockout guard of the administrators' second factor: a write of a key
   * marked `adminMfa` (a row holds its strict value only: it turns the
   * requirement on wherever it applies, the administrator's home core
   * included, whatever this core reads) by an administrator session whose
   * sign-in did not pass a second factor (`secondFactor` false, or a session
   * opened before the field was recorded) is refused. The removal of the row
   * is not (it never requires more). Not for the admin key nor a setup session.
   * One exception, `services.mfa.active` turned on through the session's home
   * core where the second factor is off (`turnsOnOwnSecondFactor`): there the
   * caller could not have passed one, and the value is what lets them enrol.
   */
  function secondFactorRefusal (subject: AdminSubject | undefined, changes: ReadonlyMap<string, unknown>) {
    const keys = [...changes].filter(([key, value]) => value !== undefined && keyDef(key)?.adminMfa === true && !turnsOnOwnSecondFactor(subject, key))
      .map(([key]) => key);
    if (keys.length === 0 || subject == null || isKeyLike(subject) || subject.kind === 'peer') return null;
    // A session whose sign-in passed a second factor; any other kind has none to show.
    if (subject.kind === 'session' && subject.session?.secondFactor === true) return null;
    return new APIError('would-lock-out',
      `With this value of "${keys.join('", "')}" administrators need a second factor on the cores that apply it, and the sign-in behind this session did not pass one: ` +
      'sign in again with your second factor (set one up in the account app first), then repeat the request.',
      { httpStatus: 409, data: { key: keys[0], secondFactor: false } });
  }

  /**
   * Whether a write of `key` by `subject` turns the second factor on through
   * the session's home core while that core reads it off: `services.mfa.active`
   * by an administrator session without a second factor, whose home core is
   * this core, where the second factor is not active (neither for the
   * second-factor methods nor for the administrators' requirement). A read
   * that fails answers false (the refusal stays).
   */
  function turnsOnOwnSecondFactor (subject: AdminSubject | undefined, key: string): boolean {
    if (key !== 'services.mfa.active' || subject?.kind !== 'session' || subject.session == null || subject.session.secondFactor === true) return false;
    try {
      if (subject.session.homeCore !== coreIdOf(config)) return false;
      const raw = config.get('services:mfa') as { active?: unknown } | null | undefined;
      return raw?.active !== true && raw?.active !== 'true' && normalizeMfaConfig(raw as Parameters<typeof normalizeMfaConfig>[0]).active !== true;
    } catch {
      return false;
    }
  }

  /** The warning of a write accepted by `turnsOnOwnSecondFactor`. */
  function secondFactorWarnings (subject: AdminSubject | undefined, changes: ReadonlyMap<string, unknown>): string[] {
    const turnsOn = [...changes].some(([key, value]) => value !== undefined && turnsOnOwnSecondFactor(subject, key));
    return turnsOn
      ? ['administrators will need a second factor where admin.session.requireMfa holds, and this session did not pass one: enrol one in the account app before your next sign-in']
      : [];
  }

  /**
   * Non-blocking warnings of a write of `auth.trustedApps`: the origins of the
   * sign-in pages this core links to (`service.account`,
   * `access.defaultAuthUrl`, `auth.passwordResetPageURL`) that no entry's
   * origin pattern matches. Not a refusal: the app id those pages use is the
   * deployment's choice, and an operator may be retiring one. Also one per
   * wildcard entry (`https://*.example.com`): the near-any check refuses the
   * obvious cases only, so the answer names every host pattern trusted.
   */
  function trustedAppsWarnings (key: string, value: unknown): string[] {
    if (key !== 'auth.trustedApps') return [];
    const { apps } = parseTrustedApps(value);
    const out: string[] = [];
    for (const app of apps) {
      if (app.origin.any || !app.origin.subdomainsOf) continue;
      out.push(`the entry of ${app.appId} trusts every host under ${app.origin.host} (${app.origin.protocol}//*.${app.origin.host}): check that each of them is yours`);
    }
    for (const path of ['service:account', 'access:defaultAuthUrl', 'auth:passwordResetPageURL']) {
      const page = config.get(path);
      if (typeof page !== 'string' || page === '') continue;
      let origin: string;
      try {
        origin = new URL(page).origin;
      } catch {
        continue;
      }
      if (origin === 'null' || apps.some((app) => isTrustedApp([app], app.appId, origin))) continue;
      out.push(`no entry trusts ${origin} (${path.split(':').join('.')} on this core): users of ${origin} could no longer sign in`);
    }
    return [...new Set(out)];
  }

  function lengthenOnly (key: string, current: unknown, reason: string) {
    return new APIError('platform-config-lengthen-only',
      `The value of "${key}" in the platform store may only be lengthened: ${reason}.`,
      { httpStatus: 409, data: { key, current } });
  }

  /** The refusal of a key that only lengthens, against its row as read now (the write checks it again on the row it replaces). */
  async function lengthenOnlyCheck (key: string, next: unknown) {
    if (keyDef(key)?.lengthenOnly == null) return null;
    const current = (await getEntry(db(), key))?.value;
    const why = lengthenOnlyRefusal(key, current, next);
    return why == null ? null : lengthenOnly(key, current, why);
  }

  /**
   * A key whose row may only keep at least as long as this core's own value
   * (`lengthenOnlyLocal`): a value its `localCheck` refuses on this core is
   * refused (409 `platform-config-lengthen-only`, `data.local`: this core's
   * value). Another core, with other files, does not load such a row.
   */
  function shortensLocal (key: string, def: KeyDef, value: unknown) {
    if (def.lengthenOnlyLocal !== true || def.localCheck == null) return null;
    const why = def.localCheck(config, value);
    if (why == null) return null;
    return new APIError('platform-config-lengthen-only',
      `The value of "${key}" in the platform store may only keep at least as long as this core's own value: ${why}. ` +
      'To keep them shorter, or to start removing them, change the line in the cores\' files.',
      { httpStatus: 409, data: { key, local: config.getLocal(configPath(key)) ?? null } });
  }

  /** Whether the scope load takes the row (same check as business/src/platformConfig). */
  function entryLoadable (key: string, entry: Entry): boolean {
    return keyDef(key) != null && rowLoadable(key, entry.value);
  }

  const updatedByOf = (subject: AdminSubject | undefined): UpdatedBy => sharedUpdatedByOf(config, subject);
  const stepUpMissing = (def: KeyDef, subject: AdminSubject | undefined): boolean => sharedStepUpMissing(config, def, subject);
  const auditValue = (key: string, def: KeyDef, entry: Entry | null): unknown => sharedAuditValue(config, key, def, entry);
  const recordAct = (context: Context, key: string, def: KeyDef, before: Entry | null, after: Entry | null, extra?: Record<string, unknown>): void =>
    sharedRecordAct(config, context, key, def, before, after, extra);

  /** After a write: reload this process; a failure is logged, never answered (the periodic check retries). */
  async function reloadQuietly (): Promise<void> {
    try {
      await reloadAfterWrite(config, db());
    } catch (err) {
      logger.error('[platform-config] reload after a write failed (the periodic check retries): ' + (err as Error).message);
    }
  }

  /** The rows this core does not apply, for the answer of a write: once the row landed, a store that fails is logged, never answered. */
  async function notAppliedQuietly (): Promise<ReadonlyMap<string, NotApplied>> {
    try {
      return await notAppliedRows(config, db());
    } catch (err) {
      logger.error('[platform-config] rows not read back after a write: ' + (err as Error).message);
      return new Map();
    }
  }

  async function coreIds (): Promise<string[]> {
    const infos = await platform.getAllCoreInfos() as Array<{ id?: string } | null>;
    const ids = new Set<string>([coreIdOf(config)]);
    for (const info of infos) if (typeof info?.id === 'string') ids.add(info.id);
    return [...ids].sort();
  }

  function keyParam (params: Record<string, unknown>): string | null {
    return isValidKeyName(params.key) ? params.key : null;
  }

  function unknownKey (key: unknown) {
    return errors.unknownResource('platform configuration key', typeof key === 'string' ? key : undefined);
  }

  systemAPI.register('system.platformConfig.list',
    auditAs('subject'),
    wrap(async (_context: Context, params, result: ResultBag) => {
      const extra = extraParams(params, []);
      if (extra != null) return extra;
      const rows = new Map((await listEntries(db())).map((e) => [e.key, e]));
      const notApplied = await notAppliedRows(config, db());
      // This core's own rows of the keys marked `perCore` (`coreOverride`: the row of this core that hides the platform row).
      const coreId = coreIdOf(config);
      // A core whose id cannot name rows in the store has none (its boot warned of it).
      const ownRows = new Map(isValidCoreId(coreId) ? (await listCoreEntries(db(), coreId)).map((e) => [e.key, e]) : []);
      const ownNotApplied = ownRows.size > 0 ? await notAppliedCoreRows(config, db(), coreId) : new Map<string, NotApplied>();
      const entries = [];
      for (const key of Object.keys(schema()).sort()) {
        const def = schema()[key];
        const view = entryView(key, def, rows.get(key) ?? null, notApplied);
        if (def.perCore === true) {
          view.perCore = true;
          const own = ownRows.get(key);
          if (own != null && rowLoadable(key, own.value, 'core') && !ownNotApplied.has(key)) {
            view.coreOverride = secretOf(def) != null ? secretView(own.value) : { value: own.value };
          }
        }
        entries.push(view);
      }
      result.rev = await currentRev(db());
      result.entries = entries;
      const ids = await coreIds();
      result.coresBehind = await coresBehind(db(), ids);
      const pending = await restartPending(db(), ids);
      result.restartPending = pending.workers;
      result.hostRestartPending = pending.host;
      // This core's own switch (its files): what it takes from the store.
      const { ignore, localOnly, secrets } = configStoreSettings(config);
      result.configStore = { ignore, localOnly: [...localOnly], secrets };
    }));

  systemAPI.register('system.platformConfig.get',
    auditAs('subject'),
    wrap(async (_context: Context, params, result: ResultBag) => {
      const key = keyParam(params);
      const def = key == null ? null : keyDef(key);
      if (key == null || def == null) return unknownKey(params.key);
      result.entry = entryView(key, def, await getEntry(db(), key), await notAppliedRows(config, db()));
    }));

  /**
   * PUT of a key: `system.platformConfig.set`, or with `validateOnly: true`
   * `system.platformConfig.validate` (the route picks the id from the same
   * parameter, body or query):
   * a dry run has a method id of its own, which the audit does not record (a
   * live form check would fill the trail with records named like writes).
   */
  const putKey = (dryRun: boolean) => wrap(async (context: Context, params, result: ResultBag) => {
    const extra = extraParams(params, ['key', 'value', 'ifRev', 'validateOnly', 'clearSecrets', 'force']);
    if (extra != null) return extra;
    const key = keyParam(params);
    const def = key == null ? null : keyDef(key);
    if (key == null || def == null) return unknownKey(params.key);
    if (!Object.prototype.hasOwnProperty.call(params, 'value')) {
      return errors.invalidParametersFormat('The body must be `{ "value": ... }`.', { key });
    }
    const clearSecrets = clearSecretsParam(params);
    if (clearSecrets == null) return errors.invalidParametersFormat('`clearSecrets` must be `true` or `false`.', { key });
    const rev = ifRevParam(params);
    if (!rev.ok) return errors.invalidParametersFormat('`ifRev` must be a revision (a non-negative integer).', { key });
    const validateOnly = validateOnlyParam(params);
    if (validateOnly == null) return errors.invalidParametersFormat('`validateOnly` must be `true` or `false`.', { key });
    // The route picks the method from the same parameter: a mismatch is a wiring fault, never a write.
    if (validateOnly !== dryRun) return errors.invalidParametersFormat('`validateOnly` must be `true` or `false`.', { key });
    // The key's own capability (the lockdown step checked `config` and the read-only keys).
    const locked = lockdownRefusal(config, def.capability);
    if (locked != null) return locked;
    const notHeld = capabilityRefusal(key, def, context.adminSubject);
    if (notHeld != null) return notHeld;
    const pinned = pinnedRefusal(key);
    if (pinned != null) return pinned;
    // The signing keys are never written whole through the API (no route takes a private key): the acts are the way.
    if (key === SIGNING_KEYS_KEY && !dryRun) return signingKeysPutRefusal();
    const secret = secretOf(def) != null;
    const noSecret = secretWriteRefusal(config, 'platform', key, def);
    if (noSecret != null) return noSecret;
    const force = forceParam(params);
    if (force == null) return errors.invalidParametersFormat('`force` must be `true` or `false`.', { key });
    // A platform secret row is sealed under the key root: during a change, the cores still under the other root cannot open it.
    const duringChange = secret && await keyRootChangeDeclared(storages.platformDB as unknown as KeyRootKv);
    if (duringChange && !force) {
      return new APIError(KEY_ROOT_CHANGE_WRITE_REFUSED_ID, keyRootChangeWriteMessage(`the secret "${key}"`, 'repeat with `force: true`'),
        { httpStatus: 409, data: { key } });
    }
    const schemaErrors = valueErrors(key, params.value);
    if (schemaErrors != null) return valueRefusal(key, schemaErrors, def);
    const problems = await crossCheckProblems(config, key, params.value);
    if (problems.length > 0) {
      return new APIError('platform-config-cross-check',
        `The value of "${key}" would make this core's configuration invalid: ${problems.join('; ')}`,
        { httpStatus: 400, data: { key, problems } });
    }
    const changes = new Map([[key, params.value]]);
    const lockedOut = await lockoutRefusal(context.adminSubject, changes) ?? trustedAppsRefusal(context.adminSubject, changes) ??
      secondFactorRefusal(context.adminSubject, changes);
    if (lockedOut != null) return lockedOut;
    const shortens = await lengthenOnlyCheck(key, params.value) ?? shortensLocal(key, def, params.value);
    if (shortens != null) return shortens;
    const inUse = await hostingsInUseCheck(changes);
    if (inUse.refusal != null) return inUse.refusal;
    const siteNamesHeld = await siteNamesRefusal(key, params.value);
    if (siteNamesHeld != null) return siteNamesHeld;
    // A destination of a stored credential (`KeyDef.secret.boundTo`): refused unless the credential goes with it.
    const bound = await destinationGuard(config, db(), 'platform', key, params.value, clearSecrets);
    if (bound.refusal != null) return bound.refusal;
    const warnings = [...trustedAppsWarnings(key, params.value), ...secondFactorWarnings(context.adminSubject, changes), ...(inUse.change?.warnings ?? [])];
    if (duringChange) warnings.push(KEY_ROOT_CHANGE_FORCED_WARNING);
    if (key === SIGNING_KEYS_KEY) warnings.push(SIGNING_KEYS_PUT_WARNING);
    if (dryRun) {
      if (rev.ifRev != null) {
        const now = await currentRev(db());
        if (now !== rev.ifRev) return revMoved(new RevisionMovedError(now));
      }
      result.valid = true;
      result.key = key;
      result.appliesAt = def.appliesAt;
      result.stepUp = def.sensitive || def.stepUp === true;
      if (secret) result.secret = true;
      Object.assign(result, guardDryRun(bound));
      // Whether this core would apply the value (a core's own minimum, its switch, the key's local check).
      const notHere = rowNotApplied(config, { key, value: params.value });
      result.wouldApplyHere = notHere == null;
      if (notHere != null) {
        result.notApplied = notHere.detail;
        if (notHere.reason === 'floor') result.clampedBy = { local: notHere.local };
      }
      if (warnings.length > 0) result.warnings = warnings;
      return;
    }
    if (stepUpMissing(def, context.adminSubject)) return errors.forbidden(STEP_UP_MESSAGE, { stepUp: true });
    let written;
    try {
      // A destination (`boundTo`) is read as the store gives it now, as for the rows of a core.
      const reader = secret ? await readerWith(config, db()) : null;
      const options = reader != null
        ? { ...writeOptions(rev.ifRev), seal: writeSealer('platform', coreIdOf(config), config, (p) => reader.get(p)) }
        : writeOptions(rev.ifRev);
      written = await setEntry(db(), key, params.value, updatedByOf(context.adminSubject), options);
    } catch (err) {
      if (err instanceof InvalidValueError) return valueRefusal(key, err.errors, def);
      if (err instanceof UnknownKeyError) return unknownKey(key);
      if (err instanceof RevisionMovedError) return revMoved(err);
      if (err instanceof SecretKeyError) return secretKeyRefusal(err, key);
      if (err instanceof LengthenOnlyError) return lengthenOnly(key, err.current, lengthenOnlyRefusal(key, err.current, params.value) ?? err.message);
      throw err;
    }
    // The row landed: record it first, nothing after this fails the call.
    const cleared = clearedFields(await clearBound(bound, context), bound);
    // Forced during a declared change of the key root: said in the record (only then).
    recordAct(context, key, def, written.before, written.after, { ...(duringChange ? { force: true, keyRootChangeDeclared: true } : {}), ...cleared.record });
    await reloadQuietly();
    result.entry = entryView(key, def, written.after, await notAppliedQuietly());
    result.appliesAt = def.appliesAt;
    // The revision after the whole operation (the cleared secrets bump it again).
    result.rev = Math.max(written.rev, cleared.rev);
    Object.assign(result, cleared.answer);
    if (secret) Object.assign(result, secretWriteAnswer(key, written.after));
    if (warnings.length > 0) result.warnings = warnings;
  });

  /** Removes the secret rows a change of their destination cleared (`clearSecrets`): the platform row and this core's override row. */
  async function clearBound (guard: DestinationGuard, context: Context): Promise<{ cleared: string[]; notCleared: string[]; rev: number }> {
    return await clearBoundSecrets(config, db(), guard.clear, updatedByOf(context.adminSubject), (k, err) =>
      logger.error(`[platform-config] the bound secret "${k}" was not removed after a change of its destination: ${err.message}`));
  }

  /**
   * The generic write of `oauth.signingKeys` (not a dry run): refused, nothing
   * read of the value. The acts generate a key on a core; a key that exists
   * already reaches the row from a core's shell only.
   */
  function signingKeysPutRefusal (): APIError {
    return new APIError('oauth-signing-keys-use-acts',
      `"${SIGNING_KEYS_KEY}" is not written whole through the API (no route takes a private key): rotate the keys with ` +
      'POST /system/admin/oauth/signing-keys/generate, /promote and /retire. A key that exists already is stored from a core\'s shell: ' +
      '`node bin/platform-config.js signing-keys adopt` (that core\'s file keys) or `set --secret oauth.signingKeys`. The removal of the row stays.',
      { httpStatus: 409, data: { key: SIGNING_KEYS_KEY, acts: SIGNING_KEYS_ACT_PATHS } });
  }

  /** What the answer of a secret write adds: never the value. */
  function secretWriteAnswer (key: string, after: Entry): Record<string, unknown> {
    return { key, secret: true, set: true, fingerprint: secretView(after.value).fingerprint ?? null, updatedAt: after.updatedAt, updatedBy: after.updatedBy };
  }

  systemAPI.register('system.platformConfig.set', auditAs('subject'), putKey(false));
  systemAPI.register('system.platformConfig.validate', auditAs('subject'), putKey(true));

  systemAPI.register('system.platformConfig.delete',
    auditAs('subject'),
    wrap(async (context: Context, params, result: ResultBag) => {
      const extra = extraParams(params, ['key', 'ifRev', 'force', 'clearSecrets']);
      if (extra != null) return extra;
      const key = keyParam(params);
      if (key == null) return unknownKey(params.key);
      const def = keyDef(key);
      const rev = ifRevParam(params);
      if (!rev.ok) return errors.invalidParametersFormat('`ifRev` must be a revision (a non-negative integer).', { key });
      const force = forceParam(params);
      if (force == null) return errors.invalidParametersFormat('`force` must be `true` or `false`.', { key });
      const clearSecrets = clearSecretsParam(params);
      if (clearSecrets == null) return errors.invalidParametersFormat('`clearSecrets` must be `true` or `false`.', { key });
      // A key this release does not know (a stale row, or a key of a newer
      // release during an upgrade) is treated as sensitive, under `config`
      // (its capability is unknown here, see the header). A key this core
      // pins to its files can still be removed: no added power, see the header.
      const locked = lockdownRefusal(config, (def ?? UNKNOWN_KEY_DEF).capability);
      if (locked != null) return locked;
      const notHeld = capabilityRefusal(key, def ?? UNKNOWN_KEY_DEF, context.adminSubject);
      if (notHeld != null) return notHeld;
      const changes = new Map([[key, undefined]]);
      const lockedOut = await lockoutRefusal(context.adminSubject, changes) ?? trustedAppsRefusal(context.adminSubject, changes) ??
        secondFactorRefusal(context.adminSubject, changes);
      if (lockedOut != null) return lockedOut;
      const shortens = await lengthenOnlyCheck(key, undefined);
      if (shortens != null) return shortens;
      const bootRequired = bootRequiredRefusal(key, BOOT_REQUIRED_KEYS, force, await getEntry(db(), key) != null);
      if (bootRequired != null) return bootRequired;
      const inUse = await hostingsInUseCheck(changes);
      if (inUse.refusal != null) return inUse.refusal;
      // The removal of a destination's row moves the destination to each core's files.
      const bound = def != null && await getEntry(db(), key) != null
        ? await destinationGuard(config, db(), 'platform', key, undefined, clearSecrets)
        : null;
      if (bound?.refusal != null) return bound.refusal;
      if (stepUpMissing(def ?? UNKNOWN_KEY_DEF, context.adminSubject)) return errors.forbidden(STEP_UP_MESSAGE, { stepUp: true });
      let removed;
      try {
        removed = await unsetEntry(db(), key, updatedByOf(context.adminSubject), writeOptions(rev.ifRev));
      } catch (err) {
        if (err instanceof UnknownKeyError) return unknownKey(key);
        if (err instanceof RevisionMovedError) return revMoved(err);
        if (err instanceof LengthenOnlyError) return lengthenOnly(key, err.current, lengthenOnlyRefusal(key, err.current, undefined) ?? err.message);
        throw err;
      }
      let answeredRev = removed.rev;
      if (removed.before != null) {
        const cleared = bound != null ? clearedFields(await clearBound(bound, context), bound) : null;
        // A removal asked with `force=true` says so in its record (only then).
        const extraRecord: Record<string, unknown> = { ...(force ? { force: true } : {}), ...(cleared?.record ?? {}) };
        // The signing keys: which keys the removal took away (kids and thumbprints, as this core opens the row).
        if (key === SIGNING_KEYS_KEY) extraRecord.keys = { before: rowKeysRecord(config, coreIdOf(config), removed.before), after: null };
        recordAct(context, key, def ?? UNKNOWN_KEY_DEF, removed.before, null, extraRecord);
        if (cleared != null) {
          answeredRev = Math.max(answeredRev, cleared.rev);
          Object.assign(result, cleared.answer);
        }
        await reloadQuietly();
      }
      result.key = key;
      result.deleted = removed.before != null;
      if (def != null) result.entry = entryView(key, def, null, new Map());
      // The revision after the whole operation (the cleared secrets included).
      result.rev = answeredRev;
      // A list that replaced every core's own: each one goes back to its files.
      if (key === 'auth.trustedApps' && removed.before != null) {
        result.warnings = ['each core goes back to the trusted applications of its own files (auth.trustedApps): check the portal and the sign-in pages are listed there'];
      }
      if (removed.before != null && (inUse.change?.warnings.length ?? 0) > 0) result.warnings = inUse.change?.warnings;
    }));

  systemAPI.register('system.platformConfig.seed',
    auditAs('subject'),
    wrap(async (context: Context, params, result: ResultBag) => {
      const extra = extraParams(params, ['keys']);
      if (extra != null) return extra;
      const keys = params.keys;
      if (!Array.isArray(keys) || keys.length === 0 || keys.length > Object.keys(schema()).length || new Set(keys).size !== keys.length) {
        return errors.invalidParametersFormat('The body must be `{ "keys": [...] }`: a list of distinct platform configuration keys.');
      }
      for (const key of keys) {
        const def = isValidKeyName(key) ? keyDef(key) : null;
        if (def == null) return unknownKey(key);
        // The lockdown step reads the key of a path: here the keys are in the body.
        const refusal = lockdownKeyRefusal(config, key) ?? lockdownRefusal(config, def.capability) ??
          capabilityRefusal(key, def, context.adminSubject) ?? pinnedRefusal(key);
        if (refusal != null) return refusal;
      }
      // What the seed would write (where no row is): the row becomes every core's value, so the
      // guards that speak for the other cores run on it (trusted apps, the administrators' second factor).
      const seeded = new Map<string, unknown>();
      for (const key of keys as string[]) {
        if (key !== 'auth.trustedApps' && key !== 'hostings' && keyDef(key)?.adminMfa !== true) continue;
        const candidate = seedCandidate(config, key);
        if ('value' in candidate && await getEntry(db(), key) == null) seeded.set(key, candidate.value);
      }
      const lockedOut = trustedAppsRefusal(context.adminSubject, seeded) ?? secondFactorRefusal(context.adminSubject, seeded);
      if (lockedOut != null) return lockedOut;
      const inUse = await hostingsInUseCheck(seeded);
      if (inUse.refusal != null) return inUse.refusal;
      if (stepUpMissing(SEED_DEF, context.adminSubject)) return errors.forbidden(STEP_UP_MESSAGE, { stepUp: true });
      const done = await seed(config, db(), updatedByOf(context.adminSubject), keys, writeOptions());
      // The rows landed: record them first, nothing after this fails the call.
      if (done.entries.length > 0) {
        const base = (context.auditIntegrityPayload ?? {}) as Record<string, unknown>;
        context.auditIntegrityPayload = {
          ...base,
          changes: done.entries.map((e) => ({ key: e.key, before: null, after: auditValue(e.key, schema()[e.key], e) }))
        };
        await reloadQuietly();
      }
      const notApplied = await notAppliedQuietly();
      const rows = new Map(done.entries.map((e) => [e.key, e]));
      for (const { key } of done.skipped) {
        const entry = await getEntry(db(), key).catch(() => null);
        if (entry != null) rows.set(key, entry);
      }
      result.written = done.written;
      result.skipped = done.skipped;
      result.entries = [...keys].sort().map((key) => entryView(key, schema()[key], rows.get(key) ?? null, notApplied));
      result.rev = done.rev;
      const apps = done.entries.find((e) => e.key === 'auth.trustedApps');
      const warnings = apps != null ? trustedAppsWarnings(apps.key, apps.value) : [];
      if (done.written.includes('hostings')) warnings.push(...(inUse.change?.warnings ?? []));
      if (warnings.length > 0) result.warnings = warnings;
    }));

  systemAPI.register('system.platformConfig.history',
    auditAs('subject'),
    wrap(async (_context: Context, params, result: ResultBag) => {
      const extra = extraParams(params, []);
      if (extra != null) return extra;
      const rows = new Map((await listEntries(db())).map((e) => [e.key, e]));
      const { fingerprint } = writeOptions();
      result.entries = (await listHistory(db())).map((h) => ({
        ...h,
        // Masked by the key's definition now: an entry kept in clear for a key since marked sensitive or secret, or unknown.
        changes: h.changes.map((recorded) => {
          const c = historyReadChange(recorded, keyDef(recorded.key), fingerprint);
          const why = revertProblem(c, rows.get(c.key) ?? null);
          return why == null ? { ...c, revertible: true } : { ...c, revertible: false, notRevertible: why };
        })
      }));
    }));

  systemAPI.register('system.coreWorkers.get',
    auditAs('subject'),
    wrap(async (_context: Context, params, result: ResultBag) => {
      const extra = extraParams(params, []);
      if (extra != null) return extra;
      const answer = await askMaster({ op: 'status' });
      result.coreId = coreIdOf(config);
      result.restart = typeof answer === 'string' ? { state: 'unavailable' } : answer.state;
    }));

  systemAPI.register('system.coreWorkers.restart',
    auditAs('subject'),
    wrap(async (context: Context, params, result: ResultBag) => {
      const extra = extraParams(params, []);
      if (extra != null) return extra;
      // Every worker of the core is replaced: a recent second factor (the gate checked `cores:write` and the lockdown of `cores`).
      if (stepUpMissing({ schema: {}, appliesAt: 'restart', sensitive: true, capability: 'cores' }, context.adminSubject)) {
        return errors.forbidden(STEP_UP_MESSAGE, { stepUp: true });
      }
      const coreId = coreIdOf(config);
      const answer = await askMaster({ op: 'start' });
      if (answer === 'no-master') {
        return new APIError('core-restart-unavailable',
          'This core\'s process cannot restart its workers (it runs without a master): restart the service on its host.',
          { httpStatus: 503, data: { coreId } });
      }
      if (answer === 'no-answer') {
        // The master may still start the run when it reads the message.
        return new APIError('core-restart-unavailable',
          'This core\'s master did not answer in time: read the state (GET /system/admin/core/restart-workers) before asking again.',
          { httpStatus: 503, data: { coreId, noAnswer: true } });
      }
      if (!answer.started) {
        return new APIError('core-restart-running', 'A restart of this core\'s workers is already running: wait for it to end.',
          { httpStatus: 409, data: { coreId, restart: answer.state } });
      }
      context.auditIntegrityPayload = { ...(context.auditIntegrityPayload as Record<string, unknown> ?? {}), target: { coreId } };
      result.coreId = coreId;
      result.restart = answer.state;
    }));

  /** What the answer of `system.cores.setAvailability` shows of a core-info row. */
  function availabilityView (row: CoreInfo): Record<string, unknown> {
    const closure = closedOf(row);
    return {
      id: row.id,
      available: row.available !== false,
      closed: closure != null,
      ...(closure != null ? { closedAt: closure.at, closedBy: closure.by } : {}),
      closedInFiles: closedInFiles(row),
      joined: joined(row)
    };
  }

  /**
   * Opens or closes a core to new accounts (`PUT /system/admin/cores/:coreId/availability`,
   * body `{ available }`), from any core (a core that is down can be closed
   * from another one). The gate checked `cores:write` (platform scope) and the
   * lockdown of `cores`; the method asks `cores:availability` from a grant at
   * scope platform (a lockdown may refuse it alone, 403
   * `admin-lockdown-permission`) and a recent second factor. The closure is
   * recorded in the core's core-info row (`closed`) and kept over the restarts
   * of a core of this release or later (`Platform.registerSelf`; a core of an
   * earlier release rewrites its row without it, and `bootstrap.js new-core
   * --replace` writes a fresh row); `core.available: false` in the core's
   * files is the floor: such a core is not opened (409 `core-closed-in-files`),
   * nor a core that did not join yet (409 `core-not-joined`: it becomes
   * available when it starts and has joined the cluster, not at its join
   * acknowledgement). The row is written whole (no compare-and-set
   * on core-info rows): the answer is the row read back. `warnings` says when
   * the closure does not keep new accounts out (`closureWarnings`).
   */
  systemAPI.register('system.cores.setAvailability',
    auditAs('subject'),
    wrap(async (context: Context, params, result: ResultBag) => {
      const extra = extraParams(params, ['coreId', 'available']);
      if (extra != null) return extra;
      const coreId = params.coreId;
      if (typeof coreId !== 'string' || !/^[A-Za-z0-9._-]{1,128}$/.test(coreId)) return errors.unknownResource('core', typeof coreId === 'string' ? coreId : undefined);
      if (typeof params.available !== 'boolean') return errors.invalidParametersFormat('The body must be `{ "available": true | false }`.', { coreId });
      const available = params.available;
      // Besides `cores:write` (the gate): `cores:availability` from a grant at scope platform, unless this core's lockdown refuses it.
      const lockedAct = lockdownPermissionRefusal(config, 'cores:availability');
      if (lockedAct != null) return lockedAct;
      if (!holdsPlatformPermission(context.adminSubject, 'cores:availability')) {
        return errors.forbidden('Opening or closing a core to new accounts also needs the permission "cores:availability" from a role granted at scope platform.',
          { permission: 'cores:availability' });
      }
      const row = await platform.getCoreInfo(coreId) as CoreInfo | null;
      if (row == null) return errors.unknownResource('core', coreId);
      if (available) {
        if (!joined(row)) {
          return new APIError('core-not-joined',
            `Core "${coreId}" did not join yet: it becomes available when it starts and has joined the platform's cluster, not at its join acknowledgement.`,
            { httpStatus: 409, data: { coreId } });
        }
        // The files' floor; a row of an earlier release (no `availableFile`) closed without `closed` is closed by its files too.
        if (closedInFiles(row) || (row.available === false && closedOf(row) == null)) {
          return new APIError('core-closed-in-files',
            `Core "${coreId}" is closed to new accounts in its own configuration files (core.available: false): change them on that core and restart it to open it.`,
            { httpStatus: 409, data: { coreId } });
        }
      }
      if (stepUpMissing({ schema: {}, appliesAt: 'live', sensitive: true, capability: 'cores' }, context.adminSubject)) {
        return errors.forbidden(STEP_UP_MESSAGE, { stepUp: true });
      }
      const before = availabilityView(row);
      const next: CoreInfo = { ...row };
      if (available) {
        delete next.closed;
      } else if (closedOf(row) == null) {
        const by = updatedByOf(context.adminSubject);
        next.closed = { at: Date.now(), by: by.userId ?? by.kind };
      }
      next.available = joined(next) ? availableFrom(next) : false;
      const changed = next.available !== row.available || (closedOf(next) == null) !== (closedOf(row) == null);
      if (changed) await (storages.platformDB as { setCoreInfo: (id: string, info: CoreInfo) => Promise<void> }).setCoreInfo(coreId, next);
      const after = await platform.getCoreInfo(coreId) as CoreInfo | null;
      const view = availabilityView(after ?? next);
      context.auditIntegrityPayload = {
        ...(context.auditIntegrityPayload as Record<string, unknown> ?? {}),
        target: { coreId },
        before: { available: before.available, closed: before.closed },
        after: { available: view.available, closed: view.closed },
        changed
      };
      result.core = view;
      const warnings = await closureWarnings(coreId, view.available === true);
      if (warnings.length > 0) result.warnings = warnings;
    }));

  /**
   * Where a closure does not keep new accounts out (the registration itself
   * is not changed): a single-core platform places every account on its
   * core, and with every core closed a registration that asks no hosting
   * lands on the core that receives it.
   */
  async function closureWarnings (coreId: string, available: boolean): Promise<string[]> {
    if (available) return [];
    if (platform.isSingleCore) {
      return ['this platform runs a single core: registrations still create accounts on it (the closure shows in the cores list and /reg/hostings only)'];
    }
    const rows = await platform.getAllCoreInfos() as Array<{ id?: unknown; available?: unknown } | null>;
    if (rows.every((r) => r == null || r.available === false)) {
      return [`every core is now closed to new accounts: a registration that asks no hosting still creates its account on the core that receives it (core ${coreId} included)`];
    }
    return [];
  }
}
