/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { isDeepStrictEqual } from 'node:util';
import type { AdminSubject } from 'middleware/src/adminAuth.ts';
import { RevisionMovedError } from 'business/src/platformConfig/index.ts';
import type { Entry, KeyDef, UpdatedBy, WriteOptions } from 'business/src/platformConfig/index.ts';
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
export function valueRefusal (key: string, valueErrors: unknown[]) {
  const refused = valueErrors.length === 1 ? valueErrors[0] as { code?: unknown; message?: unknown } : null;
  const message = refused?.code === 'VALUE_REFUSED' && typeof refused.message === 'string'
    ? `The value of "${key}" is refused: ${refused.message.replace(/\.$/, '')}.`
    : `The value of "${key}" does not match its schema.`;
  return errors.invalidParametersFormat(message, { key, errors: valueErrors });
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
  return { kind: subject?.kind === 'setup' ? 'setup' : 'admin-key', coreId };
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
    key,
    before: auditValue(config, key, def, before),
    after: auditValue(config, key, def, after),
    changed: !isDeepStrictEqual(before?.value, after?.value)
  };
}
