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

type TotpCfg = { secretsKey?: string; [k: string]: unknown };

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
 * Changing the key root invalidates derived TOTP secrets (users fall back to
 * recovery codes and re-enrol): a core whose root is not the platform's
 * refuses to start (`../keys/keyRootGuard.ts`). With `auth.keyRoot` set,
 * `auth.adminAccessKey` rotates freely.
 */
async function resolveTotpKey (totpCfg: TotpCfg | null | undefined): Promise<Buffer | null> {
  const secretsKey = totpCfg?.secretsKey;
  if (typeof secretsKey === 'string' && secretsKey.length > 0) {
    const buf = Buffer.from(secretsKey, 'base64');
    if (buf.length !== KEY_BYTES) {
      throw new Error(`services.mfa.methods.totp.secretsKey must decode to ${KEY_BYTES} bytes (base64), got ${buf.length}`);
    }
    return buf;
  }
  return purposeKey(await getConfig(), TOTP_KEY_PURPOSE);
}

export { resolveTotpKey, TOTP_KEY_PURPOSE };
