/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import crypto from 'node:crypto';
/**
 * At-rest encryption helper for PlatformDB-stored secrets: TLS certificate
 * and ACME account private keys (CertRenewer), observability secrets
 * (Platform).
 *
 * Problem: rqlite-replicated snapshots carry every row of the keyValue
 * table. If a cert's keyPem sits there in plaintext, any node that can
 * read the snapshot (or any off-host backup of it) yields the private
 * key. Platform-wide secrets such as adminAccessKey and
 * filesReadTokenSecret avoid this by living in YAML, not PlatformDB.
 * Auto-renewed certs NEED to replicate, so we keep them in PlatformDB
 * but encrypt the sensitive bits at rest.
 *
 * Model:
 *   - The encryption key is 32 bytes. `deriveKey()` derives one via
 *     HKDF-SHA256 from source material and a `purpose` label, so one
 *     source can feed several independent keys.
 *   - The caller chooses the source and purpose: CertRenewer derives from
 *     `letsEncrypt.atRestKey` (its version-1 envelopes use that key as
 *     is), Platform derives from the key root (`auth.keyRoot`, else
 *     `auth.adminAccessKey`) per observability setting.
 *   - AES-256-GCM for the actual encryption. Fixed 1-byte envelope
 *     version prefix so we can rev the format later.
 *
 * Wire format (base64 of the concatenated buffer):
 *   version:  1 byte   (1 or 2, both read; WRITE_VERSION is written)
 *   iv:       12 bytes (GCM nonce; fresh per encrypt)
 *   tag:      16 bytes (GCM auth tag)
 *   ct:       N bytes  (ciphertext of the plaintext)
 *
 * Version 2 authenticates a context with the ciphertext: AAD =
 * 'pryv-at-rest-v2' | 0x00 | context, where the caller names the row that
 * holds the envelope (the purpose is in the key). An envelope moved to
 * another row of the same purpose then fails to decrypt. Version 1 (no
 * authenticated data) decrypts with any context. The tag length is pinned
 * to 16 bytes on both sides.
 *
 * Several rows are shared by every core of a platform, and a core before
 * 2.0.0-rc.86 reads version 1 only. 2.0.0-rc.86 reads both and still wrote
 * version 1; from the release after 2.0.0-rc.87 version 2 is written, so
 * every core of a platform must run 2.0.0-rc.86 or later first. Version 1
 * envelopes already stored stay readable, and are rewritten in version 2
 * when their row is written again.
 */

const ENVELOPE_VERSION = 2;
const LEGACY_ENVELOPE_VERSION = 1;
/** The version `encrypt` writes when none is given. */
const WRITE_VERSION = ENVELOPE_VERSION;
const AAD_LABEL = 'pryv-at-rest-v2';
const KEY_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;
/** The `code` of the error `decrypt` throws when the key (or the context) does not open the envelope. */
const AUTH_FAILED = 'AT_REST_AUTH_FAILED';

function aadOf (context: string): Buffer {
  return Buffer.concat([Buffer.from(AAD_LABEL, 'utf8'), Buffer.from([0]), Buffer.from(context, 'utf8')]);
}

/**
 * Derive a 32-byte AES key from arbitrary source material + a purpose
 * label. The purpose lets one source key feed multiple independent
 * keys (e.g. one for TLS certs, one per observability secret).
 *
 * Throws when source or purpose is empty.
 *
 * @param source        - source material (e.g. the configured `letsEncrypt.atRestKey`)
 * @param purpose       - label, e.g. 'pryv-at-rest-tls-v1'
 * @param [salt]        - optional salt; default: empty (acceptable because source has entropy)
 */
function deriveKey (source: string | Buffer, purpose: string, salt: Buffer = Buffer.alloc(0)): Buffer {
  if (source == null || (Buffer.isBuffer(source) && source.length === 0) ||
      (typeof source === 'string' && source.length === 0)) {
    throw new Error('AtRestEncryption.deriveKey: source is required');
  }
  if (typeof purpose !== 'string' || purpose.length === 0) {
    throw new Error('AtRestEncryption.deriveKey: purpose label is required');
  }
  const ikm = Buffer.isBuffer(source) ? source : Buffer.from(source, 'utf8');
  const info = Buffer.from(purpose, 'utf8');
  return Buffer.from(crypto.hkdfSync('sha256', ikm, salt, info, KEY_BYTES));
}

/**
 * Encrypt a plaintext string or Buffer with a 32-byte key. Returns a
 * base64-encoded envelope safe to store in a JSON field. Throws on a
 * missing plaintext, a wrong-size key or an unsupported version.
 *
 * @param key - 32 bytes
 * @param context - the row that holds the envelope (authenticated in version 2, not stored; ignored in version 1)
 * @param version - envelope version to write (default WRITE_VERSION)
 */
function encrypt (plaintext: string | Buffer, key: Buffer, context: string = '', version: number = WRITE_VERSION): string {
  if (plaintext == null) {
    throw new Error('AtRestEncryption.encrypt: plaintext is required');
  }
  if (!Buffer.isBuffer(key) || key.length !== KEY_BYTES) {
    throw new Error(`AtRestEncryption.encrypt: key must be a ${KEY_BYTES}-byte Buffer`);
  }
  if (version !== ENVELOPE_VERSION && version !== LEGACY_ENVELOPE_VERSION) {
    throw new Error(`AtRestEncryption.encrypt: unsupported envelope version ${version}`);
  }
  const ptBuf = Buffer.isBuffer(plaintext) ? plaintext : Buffer.from(plaintext, 'utf8');
  const iv = crypto.randomBytes(IV_BYTES);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv, { authTagLength: TAG_BYTES });
  if (version === ENVELOPE_VERSION) cipher.setAAD(aadOf(context));
  const ct = Buffer.concat([cipher.update(ptBuf), cipher.final()]);
  const tag = cipher.getAuthTag();
  const envelope = Buffer.concat([Buffer.from([version]), iv, tag, ct]);
  return envelope.toString('base64');
}

/** The version byte of an envelope (1 or 2); throws on anything else. */
function envelopeVersion (encoded: string): number {
  if (typeof encoded !== 'string' || encoded.length === 0) {
    throw new Error('AtRestEncryption.envelopeVersion: encoded is required');
  }
  const version = Buffer.from(encoded, 'base64')[0];
  if (version !== ENVELOPE_VERSION && version !== LEGACY_ENVELOPE_VERSION) {
    throw new Error(`AtRestEncryption: unsupported envelope version ${version} (this binary understands ${LEGACY_ENVELOPE_VERSION} and ${ENVELOPE_VERSION})`);
  }
  return version;
}

/**
 * Decrypt a base64 envelope produced by encrypt(). Throws on tamper,
 * wrong key, another context, or unknown envelope version.
 *
 * @param key - 32 bytes
 * @param context - the row that holds the envelope (as given to encrypt; ignored for a version-1 envelope)
 */
function decrypt (encoded: string, key: Buffer, context: string = ''): Buffer {
  if (typeof encoded !== 'string' || encoded.length === 0) {
    throw new Error('AtRestEncryption.decrypt: encoded is required');
  }
  if (!Buffer.isBuffer(key) || key.length !== KEY_BYTES) {
    throw new Error(`AtRestEncryption.decrypt: key must be a ${KEY_BYTES}-byte Buffer`);
  }
  let envelope: Buffer;
  try { envelope = Buffer.from(encoded, 'base64'); } catch {
    throw new Error('AtRestEncryption.decrypt: invalid base64');
  }
  const minSize = 1 + IV_BYTES + TAG_BYTES;
  if (envelope.length < minSize) {
    throw new Error(`AtRestEncryption.decrypt: envelope too small (${envelope.length} bytes)`);
  }
  const version = envelope[0];
  if (version !== ENVELOPE_VERSION && version !== LEGACY_ENVELOPE_VERSION) {
    throw new Error(`AtRestEncryption.decrypt: unsupported envelope version ${version} (this binary understands ${LEGACY_ENVELOPE_VERSION} and ${ENVELOPE_VERSION})`);
  }
  let off = 1;
  const iv = envelope.subarray(off, off += IV_BYTES);
  const tag = envelope.subarray(off, off += TAG_BYTES);
  const ct = envelope.subarray(off);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv, { authTagLength: TAG_BYTES });
  if (version === ENVELOPE_VERSION) decipher.setAAD(aadOf(context));
  decipher.setAuthTag(tag);
  try {
    return Buffer.concat([decipher.update(ct), decipher.final()]);
  } catch {
    throw Object.assign(new Error('AtRestEncryption.decrypt: authentication failed: wrong key or tampered envelope'), { code: AUTH_FAILED });
  }
}

/**
 * Convenience: encrypt a JS object as JSON and return the envelope.
 */
function encryptJson (obj: unknown, key: Buffer, context: string = '', version: number = WRITE_VERSION): string {
  return encrypt(JSON.stringify(obj), key, context, version);
}

/**
 * Convenience: decrypt and JSON.parse. Throws if the plaintext isn't valid JSON.
 */
function decryptJson (encoded: string, key: Buffer, context: string = ''): unknown {
  const pt = decrypt(encoded, key, context);
  try { return JSON.parse(pt.toString('utf8')); } catch {
    throw new Error('AtRestEncryption.decryptJson: decrypted payload is not valid JSON');
  }
}

export { AUTH_FAILED, ENVELOPE_VERSION, LEGACY_ENVELOPE_VERSION, WRITE_VERSION, KEY_BYTES, deriveKey, encrypt, decrypt, encryptJson, decryptJson, envelopeVersion };
