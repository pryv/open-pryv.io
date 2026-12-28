/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { parseJoinToken } from './JoinGrant.ts';
import { HOST_LABELS } from './NodeKey.ts';

/**
 * Bootstrap bundle schema, assembly and validation.
 *
 * The bundle is what an existing core gives a new one to join the platform.
 * It is produced by the CLI on the CA holder, encrypted with a per-invocation
 * passphrase (see BundleEncryption.ts) and consumed on the new core by
 * `bin/master.js --bootstrap`.
 *
 * Version 8 (`assembleRequest`, what `new-core` issues) is a request ticket:
 * the URL of the CA holder's join route, the cluster CA certificate (public),
 * the new core's identity parameters and a single-use join token. No platform
 * secret, no node key: the new core generates its key, sends a certificate
 * request authenticated by the token (`POST /system/admin/cores/join`) and
 * receives its certificate and the platform secrets in a sealed answer
 * (JoinGrant.ts). Once its token is used, revoked or expired, a version 8
 * bundle is worth nothing.
 *
 * Versions 1 to 7 (`assemble`, the earlier form) carried every platform
 * secret, the node certificate and its private key, and a token for the ack
 * (`POST /system/admin/cores/ack`). A joining core still reads them (a CA
 * holder of an earlier release, a bundle issued before the upgrade); `new-core`
 * no longer issues them.
 *
 * The schema is versioned. Consumers accept any bundle whose version is in
 * 1..BUNDLE_VERSION (forward-compat is rejected loudly so a downgrade can't
 * silently strip a field). Before version 8, producers emitted version 6, or
 * 7 when the bundle carried a field of v7 (see below).
 *
 * v1: original shape.
 * v2: optional `platformSecrets.letsEncrypt.atRestKey`: base64 32-byte
 *     symmetric key used by AtRestEncryption to encrypt cert + ACME account
 *     private keys at rest in rqlite. Issuing core embeds it when its own
 *     config has `letsEncrypt.atRestKey` set; joiner copies it into its
 *     bootstrap config so cluster-wide AtRestEncryption keys agree.
 *     Bundle stays v2-shaped even when the field is absent: the field is
 *     optional, the version is not.
 * v3: optional `platformSecrets.platform.piiHmacKey`: base64 32-byte
 *     pepper used by PiiHasher to HMAC every value stored in PlatformDB
 *     when `platform.piiMode: hashed` is active. Same distribution shape
 *     as `letsEncrypt.atRestKey`: issuing core embeds it when its own
 *     config has `platform.piiHmacKey` set, joiner copies it into its
 *     bootstrap config so every core in the cluster derives the same
 *     HMAC tokens. Bundle stays v3-shaped even when the field is absent.
 * v4: optional `platformSecrets.cluster` (`peerKey`, `peerAuth`: the
 *     core-to-core signing key and mode) and `platformSecrets.rqlite.auth`
 *     (`username`, `password`, `enforce`: the platform database HTTP
 *     credentials). Issuing core embeds each when its own config has the
 *     secret set; joiner copies them into its bootstrap config, so it signs
 *     and accepts the same core-to-core calls and its rqlited presents the
 *     credentials when it joins a cluster that requires them.
 * v5: optional `platformSecrets.accountErasure.ledger.hmacKey`: base64
 *     32-byte key of the erasure ledger (and of the account-name hashes of
 *     the platform trail). Issuing core embeds it when its own config has it
 *     set; joiner copies it into its bootstrap config, so every core matches
 *     the same ledger rows. A v4 joiner refuses a v5 bundle rather than drop
 *     the key and derive another one.
 * v6: optional `platformSecrets.auth.keyRoot`: the root of the derived keys
 *     (stored tokens, TOTP secrets, the erasure ledger, ...), a string used
 *     as is. Issuing core embeds it when its own config has it set; joiner
 *     copies it into its bootstrap config, so it derives the same keys. A
 *     platform without it sends none: the joiner derives from the admin key
 *     the bundle carries, like the issuer. A v5 joiner refuses a v6 bundle.
 *     Also optional in v6: `rqlite.joinAddresses`, the Raft address(es)
 *     (`host:port`) of the issuing core, sent by an issuer without
 *     `dns.domain` (DNSless multi-core): its joiner has no DNS discovery and
 *     joins the platform's Raft cluster through them.
 * v7: optional `platformSecrets.auth.keyRootPrevious` (the root the platform
 *     ran under before `auth.keyRoot`, a string used as is),
 *     `platformSecrets.mfa.totpSecretsKey` (`services.mfa.methods.totp.secretsKey`)
 *     and `platformSecrets.account.transferIdentitySecretsKey`
 *     (`account.autoDeletion.transfer.identitySecretsKey`), the two keys base64
 *     of 32 bytes: the keys pinned on the platform, so a core joined later
 *     reads the same TOTP secrets and transfer identities. Each is embedded
 *     when the issuing core has it set; the joiner copies it into its
 *     bootstrap config.
 *
 * Since v7 the issuer stamped the lowest version that carries what the bundle
 * holds (6 when none of the v7 fields is present), so a platform without them
 * kept joining cores of the release before; a joiner still refuses a version
 * it does not know, and a bundle carrying a field its version does not have.
 * v8: the request ticket described above. A joiner of an earlier release
 *     refuses it (unknown version): the new core runs this release or a later
 *     one.
 *
 * The platform secrets have a version of their own (`SECRETS_VERSION`): that
 * of the bundle for versions 1 to 7, the grant's `secretsVersion` for a join
 * by certificate request. Secrets of version 8 are those of version 7 plus
 * the optional `letsEncrypt.atRestKeyPrevious` (base64 of 32 bytes, with
 * `letsEncrypt.atRestKey` only and different from it): only a join grant
 * carries them, never a bundle (a bundle of version 8 holds no secret).
 */

const BUNDLE_VERSION = 8;
/** The version of a request bundle (`assembleRequest`). */
const REQUEST_VERSION = 8;
/** The version stamped on a bundle of the earlier form without any field of v7. */
const BASE_VERSION = 6;
/**
 * The latest version of the platform secrets' fields: those of a version 7
 * bundle plus `letsEncrypt.atRestKeyPrevious`, what a join grant carries
 * (`secretsVersion`).
 */
const SECRETS_VERSION = 8;

// The values of `cluster.peerAuth` and the rule of `storages.engines.rqlite.auth.username`
// (kept here so this module stays free of dependencies).
const PEER_AUTH_MODES = ['adminKey', 'signed', 'signed-only'];
const RQLITE_USERNAME_RE = /^[A-Za-z0-9_-]{1,64}$/;

const REQUIRED_TOP_LEVEL = ['version', 'issuedAt', 'cluster', 'node', 'platformSecrets', 'rqlite'];
const REQUIRED_CLUSTER = ['domain', 'ackUrl', 'joinToken', 'ca'];
const REQUIRED_NODE = ['id', 'certPem', 'keyPem'];
const REQUIRED_PLATFORM_SECRETS = ['auth'];
const REQUIRED_AUTH_SECRETS = ['adminAccessKey', 'filesReadTokenSecret'];
const REQUIRED_RQLITE = ['raftPort', 'httpPort'];
const REQUIRED_REQUEST_TOP_LEVEL = ['version', 'issuedAt', 'cluster', 'node', 'rqlite'];
const REQUIRED_REQUEST_CLUSTER = ['domain', 'joinUrl', 'joinToken', 'ca'];

type PeerSecrets = { peerKey: string; peerAuth: string };
type RqliteAuthSecrets = { username: string; password: string; enforce: boolean };

type AssembleInput = {
  cluster: { domain: string; ackUrl: string; joinToken: string; caCertPem: string };
  node: { id: string; ip?: string | null; hosting?: string | null; url?: string | null; certPem: string; keyPem: string };
  platformSecrets: {
    auth: { adminAccessKey: string; filesReadTokenSecret: string; keyRoot?: string | null; keyRootPrevious?: string | null };
    letsEncrypt?: { atRestKey?: string };
    platform?: { piiHmacKey?: string };
    cluster?: PeerSecrets | null;
    rqlite?: { auth?: RqliteAuthSecrets | null } | null;
    accountErasure?: { ledger?: { hmacKey?: string | null } | null } | null;
    mfa?: { totpSecretsKey?: string | null } | null;
    account?: { transferIdentitySecretsKey?: string | null } | null;
  };
  rqlite?: { raftPort?: number; httpPort?: number; joinAddresses?: string[] | null };
};

type PlatformSecretsAssembled = {
  auth: { adminAccessKey: string; filesReadTokenSecret: string; keyRoot?: string; keyRootPrevious?: string };
  letsEncrypt?: { atRestKey: string; atRestKeyPrevious?: string };
  platform?: { piiHmacKey: string };
  cluster?: PeerSecrets;
  rqlite?: { auth: RqliteAuthSecrets };
  accountErasure?: { ledger: { hmacKey: string } };
  mfa?: { totpSecretsKey: string };
  account?: { transferIdentitySecretsKey: string };
};

/** A bundle of versions 1 to 7 (the earlier form: secrets, node certificate and key, ack token). */
type BundleShape = {
  version: number;
  issuedAt: string;
  cluster: { domain: string; ackUrl: string; joinToken: string; ca: { certPem: string } };
  node: { id: string; ip: string | null; hosting: string | null; url: string | null; certPem: string; keyPem: string };
  platformSecrets: PlatformSecretsAssembled;
  rqlite: { raftPort: number; httpPort: number; joinAddresses?: string[] };
};

/** A version 8 bundle: a request ticket (no secret, no key). */
type RequestBundleShape = {
  version: number;
  issuedAt: string;
  cluster: { domain: string; joinUrl: string; joinToken: string; ca: { certPem: string } };
  node: { id: string; ip: string | null; hosting: string | null; url: string | null };
  rqlite: { raftPort: number; httpPort: number; joinAddresses?: string[] };
};

type RequestAssembleInput = {
  cluster: { domain: string; joinUrl: string; joinToken: string; caCertPem: string };
  node: { id: string; ip?: string | null; hosting?: string | null; url?: string | null };
  rqlite?: { raftPort?: number; httpPort?: number; joinAddresses?: string[] | null };
};

// `host:port` (an IPv6 host in brackets): what rqlited's `-join` takes.
const RAFT_ADDRESS_RE = /^(\[[0-9A-Fa-f:.]+\]|[A-Za-z0-9.-]+):\d{1,5}$/;
const MAX_JOIN_ADDRESSES = 16;

/**
 * Assemble a bundle of the earlier form (version 6, or 7 with a field of v7;
 * `issuedAt` now) from its inputs: what `new-core` issued before version 8,
 * kept for the joiners' tests of those bundles. No I/O. Throws when a
 * required input is missing.
 *
 * @param input.cluster
 * @param input.cluster.domain - e.g. 'mc.example.com' ('' for DNSless multi-core)
 * @param input.cluster.ackUrl - URL of the existing core to ack back to
 * @param input.cluster.joinToken - opaque one-time token (base64url)
 * @param input.cluster.caCertPem - cluster CA cert in PEM form
 * @param input.node
 * @param input.node.id - core id, e.g. 'core-b'
 * @param [input.node.ip=null]
 * @param [input.node.hosting=null]
 * @param [input.node.url=null] - explicit core.url for DNSless multi-core
 * @param input.node.certPem
 * @param input.node.keyPem
 * @param input.platformSecrets
 * @param input.platformSecrets.auth
 * @param input.platformSecrets.auth.adminAccessKey
 * @param input.platformSecrets.auth.filesReadTokenSecret
 * @param [input.platformSecrets.auth.keyRoot] - omitted when the issuing core has none
 * @param [input.platformSecrets.letsEncrypt]
 * @param [input.platformSecrets.letsEncrypt.atRestKey] - base64 32-byte key; omitted when issuing core has no LE atRestKey set
 * @param [input.platformSecrets.platform] - `{ piiHmacKey }`; omitted when the issuing core has none
 * @param [input.platformSecrets.cluster] - core-to-core signing key and mode (mode `adminKey` when unset); omitted when the issuing core has no peerKey
 * @param [input.platformSecrets.rqlite] - `{ auth: { username, password, enforce } }` (`enforce` true unless false); omitted when the issuing core sends no rqlite credentials
 * @param [input.platformSecrets.accountErasure] - `{ ledger: { hmacKey } }`; omitted when the issuing core has no explicit ledger key
 * @param [input.rqlite]
 * @param [input.rqlite.raftPort=4002]
 * @param [input.rqlite.httpPort=4001]
 * @param [input.rqlite.joinAddresses] - Raft addresses (`host:port`) a joiner without DNS discovery joins through; omitted when null or empty
 */
function assemble (input: AssembleInput): BundleShape {
  if (!input || typeof input !== 'object') {
    throw new Error('Bundle.assemble: input is required');
  }
  requireAll(input, ['cluster', 'node', 'platformSecrets'], 'input');
  requireAll(input.cluster, ['domain', 'ackUrl', 'joinToken', 'caCertPem'], 'cluster');
  requireAll(input.node, ['id', 'certPem', 'keyPem'], 'node');
  requireAll(input.platformSecrets, ['auth'], 'platformSecrets');
  requireAll(input.platformSecrets.auth, ['adminAccessKey', 'filesReadTokenSecret'], 'platformSecrets.auth');

  const rqlite = input.rqlite || {};
  const platformSecrets: PlatformSecretsAssembled = {
    auth: {
      adminAccessKey: input.platformSecrets.auth.adminAccessKey,
      filesReadTokenSecret: input.platformSecrets.auth.filesReadTokenSecret
    }
  };
  const keyRoot = input.platformSecrets.auth.keyRoot;
  if (keyRoot != null) platformSecrets.auth.keyRoot = keyRoot;
  const atRestKey = input.platformSecrets.letsEncrypt?.atRestKey;
  if (atRestKey != null) {
    platformSecrets.letsEncrypt = { atRestKey };
  }
  const piiHmacKey = input.platformSecrets.platform?.piiHmacKey;
  if (piiHmacKey != null) {
    platformSecrets.platform = { piiHmacKey };
  }
  const peer = input.platformSecrets.cluster;
  if (peer?.peerKey != null) {
    platformSecrets.cluster = { peerKey: peer.peerKey, peerAuth: peer.peerAuth ?? 'adminKey' };
  }
  const rqliteAuth = input.platformSecrets.rqlite?.auth;
  if (rqliteAuth?.password != null) {
    platformSecrets.rqlite = {
      auth: { username: rqliteAuth.username, password: rqliteAuth.password, enforce: rqliteAuth.enforce !== false }
    };
  }
  const ledgerHmacKey = input.platformSecrets.accountErasure?.ledger?.hmacKey;
  if (ledgerHmacKey != null) {
    platformSecrets.accountErasure = { ledger: { hmacKey: ledgerHmacKey } };
  }
  const keyRootPrevious = input.platformSecrets.auth.keyRootPrevious;
  if (keyRootPrevious != null) platformSecrets.auth.keyRootPrevious = keyRootPrevious;
  const totpSecretsKey = input.platformSecrets.mfa?.totpSecretsKey;
  if (totpSecretsKey != null) platformSecrets.mfa = { totpSecretsKey };
  const transferIdentitySecretsKey = input.platformSecrets.account?.transferIdentitySecretsKey;
  if (transferIdentitySecretsKey != null) platformSecrets.account = { transferIdentitySecretsKey };
  validateV7Secrets(platformSecrets, 'Bundle.assemble');
  const rqliteOut: BundleShape['rqlite'] = {
    raftPort: rqlite.raftPort ?? 4002,
    httpPort: rqlite.httpPort ?? 4001
  };
  if (rqlite.joinAddresses != null && rqlite.joinAddresses.length > 0) {
    validateJoinAddresses(rqlite.joinAddresses, 'Bundle.assemble');
    rqliteOut.joinAddresses = [...rqlite.joinAddresses];
  }
  return {
    version: lowestVersion(platformSecrets),
    issuedAt: new Date().toISOString(),
    cluster: {
      domain: input.cluster.domain,
      ackUrl: input.cluster.ackUrl,
      joinToken: input.cluster.joinToken,
      ca: { certPem: input.cluster.caCertPem }
    },
    node: {
      id: input.node.id,
      ip: input.node.ip ?? null,
      hosting: input.node.hosting ?? null,
      url: input.node.url ?? null,
      certPem: input.node.certPem,
      keyPem: input.node.keyPem
    },
    platformSecrets,
    rqlite: rqliteOut
  };
}

/**
 * Assemble a version 8 bundle (a request ticket, `issuedAt` now): the join
 * route's URL, the single-use join token (`<tokenId>.<secret>`, see
 * JoinGrant.ts), the cluster CA certificate, the new core's identity and
 * its rqlite ports. No I/O. Throws when an input is missing or malformed.
 *
 * @param input.cluster.domain - e.g. 'mc.example.com' ('' for DNSless multi-core)
 * @param input.cluster.joinUrl - `<CA holder URL>/system/admin/cores/join`
 * @param input.cluster.joinToken - from `TokenStore.mintJoin`
 * @param input.cluster.caCertPem - cluster CA certificate (PEM)
 * @param input.node.id - core id
 * @param [input.node.ip=null]
 * @param [input.node.hosting=null]
 * @param [input.node.url=null] - explicit core.url for DNSless multi-core
 * @param [input.rqlite] - as for `assemble`
 */
function assembleRequest (input: RequestAssembleInput): RequestBundleShape {
  if (!input || typeof input !== 'object') {
    throw new Error('Bundle.assembleRequest: input is required');
  }
  requireAll(input, ['cluster', 'node'], 'input');
  requireAll(input.cluster, ['domain', 'joinUrl', 'joinToken', 'caCertPem'], 'cluster');
  requireAll(input.node, ['id'], 'node');
  const rqlite = input.rqlite || {};
  const rqliteOut: RequestBundleShape['rqlite'] = {
    raftPort: rqlite.raftPort ?? 4002,
    httpPort: rqlite.httpPort ?? 4001
  };
  if (rqlite.joinAddresses != null && rqlite.joinAddresses.length > 0) {
    rqliteOut.joinAddresses = [...rqlite.joinAddresses];
  }
  const bundle: RequestBundleShape = {
    version: REQUEST_VERSION,
    issuedAt: new Date().toISOString(),
    cluster: {
      domain: input.cluster.domain,
      joinUrl: input.cluster.joinUrl,
      joinToken: input.cluster.joinToken,
      ca: { certPem: input.cluster.caCertPem }
    },
    node: {
      id: input.node.id,
      ip: input.node.ip ?? null,
      hosting: input.node.hosting ?? null,
      url: input.node.url ?? null
    },
    rqlite: rqliteOut
  };
  validateRequest(bundle, 'Bundle.assembleRequest');
  return bundle;
}

/** Whether a validated bundle is a version 8 request ticket (no secret, no key). */
function isRequestBundle (bundle: BundleShape | RequestBundleShape): bundle is RequestBundleShape {
  return bundle.version >= REQUEST_VERSION;
}

/** Whether the platform secrets hold a field of v7. */
function hasV7Fields (platformSecrets: Record<string, unknown>): boolean {
  const auth = platformSecrets.auth as Record<string, unknown> | undefined;
  return (auth != null && auth.keyRootPrevious !== undefined) || platformSecrets.mfa !== undefined || platformSecrets.account !== undefined;
}

/** The lowest version that carries these platform secrets. */
function lowestVersion (platformSecrets: PlatformSecretsAssembled): number {
  return hasV7Fields(platformSecrets) ? 7 : BASE_VERSION;
}

/**
 * A key the TOTP and transfer-identity resolvers accept: a non-empty string
 * that decodes (base64, as `Buffer.from(value, 'base64')` reads it, the
 * URL-safe alphabet included, no trim) to exactly 32 bytes. Used on both
 * sides of the bundle (`resolveContext` and `validate`).
 */
function isBase64Key32 (value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && Buffer.from(value, 'base64').length === 32;
}

/**
 * v7 fields, when present: `auth.keyRootPrevious` a non-empty string differing
 * from `auth.keyRoot`; `mfa.totpSecretsKey` and
 * `account.transferIdentitySecretsKey` base64 of 32 bytes.
 */
function validateV7Secrets (platformSecrets: unknown, context: string): void {
  const isMap = (v: unknown): v is Record<string, unknown> => v != null && typeof v === 'object' && !Array.isArray(v);
  if (!isMap(platformSecrets)) return;
  const auth = isMap(platformSecrets.auth) ? platformSecrets.auth : {};
  const previous = auth.keyRootPrevious;
  if (previous !== undefined) {
    if (typeof previous !== 'string' || previous.length === 0) {
      throw new Error(`${context}: platformSecrets.auth.keyRootPrevious must be a non-empty string`);
    }
    if (auth.keyRoot == null) throw new Error(`${context}: platformSecrets.auth.keyRootPrevious comes with platformSecrets.auth.keyRoot only`);
    if (previous === auth.keyRoot) throw new Error(`${context}: platformSecrets.auth.keyRootPrevious must differ from platformSecrets.auth.keyRoot`);
  }
  if (platformSecrets.mfa !== undefined) {
    if (!isMap(platformSecrets.mfa) || !isBase64Key32(platformSecrets.mfa.totpSecretsKey)) {
      throw new Error(`${context}: platformSecrets.mfa must be { totpSecretsKey } with a base64 32-byte key`);
    }
  }
  if (platformSecrets.account !== undefined) {
    if (!isMap(platformSecrets.account) || !isBase64Key32(platformSecrets.account.transferIdentitySecretsKey)) {
      throw new Error(`${context}: platformSecrets.account must be { transferIdentitySecretsKey } with a base64 32-byte key`);
    }
  }
}

/** v6 `rqlite.joinAddresses`, when present: 1 to 16 Raft addresses (`host:port`). */
function validateJoinAddresses (value: unknown, context: string): void {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_JOIN_ADDRESSES ||
    !value.every((v) => typeof v === 'string' && RAFT_ADDRESS_RE.test(v))) {
    throw new Error(`${context}: rqlite.joinAddresses must be a list of 1 to ${MAX_JOIN_ADDRESSES} Raft addresses (host:port, an IPv6 host in brackets)`);
  }
}

/**
 * Validate a decoded bundle. Called on the new core before anything is
 * written or sent: refuses malformed payloads and versions this binary does
 * not know (newer than BUNDLE_VERSION). A version 8 bundle is checked as a
 * request ticket (and refused when it carries a secret or a key); versions 1
 * to 7 as the earlier form. Throws descriptive Errors on failure; returns
 * the bundle as given.
 */
function validate (bundleIn: unknown): BundleShape | RequestBundleShape {
  if (!bundleIn || typeof bundleIn !== 'object') {
    throw new Error('Bundle.validate: not an object');
  }
  const version = (bundleIn as { version?: unknown }).version;
  if (version == null) throw new Error('Bundle.validate: bundle.version is required');
  if (typeof version !== 'number' || !Number.isInteger(version) || version < 1 || version > BUNDLE_VERSION) {
    throw new Error(`Bundle.validate: unsupported version ${version} (this binary understands versions 1..${BUNDLE_VERSION})`);
  }
  if (version === REQUEST_VERSION) {
    validateRequest(bundleIn, 'Bundle.validate');
    return bundleIn as RequestBundleShape;
  }
  const bundle = bundleIn as BundleShape;
  requireAll(bundle, REQUIRED_TOP_LEVEL, 'bundle');
  requireAll(bundle.cluster, REQUIRED_CLUSTER, 'bundle.cluster');
  if (!bundle.cluster.ca || typeof bundle.cluster.ca.certPem !== 'string' || !bundle.cluster.ca.certPem.includes('BEGIN CERTIFICATE')) {
    throw new Error('Bundle.validate: cluster.ca.certPem must be a PEM certificate');
  }
  if (typeof bundle.cluster.joinToken !== 'string' || bundle.cluster.joinToken.length < 16) {
    throw new Error('Bundle.validate: cluster.joinToken must be a non-trivial string');
  }
  requireAll(bundle.node, REQUIRED_NODE, 'bundle.node');
  if (!bundle.node.certPem.includes('BEGIN CERTIFICATE')) {
    throw new Error('Bundle.validate: node.certPem must be a PEM certificate');
  }
  if (!bundle.node.keyPem.includes('PRIVATE KEY')) {
    throw new Error('Bundle.validate: node.keyPem must be a PEM private key');
  }
  validatePlatformSecrets(bundle.platformSecrets, { version: bundle.version });
  requireAll(bundle.rqlite, REQUIRED_RQLITE, 'bundle.rqlite');
  if (bundle.rqlite.joinAddresses !== undefined) validateJoinAddresses(bundle.rqlite.joinAddresses, 'Bundle.validate');
  return bundle;
}

/**
 * A version 8 bundle: the request ticket's fields, well formed (the join
 * URL http(s) without credentials, a join token, the CA certificate, a core
 * id), and nothing of the earlier form: a platform secret or a node
 * certificate or key in it is refused (whatever produced it is not this
 * release's issuer).
 */
function validateRequest (bundleIn: unknown, context: string): void {
  const fail = (message: string): never => { throw new Error(`${context}: ${message}`); };
  const bundle = bundleIn as RequestBundleShape & Record<string, unknown>;
  requireAll(bundle, REQUIRED_REQUEST_TOP_LEVEL, 'bundle');
  if (bundle.version !== REQUEST_VERSION) fail(`a request bundle is version ${REQUEST_VERSION}`);
  if ('platformSecrets' in bundle) fail(`a version ${REQUEST_VERSION} bundle carries no platform secret (platformSecrets present)`);
  requireAll(bundle.cluster, REQUIRED_REQUEST_CLUSTER, 'bundle.cluster');
  if ('ackUrl' in bundle.cluster) fail(`a version ${REQUEST_VERSION} bundle has no ack URL (cluster.ackUrl present)`);
  if (typeof bundle.cluster.domain !== 'string') fail('cluster.domain must be a string');
  if (!bundle.cluster.ca || typeof bundle.cluster.ca.certPem !== 'string' || !bundle.cluster.ca.certPem.includes('BEGIN CERTIFICATE')) {
    fail('cluster.ca.certPem must be a PEM certificate');
  }
  let joinUrl: URL | null = null;
  try { joinUrl = new URL(bundle.cluster.joinUrl); } catch { /* refused below */ }
  if (joinUrl == null || (joinUrl.protocol !== 'https:' && joinUrl.protocol !== 'http:') || joinUrl.username !== '' || joinUrl.password !== '') {
    fail('cluster.joinUrl must be an http(s) URL without credentials');
  }
  if (parseJoinToken(bundle.cluster.joinToken) == null) fail('cluster.joinToken is not a join token');
  requireAll(bundle.node, ['id'], 'bundle.node');
  const node = bundle.node as Record<string, unknown>;
  if ('certPem' in node || 'keyPem' in node) fail(`a version ${REQUEST_VERSION} bundle carries no node certificate or key (the joining core generates its key)`);
  if (typeof node.id !== 'string' || !HOST_LABELS.test(node.id)) fail('node.id is not a core id');
  requireAll(bundle.rqlite, REQUIRED_RQLITE, 'bundle.rqlite');
  if (bundle.rqlite.joinAddresses !== undefined) validateJoinAddresses(bundle.rqlite.joinAddresses, context);
}

/**
 * Validate the platform secrets a joining core receives (a bundle's
 * `platformSecrets`, or those of a join grant): `auth.adminAccessKey` and
 * `auth.filesReadTokenSecret` required, every optional field of versions 2
 * to 8 well formed when present, and no field of a version above `version`
 * (the secrets' version: the bundle's, or the grant's `secretsVersion`,
 * 1 to SECRETS_VERSION).
 * Throws descriptive Errors (`<context>: <where>.<field> ...`); returns the
 * secrets as given.
 *
 * @param platformSecrets
 * @param [opts.version=SECRETS_VERSION]
 * @param [opts.context='Bundle.validate'] - start of each error message
 * @param [opts.where='bundle.platformSecrets'] - name of the secrets in the messages
 */
function validatePlatformSecrets (platformSecrets: unknown, { version = SECRETS_VERSION, context = 'Bundle.validate', where = 'bundle.platformSecrets' }: { version?: number; context?: string; where?: string } = {}): PlatformSecretsAssembled {
  const need = (obj: unknown, keys: readonly string[], at: string): void => {
    if (!obj || typeof obj !== 'object') throw new Error(`${context}: ${at} is not an object`);
    for (const k of keys) {
      if ((obj as Record<string, unknown>)[k] == null) throw new Error(`${context}: ${at}.${k} is required`);
    }
  };
  if (!Number.isInteger(version) || version < 1 || version > SECRETS_VERSION) {
    throw new Error(`${context}: unsupported secrets version ${version} (this binary understands versions 1..${SECRETS_VERSION})`);
  }
  need(platformSecrets, REQUIRED_PLATFORM_SECRETS, where);
  const secrets = platformSecrets as PlatformSecretsAssembled;
  need(secrets.auth, REQUIRED_AUTH_SECRETS, where + '.auth');
  for (const k of REQUIRED_AUTH_SECRETS) {
    const v = (secrets.auth as Record<string, unknown>)[k];
    if (typeof v !== 'string' || v.length === 0) throw new Error(`${context}: ${where}.auth.${k} must be a non-empty string`);
  }
  const keyRoot = (secrets.auth as Record<string, unknown>).keyRoot;
  if (keyRoot !== undefined && (typeof keyRoot !== 'string' || keyRoot.length === 0)) {
    throw new Error(`${context}: ${where}.auth.keyRoot must be a non-empty string`);
  }
  if (secrets.letsEncrypt != null) {
    if (typeof secrets.letsEncrypt !== 'object') {
      throw new Error(`${context}: ${where}.letsEncrypt must be an object`);
    }
    if (typeof secrets.letsEncrypt.atRestKey !== 'string' || secrets.letsEncrypt.atRestKey.length === 0) {
      throw new Error(`${context}: ${where}.letsEncrypt.atRestKey must be a non-empty string`);
    }
    validateAtRestKeyPrevious(secrets.letsEncrypt as Record<string, unknown>, version, context, where);
  }
  if (secrets.platform != null) {
    if (typeof secrets.platform !== 'object') {
      throw new Error(`${context}: ${where}.platform must be an object`);
    }
    if (typeof secrets.platform.piiHmacKey !== 'string' || secrets.platform.piiHmacKey.length === 0) {
      throw new Error(`${context}: ${where}.platform.piiHmacKey must be a non-empty string`);
    }
  }
  validatePeerSecrets(secrets.cluster, context, where);
  validateRqliteAuthSecrets(secrets.rqlite, context, where);
  validateLedgerSecrets(secrets.accountErasure, context, where);
  if (hasV7Fields(secrets as unknown as Record<string, unknown>) && version < 7) {
    throw new Error(`${context}: a version ${version} bundle carries a field of version 7 (keyRootPrevious, mfa, account)`);
  }
  validateV7Secrets(secrets, context);
  return secrets;
}

/**
 * Secrets v8 `letsEncrypt.atRestKeyPrevious`, when present: base64 of 32
 * bytes, decoding to other bytes than `letsEncrypt.atRestKey`; refused in
 * secrets of a version below 8 (every bundle of versions 1 to 7).
 */
function validateAtRestKeyPrevious (letsEncrypt: Record<string, unknown>, version: number, context: string, where: string): void {
  const previous = letsEncrypt.atRestKeyPrevious;
  if (previous === undefined) return;
  if (version < 8) {
    throw new Error(`${context}: secrets of version ${version} carry no ${where}.letsEncrypt.atRestKeyPrevious (a field of version 8)`);
  }
  if (!isBase64Key32(previous)) {
    throw new Error(`${context}: ${where}.letsEncrypt.atRestKeyPrevious must be base64 of 32 bytes`);
  }
  const current = letsEncrypt.atRestKey;
  if (isBase64Key32(current) && Buffer.from(current, 'base64').equals(Buffer.from(previous, 'base64'))) {
    throw new Error(`${context}: ${where}.letsEncrypt.atRestKeyPrevious must differ from ${where}.letsEncrypt.atRestKey`);
  }
}

/** v5 `platformSecrets.accountErasure`, when present: `ledger.hmacKey`, a non-empty string. */
function validateLedgerSecrets (accountErasure: unknown, context: string, where: string): void {
  if (accountErasure == null) return;
  const isMap = (v: unknown): v is Record<string, unknown> => v != null && typeof v === 'object' && !Array.isArray(v);
  if (!isMap(accountErasure) || !isMap(accountErasure.ledger)) {
    throw new Error(`${context}: ${where}.accountErasure must be { ledger: { hmacKey } }`);
  }
  const hmacKey = accountErasure.ledger.hmacKey;
  if (typeof hmacKey !== 'string' || hmacKey.length === 0) {
    throw new Error(`${context}: ${where}.accountErasure.ledger.hmacKey must be a non-empty string`);
  }
}

/** v4 `platformSecrets.cluster`, when present: a key and a known mode. */
function validatePeerSecrets (peer: unknown, context: string, where: string): void {
  if (peer == null) return;
  if (typeof peer !== 'object' || Array.isArray(peer)) {
    throw new Error(`${context}: ${where}.cluster must be an object`);
  }
  const { peerKey, peerAuth } = peer as Record<string, unknown>;
  if (typeof peerKey !== 'string' || peerKey.length === 0) {
    throw new Error(`${context}: ${where}.cluster.peerKey must be a non-empty string`);
  }
  if (typeof peerAuth !== 'string' || !PEER_AUTH_MODES.includes(peerAuth)) {
    throw new Error(`${context}: ${where}.cluster.peerAuth must be one of ` + PEER_AUTH_MODES.join(', '));
  }
}

/** v4 `platformSecrets.rqlite`, when present: `auth` with a username, a password and a boolean `enforce`. */
function validateRqliteAuthSecrets (rqlite: unknown, context: string, where: string): void {
  if (rqlite == null) return;
  if (typeof rqlite !== 'object' || Array.isArray(rqlite)) {
    throw new Error(`${context}: ${where}.rqlite must be an object`);
  }
  const auth = (rqlite as Record<string, unknown>).auth;
  if (auth == null || typeof auth !== 'object' || Array.isArray(auth)) {
    throw new Error(`${context}: ${where}.rqlite.auth must be an object`);
  }
  const { username, password, enforce } = auth as Record<string, unknown>;
  if (typeof username !== 'string' || !RQLITE_USERNAME_RE.test(username)) {
    throw new Error(`${context}: ${where}.rqlite.auth.username must match [A-Za-z0-9_-]{1,64}`);
  }
  if (typeof password !== 'string' || password.length === 0) {
    throw new Error(`${context}: ${where}.rqlite.auth.password must be a non-empty string`);
  }
  if (typeof enforce !== 'boolean') {
    throw new Error(`${context}: ${where}.rqlite.auth.enforce must be a boolean`);
  }
}

function requireAll (obj: unknown, keys: readonly string[], context: string): void {
  if (!obj || typeof obj !== 'object') {
    throw new Error(`Bundle.validate: ${context} is not an object`);
  }
  const rec = obj as Record<string, unknown>;
  for (const k of keys) {
    if (rec[k] == null) {
      throw new Error(`Bundle.validate: ${context}.${k} is required`);
    }
  }
}

export { BUNDLE_VERSION, REQUEST_VERSION, BASE_VERSION, SECRETS_VERSION, assemble, assembleRequest, isRequestBundle, validate, validatePlatformSecrets, isBase64Key32 };
export type { PlatformSecretsAssembled, BundleShape, RequestBundleShape };
