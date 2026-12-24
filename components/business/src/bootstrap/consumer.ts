/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
import type { IncomingMessage } from 'node:http';
import type { StagedBundle, StagedRequest } from './applyBundle.ts';
const require = createRequire(import.meta.url);
/**
 * Bootstrap-mode driver for `bin/master.js --bootstrap`.
 *
 * Walks a fresh core through the consume-side of the bootstrap dance:
 *   1. Read the armored bundle file from `bundlePath`.
 *   2. Resolve the passphrase from `--bootstrap-passphrase-file` (preferred)
 *      or interactively from a TTY. Tests inject `passphrase` directly.
 *   3. stageBundle(...): decrypt, validate and stage in a private directory
 *      (see ./applyBundle.ts). Before anything is sent, this core's clock is
 *      checked against the issuing core's (`clockSkewSeconds`).
 *   4. A version 8 bundle (a request ticket): staging generated this core's
 *      node key and a certificate request; POST the request to the bundle's
 *      joinUrl, authenticated by the MAC of the join token and carrying an
 *      ephemeral X25519 key (JoinGrant.ts). A network error is retried with
 *      the same request, 3 times. The answer is opened with the ephemeral key
 *      and the token, and checked (`applyBundle.checkGrant`: the certificate
 *      is for this key, from the bundle's CA, for this core id, valid now; the
 *      secrets well formed) before the certificate, the CA certificate and
 *      bootstrap-config.yml (with the platform secrets of the answer) are
 *      staged.
 *      A bundle of the earlier form (versions 1 to 7): bootstrap-config.yml
 *      and the TLS files it carries are staged; POST {coreId, token,
 *      tlsFingerprint} to its ackUrl.
 *      Either request goes with the bundled CA cert pinned (`ca:` option on
 *      the https request), so any TLS endpoint not issued by the cluster CA
 *      is refused. `trustSystemCa` drops the pin and verifies against the
 *      system CA store instead (for cores whose API origin is fronted by a
 *      public/ACME cert); the join token remains the authenticator (and, for
 *      a version 8 join, the answer is sealed to this core's keys).
 *   5. On an accepted join, move the staged files into place; on any failure
 *      before that (clock skew, network, refused request, an answer that
 *      fails the checks), remove them, so a refused join leaves no platform
 *      secret and no node key on disk.
 *   6. Delete the original bundle file on success: its join token is used on
 *      the issuing core. A passphrase file is never removed; the operator is
 *      told to delete it.
 *   A restart of the same command finds an earlier run's files in place
 *   (`applyBundle.appliedBundle`; `bootstrap-config.yml` records the bundle
 *   file and its node certificate fingerprint): with the bundle file gone and
 *   the same file recorded, or with the bundle file still there (it could not
 *   be deleted) carrying the node certificate in place, nothing is done and
 *   the start goes on (it retries the Raft join). Another path, or a bundle of
 *   another core id, is refused; a re-issued bundle of the same core id is a
 *   new join (see `appliedIdentityCheck`).
 *
 * Pure-ish: no boiler, no PlatformDB, no rqlited. The httpClient dep is
 * injectable so unit tests can stand in a fake POST that returns canned
 * status codes.
 */

const fs = require('node:fs');
const path = require('node:path');
const https = require('node:https');
const http = require('node:http');
const { URL } = require('node:url');

const applyBundleMod = require('./applyBundle.ts');
const JoinGrant = require('./JoinGrant.ts');

/** Retries of a join request after a network error, with the same request. */
const JOIN_RETRIES = 3;
/** How long the default HTTP client waits for an answer. */
const HTTP_TIMEOUT_MS = 60 * 1000;
/** Largest answer the default HTTP client reads (a join grant or an ack snapshot is far smaller). */
const MAX_ANSWER_BYTES = 1024 * 1024;

interface HttpResponse {
  statusCode: number | undefined;
  body: unknown;
}
type HttpClient = (url: string, payload: Record<string, unknown>, caCertPem: string) => Promise<HttpResponse>;
type ClockProbeResult = { serverTimeMs: number; rttMs: number; localMs: number } | null;
type ClockProbe = (originUrl: string, caCertPem: string) => Promise<ClockProbeResult>;

interface ConsumeOpts {
  bundlePath: string;
  passphrase?: string;
  passphraseFile?: string;
  configDir: string;
  tlsDir: string;
  httpClient?: HttpClient;
  trustSystemCa?: boolean;
  asNonVoter?: boolean;
  force?: boolean;
  clockSkewSeconds?: number;
  clockProbe?: ClockProbe;
  /** Wait between the retries of a join request (ms, default 2000). */
  joinRetryDelayMs?: number;
  log?: (msg: string) => void;
}

interface ConsumeResult {
  coreId: string;
  /** The ack's answer (a bundle of the earlier form); null for a version 8 join. */
  ackResponse: unknown;
  /** A version 8 join: the fingerprint of the node certificate the CA holder issued for this core's key. */
  joinedCertFingerprint?: string;
  configPath: string;
  previousGeneratedOverrideBackup: string | null;
  tlsPaths: Record<string, string>;
  bundleDeleted: boolean;
  /** The bundle file was gone and an earlier --bootstrap had applied it: nothing was done. */
  alreadyApplied?: boolean;
}

/**
 * Join the cluster with a bundle; see the module comment for the steps.
 *
 * @param opts.bundlePath - path to the armored bundle file (`bin/bootstrap.js`
 *                          names it bootstrap-<id>.json.age by default)
 * @param [opts.passphrase] - if given, used directly (test path)
 * @param [opts.passphraseFile] - read from this file; one trailing newline removed
 * @param opts.configDir - where bootstrap-config.yml goes
 * @param opts.tlsDir - where ca.crt / node.crt / node.key go
 * @param [opts.httpClient] - (url, body, caCertPem) => Promise<{ statusCode, body }>;
 *                                       defaults to a CA-pinned node https POST
 * @param [opts.trustSystemCa=false] - verify the ack and the clock probe
 *                                     against the system CA store, not the cluster CA
 * @param [opts.asNonVoter=true] - join as a Raft non-voter
 * @param [opts.force=false] - stage although override-config.yml sets keys the bundle provides
 * @param [opts.clockSkewSeconds] - refuse the join (before the ack) when this
 *                                  core's clock differs from the issuing core's
 *                                  by more; default 30, 0 disables
 * @param [opts.clockProbe] - (originUrl, caCertPem) => Promise<{ serverTimeMs, rttMs, localMs } | null>;
 *                            defaults to a GET of the issuing core's root
 * @param [opts.log] - logger; default: console.log with a `[bootstrap] ` prefix
 * @returns the core id, the ack body, the written config and TLS paths, the
 *          backup of an earlier generated override (or null) and whether the
 *          bundle file was deleted
 */
async function consume (opts: ConsumeOpts): Promise<ConsumeResult> {
  const {
    bundlePath, passphrase, passphraseFile, configDir, tlsDir,
    httpClient = defaultHttpClient,
    trustSystemCa = false,
    asNonVoter = true,
    force = false,
    clockSkewSeconds = 30,
    clockProbe = defaultClockProbe,
    joinRetryDelayMs = 2000,
    log = (m: string) => console.log('[bootstrap] ' + m)
  } = opts || ({} as ConsumeOpts);

  if (!bundlePath) throw new Error('consume: bundlePath is required');
  if (!configDir) throw new Error('consume: configDir is required');
  if (!tlsDir) throw new Error('consume: tlsDir is required');
  const resolvedBundlePath = path.resolve(bundlePath);
  if (!fs.existsSync(bundlePath)) {
    // A restart of a core whose first start applied the bundle (and deleted
    // it after the accepted ack), its Raft join having failed say: the
    // supervisor re-runs the same command. The files are in place: go on
    // into the normal start, which retries the join.
    const done = applyBundleMod.appliedBundle({ configDir, tlsDir });
    if ('problem' in done) {
      throw new Error(`consume: bundle file not found at ${bundlePath}, and no bundle applied by an earlier --bootstrap ` +
        `is in place on this core (${done.problem})`);
    }
    // The apply in place must be of this bundle file: a re-join with a new
    // bundle whose path is mistyped (or not copied) must not go on with the
    // earlier identity. An apply written before the bundle file was recorded
    // is accepted on its files alone, as it was then.
    if (done.recordedBundlePath != null && done.recordedBundlePath !== resolvedBundlePath) {
      throw new Error(`consume: bundle file not found at ${bundlePath}. This core holds the bundle an earlier --bootstrap ` +
        `applied from ${done.recordedBundlePath} (core ${done.coreId}), not one from this path: to apply a new bundle, ` +
        'put its file at the path given; if the earlier join is the one intended, start without --bootstrap.');
    }
    if (done.recordedFingerprint == null) {
      log(`${done.configPath} records no bundle (written by an earlier release): its files are accepted as they are.`);
    }
    return alreadyAppliedResult(done, false, `The bundle file ${bundlePath} is gone and this core already holds the ` +
      `bundle an earlier --bootstrap applied (core ${done.coreId}: ${done.configPath}, TLS files in ${tlsDir})`, log);
  }

  const armoredBundle = fs.readFileSync(bundlePath, 'utf8');
  const inPlace = applyBundleMod.appliedBundle({ configDir, tlsDir });
  if (!('problem' in inPlace)) {
    // The bundle file is still there (it could not be deleted after the
    // accepted ack: a read-only mount, say) and an apply is in place: compare
    // identities before anything else, so a restart never acks a spent token.
    const recheck = appliedIdentityCheck({
      armoredBundle, bundlePath, passphrase, passphraseFile, inPlace, log
    });
    if (recheck != null) return recheck;
  }
  const resolvedPassphrase = resolvePassphrase({ passphrase, passphraseFile });

  log(`Applying bundle ${bundlePath} ...`);
  if (asNonVoter) {
    log('Joining as a NON-VOTER (default): this core replicates the platform ' +
      'DB and forwards writes to the leader, but does not count toward Raft ' +
      'quorum, so it cannot stall the cluster if it becomes unreachable.');
  } else {
    log('Joining as a VOTER (--bootstrap-as-voter): this core counts toward ' +
      'Raft quorum. Only safe at >=3 voters — two voters give a 2-of-2 cluster ' +
      'where either core dying is an outage.');
  }
  // The operator's passphrase file is never removed here: name it, so the
  // bundle and its passphrase do not stay side by side unnoticed.
  const usesPassphraseFile = !(typeof passphrase === 'string' && passphrase.length > 0) && passphraseFile != null;
  let applied: StagedBundle | null = null;
  let ackResponse: HttpResponse | null = null;
  let joinedCertFingerprint: string | undefined;
  try {
    // Secrets and the node key stay in a staging directory until the issuing
    // core accepts the join; any failure before that removes them.
    applied = await applyBundleMod.stageBundle({
      armoredBundle, passphrase: resolvedPassphrase, configDir, tlsDir, asNonVoter, force, bundlePath: resolvedBundlePath
    }) as StagedBundle;
    const staged = applied;
    log(`Staged the bundle files in ${staged.stagingDir}`);
    try {
      if (staged.kind === 'request') {
        log(`Version ${staged.bundle.version} bundle: this core generated its node key; asking the CA holder for its certificate.`);
        const grant = await checkClockAndJoin({ applied: staged, trustSystemCa, clockSkewSeconds, clockProbe, httpClient, joinRetryDelayMs, log });
        try {
          joinedCertFingerprint = staged.applyGrant(grant).tlsFingerprint;
        } catch (err) {
          throw new Error(`${(err as Error).message}. ${usedTokenAdvice(staged.coreId)}`);
        }
        log(`Join accepted: node certificate ${joinedCertFingerprint} issued for this core's key`);
      } else {
        log(`Version ${staged.bundle.version} bundle (the earlier form: it carries the platform secrets and a node key); acking.`);
        ackResponse = await checkClockAndAck({ applied: staged, trustSystemCa, clockSkewSeconds, clockProbe, httpClient, log });
      }
    } catch (err) {
      try {
        staged.discard();
        log('Removed the staged files: nothing was written to ' + configDir + ' or ' + tlsDir);
      } catch (cleanupErr) {
        log(`Warning: could not remove the staging directory ${staged.stagingDir}: ${(cleanupErr as Error).message}; delete it by hand, it holds ` +
          (staged.kind === 'request' ? 'this core\'s node key' : 'platform secrets'));
      }
      // A run whose join was accepted and whose move failed (a restart of the
      // same command lands here: its token is spent, the join refused) left its
      // files for the operator: name them, they are what finishes the join.
      const kept = applyBundleMod.commitFailedStaging(configDir);
      if (kept.length > 0) {
        throw new Error(`${(err as Error).message}. An earlier --bootstrap had its join accepted and could not move its ` +
          `files into place: they are kept in ${kept.join(', ')} (see the ${applyBundleMod.COMMIT_FAILED_MARKER} file ` +
          `there). Move them to ${tlsDir} and ${staged.configPath} by hand, delete that directory, then start the core ` +
          'without --bootstrap.');
      }
      throw err;
    }

    try {
      staged.commit();
    } catch (err) {
      const message = (err as Error).message;
      // Kept by the next runs (the supervisor restarting the same command) until the operator finishes the move.
      const kept = applyBundleMod.markCommitFailed(staged.stagingDir, message);
      throw new Error(`${staged.kind === 'request' ? 'join' : 'ack'} accepted (the join token is spent) but moving the staged files into place failed: ${message}. ` +
        `The files are in ${staged.stagingDir}${kept ? ' (kept by later runs)' : ''}: move them to ${tlsDir} and ` +
        `${staged.configPath} by hand, delete that directory, then start the core without --bootstrap.`);
    }
  } catch (err) {
    if (usesPassphraseFile) {
      log(`Warning: the bundle ${bundlePath} and its passphrase file ${passphraseFile} are still on this disk: ` +
        (applied?.kind === 'request'
          ? 'together they let a host join the platform while the bundle\'s join token is unused. '
          : 'together they hold the platform admin key and a node identity. ') +
        'Delete both, or keep them on separate media until the retry.');
    }
    throw err;
  }
  log(`Wrote ${applied.configPath}`);
  log(`Wrote TLS files in ${tlsDir}`);

  const bundleDeleted = deleteSpentBundle(bundlePath, log, applied.kind === 'request');
  if (usesPassphraseFile) {
    log(`The passphrase file ${passphraseFile} is no longer needed and was not removed: delete it.`);
  }

  const result: ConsumeResult = {
    coreId: applied.coreId,
    ackResponse: ackResponse?.body ?? null,
    configPath: applied.configPath,
    previousGeneratedOverrideBackup: applied.previousGeneratedOverrideBackup,
    tlsPaths: { ...applied.tlsPaths },
    bundleDeleted
  };
  if (joinedCertFingerprint != null) result.joinedCertFingerprint = joinedCertFingerprint;
  return result;
}

/** What `applyBundle.appliedBundle` finds in place (its non-problem answer). */
interface AppliedInPlace {
  coreId: string;
  configPath: string;
  tlsPaths: Record<string, string>;
  nodeCertFingerprint: string;
  recordedBundlePath: string | null;
  recordedFingerprint: string | null;
  recordedBundleSha256: string | null;
}

/**
 * A bundle file given while an earlier `--bootstrap` apply is in place.
 * - Its content hashes to the SHA-256 the apply recorded (and the node
 *   certificate in place is the recorded one, checked by `appliedBundle`):
 *   the bundle that was applied (its file could not be deleted after the
 *   accepted ack, a read-only mount say), told apart without the passphrase.
 * Otherwise (no hash recorded, or another file) it is decrypted and its node
 *   certificate compared with the one in place:
 * - The same certificate: the bundle that was applied.
 *   In both cases: no ack, nothing written; the spent file is deleted if it
 *   can be. Returns the result.
 * - Another certificate for the same core id (a bundle re-issued with
 *   `new-core --replace`): returns null, the caller applies it as a new join;
 *   nothing is replaced unless the issuing core accepts its ack.
 * - Another core id: refused before the ack (the token stays unused). The
 *   files in place show the ack of that core id was accepted, so the issuing
 *   core counts it and this host's Raft data dir may hold its state; applying
 *   another core's bundle over them is not a join.
 * Without the passphrase (its file deleted after the join, say) the decrypt
 * comparison cannot be made: refused, naming the way out.
 */
function appliedIdentityCheck ({ armoredBundle, bundlePath, passphrase, passphraseFile, inPlace, log }: {
  armoredBundle: string; bundlePath: string; passphrase?: string; passphraseFile?: string; inPlace: AppliedInPlace; log: (msg: string) => void
}): ConsumeResult | null {
  // The record is written with the fingerprint line, which `appliedBundle`
  // has matched against the node certificate in place.
  if (inPlace.recordedBundleSha256 != null && inPlace.recordedFingerprint != null &&
      applyBundleMod.bundleFileSha256(armoredBundle) === inPlace.recordedBundleSha256) {
    // Whether it carried secrets is not known without its passphrase: warned as if it did.
    const bundleDeleted = deleteSpentBundle(bundlePath, log, false);
    return alreadyAppliedResult(inPlace, bundleDeleted, `The bundle ${bundlePath} is the one an earlier --bootstrap ` +
      `applied: this core already holds it (core ${inPlace.coreId}, the same bundle file)`, log);
  }
  let resolved: string;
  try {
    resolved = resolvePassphrase({ passphrase, passphraseFile });
  } catch (err) {
    throw new Error(`${(err as Error).message}. The bundle file ${bundlePath} is still there and this core already holds ` +
      `a bundle an earlier --bootstrap applied (core ${inPlace.coreId}): telling whether it is the same one needs its ` +
      'passphrase. If the earlier join is the one intended, start without --bootstrap (and delete the bundle file).');
  }
  const bundle = applyBundleMod.decryptBundle(armoredBundle, resolved) as { version: number; node: { id: string; certPem?: string } };
  const request = typeof bundle.node.certPem !== 'string';
  if (!request) {
    // The certificate in place, or the one the apply recorded (renewed since: `appliedBundle` followed the chain).
    const fingerprint = applyBundleMod.sha256Fingerprint(bundle.node.certPem as string);
    if (fingerprint === inPlace.nodeCertFingerprint || fingerprint === inPlace.recordedFingerprint) {
      const bundleDeleted = deleteSpentBundle(bundlePath, log, false);
      return alreadyAppliedResult(inPlace, bundleDeleted, `The bundle ${bundlePath} is the one an earlier --bootstrap ` +
        `applied: this core already holds it (core ${inPlace.coreId}, the same node certificate)`, log);
    }
  }
  if (bundle.node.id !== inPlace.coreId) {
    const was = inPlace.coreId;
    throw new Error(`consume: ${bundlePath} is a bundle for core ${bundle.node.id}, and this host already holds the ` +
      `bundle applied for core ${was} (${inPlace.configPath}): the issuing core accepted that ack, and this host's ` +
      `rqlite data directory may hold the Raft state of ${was}. Nothing done, the join token of ${bundle.node.id} is ` +
      `unused. To keep ${was}, start without --bootstrap. To make this host core ${bundle.node.id}, first check whether ` +
      `${was} joined (GET /system/admin/cores on a running core, and the leader's Raft node list, GET /nodes?nonvoters): ` +
      'if it is in the Raft node list, remove it from Raft (see SINGLE-TO-MULTIPLE.md); in either case run ' +
      `\`bin/bootstrap.js revoke-token ${was} --ip <its ip>\` on the issuing core; then move this host's ` +
      'bootstrap-config.yml, TLS files and rqlite data directory aside and run this command again.');
  }
  if (request) {
    // A version 8 bundle carries no certificate: not the recorded file, so another bundle (a re-issue).
    log(`The bundle ${bundlePath} is a version ${bundle.version} bundle for core ${inPlace.coreId}, not the bundle file ` +
      'the earlier --bootstrap applied (a re-issued bundle): it is applied as a new join, and replaces the files in place ' +
      'only once the CA holder answers its join request.');
    return null;
  }
  log(`The bundle ${bundlePath} carries another node certificate for core ${inPlace.coreId} than the one in place ` +
    '(a re-issued bundle): it is applied as a new join, and replaces the files in place only once the issuing core ' +
    'accepts its ack.');
  return null;
}

/** The answer of a start that finds the bundle already applied: nothing written, no ack. */
function alreadyAppliedResult (done: AppliedInPlace, bundleDeleted: boolean, what: string, log: (msg: string) => void): ConsumeResult {
  log(what + '; nothing is applied again (the join token was spent), the start goes on and joins the cluster if it ' +
    'has not yet.');
  return {
    coreId: done.coreId,
    ackResponse: null,
    configPath: done.configPath,
    previousGeneratedOverrideBackup: null,
    tlsPaths: done.tlsPaths,
    bundleDeleted,
    alreadyApplied: true
  };
}

/**
 * Delete a bundle whose token was spent; a failure is a warning (a bundle of
 * the earlier form holds secrets; a version 8 bundle, its token used, holds
 * nothing of value).
 */
function deleteSpentBundle (bundlePath: string, log: (msg: string) => void, requestBundle: boolean): boolean {
  try {
    fs.unlinkSync(bundlePath);
    log(`Deleted bundle file ${bundlePath} (token has been burned).`);
    return true;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    log(`Warning: could not delete bundle file ${bundlePath}: ${message}. ` + (requestBundle
      ? 'Its join token is used and it holds no secret: remove it from this host anyway (or from the mount it comes from).'
      : 'It holds the platform secrets and a node identity: remove it from this host (or from the mount it comes from).'));
    return false;
  }
}

/** The transport trust of the requests to the issuing core: the cluster CA pinned, or the system CA store (empty string). */
function transportCa ({ caCertPem, trustSystemCa, log }: { caCertPem: string; trustSystemCa: boolean; log: (msg: string) => void }): string {
  if (!trustSystemCa) return caCertPem;
  log('ack-trust-system-ca: verifying the issuing core against the system CA store ' +
    '(transport trust = DNS + public CA; join token remains the authenticator)');
  return '';
}

/**
 * The join of a version 8 bundle: the clock check, then the join request
 * (built once: the MAC of the join token over this core's certificate
 * request, an ephemeral X25519 key, the time and a nonce), sent to the
 * bundle's joinUrl and retried as is after a network error (`JOIN_RETRIES`
 * times), then the answer opened with the ephemeral key and the token.
 * Throws with what the operator does next; returns the opened grant.
 */
async function checkClockAndJoin ({ applied, trustSystemCa, clockSkewSeconds, clockProbe, httpClient, joinRetryDelayMs, log }: {
  applied: StagedRequest; trustSystemCa: boolean; clockSkewSeconds: number; clockProbe: ClockProbe; httpClient: HttpClient; joinRetryDelayMs: number; log: (msg: string) => void
}): Promise<Record<string, unknown>> {
  const ca = transportCa({ caCertPem: applied.bundle.cluster.ca.certPem, trustSystemCa, log });
  // Before the request: once answered, the token is used.
  await checkClockSkew({ origin: new URL(applied.joinUrl).origin, caCertPem: ca, clockSkewSeconds, clockProbe, log });

  const { request, ephPrivateKey, sealKey, requestHash } = JoinGrant.createJoinRequest({
    token: applied.joinToken, coreId: applied.coreId, csrPem: applied.csrPem
  });
  log(`Sending the join request to ${applied.joinUrl} ...`);
  let response: HttpResponse | null = null;
  let lastError: Error | null = null;
  for (let attempt = 0; attempt <= JOIN_RETRIES && response == null; attempt++) {
    if (attempt > 0) {
      log(`join request to ${applied.joinUrl} failed (${lastError?.message}): sending the same request again (retry ${attempt} of ${JOIN_RETRIES})`);
      if (joinRetryDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, joinRetryDelayMs));
    }
    try {
      const answer = await httpClient(applied.joinUrl, request as unknown as Record<string, unknown>, ca);
      // A gateway in front of the CA holder lost or timed out the answer: the request may have been served, send it again.
      if (answer.statusCode === 502 || answer.statusCode === 504) {
        lastError = new Error(`HTTP ${answer.statusCode} from a gateway in front of the CA holder`);
      } else {
        response = answer;
      }
    } catch (err) {
      lastError = err instanceof Error ? err : new Error(String(err));
    }
  }
  if (response == null) {
    throw new Error(`join request to ${applied.joinUrl} failed ${JOIN_RETRIES + 1} times: ${lastError?.message}. If the CA holder ` +
      'received one of them, the join token is used and running this command again is refused: then issue a new bundle ' +
      `(\`bin/bootstrap.js new-core --id ${applied.coreId} --ip <ip> --replace\` on the issuing core).`);
  }
  if (response.statusCode !== 200) {
    const what = response.statusCode === 503
      ? 'the CA holder cannot sign node certificates now (its log says why); the join token was not used: run this command again once it can'
      : response.statusCode === 404
        ? 'the issuing core does not serve the join route (it runs an earlier release: upgrade the CA holder first); the join token was not used'
        : response.statusCode === 500
          ? 'the CA holder failed while serving the join (its log says why, e.g. the signing); it gives the join token back, so ' +
            'run this command again (should that be refused as a used token, issue a new bundle)'
          : response.statusCode === 429
            ? 'the CA holder refused too many join requests from this address recently; the join token was not used: run this ' +
              'command again once the delay has passed'
            : 'the CA holder refused the join request (its log says why: a token unknown, expired, revoked or already used, or a ' +
              'request it could not verify)';
    throw new Error(`join refused: HTTP ${response.statusCode}: ${JSON.stringify(response.body)}: ${what}`);
  }
  try {
    return JoinGrant.openGrant(response.body, { ephPrivateKey, sealKey, requestHash });
  } catch (err) {
    throw new Error(`join grant refused: ${(err as Error).message}. ${usedTokenAdvice(applied.coreId)}`);
  }
}

/** What to do after an answer this core refused: the token is used on the CA holder. */
function usedTokenAdvice (coreId: string): string {
  return `The join token is used: issue a new bundle on the issuing core (\`bin/bootstrap.js new-core --id ${coreId} ` +
    '--ip <ip> --replace`), and find out why: its log names the certificate it issued.';
}

type StagedLike = { bundle: { cluster: { ca: { certPem: string } } }; ackUrl: string; coreId: string; joinToken: string; tlsFingerprint: string };

async function checkClockAndAck ({ applied, trustSystemCa, clockSkewSeconds, clockProbe, httpClient, log }: { applied: StagedLike; trustSystemCa: boolean; clockSkewSeconds: number; clockProbe: ClockProbe; httpClient: HttpClient; log: (msg: string) => void }): Promise<HttpResponse> {
  // By default we pin the cluster CA on the ack POST, refusing any TLS
  // endpoint not issued by the cluster CA. But the ack URL is the existing
  // core's normal API origin, which on any internet-facing deploy terminates
  // TLS with a PUBLIC CA (ACME) cert, so the pin would fail with
  // `unable to get local issuer certificate`. `trustSystemCa` relaxes only
  // TRANSPORT trust to "DNS + public CA" (still rejectUnauthorized); the
  // one-shot join token remains the real authenticator of the ack.
  const ackCa = trustSystemCa ? '' : applied.bundle.cluster.ca.certPem;
  if (trustSystemCa) {
    log('ack-trust-system-ca: verifying ack against the system CA store ' +
      '(transport trust = DNS + public CA; join token remains the authenticator)');
  }

  // Check this core's clock against the issuing core's BEFORE the ack: once
  // acked, the token is burned (the core is opened to new accounts by its own
  // start, once its rqlited joined the cluster).
  await checkClockSkew({
    origin: new URL(applied.ackUrl).origin, caCertPem: ackCa, clockSkewSeconds, clockProbe, log
  });

  log(`Acking to ${applied.ackUrl} ...`);
  const ackResponse = await httpClient(
    applied.ackUrl,
    {
      coreId: applied.coreId,
      token: applied.joinToken,
      tlsFingerprint: applied.tlsFingerprint
    },
    ackCa
  );
  if (ackResponse.statusCode !== 200) {
    throw new Error(
      `ack failed: HTTP ${ackResponse.statusCode}: ` +
      JSON.stringify(ackResponse.body)
    );
  }
  const ackBody = ackResponse.body as { cluster?: { cores?: unknown[] } } | null;
  log(`Ack accepted; cluster has ${ackBody?.cluster?.cores?.length ?? '?'} core(s)`);
  return ackResponse;
}

async function checkClockSkew ({ origin, caCertPem, clockSkewSeconds, clockProbe, log }: { origin: string; caCertPem: string; clockSkewSeconds: number; clockProbe: ClockProbe; log: (msg: string) => void }): Promise<void> {
  if (!(clockSkewSeconds > 0)) {
    log('clock-skew check skipped: disabled (--bootstrap-clock-skew-seconds 0)');
    return;
  }
  let probe: ClockProbeResult;
  try {
    probe = await clockProbe(origin + '/', caCertPem);
  } catch (err) {
    throw new Error(`clock probe GET ${origin}/ failed: ${(err as Error).message}`);
  }
  if (probe == null) {
    log(`clock-skew check skipped: no server time in the answer from ${origin}`);
    return;
  }
  const skewMs = probe.localMs - probe.serverTimeMs;
  const iso = (ms: number) => new Date(ms).toISOString();
  const skewText = (skewMs >= 0 ? '+' : '-') + (Math.abs(skewMs) / 1000).toFixed(1) + 's';
  const facts = `local=${iso(probe.localMs)} issuer=${iso(probe.serverTimeMs)} rtt=${probe.rttMs}ms`;
  if (Math.abs(skewMs) > clockSkewSeconds * 1000) {
    log(`clock skew of ${skewText} vs the issuing core ${origin} exceeds ${clockSkewSeconds}s (${facts}). ` +
      'Fix this host\'s clock (chronyd/ntpd) and re-run --bootstrap; raise ' +
      '--bootstrap-clock-skew-seconds or pass 0 to override.');
    throw new Error(`clock skew of ${skewText} vs the issuing core exceeds ${clockSkewSeconds}s; the join token was not used`);
  }
  log(`clock check vs ${origin}: skew=${skewText} ${facts} threshold=${clockSkewSeconds}s`);
}

/**
 * Default clockProbe: GET the issuing core's root with `Accept:
 * application/json` (same transport trust as the ack) and read
 * `meta.serverTime` (Unix seconds), falling back to the `Date` header.
 * The local time is the midpoint of the request. Resolves null when the
 * answer carries no server time; rejects on transport errors.
 */
function defaultClockProbe (originUrl: string, caCertPem: string): Promise<ClockProbeResult> {
  return new Promise((resolve, reject) => {
    const u = new URL(originUrl);
    const isHttps = u.protocol === 'https:';
    const lib = isHttps ? https : http;
    const options: Record<string, unknown> = {
      method: 'GET',
      hostname: u.hostname,
      port: u.port || (isHttps ? 443 : 80),
      path: u.pathname + u.search,
      headers: { accept: 'application/json' }
    };
    if (isHttps) {
      if (caCertPem) options.ca = caCertPem;
      options.rejectUnauthorized = true;
    }
    const t0 = Date.now();
    const req = lib.request(options, (res: IncomingMessage) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => {
        const t1 = Date.now();
        const timing = { rttMs: t1 - t0, localMs: Math.round((t0 + t1) / 2) };
        let serverTime: unknown = null;
        try { serverTime = JSON.parse(Buffer.concat(chunks).toString('utf8'))?.meta?.serverTime; } catch { /* not JSON */ }
        if (typeof serverTime === 'number' && Number.isFinite(serverTime)) {
          return resolve({ serverTimeMs: Math.round(serverTime * 1000), ...timing });
        }
        const dateMs = Date.parse(String(res.headers.date ?? ''));
        if (Number.isFinite(dateMs)) return resolve({ serverTimeMs: dateMs, ...timing });
        resolve(null);
      });
    });
    req.on('error', reject);
    req.end();
  });
}

function resolvePassphrase ({ passphrase, passphraseFile }: { passphrase?: string; passphraseFile?: string }): string {
  if (typeof passphrase === 'string' && passphrase.length > 0) return passphrase;
  if (passphraseFile) {
    if (!fs.existsSync(passphraseFile)) {
      throw new Error(`consume: passphrase file not found at ${passphraseFile}`);
    }
    const raw = fs.readFileSync(passphraseFile, 'utf8');
    const cleaned = raw.replace(/\r?\n$/, '');
    if (cleaned.length === 0) {
      throw new Error('consume: passphrase file is empty');
    }
    return cleaned;
  }
  throw new Error('consume: pass --bootstrap-passphrase-file <path> or set passphrase');
}

/**
 * Default httpClient: POSTs JSON over HTTPS (or HTTP for dev) with the
 * bundled CA cert pinned, or against the system CA store when `caCertPem`
 * is empty. Resolves with `{ statusCode, body }` (body parsed as JSON,
 * `{ raw }` when not JSON, null when empty).
 */
function defaultHttpClient (url: string, payload: Record<string, unknown>, caCertPem: string): Promise<HttpResponse> {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const isHttps = u.protocol === 'https:';
    const lib = isHttps ? https : http;
    const body = Buffer.from(JSON.stringify(payload), 'utf8');
    const options: Record<string, unknown> = {
      method: 'POST',
      hostname: u.hostname,
      port: u.port || (isHttps ? 443 : 80),
      path: u.pathname + u.search,
      headers: {
        'content-type': 'application/json',
        'content-length': body.length
      }
    };
    if (isHttps) {
      // Always verify the server cert. When a cluster CA is supplied we pin
      // it; otherwise (ack-trust-system-ca) we fall back to the system CA
      // store. rejectUnauthorized stays true in both cases.
      if (caCertPem) options.ca = caCertPem;
      options.rejectUnauthorized = true;
    }
    const req = lib.request(options, (res: IncomingMessage) => {
      const chunks: Buffer[] = [];
      let size = 0;
      res.on('data', (c: Buffer) => {
        size += c.length;
        if (size > MAX_ANSWER_BYTES) {
          req.destroy(new Error(`the answer from ${u.origin} exceeds ${MAX_ANSWER_BYTES} bytes`));
          return;
        }
        chunks.push(c);
      });
      res.on('error', reject);
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let parsed: unknown = null;
        if (raw.length > 0) {
          try { parsed = JSON.parse(raw); } catch { parsed = { raw }; }
        }
        resolve({ statusCode: res.statusCode, body: parsed });
      });
    });
    // A server that accepts the connection and never answers must not hold the start for ever.
    req.setTimeout(HTTP_TIMEOUT_MS, () => req.destroy(new Error(`no answer from ${u.origin} within ${HTTP_TIMEOUT_MS / 1000} s`)));
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

// The defaults are exported for the tests.
export { consume, defaultHttpClient, defaultClockProbe };
