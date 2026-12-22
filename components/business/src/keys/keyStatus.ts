/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * Where each derived key of this configuration comes from, and the pin of the
 * purposes whose data cannot be re-keyed (`bin/keys.js status` and `pin`).
 *
 * A pin freezes a purpose: its dedicated setting is set to the key the root
 * in effect derives for it today (base64 of HKDF(root, label)). The resolvers
 * use a dedicated key as is, so the pinned key is the same key, byte for byte:
 * the same erasure ledger `keyId`, the same TOTP and identity envelopes. Once
 * pinned, a later change of the root no longer moves it.
 *
 * Nothing here returns a key value except `pinSettings`, whose result is
 * written to a file by its caller, never printed.
 */

import { timingSafeEqual } from 'node:crypto';
import { readKeyRoot, readKeyRootPrevious, deriveFromRoot, keyRootCheck } from './keyRoot.ts';
import type { KeyRootSource } from './keyRoot.ts';
import { TOTP_KEY_PURPOSE } from '../mfa/totpKeys.ts';
import { IDENTITY_KEY_PURPOSE } from '../autoDeletion/state.ts';
import { LEDGER_KEY_PURPOSE, ledgerKey } from '../erasureLedger/index.ts';
import { explicitKeyBytes } from '../erasureLedger/config.ts';
import { resolveTokenProtection } from '../accesses/tokenProtection.ts';
import type { ConfigLike } from '@pryv/boiler';

type ConfigReader = { get: (key: string) => unknown };

/** `dedicated`: the purpose's own setting; `keyRoot` / `adminAccessKey`: derived from that root. */
export type PurposeSource = 'dedicated' | KeyRootSource | 'none';

export type PurposeStatus = {
  id: string;
  title: string;
  /** The purpose's own setting, null when it has none. */
  setting: string | null;
  source: PurposeSource;
  /** The setting the key comes from (the dedicated one, or the root's). */
  from: string | null;
  /** Whether `pin` can freeze it. */
  pinnable: boolean;
  /** A dedicated key equal to the key the root in effect derives for it (null: no root to compare with). */
  pinned?: boolean | null;
  /**
   * A dedicated key compared with both roots: equal to the key the root in
   * effect derives (`root`), the one `auth.keyRootPrevious` derives
   * (`previous-root`), or neither (`independent`); null: not readable.
   */
  pinnedTo?: PinnedTo | null;
  /** The key id stored with the rows of this purpose (never the key). */
  keyId?: string | null;
  note?: string;
};

export type PinnedTo = 'root' | 'previous-root' | 'independent';

export type KeysStatus = {
  root: { source: KeyRootSource | null; setting: string | null; check: string | null };
  /** `auth.keyRootPrevious`: whether it is set, and its check value (not a key). */
  previousRoot: { set: boolean; check: string | null };
  purposes: PurposeStatus[];
};

/** The purposes `pin` freezes. */
export const PINNABLE = {
  totp: { setting: 'services.mfa.methods.totp.secretsKey', label: TOTP_KEY_PURPOSE, title: 'TOTP secrets' },
  'transfer-identity': { setting: 'account.autoDeletion.transfer.identitySecretsKey', label: IDENTITY_KEY_PURPOSE, title: 'account-transfer identities' },
  'erasure-ledger': { setting: 'accountErasure.ledger.hmacKey', label: LEDGER_KEY_PURPOSE, title: 'erasure ledger and account-name hashes' }
} as const;
export type PinnableId = keyof typeof PINNABLE;
export const PINNABLE_IDS = Object.keys(PINNABLE) as PinnableId[];
/**
 * What `pin` freezes unless told otherwise: all three. Pinning the identity
 * key moves the key new transfer links are made with, but the links mailed
 * before still verify on the cores of this release (under the key the root
 * derives, while the identity key equals it: see the API server's
 * `transferLinkKeys`).
 */
export const DEFAULT_PIN_IDS: PinnableId[] = [...PINNABLE_IDS];

/** What moves a stored root-only purpose to a new key root (a change of root). */
const MOVED_BY_SECRETS_REKEY = 'read under auth.keyRootPrevious too while it is set; moved to a new key root by ' +
  '`node bin/platform-config.js secrets rekey --from-key-root-previous` once every core runs it';

/** The root-only purposes: no dedicated setting, derived from the root in effect. */
const ROOT_ONLY: Array<{ id: string; title: string; note?: string }> = [
  { id: 'store-key-hashes', title: 'store-key hashes (password and reset budgets, email challenges, verification codes)', note: 'nothing stored to move: the budgets and codes start again under a new root' },
  { id: 'observability', title: 'observability credentials (OTLP headers)', note: MOVED_BY_SECRETS_REKEY },
  { id: 'sms-destinations', title: 'SMS destination counters', note: 'nothing stored to move: the counters start again under a new root' },
  { id: 'platform-config-secrets', title: 'secrets of the platform configuration in the platform store', note: MOVED_BY_SECRETS_REKEY },
  { id: 'boot-cache', title: 'mac of the platform configuration boot cache', note: 'a file signed under auth.keyRootPrevious is accepted while it is set, and signed again at the next load' }
];

const ROOT_SETTING: Record<KeyRootSource, string> = { keyRoot: 'auth.keyRoot', adminAccessKey: 'auth.adminAccessKey' };

function dotted (config: ConfigReader, setting: string): unknown {
  return config.get(setting.replace(/\./g, ':'));
}

/**
 * Whether the resolver of a purpose uses its dedicated setting, as the
 * resolver decides it: the TOTP and identity resolvers take a non-empty
 * string only (anything else falls back to the root); the token and ledger
 * resolvers take any non-empty value (and refuse one that is not a key).
 */
function isSet (value: unknown, id?: string): boolean {
  if (id === 'totp' || id === 'transfer-identity') return typeof value === 'string' && value.length > 0;
  return value != null && value !== '';
}

/** The bytes of a dedicated key as its resolver reads them, or null when not usable. */
function dedicatedBytes (id: PinnableId, value: unknown): Buffer | null {
  if (typeof value !== 'string') return null;
  if (id === 'erasure-ledger') return explicitKeyBytes(value);
  const buf = Buffer.from(value, 'base64');
  return buf.length === 32 ? buf : null;
}

function safely<T> (fn: () => T): T | null {
  try { return fn(); } catch { return null; }
}

function equalBytes (a: Buffer, b: Buffer): boolean {
  return a.length === b.length && timingSafeEqual(a, b);
}

/** A dedicated key of `id` compared with the keys the two roots derive (null: not readable). */
function pinnedToOf (id: PinnableId, value: unknown, rootIkm: string | null, previousIkm: string | null): PinnedTo | null {
  const bytes = dedicatedBytes(id, value);
  if (bytes == null) return null;
  const { label } = PINNABLE[id];
  if (rootIkm != null && equalBytes(bytes, deriveFromRoot(rootIkm, label))) return 'root';
  if (previousIkm != null && equalBytes(bytes, deriveFromRoot(previousIkm, label))) return 'previous-root';
  return 'independent';
}

/**
 * The pinnable purposes that a configuration under the new root of a change
 * cannot run without: a purpose with no dedicated key (`not-dedicated`: its
 * key would be derived from the new root while its data is under the
 * previous one), or one whose dedicated key is the key `newRootIkm` derives
 * (`pinned-from-new-root`: a pin made after the change). Settings only.
 */
export function changePinProblems (config: ConfigReader, newRootIkm: string): Array<{ id: PinnableId; setting: string; problem: 'not-dedicated' | 'pinned-from-new-root' }> {
  const out: Array<{ id: PinnableId; setting: string; problem: 'not-dedicated' | 'pinned-from-new-root' }> = [];
  for (const id of PINNABLE_IDS) {
    const { setting, label } = PINNABLE[id];
    const value = dotted(config, setting);
    if (!isSet(value, id)) {
      out.push({ id, setting, problem: 'not-dedicated' });
      continue;
    }
    const bytes = dedicatedBytes(id, value);
    if (bytes != null && equalBytes(bytes, deriveFromRoot(newRootIkm, label))) out.push({ id, setting, problem: 'pinned-from-new-root' });
  }
  return out;
}

function previousIkmOf (config: ConfigReader): string | null {
  return safely(() => readKeyRootPrevious(config)?.ikm ?? null);
}

/** Where each derived key comes from. No key value in the result. */
export function describeKeys (config: ConfigReader): KeysStatus {
  const root = readKeyRoot(config);
  const previousIkm = previousIkmOf(config);
  const rootFrom = root == null ? null : ROOT_SETTING[root.source];
  const rootSource: PurposeSource = root == null ? 'none' : root.source;
  const purposes: PurposeStatus[] = [];

  const tokensKey = config.get('auth:accessTokensKey');
  purposes.push({
    id: 'access-tokens',
    title: 'stored access tokens, session ids, access integrity values, sealed credentials',
    setting: 'auth.accessTokensKey',
    source: isSet(tokensKey) ? 'dedicated' : rootSource,
    from: isSet(tokensKey) ? 'auth.accessTokensKey' : rootFrom,
    pinnable: false,
    keyId: safely(() => resolveTokenProtection({ get: (k: string) => config.get(k), has: (k: string) => config.get(k) != null } as ConfigLike).kid),
    note: 'not pinnable (a dedicated key derives other keys): set auth.accessTokensKey and run `bin/access-tokens.js rekey` to take them off the root'
  });

  for (const id of PINNABLE_IDS) {
    const { setting, label, title } = PINNABLE[id];
    const value = dotted(config, setting);
    const dedicated = isSet(value, id);
    const status: PurposeStatus = {
      id,
      title,
      setting,
      source: dedicated ? 'dedicated' : rootSource,
      from: dedicated ? setting : rootFrom,
      pinnable: true
    };
    if (dedicated) {
      const bytes = dedicatedBytes(id, value);
      status.pinned = root == null || bytes == null ? null : timingSafeEqual(bytes, deriveFromRoot(root.ikm, label));
      if (previousIkm != null) status.pinnedTo = pinnedToOf(id, value, root?.ikm ?? null, previousIkm);
    }
    if (id === 'erasure-ledger') status.keyId = safely(() => ledgerKey(config).keyId);
    purposes.push(status);
    if (id === 'transfer-identity') {
      purposes.push({
        id: 'transfer-links',
        title: 'account-transfer claim and decline links',
        setting: null,
        source: dedicated ? 'dedicated' : rootSource,
        from: dedicated ? setting : rootFrom,
        pinnable: false,
        note: 'derived from the identity key when it is set, else from the root: new links are made with that key; while the identity key is pinned, links made under the key the root derives still verify (mailed before the pin) once every core runs this release; an identity key of its own (not a pin) takes those links off the root'
      });
    }
  }

  for (const { id, title, note } of ROOT_ONLY) {
    const p: PurposeStatus = { id, title, setting: null, source: rootSource, from: rootFrom, pinnable: false };
    if (note != null) p.note = note;
    purposes.push(p);
  }
  return {
    root: { source: root?.source ?? null, setting: rootFrom, check: root == null ? null : keyRootCheck(root.ikm) },
    previousRoot: { set: previousIkm != null, check: previousIkm == null ? null : keyRootCheck(previousIkm) },
    purposes
  };
}

export type PinSetting = { id: PinnableId; setting: string; value: string };

/**
 * The dedicated settings that freeze `ids` at the keys the root in effect
 * derives today; a purpose that already has its dedicated key is skipped (left
 * as it is). Throws without a root. `fromPrevious`: the keys
 * `auth.keyRootPrevious` derives instead (a pin made during a change of root,
 * for the data written before it). The values are secrets: write them to a
 * protected file, never to the output.
 */
export function pinSettings (config: ConfigReader, ids: PinnableId[] = DEFAULT_PIN_IDS, opts: { fromPrevious?: boolean } = {}): { settings: PinSetting[]; skipped: Array<{ id: PinnableId; setting: string }> } {
  const root = opts.fromPrevious === true ? readKeyRootPrevious(config) : readKeyRoot(config);
  if (root == null) {
    throw new Error(opts.fromPrevious === true
      ? 'auth.keyRootPrevious is not set: nothing to pin from it'
      : 'no key root is set (auth.keyRoot, auth.adminAccessKey): nothing to pin');
  }
  const settings: PinSetting[] = [];
  const skipped: Array<{ id: PinnableId; setting: string }> = [];
  for (const id of ids) {
    const spec = PINNABLE[id];
    if (spec == null) throw new Error('not a purpose that can be pinned: ' + String(id) + ' (one of ' + PINNABLE_IDS.join(', ') + ')');
    if (isSet(dotted(config, spec.setting), id)) {
      skipped.push({ id, setting: spec.setting });
      continue;
    }
    settings.push({ id, setting: spec.setting, value: deriveFromRoot(root.ikm, spec.label).toString('base64') });
  }
  return { settings, skipped };
}

/** The comment line of a pin file naming the root it was made from (its check value: not a key). */
export function pinFileCheckLine (check: string): string {
  return '# Made from the key root whose check value is ' + check + ' (not a key: the platform store row key-root/check records it).';
}

const PIN_FILE_CHECK_RE = /^# Made from the key root whose check value is ([0-9a-f]{16})\b/m;

export type PinFileReport = {
  /** The check value of the root the file was made from, null when the file names none. */
  check: string | null;
  /** That root is the one the platform recorded (null: the row was not read). */
  platformRoot: boolean | null;
  /** That root is the root in effect in this configuration. */
  rootInEffect: boolean;
  /** Only when true: that root is `auth.keyRootPrevious` of this configuration (a pin made with `--from-previous-root`). */
  previousRoot?: true;
  /** Per setting of the file: whether this configuration holds the same value (never the value). */
  settings: Array<{ setting: string; applied: boolean }>;
};

/**
 * What a pin file says against this configuration and the platform row, for
 * `status --pin-file`: whether it was made from the platform's root, and
 * whether its settings are the ones in effect. Returns booleans only.
 */
export function pinFileReport (config: ConfigReader, text: string, fragment: unknown, recordedChecks: string[] | null): PinFileReport {
  const check = PIN_FILE_CHECK_RE.exec(text)?.[1] ?? null;
  const root = readKeyRoot(config);
  const settings: PinFileReport['settings'] = [];
  for (const id of PINNABLE_IDS) {
    const { setting } = PINNABLE[id];
    let node: unknown = fragment;
    for (const part of setting.split('.')) node = node != null && typeof node === 'object' ? (node as Record<string, unknown>)[part] : undefined;
    if (typeof node !== 'string') continue;
    const current = dotted(config, setting);
    settings.push({ setting, applied: typeof current === 'string' && current.trim() === node.trim() });
  }
  const previousIkm = previousIkmOf(config);
  return {
    check,
    platformRoot: check == null || recordedChecks == null ? null : recordedChecks.includes(check),
    rootInEffect: check != null && root != null && keyRootCheck(root.ikm) === check,
    ...(check != null && previousIkm != null && keyRootCheck(previousIkm) === check ? { previousRoot: true as const } : {}),
    settings
  };
}

/** The settings as a nested configuration object (to merge into a core's configuration). */
export function pinFragment (settings: PinSetting[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const { setting, value } of settings) {
    const parts = setting.split('.');
    let node = out;
    for (const part of parts.slice(0, -1)) {
      if (node[part] == null) node[part] = {};
      node = node[part] as Record<string, unknown>;
    }
    node[parts[parts.length - 1]] = value;
  }
  return out;
}
