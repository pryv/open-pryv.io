/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * OAuth2: the launch context of an authorization (registry clients).
 *
 * When the installed extension implements `verifyLaunch`, an authorization
 * request may carry `launch`, an opaque value the extension verifies. Its
 * answer (the verified block: `context`, `burnId`, `exp`, and optionally
 * `subjectBinding`, `reach`, `display`) travels from /oauth2/authorize to
 * /oauth2/authorize/accept inside the signed state, SEALED (AES-256-GCM):
 * the state is a URL parameter the user-agent and the app can read, so the
 * verified context, the display texts and the subject binding stay
 * unreadable to whoever holds the state. The key is derived from
 * `oauth:stateKey` with its own label (the signature uses another one); the
 * additional data is the client id and the PKCE challenge, so a sealed block
 * cannot be moved to another authorization.
 *
 * Subject binding, one of two forms:
 *   - `{ salt, digest }`: `digest` is base64url(SHA-256(salt || internal user
 *     id)). The core recomputes it with the signed-in account's id and
 *     compares in constant time: the extension never learns who signed in,
 *     the id never leaves the core.
 *   - `{ account }`: a name of the account's address (its username, an alias
 *     of one of its accesses, an address alias, a former username it still
 *     holds), as the issuer of the launch read it in the account's API
 *     endpoint. The core resolves it with its own users index, as the request
 *     router does, at each check: the binding passes when the name designates
 *     the signed-in account now. Every failure (unknown name, another
 *     account's name, a released alias) is the same refusal.
 */

import crypto from 'node:crypto';

/** Upper bound on the `launch` request parameter, in bytes (UTF-8). */
export const MAX_LAUNCH_BYTES = 2048;
/** Upper bound on a verified context, in bytes of its JSON. */
export const MAX_LAUNCH_CONTEXT_BYTES = 2048;
/** Upper bound on the whole verified block, in bytes of its JSON. */
export const MAX_LAUNCH_BLOCK_BYTES = 4096;
/** Bounds on `burnId`, in characters. */
export const MAX_BURN_ID_LENGTH = 256;
/** A verified launch expires at most this long after it is verified, in seconds. */
export const MAX_LAUNCH_LIFETIME_SECONDS = 86400;
/** Bounds on `display`: languages, characters per text. */
export const LAUNCH_DISPLAY_BOUNDS = { languages: 8, length: 300 };
/** Shape of `reach.id`. */
export const LAUNCH_REACH_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
/** Bounds on `subjectBinding.salt`, in characters. */
export const SUBJECT_BINDING_SALT_BOUNDS = { min: 16, max: 128 };
/** Shape of `subjectBinding.digest`: base64url SHA-256, unpadded. */
export const SUBJECT_BINDING_DIGEST_RE = /^[A-Za-z0-9_-]{43}$/;
/** Shape of `subjectBinding.account` (any letter case; lowercased by the core). */
export const SUBJECT_BINDING_ACCOUNT_RE = /^[A-Za-z0-9-]{1,100}$/;
/** A refusal's description, as the app receives it, is cut to this length. */
export const LAUNCH_DESCRIPTION_LENGTH = 200;

/** What a launch leaves on a session and hands to the hooks. */
export type LaunchContext = {
  context: unknown;
  reach?: { id: string };
};

/** The verified answer of `verifyLaunch`, as sealed in the signed state. */
export type VerifiedLaunch = {
  context: unknown;
  /** The one-use key of the launch (burnt at the consent). */
  burnId: string;
  /** Unix seconds: the launch is refused at /accept from then on. */
  exp: number;
  subjectBinding?: SubjectBinding;
  reach?: { id: string };
  display?: Record<string, string>;
};

/** Who may consent with a launch: a salted digest of the account id, or a name of its address. */
export type SubjectBinding = { salt: string; digest: string } | { account: string };

/**
 * The account a name designates on this core now (username, alias, former
 * username), as its users index resolves it: the user id, or null.
 */
export type ResolveAccountName = (name: string) => Promise<string | null>;

const SEALING_LABEL = Buffer.from('pryv-oauth2-launch-state-v1');
const IV_BYTES = 12;
const TAG_BYTES = 16;

function sealingKey (stateKey: string): Buffer {
  if (typeof stateKey !== 'string' || stateKey.length === 0) {
    throw new Error('launchState: the state key must be a non-empty string');
  }
  return crypto.createHmac('sha256', stateKey).update(SEALING_LABEL).digest();
}

/** The additional data a sealed block is bound to: its authorization. */
export function launchAad (clientId: string, codeChallenge: string): string {
  return String(clientId) + '\n' + String(codeChallenge);
}

/** Seal a verified block: base64url(iv | ciphertext | tag). */
export function sealLaunch (stateKey: string, aad: string, block: VerifiedLaunch): string {
  const iv = crypto.randomBytes(IV_BYTES);
  const cipher = crypto.createCipheriv('aes-256-gcm', sealingKey(stateKey), iv, { authTagLength: TAG_BYTES });
  cipher.setAAD(Buffer.from(aad, 'utf8'));
  const body = Buffer.concat([cipher.update(Buffer.from(JSON.stringify(block), 'utf8')), cipher.final()]);
  return Buffer.concat([iv, body, cipher.getAuthTag()]).toString('base64url');
}

/** Open a sealed block; null when it does not open (another key, another authorization, altered). */
export function openLaunch (stateKey: string, aad: string, enc: unknown): VerifiedLaunch | null {
  if (typeof enc !== 'string' || enc.length === 0) return null;
  try {
    const raw = Buffer.from(enc, 'base64url');
    if (raw.length <= IV_BYTES + TAG_BYTES) return null;
    // The tag length is pinned here as well as by the fixed slice below: a shorter tag never verifies.
    const decipher = crypto.createDecipheriv('aes-256-gcm', sealingKey(stateKey), raw.subarray(0, IV_BYTES), { authTagLength: TAG_BYTES });
    decipher.setAAD(Buffer.from(aad, 'utf8'));
    decipher.setAuthTag(raw.subarray(raw.length - TAG_BYTES));
    const plain = Buffer.concat([decipher.update(raw.subarray(IV_BYTES, raw.length - TAG_BYTES)), decipher.final()]);
    const block = JSON.parse(plain.toString('utf8')) as VerifiedLaunch;
    if (block == null || typeof block !== 'object' || typeof block.burnId !== 'string' || typeof block.exp !== 'number') return null;
    return block;
  } catch {
    return null;
  }
}

/** The binding digest of `userId` under `salt` (what an extension computes for the account it expects). */
export function subjectDigest (salt: string, userId: string): string {
  return crypto.createHash('sha256').update(Buffer.from(String(salt), 'utf8')).update(Buffer.from(String(userId), 'utf8')).digest('base64url');
}

/**
 * Whether `userId` is the account the binding names; true when there is no
 * binding. The digest form compares in constant time. The name form asks
 * `resolveAccountName`; without it, or when it fails, this rejects (the
 * caller answers `server_error`: never a pass).
 */
export async function subjectBindingMatches (
  binding: SubjectBinding | null | undefined, userId: string, resolveAccountName?: ResolveAccountName | null
): Promise<boolean> {
  if (binding == null) return true;
  if ('account' in binding) {
    if (typeof resolveAccountName !== 'function') {
      throw new Error('launch: a binding by account name, and no account-name resolver is wired');
    }
    const resolved = await resolveAccountName(String(binding.account).toLowerCase());
    return typeof resolved === 'string' && resolved.length > 0 && resolved === userId;
  }
  const expected = Buffer.from(subjectDigest(binding.salt, userId), 'utf8');
  const presented = Buffer.from(String(binding.digest), 'utf8');
  if (presented.length !== expected.length) return false;
  return crypto.timingSafeEqual(presented, expected);
}

/** The id the audit records for a launch: the first 16 hex characters of SHA-256(burnId). */
export function launchIdOf (burnId: string): string {
  return crypto.createHash('sha256').update(String(burnId)).digest('hex').slice(0, 16);
}

/** What a verified block leaves on the session: its context and reach. */
export function launchContextOf (block: VerifiedLaunch): LaunchContext {
  return { context: block.context, ...(block.reach != null ? { reach: { id: block.reach.id } } : {}) };
}
