/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
/**
 * Bootstrap CLI orchestration, decoupled from arg parsing and config
 * loading.
 *
 * `bin/bootstrap.js` is the operator-facing entry point: it parses argv,
 * initialises @pryv/boiler, pulls platform secrets out of the running
 * config (`resolveContext.ts`), then calls into this module. Everything that
 * talks to the file system, the cluster CA, PlatformDB and the rqlite HTTP
 * API lives here so it can be unit-tested with a fake PlatformDB, a fake
 * fetch and tmp directories: no boiler, no rqlited.
 */

const fs = require('node:fs');
const path = require('node:path');
const yaml = require('js-yaml');

const ClusterCA = require('./ClusterCA.ts').default;
const Bundle = require('./Bundle.ts');
const BundleEncryption = require('./BundleEncryption.ts');
const TokenStore = require('./TokenStore.ts').default;
const DnsRegistration = require('./DnsRegistration.ts');
const { sha256Fingerprint } = require('./applyBundle.ts');
const { coreIdProblem, peerUrlProblem } = require('platform/src/coreIdentity.ts');

// PlatformDB handle: passed through to DnsRegistration; read here only for
// the existing-core check and the rollback snapshot.
type PlatformDBLike = unknown;
type Row = Record<string, unknown>;
type PlatformRows = {
  getCoreInfo: (id: string) => Promise<Row | null>;
  setCoreInfo: (id: string, info: Row) => Promise<unknown>;
  getDnsRecord: (sub: string) => Promise<Row | null>;
  setDnsRecord: (sub: string, rec: Row) => Promise<unknown>;
  deleteDnsRecord: (sub: string) => Promise<unknown>;
};

const LSC_SUBDOMAIN = 'lsc';

/** Printed by `revoke-token`: what revoking does and does not undo. */
const REVOKE_WARNING =
  'WARNING: revoking stops the ack and (with --ip) removes the pre-registration. ' +
  'It does NOT invalidate what the bundle carries: the platform admin key, the other ' +
  'platform secrets and a cluster node certificate valid for a year. If the bundle and ' +
  'its passphrase may have been read, or were delivered to a host you no longer trust, ' +
  'follow "If a bundle may have been exposed" in SINGLE-TO-MULTIPLE.md (rotate the ' +
  'platform secrets, re-issue the cluster CA and node certificates).';

interface NewCoreOpts {
  platformDB: PlatformDBLike;
  caDir: string;
  /** `cluster.ca.nodeCertDays`: lifetime of the node certificate (default 365). */
  nodeCertDays?: number;
  tokensPath: string;
  dnsDomain?: string | null;
  ackUrlBase: string;
  secrets: {
    adminAccessKey: string;
    filesReadTokenSecret: string;
    /** `auth.keyRoot` of the issuing core. */
    keyRoot?: string | null;
    letsEncryptAtRestKey?: string | null;
    piiHmacKey?: string | null;
    /** `cluster.peerKey` and `cluster.peerAuth` of the issuing core. */
    peer?: { peerKey: string; peerAuth: string } | null;
    /** `storages.engines.rqlite.auth` of the issuing core. */
    rqliteAuth?: { username: string; password: string; enforce: boolean } | null;
    /** `accountErasure.ledger.hmacKey` of the issuing core. */
    ledgerHmacKey?: string | null;
    /** `auth.keyRootPrevious` of the issuing core (bundle v7). */
    keyRootPrevious?: string | null;
    /** `services.mfa.methods.totp.secretsKey` of the issuing core (bundle v7). */
    totpSecretsKey?: string | null;
    /** `account.autoDeletion.transfer.identitySecretsKey` of the issuing core (bundle v7). */
    transferIdentitySecretsKey?: string | null;
  };
  /** `joinAddresses`: the issuing core's Raft address(es), sent to a joiner without DNS discovery. */
  rqlite: { raftPort: number; httpPort: number; joinAddresses?: string[] | null };
  coreId: string;
  ip: string;
  url?: string | null;
  hosting?: string | null;
  outPath: string;
  ttlMs?: number;
  /** Accept an http: `url` (development and test clusters only). */
  allowInsecurePeerUrl?: boolean;
  /** Re-issue for a core id that already has a core-info row. */
  replace?: boolean;
  /** Whether an account holds a name: a new core id under it is refused. */
  isNameHeldByAccount?: (name: string) => Promise<boolean>;
  /**
   * The CA certificate this core's rqlited trusts
   * (`storages.engines.rqlite.tls.caFile`): the cluster CA of `caDir` must be
   * that one. Null: not compared (this core has no Raft TLS).
   */
  trustedCaFile?: string | null;
}

interface InitCaHolderOpts {
  caDir: string;
  /** `cluster.ca.nodeCertDays`: lifetime of this core's node certificate (default 365). */
  nodeCertDays?: number;
  tlsDir: string;
  coreId: string;
  ip?: string | null;
  hostname?: string | null;
  writeConfig?: boolean;
  overridePath?: string | null;
}

interface TlsPaths { caFile: string; certFile: string; keyFile: string }

const ACK_PATH = '/system/admin/cores/ack';
const TLS_FILE_NAMES = { ca: 'ca.crt', cert: 'node.crt', key: 'node.key' };
const OVERRIDE_HEADER_PREFIX =
  '# Generated/updated by `bin/bootstrap.js init-ca-holder` on ';
const OVERRIDE_HEADER_SUFFIX =
  '.\n# Other keys (if any) are preserved across re-runs.\n\n';

/**
 * Issue a bootstrap bundle for a new core. Pre-registers the core in
 * PlatformDB + DNS, mints a one-time join token, generates a node cert
 * signed by the cluster CA, encrypts everything with a generated passphrase
 * and writes the armored payload to `outPath`.
 *
 * Refuses an invalid core id or url, a core that does not hold the cluster CA
 * (`issuingCaProblem`: no CA in `caDir`, or not the CA this core's rqlited
 * trusts; the CA is created by `init-ca-holder` only), a core id that
 * already has a core-info row unless `replace` is set, and a new core id
 * that an account holds as its name. `replace` revokes the earlier
 * unconsumed tokens for that id (not given back on a rollback). The node
 * cert fingerprint is recorded with the token, so the ack must present it.
 *
 * On any failure once the token is minted, rolls back: revokes the token it
 * minted and restores the previous rows (or unregisters a new core). A
 * rollback failure is swallowed; the original error is thrown.
 *
 * Returns the bundle path, the generated passphrase, the token expiry and the
 * ack URL.
 *
 * @param opts.platformDB
 * @param opts.caDir
 * @param [opts.nodeCertDays] - node certificate lifetime (`cluster.ca.nodeCertDays`; default 365)
 * @param opts.tokensPath
 * @param opts.dnsDomain
 * @param opts.ackUrlBase             - e.g. 'https://core-a.ex.com'
 * @param opts.secrets
 * @param opts.secrets.adminAccessKey
 * @param opts.secrets.filesReadTokenSecret
 * @param [opts.secrets.keyRoot=null] - propagated to bundle.platformSecrets.auth.keyRoot when set
 * @param [opts.secrets.letsEncryptAtRestKey=null] - propagated to bundle.platformSecrets.letsEncrypt.atRestKey when set
 * @param [opts.secrets.piiHmacKey=null] - propagated to bundle.platformSecrets.platform.piiHmacKey when set
 * @param [opts.secrets.peer=null] - propagated to bundle.platformSecrets.cluster when set
 * @param [opts.secrets.rqliteAuth=null] - propagated to bundle.platformSecrets.rqlite.auth when set
 * @param [opts.secrets.ledgerHmacKey=null] - propagated to bundle.platformSecrets.accountErasure.ledger.hmacKey when set
 * @param [opts.secrets.keyRootPrevious=null] - propagated to bundle.platformSecrets.auth.keyRootPrevious when set with keyRoot (v7)
 * @param [opts.secrets.totpSecretsKey=null] - propagated to bundle.platformSecrets.mfa.totpSecretsKey when set (v7)
 * @param [opts.secrets.transferIdentitySecretsKey=null] - propagated to bundle.platformSecrets.account.transferIdentitySecretsKey when set (v7)
 * @param opts.rqlite
 * @param opts.rqlite.raftPort
 * @param opts.rqlite.httpPort
 * @param [opts.rqlite.joinAddresses] - propagated to bundle.rqlite.joinAddresses when set
 * @param opts.coreId
 * @param opts.ip
 * @param [opts.url=null]
 * @param [opts.hosting=null]
 * @param opts.outPath
 * @param [opts.ttlMs] - token TTL; undefined = TokenStore default (24h)
 * @param [opts.allowInsecurePeerUrl=false] - see `NewCoreOpts`
 * @param [opts.replace=false] - see `NewCoreOpts`
 * @param [opts.isNameHeldByAccount] - see `NewCoreOpts`
 * @param [opts.trustedCaFile=null] - see `NewCoreOpts`
 */
async function newCore (opts: NewCoreOpts) {
  requireOpts(opts, ['platformDB', 'caDir', 'tokensPath', 'ackUrlBase', 'secrets', 'rqlite', 'coreId', 'ip', 'outPath']);
  const {
    platformDB, caDir, nodeCertDays, tokensPath, dnsDomain = null, ackUrlBase,
    secrets, rqlite, coreId, ip, url = null, hosting = null, outPath, ttlMs,
    allowInsecurePeerUrl = false, replace = false, isNameHeldByAccount, trustedCaFile = null
  } = opts;
  const rows = platformDB as PlatformRows;

  // The id becomes a DNS label and a certificate name; the url receives the
  // admin key from the other cores. Refuse before anything is written.
  const idProblem = coreIdProblem(coreId);
  if (idProblem != null) throw new Error('new-core: ' + idProblem);
  if (url != null) {
    const urlProblem = peerUrlProblem(url, { allowInsecure: allowInsecurePeerUrl });
    if (urlProblem != null) throw new Error('new-core: ' + urlProblem);
  }
  // Without a dns.domain the new core has no DNS discovery: the bundle must
  // carry a Raft address to join through, or the new core's rqlited could
  // never join the platform's cluster (after its ack had marked it up).
  if (!dnsDomain && !(Array.isArray(rqlite.joinAddresses) && rqlite.joinAddresses.length > 0)) {
    throw new Error('new-core: this core has no dns.domain (DNSless multi-core) and no core.ip: the new core would have no ' +
      'Raft address to join the platform\'s cluster through. Set core.ip on this core (the address the other cores reach ' +
      'its Raft port on, see SINGLE-TO-MULTIPLE.md), restart it, and issue the bundle again.');
  }
  // The node certificate must be signed by the platform's cluster CA: the
  // other cores' Raft TLS refuses any other, after the ack spent the token.
  // new-core never creates a CA (`init-ca-holder` does, on the CA holder).
  const ca = new ClusterCA(nodeCertDays != null ? { dir: caDir, nodeValidityDays: nodeCertDays } : { dir: caDir });
  const caProblem = issuingCaProblem(ca, trustedCaFile);
  if (caProblem != null) throw new Error('new-core: ' + caProblem);

  // An existing row is a live or already issued core: overwriting it would
  // repoint its records, and a rollback would delete them.
  const previousInfo = await rows.getCoreInfo(coreId);
  if (previousInfo != null && !replace) {
    throw new Error(`new-core: core "${coreId}" is already registered. If its earlier bundle was never used, ` +
      `run \`revoke-token ${coreId} --ip <ip>\` first; to re-issue for this id anyway, pass --replace.`);
  }
  // The id becomes `<id>.<domain>`, answered before usernames: a new core
  // under an account's name would take that account's host.
  if (previousInfo == null && isNameHeldByAccount != null && await isNameHeldByAccount(coreId)) {
    throw new Error(`new-core: an account holds the name "${coreId}"; choose another core id`);
  }
  const snapshot = previousInfo == null
    ? null
    : { info: previousInfo, record: await rows.getDnsRecord(coreId), lsc: await rows.getDnsRecord(LSC_SUBDOMAIN) };

  // 1. Node cert signed by the cluster CA (checked above).
  const hostname = dnsDomain ? `${coreId}.${dnsDomain}` : coreId;
  const { certPem, keyPem } = ca.issueNodeCert({ coreId, ip, hostname });

  // 2. One-time join token, bound to the node cert's fingerprint. Its hash is
  //    persisted to tokensPath; the raw token goes into the bundle only,
  //    never logged.
  const tokenStore = new TokenStore({ path: tokensPath });
  if (replace) tokenStore.revokeByCoreId(coreId);
  const certFingerprint = sha256Fingerprint(certPem);
  const minted = tokenStore.mint(ttlMs != null ? { coreId, ttlMs, certFingerprint } : { coreId, certFingerprint });

  // 3. Pre-register in PlatformDB + DNS. Past this point we own rollback.
  let registered = false;
  try {
    registered = true;
    await DnsRegistration.registerNewCore({ platformDB, coreId, ip, url, hosting, replacedIp: typeof previousInfo?.ip === 'string' ? previousInfo.ip : null });

    const ackUrl = ackUrlBase.replace(/\/+$/, '') + ACK_PATH;
    const platformSecrets: {
      auth: { adminAccessKey: string; filesReadTokenSecret: string; keyRoot?: string; keyRootPrevious?: string };
      letsEncrypt?: { atRestKey: string };
      platform?: { piiHmacKey: string };
      cluster?: { peerKey: string; peerAuth: string };
      rqlite?: { auth: { username: string; password: string; enforce: boolean } };
      accountErasure?: { ledger: { hmacKey: string } };
      mfa?: { totpSecretsKey: string };
      account?: { transferIdentitySecretsKey: string };
    } = {
      auth: {
        adminAccessKey: secrets.adminAccessKey,
        filesReadTokenSecret: secrets.filesReadTokenSecret
      }
    };
    if (secrets.keyRoot != null) platformSecrets.auth.keyRoot = secrets.keyRoot;
    if (secrets.letsEncryptAtRestKey != null) {
      platformSecrets.letsEncrypt = { atRestKey: secrets.letsEncryptAtRestKey };
    }
    if (secrets.piiHmacKey != null) {
      platformSecrets.platform = { piiHmacKey: secrets.piiHmacKey };
    }
    if (secrets.peer != null) {
      platformSecrets.cluster = { peerKey: secrets.peer.peerKey, peerAuth: secrets.peer.peerAuth };
    }
    if (secrets.rqliteAuth != null) {
      platformSecrets.rqlite = { auth: { ...secrets.rqliteAuth } };
    }
    if (secrets.ledgerHmacKey != null) {
      platformSecrets.accountErasure = { ledger: { hmacKey: secrets.ledgerHmacKey } };
    }
    // Bundle v7 (stamped only when one of these is present).
    if (secrets.keyRootPrevious != null && secrets.keyRoot != null) platformSecrets.auth.keyRootPrevious = secrets.keyRootPrevious;
    if (secrets.totpSecretsKey != null) platformSecrets.mfa = { totpSecretsKey: secrets.totpSecretsKey };
    if (secrets.transferIdentitySecretsKey != null) {
      platformSecrets.account = { transferIdentitySecretsKey: secrets.transferIdentitySecretsKey };
    }
    const bundle = Bundle.assemble({
      cluster: {
        domain: dnsDomain || '',
        ackUrl,
        joinToken: minted.token,
        caCertPem: ca.getCACertPem()
      },
      node: { id: coreId, ip, hosting, url, certPem, keyPem },
      platformSecrets,
      rqlite: { raftPort: rqlite.raftPort, httpPort: rqlite.httpPort, joinAddresses: rqlite.joinAddresses ?? null }
    });

    const passphrase = BundleEncryption.generatePassphrase();
    const armored = BundleEncryption.encrypt(bundle, passphrase);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, armored, { mode: 0o600 });

    return {
      outPath,
      passphrase,
      expiresAt: minted.expiresAt,
      ackUrl
    };
  } catch (err) {
    if (registered) {
      try {
        if (snapshot != null) {
          await restoreRows(rows, coreId, snapshot);
        } else {
          await DnsRegistration.unregisterNewCore({ platformDB, coreId, ip });
        }
      } catch (_) { /* swallow rollback failure: surface the original error */ }
    }
    try { tokenStore.revoke(minted.token); } catch (_) { /* same */ }
    throw err;
  }
}

/**
 * Why this core cannot issue a node certificate for the platform, or null:
 * its `caDir` holds no cluster CA (key and certificate), the CA files cannot
 * be read by this user (said as such, not as "not the holder"), or the CA is
 * none of the certificates its rqlited trusts (`trustedCaFile`, one or more
 * PEM certificates compared by SHA-256 fingerprint; not compared when null).
 * Reads only.
 */
function issuingCaProblem (ca: InstanceType<typeof ClusterCA>, trustedCaFile: string | null): string | null {
  const missing: string[] = [];
  for (const file of [ca.caKeyPath, ca.caCertPath]) {
    try {
      fs.accessSync(file, fs.constants.R_OK);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        // On the CA holder, run by another user than the one owning the CA dir (0700): not "not the holder".
        return `cannot read the cluster CA in ${ca.dir} (${file}: ${code ?? (err as Error).message}): run new-core as the user ` +
          'that owns the CA directory (the one that ran `bin/bootstrap.js init-ca-holder`).';
      }
      missing.push(file);
    }
  }
  if (missing.length > 0) {
    return `this core does not hold the cluster CA (${missing.join(' and ')} not found). Run new-core on the CA holder, ` +
      'the core where `bin/bootstrap.js init-ca-holder` created the cluster CA (see SINGLE-TO-MULTIPLE.md), or pass ' +
      '--ca-dir with its directory. new-core never creates a CA: a node certificate signed by another CA is refused ' +
      'by the platform\'s cores when the new core joins.';
  }
  if (trustedCaFile == null) return null;
  let trusted: string;
  try {
    trusted = fs.readFileSync(trustedCaFile, 'utf8');
  } catch (err) {
    return `cannot read the CA certificate this core's rqlited trusts (storages.engines.rqlite.tls.caFile ${trustedCaFile}; ` +
      `a relative path is read from this command's working directory): ${(err as Error).message}`;
  }
  // The trusted file may hold several CA certificates (a CA rotation trusts the old and the new): any one matches.
  const held = sha256Fingerprint(ca.getCACertPem());
  const blocks = trusted.match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g) ?? [];
  if (!blocks.some((pem) => sha256Fingerprint(pem) === held)) {
    return `the CA in ${ca.dir} is not the cluster CA this core's rqlited trusts (storages.engines.rqlite.tls.caFile ` +
      `${trustedCaFile}): a node certificate it signs would be refused by the platform's cores. Use the cluster CA's ` +
      'directory (--ca-dir), on the CA holder (the core where `bin/bootstrap.js init-ca-holder` created it).';
  }
  return null;
}

async function restoreRows (rows: PlatformRows, coreId: string, snapshot: { info: Row; record: Row | null; lsc: Row | null }) {
  await rows.setCoreInfo(coreId, snapshot.info);
  for (const [sub, rec] of [[coreId, snapshot.record], [LSC_SUBDOMAIN, snapshot.lsc]] as Array<[string, Row | null]>) {
    if (rec != null) await rows.setDnsRecord(sub, rec);
    else await rows.deleteDnsRecord(sub);
  }
}

/**
 * The tokens neither consumed nor expired (core id, issue and expiry times;
 * never the raw token).
 * @param opts.tokensPath
 */
function listTokens ({ tokensPath }: { tokensPath: string }) {
  if (!tokensPath) throw new Error('listTokens: tokensPath is required');
  return new TokenStore({ path: tokensPath }).listActive();
}

/**
 * Revoke the unconsumed tokens for `coreId`. When `platformDB` and `ip` are
 * given, also undoes the DNS + PlatformDB pre-registration (see
 * `DnsRegistration.unregisterNewCore`). Nothing the bundle carries is
 * invalidated; `warning` says so for the operator.
 *
 * @param opts.tokensPath
 * @param opts.coreId
 * @param [opts.platformDB]
 * @param [opts.ip]
 */
async function revokeToken ({ tokensPath, coreId, platformDB = null, ip = null }: { tokensPath: string; coreId: string; platformDB?: PlatformDBLike | null; ip?: string | null }) {
  if (!tokensPath) throw new Error('revokeToken: tokensPath is required');
  if (!coreId) throw new Error('revokeToken: coreId is required');

  const tokensRevoked = new TokenStore({ path: tokensPath }).revokeByCoreId(coreId);

  let unregister = null;
  if (platformDB != null && ip != null) {
    unregister = await DnsRegistration.unregisterNewCore({ platformDB, coreId, ip });
  }
  return { tokensRevoked, unregister, warning: REVOKE_WARNING };
}

/**
 * Initialise the CA-holder core's own TLS material so it can serve mTLS to
 * joining cores' rqlited peers.
 *
 * Idempotent. Ensures the cluster CA; when ca.crt, node.crt and node.key are
 * not all in `tlsDir`, mints a node cert for `coreId` and writes the three;
 * when `writeConfig` is true, merges a `storages.engines.rqlite.tls.*` block
 * into `overridePath` unless it already matches. A re-run leaves existing
 * files as they are.
 *
 * Symmetric with `applyBundle`: the joiner's TLS layout is `<tlsDir>/ca.crt`,
 * `node.crt`, `node.key` with the same modes (ca 0644, cert 0644, key 0600).
 * `verifyClient: true` is set on both ends: that mTLS-on-both-ends invariant
 * is what this helper enforces.
 *
 * @param opts.caDir - cluster CA dir (`ClusterCA` ensures this).
 * @param [opts.nodeCertDays] - node certificate lifetime (`cluster.ca.nodeCertDays`; default 365)
 * @param opts.tlsDir - where ca.crt / node.crt / node.key go.
 * @param opts.coreId - this core's identifier.
 * @param [opts.ip=null] - IP SAN for the node cert (for direct-IP peers).
 * @param [opts.hostname=null] - extra DNS SAN (e.g. `<id>.<domain>`).
 * @param [opts.writeConfig=true] - merge `storages.engines.rqlite.tls.*` into overridePath.
 * @param [opts.overridePath=null] - path to override-config.yml; required when writeConfig is true.
 * @returns `{ caCreated, tlsCreated, configUpdated, tlsPaths }`
 */
async function initCaHolder (opts: InitCaHolderOpts) {
  requireOpts(opts, ['caDir', 'tlsDir', 'coreId']);
  const {
    caDir, nodeCertDays, tlsDir, coreId,
    ip = null, hostname = null,
    writeConfig = true, overridePath = null
  } = opts;
  if (writeConfig && !overridePath) {
    throw new Error('initCaHolder: overridePath is required when writeConfig is true');
  }

  const ca = new ClusterCA(nodeCertDays != null ? { dir: caDir, nodeValidityDays: nodeCertDays } : { dir: caDir });
  const ensured = ca.ensure();

  const caFile = path.join(tlsDir, TLS_FILE_NAMES.ca);
  const certFile = path.join(tlsDir, TLS_FILE_NAMES.cert);
  const keyFile = path.join(tlsDir, TLS_FILE_NAMES.key);
  const tlsPaths = { caFile, certFile, keyFile };

  // Idempotency: if all three files exist, treat the TLS half as already done.
  const tlsAlreadyPresent = fs.existsSync(caFile) && fs.existsSync(certFile) && fs.existsSync(keyFile);
  let tlsCreated = false;
  if (!tlsAlreadyPresent) {
    fs.mkdirSync(tlsDir, { recursive: true, mode: 0o700 });
    const { certPem, keyPem } = ca.issueNodeCert({ coreId, ip, hostname });
    fs.writeFileSync(caFile, ca.getCACertPem(), { mode: 0o644 });
    fs.writeFileSync(certFile, certPem, { mode: 0o644 });
    fs.writeFileSync(keyFile, keyPem, { mode: 0o600 });
    tlsCreated = true;
  }

  let configUpdated = false;
  if (writeConfig) {
    configUpdated = mergeRqliteTlsIntoOverride(overridePath!, tlsPaths);
  }

  return {
    caCreated: ensured.created,
    tlsCreated,
    configUpdated,
    tlsPaths
  };
}

/**
 * Read-modify-write `overridePath`, merging `storages.engines.rqlite.tls.*`
 * with the supplied paths and `verifyClient: true`. Preserves any existing
 * keys. Returns true when the file was created or its contents changed.
 */
function mergeRqliteTlsIntoOverride (overridePath: string, tlsPaths: TlsPaths): boolean {
  let current: { storages?: { engines?: { rqlite?: { tls?: TlsPaths & { verifyClient?: boolean }; [k: string]: unknown }; [k: string]: unknown }; [k: string]: unknown }; [k: string]: unknown } = {};
  if (fs.existsSync(overridePath)) {
    const raw = fs.readFileSync(overridePath, 'utf8');
    const parsed = yaml.load(raw);
    if (parsed != null && typeof parsed === 'object') current = parsed as typeof current;
  } else {
    fs.mkdirSync(path.dirname(overridePath), { recursive: true });
  }

  const desired = {
    caFile: tlsPaths.caFile,
    certFile: tlsPaths.certFile,
    keyFile: tlsPaths.keyFile,
    verifyClient: true
  };

  current.storages ??= {};
  current.storages!.engines ??= {};
  current.storages!.engines!.rqlite ??= {};
  const existing = current.storages!.engines!.rqlite!.tls;
  const alreadyMatches = existing != null &&
    existing.caFile === desired.caFile &&
    existing.certFile === desired.certFile &&
    existing.keyFile === desired.keyFile &&
    existing.verifyClient === true;
  if (alreadyMatches) return false;

  current.storages!.engines!.rqlite!.tls = Object.assign({}, existing, desired);
  const header = OVERRIDE_HEADER_PREFIX + new Date().toISOString() + OVERRIDE_HEADER_SUFFIX;
  fs.writeFileSync(
    overridePath,
    header + yaml.dump(current, { lineWidth: 200 }),
    { mode: 0o600 }
  );
  return true;
}

function requireOpts (opts: object | null | undefined, keys: string[]) {
  if (opts == null || typeof opts !== 'object') {
    throw new Error('cliOps: opts is required');
  }
  const rec = opts as Record<string, unknown>;
  for (const k of keys) {
    if (rec[k] == null) throw new Error(`cliOps: opts.${k} is required`);
  }
}

// Max number of Raft log entries a non-voter may lag the leader by and still
// be considered "caught up" for promotion. Small but non-zero: replication is
// asynchronous, so a few entries of drift at the instant we check is normal.
const MAX_PROMOTE_LAG = 50;

interface NodeInfo {
  voter?: boolean;
  reachable?: boolean;
  api_addr?: string;
}

interface PromoteCoreOpts {
  rqliteBaseUrl: string;
  coreId: string;
  force?: boolean;
  /** The target's applied Raft index, read ON the target (`applied-index`). */
  targetAppliedIndex?: number | null;
  /** `Authorization` header for the leader's HTTP API (`storages.engines.rqlite.auth`); null: none. */
  authHeader?: string | null;
  fetchImpl?: typeof fetch;
}

/** Request headers carrying `authHeader` when set. */
function rqliteHeaders (authHeader: string | null | undefined, extra: Record<string, string> = {}): Record<string, string> {
  return authHeader != null ? { ...extra, authorization: authHeader } : extra;
}

/**
 * Promote a non-voting core to a voter via the leader's rqlite HTTP API.
 *
 * rqlite has no in-place promotion: the leader removes the node from the Raft
 * configuration, then the operator restarts the target with `core.nonVoter`
 * unset so it rejoins as a voter. This function performs the validated,
 * leader-side removal; the caller prints the operator the target-side steps.
 *
 * Guards (all overridable with `force`, except an already-voter / missing node):
 *   - target must be a non-voter that is currently reachable,
 *   - target must be caught up with the leader (within MAX_PROMOTE_LAG),
 *   - the resulting cluster must NOT be exactly 2 voters (the 2-of-2 quorum
 *     trap): run >=3 voters for real fault tolerance.
 *
 * Only the leader's own rqlite HTTP API is contacted: each core's HTTP API
 * listens on loopback, so a peer's is not reachable. The caught-up check
 * compares the leader's applied index with `targetAppliedIndex`, which the
 * operator reads on the target with `applied-index`.
 *
 * @param opts.rqliteBaseUrl        - leader's rqlite HTTP base, e.g. http://127.0.0.1:4001
 * @param opts.coreId               - id of the non-voter to promote
 * @param [opts.force]              - override the reachability/lag/2-voter guards (and the
 *                                    missing applied index)
 * @param [opts.targetAppliedIndex] - the target's applied index (read on the target)
 * @param [opts.authHeader]         - credentials for the leader's HTTP API, when it requires them
 * @param [opts.fetchImpl]          - injectable fetch (tests)
 */
async function promoteCore (opts: PromoteCoreOpts) {
  requireOpts(opts, ['rqliteBaseUrl', 'coreId']);
  const { rqliteBaseUrl, coreId, force = false, targetAppliedIndex = null, authHeader = null, fetchImpl = fetch } = opts;
  const base = rqliteBaseUrl.replace(/\/$/, '');

  const res = await fetchImpl(`${base}/nodes?nonvoters`, { headers: rqliteHeaders(authHeader) });
  if (res.status === 401) {
    throw new Error(`cannot read cluster nodes from ${base}: HTTP 401, the rqlite HTTP API refused the credentials ` +
      `(${authHeader != null ? 'check' : 'set'} storages.engines.rqlite.auth on this core)`);
  }
  if (!res.ok) throw new Error(`cannot read cluster nodes from ${base}: HTTP ${res.status}`);
  const nodes = await res.json() as Record<string, NodeInfo>;

  const target = nodes[coreId];
  if (target == null) throw new Error(`core "${coreId}" is not in the cluster`);
  if (target.voter === true) throw new Error(`core "${coreId}" is already a voter`);
  if (target.reachable !== true && !force) {
    throw new Error(`core "${coreId}" is not reachable from the leader — refusing to promote an unreachable node (pass --force to override)`);
  }

  const voterCount = Object.values(nodes).filter((n) => n.voter === true).length;
  const afterPromotion = voterCount + 1;
  if (afterPromotion === 2 && !force) {
    throw new Error(
      `promoting "${coreId}" would create a 2-voter cluster (quorum 2-of-2: either core dying is an outage). ` +
      'Run >=3 voters for fault tolerance, or pass --force to override.'
    );
  }

  // Caught-up check: the leader's applied index against the one the operator
  // read on the target. The target's own HTTP API is never contacted.
  let lag: number | null = null;
  if (targetAppliedIndex != null) {
    if (!Number.isInteger(targetAppliedIndex) || targetAppliedIndex < 0) {
      throw new Error(`target applied index must be a non-negative integer (got ${JSON.stringify(targetAppliedIndex)})`);
    }
    const lApplied = await readAppliedIndex(base, fetchImpl, authHeader);
    if (lApplied != null) lag = lApplied - targetAppliedIndex;
  }
  if (lag == null && !force) {
    throw new Error(`could not verify "${coreId}" is caught up with the leader: run \`node bin/bootstrap.js applied-index\` on "${coreId}" ` +
      'and pass its value with --target-applied-index <n>, or pass --force to skip the check');
  }
  if (lag != null && lag > MAX_PROMOTE_LAG && !force) {
    throw new Error(`core "${coreId}" is behind the leader by ${lag} entries — wait for it to catch up, or pass --force`);
  }

  const del = await fetchImpl(`${base}/remove`, {
    method: 'DELETE',
    headers: rqliteHeaders(authHeader, { 'content-type': 'application/json' }),
    body: JSON.stringify({ id: coreId })
  });
  if (!del.ok) throw new Error(`leader /remove failed for "${coreId}": HTTP ${del.status}`);

  return { coreId, voterCountBefore: voterCount, voterCountAfter: afterPromotion, lag };
}

interface RaftStatus { store?: { raft?: { applied_index?: number } } }

/**
 * Applied Raft index of the rqlite answering at `base` (`/status`), or null.
 * `authHeader`: credentials for its HTTP API, when it requires them.
 */
async function readAppliedIndex (base: string, fetchImpl: typeof fetch = fetch, authHeader: string | null = null): Promise<number | null> {
  try {
    const res = await fetchImpl(`${base.replace(/\/$/, '')}/status`, { headers: rqliteHeaders(authHeader) });
    if (!res.ok) return null;
    const applied = ((await res.json()) as RaftStatus)?.store?.raft?.applied_index;
    return Number.isFinite(applied) ? applied as number : null;
  } catch {
    return null;
  }
}

export { ACK_PATH, TLS_FILE_NAMES, REVOKE_WARNING, newCore, listTokens, revokeToken, initCaHolder, promoteCore, readAppliedIndex };
