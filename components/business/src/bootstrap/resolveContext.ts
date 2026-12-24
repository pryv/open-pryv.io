/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
/**
 * What `bin/bootstrap.js new-core` reads from the issuing core's config and
 * flags: the paths, the ack URL and the platform secrets a join bundle
 * carries. Kept apart from the CLI so the choice of secrets is unit-tested.
 */

import { weakSecretReason } from '../secretValues.ts';
import { explicitKeyBytes } from '../erasureLedger/config.ts';
import { readPeerAuth } from '../auth/peerSignature.ts';
import { readAuthConfig } from 'storages/engines/rqlite/src/auth.ts';
import { isBase64Key32 } from './Bundle.ts';
import type { PlatformSecretsAssembled } from './Bundle.ts';
import { nodeCertDaysFromConfig } from './ClusterCA.ts';

export const DEFAULT_CA_DIR = '/etc/pryv/ca';
export const DEFAULT_TOKENS_PATH = '/var/lib/pryv/bootstrap-tokens.json';

type ConfigReader = { get: (key: string) => unknown };
type CliArgs = Record<string, unknown>;

export interface BootstrapContext {
  caDir: string;
  /** `cluster.ca.nodeCertDays`: lifetime of the node certificates this core signs. */
  nodeCertDays: number;
  tokensPath: string;
  dnsDomain: string | null;
  ackUrlBase: string;
  secrets: {
    adminAccessKey: string;
    filesReadTokenSecret: string;
    keyRoot: string | null;
    letsEncryptAtRestKey: string | null;
    /** Join grant (secrets v8): `letsEncrypt.atRestKeyPrevious` (only with `letsEncrypt.atRestKey`). */
    letsEncryptAtRestKeyPrevious: string | null;
    piiHmacKey: string | null;
    peer: { peerKey: string; peerAuth: string } | null;
    rqliteAuth: { username: string; password: string; enforce: boolean } | null;
    ledgerHmacKey: string | null;
    /** Bundle v7: `auth.keyRootPrevious` (only with `auth.keyRoot`). */
    keyRootPrevious: string | null;
    /** Bundle v7: `services.mfa.methods.totp.secretsKey`. */
    totpSecretsKey: string | null;
    /** Bundle v7: `account.autoDeletion.transfer.identitySecretsKey`. */
    transferIdentitySecretsKey: string | null;
  };
  /**
   * `joinAddresses`: this core's Raft address (`core.ip:raftPort`) when it has
   * no `dns.domain` (DNSless multi-core): its joiners have no DNS discovery and
   * join the Raft cluster through it. Null with a `dns.domain` (discovery) or
   * without `core.ip`.
   */
  rqlite: { raftPort: number; httpPort: number; joinAddresses: string[] | null };
  /** `storages.engines.rqlite.tls.caFile`: the CA this core's rqlited trusts, or null (no Raft TLS). */
  trustedCaFile: string | null;
}

/**
 * Pull everything new-core needs out of config + flags into a single object.
 * Fails loudly when a required platform secret is still on its placeholder;
 * an optional secret on its placeholder (or unset) is left out of the bundle.
 */
export function resolveContext (config: ConfigReader, args: CliArgs): BootstrapContext {
  const caDir = firstString(args['ca-dir'], config.get('cluster:ca:path')) ?? DEFAULT_CA_DIR;
  const tokensPath = firstString(args['tokens-path'], config.get('cluster:tokens:path')) ?? DEFAULT_TOKENS_PATH;
  const nodeCertDays = nodeCertDaysFromConfig(config.get('cluster:ca:nodeCertDays'));

  const dnsDomain = firstString(config.get('dns:domain'));
  const ackUrlBase = firstString(config.get('core:url'), config.get('dnsLess:publicUrl'));
  if (ackUrlBase == null) {
    throw new Error('Cannot derive ack URL: set core.url or dnsLess.publicUrl in config');
  }

  const adminAccessKey = config.get('auth:adminAccessKey');
  const filesReadTokenSecret = config.get('auth:filesReadTokenSecret');
  if (!isUsableSecret(adminAccessKey)) {
    throw new Error('auth.adminAccessKey is not set (still on placeholder); cannot ship a bundle.');
  }
  if (!isUsableSecret(filesReadTokenSecret)) {
    throw new Error('auth.filesReadTokenSecret is not set (still on placeholder); cannot ship a bundle.');
  }

  // Bundle v6: auth.keyRoot, the root of the derived keys. A platform without
  // it sends none: the joiner derives from the admin key the bundle carries.
  // A set but unusable one is refused: the joiner would derive other keys.
  const rawKeyRoot = config.get('auth:keyRoot');
  const keyRoot = isUsableSecret(rawKeyRoot) ? rawKeyRoot : null;
  if (keyRoot == null && rawKeyRoot != null && rawKeyRoot !== '') {
    throw new Error('auth.keyRoot is set but is not a usable secret (placeholder or not a string); cannot ship a bundle.');
  }

  // letsEncrypt.atRestKey: joiners share the AES-GCM key that encrypts certs
  // and ACME account keys at rest in rqlite.
  const atRestKey = config.get('letsEncrypt:atRestKey');
  const letsEncryptAtRestKey = isUsableSecret(atRestKey) ? atRestKey : null;
  // Join grant (secrets v8): letsEncrypt.atRestKeyPrevious while a rotation of
  // atRestKey is under way, so a core joined meanwhile opens the rows still
  // sealed under the former key. A set but unusable value, or one equal to
  // atRestKey (the boot refuses both), is refused.
  const atRestKeyPrevious = optionalSecret(config.get('letsEncrypt:atRestKeyPrevious'), 'letsEncrypt.atRestKeyPrevious', isKey32Secret,
    'placeholder, not a string, or not base64 of 32 bytes');
  if (atRestKeyPrevious != null && letsEncryptAtRestKey != null && isBase64Key32(letsEncryptAtRestKey) &&
      Buffer.from(atRestKeyPrevious, 'base64').equals(Buffer.from(letsEncryptAtRestKey, 'base64'))) {
    throw new Error('letsEncrypt.atRestKeyPrevious equals letsEncrypt.atRestKey; cannot ship the platform secrets.');
  }

  // platform.piiHmacKey: joiners share the HMAC pepper of the hashed
  // PlatformDB tokens.
  const pepper = config.get('platform:piiHmacKey');
  const piiHmacKey = isUsableSecret(pepper) ? pepper : null;

  // Bundle v4: the core-to-core signing key and mode, and the platform
  // database credentials. A joiner then signs and accepts the same
  // core-to-core calls, and its rqlited presents the credentials when it
  // joins a cluster that requires them.
  const peerKey = config.get('cluster:peerKey');
  const peer = isUsableSecret(peerKey)
    ? { peerKey, peerAuth: readPeerAuth(config).mode }
    : null;
  const auth = readAuthConfig(config.get('storages:engines:rqlite:auth'));
  const rqliteAuth = auth != null && isUsableSecret(auth.password) ? auth : null;

  // Bundle v5: the erasure ledger key, when this core has one set (a valid
  // one: an invalid value stops the issuing core at boot anyway). A platform
  // whose ledger key is derived from the admin key sends none: the joiner
  // derives the same one from the admin key the bundle carries.
  const rawLedgerKey = config.get('accountErasure:ledger:hmacKey');
  const ledgerHmacKey = isUsableSecret(rawLedgerKey) && explicitKeyBytes(rawLedgerKey) != null ? rawLedgerKey.trim() : null;

  // Bundle v7: the previous key root and the pinned TOTP and transfer-identity
  // keys, when this core has them set: a joiner without them would read
  // neither the TOTP secrets nor the transfer identities. A set but unusable
  // value is refused (the joiner would derive other keys).
  const keyRootPrevious = optionalSecret(config.get('auth:keyRootPrevious'), 'auth.keyRootPrevious', isUsableSecret);
  const KEY32 = 'placeholder, not a string, or not base64 of 32 bytes';
  const totpSecretsKey = optionalSecret(config.get('services:mfa:methods:totp:secretsKey'), 'services.mfa.methods.totp.secretsKey', isKey32Secret, KEY32);
  const transferIdentitySecretsKey = optionalSecret(config.get('account:autoDeletion:transfer:identitySecretsKey'),
    'account.autoDeletion.transfer.identitySecretsKey', isKey32Secret, KEY32);

  const rawRaftPort = config.get('storages:engines:rqlite:raftPort');
  // A number, or the digits of an environment override.
  const raftPort = typeof rawRaftPort === 'number'
    ? rawRaftPort
    : (typeof rawRaftPort === 'string' && /^[0-9]+$/.test(rawRaftPort) ? Number(rawRaftPort) : 4002);
  const httpPort = httpPortFromUrl(config.get('storages:engines:rqlite:url')) ?? 4001;

  // Bundle v6 `rqlite.joinAddresses`: without a dns.domain the joiner has no
  // DNS discovery; it joins through this core's Raft address, which this
  // core's rqlited advertises (`-raft-adv-addr core.ip:raftPort`).
  const coreIp = firstString(config.get('core:ip'));
  const joinAddresses = dnsDomain == null && coreIp != null ? [raftAddress(coreIp, raftPort)] : null;

  return {
    caDir,
    nodeCertDays,
    tokensPath,
    dnsDomain,
    ackUrlBase,
    secrets: {
      adminAccessKey,
      filesReadTokenSecret,
      keyRoot,
      letsEncryptAtRestKey,
      letsEncryptAtRestKeyPrevious: letsEncryptAtRestKey == null ? null : atRestKeyPrevious,
      piiHmacKey,
      peer,
      rqliteAuth,
      ledgerHmacKey,
      keyRootPrevious: keyRoot == null ? null : keyRootPrevious,
      totpSecretsKey,
      transferIdentitySecretsKey
    },
    rqlite: { raftPort, httpPort, joinAddresses },
    trustedCaFile: trustedCaFileOf(config.get('storages:engines:rqlite:tls'))
  };
}

/** The platform secrets of an issuing core (`BootstrapContext.secrets`, or new-core's options). */
export interface SecretsInput {
  adminAccessKey: string;
  filesReadTokenSecret: string;
  /** `auth.keyRoot` of the issuing core. */
  keyRoot?: string | null;
  letsEncryptAtRestKey?: string | null;
  /** `letsEncrypt.atRestKeyPrevious` of the issuing core (secrets v8: a join grant only). */
  letsEncryptAtRestKeyPrevious?: string | null;
  piiHmacKey?: string | null;
  /** `cluster.peerKey` and `cluster.peerAuth` of the issuing core. */
  peer?: { peerKey: string; peerAuth: string } | null;
  /** `storages.engines.rqlite.auth` of the issuing core. */
  rqliteAuth?: { username: string; password: string; enforce: boolean } | null;
  /** `accountErasure.ledger.hmacKey` of the issuing core. */
  ledgerHmacKey?: string | null;
  /** `auth.keyRootPrevious` of the issuing core (v7). */
  keyRootPrevious?: string | null;
  /** `services.mfa.methods.totp.secretsKey` of the issuing core (v7). */
  totpSecretsKey?: string | null;
  /** `account.autoDeletion.transfer.identitySecretsKey` of the issuing core (v7). */
  transferIdentitySecretsKey?: string | null;
}

/**
 * The `platformSecrets` a joining core receives (in a bundle, or in a join
 * grant) from the issuing core's secrets: the two required ones, then each
 * optional one only when set (`keyRootPrevious` only with `keyRoot`,
 * `letsEncrypt.atRestKeyPrevious` only with `letsEncrypt.atRestKey`). A
 * bundle of the earlier form (`Bundle.assemble`) copies its own fields and
 * never takes `letsEncrypt.atRestKeyPrevious`.
 */
export function platformSecretsOf (secrets: SecretsInput): PlatformSecretsAssembled {
  const out: PlatformSecretsAssembled = {
    auth: { adminAccessKey: secrets.adminAccessKey, filesReadTokenSecret: secrets.filesReadTokenSecret }
  };
  if (secrets.keyRoot != null) out.auth.keyRoot = secrets.keyRoot;
  if (secrets.letsEncryptAtRestKey != null) {
    out.letsEncrypt = { atRestKey: secrets.letsEncryptAtRestKey };
    if (secrets.letsEncryptAtRestKeyPrevious != null) out.letsEncrypt.atRestKeyPrevious = secrets.letsEncryptAtRestKeyPrevious;
  }
  if (secrets.piiHmacKey != null) out.platform = { piiHmacKey: secrets.piiHmacKey };
  if (secrets.peer != null) out.cluster = { peerKey: secrets.peer.peerKey, peerAuth: secrets.peer.peerAuth };
  if (secrets.rqliteAuth != null) out.rqlite = { auth: { ...secrets.rqliteAuth } };
  if (secrets.ledgerHmacKey != null) out.accountErasure = { ledger: { hmacKey: secrets.ledgerHmacKey } };
  if (secrets.keyRootPrevious != null && secrets.keyRoot != null) out.auth.keyRootPrevious = secrets.keyRootPrevious;
  if (secrets.totpSecretsKey != null) out.mfa = { totpSecretsKey: secrets.totpSecretsKey };
  if (secrets.transferIdentitySecretsKey != null) out.account = { transferIdentitySecretsKey: secrets.transferIdentitySecretsKey };
  return out;
}

/** `caFile` of the `storages.engines.rqlite.tls` block, or null. */
function trustedCaFileOf (tls: unknown): string | null {
  return tls != null && typeof tls === 'object' ? firstString((tls as { caFile?: unknown }).caFile) : null;
}

/** `host:port`, an IPv6 host in brackets. */
export function raftAddress (host: string, port: number): string {
  const bare = host.trim().replace(/^\[|\]$/g, '');
  return (bare.includes(':') ? `[${bare}]` : bare) + ':' + port;
}

/** A set, non-placeholder secret value. */
export function isUsableSecret (v: unknown): v is string {
  return typeof v === 'string' && v.length > 0 && !v.includes('REPLACE') && weakSecretReason(v) == null;
}

/**
 * A usable secret that is a key of 32 bytes (the TOTP and transfer-identity
 * keys), read as their resolvers and the bundle's validation read it.
 */
function isKey32Secret (v: unknown): v is string {
  return isUsableSecret(v) && isBase64Key32(v);
}

/** An optional secret: null when unset, the value when usable, else refused (the message names the setting, never the value). */
function optionalSecret (raw: unknown, name: string, usable: (v: unknown) => v is string, expected = 'placeholder or not a string'): string | null {
  if (raw == null || raw === '') return null;
  if (!usable(raw)) throw new Error(name + ' is set but is not a usable value (' + expected + '); cannot ship a bundle.');
  return raw;
}

/** The port of an rqlite HTTP URL (explicit, or the scheme's default), or null. */
export function httpPortFromUrl (url: unknown): number | null {
  if (typeof url !== 'string' || url.length === 0) return null;
  try {
    const u = new URL(url);
    if (u.port) return Number(u.port);
    if (u.protocol === 'https:') return 443;
    if (u.protocol === 'http:') return 80;
    return null;
  } catch {
    return null;
  }
}

/** The first argument that is a non-empty string, or null (the CLI's `a || b || null`). */
function firstString (...values: unknown[]): string | null {
  for (const v of values) if (typeof v === 'string' && v.length > 0) return v;
  return null;
}
