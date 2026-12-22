/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import type { ResultBag } from './_types.ts';
import type { AdminSubject } from 'middleware/src/adminAuth.ts';
import { auditAs, wrap } from './helpers/adminAudit.ts';
import {
  keyDef, notAppliedRows, configStoreSettings, isPinnedLocal, currentRev, InvalidValueError, RevisionMovedError, SecretKeyError, secretView, ConcurrentChangeError
} from 'business/src/platformConfig/index.ts';
import type { KeyDef, KvStore, ScopedConfig } from 'business/src/platformConfig/index.ts';
import { SealedRowUnreadableError, SealedCrossCheckError } from 'business/src/platformConfig/sealedUpdate.ts';
import { SIGNING_KEYS_MAX } from 'business/src/platformConfig/schema.ts';
import {
  SIGNING_KEYS_KEY, signingKeysAct, storedSigningKeys, coresReadiness, signingKeysWaits, idTokenTtlOf, fileKeysCount,
  SigningKeysFullError, SigningKeyUnknownError, SigningKeyStateError, SigningKeyNotPublishedError, SigningKeyInUseError,
  SigningKeysCoresBehindError, SigningKeysFilesNotAdoptedError, SigningKeysKeyRootChangeError
} from 'business/src/platformConfig/signingKeysRow.ts';
import { keyRootChangeDeclared, keyRootChangeWriteMessage, KEY_ROOT_CHANGE_WRITE_REFUSED_ID, KEY_ROOT_CHANGE_FORCED_WARNING } from 'business/src/keys/keyRootGuard.ts';
import type { KeyRootKv } from 'business/src/keys/keyRootGuard.ts';
import type { SigningKeysAction, SigningKeysActResult } from 'business/src/platformConfig/signingKeysRow.ts';
import { loadSigningKeys, publicThumbprint } from 'oauth2/src/signingKeys.ts';
import { reloadAfterWrite, coreIdOf } from 'business/src/platformConfig/boot.ts';
import { lockdownRefusal, lockdownKeyRefusal } from 'business/src/admin/lockdown.ts';
import { isPermission } from 'business/src/admin/permissions.ts';
import { holdsPlatformPermission, STEP_UP_MESSAGE } from './helpers/ownerGate.ts';
import { extraParams, ifRevParam, revMoved, writeOptionsFor, updatedByOf, stepUpMissing, valueRefusal, secretWriteRefusal, secretKeyRefusal } from './helpers/platformConfigShared.ts';
import type { ConfigMethodContext as Context } from './helpers/platformConfigShared.ts';
import { factory as errors, APIError } from 'errors';
import { ready, getLogger, isStoreScope } from '@pryv/boiler';
import * as storages from 'storages';
import { platform } from 'platform';

/**
 * The OpenID Connect signing keys of the platform (`oauth.signingKeys`, one
 * sealed platform row, read at each use by every core that applies it): the
 * rotation acts. Routes in routes/system-admin-oauth-keys.ts, table in
 * systemRoutes/oauthSigningKeys.ts, method ids in
 * audit/src/apiMethods/oauthSigningKeys.ts; the acts themselves in
 * business/src/platformConfig/signingKeysRow.ts (shared with
 * `bin/platform-config.js signing-keys`).
 *
 * - `GET  /system/admin/oauth/signing-keys` (`config:read`): the stored keys
 *   (kid, RFC 7638 thumbprint, which signs, the times of the rotation), the
 *   keys this core uses (`effective`, with their source), whether this core
 *   applies the row (or why not), the waits, each core's readiness (release,
 *   whether it reads the row, whether it loaded the current revision),
 *   whether a change of the key root is declared. Never a private key.
 * - `POST .../generate`, `.../promote { kid, force?, ifRev? }`,
 *   `.../retire { kid, force?, ifRev? }` (`config:write`, then the owner
 *   permission `config:security` and `oauthClients:write` at scope platform,
 *   a recent second factor; the lockdown of `oauthClients` and of the key):
 *   the key generated on this core (never uploaded), moved first, removed.
 *   Refused (409): `oauth-signing-keys-full`, `oauth-signing-key-not-published`
 *   (`data.secondsLeft`, `data.cores`), `oauth-signing-key-in-use`
 *   (`data.secondsLeft`, `data.last`, `data.cores`: the cores that did not
 *   load the current revision), `oauth-signing-keys-cores-behind`
 *   (`data.cores`), `oauth-signing-keys-files-not-adopted` (`data.count`),
 *   `platform-config-key-root-change-declared` (a change of the key root is
 *   declared: the row is sealed under the key root); all
 *   but the full row lifted by `force: true` (recorded). And 400 `invalid-operation` (promote
 *   the key that signs, retire it while another exists), 404 (no such kid),
 *   409 `platform-config-secret-unreadable` (the row does not open here: never
 *   changed partly), the refusals of any secret write (pinned, switched off,
 *   no key root), `platform-config-rev-moved` (`ifRev`).
 *
 * Every answer is a public view. No route takes a private key: the generic
 * `PUT /system/admin/platform-config/oauth.signingKeys` is refused (409
 * `oauth-signing-keys-use-acts`, systemPlatformConfig.ts; its `validateOnly`
 * dry run answers, nothing written), the generic DELETE stays (its audit
 * record carries the kids and thumbprints removed).
 */

const KEY = SIGNING_KEYS_KEY;

export default async function (systemAPI: { register: (...args: unknown[]) => void }): Promise<void> {
  const config: ScopedConfig = await ready();
  const logger = getLogger('system-oauth-signing-keys');
  const db = (): KvStore => storages.platformDB as KvStore;
  const def = (): KeyDef => keyDef(KEY) as KeyDef;

  /** `permission` held from a grant at scope platform (the admin key and the setup session hold every one). */
  function platformPermissionRefusal (permission: string, subject: AdminSubject | undefined) {
    if (isPermission(permission) && holdsPlatformPermission(subject, permission)) return null;
    return errors.forbidden(`Rotating the OpenID Connect signing keys also needs the permission "${permission}" from a role granted at scope platform.`, { permission });
  }

  /** The refusals of an act before the row is read: lockdown, permissions, pin, the switch, the key root. */
  function actRefusal (subject: AdminSubject | undefined) {
    const locked = lockdownRefusal(config, def().capability) ?? lockdownKeyRefusal(config, KEY);
    if (locked != null) return locked;
    const notHeld = platformPermissionRefusal('config:security', subject) ?? platformPermissionRefusal(def().capability + ':write', subject);
    if (notHeld != null) return notHeld;
    if (isPinnedLocal(configStoreSettings(config), KEY)) {
      return new APIError('platform-config-pinned',
        `This core takes "${KEY}" from its own files (platform.configStore.localOnly): the stored keys are not rotated through it. Use another core.`,
        { httpStatus: 403, data: { key: KEY } });
    }
    return secretWriteRefusal(config, 'platform', KEY, def());
  }

  async function coreInfos (): Promise<Array<{ id?: unknown; release?: unknown; features?: unknown }>> {
    return await platform.getAllCoreInfos() as Array<{ id?: unknown; release?: unknown; features?: unknown }>;
  }

  /** The keys this core uses now, by their public part, and where they come from. */
  function effectiveView (): { keys: Array<Record<string, unknown>>; problem?: string } {
    const scope = config.getScopeAndValue?.('oauth:signingKeys')?.scope ?? null;
    const source = scope != null && isStoreScope(scope) ? 'store' : 'files';
    try {
      return { keys: loadSigningKeys(config).map((k, i) => ({ kid: k.kid, thumbprint: publicThumbprint(k), signing: i === 0, source })) };
    } catch (err) {
      return { keys: [], problem: (err as Error).message };
    }
  }

  async function view (): Promise<Record<string, unknown>> {
    const out: Record<string, unknown> = {};
    const coreId = coreIdOf(config);
    const stored = await storedSigningKeys(db(), config, coreId);
    out.stored = stored.keys;
    if (stored.notOpened != null) out.storedNotOpened = stored.notOpened;
    if (stored.row != null) {
      out.fingerprint = secretView(stored.row.value).fingerprint ?? null;
      out.updatedAt = stored.row.updatedAt;
      out.updatedBy = stored.row.updatedBy;
    }
    const effective = effectiveView();
    out.effective = effective.keys;
    if (effective.problem != null) out.effectiveProblem = effective.problem;
    const notApplied = stored.row != null ? (await notAppliedRows(config, db())).get(KEY) : undefined;
    out.applied = stored.row != null && notApplied == null;
    if (notApplied != null) {
      out.notApplied = notApplied.detail;
      out.notAppliedReason = notApplied.reason;
    }
    out.pinnedLocal = isPinnedLocal(configStoreSettings(config), KEY);
    out.oidc = effective.keys.length > 0;
    out.idTokenTTL = idTokenTtlOf(config);
    out.waits = signingKeysWaits(config);
    out.cores = await coresReadiness(db(), await coreInfos());
    out.coreId = coreId;
    // While a change of the key root is declared, an act is refused unless forced (the row is sealed under the key root).
    out.keyRootChangeDeclared = await keyRootChangeDeclared(db() as unknown as KeyRootKv);
    out.rev = await currentRev(db());
    return out;
  }

  /** The refusal of an error thrown by an act, or null (rethrown by the caller). */
  async function actRefusalOf (err: unknown) {
    if (err instanceof SigningKeyUnknownError) return errors.unknownResource('OpenID Connect signing key', err.kid);
    if (err instanceof SigningKeyStateError) return errors.invalidOperation(`Signing key "${err.kid}": ${err.message}.`, { kid: err.kid });
    if (err instanceof SigningKeysFullError) {
      return new APIError('oauth-signing-keys-full', `The platform holds the most signing keys it may (${SIGNING_KEYS_MAX}): retire one first.`, { httpStatus: 409, data: { key: KEY, max: SIGNING_KEYS_MAX } });
    }
    if (err instanceof SigningKeyNotPublishedError) {
      return new APIError('oauth-signing-key-not-published',
        `Signing key "${err.kid}" is not yet published everywhere: ${err.message.replace(/^the key is not yet published everywhere: /, '')}. Promote it then, or force it.`,
        { httpStatus: 409, data: { key: KEY, kid: err.kid, secondsLeft: err.secondsLeft, cores: err.cores } });
    }
    if (err instanceof SigningKeyInUseError) {
      return new APIError('oauth-signing-key-in-use', `Signing key "${err.kid}": ${err.message}.`,
        { httpStatus: 409, data: { key: KEY, kid: err.kid, secondsLeft: err.secondsLeft, last: err.last, cores: err.cores } });
    }
    if (err instanceof SigningKeysCoresBehindError) {
      return new APIError('oauth-signing-keys-cores-behind', `Not now: ${err.message}. Upgrade them first, or force it.`,
        { httpStatus: 409, data: { key: KEY, cores: err.cores } });
    }
    if (err instanceof SigningKeysKeyRootChangeError) {
      return new APIError(KEY_ROOT_CHANGE_WRITE_REFUSED_ID, keyRootChangeWriteMessage('the OpenID Connect signing keys', 'repeat with `force: true`'),
        { httpStatus: 409, data: { key: KEY } });
    }
    if (err instanceof SigningKeysFilesNotAdoptedError) {
      return new APIError('oauth-signing-keys-files-not-adopted', `Not now: ${err.message}; or force it.`, { httpStatus: 409, data: { key: KEY, count: err.count } });
    }
    if (err instanceof SealedRowUnreadableError) {
      return new APIError('platform-config-secret-unreadable',
        `The stored "${KEY}" does not open on this core (${err.refused}): it is not changed partly. Act through a core that opens it, or set the whole value again.`,
        { httpStatus: 409, data: { key: KEY, reason: err.refused } });
    }
    if (err instanceof InvalidValueError) return valueRefusal(KEY, err.errors, def());
    if (err instanceof SealedCrossCheckError) {
      return new APIError('platform-config-cross-check', `The value of "${KEY}" would make this core's configuration invalid: ${err.problems.join('; ')}`,
        { httpStatus: 400, data: { key: KEY, problems: err.problems } });
    }
    if (err instanceof RevisionMovedError) return revMoved(err);
    if (err instanceof ConcurrentChangeError) return revMoved(new RevisionMovedError(await currentRev(db())));
    if (err instanceof SecretKeyError) return secretKeyRefusal(err, KEY);
    return null;
  }

  /** The audit record of an act: public members only (kids, thumbprints, fingerprints of the row). */
  function record (context: Context, done: SigningKeysActResult): void {
    const base = (context.auditIntegrityPayload != null && typeof context.auditIntegrityPayload === 'object') ? context.auditIntegrityPayload as Record<string, unknown> : {};
    context.auditIntegrityPayload = {
      ...base,
      secret: true,
      key: KEY,
      action: done.action,
      kid: done.kid,
      thumbprint: done.thumbprint,
      ...(done.forced ? { force: true, overridden: done.overridden } : {}),
      ...(done.keyRootChangeDeclared ? { keyRootChangeDeclared: true } : {}),
      rev: done.rev,
      before: done.before == null ? null : { ...secretView(done.before.value), kids: done.keysBefore.map((k) => k.kid) },
      after: done.after == null ? null : { ...secretView(done.after.value), kids: done.keysAfter.map((k) => k.kid) }
    };
  }

  async function reloadQuietly (): Promise<void> {
    try {
      await reloadAfterWrite(config, db());
    } catch (err) {
      logger.error('[platform-config] reload after a write failed (the periodic check retries): ' + (err as Error).message);
    }
  }

  const act = (action: SigningKeysAction, allowed: string[]) => wrap(async (context: Context, params, result: ResultBag) => {
    const extra = extraParams(params, allowed);
    if (extra != null) return extra;
    const rev = ifRevParam(params);
    if (!rev.ok) return errors.invalidParametersFormat('`ifRev` must be a revision (a non-negative integer).', { key: KEY });
    if (params.force !== undefined && typeof params.force !== 'boolean') return errors.invalidParametersFormat('`force` must be `true` or `false`.', { key: KEY });
    if (action !== 'generate' && (typeof params.kid !== 'string' || params.kid === '' || params.kid.length > 128)) {
      return errors.invalidParametersFormat('`kid` must name a stored signing key.', { key: KEY });
    }
    const refused = actRefusal(context.adminSubject);
    if (refused != null) return refused;
    if (stepUpMissing(config, def(), context.adminSubject)) return errors.forbidden(STEP_UP_MESSAGE, { stepUp: true });
    let done: SigningKeysActResult;
    try {
      done = await signingKeysAct(db(), config, coreIdOf(config), action, updatedByOf(config, context.adminSubject), {
        kid: params.kid as string | undefined,
        force: params.force === true,
        ifRev: rev.ifRev,
        coreInfos: await coreInfos(),
        fingerprint: writeOptionsFor(config).fingerprint,
        filesCount: fileKeysCount(config.getLocal('oauth:signingKeys'))
      });
    } catch (err) {
      const refusal = await actRefusalOf(err);
      if (refusal != null) return refusal;
      throw err;
    }
    record(context, done);
    await reloadQuietly();
    Object.assign(result, await view());
    result.action = action;
    result.kid = done.kid;
    result.thumbprint = done.thumbprint;
    if (done.forced) result.overridden = done.overridden;
    result.rev = done.rev;
    // The first key turns OpenID Connect on on every core that applies the row; the last removed turns it off there.
    const warnings: string[] = [];
    if (done.keyRootChangeDeclared) warnings.push(KEY_ROOT_CHANGE_FORCED_WARNING);
    if (done.keysBefore.length === 0 && done.keysAfter.length > 0) {
      warnings.push('the first stored signing key turns OpenID Connect on on every core that applies the row (the openid scope, the discovery document and the JWK Set)');
    } else if (done.keysBefore.length > 0 && done.keysAfter.length === 0) {
      warnings.push('no stored signing key left: each core uses the keys of its own files again, OpenID Connect is off on a core without any');
    }
    if (warnings.length > 0) result.warnings = warnings;
  });

  systemAPI.register('system.oauthSigningKeys.get',
    auditAs('subject'),
    wrap(async (_context: Context, params, result: ResultBag) => {
      const extra = extraParams(params, []);
      if (extra != null) return extra;
      Object.assign(result, await view());
    }));
  systemAPI.register('system.oauthSigningKeys.generate', auditAs('subject'), act('generate', ['force', 'ifRev']));
  systemAPI.register('system.oauthSigningKeys.promote', auditAs('subject'), act('promote', ['kid', 'force', 'ifRev']));
  systemAPI.register('system.oauthSigningKeys.retire', auditAs('subject'), act('retire', ['kid', 'force', 'ifRev']));
}
