/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import { encrypt, decrypt } from '../acme/AtRestEncryption.ts';
import { readKeyRoot, readKeyRootPreviousForPlatformRows, deriveFromRoot } from '../keys/keyRoot.ts';
import { stableStringify } from '../effectiveConfig/redact.ts';
import { weakSecretReason } from '../secretValues.ts';

/**
 * Secrets in the platform store (`KeyDef.secret`): a row of such a key holds
 * a sealed object, never the clear value:
 *
 *   { sealed: 'v1', at, enc, kc, fp, dest? }
 *
 * - `enc`: an `AtRestEncryption` version 2 envelope (AES-256-GCM) of
 *   `{ v: <value>, d?: <destination values>, pad }`, padded to a multiple of
 *   256 bytes (the length of a password is not readable from the store), with
 *   the row named in the authenticated data: `platform-config:<key>:<at>` or
 *   `core-config:<coreId>:<key>:<at>`. An envelope moved to another key,
 *   another core, the other family or another time does not open.
 * - `at`: the row's `updatedAt` when it was sealed (a row whose `updatedAt`
 *   differs is refused: the time of a row cannot be swapped under a value;
 *   its `updatedBy` is not authenticated, a writer of the store can change
 *   it, like it can put a whole earlier row back); it lets the boot cache,
 *   which keeps no row metadata, open the value too.
 * - `kc`: 8 hex characters identifying the key that sealed it, so "sealed
 *   under another key" is told apart from a damaged envelope.
 * - `fp`: the fingerprint shown to administrators (8 hex characters of an HMAC
 *   keyed from the sealing key: equal on every core that holds that key, of no
 *   use to a reader of the store alone), checked again when the row is opened.
 * - `dest`: for a key bound to a destination (`boundTo`), 16 hex characters
 *   identifying the destination values sealed beside the secret (`d`): a hint
 *   for the views; a core compares its own destination with `d`.
 *
 * The keys: a platform row is sealed under HKDF(key root,
 * 'platform-config-secret-v1') (every core of a platform holds the same root,
 * keyRootGuard.ts), written only while `auth.keyRoot` is set; a row of one
 * core under HKDF(`core.secretsKey`, 'core-config-secret-v1'), a key only that
 * core holds (the other cores replicate a ciphertext they cannot open). Both
 * are read from this core's own files, never from a row.
 *
 * `seal` and `open` are the only two places where a clear secret and a row
 * meet. No message of this module carries a value.
 */

export type Family = 'platform' | 'core';

export const SEALED_VERSION = 'v1';
export const PLATFORM_SECRET_PURPOSE = 'platform-config-secret-v1';
export const CORE_SECRET_PURPOSE = 'core-config-secret-v1';
/** The shortest `core.secretsKey` a write accepts (used as is, never decoded). */
export const CORE_SECRETS_KEY_MIN_LENGTH = 32;
const CHECK_LABEL = 'pryv-config-secret-check';
const FINGERPRINT_LABEL = 'pryv-config-secret-fingerprint';
const PAD_BLOCK = 256;
/** The largest envelope a sealed object may hold (base64). */
const MAX_ENVELOPE_LENGTH = 96 * 1024;
const HEX8 = /^[0-9a-f]{8}$/;
const HEX16 = /^[0-9a-f]{16}$/;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

export type SealedValue = { sealed: 'v1'; at: number; enc: string; kc: string; fp: string; dest?: string };

/** Why a secret row does not apply on this core. */
export type SecretRefusal = 'secret-key' | 'secret-damaged';

type Reader = { get: (key: string) => unknown; getLocal?: (key: string) => unknown };

/** The key material of a family on this core. */
export type SecretKeyMaterial = { key: Buffer; check: string; fpKey: Buffer };

/** Why this core cannot seal a secret of a family (the API's refusal id and its message). */
export type KeyProblem = { id: 'platform-config-key-root-unset' | 'core-secrets-key-missing'; message: string };

export const KEY_ROOT_UNSET_MESSAGE = 'A secret is written to the platform store only while auth.keyRoot is set on the core that writes it ' +
  '(the key that seals it derives from it): set auth.keyRoot on every core (to the current value of auth.adminAccessKey on an existing platform), restart, then repeat the request.';
export const CORE_SECRETS_KEY_MISSING_MESSAGE = 'This core has no core.secretsKey (a random value of at least ' + CORE_SECRETS_KEY_MIN_LENGTH +
  ' characters in its configuration files, under `core: { secretsKey: ... }`): its own secrets cannot be sealed. Add the line ' +
  '(`node bin/init.js` generates one on a new core; on an existing one, e.g. `openssl rand -base64 48`), restart the core, then repeat the request.';

function readLocal (config: Reader, path: string): unknown {
  return typeof config.getLocal === 'function' ? config.getLocal(path) : config.get(path);
}

function materialOf (ikm: string, purpose: string): SecretKeyMaterial {
  const key = deriveFromRoot(ikm, purpose);
  return {
    key,
    check: createHmac('sha256', key).update(CHECK_LABEL).digest('hex').slice(0, 8),
    fpKey: createHmac('sha256', key).update(FINGERPRINT_LABEL).digest()
  };
}

/** `core.secretsKey` of this core's files, or null when unset (or not a string). */
export function coreSecretsKey (config: Reader): string | null {
  const v = readLocal(config, 'core:secretsKey');
  return typeof v === 'string' && v !== '' ? v : null;
}

/**
 * Problems of `core.secretsKey` (the boot refuses them), when it is set: a
 * string of at least CORE_SECRETS_KEY_MIN_LENGTH characters, not a
 * placeholder (in production not a published value either), distinct from
 * `auth.keyRoot`, `auth.keyRootPrevious` and `auth.adminAccessKey`. No
 * message carries a value.
 */
export function describeCoreSecretsKey (config: Reader, options: { production?: boolean } = {}): { problems: string[]; warnings: string[] } {
  const problems: string[] = [];
  const warnings: string[] = [];
  const v = readLocal(config, 'core:secretsKey');
  if (v == null || v === '') return { problems, warnings };
  if (typeof v !== 'string') {
    problems.push('core.secretsKey must be a string (used as is, never decoded)');
    return { problems, warnings };
  }
  const weak = weakSecretReason(v, { production: options.production === true });
  if (weak != null) problems.push(`core.secretsKey ${weak}: set a random value (e.g. \`openssl rand -base64 48\`)`);
  if (v.length < CORE_SECRETS_KEY_MIN_LENGTH) problems.push(`core.secretsKey is shorter than ${CORE_SECRETS_KEY_MIN_LENGTH} characters: set a random value (e.g. \`openssl rand -base64 48\`)`);
  for (const [name, other] of [['auth.keyRoot', readLocal(config, 'auth:keyRoot')], ['auth.keyRootPrevious', readLocal(config, 'auth:keyRootPrevious')], ['auth.adminAccessKey', readLocal(config, 'auth:adminAccessKey')]] as const) {
    if (typeof other === 'string' && other !== '' && other === v) problems.push(`core.secretsKey must differ from ${name}`);
  }
  return { problems, warnings };
}

/**
 * The key that opens the rows of `family` on this core, or null when there
 * is none: for the platform the key root in effect (`auth.keyRoot`, else the
 * legacy `auth.adminAccessKey`), for this core's rows `core.secretsKey`.
 */
export function openingKey (family: Family, config: Reader): SecretKeyMaterial | null {
  if (family === 'core') {
    // The minimum a write asks: a shorter key opens nothing (the boot refuses it, the tools too).
    const k = coreSecretsKey(config);
    return k == null || k.length < CORE_SECRETS_KEY_MIN_LENGTH ? null : materialOf(k, CORE_SECRET_PURPOSE);
  }
  let root;
  try {
    root = readKeyRoot({ get: (p: string) => readLocal(config, p) });
  } catch {
    return null;
  }
  return root == null ? null : materialOf(root.ikm, PLATFORM_SECRET_PURPOSE);
}

/**
 * The key material of `family` from a key given as text (`ikm`): the key
 * root for the platform rows, a `core.secretsKey` for the rows of a core
 * (null when shorter than CORE_SECRETS_KEY_MIN_LENGTH). For the tools that
 * hold a former key (`bin/platform-config.js secrets rekey`).
 */
export function keyMaterial (family: Family, ikm: string): SecretKeyMaterial | null {
  if (typeof ikm !== 'string' || ikm === '') return null;
  if (family === 'core') return ikm.length < CORE_SECRETS_KEY_MIN_LENGTH ? null : materialOf(ikm, CORE_SECRET_PURPOSE);
  return materialOf(ikm, PLATFORM_SECRET_PURPOSE);
}

/**
 * The keys that may open the rows of `family` on this core, in order:
 * `openingKey`, then for the platform rows the key of the previous root
 * (`auth.keyRootPrevious`, while the platform row records it: a declared
 * change of root in progress), so a row sealed under it still applies until
 * `secrets rekey` seals it again; once the change is finished, no longer.
 * `open` picks by the row's key check (`openWithAny`), never by trial.
 * Sealing always uses the current key (`sealingKey`).
 */
export function openingKeys (family: Family, config: Reader): SecretKeyMaterial[] {
  const k = openingKey(family, config);
  const out = k == null ? [] : [k];
  if (family === 'platform') {
    let previous: { ikm: string } | null = null;
    try {
      previous = readKeyRootPreviousForPlatformRows({ get: (p: string) => readLocal(config, p) });
    } catch {
      previous = null;
    }
    const m = previous == null ? null : keyMaterial('platform', previous.ikm);
    if (m != null && !out.some((o) => o.check === m.check)) out.push(m);
  }
  return out;
}

/** The key of `family` among `materials` whose check is `kc` (a sealed row's), else the first; null when there is none. */
export function materialFor (materials: readonly SecretKeyMaterial[], kc: unknown): SecretKeyMaterial | null {
  return materials.find((m) => m.check === kc) ?? materials[0] ?? null;
}

/**
 * Opens a sealed value with the first of `materials` whose key check is the
 * one it was sealed under (`open` with that key; with none, `open` with the
 * first, or with none at all: `secret-key`). Answers which key opened it.
 */
export function openWithAny (family: Family, coreId: string, key: string, sealed: unknown, rowAt: number | null,
  materials: ReadonlyArray<SecretKeyMaterial | null>): Opened & { material?: SecretKeyMaterial } {
  const keys = materials.filter((m): m is SecretKeyMaterial => m != null);
  const material = materialFor(keys, isSealed(sealed) ? sealed.kc : null);
  const opened = open(family, coreId, key, sealed, rowAt, material);
  return 'refused' in opened || material == null ? opened : { ...opened, material };
}

/**
 * The key that seals a row of `family` written through this core, or why
 * there is none: a platform secret needs `auth.keyRoot` set (not the legacy
 * derivation from the admin key, which is also sent as a credential), a
 * secret of this core needs `core.secretsKey` (at least
 * CORE_SECRETS_KEY_MIN_LENGTH characters).
 */
export function sealingKey (family: Family, config: Reader): { material: SecretKeyMaterial } | { problem: KeyProblem } {
  if (family === 'core') {
    const k = coreSecretsKey(config);
    if (k == null || k.length < CORE_SECRETS_KEY_MIN_LENGTH) return { problem: { id: 'core-secrets-key-missing', message: CORE_SECRETS_KEY_MISSING_MESSAGE } };
    return { material: materialOf(k, CORE_SECRET_PURPOSE) };
  }
  let root;
  try {
    root = readKeyRoot({ get: (p: string) => readLocal(config, p) });
  } catch {
    root = null;
  }
  if (root == null || root.source !== 'keyRoot') return { problem: { id: 'platform-config-key-root-unset', message: KEY_ROOT_UNSET_MESSAGE } };
  return { material: materialOf(root.ikm, PLATFORM_SECRET_PURPOSE) };
}

/** The fingerprint of `value` for `key` under a family's key (8 hex characters). */
export function fingerprintWith (material: SecretKeyMaterial, key: string, value: unknown): string {
  return createHmac('sha256', material.fpKey).update(key + '\n' + stableStringify(value)).digest('hex').slice(0, 8);
}

/** The hint of a destination (16 hex characters). */
function destinationHint (material: SecretKeyMaterial, key: string, dest: unknown): string {
  return createHmac('sha256', material.fpKey).update('dest\n' + key + '\n' + stableStringify(dest)).digest('hex').slice(0, 16);
}

/** The authenticated data naming the row. */
export function sealContext (family: Family, coreId: string, key: string, at: number): string {
  return family === 'platform' ? `platform-config:${key}:${at}` : `core-config:${coreId}:${key}:${at}`;
}

/** Whether `v` is a sealed object of the expected shape (nothing else in it). */
export function isSealed (v: unknown): v is SealedValue {
  if (v == null || typeof v !== 'object' || Array.isArray(v)) return false;
  const o = v as Record<string, unknown>;
  for (const k of Object.keys(o)) if (!['sealed', 'at', 'enc', 'kc', 'fp', 'dest'].includes(k)) return false;
  return o.sealed === SEALED_VERSION && Number.isSafeInteger(o.at) && (o.at as number) >= 0 &&
    typeof o.enc === 'string' && o.enc.length > 0 && o.enc.length <= MAX_ENVELOPE_LENGTH && BASE64.test(o.enc) &&
    typeof o.kc === 'string' && HEX8.test(o.kc) && typeof o.fp === 'string' && HEX8.test(o.fp) &&
    (o.dest === undefined || (typeof o.dest === 'string' && HEX16.test(o.dest)));
}

/**
 * Seals `value` of `key` for a row of `family` (of `coreId` for a row of a
 * core) written at `at`, with the destination values it is bound to
 * (`dest`, undefined: not bound).
 */
export function seal (family: Family, coreId: string, key: string, value: unknown, at: number, material: SecretKeyMaterial, dest?: unknown): SealedValue {
  const body: Record<string, unknown> = { v: value };
  if (dest !== undefined) body.d = dest;
  const bare = Buffer.byteLength(JSON.stringify({ ...body, pad: '' }), 'utf8');
  const pad = ' '.repeat((PAD_BLOCK - bare % PAD_BLOCK) % PAD_BLOCK);
  const plaintext = JSON.stringify({ ...body, pad });
  const out: SealedValue = {
    sealed: SEALED_VERSION,
    at,
    enc: encrypt(plaintext, material.key, sealContext(family, coreId, key, at)),
    kc: material.check,
    fp: fingerprintWith(material, key, value)
  };
  if (dest !== undefined) out.dest = destinationHint(material, key, dest);
  return out;
}

/** What `open` gives: the clear value and the destination sealed beside it, or why not. */
export type Opened = { value: unknown; dest: unknown; hasDest: boolean } | { refused: SecretRefusal; detail: string };

/**
 * Opens a sealed value of `key` of a row of `family` (of `coreId`) with this
 * core's key. `rowAt`: the row's `updatedAt` (null: not known, the boot
 * cache). Never throws; the detail never carries a value.
 */
export function open (family: Family, coreId: string, key: string, sealed: unknown, rowAt: number | null, material: SecretKeyMaterial | null): Opened {
  const owner = family === 'platform' ? 'the key root (auth.keyRoot, else auth.adminAccessKey)' : 'this core\'s core.secretsKey';
  if (!isSealed(sealed)) return { refused: 'secret-damaged', detail: 'not a sealed value: a secret is never applied from a clear value in the store' };
  if (material == null) {
    return { refused: 'secret-key', detail: `this core has no key to open it (${owner} is not set): the local value stays` };
  }
  if (rowAt != null && sealed.at !== rowAt) return { refused: 'secret-damaged', detail: 'the sealed value does not belong to this row (its time differs)' };
  const a = Buffer.from(sealed.kc);
  const b = Buffer.from(material.check);
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    return { refused: 'secret-key', detail: `sealed under another key than ${owner} of this core: set it again through this core, or check that key` };
  }
  let body: unknown;
  try {
    body = JSON.parse(decrypt(sealed.enc, material.key, sealContext(family, coreId, key, sealed.at)).toString('utf8'));
  } catch {
    return { refused: 'secret-damaged', detail: 'the sealed value does not open (damaged, or moved from another row)' };
  }
  if (body == null || typeof body !== 'object' || Array.isArray(body) || !Object.prototype.hasOwnProperty.call(body, 'v')) {
    return { refused: 'secret-damaged', detail: 'the sealed value does not hold a value' };
  }
  const o = body as Record<string, unknown>;
  if (fingerprintWith(material, key, o.v) !== sealed.fp) return { refused: 'secret-damaged', detail: 'its fingerprint does not match the sealed value' };
  const hasDest = Object.prototype.hasOwnProperty.call(o, 'd');
  return { value: o.v, dest: hasDest ? o.d : undefined, hasDest };
}

/** What a view shows of a sealed value (never the value). */
export function secretView (sealed: unknown): { set: true; fingerprint?: string } {
  return isSealed(sealed) ? { set: true, fingerprint: sealed.fp } : { set: true };
}

/**
 * Whether a clear value of a secret key holds no credential: undefined, null,
 * the empty text, or a list or an object whose every leaf is one of these
 * (the shapes of the shipped defaults: `oauth.signingKeys: []`,
 * `oauth.extensionOptions: {}`, `services.email.smtp.auth: { user: '', pass: '' }`, ...).
 */
export function isEmptySecretValue (value: unknown): boolean {
  if (value === undefined || value === null || value === '') return true;
  if (Array.isArray(value)) return value.every(isEmptySecretValue);
  return typeof value === 'object' && Object.values(value as Record<string, unknown>).every(isEmptySecretValue);
}

/**
 * What a view shows of a clear value this core holds (its files): a
 * fingerprint under the family's key, when this core has it; none for an
 * empty value (`isEmptySecretValue`). `kc`: the key
 * check of the sealed row it is shown beside; when this core holds that key
 * (the previous root during a change of the key root), the fingerprint is
 * computed under it, so an equal value shows the row's fingerprint.
 */
export function localSecretView (family: Family, config: Reader, key: string, value: unknown, kc?: unknown): { set: boolean; fingerprint?: string } {
  if (isEmptySecretValue(value)) return { set: false };
  const material = (kc != null ? openingKeys(family, config).find((m) => m.check === kc) : undefined) ?? openingKey(family, config);
  return material == null ? { set: true } : { set: true, fingerprint: fingerprintWith(material, key, value) };
}

/**
 * The other cores whose core-info row publishes `check` (the key check of
 * `core.secretsKey`, `secretsKeyCheck`): they hold the same key as `coreId`.
 */
export function sharedSecretsKeyCores (cores: ReadonlyArray<{ id?: unknown; secretsKeyCheck?: unknown }>, coreId: string, check: string | null | undefined): string[] {
  if (check == null || !HEX8.test(check)) return [];
  return cores.filter((c) => c != null && typeof c.id === 'string' && c.id !== coreId && c.secretsKeyCheck === check).map((c) => c.id as string).sort();
}

/**
 * The destination values of `boundTo`, as `read` gives them (a configuration
 * path reader). A number or a boolean written as text (an environment
 * variable: `"587"`, `"false"`) reads as the number or the boolean a row
 * holds, so the same destination compares equal whichever layer gives it.
 */
export function destinationOf (boundTo: readonly string[], read: (path: string) => unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k of boundTo) {
    const v = read(k.split('.').join(':'));
    out[k] = v === undefined ? null : normalDestinationValue(v);
  }
  return out;
}

function normalDestinationValue (v: unknown): unknown {
  if (typeof v !== 'string') return v;
  if (/^(0|[1-9][0-9]{0,14})$/.test(v)) return Number(v);
  if (v === 'true') return true;
  if (v === 'false') return false;
  return v;
}

/** Whether two destinations are the same (canonical JSON). */
export function sameDestination (a: unknown, b: unknown): boolean {
  return stableStringify(a) === stableStringify(b);
}

/**
 * A sealer for the writes of `family` through this core: `(key, value, at,
 * dest?) => sealed`; throws `SecretKeyError` when this core cannot seal.
 */
export class SecretKeyError extends Error {
  problem: KeyProblem;
  constructor (problem: KeyProblem) {
    super(problem.message);
    this.name = 'SecretKeyError';
    this.problem = problem;
  }
}

export type Sealer = (key: string, value: unknown, at: number, dest?: unknown) => SealedValue;

export function sealerFor (family: Family, coreId: string, config: Reader): Sealer {
  return (key, value, at, dest) => {
    const k = sealingKey(family, config);
    if ('problem' in k) throw new SecretKeyError(k.problem);
    return seal(family, coreId, key, value, at, k.material, dest);
  };
}
