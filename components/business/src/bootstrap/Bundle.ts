/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import type {} from 'node:fs';

/**
 * Bootstrap bundle schema, assembly and validation.
 *
 * The bundle is the trust boundary between an existing core and a new one:
 * it carries the platform-wide secrets, the new core's identity, the mTLS
 * material and a one-time join token. It is produced by the CLI on the
 * existing core, encrypted with a per-invocation passphrase
 * (see BundleEncryption.ts) and consumed on the new core by
 * `bin/master.js --bootstrap`.
 *
 * The schema is versioned. Consumers accept any bundle whose version is in
 * 1..BUNDLE_VERSION (forward-compat is rejected loudly so a downgrade can't
 * silently strip a field). Producers always emit the latest version.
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
 */

const BUNDLE_VERSION = 6;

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

type PeerSecrets = { peerKey: string; peerAuth: string };
type RqliteAuthSecrets = { username: string; password: string; enforce: boolean };

type AssembleInput = {
  cluster: { domain: string; ackUrl: string; joinToken: string; caCertPem: string };
  node: { id: string; ip?: string | null; hosting?: string | null; url?: string | null; certPem: string; keyPem: string };
  platformSecrets: {
    auth: { adminAccessKey: string; filesReadTokenSecret: string; keyRoot?: string | null };
    letsEncrypt?: { atRestKey?: string };
    platform?: { piiHmacKey?: string };
    cluster?: PeerSecrets | null;
    rqlite?: { auth?: RqliteAuthSecrets | null } | null;
    accountErasure?: { ledger?: { hmacKey?: string | null } | null } | null;
  };
  rqlite?: { raftPort?: number; httpPort?: number; joinAddresses?: string[] | null };
};

type PlatformSecretsAssembled = {
  auth: { adminAccessKey: string; filesReadTokenSecret: string; keyRoot?: string };
  letsEncrypt?: { atRestKey: string };
  platform?: { piiHmacKey: string };
  cluster?: PeerSecrets;
  rqlite?: { auth: RqliteAuthSecrets };
  accountErasure?: { ledger: { hmacKey: string } };
};

type BundleShape = {
  version: number;
  issuedAt: string;
  cluster: { domain: string; ackUrl: string; joinToken: string; ca: { certPem: string } };
  node: { id: string; ip: string | null; hosting: string | null; url: string | null; certPem: string; keyPem: string };
  platformSecrets: PlatformSecretsAssembled;
  rqlite: { raftPort: number; httpPort: number; joinAddresses?: string[] };
};

// `host:port` (an IPv6 host in brackets): what rqlited's `-join` takes.
const RAFT_ADDRESS_RE = /^(\[[0-9A-Fa-f:.]+\]|[A-Za-z0-9.-]+):\d{1,5}$/;
const MAX_JOIN_ADDRESSES = 16;

/**
 * Assemble a bundle object (latest version, `issuedAt` now) from its
 * inputs. No I/O. Throws when a required input is missing.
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
  const rqliteOut: BundleShape['rqlite'] = {
    raftPort: rqlite.raftPort ?? 4002,
    httpPort: rqlite.httpPort ?? 4001
  };
  if (rqlite.joinAddresses != null && rqlite.joinAddresses.length > 0) {
    validateJoinAddresses(rqlite.joinAddresses, 'Bundle.assemble');
    rqliteOut.joinAddresses = [...rqlite.joinAddresses];
  }
  return {
    version: BUNDLE_VERSION,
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

/** v6 `rqlite.joinAddresses`, when present: 1 to 16 Raft addresses (`host:port`). */
function validateJoinAddresses (value: unknown, context: string): void {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_JOIN_ADDRESSES ||
    !value.every((v) => typeof v === 'string' && RAFT_ADDRESS_RE.test(v))) {
    throw new Error(`${context}: rqlite.joinAddresses must be a list of 1 to ${MAX_JOIN_ADDRESSES} Raft addresses (host:port, an IPv6 host in brackets)`);
  }
}

/**
 * Validate a decoded bundle. Called on the new core before any secret is
 * consumed: refuses malformed payloads and versions this binary does not
 * know (newer than BUNDLE_VERSION). Throws descriptive Errors on failure;
 * returns the bundle as given.
 */
function validate (bundleIn: unknown): BundleShape {
  if (!bundleIn || typeof bundleIn !== 'object') {
    throw new Error('Bundle.validate: not an object');
  }
  const bundle = bundleIn as BundleShape;
  requireAll(bundle, REQUIRED_TOP_LEVEL, 'bundle');
  if (!Number.isInteger(bundle.version) || bundle.version < 1 || bundle.version > BUNDLE_VERSION) {
    throw new Error(`Bundle.validate: unsupported version ${bundle.version} (this binary understands versions 1..${BUNDLE_VERSION})`);
  }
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
  requireAll(bundle.platformSecrets, REQUIRED_PLATFORM_SECRETS, 'bundle.platformSecrets');
  requireAll(bundle.platformSecrets.auth, REQUIRED_AUTH_SECRETS, 'bundle.platformSecrets.auth');
  const keyRoot = (bundle.platformSecrets.auth as Record<string, unknown>).keyRoot;
  if (keyRoot !== undefined && (typeof keyRoot !== 'string' || keyRoot.length === 0)) {
    throw new Error('Bundle.validate: bundle.platformSecrets.auth.keyRoot must be a non-empty string');
  }
  if (bundle.platformSecrets.letsEncrypt != null) {
    if (typeof bundle.platformSecrets.letsEncrypt !== 'object') {
      throw new Error('Bundle.validate: bundle.platformSecrets.letsEncrypt must be an object');
    }
    if (typeof bundle.platformSecrets.letsEncrypt.atRestKey !== 'string' || bundle.platformSecrets.letsEncrypt.atRestKey.length === 0) {
      throw new Error('Bundle.validate: bundle.platformSecrets.letsEncrypt.atRestKey must be a non-empty string');
    }
  }
  if (bundle.platformSecrets.platform != null) {
    if (typeof bundle.platformSecrets.platform !== 'object') {
      throw new Error('Bundle.validate: bundle.platformSecrets.platform must be an object');
    }
    if (typeof bundle.platformSecrets.platform.piiHmacKey !== 'string' || bundle.platformSecrets.platform.piiHmacKey.length === 0) {
      throw new Error('Bundle.validate: bundle.platformSecrets.platform.piiHmacKey must be a non-empty string');
    }
  }
  validatePeerSecrets(bundle.platformSecrets.cluster);
  validateRqliteAuthSecrets(bundle.platformSecrets.rqlite);
  validateLedgerSecrets(bundle.platformSecrets.accountErasure);
  requireAll(bundle.rqlite, REQUIRED_RQLITE, 'bundle.rqlite');
  if (bundle.rqlite.joinAddresses !== undefined) validateJoinAddresses(bundle.rqlite.joinAddresses, 'Bundle.validate');
  return bundle;
}

/** v5 `platformSecrets.accountErasure`, when present: `ledger.hmacKey`, a non-empty string. */
function validateLedgerSecrets (accountErasure: unknown): void {
  if (accountErasure == null) return;
  const isMap = (v: unknown): v is Record<string, unknown> => v != null && typeof v === 'object' && !Array.isArray(v);
  if (!isMap(accountErasure) || !isMap(accountErasure.ledger)) {
    throw new Error('Bundle.validate: bundle.platformSecrets.accountErasure must be { ledger: { hmacKey } }');
  }
  const hmacKey = accountErasure.ledger.hmacKey;
  if (typeof hmacKey !== 'string' || hmacKey.length === 0) {
    throw new Error('Bundle.validate: bundle.platformSecrets.accountErasure.ledger.hmacKey must be a non-empty string');
  }
}

/** v4 `platformSecrets.cluster`, when present: a key and a known mode. */
function validatePeerSecrets (peer: unknown): void {
  if (peer == null) return;
  if (typeof peer !== 'object' || Array.isArray(peer)) {
    throw new Error('Bundle.validate: bundle.platformSecrets.cluster must be an object');
  }
  const { peerKey, peerAuth } = peer as Record<string, unknown>;
  if (typeof peerKey !== 'string' || peerKey.length === 0) {
    throw new Error('Bundle.validate: bundle.platformSecrets.cluster.peerKey must be a non-empty string');
  }
  if (typeof peerAuth !== 'string' || !PEER_AUTH_MODES.includes(peerAuth)) {
    throw new Error('Bundle.validate: bundle.platformSecrets.cluster.peerAuth must be one of ' + PEER_AUTH_MODES.join(', '));
  }
}

/** v4 `platformSecrets.rqlite`, when present: `auth` with a username, a password and a boolean `enforce`. */
function validateRqliteAuthSecrets (rqlite: unknown): void {
  if (rqlite == null) return;
  if (typeof rqlite !== 'object' || Array.isArray(rqlite)) {
    throw new Error('Bundle.validate: bundle.platformSecrets.rqlite must be an object');
  }
  const auth = (rqlite as Record<string, unknown>).auth;
  if (auth == null || typeof auth !== 'object' || Array.isArray(auth)) {
    throw new Error('Bundle.validate: bundle.platformSecrets.rqlite.auth must be an object');
  }
  const { username, password, enforce } = auth as Record<string, unknown>;
  if (typeof username !== 'string' || !RQLITE_USERNAME_RE.test(username)) {
    throw new Error('Bundle.validate: bundle.platformSecrets.rqlite.auth.username must match [A-Za-z0-9_-]{1,64}');
  }
  if (typeof password !== 'string' || password.length === 0) {
    throw new Error('Bundle.validate: bundle.platformSecrets.rqlite.auth.password must be a non-empty string');
  }
  if (typeof enforce !== 'boolean') {
    throw new Error('Bundle.validate: bundle.platformSecrets.rqlite.auth.enforce must be a boolean');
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

export { BUNDLE_VERSION, assemble, validate };
