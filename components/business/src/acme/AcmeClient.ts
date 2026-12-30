/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
/**
 * Thin wrapper around `acme-client` for the operations we need: create an
 * ACME account (and update its contact), issue / renew a cert, and, after an
 * exposure of the keys, deactivate an account and revoke a certificate.
 * Stateless: no PlatformDB, no file I/O, no scheduling.
 *
 * Why wrap at all? `acme-client`'s API is small but we want:
 *   1. A stable input / output shape our renewer code can depend on
 *      even if `acme-client` refactors its internals.
 *   2. Injectable `acmeLib` so unit tests can exercise our glue without
 *      talking to a real ACME server.
 *   3. Direct output in the {certPem, chainPem, keyPem, issuedAt,
 *      expiresAt} shape PlatformDB's `setCertificate()` expects; we
 *      parse validity dates from the PEM up front.
 */

const { X509Certificate } = require('node:crypto');
const { splitCertChain, parseValidity } = require('./certUtils.ts');

const DIRECTORY_STAGING = 'https://acme-staging-v02.api.letsencrypt.org/directory';
const DIRECTORY_PRODUCTION = 'https://acme-v02.api.letsencrypt.org/directory';

// Subset of the acme-client surface we use (acmeLib is injectable for tests).
type AcmeChallenge = { type: string; token: string; [k: string]: unknown };
type AcmeAuthz = { identifier: { value: string }; [k: string]: unknown };
type ChallengeFn = (authz: AcmeAuthz, challenge: AcmeChallenge, keyAuthorization: string) => Promise<unknown>;
type AcmeClientInstance = {
  createAccount: (opts: { termsOfServiceAgreed: boolean; contact?: string[] }) => Promise<unknown>;
  updateAccount: (opts: { contact?: string[]; status?: string }) => Promise<unknown>;
  getAccountUrl: () => string;
  auto: (opts: { csr: Buffer | string; challengePriority: string[]; challengeCreateFn: ChallengeFn; challengeRemoveFn: ChallengeFn }) => Promise<string>;
  /** acme-client's request helper: a request to a directory resource, signed with the JWK of the client's key when `includeJwsKid` is false. */
  api?: { apiResourceRequest: (resource: string, payload: Record<string, unknown>, validStatusCodes: number[], opts: { includeJwsKid: boolean }) => Promise<unknown> };
};
type AcmeLibLike = {
  crypto: {
    createPrivateKey: () => Promise<Buffer | string>;
    createCsr: (opts: { commonName: string; altNames?: string[] }) => Promise<[Buffer | string, Buffer | string]>;
  };
  Client: new (opts: { directoryUrl: string; accountKey: Buffer | string; accountUrl?: string }) => AcmeClientInstance;
};
type AcmeAccountLike = { accountKey: Buffer | string; accountUrl: string; [k: string]: unknown };

/**
 * Create a new ACME account. Runs once per cluster and ACME directory: the
 * returned `{accountKey, accountUrl}` pair is persisted (PlatformDB in our
 * case) and reused on every subsequent cert issuance on that directory. Fresh accounts
 * burn rate-limit quota. Returns { accountKey (PEM string), accountUrl,
 * email, directoryUrl }.
 *
 * @param [opts.email]       - account contact; optional in ACME (Let's Encrypt
 *                              no longer stores it), registered without one when absent
 * @param [opts.directoryUrl] - default: LE production
 * @param [opts.acmeLib]      - default: require('acme-client'); injectable for tests
 */
async function createAccount ({ email, directoryUrl, acmeLib }: { email?: string | null; directoryUrl?: string; acmeLib?: AcmeLibLike } = {}) {
  const lib = acmeLib || require('acme-client');
  const url = directoryUrl || DIRECTORY_PRODUCTION;

  const accountKey = await lib.crypto.createPrivateKey();
  const client = new lib.Client({ directoryUrl: url, accountKey });
  await client.createAccount({
    termsOfServiceAgreed: true,
    ...(email ? { contact: ['mailto:' + email] } : {})
  });

  return {
    accountKey: Buffer.isBuffer(accountKey) ? accountKey.toString() : accountKey,
    accountUrl: client.getAccountUrl(),
    email: email || null,
    directoryUrl: url
  };
}

/**
 * Replace the contact of an existing ACME account (RFC 8555 section 7.3.2):
 * `mailto:<email>`, or none when `email` is null. Throws when the CA refuses
 * (for instance an account unknown to this directory).
 *
 * @param opts.account       - { accountKey, accountUrl } of an account of `directoryUrl`
 * @param opts.email         - the new contact, or null for none
 * @param [opts.directoryUrl] - default: LE production
 * @param [opts.acmeLib]      - default: require('acme-client'); injectable for tests
 */
async function updateAccountContact ({ account, email, directoryUrl, acmeLib }: { account?: AcmeAccountLike; email?: string | null; directoryUrl?: string; acmeLib?: AcmeLibLike } = {}) {
  if (!account || !account.accountKey || !account.accountUrl) {
    throw new Error('AcmeClient.updateAccountContact: account {accountKey, accountUrl} is required');
  }
  const lib = acmeLib || require('acme-client');
  const client = new lib.Client({
    directoryUrl: directoryUrl || DIRECTORY_PRODUCTION,
    accountKey: account.accountKey,
    accountUrl: account.accountUrl
  });
  await client.updateAccount({ contact: email ? ['mailto:' + email] : [] });
  return { email: email || null };
}

/** The revocation reason `keyCompromise` (RFC 5280 section 5.3.1), sent with a revocation. */
const REASON_KEY_COMPROMISE = 1;

function messageOf (err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Deactivate an ACME account (RFC 8555 section 7.3.6): the CA then refuses
 * every request signed with its key. The certificates it issued stay valid
 * (see `revokeCertificate`). `already`: the CA answered that the account was
 * deactivated before (a run done again), with its text (`detail`), so that a
 * wrong reading shows. Throws on any other refusal.
 *
 * @param opts.account       - { accountKey, accountUrl } of an account of `directoryUrl`
 * @param [opts.directoryUrl] - default: LE production
 * @param [opts.acmeLib]      - default: require('acme-client'); injectable for tests
 */
async function deactivateAccount ({ account, directoryUrl, acmeLib }: { account?: AcmeAccountLike; directoryUrl?: string; acmeLib?: AcmeLibLike } = {}): Promise<{ already: boolean; detail?: string }> {
  if (!account || !account.accountKey || !account.accountUrl) {
    throw new Error('AcmeClient.deactivateAccount: account {accountKey, accountUrl} is required');
  }
  const lib = acmeLib || require('acme-client');
  const client = new lib.Client({ directoryUrl: directoryUrl || DIRECTORY_PRODUCTION, accountKey: account.accountKey, accountUrl: account.accountUrl });
  let answer: { status?: unknown } | null;
  try {
    answer = await client.updateAccount({ status: 'deactivated' }) as { status?: unknown } | null;
  } catch (err) {
    // A CA refuses a request signed by a deactivated account, saying so (Let's Encrypt: `has status "deactivated"`).
    const detail = messageOf(err);
    if (/status\W{0,3}deactivated|has been deactivated/i.test(detail)) return { already: true, detail };
    throw err;
  }
  if (answer?.status !== 'deactivated') throw new Error('the CA answered the account status ' + JSON.stringify(answer?.status ?? null) + ', not "deactivated"');
  return { already: false };
}

/**
 * Revoke a certificate (RFC 8555 section 7.6), the request signed with the
 * certificate's own private key (JWK in the protected header, no account), so
 * that it needs no ACME account and proves possession of the key: the form a
 * CA expects for `keyCompromise`, the reason sent. `already`: the CA answered
 * that it was revoked before (its text in `detail`). Throws on any other refusal.
 *
 * @param opts.certPem       - the certificate (PEM; a bundle is judged on its first certificate)
 * @param opts.keyPem        - its private key (PEM)
 * @param [opts.directoryUrl] - the directory it was issued from; default: LE production
 * @param [opts.acmeLib]      - default: require('acme-client'); injectable for tests
 */
async function revokeCertificate ({ certPem, keyPem, directoryUrl, acmeLib }: { certPem?: string; keyPem?: string; directoryUrl?: string; acmeLib?: AcmeLibLike } = {}): Promise<{ already: boolean; detail?: string }> {
  if (!certPem || !keyPem) throw new Error('AcmeClient.revokeCertificate: certPem and keyPem are required');
  const der: Buffer = new X509Certificate(splitCertChain(certPem).leafPem).raw;
  const lib = acmeLib || require('acme-client');
  const client = new lib.Client({ directoryUrl: directoryUrl || DIRECTORY_PRODUCTION, accountKey: keyPem });
  // acme-client's revokeCertificate() signs with an account (kid): the request signed with the certificate key goes through its request helper.
  if (typeof client.api?.apiResourceRequest !== 'function') throw new Error('AcmeClient.revokeCertificate: this acme-client has no request helper');
  try {
    await client.api.apiResourceRequest('revokeCert', { certificate: der.toString('base64url'), reason: REASON_KEY_COMPROMISE }, [200], { includeJwsKid: false });
  } catch (err) {
    const detail = messageOf(err);
    if (/alreadyRevoked|already revoked/i.test(detail)) return { already: true, detail };
    throw err;
  }
  return { already: false };
}

/**
 * Issue (or renew: same thing from ACME's point of view) a cert.
 * Throws when commonName, account or a challenge function is missing.
 *
 * Returns { commonName, altNames, certPem (leaf only), chainPem (issuer
 * chain, possibly empty), keyPem (cert private key, PEM), issuedAt,
 * expiresAt (Unix ms) }.
 *
 * @param opts.commonName              - e.g. '*.mc.example.com'
 * @param [opts.altNames=[]]         - SAN list, e.g. ['mc.example.com']
 * @param opts.account                 - { accountKey, accountUrl } from createAccount()
 * @param opts.challengeCreateFn     - (authz, challenge, keyAuthorization) => Promise
 * @param opts.challengeRemoveFn     - (authz, challenge, keyAuthorization) => Promise
 * @param [opts.challengePriority]   - default ['dns-01']
 * @param [opts.directoryUrl]        - default: LE production
 * @param [opts.acmeLib]             - default require('acme-client')
 */
async function issueCert (opts: {
  commonName?: string;
  altNames?: string[];
  account?: AcmeAccountLike;
  challengeCreateFn?: ChallengeFn;
  challengeRemoveFn?: ChallengeFn;
  challengePriority?: string[];
  directoryUrl?: string;
  acmeLib?: AcmeLibLike;
} = {}) {
  const {
    commonName, altNames = [], account,
    challengeCreateFn, challengeRemoveFn,
    challengePriority = ['dns-01'],
    directoryUrl, acmeLib
  } = opts;

  if (!commonName) throw new Error('AcmeClient.issueCert: commonName is required');
  if (!account || !account.accountKey || !account.accountUrl) {
    throw new Error('AcmeClient.issueCert: account {accountKey, accountUrl} is required');
  }
  if (typeof challengeCreateFn !== 'function' || typeof challengeRemoveFn !== 'function') {
    throw new Error('AcmeClient.issueCert: challengeCreateFn and challengeRemoveFn are required');
  }

  const lib = acmeLib || require('acme-client');
  const url = directoryUrl || DIRECTORY_PRODUCTION;
  const client = new lib.Client({
    directoryUrl: url,
    accountKey: account.accountKey,
    accountUrl: account.accountUrl
  });

  const [certKey, csr] = await lib.crypto.createCsr({
    commonName,
    altNames: altNames.length > 0 ? altNames : undefined
  });

  const bundlePem = await client.auto({
    csr,
    challengePriority,
    challengeCreateFn,
    challengeRemoveFn
  });

  const { leafPem, chainPem } = splitCertChain(bundlePem);
  const { issuedAt, expiresAt } = parseValidity(leafPem);

  return {
    commonName,
    altNames,
    certPem: leafPem,
    chainPem,
    keyPem: Buffer.isBuffer(certKey) ? certKey.toString() : certKey,
    issuedAt,
    expiresAt
  };
}

export { DIRECTORY_STAGING, DIRECTORY_PRODUCTION, createAccount, updateAccountContact, deactivateAccount, revokeCertificate, issueCert };
