/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { isDeepStrictEqual } from 'node:util';
import type { ResultBag } from './_types.ts';
import type { AdminSubject } from 'middleware/src/adminAuth.ts';
import { auditAs, wrap } from './helpers/adminAudit.ts';
import {
  configPath, isValidKeyName, valueErrors, coreKeyDef, coreRowKeys, isCoreKey, getCoreEntry, getEntry, listCoreEntries, listEntries,
  currentRev, notAppliedRows, notAppliedCoreRows, configStoreSettings, isPinnedLocal, crossCheckProblems, rowNotApplied, restartPending,
  operatorLocal, UnknownKeyError, InvalidValueError, RevisionMovedError, SOURCE_LABEL, CORE_SOURCE_LABEL, coreIdRowsProblem, STORE_CORE_ID_PATTERN,
  BOOT_REQUIRED_KEYS, secretOf, rowLoadable as isRowLoadable, writeSealer, SecretKeyError, secretView, readerWith
} from 'business/src/platformConfig/index.ts';
import type { Entry, KeyDef, KvStore, NotApplied, ScopedConfig } from 'business/src/platformConfig/index.ts';
import { setCoreEntry, unsetCoreEntry, seedCore, listCoreHistory, coreRevertProblem } from 'business/src/platformConfig/coreRows.ts';
import { reloadAfterWrite, coreIdOf } from 'business/src/platformConfig/boot.ts';
import { describeCacheFile, bootCacheState } from 'business/src/platformConfig/bootCache.ts';
import { hostingsOf, placeHosting, regionsOf } from 'business/src/admin/scopes.ts';
import { isPermission } from 'business/src/admin/permissions.ts';
import type { AdminPermission } from 'business/src/admin/permissions.ts';
import { lockdownView, lockdownRefusal, lockdownKeyRefusal } from 'business/src/admin/lockdown.ts';
import { holdsPlatformPermission, STEP_UP_MESSAGE } from './helpers/ownerGate.ts';
import {
  ifRevParam, validateOnlyParam, forceParam, bootRequiredRefusal, extraParams, revMoved, writeOptionsFor, updatedByOf, stepUpMissing, auditValue, recordAct,
  valueRefusal, secretWriteRefusal, secretKeyRefusal, secretEntryView
} from './helpers/platformConfigShared.ts';
import type { ConfigMethodContext as Context } from './helpers/platformConfigShared.ts';
import { factory as errors, APIError } from 'errors';
import { ready, getLogger } from '@pryv/boiler';
import * as storages from 'storages';

/**
 * Methods of the rows of one core in the platform store
 * (`core-config/<coreId>/<key>`, business/src/platformConfig/coreRows.ts):
 * the per-core keys (`CORE_SCHEMA`) and the platform keys marked `perCore`.
 * Routes in routes/system-admin-core-config.ts, method ids declared in
 * audit/src/apiMethods/platformConfig.ts. Reads need `config:read`, writes
 * `coreConfig:write` (the /system gate checked it).
 *
 * A core answers for its own rows only: `:coreId` other than this core
 * answers 409 `core-config-wrong-core` with `data.coreId` this core's id
 * (a call sent to the wrong core never writes another core's rows; the
 * caller asks the core it means at that core's address). A core whose own
 * `core.id` is not a core id of the store (`STORE_CORE_ID_PATTERN`) has no
 * rows: every method answers 400 `invalid-operation` with
 * `data: { setting: 'core.id', pattern }` (checked with `:coreId`, before
 * any read or write of the store).
 *
 * The checks of a write, in order: the key is one a row of a core may hold
 * (else 404); the lockdown of the key's capability (the gate checked
 * `coreConfig` and the read-only keys); the permission: a key marked
 * `platformScope` (`core.hosting`, which decides which scoped grants cover
 * the core) needs `config:security` from a grant at scope platform, whatever
 * else the caller holds; a key marked `ownerOnly` needs `coreConfig:security`
 * (owner, not platform-only: an owner grant scoped to this core gives it); a
 * key of another capability than `config` / `coreConfig` needs
 * `<capability>:write` at scope platform; a key this core pins to its files:
 * 403 `platform-config-pinned`; the schema (400) and the key's cross-check
 * on this core's configuration (400 `platform-config-cross-check`); the
 * guard of `core.hosting` (409 `core-hosting-unknown`: not a hosting of the
 * hierarchy this core reads); a key marked `lengthenOnlyLocal` (the access
 * deletion records' retention): a value keeping less long than this core's
 * own (409 `platform-config-lengthen-only`); a recent second factor for a key marked
 * `sensitive` or `stepUp`, and always for `platformScope` and the seed.
 * `validateOnly` (method `system.coreConfig.validate`, not recorded):
 * every check, nothing written, no second factor asked. `ifRev`: as for the
 * platform rows (409 `platform-config-rev-moved`).
 *
 * Audit: each write is recorded without a user with the key, the core
 * (`target.coreId`) and the values before and after (fingerprints for a
 * sensitive key). Reads are not recorded.
 */

/** How a row of a key this release does not know is removed: as a sensitive, owner-only one. */
const UNKNOWN_KEY_DEF: KeyDef = Object.freeze({ schema: {}, appliesAt: 'restart', sensitive: true, ownerOnly: true, capability: 'coreConfig' });

/** A seed always asks a recent second factor, whatever its keys. */
const SEED_DEF: KeyDef = Object.freeze({ schema: {}, appliesAt: 'live', sensitive: false, stepUp: true, capability: 'coreConfig' });

/** The key whose row decides which scoped grants cover the core. */
const HOSTING_KEY = 'core.hosting';

export default async function (systemAPI: { register: (...args: unknown[]) => void }): Promise<void> {
  const config: ScopedConfig = await ready();
  const logger = getLogger('system-core-config');
  const db = (): KvStore => storages.platformDB as KvStore;

  function lockedOf (key: string, def: KeyDef): boolean {
    const view = lockdownView(config);
    if (view == null) return false;
    return view.platformConfig.readonly.includes(key) || view.capabilities[def.capability] != null || view.capabilities.coreConfig != null;
  }

  function unknownKey (key: unknown) {
    return errors.unknownResource('per-core configuration key', typeof key === 'string' ? key : undefined);
  }

  /**
   * The refusal of any call when this core's own id cannot name rows in the
   * store (its rows do not apply here), or null. Checked first: such an id
   * never reaches a store key.
   */
  function ownIdRefusal () {
    const problem = coreIdRowsProblem(coreIdOf(config));
    if (problem == null) return null;
    return errors.invalidOperation('Per-core rows do not apply on this core: ' + problem + '.',
      { setting: 'core.id', pattern: STORE_CORE_ID_PATTERN });
  }

  /** The refusal of a `:coreId` that is not this core (or of a core whose own id has no rows), or null. */
  function wrongCore (coreId: unknown) {
    const ownId = ownIdRefusal();
    if (ownId != null) return ownId;
    const own = coreIdOf(config);
    if (coreId === own) return null;
    return new APIError('core-config-wrong-core',
      `This core is "${own}": the rows of a core are read and written through that core only. Send the request to the core "${String(coreId)}".`,
      { httpStatus: 409, data: { coreId: own } });
  }

  function keyParam (params: Record<string, unknown>): string | null {
    return isValidKeyName(params.key) ? params.key : null;
  }

  /** Whether a row of a core is loadable (as the scope load judges it). */
  function loadable (key: string, entry: Entry | null): boolean {
    return entry != null && coreKeyDef(key) != null && isRowLoadable(key, entry.value, 'core');
  }

  /** Whether the platform row of `key` gives this core a value (a row its schema takes and this core applies). */
  async function platformRowApplies (key: string): Promise<boolean> {
    const entry = await getEntry(db(), key);
    if (entry == null || !isRowLoadable(key, entry.value)) return false;
    return !(await notAppliedRows(config, db())).has(key) && rowNotApplied(config, entry) == null;
  }

  /**
   * One key as this core sees it: its effective value, where it comes from
   * (`core-db`: this core's row; `platform-db`: the platform row of a key
   * marked `perCore`; `local`), this core's row (`value`...) and why it is not
   * applied, the platform row it hides, the local value it hides.
   */
  function entryView (key: string, def: KeyDef, entry: Entry | null, coreNotApplied: ReadonlyMap<string, NotApplied>,
    platformEntry: Entry | null, platformNotApplied: ReadonlyMap<string, NotApplied>): Record<string, unknown> {
    const path = configPath(key);
    const settings = configStoreSettings(config);
    const rowLoadable = loadable(key, entry);
    const notApplied = rowLoadable ? coreNotApplied.get(key) ?? null : null;
    const coreApplied = rowLoadable && notApplied == null;
    const platformRow = !isCoreKey(key) && platformEntry != null && isRowLoadable(key, platformEntry.value) ? platformEntry : null;
    const platformApplied = platformRow != null && !platformNotApplied.has(key);
    if (secretOf(def) != null) {
      // A secret: never its value (secretEntryView); the platform row it hides by its fingerprint.
      const view = secretEntryView(config, 'core', key, def, entry, entry != null ? coreNotApplied.get(key) ?? null : null, {
        key,
        family: isCoreKey(key) ? 'core' : 'platform',
        source: coreApplied ? CORE_SOURCE_LABEL : platformApplied ? SOURCE_LABEL : 'local',
        appliesAt: def.appliesAt,
        sensitive: def.sensitive,
        stepUp: true,
        capability: def.capability,
        ownerOnly: def.ownerOnly === true,
        platformScope: def.platformScope === true,
        early: def.early === true,
        locked: lockedOf(key, def),
        pinnedLocal: isPinnedLocal(settings, key)
      }, !coreApplied && platformApplied ? { source: SOURCE_LABEL, row: platformRow } : null);
      if (platformApplied) view.platformRow = secretView(platformRow.value);
      return view;
    }
    const out: Record<string, unknown> = {
      key,
      family: isCoreKey(key) ? 'core' : 'platform',
      effective: config.get(path),
      source: coreApplied ? CORE_SOURCE_LABEL : platformApplied ? SOURCE_LABEL : 'local',
      appliesAt: def.appliesAt,
      sensitive: def.sensitive,
      stepUp: def.sensitive || def.stepUp === true || def.platformScope === true,
      capability: def.capability,
      ownerOnly: def.ownerOnly === true,
      platformScope: def.platformScope === true,
      early: def.early === true,
      locked: lockedOf(key, def),
      pinnedLocal: isPinnedLocal(settings, key)
    };
    if (def.floor != null) {
      const local = operatorLocal(config, path);
      if (local !== undefined) out.localFloor = { value: local };
    }
    if (platformApplied) out.platformRow = { value: platformRow.value };
    if (entry != null && rowLoadable) {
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

  /** The views of `keys`, read in one pass. */
  async function views (keys: string[]): Promise<Array<Record<string, unknown>>> {
    const coreId = coreIdOf(config);
    const rows = new Map((await listCoreEntries(db(), coreId)).map((e) => [e.key, e]));
    const platformRows = new Map((await listEntries(db())).map((e) => [e.key, e]));
    const coreNotApplied = await notAppliedCoreRows(config, db(), coreId);
    const platformNotApplied = await notAppliedRows(config, db());
    return keys.map((key) => entryView(key, coreKeyDef(key) as KeyDef, rows.get(key) ?? null, coreNotApplied, platformRows.get(key) ?? null, platformNotApplied));
  }

  /** `permission` held on this core (from any grant that covers it, a local grant, the admin key, the setup session). */
  function holds (subject: AdminSubject | undefined, permission: AdminPermission): boolean {
    return subject != null && subject.permissions.has(permission);
  }

  /** The permission refusal of a write of `key` (beyond the gate's `coreConfig:write`), or null. */
  function permissionRefusal (key: string, def: KeyDef, subject: AdminSubject | undefined) {
    if (def.platformScope === true && !holdsPlatformPermission(subject, 'config:security')) {
      return errors.forbidden(`Writing "${key}" on a core needs the permission "config:security" from a role granted at scope platform: ` +
        'it decides which scoped grants cover the core.', { permission: 'config:security' });
    }
    if (def.ownerOnly === true && !holds(subject, 'coreConfig:security')) {
      return errors.forbidden(`Writing "${key}" on this core also needs the permission "coreConfig:security" (owner).`, { permission: 'coreConfig:security' });
    }
    if (def.capability !== 'config' && def.capability !== 'coreConfig') {
      const permission = def.capability + ':write';
      if (!isPermission(permission) || !holdsPlatformPermission(subject, permission)) {
        return errors.forbidden(`Writing "${key}" also needs the permission "${permission}" from a role granted at scope platform.`, { permission });
      }
    }
    return null;
  }

  function pinnedRefusal (key: string) {
    if (!isPinnedLocal(configStoreSettings(config), key)) return null;
    return new APIError('platform-config-pinned',
      `This core takes "${key}" from its own files (platform.configStore.localOnly): its row of this core is not written. ` +
      'Remove the row, or change the line in this core\'s files.',
      { httpStatus: 403, data: { key } });
  }

  /** `core.hosting`: a value must be a hosting of the hierarchy this core reads (its removal always goes). */
  function hostingRefusal (key: string, value: unknown) {
    if (key !== HOSTING_KEY || value === undefined) return null;
    const hostings = hostingsOf(config);
    if (typeof value === 'string' && placeHosting(hostings, value) != null) return null;
    const known: string[] = [];
    if (hostings != null) {
      for (const region of regionsOf(hostings)) {
        const zones = (hostings.regions[region] as { zones?: Record<string, { hostings?: Record<string, unknown> }> }).zones ?? {};
        for (const zone of Object.values(zones)) known.push(...Object.keys(zone?.hostings ?? {}));
      }
    }
    return new APIError('core-hosting-unknown',
      hostings == null
        ? `This platform declares no hostings hierarchy: "${key}" cannot name a hosting (only the removal of its row is accepted).`
        : `"${String(value)}" is not a hosting of the hierarchy (hostings): name one of ${known.sort().join(', ')}.`,
      { httpStatus: 409, data: { key, hostings: known.sort() } });
  }

  /**
   * A key whose row may only keep at least as long as this core's own value
   * (`lengthenOnlyLocal`): a value its `localCheck` refuses here is refused
   * (409 `platform-config-lengthen-only`, `data.local`: this core's value).
   */
  function shortensLocal (key: string, def: KeyDef, value: unknown) {
    if (def.lengthenOnlyLocal !== true || def.localCheck == null) return null;
    const why = def.localCheck(config, value);
    if (why == null) return null;
    return new APIError('platform-config-lengthen-only',
      `The value of "${key}" in a row of this core may only keep at least as long as this core's own value: ${why}. ` +
      'To keep them shorter, change the line in this core\'s files.',
      { httpStatus: 409, data: { key, local: config.getLocal(configPath(key)) ?? null } });
  }

  async function reloadQuietly (): Promise<void> {
    try {
      await reloadAfterWrite(config, db());
    } catch (err) {
      logger.error('[platform-config] reload after a write failed (the periodic check retries): ' + (err as Error).message);
    }
  }

  async function restartFlags (): Promise<{ restartPending: boolean; hostRestartPending: boolean }> {
    const coreId = coreIdOf(config);
    const pending = await restartPending(db(), [coreId]);
    return { restartPending: pending.workers.includes(coreId), hostRestartPending: pending.host.includes(coreId) };
  }

  systemAPI.register('system.coreConfig.list',
    auditAs('subject'),
    wrap(async (_context: Context, params, result: ResultBag) => {
      const extra = extraParams(params, ['coreId']);
      if (extra != null) return extra;
      const wrong = wrongCore(params.coreId);
      if (wrong != null) return wrong;
      result.coreId = coreIdOf(config);
      result.rev = await currentRev(db());
      result.entries = await views(coreRowKeys());
      Object.assign(result, await restartFlags());
      const { ignore, localOnly, secrets } = configStoreSettings(config);
      result.configStore = { ignore, localOnly: [...localOnly], secrets };
      result.bootCache = bootCacheView();
    }));

  /**
   * The boot cache of this core: the file as it is now (`present`, `rev`,
   * `writtenAt`, `problem` when it is not usable) and what the process
   * answering did with it at its start (`usedAtBoot`, `dropped`). No value.
   */
  function bootCacheView (): Record<string, unknown> {
    const file = describeCacheFile(config);
    const boot = bootCacheState();
    return {
      enabled: file.path != null,
      present: file.present && file.problem == null,
      rev: file.rev ?? null,
      writtenAt: file.writtenAt ?? null,
      problem: file.present ? file.problem : null,
      usedAtBoot: boot.usedAtBoot,
      bootRev: boot.rev,
      dropped: [...boot.dropped]
    };
  }

  systemAPI.register('system.coreConfig.get',
    auditAs('subject'),
    wrap(async (_context: Context, params, result: ResultBag) => {
      const extra = extraParams(params, ['coreId', 'key']);
      if (extra != null) return extra;
      const key = keyParam(params);
      if (key == null || coreKeyDef(key) == null) return unknownKey(params.key);
      const wrong = wrongCore(params.coreId);
      if (wrong != null) return wrong;
      result.entry = (await views([key]))[0];
    }));

  systemAPI.register('system.coreConfig.history',
    auditAs('subject'),
    wrap(async (_context: Context, params, result: ResultBag) => {
      const extra = extraParams(params, ['coreId']);
      if (extra != null) return extra;
      const wrong = wrongCore(params.coreId);
      if (wrong != null) return wrong;
      const coreId = coreIdOf(config);
      const rows = new Map((await listCoreEntries(db(), coreId)).map((e) => [e.key, e]));
      result.coreId = coreId;
      result.entries = (await listCoreHistory(db(), coreId)).map((h) => ({
        ...h,
        changes: h.changes.map((c) => {
          const why = coreRevertProblem(c, rows.get(c.key) ?? null);
          return why == null ? { ...c, revertible: true } : { ...c, revertible: false, notRevertible: why };
        })
      }));
    }));

  /** PUT of a key: `system.coreConfig.set`, or with `validateOnly: true` `system.coreConfig.validate` (not recorded). */
  /**
   * The secrets of this core bound to `key` (`KeyDef.secret.boundTo`) whose row
   * a change of `key` to `value` (undefined: its row removed) would leave sealed
   * for another destination: 409 `platform-config-secret-bound` unless
   * `clearSecrets` (those rows are then removed in the same call). Answers the
   * refusal, or the keys to clear.
   */
  async function boundSecrets (key: string, value: unknown, clearSecrets: boolean): Promise<{ refusal: APIError | null; clear: string[] }> {
    const coreId = coreIdOf(config);
    const bound = coreRowKeys().filter((k) => secretOf(coreKeyDef(k))?.boundTo.includes(key) === true);
    if (bound.length === 0) return { refusal: null, clear: [] };
    const withRows: string[] = [];
    for (const k of bound) if (await getCoreEntry(db(), coreId, k) != null) withRows.push(k);
    if (withRows.length === 0) return { refusal: null, clear: [] };
    const path = configPath(key);
    const now = (await readerWith(config, db())).get(path);
    const after = (await readerWith(config, db(), new Map(), new Map([[key, value]]))).get(path);
    if (isDeepStrictEqual(now, after)) return { refusal: null, clear: [] };
    if (clearSecrets) return { refusal: null, clear: withRows };
    return {
      refusal: new APIError('platform-config-secret-bound',
        `"${key}" says where the stored credential of ${withRows.map((k) => '"' + k + '"').join(', ')} is sent: changing it would send that credential elsewhere. ` +
        'Repeat with `clearSecrets: true` (the stored credential is removed in the same call), then set the credential for the new destination.',
        { httpStatus: 409, data: { key, secrets: withRows } }),
      clear: []
    };
  }

  /**
   * Removes the secrets a change of their destination cleared (`clearSecrets`),
   * each recorded beside the write. A removal that fails is answered
   * (`notCleared`): the row stays, sealed for the former destination, so it is
   * not applied (`secret-destination`), but the caller asked for its removal.
   */
  async function clearBound (keys: string[], context: Context): Promise<{ cleared: string[]; notCleared: string[]; rev: number }> {
    const coreId = coreIdOf(config);
    const cleared: string[] = [];
    const notCleared: string[] = [];
    // The revision after the last removal (0: none): a write answers the revision after the whole operation.
    let rev = 0;
    for (const k of keys) {
      try {
        const removed = await unsetCoreEntry(db(), coreId, k, updatedByOf(config, context.adminSubject), writeOptionsFor(config));
        rev = Math.max(rev, removed.rev);
        if (removed.before != null) cleared.push(k);
      } catch (err) {
        notCleared.push(k);
        logger.error(`[platform-config] the bound secret "${k}" was not removed after a change of its destination: ${(err as Error).message}`);
      }
    }
    return { cleared, notCleared, rev };
  }

  /** The fields of the audit record and of the answer for the secrets a change of their destination removed (or failed to). */
  function clearedFields (done: { cleared: string[]; notCleared: string[]; rev: number }): { record: Record<string, unknown>; answer: Record<string, unknown>; rev: number } {
    const record: Record<string, unknown> = {};
    const answer: Record<string, unknown> = {};
    if (done.cleared.length > 0) { record.clearSecrets = done.cleared; answer.clearedSecrets = done.cleared; }
    if (done.notCleared.length > 0) { record.notClearedSecrets = done.notCleared; answer.notClearedSecrets = done.notCleared; }
    return { record, answer, rev: done.rev };
  }

  const putKey = (dryRun: boolean) => wrap(async (context: Context, params, result: ResultBag) => {
    const extra = extraParams(params, ['coreId', 'key', 'value', 'ifRev', 'validateOnly', 'clearSecrets']);
    if (extra != null) return extra;
    const key = keyParam(params);
    const def = key == null ? null : coreKeyDef(key);
    if (key == null || def == null) return unknownKey(params.key);
    const wrong = wrongCore(params.coreId);
    if (wrong != null) return wrong;
    if (!Object.prototype.hasOwnProperty.call(params, 'value')) {
      return errors.invalidParametersFormat('The body must be `{ "value": ... }`.', { key });
    }
    const rev = ifRevParam(params);
    if (!rev.ok) return errors.invalidParametersFormat('`ifRev` must be a revision (a non-negative integer).', { key });
    const validateOnly = validateOnlyParam(params);
    if (validateOnly == null || validateOnly !== dryRun) return errors.invalidParametersFormat('`validateOnly` must be `true` or `false`.', { key });
    const locked = lockdownRefusal(config, def.capability);
    if (locked != null) return locked;
    const notHeld = permissionRefusal(key, def, context.adminSubject);
    if (notHeld != null) return notHeld;
    const pinned = pinnedRefusal(key);
    if (pinned != null) return pinned;
    const clearSecrets = booleanParamOf(params.clearSecrets);
    if (clearSecrets == null) return errors.invalidParametersFormat('`clearSecrets` must be `true` or `false`.', { key });
    const secret = secretOf(def) != null;
    const noSecret = secretWriteRefusal(config, 'core', key, def);
    if (noSecret != null) return noSecret;
    const schemaErrors = valueErrors(key, params.value, 'core');
    if (schemaErrors != null) return valueRefusal(key, schemaErrors, def);
    const problems = await crossCheckProblems(config, key, params.value, 'core');
    if (problems.length > 0) {
      return new APIError('platform-config-cross-check',
        `The value of "${key}" would make this core's configuration invalid: ${problems.join('; ')}`,
        { httpStatus: 400, data: { key, problems } });
    }
    const hosting = hostingRefusal(key, params.value);
    if (hosting != null) return hosting;
    const shortens = shortensLocal(key, def, params.value);
    if (shortens != null) return shortens;
    const bound = await boundSecrets(key, params.value, clearSecrets);
    if (bound.refusal != null) return bound.refusal;
    const needsStepUp = def.sensitive || def.stepUp === true || def.platformScope === true;
    if (dryRun) {
      if (rev.ifRev != null) {
        const now = await currentRev(db());
        if (now !== rev.ifRev) return revMoved(new RevisionMovedError(now));
      }
      result.valid = true;
      result.key = key;
      result.coreId = coreIdOf(config);
      result.appliesAt = def.appliesAt;
      result.stepUp = needsStepUp;
      if (secret) result.secret = true;
      if (bound.clear.length > 0) result.wouldClearSecrets = bound.clear;
      const notHere = rowNotApplied(config, { key, value: params.value }, undefined, 'core');
      result.wouldApplyHere = notHere == null;
      if (notHere != null) {
        result.notApplied = notHere.detail;
        if (notHere.reason === 'floor') result.clampedBy = { local: notHere.local };
      }
      return;
    }
    if (stepUpMissing(config, needsStepUp ? { ...def, stepUp: true } : def, context.adminSubject)) return errors.forbidden(STEP_UP_MESSAGE, { stepUp: true });
    const coreId = coreIdOf(config);
    let written;
    try {
      // A credential is sealed for the destination as the store gives it now (not as this
      // worker last loaded it: a host written meanwhile through another core or the shell counts).
      const reader = secret ? await readerWith(config, db()) : null;
      const options = reader != null
        ? { ...writeOptionsFor(config, rev.ifRev), seal: writeSealer('core', coreId, config, (p) => reader.get(p)) }
        : writeOptionsFor(config, rev.ifRev);
      written = await setCoreEntry(db(), coreId, key, params.value, updatedByOf(config, context.adminSubject), options);
    } catch (err) {
      if (err instanceof InvalidValueError) return valueRefusal(key, err.errors, def);
      if (err instanceof UnknownKeyError) return unknownKey(key);
      if (err instanceof RevisionMovedError) return revMoved(err);
      if (err instanceof SecretKeyError) return secretKeyRefusal(err, key);
      throw err;
    }
    // The row landed: record it first, nothing after this fails the call.
    const cleared = clearedFields(await clearBound(bound.clear, context));
    recordAct(config, context, key, def, written.before, written.after, { target: { coreId }, ...cleared.record });
    await reloadQuietly();
    result.entry = (await views([key]).catch(() => [null]))[0];
    result.appliesAt = def.appliesAt;
    // The revision after the whole operation (the cleared secrets bump it again): a next write with it is not stale.
    result.rev = Math.max(written.rev, cleared.rev);
    Object.assign(result, cleared.answer);
    if (secret) {
      Object.assign(result, {
        key, secret: true, set: true, fingerprint: secretView(written.after.value).fingerprint ?? null, updatedAt: written.after.updatedAt, updatedBy: written.after.updatedBy
      });
    }
  });

  function booleanParamOf (raw: unknown): boolean | null {
    if (raw === undefined || raw === false || raw === 'false') return false;
    if (raw === true || raw === 'true') return true;
    return null;
  }

  systemAPI.register('system.coreConfig.set', auditAs('subject'), putKey(false));
  systemAPI.register('system.coreConfig.validate', auditAs('subject'), putKey(true));

  systemAPI.register('system.coreConfig.delete',
    auditAs('subject'),
    wrap(async (context: Context, params, result: ResultBag) => {
      const extra = extraParams(params, ['coreId', 'key', 'ifRev', 'force', 'clearSecrets']);
      if (extra != null) return extra;
      const key = keyParam(params);
      if (key == null) return unknownKey(params.key);
      const wrong = wrongCore(params.coreId);
      if (wrong != null) return wrong;
      const clearSecrets = booleanParamOf(params.clearSecrets);
      if (clearSecrets == null) return errors.invalidParametersFormat('`clearSecrets` must be `true` or `false`.', { key });
      const coreId = coreIdOf(config);
      const known = coreKeyDef(key);
      const row = await getCoreEntry(db(), coreId, key);
      // A row of a key this release does not know (a stale row, a key of a newer release): removable as a sensitive, owner-only one.
      if (known == null && row == null) return unknownKey(key);
      const def = known ?? UNKNOWN_KEY_DEF;
      const rev = ifRevParam(params);
      if (!rev.ok) return errors.invalidParametersFormat('`ifRev` must be a revision (a non-negative integer).', { key });
      const force = forceParam(params);
      if (force == null) return errors.invalidParametersFormat('`force` must be `true` or `false`.', { key });
      const locked = lockdownRefusal(config, def.capability);
      if (locked != null) return locked;
      const notHeld = permissionRefusal(key, def, context.adminSubject);
      if (notHeld != null) return notHeld;
      // A platform key the boot checks require that accepts a row of a core (`perCore`): refused as the platform
      // row is, but only when nothing from the store would give this core a value once its row is gone (no
      // platform row this core applies); whether its files hold the line is not knowable from here.
      const bootRequired = row != null && BOOT_REQUIRED_KEYS.includes(key)
        ? bootRequiredRefusal(key, BOOT_REQUIRED_KEYS, force, !await platformRowApplies(key))
        : null;
      if (bootRequired != null) return bootRequired;
      // The removal of a destination's row moves the destination to the files' value.
      const bound = row != null && known != null ? await boundSecrets(key, undefined, clearSecrets) : { refusal: null, clear: [] };
      if (bound.refusal != null) return bound.refusal;
      const needsStepUp = def.sensitive || def.stepUp === true || def.platformScope === true;
      if (stepUpMissing(config, needsStepUp ? { ...def, stepUp: true } : def, context.adminSubject)) return errors.forbidden(STEP_UP_MESSAGE, { stepUp: true });
      let removed;
      try {
        removed = await unsetCoreEntry(db(), coreId, key, updatedByOf(config, context.adminSubject), writeOptionsFor(config, rev.ifRev));
      } catch (err) {
        if (err instanceof UnknownKeyError) return unknownKey(key);
        if (err instanceof RevisionMovedError) return revMoved(err);
        throw err;
      }
      let answeredRev = removed.rev;
      if (removed.before != null) {
        const cleared = clearedFields(await clearBound(bound.clear, context));
        answeredRev = Math.max(answeredRev, cleared.rev);
        // A removal asked with `force=true` says so in its record (only then).
        const extraRecord: Record<string, unknown> = force ? { target: { coreId }, force: true } : { target: { coreId } };
        Object.assign(extraRecord, cleared.record);
        Object.assign(result, cleared.answer);
        recordAct(config, context, key, def, removed.before, null, extraRecord);
        await reloadQuietly();
      }
      result.key = key;
      result.coreId = coreId;
      result.deleted = removed.before != null;
      if (known != null) result.entry = (await views([key]).catch(() => [null]))[0];
      // The revision after the whole operation (the cleared secrets included).
      result.rev = answeredRev;
    }));

  systemAPI.register('system.coreConfig.seed',
    auditAs('subject'),
    wrap(async (context: Context, params, result: ResultBag) => {
      const extra = extraParams(params, ['coreId', 'keys']);
      if (extra != null) return extra;
      const wrong = wrongCore(params.coreId);
      if (wrong != null) return wrong;
      const keys = params.keys;
      const allKeys = coreRowKeys();
      if (!Array.isArray(keys) || keys.length === 0 || keys.length > allKeys.length || new Set(keys).size !== keys.length) {
        return errors.invalidParametersFormat('The body must be `{ "keys": [...] }`: a list of distinct per-core configuration keys.');
      }
      const seeded = new Map<string, unknown>();
      for (const key of keys) {
        const def = isValidKeyName(key) ? coreKeyDef(key) : null;
        if (def == null) return unknownKey(key);
        const refusal = lockdownKeyRefusal(config, key) ?? lockdownRefusal(config, def.capability) ??
          permissionRefusal(key, def, context.adminSubject) ?? pinnedRefusal(key);
        if (refusal != null) return refusal;
        if (key === HOSTING_KEY) seeded.set(key, config.getLocal(configPath(key)));
      }
      for (const [key, value] of seeded) {
        const hosting = value == null || value === '' ? null : hostingRefusal(key, value);
        if (hosting != null) return hosting;
      }
      if (stepUpMissing(config, SEED_DEF, context.adminSubject)) return errors.forbidden(STEP_UP_MESSAGE, { stepUp: true });
      const coreId = coreIdOf(config);
      const done = await seedCore(config, db(), coreId, updatedByOf(config, context.adminSubject), keys as string[], writeOptionsFor(config));
      if (done.entries.length > 0) {
        const base = (context.auditIntegrityPayload ?? {}) as Record<string, unknown>;
        context.auditIntegrityPayload = {
          ...base,
          target: { coreId },
          changes: done.entries.map((e) => ({ key: e.key, before: null, after: auditValue(config, e.key, coreKeyDef(e.key) as KeyDef, e) }))
        };
        await reloadQuietly();
      }
      result.coreId = coreId;
      result.written = done.written;
      result.skipped = done.skipped;
      result.entries = await views([...keys as string[]].sort()).catch(() => []);
      result.rev = done.rev;
    }));
}
