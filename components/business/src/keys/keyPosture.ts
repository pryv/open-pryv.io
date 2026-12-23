/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createHmac } from 'node:crypto';
import { readKeyRoot, readKeyRootPrevious, keyRootCheck, deriveFromRoot } from './keyRoot.ts';
import { envelopeChecksOf } from './envelopeKeys.ts';
import { resolveTokenProtection } from '../accesses/tokenProtection.ts';

/**
 * The key settings of a configuration, as one value: what the boot cache's
 * mark records (`platformConfig/bootCache.ts`, `checked`) after a start whose
 * key-root check matched, and what a start while the platform store does not
 * answer compares with it. Any change of a key setting since that start (the
 * key root, `auth.keyRootPrevious`, the keys of the stored tokens and
 * envelopes, the pinned keys of the transfer identities and the erasure
 * ledger, the core id) gives another value, so that start needs the store.
 *
 * An HMAC under a key derived from the root: it reveals nothing of the
 * settings, and a value written under another root never matches. Null
 * without a usable root (no start without the store then).
 */

type ConfigReader = { get: (key: string) => unknown };

/** The purpose label of the HMAC key, derived from the root. */
export const KEY_POSTURE_PURPOSE = 'boot-cache-key-posture-v1';

/** The settings that are taken as they are (strings), besides the check values. */
const RAW_SETTINGS = ['account:autoDeletion:transfer:identitySecretsKey', 'accountErasure:ledger:hmacKey'];

function canonical (value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value != null && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    return '{' + Object.keys(obj).sort().filter((k) => obj[k] !== undefined).map((k) => JSON.stringify(k) + ':' + canonical(obj[k])).join(',') + '}';
  }
  return JSON.stringify(value) ?? 'null';
}

/** The key posture of `config` (hex), or null without a usable root. Never throws. */
export function keyPostureOf (config: ConfigReader): string | null {
  try {
    const root = readKeyRoot(config);
    if (root == null || root.ikm.includes('REPLACE')) return null;
    const previous = readKeyRootPrevious(config);
    let tokens: string | null;
    try {
      tokens = resolveTokenProtection(config as never).kid;
    } catch {
      tokens = null;
    }
    const raw: Record<string, unknown> = {};
    for (const p of RAW_SETTINGS) {
      const v = config.get(p);
      raw[p] = v == null || v === '' ? null : String(v);
    }
    const id = config.get('core:id');
    const facts = {
      v: 1,
      root: keyRootCheck(root.ikm),
      source: root.source,
      previous: previous == null ? null : keyRootCheck(previous.ikm),
      envelopes: envelopeChecksOf(config),
      tokens,
      raw,
      core: typeof id === 'string' && id !== '' ? id : 'single'
    };
    return createHmac('sha256', deriveFromRoot(root.ikm, KEY_POSTURE_PURPOSE)).update(canonical(facts)).digest('hex');
  } catch {
    return null;
  }
}
