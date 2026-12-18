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
  coreKeyDef, getCoreEntry, currentRev, notAppliedCoreRows, configStoreSettings, isPinnedLocal, restartPending, coreIdRowsProblem, STORE_CORE_ID_PATTERN,
  InvalidValueError, RevisionMovedError, SecretKeyError, secretView, ConcurrentChangeError
} from 'business/src/platformConfig/index.ts';
import type { KeyDef, KvStore, ScopedConfig } from 'business/src/platformConfig/index.ts';
import { openingKeys, openWithAny, fingerprintWith } from 'business/src/platformConfig/secrets.ts';
import { updateSealedEntry, SealedRowUnreadableError, SealedCrossCheckError } from 'business/src/platformConfig/sealedUpdate.ts';
import { reloadAfterWrite, coreIdOf } from 'business/src/platformConfig/boot.ts';
import { lockdownRefusal, lockdownKeyRefusal } from 'business/src/admin/lockdown.ts';
import { SSO_PROVIDER_ID_RE } from 'sso/src/configCheck.ts';
import { STEP_UP_MESSAGE } from './helpers/ownerGate.ts';
import {
  extraParams, ifRevParam, revMoved, writeOptionsFor, updatedByOf, stepUpMissing, valueRefusal, secretWriteRefusal, secretKeyRefusal
} from './helpers/platformConfigShared.ts';
import type { ConfigMethodContext as Context } from './helpers/platformConfigShared.ts';
import { factory as errors, APIError } from 'errors';
import { ready, getLogger } from '@pryv/boiler';
import * as storages from 'storages';

/**
 * The third-party sign-in providers of this core (`sso.providers`, a sealed
 * secret of the rows of a core), one at a time, so that changing a label
 * does not ask for every client secret again. Routes in
 * routes/system-admin-core-config.ts, table in systemRoutes/platformConfig.ts,
 * method ids in audit/src/apiMethods/platformConfig.ts. This core's row only:
 * another `:coreId` answers 409 `core-config-wrong-core`.
 *
 * - `GET  /system/admin/sso/:coreId/providers` (`config:read`): the stored
 *   providers (id, issuer, client id, label, the client secret by
 *   fingerprint), those this core runs (`effective`), the callback URL of each
 *   to register at its provider. Never a client secret.
 * - `PUT  .../providers/:id` (`coreConfig:write` + `coreConfig:security`, a
 *   recent second factor), body `{ issuer, clientId, label?, clientSecret?,
 *   ifRev? }`: adds or changes one provider. The client secret may be left
 *   out only when the provider exists and its issuer is unchanged (the stored
 *   one is kept); else 409 `sso-provider-secret-bound`. The row replaces the
 *   providers of this core's files whole: the answer's `warnings` names (by
 *   id) the files' providers it lacks.
 * - `DELETE .../providers/:id` (same): removes one; the last removes the row.
 *
 * A row this core cannot open is never changed partly: 409
 * `platform-config-secret-unreadable` (`data.reason`: `secret-key` or
 * `secret-damaged`); set the whole value again (`core set --secret`, or the
 * generic PUT). The rows apply at the next start of the workers (`early`,
 * through the boot cache). The generic PUT of `sso.providers` stays.
 */

const KEY = 'sso.providers';

/** The client secret is left out where it cannot be kept (a new provider, another issuer). */
class SecretBoundError extends Error {
  id: string;
  constructor (id: string) {
    super(`provider "${id}": enter the client secret for this issuer`);
    this.id = id;
  }
}

/** A removal of a provider the row does not hold (nothing written). */
class ProviderMissingError extends Error {
  id: string;
  constructor (id: string) {
    super(`provider "${id}" is not stored on this core`);
    this.id = id;
  }
}

type Provider = { issuer: string; clientId: string; clientSecret: string; label?: string };

export default async function (systemAPI: { register: (...args: unknown[]) => void }): Promise<void> {
  const config: ScopedConfig = await ready();
  const logger = getLogger('system-sso-providers');
  const db = (): KvStore => storages.platformDB as KvStore;
  const def = (): KeyDef => coreKeyDef(KEY) as KeyDef;

  /** The refusal of a `:coreId` that is not this core (or of a core whose own id names no rows), or null. */
  function wrongCore (coreId: unknown) {
    const problem = coreIdRowsProblem(coreIdOf(config));
    if (problem != null) {
      return errors.invalidOperation('Per-core rows do not apply on this core: ' + problem + '.', { setting: 'core.id', pattern: STORE_CORE_ID_PATTERN });
    }
    const own = coreIdOf(config);
    if (coreId === own) return null;
    return new APIError('core-config-wrong-core',
      `This core is "${own}": the rows of a core are read and written through that core only. Send the request to the core "${String(coreId)}".`,
      { httpStatus: 409, data: { coreId: own } });
  }

  function providerIdRefusal (id: unknown) {
    if (typeof id === 'string' && SSO_PROVIDER_ID_RE.test(id)) return null;
    return errors.invalidParametersFormat('A provider id is a url-safe slug (lowercase letters, digits, "-" or "_", at most 32).', { id: typeof id === 'string' ? id.slice(0, 64) : null });
  }

  /** The refusals of a write before the row is read: lockdown, owner permission, pin, the switch and the key of this core. */
  function writeRefusal (subject: AdminSubject | undefined) {
    const locked = lockdownRefusal(config, 'coreConfig') ?? lockdownKeyRefusal(config, KEY);
    if (locked != null) return locked;
    if (subject == null || !subject.permissions.has('coreConfig:security')) {
      return errors.forbidden(`Writing "${KEY}" on this core also needs the permission "coreConfig:security" (owner).`, { permission: 'coreConfig:security' });
    }
    if (isPinnedLocal(configStoreSettings(config), KEY)) {
      return new APIError('platform-config-pinned',
        `This core takes "${KEY}" from its own files (platform.configStore.localOnly): its row of this core is not written. Remove the row, or change the line in this core's files.`,
        { httpStatus: 403, data: { key: KEY } });
    }
    return secretWriteRefusal(config, 'core', KEY, def());
  }

  /** The callback URL of a provider as this core mounts it (`sso.callbackBaseURL`, else the https origin of the API). */
  function callbackUrl (id: string): string | null {
    let base = config.get('sso:callbackBaseURL');
    if (typeof base !== 'string' || base === '') {
      base = '';
      const api = config.get('service:api');
      try {
        if (typeof api === 'string' && new URL(api).protocol === 'https:') base = new URL(api).origin;
      } catch { /* none */ }
    }
    return base === '' ? null : (base as string).replace(/\/+$/, '') + '/auth/sso/' + id + '/callback';
  }

  /** The public part of a provider map (never a client secret). */
  function publicList (map: unknown, withSecret: ((id: string, secret: unknown) => Record<string, unknown>) | null): Array<Record<string, unknown>> {
    if (map == null || typeof map !== 'object' || Array.isArray(map)) return [];
    return Object.entries(map as Record<string, Record<string, unknown> | null>).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([id, p]) => {
      const out: Record<string, unknown> = { id, issuer: p?.issuer ?? null, clientId: p?.clientId ?? null, label: p?.label ?? null };
      if (withSecret != null) out.clientSecret = withSecret(id, p?.clientSecret);
      return out;
    });
  }

  /** The view of this core's providers: stored (opened here), effective, callbacks, state. Never a client secret. */
  async function view (): Promise<Record<string, unknown>> {
    const coreId = coreIdOf(config);
    const out: Record<string, unknown> = {};
    const row = await getCoreEntry(db(), coreId, KEY);
    const keys = openingKeys('core', config);
    if (row == null) {
      out.stored = [];
    } else {
      const opened = openWithAny('core', coreId, KEY, row.value, row.updatedAt, keys);
      if ('refused' in opened) {
        out.stored = null;
        out.storedNotOpened = { reason: opened.refused, detail: opened.detail };
      } else {
        const material = opened.material;
        out.stored = publicList(opened.value, (id, secret) => ({
          set: typeof secret === 'string' && secret !== '',
          ...(material != null && typeof secret === 'string' ? { fingerprint: fingerprintWith(material, KEY + '.' + id + '.clientSecret', secret) } : {})
        }));
      }
      out.fingerprint = secretView(row.value).fingerprint ?? null;
      out.updatedAt = row.updatedAt;
      out.updatedBy = row.updatedBy;
    }
    const scope = config.getScopeAndValue?.('sso:providers')?.scope ?? null;
    const source = scope === 'core-store' || scope === 'store-cache' ? 'core-db' : 'local';
    out.effective = publicList(config.get('sso:providers'), null).map((p) => ({ ...p, source }));
    out.enabled = config.get('sso:enabled') === true;
    const callbackUrls: Record<string, string | null> = {};
    for (const p of [...(out.stored as Array<{ id: string }> | null ?? []), ...(out.effective as Array<{ id: string }>)]) callbackUrls[p.id] = callbackUrl(p.id);
    out.callbackUrls = callbackUrls;
    out.restartPending = (await restartPending(db(), [coreId])).workers.includes(coreId);
    const notApplied = (await notAppliedCoreRows(config, db(), coreId)).get(KEY);
    if (row != null && notApplied != null) {
      out.notApplied = notApplied.detail;
      out.notAppliedReason = notApplied.reason;
    }
    out.coreId = coreId;
    out.rev = await currentRev(db());
    return out;
  }

  /** The refusal of an error thrown by a change of the row, or null (rethrown by the caller). */
  async function changeRefusal (err: unknown) {
    if (err instanceof ProviderMissingError) return errors.unknownResource('third-party sign-in provider', err.id);
    if (err instanceof SecretBoundError) {
      return new APIError('sso-provider-secret-bound',
        `Provider "${err.id}": enter the client secret for this issuer (a new provider, or another issuer, never takes a stored client secret).`,
        { httpStatus: 409, data: { key: KEY, id: err.id } });
    }
    if (err instanceof SealedRowUnreadableError) {
      return new APIError('platform-config-secret-unreadable',
        `The stored "${KEY}" does not open on this core (${err.refused}): it is not changed partly. Set the whole value again, or check this core's core.secretsKey.`,
        { httpStatus: 409, data: { key: KEY, reason: err.refused } });
    }
    if (err instanceof InvalidValueError) return valueRefusal(KEY, err.errors, def());
    if (err instanceof SealedCrossCheckError) {
      return new APIError('platform-config-cross-check',
        `The value of "${KEY}" would make this core's configuration invalid: ${err.problems.join('; ')}`,
        { httpStatus: 400, data: { key: KEY, problems: err.problems } });
    }
    if (err instanceof RevisionMovedError) return revMoved(err);
    if (err instanceof ConcurrentChangeError) return revMoved(new RevisionMovedError(await currentRev(db())));
    if (err instanceof SecretKeyError) return secretKeyRefusal(err, KEY);
    return null;
  }

  /** The audit record of a change of one provider (never a value). */
  function record (context: Context, coreId: string, id: string, before: { value: unknown } | null, after: { value: unknown } | null,
    issuerChanged: boolean, secretChanged: boolean): void {
    const base = (context.auditIntegrityPayload != null && typeof context.auditIntegrityPayload === 'object') ? context.auditIntegrityPayload as Record<string, unknown> : {};
    context.auditIntegrityPayload = {
      ...base,
      target: { coreId },
      secret: true,
      key: KEY,
      id,
      issuerChanged,
      secretChanged,
      before: before == null ? null : secretView(before.value),
      after: after == null ? null : secretView(after.value)
    };
  }

  /**
   * The row replaces the providers of this core's files whole (`replaces`): the
   * ids of the files' providers the stored map lacks, which this core no
   * longer offers after its next start (ids only).
   */
  function replacedFileProviders (stored: unknown): string[] {
    const files = config.getLocal('sso:providers');
    if (files == null || typeof files !== 'object' || Array.isArray(files)) return [];
    const kept = new Set((Array.isArray(stored) ? stored : []).map((p: { id: string }) => p.id));
    const lost = Object.keys(files).filter((id) => !kept.has(id)).sort();
    return lost.length === 0
      ? []
      : [`the stored providers replace those of this core's files at the next start of the workers: ${lost.join(', ')} (from the files) will no longer be offered; add them here to keep them`];
  }

  async function reloadQuietly (): Promise<void> {
    try {
      await reloadAfterWrite(config, db());
    } catch (err) {
      logger.error('[platform-config] reload after a write failed (the periodic check retries): ' + (err as Error).message);
    }
  }

  systemAPI.register('system.ssoProviders.get',
    auditAs('subject'),
    wrap(async (_context: Context, params, result: ResultBag) => {
      const extra = extraParams(params, ['coreId']);
      if (extra != null) return extra;
      const wrong = wrongCore(params.coreId);
      if (wrong != null) return wrong;
      Object.assign(result, await view());
    }));

  systemAPI.register('system.ssoProviders.set',
    auditAs('subject'),
    wrap(async (context: Context, params, result: ResultBag) => {
      const extra = extraParams(params, ['coreId', 'id', 'issuer', 'clientId', 'label', 'clientSecret', 'ifRev']);
      if (extra != null) return extra;
      const wrong = wrongCore(params.coreId);
      if (wrong != null) return wrong;
      const id = params.id as string;
      const badId = providerIdRefusal(id);
      if (badId != null) return badId;
      const rev = ifRevParam(params);
      if (!rev.ok) return errors.invalidParametersFormat('`ifRev` must be a revision (a non-negative integer).', { key: KEY });
      const refused = writeRefusal(context.adminSubject);
      if (refused != null) return refused;
      if (stepUpMissing(config, def(), context.adminSubject)) return errors.forbidden(STEP_UP_MESSAGE, { stepUp: true });
      const coreId = coreIdOf(config);
      let issuerChanged = false;
      let secretChanged = false;
      let done;
      try {
        done = await updateSealedEntry(db(), 'core', coreId, KEY, config, (current) => {
          const map = (current ?? {}) as Record<string, Provider>;
          const existing = Object.prototype.hasOwnProperty.call(map, id) ? map[id] : null;
          issuerChanged = existing == null || existing.issuer !== params.issuer;
          if (params.clientSecret === undefined && (existing == null || issuerChanged)) throw new SecretBoundError(id);
          const clientSecret = params.clientSecret === undefined ? (existing as Provider).clientSecret : params.clientSecret as string;
          secretChanged = existing == null || existing.clientSecret !== clientSecret;
          const next: Record<string, unknown> = { issuer: params.issuer, clientId: params.clientId, clientSecret };
          if (params.label !== undefined) next.label = params.label;
          return { ...map, [id]: next };
        }, updatedByOf(config, context.adminSubject), { ifRev: rev.ifRev, fingerprint: writeOptionsFor(config).fingerprint });
      } catch (err) {
        const refusal = await changeRefusal(err);
        if (refusal != null) return refusal;
        throw err;
      }
      record(context, coreId, id, done.before, done.after, issuerChanged, secretChanged);
      await reloadQuietly();
      Object.assign(result, await view());
      const warnings = replacedFileProviders(result.stored);
      if (warnings.length > 0) result.warnings = warnings;
      result.appliesAt = def().appliesAt;
      result.rev = done.rev;
    }));

  systemAPI.register('system.ssoProviders.delete',
    auditAs('subject'),
    wrap(async (context: Context, params, result: ResultBag) => {
      const extra = extraParams(params, ['coreId', 'id', 'ifRev']);
      if (extra != null) return extra;
      const wrong = wrongCore(params.coreId);
      if (wrong != null) return wrong;
      const id = params.id as string;
      const badId = providerIdRefusal(id);
      if (badId != null) return badId;
      const rev = ifRevParam(params);
      if (!rev.ok) return errors.invalidParametersFormat('`ifRev` must be a revision (a non-negative integer).', { key: KEY });
      const refused = writeRefusal(context.adminSubject);
      if (refused != null) return refused;
      if (stepUpMissing(config, def(), context.adminSubject)) return errors.forbidden(STEP_UP_MESSAGE, { stepUp: true });
      const coreId = coreIdOf(config);
      let done;
      try {
        done = await updateSealedEntry(db(), 'core', coreId, KEY, config, (current) => {
          const map = { ...((current ?? {}) as Record<string, Provider>) };
          if (!Object.prototype.hasOwnProperty.call(map, id)) throw new ProviderMissingError(id);
          delete map[id];
          return Object.keys(map).length === 0 ? undefined : map;
        }, updatedByOf(config, context.adminSubject), { ifRev: rev.ifRev, fingerprint: writeOptionsFor(config).fingerprint });
      } catch (err) {
        const refusal = await changeRefusal(err);
        if (refusal != null) return refusal;
        throw err;
      }
      record(context, coreId, id, done.before, done.after, false, true);
      await reloadQuietly();
      Object.assign(result, await view());
      // The row still stored replaces the files' providers; no row left: the files' apply again.
      const warnings = done.after == null ? [] : replacedFileProviders(result.stored);
      if (warnings.length > 0) result.warnings = warnings;
      result.deleted = true;
      result.rev = done.rev;
    }));
}
