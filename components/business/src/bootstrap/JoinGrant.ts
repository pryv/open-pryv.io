/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import crypto from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import { HOST_LABELS, requestPemDer } from './NodeKey.ts';
/**
 * The cryptography of a join by certificate request. Pure: no file, no
 * network, no clock unless given.
 *
 * A join token is `<tokenId>.<secret>` (16 and 32 random bytes, base64url).
 * The secret never travels and is never stored: both sides derive two keys
 * from it (`deriveTokenKeys`, HKDF-SHA256, salt the token id):
 * - the MAC key authenticates the joining core's request
 *   (`POST /system/admin/cores/join`): its core id, the SHA-256 of its
 *   certificate request, its ephemeral X25519 public key, a time and a nonce.
 *   Whoever sees the request (a proxy ending TLS, a log) learns no token and
 *   cannot swap any of these fields.
 * - the seal key enters the key of the answer (`sealGrant`): AES-256-GCM
 *   under HKDF(ECDH(issuer ephemeral, joiner ephemeral) || seal key), salt and
 *   additional data the request hash, info both ephemeral public keys. Only the core that generated the
 *   ephemeral key AND holds the token opens it (`openGrant`); an answer is
 *   bound to the one request it answers.
 *
 * The request hash is the SHA-256 of the MAC input: the CA holder records it
 * when it uses the token, so the same request repeated (the joining core
 * retrying a lost answer) is recognised, and any other is refused.
 */

export const JOIN_PROTOCOL_VERSION = 1;
/** Largest gap accepted between a join request's time and the CA holder's clock. */
export const MAX_CLOCK_SKEW_MS = 5 * 60 * 1000;

const TOKEN_ID_BYTES = 16;
const SECRET_BYTES = 32;
const NONCE_BYTES = 16;
const MAC_INFO = 'pryv-join-mac-v1';
const SEAL_INFO = 'pryv-join-seal-v1';
const GRANT_INFO = 'pryv-join-grant-v1';
const MAC_LABEL = 'pryv-join-v1';
const COREID_MAX = 253;

/** base64url of exactly `bytes` bytes (no padding). */
function b64urlOf (bytes: number): RegExp {
  const chars = Math.ceil(bytes * 4 / 3);
  return new RegExp(`^[A-Za-z0-9_-]{${chars}}$`);
}
const TOKEN_ID_RE = b64urlOf(TOKEN_ID_BYTES);
const SECRET_RE = b64urlOf(SECRET_BYTES);
const KEY32_RE = b64urlOf(32);
const NONCE_RE = /^[A-Za-z0-9_-]{16,64}$/;
const IV_RE = b64urlOf(12);
const TAG_BYTES = 16;
const TAG_RE = b64urlOf(TAG_BYTES);
const CIPHERTEXT_RE = /^[A-Za-z0-9_-]+$/;

export interface JoinTokenKeys { macKey: Buffer; sealKey: Buffer }

/** The body of `POST /system/admin/cores/join`. */
export interface JoinRequest {
  v: number;
  tokenId: string;
  coreId: string;
  csrPem: string;
  /** The joining core's ephemeral X25519 public key, raw, base64url. */
  ephPub: string;
  /** Epoch ms. */
  ts: number;
  nonce: string;
  /** HMAC-SHA256 of `macInput` with the token's MAC key, base64url. */
  mac: string;
}

/** The answer of an accepted join: the grant, sealed. */
export interface SealedGrant {
  v: number;
  /** The CA holder's ephemeral X25519 public key, raw, base64url. */
  issEphPub: string;
  iv: string;
  ciphertext: string;
  tag: string;
}

/** A new join token: `token` goes into the bundle; `tokenId` names its entry in the token store. */
export function newJoinToken (): { tokenId: string; secret: string; token: string } {
  const tokenId = crypto.randomBytes(TOKEN_ID_BYTES).toString('base64url');
  const secret = crypto.randomBytes(SECRET_BYTES).toString('base64url');
  return { tokenId, secret, token: tokenId + '.' + secret };
}

/** The parts of a join token, or null when it is not one. */
export function parseJoinToken (token: unknown): { tokenId: string; secret: string } | null {
  if (typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 2 || !TOKEN_ID_RE.test(parts[0]) || !SECRET_RE.test(parts[1])) return null;
  return { tokenId: parts[0], secret: parts[1] };
}

/** Whether `tokenId` has the shape of a join token id. */
export function isTokenId (tokenId: unknown): tokenId is string {
  return typeof tokenId === 'string' && TOKEN_ID_RE.test(tokenId);
}

/** The MAC key and the seal key of a join token (HKDF-SHA256 of the secret, salt the token id). */
export function deriveTokenKeys (tokenId: string, secret: string): JoinTokenKeys {
  if (!isTokenId(tokenId) || typeof secret !== 'string' || !SECRET_RE.test(secret)) {
    throw new Error('JoinGrant.deriveTokenKeys: not a join token');
  }
  const ikm = Buffer.from(secret, 'base64url');
  const salt = Buffer.from(tokenId, 'base64url');
  return {
    macKey: Buffer.from(crypto.hkdfSync('sha256', ikm, salt, MAC_INFO, 32)),
    sealKey: Buffer.from(crypto.hkdfSync('sha256', ikm, salt, SEAL_INFO, 32))
  };
}

/**
 * The DER of a PEM certificate request (one block, of a usable size, in
 * canonical base64: `NodeKey.requestPemDer`), or null. The MAC covers the
 * hash of these bytes, the very bytes `checkRequest` checks and the CA signs.
 */
export function requestDer (csrPem: unknown): Buffer | null {
  return requestPemDer(csrPem);
}

/** What the request's MAC covers, one field per line after the protocol label. */
export function macInput ({ tokenId, coreId, csrDer, ephPub, ts, nonce }: { tokenId: string; coreId: string; csrDer: Buffer; ephPub: string; ts: number; nonce: string }): string {
  const csrHash = crypto.createHash('sha256').update(csrDer).digest('hex');
  return [MAC_LABEL, tokenId, coreId, csrHash, ephPub, String(ts), nonce].join('\n');
}

/** HMAC-SHA256 of `input` with `macKey`, base64url. */
export function computeMac (macKey: Buffer, input: string): string {
  return crypto.createHmac('sha256', macKey).update(input).digest('base64url');
}

/** Whether `mac` is the MAC of `input` under `macKey` (constant-time comparison). */
export function macMatches (macKey: Buffer, input: string, mac: unknown): boolean {
  if (typeof mac !== 'string' || !KEY32_RE.test(mac)) return false;
  const expected = crypto.createHmac('sha256', macKey).update(input).digest();
  const given = Buffer.from(mac, 'base64url');
  return given.length === expected.length && crypto.timingSafeEqual(given, expected);
}

/** SHA-256 (hex) of the MAC input: the identity of one join request. */
export function requestHash (input: string): string {
  return crypto.createHash('sha256').update(input).digest('hex');
}

/** Whether a request time is within `MAX_CLOCK_SKEW_MS` of `now`. */
export function isFresh (ts: number, now: number, skewMs: number = MAX_CLOCK_SKEW_MS): boolean {
  return Number.isSafeInteger(ts) && Math.abs(ts - now) <= skewMs;
}

/**
 * Why a body is not a join request, or null: `v` 1, a token id, a core id
 * (DNS labels), a PEM certificate request, a raw X25519 key, an integer
 * time, a nonce and a MAC, all of their shape. Nothing is verified here.
 */
export function requestShapeProblem (body: unknown): string | null {
  if (body == null || typeof body !== 'object' || Array.isArray(body)) return 'the body is not an object';
  const b = body as Record<string, unknown>;
  if (b.v !== JOIN_PROTOCOL_VERSION) return `v must be ${JOIN_PROTOCOL_VERSION}`;
  if (!isTokenId(b.tokenId)) return 'tokenId is not a join token id';
  if (typeof b.coreId !== 'string' || b.coreId.length > COREID_MAX || !HOST_LABELS.test(b.coreId)) {
    return 'coreId is not a core id';
  }
  if (requestDer(b.csrPem) == null) return 'csrPem is not one PEM certificate request';
  if (typeof b.ephPub !== 'string' || !KEY32_RE.test(b.ephPub)) return 'ephPub is not a raw X25519 public key';
  if (!Number.isSafeInteger(b.ts)) return 'ts is not a time in milliseconds';
  if (typeof b.nonce !== 'string' || !NONCE_RE.test(b.nonce)) return 'nonce is not a base64url nonce';
  if (typeof b.mac !== 'string' || !KEY32_RE.test(b.mac)) return 'mac is not a base64url HMAC-SHA256';
  return null;
}

/**
 * Build a join request (the joining core's side): a new ephemeral X25519
 * pair, a nonce, the MAC under the token's MAC key. Returns the request, the
 * ephemeral private key and what is needed to open the answer.
 *
 * @param opts.token - the bundle's join token
 * @param opts.coreId
 * @param opts.csrPem - this core's certificate request
 * @param [opts.now=Date.now()]
 */
export function createJoinRequest ({ token, coreId, csrPem, now = Date.now() }: { token: string; coreId: string; csrPem: string; now?: number }): { request: JoinRequest; ephPrivateKey: KeyObject; sealKey: Buffer; requestHash: string } {
  const parsed = parseJoinToken(token);
  if (parsed == null) throw new Error('JoinGrant.createJoinRequest: not a join token');
  const csrDer = requestDer(csrPem);
  if (csrDer == null) throw new Error('JoinGrant.createJoinRequest: csrPem is not one PEM certificate request');
  const { macKey, sealKey } = deriveTokenKeys(parsed.tokenId, parsed.secret);
  const { publicKey, privateKey } = crypto.generateKeyPairSync('x25519');
  const ephPub = rawPublicKey(publicKey);
  const nonce = crypto.randomBytes(NONCE_BYTES).toString('base64url');
  const input = macInput({ tokenId: parsed.tokenId, coreId, csrDer, ephPub, ts: now, nonce });
  const request: JoinRequest = {
    v: JOIN_PROTOCOL_VERSION,
    tokenId: parsed.tokenId,
    coreId,
    csrPem,
    ephPub,
    ts: now,
    nonce,
    mac: computeMac(macKey, input)
  };
  return { request, ephPrivateKey: privateKey, sealKey, requestHash: requestHash(input) };
}

/**
 * Seal a grant (the CA holder's side) to the joining core's ephemeral key
 * and the token's seal key, bound to the request hash.
 *
 * @param grant - a JSON-serialisable object
 * @param opts.joinerEphPub - the request's `ephPub`
 * @param opts.sealKey - the token's seal key
 * @param opts.requestHash - hex, of the request answered
 */
export function sealGrant (grant: Record<string, unknown>, opts: { joinerEphPub: string; sealKey: Buffer; requestHash: string }): SealedGrant {
  return grantSealer(opts)(grant);
}

/**
 * The key agreement of `sealGrant`, done before anything is spent: throws
 * now on an unusable joiner key (a low-order point), and returns the
 * function that seals the grant once it is ready.
 */
export function grantSealer ({ joinerEphPub, sealKey, requestHash: reqHash }: { joinerEphPub: string; sealKey: Buffer; requestHash: string }): (grant: Record<string, unknown>) => SealedGrant {
  const joiner = publicKeyFromRaw(joinerEphPub);
  const { publicKey, privateKey } = crypto.generateKeyPairSync('x25519');
  const issEphPub = rawPublicKey(publicKey);
  const key = grantKey(privateKey, joiner, sealKey, reqHash, { issEphPub, joinerEphPub });
  const aad = hashBytes(reqHash);
  return (grant) => {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv, { authTagLength: TAG_BYTES });
    cipher.setAAD(aad);
    const ciphertext = Buffer.concat([cipher.update(JSON.stringify(grant), 'utf8'), cipher.final()]);
    return {
      v: JOIN_PROTOCOL_VERSION,
      issEphPub,
      iv: iv.toString('base64url'),
      ciphertext: ciphertext.toString('base64url'),
      tag: cipher.getAuthTag().toString('base64url')
    };
  };
}

/**
 * Open a sealed grant (the joining core's side). Throws `JoinGrant.openGrant:
 * ...` on an answer of another shape, another request, another ephemeral
 * key, another token, or altered.
 */
export function openGrant (answer: unknown, { ephPrivateKey, sealKey, requestHash: reqHash }: { ephPrivateKey: KeyObject; sealKey: Buffer; requestHash: string }): Record<string, unknown> {
  const a = answer as Record<string, unknown> | null;
  if (a == null || typeof a !== 'object' || a.v !== JOIN_PROTOCOL_VERSION ||
    typeof a.issEphPub !== 'string' || !KEY32_RE.test(a.issEphPub) ||
    typeof a.iv !== 'string' || !IV_RE.test(a.iv) ||
    typeof a.tag !== 'string' || !TAG_RE.test(a.tag) ||
    typeof a.ciphertext !== 'string' || !CIPHERTEXT_RE.test(a.ciphertext)) {
    throw new Error('JoinGrant.openGrant: not a sealed join grant');
  }
  let plain: Buffer;
  try {
    const joinerEphPub = rawPublicKey(crypto.createPublicKey(ephPrivateKey));
    const key = grantKey(ephPrivateKey, publicKeyFromRaw(a.issEphPub), sealKey, reqHash, { issEphPub: a.issEphPub, joinerEphPub });
    // The tag length is pinned here as well as by TAG_RE: a shorter tag never verifies.
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(a.iv, 'base64url'), { authTagLength: TAG_BYTES });
    decipher.setAAD(hashBytes(reqHash));
    decipher.setAuthTag(Buffer.from(a.tag, 'base64url'));
    plain = Buffer.concat([decipher.update(Buffer.from(a.ciphertext, 'base64url')), decipher.final()]);
  } catch {
    throw new Error('JoinGrant.openGrant: the grant does not open with this request\'s keys');
  }
  let grant: unknown;
  try {
    grant = JSON.parse(plain.toString('utf8'));
  } catch {
    throw new Error('JoinGrant.openGrant: the grant is not JSON');
  }
  if (grant == null || typeof grant !== 'object' || Array.isArray(grant)) throw new Error('JoinGrant.openGrant: the grant is not an object');
  return grant as Record<string, unknown>;
}

// --- helpers ---

function rawPublicKey (publicKey: KeyObject): string {
  const jwk = publicKey.export({ format: 'jwk' });
  if (typeof jwk.x !== 'string') throw new Error('JoinGrant: not an X25519 public key');
  return jwk.x;
}

function publicKeyFromRaw (raw: string): KeyObject {
  if (!KEY32_RE.test(raw)) throw new Error('JoinGrant: not a raw X25519 public key');
  return crypto.createPublicKey({ key: { kty: 'OKP', crv: 'X25519', x: raw }, format: 'jwk' });
}

function hashBytes (reqHash: string): Buffer {
  if (typeof reqHash !== 'string' || !/^[0-9a-f]{64}$/.test(reqHash)) throw new Error('JoinGrant: requestHash must be 64 hex characters');
  return Buffer.from(reqHash, 'hex');
}

/**
 * HKDF-SHA256(ECDH || seal key, salt the request hash, info the label and
 * both ephemeral public keys): the AES-256-GCM key of one grant.
 */
function grantKey (privateKey: KeyObject, publicKey: KeyObject, sealKey: Buffer, reqHash: string, { issEphPub, joinerEphPub }: { issEphPub: string; joinerEphPub: string }): Buffer {
  if (!Buffer.isBuffer(sealKey) || sealKey.length !== 32) throw new Error('JoinGrant: sealKey must be 32 bytes');
  let shared: Buffer;
  try {
    shared = crypto.diffieHellman({ privateKey, publicKey });
  } catch {
    // Some openssl builds refuse a low-order point themselves.
    throw new Error('JoinGrant: unusable ephemeral key');
  }
  // A low-order public key gives an all-zero secret: refused.
  if (shared.every((b: number) => b === 0)) throw new Error('JoinGrant: unusable ephemeral key');
  const info = [GRANT_INFO, issEphPub, joinerEphPub].join('\n');
  return Buffer.from(crypto.hkdfSync('sha256', Buffer.concat([shared, sealKey]), hashBytes(reqHash), info, 32));
}
