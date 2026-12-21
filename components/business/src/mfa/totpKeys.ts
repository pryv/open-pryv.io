/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { getConfig } from '@pryv/boiler';
import { KEY_BYTES } from '../acme/AtRestEncryption.ts';
import { purposeKey } from '../keys/keyRoot.ts';

const TOTP_KEY_PURPOSE = 'mfa-totp-secrets-v1';
/** The setting of the key in effect, and of the former key during a re-key (`bin/keys.js rekey-envelopes`). */
const TOTP_KEY_SETTING = 'services.mfa.methods.totp.secretsKey';
const TOTP_KEY_PREVIOUS_SETTING = 'services.mfa.methods.totp.secretsKeyPrevious';

type TotpCfg = { secretsKey?: string; secretsKeyPrevious?: string; [k: string]: unknown };

/**
 * Resolve the 32-byte key that encrypts TOTP secrets at rest, in this order:
 *   1. `services.mfa.methods.totp.secretsKey` (base64 32-byte) when set; one
 *      that does not decode to 32 bytes throws;
 *   2. else HKDF-derive from the platform key root (`auth.keyRoot`, else
 *      `auth.adminAccessKey`; purpose-labeled, the same precedent as
 *      Platform's per-purpose at-rest keys);
 *   3. else null: the caller refuses TOTP enrolment (fail closed), never
 *      breaking login for users who are not enrolled.
 *
 * Every write uses this key. Changing the key root invalidates derived TOTP
 * secrets (users fall back to recovery codes and re-enrol): a core whose root
 * is not the platform's refuses to start (`../keys/keyRootGuard.ts`). With
 * `auth.keyRoot` set, `auth.adminAccessKey` rotates freely. A key of its own
 * is moved without loss by `bin/keys.js rekey-envelopes` (`resolveTotpKeys`).
 */
async function resolveTotpKey (totpCfg: TotpCfg | null | undefined): Promise<Buffer | null> {
  const secretsKey = totpCfg?.secretsKey;
  if (typeof secretsKey === 'string' && secretsKey.length > 0) {
    const buf = Buffer.from(secretsKey, 'base64');
    if (buf.length !== KEY_BYTES) {
      throw new Error(`${TOTP_KEY_SETTING} must decode to ${KEY_BYTES} bytes (base64), got ${buf.length}`);
    }
    return buf;
  }
  return purposeKey(await getConfig(), TOTP_KEY_PURPOSE);
}

/**
 * `services.mfa.methods.totp.secretsKeyPrevious` (base64 32-byte), the key
 * the TOTP secrets were sealed under before the key in effect, read while a
 * re-key moves them; null when not set. Throws when it does not decode to 32
 * bytes. Never used for a write.
 */
function resolveTotpKeyPrevious (totpCfg: TotpCfg | null | undefined): Buffer | null {
  const previous = totpCfg?.secretsKeyPrevious;
  if (typeof previous !== 'string' || previous.length === 0) return null;
  const buf = Buffer.from(previous, 'base64');
  if (buf.length !== KEY_BYTES) {
    throw new Error(`${TOTP_KEY_PREVIOUS_SETTING} must decode to ${KEY_BYTES} bytes (base64), got ${buf.length}`);
  }
  return buf;
}

/** The key in effect (every write) and the previous one (reads only, null when not set). */
async function resolveTotpKeys (totpCfg: TotpCfg | null | undefined): Promise<{ current: Buffer | null; previous: Buffer | null }> {
  return { current: await resolveTotpKey(totpCfg), previous: resolveTotpKeyPrevious(totpCfg) };
}

export { resolveTotpKey, resolveTotpKeyPrevious, resolveTotpKeys, TOTP_KEY_PURPOSE, TOTP_KEY_SETTING, TOTP_KEY_PREVIOUS_SETTING };
