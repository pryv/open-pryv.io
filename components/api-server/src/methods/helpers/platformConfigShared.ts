/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { isDeepStrictEqual } from 'node:util';
import type { AdminSubject } from 'middleware/src/adminAuth.ts';
import {
  RevisionMovedError, secretOf, isSealed, secretView, localSecretView, openingKeys, sealingKey, sameShown, configStoreSettings, secretErrorPaths,
  boundSecretKeys, platformSecretsBoundTo, getEntry, getCoreEntry, readerWith, configPath, unsetEntry, localSecretValue
} from 'business/src/platformConfig/index.ts';
import type { Entry, KeyDef, UpdatedBy, WriteOptions, Family, NotApplied, SecretKeyError, KvStore, LocalConfig } from 'business/src/platformConfig/index.ts';
import { unsetCoreEntry, coresWithRows } from 'business/src/platformConfig/coreRows.ts';
import { coreIdOf } from 'business/src/platformConfig/boot.ts';
import { fingerprint, fingerprintKey } from 'business/src/effectiveConfig/redact.ts';
import { factory as errors, APIError } from 'errors';
import { isStepUpMissing } from './ownerGate.ts';

/**
 * What the methods of the platform rows (systemPlatformConfig.ts) and of the
 * rows of a core (systemCoreConfig.ts) share: the parameters, the options of
 * a write, who wrote it, its audit record.
 */

type ConfigReader = { get: (key: string) => unknown };

/** What a method's context carries for these helpers. */
export type ConfigMethodContext = {
  adminSubject?: AdminSubject;
  access?: { id?: string } | null;
  auditIntegrityPayload?: unknown;
};

/** `ifRev` of the request: absent, or a revision (a non-negative integer, also as text from a query string). */
export function ifRevParam (params: Record<string, unknown>): { ok: true; ifRev?: number } | { ok: false } {
  const raw = params.ifRev;
  if (raw === undefined) return { ok: true };
  const n = typeof raw === 'string' && /^\d{1,15}$/.test(raw) ? Number(raw) : raw;
  return typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 ? { ok: true, ifRev: n } : { ok: false };
}

/** `validateOnly` of the request: absent / false, or true (also as text from a query string); null when malformed. */
export function validateOnlyParam (params: Record<string, unknown>): boolean | null {
  return booleanParam(params.validateOnly);
}

/** `force` of a removal (`?force=true`): absent / false, or true; null when malformed. */
export function forceParam (params: Record<string, unknown>): boolean | null {
  return booleanParam(params.force);
}

/** `clearSecrets` of a write of a destination key (body, or `?clearSecrets=true` on a removal): absent / false, or true; null when malformed. */
export function clearSecretsParam (params: Record<string, unknown>): boolean | null {
  return booleanParam(params.clearSecrets);
}

function booleanParam (raw: unknown): boolean | null {
  if (raw === undefined || raw === false || raw === 'false') return false;
  if (raw === true || raw === 'true') return true;
  return null;
}

/**
 * The removal of the row of a key the boot checks require
 * (`BOOT_REQUIRED_KEYS`), not forced: 409 `core-config-boot-required`. The
 * cores whose files lack the line lose the value at once (their sign-ins,
 * password resets or service information may break); `force: true` removes
 * it anyway.
 */
export function bootRequiredRefusal (key: string, bootRequired: readonly string[], force: boolean, hasRow: boolean) {
  if (force || !hasRow || !bootRequired.includes(key)) return null;
  return new APIError('core-config-boot-required',
    `"${key}" is required at boot: removing its row leaves the cores whose configuration files lack the line without a value at once, ` +
    'and their sign-ins, password resets or service information may break. Repeat with `force=true` to remove it anyway.',
    { httpStatus: 409, data: { key } });
}

/**
 * The 400 of a value its key refuses (`valueErrors`): the schema's errors, or
 * the reason of the key's own value check in the message itself.
 */
export function valueRefusal (key: string, valueErrors: unknown[], def?: KeyDef | null) {
  // A secret: the places refused only (a validator's message may quote the
  // value), cut at the first name the schema does not declare (a typed one).
  if (secretOf(def) != null) {
    const paths = secretErrorPaths(def, valueErrors);
    return errors.invalidParametersFormat(`The value of "${key}" does not match its schema (a secret: the value is not quoted).`, { key, secret: true, paths });
  }
  const refused = valueErrors.length === 1 ? valueErrors[0] as { code?: unknown; message?: unknown } : null;
  const message = refused?.code === 'VALUE_REFUSED' && typeof refused.message === 'string'
    ? `The value of "${key}" is refused: ${refused.message.replace(/\.$/, '')}.`
    : `The value of "${key}" does not match its schema.`;
  return errors.invalidParametersFormat(message, { key, errors: valueErrors });
}

/**
 * The refusals of a secret write through this core, or null: this core takes
 * no secret from the store (403 `platform-config-secrets-off`), or it has no
 * key to seal one of `family` (409 `platform-config-key-root-unset`,
 * `core-secrets-key-missing`).
 */
export function secretWriteRefusal (config: ConfigReader & { getLocal?: (key: string) => unknown }, family: Family, key: string, def: KeyDef) {
  if (secretOf(def) == null) return null;
  if (!configStoreSettings(config).secrets) {
    return new APIError('platform-config-secrets-off',
      `This core takes no secret from the platform store (platform.configStore.secrets: false): "${key}" is not written through it. Write it through another core, or set it in this core's files.`,
      { httpStatus: 403, data: { key } });
  }
  const sealing = sealingKey(family, config);
  if ('problem' in sealing) return new APIError(sealing.problem.id, sealing.problem.message, { httpStatus: 409, data: { key } });
  return null;
}

/** The refusal of a SecretKeyError thrown by a write (the key went missing between the check and the write). */
export function secretKeyRefusal (err: SecretKeyError, key: string) {
  return new APIError(err.problem.id, err.problem.message, { httpStatus: 409, data: { key } });
}

/**
 * One secret key as this core sees it: never a value. `set` (a row exists),
 * its `fingerprint`, whether this core holds the key that opens it
 * (`opensHere`), why it is not applied here (`notApplied`, `notAppliedReason`),
 * what this core reads (`effective`: `set`, `fingerprint`, `source`), the
 * value of this core's files (`local`, by fingerprint; absent when only the
 * shipped defaults give one, or an empty one: `localSecretValue`), the
 * destination keys.
 */
export function secretEntryView (config: ConfigReader & Pick<LocalConfig, 'getLocal' | 'getScopeAndValue'>, family: Family, key: string, def: KeyDef,
  entry: Entry | null, notApplied: NotApplied | null, base: Record<string, unknown>,
  inherited?: { source: string; row: Entry } | null): Record<string, unknown> {
  const loadable = entry != null && isSealed(entry.value);
  const applied = loadable && notApplied == null;
  const localValue = localSecretValue(config, key);
  // The files' value by a fingerprint comparable with the row in effect: under the key of
  // the platform family when this core reads an inherited platform row, else of `family`;
  // under the key that sealed that row when this core holds it (the previous root during a change).
  const compared = !applied && inherited != null ? inherited.row.value : entry?.value;
  const local = localSecretView(!applied && inherited != null ? 'platform' : family, config, key, localValue,
    isSealed(compared) ? compared.kc : undefined);
  const out: Record<string, unknown> = { ...base, secret: true, set: entry != null, boundTo: [...(secretOf(def)?.boundTo ?? [])] };
  if (applied) {
    out.effective = { ...secretView(entry.value), source: base.source };
  } else if (inherited != null) {
    out.effective = { ...secretView(inherited.row.value), source: inherited.source };
  } else {
    out.effective = { ...local, source: 'local' };
  }
  if (local.set) out.local = local;
  if (entry != null) {
    out.fingerprint = isSealed(entry.value) ? entry.value.fp : null;
    out.updatedAt = entry.updatedAt;
    out.updatedBy = entry.updatedBy;
    // Under the root in effect, or the previous one while a change of root is in progress.
    out.opensHere = loadable && openingKeys(family, config).some((m) => m.check === (entry.value as { kc: string }).kc);
    if (notApplied != null) {
      out.notApplied = notApplied.detail;
      out.notAppliedReason = notApplied.reason;
    } else if (!loadable) {
      out.notApplied = 'the row does not hold a sealed value: never applied';
      out.notAppliedReason = 'secret-damaged';
    }
  }
  return out;
}

/** A secret row a change of its destination concerns: of the platform, or of this core. */
export type BoundRow = { family: Family; key: string };

/** What the destination guard decided for a write of a destination key. */
export type DestinationGuard = {
  /** 409 `platform-config-secret-bound`, or null. */
  refusal: APIError | null;
  /** The secret rows to remove with the write (`clearSecrets: true`). */
  clear: BoundRow[];
  /** Override rows of other cores bound to the destination: not this core's to remove, they read `secret-destination` there. */
  left: Array<{ coreId: string; key: string }>;
  /** Platform secrets this core will no longer apply (a row of this core moved their destination here only). */
  notApply: string[];
};

const NO_GUARD: DestinationGuard = Object.freeze({ refusal: null, clear: [], left: [], notApply: [] }) as DestinationGuard;

/**
 * The guard of a write of `destKey` (`value`, undefined: its row removed) in
 * `family`, for either family: the secret rows bound to it (`boundSecretKeys`)
 * that exist (the platform row, this core's row) and that this core would no
 * longer apply, because its effective destination changes (read from the
 * store before and after, `readerWith`): 409 `platform-config-secret-bound`
 * unless `clearSecrets`, which removes them in the same call. A platform write
 * that changes or removes the platform row of the destination guards the platform secret
 * row even when this core's own destination stays (it pins the key, or holds
 * its own row): the other cores read the new destination. Override rows
 * of other cores are answered (`left`, in every case), never removed. A row of this core for
 * a destination a platform secret is bound to refuses nothing on account of
 * the platform row: it is answered (`notApply`).
 */
export async function destinationGuard (config: LocalConfig, db: KvStore, family: Family, destKey: string, value: unknown,
  clearSecrets: boolean): Promise<DestinationGuard> {
  const coreId = coreIdOf(config);
  const own = boundSecretKeys(family, destKey);
  const platformBound = family === 'core' ? platformSecretsBoundTo(destKey) : [];
  if (own.length === 0 && platformBound.length === 0) return NO_GUARD;
  const withRows: BoundRow[] = [];
  for (const b of own) {
    const row = b.family === 'platform' ? await getEntry(db, b.key) : await getCoreEntry(db, coreId, b.key);
    if (row != null) withRows.push(b);
  }
  const notApply: string[] = [];
  for (const key of platformBound) if (await getEntry(db, key) != null) notApply.push(key);
  const left: Array<{ coreId: string; key: string }> = [];
  for (const b of own.filter((x) => x.family === 'core' && family === 'platform')) {
    for (const other of await coresWithRows(db)) {
      if (other !== coreId && await getCoreEntry(db, other, b.key) != null) left.push({ coreId: other, key: b.key });
    }
  }
  if (withRows.length === 0 && notApply.length === 0 && left.length === 0) return NO_GUARD;
  const path = configPath(destKey);
  const change = new Map([[destKey, value]]);
  const now = (await readerWith(config, db)).get(path);
  const after = (family === 'platform' ? await readerWith(config, db, change) : await readerWith(config, db, new Map(), change)).get(path);
  const hereMoves = !isDeepStrictEqual(now, after);
  // A platform write that changes or removes the platform row of the destination moves it on every core that
  // reads that row, even when this core's own stays (it holds its own row of the destination, or pins it): the
  // platform secret row is guarded then too.
  const platformRow = family === 'platform' ? await getEntry(db, destKey) : null;
  const platformMoves = platformRow != null && !isDeepStrictEqual(platformRow.value, value);
  const guarded = withRows.filter((b) => hereMoves || (platformMoves && b.family === 'platform'));
  // A platform secret this core stops applying: only when this core's destination moves.
  const notApplyHere = hereMoves ? notApply : [];
  if (guarded.length === 0 || clearSecrets) return { refusal: null, clear: clearSecrets ? guarded : [], left, notApply: notApplyHere };
  const keys = [...new Set(guarded.map((b) => b.key))];
  return {
    refusal: new APIError('platform-config-secret-bound',
      `"${destKey}" says where the stored credential of ${keys.map((k) => '"' + k + '"').join(', ')} is sent: changing it would send that credential elsewhere. ` +
      'Repeat with `clearSecrets: true` (the stored credential is removed in the same call), then set the credential for the new destination.',
      { httpStatus: 409, data: { key: destKey, secrets: keys, ...(left.length > 0 ? { leftSecrets: left } : {}) } }),
    clear: [],
    left,
    notApply: notApplyHere
  };
}

/**
 * Removes the secret rows a change of their destination cleared
 * (`clearSecrets`). A removal that fails is answered (`notCleared`): the row
 * stays, sealed for the former destination, so it is not applied
 * (`secret-destination`), but the caller asked for its removal. `rev`: the
 * revision after the last removal (0: none).
 */
export async function clearBoundSecrets (config: LocalConfig, db: KvStore, rows: BoundRow[], by: UpdatedBy,
  onError: (key: string, err: Error) => void): Promise<{ cleared: string[]; notCleared: string[]; rev: number }> {
  const coreId = coreIdOf(config);
  const cleared = new Set<string>();
  const notCleared = new Set<string>();
  let rev = 0;
  for (const b of rows) {
    try {
      const removed = b.family === 'platform'
        ? await unsetEntry(db, b.key, by, writeOptionsFor(config))
        : await unsetCoreEntry(db, coreId, b.key, by, writeOptionsFor(config));
      rev = Math.max(rev, removed.rev);
      if (removed.before != null) cleared.add(b.key);
    } catch (err) {
      notCleared.add(b.key);
      onError(b.key, err as Error);
    }
  }
  return { cleared: [...cleared], notCleared: [...notCleared], rev };
}

/** The fields of the audit record and of the answer for the secrets a change of their destination removed, failed to, left or will not apply. */
export function clearedFields (done: { cleared: string[]; notCleared: string[]; rev: number }, guard: Pick<DestinationGuard, 'left' | 'notApply'> = NO_GUARD):
{ record: Record<string, unknown>; answer: Record<string, unknown>; rev: number } {
  const record: Record<string, unknown> = {};
  const answer: Record<string, unknown> = {};
  if (done.cleared.length > 0) { record.clearSecrets = done.cleared; answer.clearedSecrets = done.cleared; }
  if (done.notCleared.length > 0) { record.notClearedSecrets = done.notCleared; answer.notClearedSecrets = done.notCleared; }
  if (guard.left.length > 0) { record.leftSecrets = guard.left; answer.leftSecrets = guard.left; }
  if (guard.notApply.length > 0) { record.notAppliedSecrets = guard.notApply; answer.wouldNotApplySecrets = guard.notApply; }
  return { record, answer, rev: done.rev };
}

/** What a dry run answers of the guard (nothing written). */
export function guardDryRun (guard: DestinationGuard): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (guard.clear.length > 0) out.wouldClearSecrets = [...new Set(guard.clear.map((b) => b.key))];
  if (guard.notApply.length > 0) out.wouldNotApplySecrets = guard.notApply;
  if (guard.left.length > 0) out.leftSecrets = guard.left;
  return out;
}

/** The refusal of parameters other than `allowed`, or null. */
export function extraParams (params: Record<string, unknown>, allowed: string[]) {
  const extra = Object.keys(params).filter((k) => !allowed.includes(k));
  return extra.length > 0 ? errors.invalidParametersFormat('Unknown parameter(s): ' + extra.join(', ') + '.', { parameters: extra }) : null;
}

export function revMoved (err: RevisionMovedError) {
  return new APIError('platform-config-rev-moved',
    `The platform configuration changed since the revision given (now ${err.rev}): read it again, then repeat the request.`,
    { httpStatus: 409, data: { rev: err.rev } });
}

/** The options of a write: `ifRev`, and the keyed fingerprint of a sensitive value for the history (as the audit shows it). */
export function writeOptionsFor (config: ConfigReader, ifRev?: number): WriteOptions {
  return {
    ifRev,
    fingerprint: (key, value) => {
      const fpKey = fingerprintKey(config.get('auth:filesReadTokenSecret'));
      return fpKey != null ? fingerprint(fpKey, key, value) : null;
    }
  };
}

/** Who writes, as a row records it. */
export function updatedByOf (config: ConfigReader, subject: AdminSubject | undefined): UpdatedBy {
  const coreId = coreIdOf(config);
  if (subject?.kind === 'session') return { kind: 'session', userId: subject.userId, coreId };
  if (subject?.kind === 'setup') return { kind: 'setup', coreId };
  if (subject == null || subject.kind === 'key' || subject.kind === 'peer') return { kind: 'admin-key', coreId };
  // A kind of subject no write of the store is open to: never recorded as the admin key.
  throw new Error('updatedByOf: no writer for a subject of kind ' + JSON.stringify(subject.kind));
}

/** Whether a write of a key of `def` needs a second factor that `subject` did not give recently. */
export function stepUpMissing (config: ConfigReader, def: KeyDef, subject: AdminSubject | undefined): boolean {
  return (def.sensitive || def.stepUp === true) && isStepUpMissing(subject, config);
}

/**
 * What an audit record shows of a value: itself, or for a sensitive key a
 * keyed fingerprint (as the effective configuration does), and nothing but
 * its presence when there is no key to compute one with.
 */
export function auditValue (config: ConfigReader, key: string, def: KeyDef, entry: Entry | null): unknown {
  if (entry == null) return null;
  // A sealed value (a secret): its fingerprint, never the envelope.
  if (isSealed(entry.value)) return secretView(entry.value);
  if (!def.sensitive) return entry.value;
  const fpKey = fingerprintKey(config.get('auth:filesReadTokenSecret'));
  return fpKey != null ? { set: true, fingerprint: fingerprint(fpKey, key, entry.value) } : { set: true };
}

/** The audit record of a write of one key (`extra`: more fields, e.g. the core whose row it is). */
export function recordAct (config: ConfigReader, context: ConfigMethodContext, key: string, def: KeyDef, before: Entry | null, after: Entry | null,
  extra: Record<string, unknown> = {}): void {
  const base = (context.auditIntegrityPayload != null && typeof context.auditIntegrityPayload === 'object')
    ? context.auditIntegrityPayload as Record<string, unknown>
    : {};
  context.auditIntegrityPayload = {
    ...base,
    ...extra,
    ...(secretOf(def) != null || isSealed(before?.value) || isSealed(after?.value) ? { secret: true } : {}),
    key,
    before: auditValue(config, key, def, before),
    after: auditValue(config, key, def, after),
    // Two seals of one value differ by their nonce: compared by fingerprint.
    changed: !sameShown(before?.value, after?.value)
  };
}
