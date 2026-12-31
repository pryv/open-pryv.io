/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import fs from 'node:fs';
import path from 'node:path';
import tls from 'node:tls';
import crypto from 'node:crypto';
import type { X509Certificate } from 'node:crypto';
import { createKeyAndRequest, createRequestForKey, isNodeKey, certMatchesKey, checkRequest } from './NodeKey.ts';
import { withFileLock, writeFileAtomic, fsyncDir } from './fileLock.ts';
import { createRenewalRequest, checkReceivedCert, certTiming, caHostOf, caCertsOf, issuerAmong, RENEW_PATH } from './CertRenewal.ts';
import type { CertTiming } from './CertRenewal.ts';
import { readRenewals, renewalsText, sha256Fingerprint, RENEWALS_FILE_NAME, TLS_FILE_NAMES } from './applyBundle.ts';
import { issueRenewal, identityRefusalLine } from './certRenewHandler.ts';
import { peerUrlProblem, insecurePeerUrlAllowed } from 'platform/src/coreIdentity.ts';
import type { IssueResult } from './NodeCertLedger.ts';
import { ClusterCA, nodeCertDaysFromConfig } from './ClusterCA.ts';
import { NodeCertLedger } from './NodeCertLedger.ts';
import { DEFAULT_CA_DIR, DEFAULT_TOKENS_PATH } from './resolveContext.ts';
import { issuingCaProblem, caAccessProblem } from './cliOps.ts';
import { defaultHttpClient } from './consumer.ts';
import { createJoinRequest, openGrant, parseJoinToken } from './JoinGrant.ts';
/**
 * Renewal of this core's node certificate (its Raft TLS identity), run by
 * the master process (`startFromConfig`, from `bin/master.js`).
 *
 * Runs only when `storages.engines.rqlite.tls` names the files of the
 * bootstrap layout (`ca.crt`, `node.crt`, `node.key` in one directory: what
 * `bin/master.js --bootstrap` and `bin/bootstrap.js init-ca-holder` write).
 * At boot, then every 12 hours (with up to an hour of jitter), it renews when
 * - at most 2/3 of the certificate's own lifetime is left, or
 * - the key was not generated on this core (no `renewals.json` recording it:
 *   every core joined before the join by certificate request, whose key came
 *   from the CA holder), so it is replaced at the first run.
 *
 * How: a new key (`node.key.next`, kept until the renewal is installed, so a
 * lost answer is asked again for the same key: the CA holder answers the same
 * key again but never a second key for one certificate), then
 * - on the CA holder (it reads the cluster CA its rqlited trusts): signed
 *   here, through the node certificate ledger;
 * - elsewhere: `POST <CA holder URL>/system/admin/cores/cert`, signed with
 *   the current key (CertRenewal.ts), at `cluster.ca.url`, then at the
 *   `caUrl` of each core-info row marked `caHolder: true` in turn
 *   (`caHolderUrls`). The answer is checked against the CA this core trusts.
 * Install (`installNodeCert`, under a lock in the TLS directory): the new
 * certificate written as `node.crt.next`, `renewals.json` updated (the chain
 * of fingerprints gains it), the directory synced to disk, then
 * `node.key.next` renamed to `node.key`, then `node.crt.next` to `node.crt`,
 * synced again, and only then `renewals.json` records the key as generated
 * here. The files are new (their modification time is now): rqlited loads
 * them at its next TLS handshake, no restart. Then the certificate served on
 * this core's Raft port is read back; still the earlier one after a few
 * seconds, the files are touched and it is read again; an error line if it
 * still does not change (a restart of the core then takes them). An install
 * cut between its steps is finished at the next run and by the master
 * before it starts rqlited (`completeInterruptedInstall`,
 * `repairBeforeStart`).
 *
 * A failure the next minutes may cure (the platform store or the CA holder
 * not answering, as while the rqlite leader or the CA holder restarts) is
 * tried again after 30 s, 1, 2, 4 and 8 minutes (`RETRY_DELAYS_MS`), then at
 * the 12-hour run; a refusal or a local problem waits for the 12-hour run.
 *
 * Logs: one line per attempt; a warning from 1/3 of the lifetime left, an
 * error (daily) under 7 days. The end of validity goes into this core's
 * core-info row (`nodeCertNotAfter`, `GET /system/admin/cores`).
 */

const RENEW_INTERVAL_MS = 12 * 60 * 60 * 1000;
const RENEW_JITTER_MS = 60 * 60 * 1000;
const FIRST_RUN_DELAY_MS = 15 * 1000;
/** The waits before each new attempt after a transient failure of a scheduled run (about 15 minutes in all). */
const RETRY_DELAYS_MS = [30 * 1000, 60 * 1000, 2 * 60 * 1000, 4 * 60 * 1000, 8 * 60 * 1000];
const DAILY_MS = 23 * 60 * 60 * 1000;
const NEXT_KEY = 'node.key.next';
const NEXT_CERT = 'node.crt.next';
const PROBE_ATTEMPTS = 3;
const PROBE_WAIT_MS = 1000;

type ConfigReader = { get: (key: string) => unknown };
type LogLine = (msg: string) => void;

export interface NodeTlsFiles { tlsDir: string; caFile: string; certFile: string; keyFile: string }

/**
 * The TLS files of `storages.engines.rqlite.tls` when they are the bootstrap
 * layout (`ca.crt`, `node.crt`, `node.key` of one directory), else null.
 */
export function bootstrapLayout (tlsConfig: unknown): NodeTlsFiles | null {
  if (tlsConfig == null || typeof tlsConfig !== 'object') return null;
  const t = tlsConfig as { caFile?: unknown; certFile?: unknown; keyFile?: unknown };
  if (typeof t.caFile !== 'string' || typeof t.certFile !== 'string' || typeof t.keyFile !== 'string') return null;
  const tlsDir = path.dirname(path.resolve(t.certFile));
  const files = {
    tlsDir,
    caFile: path.join(tlsDir, TLS_FILE_NAMES.ca),
    certFile: path.join(tlsDir, TLS_FILE_NAMES.cert),
    keyFile: path.join(tlsDir, TLS_FILE_NAMES.key)
  };
  if (path.resolve(t.caFile) !== files.caFile || path.resolve(t.certFile) !== files.certFile || path.resolve(t.keyFile) !== files.keyFile) return null;
  return files;
}

/** What this core holds: its certificate, key and CA, and whether its key is recorded as generated here. */
export interface LocalNodeCert {
  cert: X509Certificate;
  certPem: string;
  keyPem: string;
  caCertPem: string;
  fingerprint: string;
  /** `renewals.json` records the key as generated here and names the certificate in place. */
  keyGeneratedHere: boolean;
  chain: string[];
}

/** Read this core's node certificate files; throws naming what is missing or unusable. */
export function readLocalNodeCert (files: NodeTlsFiles): LocalNodeCert {
  const certPem = fs.readFileSync(files.certFile, 'utf8');
  const keyPem = fs.readFileSync(files.keyFile, 'utf8');
  const caCertPem = fs.readFileSync(files.caFile, 'utf8');
  const cert = new crypto.X509Certificate(certPem);
  if (!certMatchesKey(certPem, keyPem)) throw new Error(`${files.keyFile} is not the key of ${files.certFile}`);
  const renewals = readRenewals(files.tlsDir);
  const record = renewals != null && !('problem' in renewals) ? renewals : null;
  const fingerprint = cert.fingerprint256;
  return {
    cert,
    certPem,
    keyPem,
    caCertPem,
    fingerprint,
    keyGeneratedHere: record != null && record.keyGeneratedHere && record.chain.includes(fingerprint),
    chain: record != null ? [...record.chain] : []
  };
}

/** Why this core's certificate is renewed now, or null. */
export function renewalReason (local: LocalNodeCert, timing: CertTiming): string | null {
  if (!local.keyGeneratedHere) return 'its key was not generated on this core';
  if (timing.renewDue) return `at most 2/3 of its lifetime left (valid until ${new Date(timing.notAfter).toISOString()})`;
  return null;
}

/** The status line of a node certificate (the boot, `bin/check-config.js`, each run): its level and text. */
export function certStatus (cert: X509Certificate, now: number = Date.now()): { level: 'info' | 'warn' | 'error'; message: string; timing: CertTiming } {
  const timing = certTiming(cert, now);
  const until = new Date(timing.notAfter).toISOString();
  const days = Math.floor(timing.remainingMs / (24 * 60 * 60 * 1000));
  if (timing.expired) {
    return {
      level: 'error',
      timing,
      message: `the node certificate (Raft TLS) expired on ${until}: this core's rqlited can no longer reach the other cores. It is not ` +
        'renewed any more: on the CA holder run `bin/bootstrap.js reissue-cert <coreId>`, then here `bin/bootstrap.js request-cert --token-file <file>`.'
    };
  }
  if (timing.urgent) {
    return { level: 'error', timing, message: `the node certificate (Raft TLS) expires on ${until} (${days} day(s) left) and was not renewed: check that the CA holder is reachable and serves POST /system/admin/cores/cert (see the renewal lines of this log).` };
  }
  if (timing.warn) {
    return { level: 'warn', timing, message: `the node certificate (Raft TLS) expires on ${until} (${days} day(s) left, under a third of its lifetime) and was not renewed yet.` };
  }
  return { level: 'info', timing, message: `the node certificate (Raft TLS) is valid until ${until}.` };
}

/**
 * Finish an install cut between its steps: `node.crt.next` left in the TLS
 * directory is moved in with the key it is for (`node.key.next`, or the key
 * already in place), its fingerprint added to `renewals.json`. One that is
 * for no key there, or that is not a certificate of the CA this core trusts
 * for `coreId` (when given), is removed. Its time is not checked: an expired
 * pair that matches still lets rqlited start, and says so. One issued before
 * a matching pair in place is older than it: removed. Returns what
 * was done, or null. Throws when the CA file cannot be read (nothing moved).
 *
 * @param [opts.lock] - the wait for the lock on `node.crt` (see `repairBeforeStart`)
 */
export function completeInterruptedInstall (files: NodeTlsFiles, { coreId = null, lock = {} }: { coreId?: string | null; lock?: { lockTimeoutMs?: number; staleLockMs?: number } } = {}): string | null {
  const certNext = path.join(files.tlsDir, NEXT_CERT);
  const keyNext = path.join(files.tlsDir, NEXT_KEY);
  if (!fs.existsSync(certNext)) return null;
  return lockTls(files, () => {
    if (!fs.existsSync(certNext)) return null;
    const certPem = fs.readFileSync(certNext, 'utf8');
    const notOurs = leftCertProblem(certPem, fs.readFileSync(files.caFile, 'utf8'), coreId);
    if (notOurs != null) {
      fs.rmSync(certNext, { force: true });
      return `removed ${certNext}: ${notOurs}`;
    }
    const nextKeyPem = fs.existsSync(keyNext) ? fs.readFileSync(keyNext, 'utf8') : null;
    const inPlaceKeyPem = fs.existsSync(files.keyFile) ? fs.readFileSync(files.keyFile, 'utf8') : null;
    const fingerprint = sha256Fingerprint(certPem);
    if (inPlacePairIsNewer(files, inPlaceKeyPem, certPem)) {
      fs.rmSync(certNext, { force: true });
      return `removed ${certNext}: it was issued before the matching pair in place`;
    }
    if (nextKeyPem != null && certMatchesKey(certPem, nextKeyPem)) {
      recordInChain(files, fingerprint, null);
      fsyncDir(files.tlsDir);
      fs.renameSync(keyNext, files.keyFile);
      fs.renameSync(certNext, files.certFile);
      fsyncDir(files.tlsDir);
      recordInChain(files, fingerprint, true);
      return 'moved in the renewed key and certificate an earlier run left';
    }
    if (inPlaceKeyPem != null && certMatchesKey(certPem, inPlaceKeyPem)) {
      recordInChain(files, fingerprint, null);
      fs.renameSync(certNext, files.certFile);
      fsyncDir(files.tlsDir);
      recordInChain(files, fingerprint, true);
      return 'moved in the renewed certificate an earlier run left (its key was in place)';
    }
    fs.rmSync(certNext, { force: true });
    return `removed ${certNext}: it is for no key in ${files.tlsDir}`;
  }, lock);
}

/** Whether the pair in place matches and its certificate was issued after `leftCertPem` (a `node.crt.next` older than it; whole seconds, so the same second is not older). */
function inPlacePairIsNewer (files: NodeTlsFiles, inPlaceKeyPem: string | null, leftCertPem: string): boolean {
  if (inPlaceKeyPem == null || !fs.existsSync(files.certFile)) return false;
  try {
    const inPlacePem = fs.readFileSync(files.certFile, 'utf8');
    if (!certMatchesKey(inPlacePem, inPlaceKeyPem)) return false;
    return Date.parse(new crypto.X509Certificate(inPlacePem).validFrom) > Date.parse(new crypto.X509Certificate(leftCertPem).validFrom);
  } catch {
    return false;
  }
}

/** Why a `node.crt.next` left behind is not a certificate of this core (issued by the trusted CA, `CN=<coreId>`), or null. */
function leftCertProblem (certPem: string, trustedCaPemText: string, coreId: string | null): string | null {
  let cert: X509Certificate;
  try { cert = new crypto.X509Certificate(certPem); } catch { return 'it cannot be read'; }
  if (issuerAmong(cert, caCertsOf(trustedCaPemText)) == null) return 'it is not issued by the cluster CA this core trusts';
  if (coreId != null && cert.subject !== `CN=${coreId}`) return `it is not for core ${coreId}`;
  return null;
}

/**
 * Before the master starts rqlited: finish an install cut between its steps
 * (`completeInterruptedInstall`), so that rqlited never starts on a key and a
 * certificate of different generations. Does nothing without the bootstrap
 * layout; never throws (a failure is a warning, the start goes on).
 *
 * A lock on `node.crt` left by a process killed mid-install (no one releases
 * it) is waited out until it is stale and broken, rather than given up on
 * after the usual wait: the start is delayed once instead of rqlited failing
 * on a mismatched pair until the lock is old enough. A pair that does not
 * match and that nothing here can repair is named (reissue-cert).
 *
 * @param [opts.staleLockMs] - age after which the lock is broken (tests)
 */
export function repairBeforeStart ({ config, warn, staleLockMs = TLS_STALE_LOCK_MS }: { config: ConfigReader; warn: LogLine; staleLockMs?: number }): string | null {
  try {
    const files = bootstrapLayout(config.get('storages:engines:rqlite:tls'));
    if (files == null) return null;
    // The wait below is silent: said first, so a slow start is explained in the log.
    if (fs.existsSync(files.certFile + '.lock')) {
      warn(`[node-cert] before starting rqlited: ${files.certFile}.lock is held (an install in progress, or left by a stopped process): waiting for it, up to ${Math.round((staleLockMs + 5000) / 1000)} s`);
    }
    const done = completeInterruptedInstall(files, { coreId: stringOf(config.get('core:id')), lock: { staleLockMs, lockTimeoutMs: staleLockMs + 5000 } });
    if (done != null) warn(`[node-cert] before starting rqlited: ${done}`);
    const left = interruptedInstallProblem(files);
    if (left != null) {
      warn(`[node-cert] before starting rqlited: ${left}; rqlited cannot start on this pair: on the CA holder, ` +
        `node bin/bootstrap.js reissue-cert ${stringOf(config.get('core:id')) ?? '<coreId>'}, then request-cert here`);
    }
    return done;
  } catch (err) {
    warn(`[node-cert] could not check the node certificate files for an interrupted renewal before starting rqlited: ${messageOf(err)}`);
    return null;
  }
}

/**
 * Why the files in place are an install cut between its steps (read only),
 * or null: `node.key` that is not the key of `node.crt`, with the renewed
 * certificate still beside them.
 */
export function interruptedInstallProblem (files: NodeTlsFiles): string | null {
  const certNext = path.join(files.tlsDir, NEXT_CERT);
  try {
    if (certMatchesKey(fs.readFileSync(files.certFile, 'utf8'), fs.readFileSync(files.keyFile, 'utf8'))) return null;
  } catch {
    return null; // missing files are reported elsewhere
  }
  return `${files.keyFile} is not the key of ${files.certFile}` + (fs.existsSync(certNext)
    ? ` (a renewal was cut while installing: ${certNext} is the certificate for the key in place, move it to ${files.certFile})`
    : '');
}

/**
 * The key of the renewal and its certificate request: `node.key.next` when an
 * earlier attempt left a usable one (asked again for the same key), else a
 * new key written there (0600) before anything is sent.
 */
export function prepareNextKey (files: NodeTlsFiles, coreId: string): { keyPem: string; csrPem: string; reused: boolean } {
  const keyNext = path.join(files.tlsDir, NEXT_KEY);
  if (fs.existsSync(keyNext)) {
    const keyPem = fs.readFileSync(keyNext, 'utf8');
    if (isNodeKey(keyPem)) return { keyPem, csrPem: createRequestForKey({ coreId, keyPem }), reused: true };
  }
  const { keyPem, csrPem } = createKeyAndRequest({ coreId });
  writeFileAtomic(keyNext, keyPem, 0o600);
  return { keyPem, csrPem, reused: false };
}

/**
 * Install a renewed (or reissued) node certificate for `node.key.next` (see
 * the module comment for the order). The files are written new (their
 * modification time is now), so rqlited loads them at its next handshake.
 */
export function installNodeCert (files: NodeTlsFiles, { certPem }: { certPem: string }): { fingerprint: string } {
  const keyNext = path.join(files.tlsDir, NEXT_KEY);
  const certNext = path.join(files.tlsDir, NEXT_CERT);
  return lockTls(files, () => {
    const keyPem = fs.readFileSync(keyNext, 'utf8');
    if (!certMatchesKey(certPem, keyPem)) throw new Error(`installNodeCert: the certificate is not for ${keyNext}`);
    const fingerprint = sha256Fingerprint(certPem);
    writeFileAtomic(certNext, certPem, 0o644);
    // Before the certificate is in place: a start with --bootstrap then finds it in the chain (applyBundle.appliedBundle).
    // The key is recorded as generated here only once it is in place (below).
    recordInChain(files, fingerprint, null);
    touch(keyNext);
    // Both new files on disk before either is moved in: a power loss leaves a pair to finish, never an empty one.
    fsyncDir(files.tlsDir);
    fs.renameSync(keyNext, files.keyFile);
    fs.renameSync(certNext, files.certFile);
    fsyncDir(files.tlsDir);
    recordInChain(files, fingerprint, true);
    return { fingerprint };
  });
}

/**
 * The SHA-256 fingerprint of the certificate rqlited serves on `port`
 * (`hosts` tried in turn), presenting `certPem` / `keyPem` as client
 * certificate; null when no host answers.
 */
export async function probeServedCert ({ hosts, port, certPem, keyPem, timeoutMs = 3000 }: { hosts: string[]; port: number; certPem: string; keyPem: string; timeoutMs?: number }): Promise<string | null> {
  for (const host of hosts) {
    try {
      const fp = await new Promise<string | null>((resolve, reject) => {
        // Only the served certificate is read (compared by fingerprint): no verification needed for that.
        const socket = tls.connect({ host, port, cert: certPem, key: keyPem, rejectUnauthorized: false }, () => {
          const served = socket.getPeerCertificate();
          socket.end();
          resolve(served?.fingerprint256 ?? null);
        });
        socket.setTimeout(timeoutMs, () => socket.destroy(new Error('timeout')));
        socket.on('error', reject);
      });
      if (fp != null) return fp;
    } catch { /* next host */ }
  }
  return null;
}

/** What one run did. */
export type RenewOutcome =
  | { action: 'none'; notAfter: number }
  | { action: 'renewed'; fingerprint: string; notAfter: number; locally: boolean }
  /** `transient`: the platform store or the CA holder did not answer (tried again soon); else a refusal or a local problem. */
  | { action: 'failed'; reason: string; notAfter: number | null; transient: boolean }
  | { action: 'expired'; notAfter: number };

type HttpPost = (url: string, body: Record<string, unknown>, caPem: string) => Promise<{ statusCode: number | undefined; body: unknown }>;

export interface RenewDeps {
  coreId: string;
  files: NodeTlsFiles;
  /** Whether this core holds the cluster CA its rqlited trusts (it signs its own renewal). */
  isCaHolder: () => boolean;
  /** On the CA holder: sign a renewal of `current` for the request (`certRenewHandler.issueRenewal`). */
  signLocally: (opts: { current: X509Certificate; csrPem: string; keyHash: string; now: number }) => IssueResult | { ok: false; reason: string; message?: string };
  /** The CA holder URLs to try, in order (`caHolderUrls`); empty when none is known. */
  resolveCaUrls: () => Promise<string[]>;
  httpPost?: HttpPost;
  /** The fingerprint of the certificate served on this core's Raft port, or null when it cannot be read. */
  probe?: (opts: { certPem: string; keyPem: string }) => Promise<string | null>;
  /** Write the end of validity in this core's core-info row. */
  reportNotAfter?: (notAfter: number) => Promise<void>;
  log?: LogLine;
  warn?: LogLine;
  error?: LogLine;
  now?: () => number;
  /** Wait between two probes (ms). */
  probeWaitMs?: number;
}

/**
 * One run of the renewer: see the module comment. Never throws (failures are its outcome).
 *
 * @param [opts.nextRetryMs] - when the scheduler tries again after a transient failure (said in the failure line)
 */
export async function renewOnce (deps: RenewDeps, { nextRetryMs = null }: { nextRetryMs?: number | null } = {}): Promise<RenewOutcome> {
  const { coreId, files, log = () => {}, warn = log, error = warn, now = Date.now } = deps;
  try {
    const repaired = completeInterruptedInstall(files, { coreId });
    if (repaired != null) warn(`[node-cert] ${repaired}`);
  } catch (err) {
    error(`[node-cert] an interrupted install could not be finished: ${messageOf(err)}`);
  }
  let local: LocalNodeCert;
  try {
    local = readLocalNodeCert(files);
  } catch (err) {
    error(`[node-cert] cannot read this core's node certificate files: ${messageOf(err)}`);
    return { action: 'failed', reason: messageOf(err), notAfter: null, transient: false };
  }
  const at = now();
  const timing = certTiming(local.cert, at);
  if (timing.expired) return { action: 'expired', notAfter: timing.notAfter };
  const reason = renewalReason(local, timing);
  if (reason == null) return { action: 'none', notAfter: timing.notAfter };

  // A failure inside the warning window is a warning (an error under 7 days); before it, an info line: retried at the next run.
  // One the next run will not cure (a refusal, no CA holder known) needs an operator: a warning at once.
  // A transient one (the platform store or the CA holder did not answer) is tried again soon by the scheduler.
  const failed = (why: string, { needsOperator = false, transient = false }: { needsOperator?: boolean; transient?: boolean } = {}): RenewOutcome => {
    const when = transient && nextRetryMs != null ? `retried in ${delayText(nextRetryMs)}` : 'retried at the next run';
    const line = `[node-cert] renewal failed (${why}); ${when}`;
    if (timing.urgent) error(line); else if (timing.warn || needsOperator) warn(line); else log(line);
    return { action: 'failed', reason: why, notAfter: timing.notAfter, transient };
  };
  log(`[node-cert] renewing the node certificate ${local.fingerprint}: ${reason}`);
  let next: { keyPem: string; csrPem: string; reused: boolean };
  try {
    next = prepareNextKey(files, coreId);
  } catch (err) {
    return failed('cannot prepare the new key: ' + messageOf(err));
  }

  let certPem: string;
  let locally = false;
  if (deps.isCaHolder()) {
    locally = true;
    const check = checkRequest(next.csrPem, { coreId });
    if (!check.ok) return failed('the certificate request of the new key is refused: ' + check.message);
    let issued;
    try {
      issued = deps.signLocally({ current: local.cert, csrPem: next.csrPem, keyHash: check.keyHash, now: at });
    } catch (err) {
      return failed('signing here failed: ' + messageOf(err));
    }
    if (!issued.ok) {
      if (identityRefusalLine(issued.reason, coreId, 'this core', local.fingerprint) != null) {
        error(`[node-cert] ${issued.reason}: the node certificate ${local.fingerprint} of this core is refused by the node certificate ledger ` +
          '(already renewed for another key, or not of this core\'s live line of certificates). Another holder of this core\'s identity: ' +
          'this host or that one is not the core. Investigate, then run `bin/bootstrap.js reissue-cert <coreId>` and `request-cert` here.');
      }
      return failed('signing here refused: ' + issued.reason + ('message' in issued && issued.message ? ` (${issued.message})` : ''), { needsOperator: true });
    }
    certPem = issued.cert.certPem;
  } else {
    let caUrls: string[];
    try {
      caUrls = await deps.resolveCaUrls();
    } catch (err) {
      // The platform store did not answer (as while the rqlite leader restarts: HTTP 503, leader not found).
      return failed('cannot find the CA holder: ' + messageOf(err), { transient: true });
    }
    if (caUrls.length === 0) return failed('no CA holder known: set cluster.ca.url, or upgrade the CA holder (its core-info row names it)', { needsOperator: true });
    const post = deps.httpPost ?? defaultHttpClient;
    // The answer is public material checked against the CA this core trusts: the host's CA certificates (the bundled ones,
    // NODE_EXTRA_CA_CERTS, the system store when node uses it) and the cluster CA all serve as transport trust.
    const transportCa = [...defaultCaCertificates(), local.caCertPem].join('\n');
    let answer: { statusCode: number | undefined; body: unknown } | null = null;
    let url = '';
    const misses: string[] = [];
    // Whether a URL missed for a reason the next minutes may cure (no answer, a timeout, 503 or a gateway's 502 / 504).
    let transientMiss = false;
    // Each known CA holder in turn: a URL that does not answer, or not as a CA holder (404, 503, 502, 504), gives way to the next.
    for (const caUrl of caUrls) {
      url = caUrl.replace(/\/+$/, '') + RENEW_PATH;
      let body: ReturnType<typeof createRenewalRequest>;
      try {
        body = createRenewalRequest({ coreId, certPem: local.certPem, keyPem: local.keyPem, csrPem: next.csrPem, caUrl, now: at });
      } catch (err) {
        misses.push(`POST ${url}: ${messageOf(err)}`);
        answer = null;
        continue;
      }
      try {
        answer = await post(url, body as unknown as Record<string, unknown>, transportCa);
      } catch (err) {
        misses.push(`POST ${url}: ${messageOf(err)}`);
        if (!isTlsVerificationError(err)) transientMiss = true;
        answer = null;
        continue;
      }
      const status = answer.statusCode;
      if (status === 404 || status === 503 || status === 502 || status === 504) {
        const hint = status === 404
          ? ' (the CA holder runs an earlier release: upgrade it first)'
          : status === 503 ? ' (that core cannot sign now)' : ' (a gateway: the CA holder behind it did not answer)';
        misses.push(`POST ${url}: HTTP ${status}${hint}`);
        if (status !== 404) transientMiss = true;
        answer = null;
        continue;
      }
      break;
    }
    if (answer == null) return failed(misses.join('; '), { transient: transientMiss });
    if (answer.statusCode !== 200) {
      const refused = answer.statusCode === 401 || answer.statusCode === 403;
      const hint = refused
        ? ' (see the CA holder\'s log: the name this core used for it, a certificate already renewed by another holder of this ' +
          'key, or a core removed)'
        : '';
      return failed([...misses, `POST ${url}: HTTP ${answer.statusCode}${hint}`].join('; '), { needsOperator: refused });
    }
    const a = answer.body as { certPem?: unknown; caCertPem?: unknown } | null;
    try {
      checkReceivedCert({ certPem: a?.certPem, answerCaCertPem: a?.caCertPem, caCertPem: local.caCertPem, coreId, keyPem: next.keyPem, now: at, what: 'renewed node certificate' });
    } catch (err) {
      return failed(messageOf(err));
    }
    certPem = a!.certPem as string;
  }

  let installed: { fingerprint: string };
  try {
    installed = installNodeCert(files, { certPem });
  } catch (err) {
    return failed('install failed: ' + messageOf(err));
  }
  const newCert = new crypto.X509Certificate(certPem);
  const notAfter = Date.parse(newCert.validTo);
  log(`[node-cert] node certificate renewed${locally ? ' (signed here, the CA holder)' : ''}: ${installed.fingerprint}, valid until ${newCert.validTo}, ` +
    `replacing ${local.fingerprint}`);
  await checkServed(deps, files, certPem, next.keyPem, installed.fingerprint);
  if (deps.reportNotAfter != null) {
    try { await deps.reportNotAfter(notAfter); } catch (err) { warn(`[node-cert] the core-info row was not updated: ${messageOf(err)}`); }
  }
  return { action: 'renewed', fingerprint: installed.fingerprint, notAfter, locally };
}

/** Read back the certificate served on the Raft port; touch the files once if rqlited still serves the earlier one. */
async function checkServed (deps: RenewDeps, files: NodeTlsFiles, certPem: string, keyPem: string, fingerprint: string): Promise<void> {
  const { probe, log = () => {}, error = log, probeWaitMs = PROBE_WAIT_MS } = deps;
  if (probe == null) return;
  const wait = () => new Promise((resolve) => setTimeout(resolve, probeWaitMs));
  let served: string | null = null;
  for (let round = 0; round < 2; round++) {
    for (let i = 0; i < PROBE_ATTEMPTS; i++) {
      served = await probe({ certPem, keyPem });
      if (served == null) {
        log('[node-cert] the certificate served on this core\'s Raft port could not be read (rqlited not reachable from here): not checked');
        return;
      }
      if (served === fingerprint) {
        log('[node-cert] rqlited serves the renewed certificate');
        return;
      }
      await wait();
    }
    if (round === 0) {
      // rqlited reloads on a newer modification time: make sure it sees one.
      touch(files.certFile);
      touch(files.keyFile);
    }
  }
  error(`[node-cert] rqlited still serves the certificate ${served} on this core's Raft port, not the renewed ${fingerprint}: restart the core ` +
    'to load the renewed files (they are in place)');
}

/** Options of `startFromConfig`. */
export interface StartOpts {
  config: ConfigReader;
  log: LogLine;
  warn: LogLine;
  error: LogLine;
  /** Replaces the network and platform reads (tests). */
  overrides?: Partial<RenewDeps>;
  firstRunDelayMs?: number;
  /** The waits before each new attempt after a transient failure of a scheduled run (tests; `RETRY_DELAYS_MS` by default). */
  retryDelaysMs?: number[];
}

/**
 * Start the renewer in the master process (see the module comment). Returns
 * null (one log line) when this core has no node certificate of the
 * bootstrap layout; else `{ stop, runNow }`. Logs the certificate's status at
 * once (the boot warning).
 */
export function startFromConfig (opts: StartOpts): { stop: () => void; runNow: () => Promise<RenewOutcome> } | null {
  // A background job: whatever goes wrong here is an error line, never a failed boot.
  try {
    return startRenewer(opts);
  } catch (err) {
    opts.error(`[node-cert] the node certificate renewer did not start: ${messageOf(err)}`);
    return null;
  }
}

function startRenewer ({ config, log, warn, error, overrides = {}, firstRunDelayMs = FIRST_RUN_DELAY_MS, retryDelaysMs = RETRY_DELAYS_MS }: StartOpts): { stop: () => void; runNow: () => Promise<RenewOutcome> } | null {
  // On the CA holder: a CA directory the server cannot read signs nothing, its own renewal included.
  const caAccess = caAccessProblemOf(config);
  if (caAccess != null) error('[node-cert] ' + caAccess);
  const files = bootstrapLayout(config.get('storages:engines:rqlite:tls'));
  const coreId = config.get('core:id');
  if (files == null || typeof coreId !== 'string' || coreId === '') {
    if (config.get('storages:engines:rqlite:tls') != null) {
      log('[node-cert] storages.engines.rqlite.tls does not name the files of the bootstrap layout (ca.crt, node.crt, node.key of one directory): its renewal is the operator\'s');
    }
    return null;
  }
  const problem = interruptedInstallProblem(files);
  if (problem != null) error(`[node-cert] ${problem}`);
  let lastErrorAt = 0;
  const status = () => {
    try {
      const s = certStatus(new crypto.X509Certificate(fs.readFileSync(files.certFile)));
      if (s.level === 'error') {
        if (Date.now() - lastErrorAt >= DAILY_MS) { lastErrorAt = Date.now(); error('[node-cert] ' + s.message); }
      } else if (s.level === 'warn') {
        warn('[node-cert] ' + s.message);
      } else {
        log('[node-cert] ' + s.message);
      }
    } catch (err) {
      error(`[node-cert] cannot read ${files.certFile}: ${messageOf(err)}`);
    }
  };
  status();
  const deps: RenewDeps = { ...depsFromConfig(config, files, coreId), log, warn, error, ...overrides };
  let timer: ReturnType<typeof setTimeout> | null = null;
  let stopped = false;
  let running: Promise<RenewOutcome> | null = null;
  const run = async (nextRetryMs: number | null): Promise<RenewOutcome> => {
    if (running != null) return running;
    running = renewOnce(deps, { nextRetryMs }).finally(() => { running = null; });
    const outcome = await running;
    // The status line once the attempts end, not before each new attempt.
    if (outcome.action !== 'renewed' && !willRetry(outcome, nextRetryMs)) status();
    return outcome;
  };
  // On demand (tests, routes): one attempt, as the scheduled runs never wait on it.
  const runNow = (): Promise<RenewOutcome> => run(null);
  // The transient failures of scheduled runs in a row (each one tried again after the next of retryDelaysMs).
  let retries = 0;
  const schedule = (delay: number) => {
    if (stopped) return;
    timer = setTimeout(() => {
      const nextRetryMs = retries < retryDelaysMs.length ? retryDelaysMs[retries] : null;
      run(nextRetryMs).then((outcome) => {
        if (willRetry(outcome, nextRetryMs)) {
          retries++;
          schedule(nextRetryMs as number);
          return;
        }
        retries = 0;
        schedule(RENEW_INTERVAL_MS + Math.floor((Math.random() * 2 - 1) * RENEW_JITTER_MS));
      }, (err) => {
        error(`[node-cert] renewal run failed: ${messageOf(err)}`);
        retries = 0;
        schedule(RENEW_INTERVAL_MS + Math.floor((Math.random() * 2 - 1) * RENEW_JITTER_MS));
      });
    }, delay);
    timer.unref?.();
  };
  schedule(firstRunDelayMs + Math.floor(Math.random() * firstRunDelayMs));
  return {
    stop: () => { stopped = true; if (timer != null) clearTimeout(timer); },
    runNow
  };
}

/** Whether a scheduled run is tried again soon: a transient failure while a retry is left. */
function willRetry (outcome: RenewOutcome, nextRetryMs: number | null): boolean {
  return outcome.action === 'failed' && outcome.transient && nextRetryMs != null;
}

/**
 * `cliOps.caAccessProblem` for this core's `cluster.ca.path` and
 * `cluster.tokens.path` (their defaults when unset): said at boot and by
 * `bin/check-config.js`. Never throws.
 */
export function caAccessProblemOf (config: ConfigReader): string | null {
  try {
    return caAccessProblem({
      caDir: stringOf(config.get('cluster:ca:path')) ?? DEFAULT_CA_DIR,
      tokensPath: stringOf(config.get('cluster:tokens:path')) ?? DEFAULT_TOKENS_PATH
    });
  } catch {
    return null;
  }
}

/** The renewer's dependencies read from the configuration and the platform (the master's). */
function depsFromConfig (config: ConfigReader, files: NodeTlsFiles, coreId: string): RenewDeps {
  const caDir = stringOf(config.get('cluster:ca:path')) ?? DEFAULT_CA_DIR;
  const tokensPath = stringOf(config.get('cluster:tokens:path')) ?? DEFAULT_TOKENS_PATH;
  const ca = new ClusterCA({ dir: caDir });
  const raftPort = Number(config.get('storages:engines:rqlite:raftPort')) || 4002;
  const coreIp = stringOf(config.get('core:ip'));
  return {
    coreId,
    files,
    isCaHolder: () => issuingCaProblem(ca, files.caFile) == null,
    signLocally: ({ current, csrPem, keyHash, now }) => issueRenewal({
      ca,
      ledger: new NodeCertLedger({ path: NodeCertLedger.pathFor(tokensPath) }),
      coreId,
      current,
      csrPem,
      keyHash,
      nodeCertDays: nodeCertDaysOf(config),
      now
    }),
    resolveCaUrls: () => resolveCaUrls(config, coreId),
    probe: ({ certPem, keyPem }) => probeServedCert({ hosts: ['127.0.0.1', ...(coreIp != null ? [coreIp] : [])], port: raftPort, certPem, keyPem }),
    reportNotAfter: async (notAfter) => {
      const platformDB = (await import('storages')).platformDB as {
        getCoreInfo: (id: string) => Promise<Record<string, unknown> | null>;
        setCoreInfo: (id: string, info: Record<string, unknown>) => Promise<void>;
      };
      const info = await platformDB.getCoreInfo(coreId);
      if (info != null) await platformDB.setCoreInfo(coreId, { ...info, nodeCertNotAfter: notAfter });
    }
  };
}

/** The content of the file `bin/bootstrap.js reissue-cert` writes (see `cliOps.reissueCert`). */
export interface ReissueTicket {
  version: 1;
  kind: 'reissue';
  coreId: string;
  joinUrl: string;
  joinToken: string;
  expiresAt: number;
}

/** The ticket in `text`, or throws naming what is wrong. */
export function parseReissueTicket (text: string): ReissueTicket {
  let t: Partial<ReissueTicket> | null = null;
  try { t = JSON.parse(text); } catch { t = null; }
  if (t == null || typeof t !== 'object' || t.version !== 1 || t.kind !== 'reissue') throw new Error('not a reissue token file (written by bin/bootstrap.js reissue-cert)');
  if (typeof t.coreId !== 'string' || t.coreId === '') throw new Error('the reissue token file names no core id');
  if (typeof t.joinUrl !== 'string' || !/^https?:\/\/[^@/]+\//.test(t.joinUrl)) throw new Error('the reissue token file names no join URL');
  if (parseJoinToken(t.joinToken) == null) throw new Error('the reissue token file holds no join token');
  return t as ReissueTicket;
}

/**
 * `bin/bootstrap.js request-cert --token-file <f>`, on a core whose node
 * certificate cannot be renewed (expired, or refused): a new key, a request
 * through the join route with the reissue token (the same protocol as a
 * join: MAC, sealed answer), the answer checked against the CA this core
 * trusts, then installed as a renewal is (`installNodeCert`). The token file
 * is deleted once the certificate is installed. Throws with what to do next.
 */
export async function requestCert ({ ticket, files, coreId, trustSystemCa = false, httpPost = defaultHttpClient, retryDelayMs = 2000, log = () => {} }: {
  ticket: ReissueTicket; files: NodeTlsFiles; coreId: string; trustSystemCa?: boolean; httpPost?: HttpPost; retryDelayMs?: number; log?: LogLine
}): Promise<{ fingerprint: string; notAfter: number }> {
  if (ticket.coreId !== coreId) throw new Error(`request-cert: the token file is for core ${ticket.coreId}, this core is ${coreId}`);
  if (ticket.expiresAt <= Date.now()) throw new Error('request-cert: the reissue token has expired: run reissue-cert again on the CA holder');
  const repaired = completeInterruptedInstall(files, { coreId });
  if (repaired != null) log(repaired);
  const caCertPem = fs.readFileSync(files.caFile, 'utf8');
  const next = prepareNextKey(files, coreId);
  const { request, ephPrivateKey, sealKey, requestHash } = createJoinRequest({ token: ticket.joinToken, coreId, csrPem: next.csrPem });
  const transportCa = trustSystemCa ? '' : caCertPem;
  let response: { statusCode: number | undefined; body: unknown } | null = null;
  let lastError: Error | null = null;
  for (let attempt = 0; attempt <= 3 && response == null; attempt++) {
    if (attempt > 0) {
      log(`request to ${ticket.joinUrl} failed (${lastError?.message}): sending the same request again`);
      if (retryDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
    }
    try {
      const answer = await httpPost(ticket.joinUrl, request as unknown as Record<string, unknown>, transportCa);
      if (answer.statusCode === 502 || answer.statusCode === 504) lastError = new Error(`HTTP ${answer.statusCode} from a gateway`);
      else response = answer;
    } catch (err) {
      lastError = err instanceof Error ? err : new Error(String(err));
    }
  }
  if (response == null) throw new Error(`request-cert: ${ticket.joinUrl} did not answer: ${lastError?.message}`);
  if (response.statusCode !== 200) {
    throw new Error(`request-cert: HTTP ${response.statusCode}: ${JSON.stringify(response.body)} (the CA holder's log says why: a token ` +
      'unknown, expired or used, or a core it no longer signs for)');
  }
  const grant = openGrant(response.body, { ephPrivateKey, sealKey, requestHash });
  if (grant.kind !== 'reissue') throw new Error('request-cert: the answer is not a reissued certificate');
  checkReceivedCert({ certPem: grant.certPem, answerCaCertPem: grant.caCertPem, caCertPem, coreId, keyPem: next.keyPem, what: 'reissued node certificate' });
  try {
    const { fingerprint } = installNodeCert(files, { certPem: grant.certPem as string });
    return { fingerprint, notAfter: Date.parse(new crypto.X509Certificate(grant.certPem as string).validTo) };
  } catch (err) {
    // The master's renewer may have installed a renewal for the same new key meanwhile (it took node.key.next): that pair is as good.
    const inPlace = installedForKey(files, next.keyPem);
    if (inPlace == null) throw err;
    log(`the master's renewer installed a certificate for the same new key meanwhile (${inPlace.fingerprint}): kept`);
    return inPlace;
  }
}

/** The certificate in place when it and the key in place are the pair of `keyPem`, else null. */
function installedForKey (files: NodeTlsFiles, keyPem: string): { fingerprint: string; notAfter: number } | null {
  try {
    const certPem = fs.readFileSync(files.certFile, 'utf8');
    if (fs.readFileSync(files.keyFile, 'utf8') !== keyPem || !certMatchesKey(certPem, keyPem)) return null;
    const cert = new crypto.X509Certificate(certPem);
    return { fingerprint: cert.fingerprint256, notAfter: Date.parse(cert.validTo) };
  } catch {
    return null;
  }
}

/** The core-info row fields `caHolderUrls` reads. */
export type CaHolderRow = { id: string; caHolder?: unknown; caUrl?: unknown };

/**
 * The CA holder URLs a core tries, in order: `cluster.ca.url` when set, then
 * each other core-info row marked `caHolder: true` (by id): its `caUrl` when
 * it is a usable peer URL (`peerUrlProblem`: https, no credentials), else its
 * URL as `resolveUrl` gives it. Without duplicates; empty when none is known.
 * A CA moved to another core leaves the earlier holder's row marked until
 * that row goes: the next one is tried.
 */
export async function caHolderUrls ({ configured, rows, coreId, allowInsecure = false, resolveUrl }: {
  configured: string | null; rows: CaHolderRow[]; coreId: string; allowInsecure?: boolean; resolveUrl: (coreId: string) => Promise<string | null | undefined>
}): Promise<string[]> {
  const urls: string[] = [];
  const add = (url: unknown) => {
    if (typeof url !== 'string' || url.length === 0) return;
    const clean = url.replace(/\/+$/, '');
    if (!urls.includes(clean)) urls.push(clean);
  };
  add(configured);
  const holders = rows.filter((c) => c.caHolder === true && c.id !== coreId).sort((a, b) => a.id.localeCompare(b.id));
  for (const holder of holders) {
    if (typeof holder.caUrl === 'string' && peerUrlProblem(holder.caUrl, { allowInsecure }) == null) add(holder.caUrl);
    else add(await resolveUrl(holder.id));
  }
  return urls;
}

/** `caHolderUrls` from this core's configuration and the platform's core-info rows. */
async function resolveCaUrls (config: ConfigReader, coreId: string): Promise<string[]> {
  const { getPlatform } = await import('platform');
  const platform = await getPlatform();
  return await caHolderUrls({
    configured: stringOf(config.get('cluster:ca:url')),
    rows: await platform.getAllCoreInfos() as CaHolderRow[],
    coreId,
    allowInsecure: insecurePeerUrlAllowed(config),
    resolveUrl: (id) => platform.resolveCoreUrl(id)
  });
}

/** `cluster.ca.nodeCertDays` (the default when unset); throws on an unusable value. */
export function nodeCertDaysOf (config: ConfigReader): number {
  return nodeCertDaysFromConfig(config.get('cluster:ca:nodeCertDays'));
}

/** The CA certificates (PEM text) of `caFile`, the file this core's rqlited trusts; null without one. Throws when unreadable. */
export function trustedCaPem (caFile: string | null): string | null {
  return caFile != null ? fs.readFileSync(caFile, 'utf8') : null;
}

/** The host's CA certificates node trusts by default (bundled, `NODE_EXTRA_CA_CERTS`, the system store when enabled). */
export function defaultCaCertificates (): string[] {
  const t = tls as unknown as { getCACertificates?: (type?: string) => string[] };
  return typeof t.getCACertificates === 'function' ? t.getCACertificates('default') : [...tls.rootCertificates];
}

/**
 * What this core writes in its core-info row about its node certificate
 * (`Platform.registerSelf`): `nodeCertNotAfter` (epoch ms) when it has one,
 * and `caHolder: true` with `caUrl` (its `core.url` or `dnsLess.publicUrl`)
 * when it holds the cluster CA its rqlited trusts: the other cores renew
 * there. Reads only; never throws.
 */
export function coreInfoCertFields (config: ConfigReader): { nodeCertNotAfter?: number; caHolder?: true; caUrl?: string } {
  const out: { nodeCertNotAfter?: number; caHolder?: true; caUrl?: string } = {};
  const tlsConfig = config.get('storages:engines:rqlite:tls') as { caFile?: unknown; certFile?: unknown } | null | undefined;
  if (tlsConfig == null || typeof tlsConfig !== 'object') return out;
  try {
    if (typeof tlsConfig.certFile === 'string') {
      const notAfter = Date.parse(new crypto.X509Certificate(fs.readFileSync(tlsConfig.certFile)).validTo);
      if (Number.isFinite(notAfter)) out.nodeCertNotAfter = notAfter;
    }
  } catch { /* unreadable: not advertised */ }
  try {
    if (typeof tlsConfig.caFile === 'string') {
      const ca = new ClusterCA({ dir: stringOf(config.get('cluster:ca:path')) ?? DEFAULT_CA_DIR });
      if (issuingCaProblem(ca, tlsConfig.caFile) == null) {
        out.caHolder = true;
        const url = stringOf(config.get('core:url')) ?? stringOf(config.get('dnsLess:publicUrl'));
        if (url != null) out.caUrl = url.replace(/\/+$/, '');
      }
    }
  } catch { /* not the holder */ }
  return out;
}

/**
 * The hosts a renewal request may be signed for on this core (the CA
 * holder): the hosts of `core.url`, `dnsLess.publicUrl` and
 * `<core.id>.<dns.domain>`, lowercased.
 */
export function renewalCaHosts (config: ConfigReader): string[] {
  const hosts = new Set<string>();
  for (const key of ['core:url', 'dnsLess:publicUrl']) {
    const url = stringOf(config.get(key));
    if (url == null) continue;
    try { hosts.add(caHostOf(url)); } catch { /* not a URL */ }
  }
  const id = stringOf(config.get('core:id'));
  const domain = stringOf(config.get('dns:domain'));
  if (id != null && domain != null) hosts.add(`${id}.${domain}`.toLowerCase());
  return [...hosts];
}

// --- helpers ---

/** How long an install waits for the lock on `node.crt` held by another process. */
const TLS_LOCK_TIMEOUT_MS = 10000;
/** Age after which that lock is broken (its holder died mid-install). */
const TLS_STALE_LOCK_MS = 60000;

function lockTls<T> (files: NodeTlsFiles, work: () => T, { lockTimeoutMs = TLS_LOCK_TIMEOUT_MS, staleLockMs = TLS_STALE_LOCK_MS }: { lockTimeoutMs?: number; staleLockMs?: number } = {}): T {
  return withFileLock(files.certFile, { lockTimeoutMs, staleLockMs, label: 'node certificate install' }, work);
}

/**
 * Add `fingerprint` to the chain of `renewals.json` (after the certificate in
 * place, kept as the earlier link). `keyGeneratedHere`: true once the new key
 * is in place; null keeps the value recorded (false without a record).
 */
function recordInChain (files: NodeTlsFiles, fingerprint: string, keyGeneratedHere: boolean | null): void {
  const renewals = readRenewals(files.tlsDir);
  const record = renewals != null && !('problem' in renewals) ? renewals : null;
  const chain = record != null ? [...record.chain] : [];
  try {
    const inPlace = sha256Fingerprint(fs.readFileSync(files.certFile, 'utf8'));
    if (!chain.includes(inPlace)) chain.push(inPlace);
  } catch { /* no certificate in place */ }
  if (!chain.includes(fingerprint)) chain.push(fingerprint);
  const generatedHere = keyGeneratedHere ?? (record?.keyGeneratedHere === true);
  writeFileAtomic(path.join(files.tlsDir, RENEWALS_FILE_NAME), renewalsText({ keyGeneratedHere: generatedHere, chain }), 0o644);
}

function touch (file: string): void {
  const t = new Date();
  try { fs.utimesSync(file, t, t); } catch { /* gone */ }
}

function stringOf (v: unknown): string | null {
  return typeof v === 'string' && v.length > 0 ? v : null;
}

function messageOf (err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Whether a request error is the CA holder's certificate refused by this core
 * (not trusted, expired, another name): a setting to fix, which retrying does
 * not cure. Any other error (refused, reset, timeout, DNS) is a network one.
 */
export function isTlsVerificationError (err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === 'string' && /CERT|SELF_SIGNED|UNABLE_TO_VERIFY|UNABLE_TO_GET_ISSUER|ERR_TLS_CERT|HOSTNAME_MISMATCH/.test(code);
}

/** `30 s`, `2 min`, `500 ms`: a wait as a log line says it. */
function delayText (ms: number): string {
  if (ms < 1000) return `${ms} ms`;
  if (ms < 60 * 1000) return `${Math.round(ms / 1000)} s`;
  return `${Math.round(ms / 60000)} min`;
}
