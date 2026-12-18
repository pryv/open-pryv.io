/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * OAuth2: signed URL-parameter state.
 *
 * The `/oauth2/authorize` handler validates the client's parameters and
 * then redirects the user-agent to the consent UI (typically served
 * from a different (sub)domain). Cross-domain handoff
 * via a cookie has too many gotchas, so the handoff goes over a signed
 * URL parameter instead.
 *
 * Payload shape (JSON before base64url):
 *   { clientId, redirectUri, state, codeChallenge, codeChallengeMethod,
 *     scope: string[], userIdHint?, offer?, offerRef?, audience?, nonce?,
 *     issuer?, launch?, iat, exp }  (see `SignedStatePayload`; `launch` is
 *     sealed, see launchState.ts)
 *
 * Wire format:  `<base64url(JSON)>.<base64url(HMAC-SHA256)>`
 *
 * Lifetime is short (default 5 minutes: enough for the user to be
 * routed through the consent UI, not so long that a leaked state is
 * dangerous). A stolen state is useless without the matching PKCE
 * `code_verifier` (which never leaves the client).
 *
 * The signing key is derived (HMAC-SHA256, fixed label) from
 * `oauth.stateKey`, a per-core secret used for nothing else, required at
 * boot when `oauth.consentUrl` is set. No other key is ever used: without
 * it nothing is signed and nothing verifies. Changing it only invalidates
 * the states in flight (a few minutes of consent screens). See
 * `stateKeyFromConfig`.
 */

import crypto from 'node:crypto';

/** Maximum lifetime of a signed state, in seconds. */
export const SIGNED_STATE_TTL_SECONDS = 300;

/** Payload carried between /oauth2/authorize and /oauth2/authorize/accept. */
export type SignedStatePayload = {
  clientId: string;
  redirectUri: string;
  state: string;
  codeChallenge: string;
  codeChallengeMethod: 'S256';
  scope: string[];
  userIdHint?: string;
  /**
   * Present when scope is a `cmc:<offer-name>` reference: the offer
   * material resolved server-side at authorize time (granular
   * permissions + consent texts + capability handle). The accept path
   * mints ONLY from this signed copy: the consent UI displays it and
   * returns a subset, never a source of truth of its own.
   */
  offer?: {
    offerName: string;
    capabilityUrl: string;
    capabilityId: string | null;
    offerEventId: string | null;
    /** Consent form: per-entry `mandatory` and `optIn` annotations
     * preserved (the entries are carried opaquely, so an annotation
     * added to the lexicon rides through here without a change). */
    permissions: Array<Record<string, unknown>>;
    /** Default FALSE: ALL OR NOTHING; true enables cherry-picking
     * (mandatory entries stay locked). */
    allowUserChoice: boolean;
    title?: Record<string, string>;
    description?: Record<string, string>;
    consent?: Record<string, string>;
    requesterMeta?: Record<string, unknown>;
  };
  /**
   * Registry clients: the offer is NOT carried (its size is unbounded); it is
   * re-derived from `scope` at /accept and must match this digest.
   */
  offerRef?: { kind: 'synthesised'; digest: string };
  /** The `aud` / `resource` value the request named (the registered spelling when the client has a list). */
  audience?: string;
  /** OpenID Connect `nonce` of the authorization request (registry clients). */
  nonce?: string;
  /**
   * The per-user issuer the authorization was made at (`oauth:perUserIssuer`);
   * absent: the configured issuer. The consent steps must reach the same one.
   */
  issuer?: string;
  /**
   * Registry clients: the launch the extension verified (see launchState.ts),
   * sealed: `enc` is unreadable without the state key, and bound to this
   * authorization (client id and PKCE challenge).
   */
  launch?: { enc: string };
  iat: number;
  exp: number;
};

const SIGNING_LABEL = Buffer.from('pryv-oauth2-signed-state-v1');

/**
 * The secret the signed state is keyed on: `oauth:stateKey`. Empty string
 * when it is not configured (the consent-flow routes then answer 500).
 */
export function stateKeyFromConfig (config: { get (key: string): unknown }): string {
  const stateKey = config.get('oauth:stateKey');
  return typeof stateKey === 'string' ? stateKey : '';
}

/**
 * Derive the HMAC signing key from the configured secret. Same input,
 * same key (deterministic). Re-derivation is cheap; not memoised.
 */
function deriveKey (secret: string): Buffer {
  if (typeof secret !== 'string' || secret.length === 0) {
    throw new Error('signedState: the signing secret must be a non-empty string');
  }
  return crypto.createHmac('sha256', secret).update(SIGNING_LABEL).digest();
}

function base64urlEncode (buf: Buffer): string {
  return buf.toString('base64').replace(/=+$/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}

function base64urlDecode (s: string): Buffer {
  const padded = s.replace(/-/g, '+').replace(/_/g, '/') + '=='.slice(0, (4 - s.length % 4) % 4);
  return Buffer.from(padded, 'base64');
}

/**
 * Sign a payload. `iat` + `exp` are stamped by this function; callers
 * pass only the request-derived fields.
 */
export function signState (
  secret: string,
  payload: Omit<SignedStatePayload, 'iat' | 'exp'>,
  nowSeconds: number = Math.floor(Date.now() / 1000),
  ttlSeconds: number = SIGNED_STATE_TTL_SECONDS
): string {
  const full: SignedStatePayload = { ...payload, iat: nowSeconds, exp: nowSeconds + ttlSeconds };
  const json = Buffer.from(JSON.stringify(full));
  const body = base64urlEncode(json);
  const key = deriveKey(secret);
  const mac = base64urlEncode(crypto.createHmac('sha256', key).update(body).digest());
  return body + '.' + mac;
}

/** Outcome of a verify call: typed result rather than throw, since callers branch. */
export type VerifyResult =
  | { ok: true; payload: SignedStatePayload }
  | { ok: false; reason: 'malformed' | 'bad_signature' | 'expired' | 'not_yet_valid' };

/**
 * Verify a signed state string. Constant-time signature comparison.
 * Returns a tagged result; callers map to RFC 6749 error enums.
 */
export function verifyState (
  secret: string,
  token: string,
  nowSeconds: number = Math.floor(Date.now() / 1000)
): VerifyResult {
  if (typeof token !== 'string') return { ok: false, reason: 'malformed' };
  const dot = token.indexOf('.');
  if (dot <= 0 || dot === token.length - 1) return { ok: false, reason: 'malformed' };
  const body = token.slice(0, dot);
  const macPresented = token.slice(dot + 1);
  let macExpected: string;
  try {
    const key = deriveKey(secret);
    macExpected = base64urlEncode(crypto.createHmac('sha256', key).update(body).digest());
  } catch {
    return { ok: false, reason: 'malformed' };
  }
  // Compare BYTE lengths: a presented MAC with the right number of characters
  // but a non-ASCII one encodes to more bytes, and `timingSafeEqual` throws on
  // buffers of different lengths.
  const presented = Buffer.from(macPresented, 'utf8');
  const expected = Buffer.from(macExpected, 'utf8');
  if (presented.length !== expected.length || !crypto.timingSafeEqual(presented, expected)) {
    return { ok: false, reason: 'bad_signature' };
  }
  let payload: SignedStatePayload;
  try {
    payload = JSON.parse(base64urlDecode(body).toString('utf8'));
  } catch {
    return { ok: false, reason: 'malformed' };
  }
  if (typeof payload.iat !== 'number' || typeof payload.exp !== 'number') {
    return { ok: false, reason: 'malformed' };
  }
  if (nowSeconds < payload.iat) return { ok: false, reason: 'not_yet_valid' };
  if (nowSeconds >= payload.exp) return { ok: false, reason: 'expired' };
  return { ok: true, payload };
}
