/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
import type { SecretsInput } from './resolveContext.ts';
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
const NodeCertLedger = require('./NodeCertLedger.ts').default;
const DnsRegistration = require('./DnsRegistration.ts');
const { createKeyAndRequest, checkRequest } = require('./NodeKey.ts');
const { sha256Fingerprint, renewalsText, RENEWALS_FILE_NAME } = require('./applyBundle.ts');
const { platformSecretsOf } = require('./resolveContext.ts');
const { writeFileAtomic } = require('./fileLock.ts');
const { coreIdProblem, peerUrlProblem, reservedCoreIdProblem } = require('platform/src/coreIdentity.ts');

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

/**
 * Printed by `revoke-token` when it revoked the unused token of a bundle of
 * the earlier form (version 7 or below, issued by an earlier release): what
 * revoking does and does not undo.
 */
const REVOKE_WARNING =
  'WARNING: a bundle of the earlier form (version 7 or below, issued by an earlier release) was revoked: ' +
  'revoking stops its ack and (with --ip) removes the pre-registration. ' +
  'It does NOT invalidate what that bundle carries: the platform admin key, the other ' +
  'platform secrets and a cluster node certificate valid for a year. If the bundle and ' +
  'its passphrase may have been read, or were delivered to a host you no longer trust, ' +
  'follow "If a bundle may have been exposed" in SINGLE-TO-MULTIPLE.md (rotate the ' +
  'platform secrets, re-issue the cluster CA and node certificates).';

/** Printed by `revoke-token` when it revoked the unused token of a version 8 bundle and no token of the core was used. */
const REVOKE_BACKOUT =
  'Back-out complete: the revoked bundle carried no platform secret and no node key, and its join token is ' +
  'revoked: it is worth nothing now (delete it anyway).';

/** Printed by `revoke-token` when a token of the core was already used. */
const REVOKE_USED =
  'WARNING: a join token of this core id was already used: the core that used it may hold a node certificate ' +
  'signed by the cluster CA and the platform secrets. Revoking does not undo a join. To take that core out of ' +
  'the cluster (no renewal of its certificate, its Raft node, its rows and DNS entries), run ' +
  '`bin/bootstrap.js remove-core <coreId>` on this core; if its host is not under your control, also follow ' +
  '"If a bundle may have been exposed" in SINGLE-TO-MULTIPLE.md (rotate the platform secrets).';

/** Printed by `revoke-token` when the core id has no unused token and none was used. */
const REVOKE_NONE = 'No unused join token of this core id was found: nothing to revoke.';

interface NewCoreOpts {
  platformDB: PlatformDBLike;
  caDir: string;
  tokensPath: string;
  dnsDomain?: string | null;
  ackUrlBase: string;
  secrets: SecretsInput;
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
   * Add a core id to which accounts are still assigned although it has no
   * core-info row (left so by `remove-core --force`): they are routed to the
   * new core. Without it, refused.
   */
  keepAccounts?: boolean;
  /**
   * The CA certificate this core's rqlited trusts
   * (`storages.engines.rqlite.tls.caFile`): the cluster CA of `caDir` must be
   * that one. Null: not compared (this core has no Raft TLS).
   */
  trustedCaFile?: string | null;
  /**
   * The values a joining core requires at its first boot that the platform
   * store does not give (`platformConfig/joinRequirements.ts`
   * `unseededBootKeys`), read before a token is minted: a missing one
   * refuses, as a store that cannot be read does, unless
   * `allowUnseededStore`. Not given: not checked.
   */
  unseededBootKeys?: () => Promise<{ ignored: boolean; missing: string[] }>;
  /** Issue the bundle although `unseededBootKeys` names a value or fails: the result's `unseededWarning` says what. */
  allowUnseededStore?: boolean;
}

interface InitCaHolderOpts {
  caDir: string;
  /** `cluster.ca.nodeCertDays`: lifetime of this core's node certificate (default 30). */
  nodeCertDays?: number;
  /** `cluster.tokens.path`: run as root, the CA directory is handed to the owner of its directory (see `handCaToServerUser`). */
  tokensPath?: string | null;
  tlsDir: string;
  coreId: string;
  ip?: string | null;
  hostname?: string | null;
  writeConfig?: boolean;
  overridePath?: string | null;
}

interface TlsPaths { caFile: string; certFile: string; keyFile: string }

const ACK_PATH = '/system/admin/cores/ack';
const JOIN_PATH = '/system/admin/cores/join';
const TLS_FILE_NAMES = { ca: 'ca.crt', cert: 'node.crt', key: 'node.key' };
const OVERRIDE_HEADER_PREFIX =
  '# Generated/updated by `bin/bootstrap.js init-ca-holder` on ';
const OVERRIDE_HEADER_SUFFIX =
  '.\n# Other keys (if any) are preserved across re-runs.\n\n';

/**
 * Issue a bootstrap bundle (version 8, a request ticket) for a new core.
 * Pre-registers the core in PlatformDB + DNS, mints a single-use join token
 * (its entry fixes the names the node certificate will carry), encrypts the
 * bundle with a generated passphrase and writes the armored payload to
 * `outPath`. The bundle carries no platform secret and no node key: the new
 * core generates its key and gets its certificate and the platform secrets
 * from this core's join route (`POST /system/admin/cores/join`), which reads
 * them from this core's configuration at that moment.
 *
 * Refuses an invalid core id or url, a core id the DNS answers itself
 * (`reservedCoreIdProblem`), a new core id to which accounts are still
 * assigned (unless `keepAccounts`), a core that does not hold the cluster CA
 * (`issuingCaProblem`: no CA in `caDir`, or not the CA this core's rqlited
 * trusts; the CA is created by `init-ca-holder` only), platform secrets the
 * joining core would refuse, a core id that already has a core-info row
 * unless `replace` is set, a new core id that an account holds as its
 * name, and a platform store without a value a joining core requires at its
 * first boot, or that cannot be read (`unseededBootKeys`, unless
 * `allowUnseededStore`). `replace` revokes the earlier unused tokens for that id (not given
 * back on a rollback). Run as root, hands the CA directory to the server's
 * user (`handCaToServerUser`): its join route signs with it.
 *
 * On any failure once the token is minted, rolls back: revokes the token it
 * minted and restores the previous rows (or unregisters a new core). A
 * rollback failure is swallowed; the original error is thrown.
 *
 * Returns the bundle path, the generated passphrase, the token expiry, the
 * join URL and the uid the CA directory was handed to (null when unchanged).
 *
 * @param opts.platformDB
 * @param opts.caDir
 * @param opts.tokensPath
 * @param opts.dnsDomain
 * @param opts.ackUrlBase             - this core's URL, e.g. 'https://core-a.ex.com' (the join URL is under it)
 * @param opts.secrets                - this core's platform secrets: checked as a joining core checks
 *                                      them (they go into the join grant, never into the bundle)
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
    platformDB, caDir, tokensPath, dnsDomain = null, ackUrlBase,
    secrets, rqlite, coreId, ip, url = null, hosting = null, outPath, ttlMs,
    allowInsecurePeerUrl = false, replace = false, isNameHeldByAccount, trustedCaFile = null, keepAccounts = false,
    unseededBootKeys, allowUnseededStore = false
  } = opts;
  if (ttlMs != null && !(Number.isInteger(ttlMs) && ttlMs > 0)) {
    throw new Error('new-core: ttlMs must be a positive integer');
  }
  const rows = platformDB as PlatformRows;

  // The id becomes a DNS label and a certificate name; the url receives the
  // admin key from the other cores. Refuse before anything is written.
  const idProblem = coreIdProblem(coreId) ?? reservedCoreIdProblem(coreId);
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
  // The node certificate will be signed here, at the join, by the platform's
  // cluster CA: the other cores' Raft TLS refuses any other. new-core never
  // creates a CA (`init-ca-holder` does, on the CA holder).
  const ca = new ClusterCA({ dir: caDir });
  const caProblem = issuingCaProblem(ca, trustedCaFile);
  if (caProblem != null) throw new Error('new-core: ' + caProblem);
  // The join grant carries these at the join: refuse now what the joining core would refuse then.
  Bundle.validatePlatformSecrets(platformSecretsOf(secrets), {
    version: Bundle.SECRETS_VERSION, context: 'new-core: this core\'s platform secrets are not usable by a joining core', where: 'platformSecrets'
  });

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
  // Accounts still assigned to an id with no row (remove-core --force): a new
  // core under it would get their routing without their data.
  const assigned = previousInfo == null ? await accountsAssignedTo(platformDB, coreId) : null;
  if (assigned != null && assigned > 0 && !keepAccounts) {
    throw new Error(`new-core: ${assigned} account(s) are still assigned to core id "${coreId}", which has no core-info row (removed with remove-core --force): ` +
      'a new core under this id would receive their requests without their data. Choose another core id; or, when the new ' +
      'core holds their data (the same host, or a restore of it), pass --keep-accounts.');
  }
  // The joining core's first boot takes its required values from the store's
  // rows: without them it fails after its join, its token spent.
  const unseededWarning = await unseededStoreProblem(unseededBootKeys, allowUnseededStore);
  const snapshot = previousInfo == null
    ? null
    : { info: previousInfo, record: await rows.getDnsRecord(coreId), lsc: await rows.getDnsRecord(LSC_SUBDOMAIN) };

  // The API process signs with the CA at the join: run as root, hand it to the server's user.
  const caHandedTo = handCaToServerUser({ caDir, tokensPath });

  // 1. Single-use join token. Its entry (derived keys, never the token's
  //    secret) fixes the names of the node certificate; the token goes into
  //    the bundle only, never logged.
  const hostname = dnsDomain ? `${coreId}.${dnsDomain}` : coreId;
  const tokenStore = new TokenStore({ path: tokensPath });
  if (replace) tokenStore.revokeByCoreId(coreId);
  const minted = tokenStore.mintJoin(ttlMs != null ? { coreId, san: { ip, hostname }, ttlMs } : { coreId, san: { ip, hostname } });

  // 2. Pre-register in PlatformDB + DNS. Past this point we own rollback.
  let registered = false;
  try {
    registered = true;
    await DnsRegistration.registerNewCore({ platformDB, coreId, ip, url, hosting, replacedIp: typeof previousInfo?.ip === 'string' ? previousInfo.ip : null });

    const joinUrl = ackUrlBase.replace(/\/+$/, '') + JOIN_PATH;
    const bundle = Bundle.assembleRequest({
      cluster: {
        domain: dnsDomain || '',
        joinUrl,
        joinToken: minted.token,
        caCertPem: ca.getCACertPem()
      },
      node: { id: coreId, ip, hosting, url },
      rqlite: { raftPort: rqlite.raftPort, httpPort: rqlite.httpPort, joinAddresses: rqlite.joinAddresses ?? null }
    });

    const passphrase = BundleEncryption.generatePassphrase();
    const armored = BundleEncryption.encrypt(bundle, passphrase);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, armored, { mode: 0o600 });

    // A core taken out with remove-core: its join (the first use of this new token) lifts that, logged by the join route.
    const removedAt = new NodeCertLedger({ path: NodeCertLedger.pathFor(tokensPath) }).get(coreId)?.denied?.at ?? null;
    return {
      outPath,
      passphrase,
      expiresAt: minted.expiresAt,
      joinUrl,
      caHandedTo,
      removedAt,
      unseededWarning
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
    try { tokenStore.revokeJoin(minted.tokenId); } catch (_) { /* same */ }
    throw err;
  }
}

/**
 * What `new-core` says of a platform store that lacks a value a joining core
 * requires at its first boot (`unseededBootKeys`), or of a store it could not
 * read: thrown unless `allow`, else returned (printed as a warning). Null when
 * nothing is missing, or when nothing is checked.
 */
async function unseededStoreProblem (read: NewCoreOpts['unseededBootKeys'], allow: boolean): Promise<string | null> {
  if (read == null) return null;
  let problem: string | null;
  try {
    const { missing } = await read();
    problem = missing.length === 0
      ? null
      : `the platform store holds no value for ${missing.join(', ')}, which a joining core requires at its first boot: ` +
        'its bundle and its join carry none, so its boot would fail ("Configuration is invalid") once its join token is spent. ' +
        'Seed them from this core\'s files first: in the administration portal, Platform configuration, "Take over from the ' +
        'files"; or on this core, `node bin/platform-config.js seed`. See the prerequisites in SINGLE-TO-MULTIPLE.md.';
  } catch (err) {
    problem = 'the platform store could not be read to check the values a joining core requires at its first boot (' +
      (err instanceof Error ? err.message : String(err)) + ').';
  }
  if (problem == null) return null;
  if (!allow) {
    throw new Error('new-core: ' + problem + ' To issue the bundle anyway (the new core\'s own override-config.yml sets ' +
      'these values), pass --allow-unseeded-store.');
  }
  return problem;
}

/** Lifetime of a reissue token: the core it is for is down already, its operator at hand. */
const REISSUE_TTL_MS = 60 * 60 * 1000;

/**
 * `bin/bootstrap.js reissue-cert <coreId>`, on the CA holder: a way back for a
 * core already joined whose node certificate can no longer be renewed
 * (expired: down past its end, or the CA holder unreachable that long; or a
 * renewal refused). Mints a one-hour token of kind `reissue` (the names of
 * the certificate fixed now, as `new-core` fixes them: its row's IP, and
 * `<id>.<dns.domain>`) and writes it, with the join URL, to `outPath` (a new
 * file, 0600). On the core, `bin/bootstrap.js request-cert --token-file
 * <file>` uses it through the join route, which answers a certificate only
 * (no platform secret). The file is in clear: alone, it obtains a node
 * certificate for that core id until it is used or expires (`revoke-token
 * <coreId>` cancels it). Refused for a core without a core-info row, a core the node
 * certificate ledger denies, and on a core that does not hold the cluster CA.
 *
 * @param opts.platformDB
 * @param opts.caDir
 * @param opts.tokensPath
 * @param opts.dnsDomain
 * @param opts.ackUrlBase - this core's URL (the join URL is under it)
 * @param opts.coreId
 * @param opts.outPath
 * @param [opts.ttlMs=1 h]
 * @param [opts.trustedCaFile=null] - see `NewCoreOpts`
 */
async function reissueCert ({ platformDB, caDir, tokensPath, dnsDomain = null, ackUrlBase, coreId, outPath, ttlMs = REISSUE_TTL_MS, trustedCaFile = null }: {
  platformDB: PlatformDBLike; caDir: string; tokensPath: string; dnsDomain?: string | null; ackUrlBase: string; coreId: string; outPath: string; ttlMs?: number; trustedCaFile?: string | null
}) {
  requireOpts({ platformDB, caDir, tokensPath, ackUrlBase, coreId, outPath }, ['platformDB', 'caDir', 'tokensPath', 'ackUrlBase', 'coreId', 'outPath']);
  if (!(Number.isInteger(ttlMs) && ttlMs > 0)) throw new Error('reissue-cert: ttlMs must be a positive integer');
  const idProblem = coreIdProblem(coreId);
  if (idProblem != null) throw new Error('reissue-cert: ' + idProblem);
  const caProblem = issuingCaProblem(new ClusterCA({ dir: caDir }), trustedCaFile);
  if (caProblem != null) throw new Error('reissue-cert: ' + caProblem);
  const row = await (platformDB as PlatformRows).getCoreInfo(coreId);
  if (row == null) throw new Error(`reissue-cert: core "${coreId}" has no core-info row: a core not joined yet gets a bundle (new-core)`);
  const ledger = new NodeCertLedger({ path: NodeCertLedger.pathFor(tokensPath) });
  if (ledger.get(coreId)?.denied != null) throw new Error(`reissue-cert: core "${coreId}" was removed from the cluster: no certificate is issued for it`);
  handCaToServerUser({ caDir, tokensPath });
  const ip = typeof row.ip === 'string' && row.ip.length > 0 ? row.ip : null;
  const hostname = dnsDomain ? `${coreId}.${dnsDomain}` : coreId;
  const minted = new TokenStore({ path: tokensPath }).mintJoin({ coreId, san: { ip, hostname }, ttlMs, kind: 'reissue' });
  const joinUrl = ackUrlBase.replace(/\/+$/, '') + JOIN_PATH;
  const ticket = { version: 1, kind: 'reissue', coreId, joinUrl, joinToken: minted.token, expiresAt: minted.expiresAt };
  // A new file (0600), never written through an existing one or a link at that path: it is a credential until used.
  writeFileAtomic(outPath, JSON.stringify(ticket, null, 2) + '\n', 0o600);
  return { outPath, joinUrl, expiresAt: minted.expiresAt };
}

type OwnerStat = { uid: number; gid: number; nlink?: number; isFile: () => boolean; isDirectory: () => boolean; isSymbolicLink: () => boolean };

/** The files of the cluster CA directory the server reads (`ClusterCA`: the key and the certificate); nothing else is handed over. */
const CA_DIR_FILES = ['ca.key', 'ca.crt'] as const;

/**
 * On the CA holder, the API process reads the cluster CA at each join (its
 * join route signs the node certificates). `bin/bootstrap.js` may run as root
 * (in the Docker image, a `docker exec` without `-u node`), which leaves the
 * CA directory to root (0700): run as root, this hands the CA directory and
 * its `ca.key` and `ca.crt` (by name, nothing else in it) to the owner of the join-token store's directory
 * (the server's user; the token store hands its own file to that owner the
 * same way). Nothing is done when not run as root, when that directory is
 * root's or does not exist, or when everything already belongs to its owner.
 *
 * Once handed over, the server's user can write in the CA directory, and
 * this runs as root at every `new-core`: each file is opened without
 * following a link (and without blocking on a FIFO), checked on the open
 * descriptor (a regular file with one name only: a hard link to a file
 * elsewhere is left as it is) and handed over by that descriptor, never by
 * its path. Symbolic links are left as they are, never followed.
 * Returns the uid handed to, or null when nothing changed.
 *
 * @param deps - injectable for tests: `uid` (this process's), `lstat`, `chown` (the directory), `fstat`, `fchown` (its files)
 */
function handCaToServerUser ({ caDir, tokensPath }: { caDir: string; tokensPath: string | null | undefined },
  {
    uid = typeof process.getuid === 'function' ? process.getuid() : null,
    lstat = fs.lstatSync as (p: string) => OwnerStat,
    chown = fs.chownSync as (p: string, uid: number, gid: number) => void,
    fstat = fs.fstatSync as (fd: number) => OwnerStat,
    fchown = fs.fchownSync as (fd: number, uid: number, gid: number) => void
  }: {
    uid?: number | null;
    lstat?: (p: string) => OwnerStat;
    chown?: (p: string, uid: number, gid: number) => void;
    fstat?: (fd: number) => OwnerStat;
    fchown?: (fd: number, uid: number, gid: number) => void;
  } = {}): number | null {
  if (uid !== 0 || !tokensPath) return null;
  let owner: OwnerStat;
  let caStat: OwnerStat;
  try {
    owner = lstat(path.dirname(path.resolve(tokensPath)));
    caStat = lstat(caDir);
  } catch {
    return null;
  }
  if (owner.uid === 0 || !owner.isDirectory() || !caStat.isDirectory()) return null;
  let changed = false;
  // The directory by path: its parent is root's (e.g. /etc/pryv).
  if (caStat.uid !== owner.uid || caStat.gid !== owner.gid) {
    chown(caDir, owner.uid, owner.gid);
    changed = true;
  }
  const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
  // By name only: a file the server's user moved in under another name is never handed over.
  for (const name of CA_DIR_FILES) {
    const file = path.join(caDir, name);
    // A first look by path (nothing else is opened), then the decision on the open descriptor.
    let first: OwnerStat;
    try {
      first = lstat(file);
    } catch {
      continue; // absent
    }
    if (!first.isFile()) continue;
    let fd: number;
    try {
      fd = fs.openSync(file, openFlags);
    } catch {
      continue; // swapped for a link meanwhile (ELOOP), or gone
    }
    try {
      const st = fstat(fd);
      if (!st.isFile() || st.nlink !== 1) continue;
      if (st.uid === owner.uid && st.gid === owner.gid) continue;
      fchown(fd, owner.uid, owner.gid);
      changed = true;
    } finally {
      fs.closeSync(fd);
    }
  }
  return changed ? owner.uid : null;
}

type ModeStat = { uid: number; gid: number; mode: number };

/**
 * Why the server's user cannot read the cluster CA in `caDir`, or null. The
 * CA holder's server signs the joins and every renewal with it (its own
 * included): a CA directory it cannot read (left to root, 0700, by a
 * `bin/bootstrap.js` of an earlier release run as root) signs nothing, and
 * shows only in log lines. Null when `caDir` holds no CA (`ca.key` absent:
 * a core that is not the CA holder) or when it can be read.
 *
 * Not run as root, this process is taken as the server's user and its own
 * access is tried. Run as root (`bin/check-config.js` in the Docker image),
 * the server's user is the owner of the join-token store's directory (as
 * `handCaToServerUser` reads it; nothing said when that is root's or absent)
 * and its access is read from the mode bits (owner, group, others; no ACL, no
 * supplementary group). The message names the fix. Reads only; never throws.
 *
 * @param deps - injectable for tests: `uid`, `gid` (this process's), `access`, `stat`
 */
function caAccessProblem ({ caDir, tokensPath }: { caDir: string; tokensPath: string | null | undefined },
  {
    uid = typeof process.getuid === 'function' ? process.getuid() : null,
    gid = typeof process.getgid === 'function' ? process.getgid() : null,
    access = fs.accessSync as (p: string, mode: number) => void,
    stat = fs.statSync as (p: string) => ModeStat
  }: {
    uid?: number | null;
    gid?: number | null;
    access?: (p: string, mode: number) => void;
    stat?: (p: string) => ModeStat;
  } = {}): string | null {
  const files = CA_DIR_FILES.map((name) => path.join(caDir, name));
  const problem = (who: string, owner: string, detail: string) =>
    `${who} cannot read the cluster CA in ${caDir} (${detail}). If this core is the CA holder, it signs no node ` +
    'certificate: no join, no renewal (its own and every other core\'s; the others get "503 ca-unavailable" or find no ' +
    `CA holder). Give the CA directory to the server's user, as root on this host: chown -R ${owner} ${caDir} (in the ` +
    `Docker image: docker exec <container> chown -R node:node ${caDir}); see SINGLE-TO-MULTIPLE.md, "Upgrading a ` +
    'multi-core platform to this release". A core that is not the CA holder keeps no copy of the CA directory.';
  if (uid !== 0) {
    for (const file of files) {
      try {
        access(file, fs.constants.R_OK);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === 'ENOENT' || code === 'ENOTDIR') return null; // no CA here
        const who = uid != null ? `the server's user (uid ${uid}, this process)` : 'this process';
        return problem(who, uid != null ? `${uid}:${gid ?? uid}` : '<server user>:<its group>', `${file}: ${code ?? (err as Error).message}`);
      }
    }
    return null;
  }
  if (!tokensPath) return null;
  let owner: ModeStat;
  const ownerDir = path.dirname(path.resolve(tokensPath));
  const stats: ModeStat[] = [];
  try {
    owner = stat(ownerDir);
    stats.push(stat(caDir));
    for (const file of files) stats.push(stat(file));
  } catch {
    return null; // no CA here, or no server's user to name
  }
  if (owner.uid === 0) return null;
  const permits = (st: ModeStat, bit: number) =>
    ((st.uid === owner.uid ? st.mode >> 6 : st.gid === owner.gid ? st.mode >> 3 : st.mode) & bit) !== 0;
  const [dirStat, ...fileStats] = stats;
  if (permits(dirStat, 1) && fileStats.every((st) => permits(st, 4))) return null;
  const blocking = !permits(dirStat, 1)
    ? `${caDir}: owner uid ${dirStat.uid}, mode ${(dirStat.mode & 0o777).toString(8)}`
    : files.map((f, i) => ({ f, st: fileStats[i] })).filter(({ st }) => !permits(st, 4))
      .map(({ f, st }) => `${f}: owner uid ${st.uid}, mode ${(st.mode & 0o777).toString(8)}`).join('; ');
  return problem(`the server's user (uid ${owner.uid}, the owner of ${ownerDir})`, `${owner.uid}:${owner.gid}`, blocking);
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

/** What `revoke-token` found, one or more of: */
type RevokeCase =
  /** unused tokens of version 8 bundles revoked, none of the core used: those bundles are worth nothing now */
  | 'back-out'
  /** an unused token of a bundle of the earlier form revoked: that bundle's secrets and node identity stay valid */
  | 'earlier-bundle'
  /** a token of the core was used: revoking does not undo a join */
  | 'used'
  /** nothing to revoke, nothing used */
  | 'none';

/**
 * Revoke the unused tokens for `coreId` (expired ones included). When
 * `platformDB` and `ip` are given, also undoes the DNS + PlatformDB
 * pre-registration (see `DnsRegistration.unregisterNewCore`).
 * `cases` says what this undid, `warning` says it for the operator: for a
 * version 8 bundle whose token was not used, revoking is the whole back-out
 * (the bundle carries no secret and no key); for a bundle of the earlier
 * form, nothing it carries is invalidated; when a token of the core was
 * already used, revoking does not undo that join.
 *
 * @param opts.tokensPath
 * @param opts.coreId
 * @param [opts.platformDB]
 * @param [opts.ip]
 */
async function revokeToken ({ tokensPath, coreId, platformDB = null, ip = null }: { tokensPath: string; coreId: string; platformDB?: PlatformDBLike | null; ip?: string | null }) {
  if (!tokensPath) throw new Error('revokeToken: tokensPath is required');
  if (!coreId) throw new Error('revokeToken: coreId is required');

  const tokenStore = new TokenStore({ path: tokensPath });
  const { usage, count: tokensRevoked } = tokenStore.revokeByCoreIdWithUsage(coreId);

  let unregister = null;
  if (platformDB != null && ip != null) {
    unregister = await DnsRegistration.unregisterNewCore({ platformDB, coreId, ip });
  }
  const cases: RevokeCase[] = [];
  const used = usage.join.used + usage.ack.used > 0;
  if (usage.join.unused + usage.join.expired > 0 && !used) cases.push('back-out');
  if (usage.ack.unused + usage.ack.expired > 0) cases.push('earlier-bundle');
  if (used) cases.push('used');
  if (cases.length === 0) cases.push('none');
  const text: Record<RevokeCase, string> = { 'back-out': REVOKE_BACKOUT, 'earlier-bundle': REVOKE_WARNING, used: REVOKE_USED, none: REVOKE_NONE };
  return { tokensRevoked, unregister, cases, warning: cases.map((c) => text[c]).join('\n\n') };
}

/** The trail act of `bin/bootstrap.js remove-core` (audit/src/apiMethods/adminOps.ts). */
const REMOVE_CORE_ACT = 'admin.cli.cores.removed';

type RaftStep =
  /** removed from the Raft configuration now (`wasLeader`: a new leader is elected) */
  | { status: 'removed'; wasVoter: boolean; votersAfter: number; wasLeader: boolean }
  /** not in the Raft configuration (never joined, or removed before) */
  | { status: 'absent' }
  /**
   * not done: this core's rqlite or the leader could not be reached, or
   * refused; `leader`: the leader's node id when `/nodes` named it, and
   * `notForwarded` when this core's rqlite answered with a redirect to it
   * instead of passing the removal on
   */
  | { status: 'failed'; error: string; leader?: string | null; notForwarded?: boolean };

type RowsStep =
  | { status: 'done'; coreInfoDeleted: boolean; perCoreDeleted: boolean; ips: string[]; lscIpsAfter: string[] }
  /** nothing touched: no row, certificate, token or Raft node of that id is known (a DNS record of that name is not a core's) */
  | { status: 'not-a-core' }
  | { status: 'failed'; error: string };

type TokensStep =
  | { status: 'done'; revoked: number; closed: number; alreadyClosed: number; used: number }
  | { status: 'failed'; error: string };

interface RemoveCoreOpts {
  platformDB: PlatformDBLike;
  caDir: string;
  tokensPath: string;
  coreId: string;
  /** An IP of the core to take out of `lsc` besides the one of its core-info row (e.g. its row is gone already). */
  ip?: string | null;
  /** This core's id: a core does not remove itself. */
  ownCoreId?: string | null;
  /** See `NewCoreOpts`. */
  trustedCaFile?: string | null;
  /** This core's rqlite HTTP API (it passes the removal to the leader). */
  rqliteBaseUrl: string;
  /** `Authorization` header for it (`storages.engines.rqlite.auth`); null: none. */
  authHeader?: string | null;
  /** Remove it although accounts are still assigned to it. */
  force?: boolean;
  fetchImpl?: typeof fetch;
  now?: number;
}

/**
 * `bin/bootstrap.js remove-core <coreId> [--ip <ip>]`, on the CA holder: take
 * a core out of the cluster, whether it joined or not. In this order:
 *
 * 1. the node certificate ledger denies it: no renewal, no reissue, no join
 *    answered again (the deny is lifted only by a new join with a token
 *    minted after it, from a bundle of a later `new-core`; the ledger
 *    checks the token's time, so a join in flight now cannot lift it);
 * 2. its unused join tokens are revoked and its used ones closed
 *    (`TokenStore.closeByCoreId`): a request that used a token is never
 *    answered again; a failure is reported (`tokens.status: 'failed'`);
 * 3. its Raft node is removed through this core's rqlite HTTP API (which,
 *    on a follower, passes it to the leader); not done when it
 *    cannot be reached, refuses or redirects (`raft.status: 'failed'`, the
 *    report names the leader and the removal to ask its rqlite for);
 * 4. its core-info row, its own A record and its IP in `lsc` are removed
 *    (`DnsRegistration.unregisterNewCore` with `evenIfJoined`), only for a
 *    core known to the platform (its row, the ledger, the token store or
 *    Raft knows the id): the DNS record of a name that is no core's is
 *    never touched (`rows.status: 'not-a-core'`). The ledger keeps that the
 *    id was a core, with its IPs (`NodeCertLedger.noteRemoved`), before the
 *    rows are touched: a run cut after the row is deleted is finished by the
 *    next one.
 *
 * Refused before anything is done: a core id outside the grammar or one the
 * DNS answers itself (`lsc`, `reg`, `access`, `mfa`), this core's own id, a
 * core that does not hold the cluster CA, and a core to which accounts are
 * still assigned (unless `force`: their rows stay). Idempotent: run again
 * (or for a core that never joined), every step says what it found. Names
 * the other cores that hold the CA (`otherCaHolders`): their own ledger does
 * not know this removal.
 *
 * Does not undo what the core holds: the platform secrets it received, and
 * its node certificate until its end (`certNotAfter`, at most
 * `cluster.ca.nodeCertDays` for a certificate of this release), with which
 * it can still open Raft connections to a core that admits it: `removeCoreReport`.
 */
async function removeCore (opts: RemoveCoreOpts) {
  requireOpts(opts, ['platformDB', 'caDir', 'tokensPath', 'coreId', 'rqliteBaseUrl']);
  const { platformDB, caDir, tokensPath, coreId, ip = null, ownCoreId = null, trustedCaFile = null, rqliteBaseUrl, authHeader = null, force = false, fetchImpl = fetch, now = Date.now() } = opts;
  const idProblem = coreIdProblem(coreId) ?? reservedCoreIdProblem(coreId);
  if (idProblem != null) throw new Error('remove-core: ' + idProblem);
  if (ownCoreId != null && coreId === ownCoreId) {
    throw new Error(`remove-core: "${coreId}" is this core: run remove-core on the CA holder for another core`);
  }
  if (ip != null && require('node:net').isIP(ip) === 0) throw new Error(`remove-core: --ip ${JSON.stringify(ip)} is not an IP address`);
  // The ledger and the tokens live beside the CA: elsewhere, a deny would be written where nothing reads it.
  const caProblem = issuingCaProblem(new ClusterCA({ dir: caDir }), trustedCaFile);
  if (caProblem != null) throw new Error('remove-core: ' + caProblem);
  const rows = platformDB as PlatformRows & { getAllCoreInfos?: () => Promise<Row[]> };
  const accounts = await accountsAssignedTo(platformDB, coreId);
  if (accounts != null && accounts > 0 && !force) {
    throw new Error(`remove-core: ${accounts} account(s) are assigned to core "${coreId}": once it is removed they cannot be reached. ` +
      'Move or delete them first, or pass --force (for a core no longer trusted: its accounts\' data is on its host).');
  }
  const rowBefore = await rows.getCoreInfo(coreId);
  // Another core that holds the CA signs with it and keeps its own ledger: it does not know this removal.
  const otherCaHolders = typeof rows.getAllCoreInfos === 'function'
    ? (await rows.getAllCoreInfos()).filter((r) => r?.caHolder === true && typeof r.id === 'string' && r.id !== coreId && r.id !== ownCoreId).map((r) => r.id as string)
    : [];

  // 1. No certificate for it any more.
  const ledger = new NodeCertLedger({ path: NodeCertLedger.pathFor(tokensPath) });
  const ledgerBefore = ledger.get(coreId);
  const denied = ledger.deny(coreId, { now });
  const certs: Array<{ fingerprint: string; serial: string; notAfter: number }> = (ledger.get(coreId)?.certs ?? []).filter((c: { notAfter: number }) => c.notAfter > now);

  // 2. Its tokens: unused ones revoked, used ones closed. A failure here is
  //    reported (the deny is written): the record says what was done.
  let tokens: TokensStep;
  try {
    const closed = new TokenStore({ path: tokensPath }).closeByCoreId(coreId, { now });
    tokens = { status: 'done', revoked: closed.revoked, closed: closed.closed, alreadyClosed: closed.alreadyClosed, used: closed.usage.join.used + closed.usage.ack.used };
  } catch (err) {
    tokens = { status: 'failed', error: err instanceof Error ? err.message : String(err) };
  }

  // 3. Its Raft node.
  const raft = await removeRaftNode({ rqliteBaseUrl, coreId, authHeader, fetchImpl });

  // A core known to this platform: its row, the ledger (a certificate, or an
  // earlier run of remove-core that found it a core), the token store or Raft
  // knows the id. Only then are the DNS records of that name the core's.
  // The note of an earlier run is never cleared by a completed removal (only
  // a join that lifts the deny clears it): every later remove-core of this id
  // finds it known and deletes the DNS record of its name, whatever it points
  // at (as for a core with a certificate in the ledger). The noted IPs stay
  // guarded: unregisterCore keeps an `lsc` IP another core's row has.
  const tokensKnow = tokens.status === 'done' && tokens.revoked + tokens.closed + tokens.alreadyClosed + tokens.used > 0;
  const removedBefore = ledgerBefore?.removed ?? null;
  const ledgerKnows = ledgerBefore != null && (ledgerBefore.certs.length > 0 || ledgerBefore.root != null || removedBefore != null);
  const known = rowBefore != null || ledgerKnows || tokensKnow || raft.status === 'removed';

  // 4. Its rows and DNS entries; the IPs an earlier run found are taken out of `lsc` too.
  const rowIp = typeof rowBefore?.ip === 'string' && rowBefore.ip.length > 0 ? rowBefore.ip : null;
  const ips = [...new Set([rowIp, ip, ...(removedBefore?.ips ?? [])].filter((x): x is string => x != null))];
  let rowsStep: RowsStep;
  if (!known) {
    rowsStep = { status: 'not-a-core' };
  } else {
    try {
      // Written before the rows are touched: a run cut after the row is
      // deleted leaves the next one what it needs to finish (DNS, lsc).
      ledger.noteRemoved(coreId, ips);
      let out = await DnsRegistration.unregisterNewCore({ platformDB, coreId, ip: ips[0] ?? null, evenIfJoined: true });
      const coreInfoDeleted = out.coreInfoDeleted;
      const perCoreDeleted = out.perCoreDeleted;
      for (const other of ips.slice(1)) out = await DnsRegistration.unregisterNewCore({ platformDB, coreId, ip: other, evenIfJoined: true });
      rowsStep = { status: 'done', coreInfoDeleted, perCoreDeleted, ips, lscIpsAfter: out.lscIpsAfter };
    } catch (err) {
      rowsStep = { status: 'failed', error: err instanceof Error ? err.message : String(err) };
    }
  }

  // The certificate it holds: the ledger's (this release), or the date its row reported (any release).
  const reported = typeof rowBefore?.nodeCertNotAfter === 'number' && Number.isFinite(rowBefore.nodeCertNotAfter) ? rowBefore.nodeCertNotAfter as number : null;
  const notAfters = [...certs.map((c) => c.notAfter), ...(reported != null && reported > now ? [reported] : [])];
  const certNotAfter = notAfters.length > 0 ? Math.max(...notAfters) : null;
  const joinedEver = rowBefore != null && joined(rowBefore);
  return {
    coreId,
    alreadyRemoved: denied.already,
    deniedAt: denied.at,
    found: known,
    joined: joinedEver,
    accounts,
    tokens,
    raft,
    rows: rowsStep,
    certs: certs.map((c) => ({ fingerprint: c.fingerprint, serial: c.serial, notAfter: c.notAfter })),
    certNotAfter,
    otherCaHolders,
    complete: tokens.status === 'done' && raft.status !== 'failed' && rowsStep.status !== 'failed'
  };
}

/**
 * How many accounts the platform assigns to `coreId` (`getAllUserCores`), or
 * null when the platform store cannot say (an engine without it).
 */
async function accountsAssignedTo (platformDB: PlatformDBLike, coreId: string): Promise<number | null> {
  const rows = platformDB as { getAllUserCores?: () => Promise<Array<{ username: string; coreId: string }>> };
  if (typeof rows.getAllUserCores !== 'function') return null;
  return (await rows.getAllUserCores()).filter((m) => m.coreId === coreId).length;
}

type RemoveCoreResult = Awaited<ReturnType<typeof removeCore>>;

/** Whether a core-info row records a joined core (`coreAvailability.joined`, read without importing the admin module). */
function joined (row: Row): boolean {
  return typeof row.release === 'string' && row.release !== '';
}

/**
 * Remove `coreId` from the Raft configuration through the rqlite HTTP API at
 * `rqliteBaseUrl` (this core's: on a follower, rqlite passes the removal to
 * the leader, as it answers a request without `redirect` in its query; the
 * api-server test cluster-join-mtls-seq.test.js shows it). Absent from
 * `/nodes`: nothing to do. Redirects are
 * not followed (the leader's HTTP address is its own loopback): a redirect is
 * reported as not forwarded, with the leader's node id when `/nodes` names
 * it. Never throws: a failure is `status: 'failed'`.
 */
async function removeRaftNode ({ rqliteBaseUrl, coreId, authHeader = null, fetchImpl = fetch }: { rqliteBaseUrl: string; coreId: string; authHeader?: string | null; fetchImpl?: typeof fetch }): Promise<RaftStep> {
  const base = rqliteBaseUrl.replace(/\/$/, '');
  let leader: string | null = null;
  try {
    const res = await fetchImpl(`${base}/nodes?nonvoters`, { headers: rqliteHeaders(authHeader), redirect: 'manual' });
    if (res.status === 401) {
      return { status: 'failed', error: `${base}/nodes: HTTP 401, the rqlite HTTP API refused the credentials (${authHeader != null ? 'check' : 'set'} storages.engines.rqlite.auth on this core)` };
    }
    if (!res.ok) return { status: 'failed', error: `${base}/nodes: HTTP ${res.status}` };
    const nodes = nodesById(await res.json());
    leader = Object.entries(nodes).find(([, n]) => n.leader === true)?.[0] ?? null;
    const target = nodes[coreId];
    if (target == null) return { status: 'absent' };
    const wasVoter = target.voter === true;
    const votersAfter = Object.entries(nodes).filter(([id, n]) => id !== coreId && n.voter === true).length;
    const del = await fetchImpl(`${base}/remove`, {
      method: 'DELETE',
      headers: rqliteHeaders(authHeader, { 'content-type': 'application/json' }),
      body: JSON.stringify({ id: coreId }),
      redirect: 'manual'
    });
    if (del.status >= 300 && del.status < 400) {
      return { status: 'failed', error: `${base}/remove: HTTP ${del.status}, a redirect to the Raft leader: this core's rqlite did not pass the removal on`, leader, notForwarded: true };
    }
    if (!del.ok) return { status: 'failed', error: `${base}/remove: HTTP ${del.status} (the leader may be unreachable)`, leader };
    return { status: 'removed', wasVoter, votersAfter, wasLeader: target.leader === true };
  } catch (err) {
    return { status: 'failed', error: `${base}: ${err instanceof Error ? err.message : String(err)}`, leader };
  }
}

/** `/nodes` of rqlite, keyed by node id: the object form, or the list form (`[{ id, ... }]`, `{ nodes: [...] }`). */
function nodesById (body: unknown): Record<string, NodeInfo> {
  const list = Array.isArray(body) ? body : Array.isArray((body as { nodes?: unknown })?.nodes) ? (body as { nodes: unknown[] }).nodes : null;
  if (list == null) return (body != null && typeof body === 'object' ? body : {}) as Record<string, NodeInfo>;
  const out: Record<string, NodeInfo> = {};
  for (const n of list as Array<NodeInfo & { id?: unknown }>) if (typeof n?.id === 'string') out[n.id] = n;
  return out;
}

/** The platform-trail record of a `remove-core` run: the core id and what each step did (no secret, no address). */
function removeCoreRecord (result: RemoveCoreResult) {
  return {
    target: { coreId: result.coreId },
    result: {
      deniedAt: result.deniedAt,
      alreadyRemoved: result.alreadyRemoved,
      ...(result.tokens.status === 'done'
        ? { tokensRevoked: result.tokens.revoked, joinTokensClosed: result.tokens.closed }
        : { tokens: 'failed' }),
      raft: result.raft.status,
      rows: result.rows.status === 'done'
        ? { coreInfoDeleted: result.rows.coreInfoDeleted, perCoreDeleted: result.rows.perCoreDeleted }
        : result.rows.status,
      certNotAfter: result.certNotAfter,
      certFingerprints: result.certs.map((c) => c.fingerprint),
      ...(result.accounts != null && result.accounts > 0 ? { accountsAssigned: result.accounts } : {})
    }
  };
}

/** What `remove-core` says to the operator: each step, then what it does not undo. */
function removeCoreReport (result: RemoveCoreResult): string[] {
  const id = result.coreId;
  const at = (ms: number) => new Date(ms).toISOString();
  const lines: string[] = [];
  const tokens = result.tokens;
  if (!result.found && result.alreadyRemoved) lines.push(`Core "${id}" was removed already (${at(result.deniedAt)}): nothing else found to remove.`);
  else if (!result.found) {
    lines.push(`Core "${id}" was not found (no row, no Raft node, no token, no certificate): it is denied from now on all the same; ` +
      `no platform row or DNS record of that name was touched${tokens.status === 'failed' || result.raft.status === 'failed' ? ' (a step below could not be done: run again)' : ''}.`);
  }
  lines.push('  certificates : ' + (result.alreadyRemoved
    ? `denied since ${at(result.deniedAt)} (no renewal, no reissue)`
    : 'denied from now on (no renewal, no reissue; a new join from a bundle of a later new-core lifts it)'));
  if (tokens.status === 'done') {
    lines.push(`  join tokens  : ${tokens.revoked} unused revoked, ${tokens.closed} used closed` +
      (tokens.alreadyClosed > 0 ? `, ${tokens.alreadyClosed} closed before` : ''));
  } else {
    lines.push(`  join tokens  : NOT DONE (${tokens.error}): its tokens may still be usable. Run again: node bin/bootstrap.js remove-core ${id}`);
  }
  const raft = result.raft;
  if (raft.status === 'removed') {
    lines.push(`  Raft         : removed (${raft.wasVoter ? 'a voter' : 'a non-voter'}; ${raft.votersAfter} voter(s) left)` +
      (raft.wasLeader ? '; it was the leader: the others elect a new one' : ''));
    if (raft.wasVoter && raft.votersAfter === 2) lines.push('                 two voters left: either one down stops the cluster; add a third voter (see SINGLE-TO-MULTIPLE.md)');
  } else if (raft.status === 'absent') {
    lines.push('  Raft         : not in the Raft configuration (nothing to remove)');
  } else if (raft.notForwarded === true) {
    lines.push(`  Raft         : NOT DONE (${raft.error}). On the host of the Raft leader${raft.leader != null ? ` ("${raft.leader}")` : ''}, ask its own rqlite HTTP API ` +
      `to remove the node: DELETE /remove with the body {"id":"${id}"} (with its storages.engines.rqlite.auth credentials); then run here again: node bin/bootstrap.js remove-core ${id}`);
  } else {
    lines.push(`  Raft         : NOT DONE (${raft.error}). Once this core's rqlite and the leader${raft.leader != null ? ` ("${raft.leader}")` : ''} answer, run again: node bin/bootstrap.js remove-core ${id}` +
      `; or, on the leader's host, ask its rqlite HTTP API: DELETE /remove with the body {"id":"${id}"}`);
  }
  const rows = result.rows;
  if (rows.status === 'done') {
    lines.push(`  platform rows: core-info ${rows.coreInfoDeleted ? 'removed' : 'none'}, DNS ${id} ${rows.perCoreDeleted ? 'removed' : 'none'}, lsc [${rows.lscIpsAfter.join(',')}]` +
      (rows.ips.length === 0 ? ' (no IP known: pass --ip <ip> to take it out of lsc)' : ''));
  } else if (rows.status === 'not-a-core') {
    lines.push(`  platform rows: none touched ("${id}" is not a core known to this platform)`);
  } else {
    lines.push(`  platform rows: NOT DONE (${rows.error}). Run again: node bin/bootstrap.js remove-core ${id}`);
  }
  if (result.accounts == null) {
    lines.push('  accounts     : not checked (this platform store cannot list the accounts of a core)');
  } else if (result.accounts > 0) {
    lines.push(`  accounts     : ${result.accounts} still assigned to "${id}" (removed with --force): they cannot be reached. Their routing rows ` +
      'and unique fields (user name, e-mail) stay: those names cannot be registered again, and a later new-core with this id ' +
      'is refused unless --keep-accounts (for a host that holds their data). No command removes the rows of a core that is gone ' +
      '(bin/reconcile-user-cores.js handles only the core it runs on).');
  }
  for (const other of result.otherCaHolders) {
    lines.push(`  CA holder    : core "${other}" also holds the cluster CA and keeps its own ledger: it does not know this removal. ` +
      `Run remove-core ${id} there too (one CA holder at a time is the supported layout).`);
  }
  if (!result.found) return lines;
  lines.push('');
  lines.push('Not undone by this command:');
  if (result.joined || (tokens.status === 'done' ? tokens.used > 0 : true)) {
    lines.push(`  - The host of "${id}" received the platform secrets (the admin key among them). Unless it is wiped under your ` +
      'control, rotate them: "If a bundle may have been exposed" in SINGLE-TO-MULTIPLE.md.');
  }
  lines.push(result.certNotAfter != null
    ? `  - Its node certificate stays valid until ${at(result.certNotAfter)}: until then it can open Raft connections to a core that ` +
      'admits it (stop it, firewall its address on the Raft port). It is not renewed.'
    : '  - A node certificate it may hold stays valid until its end (not known here: issued by an earlier release, up to a year; ' +
      'at most cluster.ca.nodeCertDays for this release): stop it, firewall its address on the Raft port. It is not renewed.');
  lines.push(`  - Its per-core configuration rows: node bin/platform-config.js core prune ${id}.`);
  return lines;
}

/**
 * Initialise the CA-holder core's own TLS material so it can serve mTLS to
 * joining cores' rqlited peers.
 *
 * Idempotent. Ensures the cluster CA; when ca.crt, node.crt and node.key are
 * not all in `tlsDir`, mints a node cert for `coreId` and writes the three
 * (with `tokensPath`, signed through the node certificate ledger beside it:
 * that certificate is the core's live root, which its renewals descend from;
 * `ledgerKept` names the ledger when a new CA was created over it);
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
 * @param [opts.nodeCertDays] - node certificate lifetime (`cluster.ca.nodeCertDays`; default 30)
 * @param [opts.tokensPath=null] - `cluster.tokens.path`: the node certificate ledger is beside it; run as root, the CA directory is handed to the owner of its directory
 * @param opts.tlsDir - where ca.crt / node.crt / node.key go.
 * @param opts.coreId - this core's identifier.
 * @param [opts.ip=null] - IP SAN for the node cert (for direct-IP peers).
 * @param [opts.hostname=null] - extra DNS SAN (e.g. `<id>.<domain>`).
 * @param [opts.writeConfig=true] - merge `storages.engines.rqlite.tls.*` into overridePath.
 * @param [opts.overridePath=null] - path to override-config.yml; required when writeConfig is true.
 * @returns `{ caCreated, caHandedTo, tlsCreated, configUpdated, tlsPaths, ledgerKept }`
 */
async function initCaHolder (opts: InitCaHolderOpts) {
  requireOpts(opts, ['caDir', 'tlsDir', 'coreId']);
  const {
    caDir, nodeCertDays, tokensPath = null, tlsDir, coreId,
    ip = null, hostname = null,
    writeConfig = true, overridePath = null
  } = opts;
  if (writeConfig && !overridePath) {
    throw new Error('initCaHolder: overridePath is required when writeConfig is true');
  }

  const ca = new ClusterCA(nodeCertDays != null ? { dir: caDir, nodeValidityDays: nodeCertDays } : { dir: caDir });
  const ensured = ca.ensure();
  // The API process signs with the CA at each join: run as root, hand it to the server's user.
  const caHandedTo = handCaToServerUser({ caDir, tokensPath });

  const caFile = path.join(tlsDir, TLS_FILE_NAMES.ca);
  const certFile = path.join(tlsDir, TLS_FILE_NAMES.cert);
  const keyFile = path.join(tlsDir, TLS_FILE_NAMES.key);
  const tlsPaths = { caFile, certFile, keyFile };

  // Idempotency: if all three files exist, treat the TLS half as already done
  // (their renewal is the master's: business/src/bootstrap/nodeCertRenewer.ts).
  const tlsAlreadyPresent = fs.existsSync(caFile) && fs.existsSync(certFile) && fs.existsSync(keyFile);
  // The node certificate ledger beside the token store: the CA holder's own
  // certificate is recorded there as its live root (else, after a CA
  // rotation or a lost TLS directory, its renewals would be refused as a
  // second certificate from outside the ledger). Not created with its
  // directory (run as root, it would be root's): without one, the ledger is
  // empty and its first renewal is accepted as an unknown root.
  const ledgerPath = tokensPath && fs.existsSync(path.dirname(path.resolve(tokensPath))) ? NodeCertLedger.pathFor(tokensPath) : null;
  const ledgerExisted = ledgerPath != null && fs.existsSync(ledgerPath);
  let tlsCreated = false;
  if (!tlsAlreadyPresent) {
    const { certPem, keyPem } = ledgerPath != null
      ? issueHolderCert({ ca, ledgerPath, coreId, ip, hostname })
      : ca.issueNodeCert({ coreId, ip, hostname });
    fs.mkdirSync(tlsDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(caFile, ca.getCACertPem(), { mode: 0o644 });
    fs.writeFileSync(certFile, certPem, { mode: 0o644 });
    fs.writeFileSync(keyFile, keyPem, { mode: 0o600 });
    // The key was generated on this core: its renewer keeps it until the certificate is due.
    fs.writeFileSync(path.join(tlsDir, RENEWALS_FILE_NAME), renewalsText({ keyGeneratedHere: true, chain: [sha256Fingerprint(certPem)] }), { mode: 0o644 });
    tlsCreated = true;
  }

  let configUpdated = false;
  if (writeConfig) {
    configUpdated = mergeRqliteTlsIntoOverride(overridePath!, tlsPaths);
  }

  return {
    caCreated: ensured.created,
    caHandedTo,
    tlsCreated,
    configUpdated,
    tlsPaths,
    // A new CA over an existing ledger (a CA rotation): its removals still apply, every other core joins again.
    ledgerKept: ensured.created && ledgerExisted ? ledgerPath : null
  };
}

/**
 * The CA holder's own node certificate, for a key generated here, signed
 * through the node certificate ledger (`kind: 'holder'`): it becomes the live
 * root of `coreId`. Refused (thrown) when the ledger denies that core id.
 */
function issueHolderCert ({ ca, ledgerPath, coreId, ip, hostname }: { ca: InstanceType<typeof ClusterCA>; ledgerPath: string; coreId: string; ip: string | null; hostname: string | null }): { certPem: string; keyPem: string } {
  const { keyPem, csrPem } = createKeyAndRequest({ coreId });
  const check = checkRequest(csrPem, { coreId });
  if (!check.ok) throw new Error(`initCaHolder: certificate request refused (${check.reason}): ${check.message}`);
  const issued = new NodeCertLedger({ path: ledgerPath }).issue({ coreId, kind: 'holder', parent: null, keyHash: check.keyHash },
    () => ca.signCsr({ csrPem, coreId, ip, hostname }));
  if (!issued.ok) {
    throw new Error(`init-ca-holder: the node certificate ledger ${ledgerPath} refuses core "${coreId}" (${issued.reason}: ` +
      'it was removed from the cluster with remove-core); nothing written to the TLS directory (the cluster CA is kept, ' +
      'created by this run when there was none)');
  }
  return { certPem: issued.cert.certPem, keyPem };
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
  leader?: boolean;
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

export {
  ACK_PATH, JOIN_PATH, TLS_FILE_NAMES, REVOKE_WARNING, REVOKE_BACKOUT, REVOKE_USED, REVOKE_NONE, REMOVE_CORE_ACT,
  newCore, reissueCert, listTokens, revokeToken, removeCore, removeCoreRecord, removeCoreReport, removeRaftNode,
  initCaHolder, promoteCore, readAppliedIndex, issuingCaProblem, handCaToServerUser, caAccessProblem
};
export type { RevokeCase, RemoveCoreResult };
