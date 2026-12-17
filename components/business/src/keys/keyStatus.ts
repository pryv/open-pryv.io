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
import { readKeyRoot, deriveFromRoot, keyRootCheck } from './keyRoot.ts';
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
  /** The key id stored with the rows of this purpose (never the key). */
  keyId?: string | null;
  note?: string;
};

export type KeysStatus = {
  root: { source: KeyRootSource | null; setting: string | null; check: string | null };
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

/** The root-only purposes: no dedicated setting, derived from the root in effect. */
const ROOT_ONLY: Array<{ id: string; title: string }> = [
  { id: 'store-key-hashes', title: 'store-key hashes (password and reset budgets, email challenges, verification codes)' },
  { id: 'observability', title: 'observability credentials (OTLP headers)' },
  { id: 'sms-destinations', title: 'SMS destination counters' },
  { id: 'platform-config-secrets', title: 'secrets of the platform configuration in the platform store' },
  { id: 'boot-cache', title: 'mac of the platform configuration boot cache' }
];

const ROOT_SETTING: Record<KeyRootSource, string> = { keyRoot: 'auth.keyRoot', adminAccessKey: 'auth.adminAccessKey' };

function dotted (config: ConfigReader, setting: string): unknown {
  return config.get(setting.replace(/\./g, ':'));
}

function isSet (value: unknown): boolean {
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

/** Where each derived key comes from. No key value in the result. */
export function describeKeys (config: ConfigReader): KeysStatus {
  const root = readKeyRoot(config);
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
    const status: PurposeStatus = {
      id,
      title,
      setting,
      source: isSet(value) ? 'dedicated' : rootSource,
      from: isSet(value) ? setting : rootFrom,
      pinnable: true
    };
    if (isSet(value)) {
      const bytes = dedicatedBytes(id, value);
      status.pinned = root == null || bytes == null ? null : timingSafeEqual(bytes, deriveFromRoot(root.ikm, label));
    }
    if (id === 'erasure-ledger') status.keyId = safely(() => ledgerKey(config).keyId);
    purposes.push(status);
    if (id === 'transfer-identity') {
      purposes.push({
        id: 'transfer-links',
        title: 'account-transfer claim and decline links',
        setting: null,
        source: isSet(value) ? 'dedicated' : rootSource,
        from: isSet(value) ? setting : rootFrom,
        pinnable: false,
        note: 'derived from the identity key when it is set, else from the root: pinning the identity key changes them (links mailed before stop verifying until the next reminder)'
      });
    }
  }

  for (const { id, title } of ROOT_ONLY) {
    purposes.push({ id, title, setting: null, source: rootSource, from: rootFrom, pinnable: false });
  }
  return {
    root: { source: root?.source ?? null, setting: rootFrom, check: root == null ? null : keyRootCheck(root.ikm) },
    purposes
  };
}

export type PinSetting = { id: PinnableId; setting: string; value: string };

/**
 * The dedicated settings that freeze `ids` at the keys the root in effect
 * derives today; a purpose that already has its dedicated key is skipped (left
 * as it is). Throws without a root. The values are secrets: write them to a
 * protected file, never to the output.
 */
export function pinSettings (config: ConfigReader, ids: PinnableId[] = PINNABLE_IDS): { settings: PinSetting[]; skipped: Array<{ id: PinnableId; setting: string }> } {
  const root = readKeyRoot(config);
  if (root == null) throw new Error('no key root is set (auth.keyRoot, auth.adminAccessKey): nothing to pin');
  const settings: PinSetting[] = [];
  const skipped: Array<{ id: PinnableId; setting: string }> = [];
  for (const id of ids) {
    const spec = PINNABLE[id];
    if (spec == null) throw new Error('not a purpose that can be pinned: ' + String(id) + ' (one of ' + PINNABLE_IDS.join(', ') + ')');
    if (isSet(dotted(config, spec.setting))) {
      skipped.push({ id, setting: spec.setting });
      continue;
    }
    settings.push({ id, setting: spec.setting, value: deriveFromRoot(root.ikm, spec.label).toString('base64') });
  }
  return { settings, skipped };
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
