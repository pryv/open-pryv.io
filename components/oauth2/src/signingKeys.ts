/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * OAuth2: OpenID Connect signing keys.
 *
 * One set per platform: the sealed platform-store row `oauth.signingKeys`
 * (generated on a core, rotated by the administration acts or
 * `bin/platform-config.js signing-keys`), which replaces a core's file list;
 * or, on a core that pins the key (`platform.configStore.localOnly`) or has
 * no row to apply, the list of its files:
 *
 *   oauth:
 *     signingKeys:
 *       - kid: 2026-10
 *         privateKeyFile: /path/to/key.pem   # or privateKeyPem: "-----BEGIN …"
 *         # alg: RS256                       # optional; RS256 is the only value
 *
 * RS256 only (no algorithm choice, so no algorithm confusion), RSA keys of at
 * least 2048 bits, every key named by a unique `kid` that the id_token header
 * carries. A row holds `privateKeyPem` only (never a file name), with the
 * times of its rotation (`createdAt`, `signingSince`, `signedUntil`, ignored
 * here).
 *
 * Rotation is by ordering: the FIRST entry signs; every entry is published in
 * the JWK Set (served with a 5-minute cache). To rotate: list the new key
 * SECOND and wait at least the cache lifetime (published, not signing), then
 * move it FIRST (it signs), then, once every id_token the old key signed has
 * expired (`oauth:idTokenTTL`), remove the old one. The acts on the row
 * enforce these waits.
 *
 * Read at each use (discovery, JWK Set, signing, the `openid` gate): a new
 * row applies without a restart. No `signingKeys`: OpenID Connect is off on
 * this core (`openid` is refused at /oauth2/authorize, the OpenID Connect
 * discovery document and the JWK Set answer 404; the RFC 8414 document is
 * still served). A malformed file entry throws: the route mount fails the
 * boot (a row is checked at its write and at each load, `signingKeysProblems`).
 *
 * Private keys never leave this module in clear: not logged, sealed in the
 * platform store, and the JWK Set is rebuilt from the public modulus and
 * exponent only.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';

export const SIGNING_ALG = 'RS256' as const;
export const MIN_RSA_BITS = 2048;
const KID_RE = /^[\x21-\x7e]{1,128}$/;

export type SigningKey = {
  kid: string;
  alg: typeof SIGNING_ALG;
  privateKey: crypto.KeyObject;
  /** Public members only: kty, n, e, kid, alg, use. */
  publicJwk: { kty: 'RSA'; n: string; e: string; kid: string; alg: typeof SIGNING_ALG; use: 'sig' };
};

type RawKey = { kid?: unknown; alg?: unknown; privateKeyFile?: unknown; privateKeyPem?: unknown };

type ConfigReader = { get (key: string): unknown };

// One entry: the configuration does not change while a process runs, and a
// test that swaps it simply reloads.
let cached: { fingerprint: string; keys: SigningKey[] } | null = null;

/**
 * The problems of a list of signing keys (empty: none), without the cache and
 * without a throw: a unique `kid`, RS256, an unencrypted RSA PEM of at least
 * 2048 bits. An entry naming a file (`privateKeyFile`) is a problem unless
 * `allowFiles` (the files' list; its key is then not read here). No message
 * quotes a value of the input (a kid included). The check of the platform-store
 * row (`valueCheck` of `oauth.signingKeys`, where a file is never allowed).
 */
export function signingKeysProblems (raw: unknown, opts: { allowFiles?: boolean } = {}): string[] {
  if (raw == null) return [];
  if (!Array.isArray(raw)) return ['oauth:signingKeys must be a list'];
  const problems: string[] = [];
  const kids = new Set<string>();
  (raw as unknown[]).forEach((entry, i) => {
    const where = `oauth:signingKeys[${i}]`;
    const checked = checkEntry(entry, where, kids, opts.allowFiles === true ? 'skip' : 'refuse');
    if ('problem' in checked) problems.push(checked.problem);
  });
  return problems;
}

/**
 * One entry checked (its kid added to `kids`), and its key parsed when it is
 * inline or `files` is `read`: the key, or the problem.
 */
function checkEntry (entry: unknown, where: string, kids: Set<string>, files: 'read' | 'skip' | 'refuse'): { key: SigningKey | null } | { problem: string } {
  if (entry == null || typeof entry !== 'object' || Array.isArray(entry)) return { problem: `${where}: must be an object` };
  const e = entry as RawKey;
  if (typeof e.kid !== 'string' || !KID_RE.test(e.kid)) {
    return { problem: `${where}: kid is required (1 to 128 printable characters, no space)` };
  }
  if (kids.has(e.kid)) return { problem: `${where}: duplicate kid (another entry has the same)` };
  kids.add(e.kid);
  if (e.alg != null && e.alg !== SIGNING_ALG) return { problem: `${where}: alg must be ${SIGNING_ALG}` };
  const hasPem = typeof e.privateKeyPem === 'string' && e.privateKeyPem.length > 0;
  const hasFile = typeof e.privateKeyFile === 'string' && e.privateKeyFile.length > 0;
  if (hasPem === hasFile) return { problem: `${where}: exactly one of privateKeyFile or privateKeyPem is required` };
  let pem: string;
  if (hasPem) {
    pem = e.privateKeyPem as string;
  } else {
    if (files === 'refuse') return { problem: `${where}: a stored key holds its PEM (privateKeyPem), never a file name` };
    if (files === 'skip') return { key: null };
    try {
      pem = fs.readFileSync(e.privateKeyFile as string, 'utf8');
    } catch (err: unknown) {
      return { problem: `${where}: cannot read privateKeyFile (${(err as NodeJS.ErrnoException)?.code ?? 'error'})` };
    }
  }
  let privateKey: crypto.KeyObject;
  try {
    privateKey = crypto.createPrivateKey(pem);
  } catch {
    // The parser's message may quote the input: never echo it.
    return { problem: `${where}: the private key cannot be read (an unencrypted PEM private key is expected)` };
  }
  if (privateKey.asymmetricKeyType !== 'rsa') return { problem: `${where}: an RSA key is required for ${SIGNING_ALG}` };
  const bits = privateKey.asymmetricKeyDetails?.modulusLength ?? 0;
  if (bits < MIN_RSA_BITS) return { problem: `${where}: RSA key of ${bits} bits, at least ${MIN_RSA_BITS} required` };
  const jwk = crypto.createPublicKey(privateKey).export({ format: 'jwk' }) as { n?: string; e?: string };
  if (typeof jwk.n !== 'string' || typeof jwk.e !== 'string') return { problem: `${where}: cannot derive the public key` };
  return {
    key: {
      kid: e.kid,
      alg: SIGNING_ALG,
      privateKey,
      publicJwk: { kty: 'RSA' as const, n: jwk.n, e: jwk.e, kid: e.kid, alg: SIGNING_ALG, use: 'sig' as const },
    }
  };
}

/** The configured signing keys, signing key first (empty when OIDC is off). Throws on a bad entry. */
export function loadSigningKeys (config: ConfigReader): SigningKey[] {
  const raw = config.get('oauth:signingKeys');
  if (raw == null || (Array.isArray(raw) && raw.length === 0)) return [];
  if (!Array.isArray(raw)) throw new Error('oauth:signingKeys must be a list');
  const fingerprint = crypto.createHash('sha256').update(JSON.stringify(raw)).digest('base64url');
  if (cached != null && cached.fingerprint === fingerprint) return cached.keys;
  const kids = new Set<string>();
  const keys = (raw as unknown[]).map((entry, i): SigningKey => {
    const checked = checkEntry(entry, `oauth:signingKeys[${i}]`, kids, 'read');
    if ('problem' in checked) throw new Error(checked.problem);
    return checked.key as SigningKey;
  });
  cached = { fingerprint, keys };
  return keys;
}

/** The RFC 7638 thumbprint of a key's public part (what an administrator compares; never the private key). */
export function publicThumbprint (key: Pick<SigningKey, 'publicJwk'>): string {
  const canonical = `{"e":"${key.publicJwk.e}","kty":"RSA","n":"${key.publicJwk.n}"}`;
  return crypto.createHash('sha256').update(canonical).digest('base64url');
}

/** One inline PEM parsed as a signing key (kid given), or the problem (no value quoted). */
export function parseSigningKey (kid: string, privateKeyPem: string): { key: SigningKey } | { problem: string } {
  const checked = checkEntry({ kid, privateKeyPem }, 'key', new Set(), 'refuse');
  return 'problem' in checked ? checked : { key: checked.key as SigningKey };
}

/** Whether OpenID Connect is available on this core (at least one signing key). */
export function hasSigningKeys (config: ConfigReader): boolean {
  return loadSigningKeys(config).length > 0;
}

/** The public JWK Set: public members only, in configuration order. */
export function publicJwkSet (keys: SigningKey[]): { keys: Array<SigningKey['publicJwk']> } {
  return {
    keys: keys.map((k) => ({ kty: 'RSA', n: k.publicJwk.n, e: k.publicJwk.e, kid: k.kid, alg: SIGNING_ALG, use: 'sig' })),
  };
}

/** Sign a JWT with RS256 (RSASSA-PKCS1-v1_5, SHA-256); the header names the key. */
export function signJwt (key: SigningKey, payload: Record<string, unknown>): string {
  const header = { alg: SIGNING_ALG, kid: key.kid, typ: 'JWT' };
  const input = b64json(header) + '.' + b64json(payload);
  const signature = crypto.sign('sha256', Buffer.from(input), {
    key: key.privateKey,
    padding: crypto.constants.RSA_PKCS1_PADDING,
  }).toString('base64url');
  return input + '.' + signature;
}

function b64json (v: unknown): string {
  return Buffer.from(JSON.stringify(v)).toString('base64url');
}

/** Test-only: drop the cached keys. */
export function _resetForTests (): void {
  cached = null;
}
