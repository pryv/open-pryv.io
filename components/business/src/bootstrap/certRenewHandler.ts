/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import crypto from 'node:crypto';
import type { X509Certificate } from 'node:crypto';
import { checkRequest } from './NodeKey.ts';
import { isFresh } from './JoinGrant.ts';
import { renewalShapeProblem, signedForHost, namesOf, caCertsOf, issuerAmong, NOT_BEFORE_SKEW_MS } from './CertRenewal.ts';
import type { RenewalRequest } from './CertRenewal.ts';
import type { IssuedNodeCert } from './ClusterCA.ts';
import type { IssueKind, IssueResult } from './NodeCertLedger.ts';
/**
 * POST /system/admin/cores/cert handler, on the CA holder: the renewal of a
 * core's node certificate.
 *
 * The core sends a certificate request for a new key with its current
 * certificate, signed by its current node key (CertRenewal.ts): the proof
 * that the sender holds the identity it renews. No admin key, no token.
 *
 * Order (nothing is signed before every check passed):
 * 1. Body shape: 400 `invalid-body` otherwise. Every refusal after this is
 *    one uniform 401 `renewal-refused`, its reason logged only.
 * 2. The current certificate is readable and issued by a cluster CA this
 *    core's rqlited trusts (`trustedCa`; none on a core without Raft TLS):
 *    else refused and logged at debug level only (anyone can send it). So
 *    only a certificate of this cluster ever reaches the 503 below.
 * 3. The current certificate: `CN=<coreId>`, inside its validity (no grace
 *    for an expired one: `bin/bootstrap.js reissue-cert` is the way back);
 *    the signature verifies with its key for one of this core's names
 *    (`caHosts`); the time within 5 minutes.
 * 4. This core can sign now (`caProblem`) and reads its settings
 *    (`renewContext`): else 503 `ca-unavailable`.
 * 5. The current certificate is issued by the CA this core signs with; the
 *    core is registered (`core-info` row); the certificate request passes
 *    `NodeKey.checkRequest` (self-signature, `CN=<coreId>`, EC P-256).
 * 6. Signed through the node certificate ledger (`issueRenewal`): a denied
 *    core is refused; so is a second child key for one parent certificate
 *    (`node-cert-fork`) and a certificate that is not of the core's live
 *    line (`node-cert-superseded`: issued before its last join or reissue,
 *    or a second certificate the ledger never issued), both logged as an
 *    error: two identities for one core. The same key asking again gets the
 *    certificate already issued; a certificate the ledger does not know
 *    (issued before it) is accepted on its chain, name and row, and becomes
 *    the root, once per core id. Names copied from the current certificate,
 *    lifetime from `cluster.ca.nodeCertDays`.
 * Answer: `{ certPem, caCertPem }` (public material: the core checks it
 * against the CA it already trusts); `issued.repeated` when it is the
 * certificate already issued for that key (nothing signed).
 *
 * Decoupled from Express (like joinHandler.ts). A failure of the ledger, the
 * signing or `platformDB` is thrown: the route passes it on as an internal
 * error.
 */

type CoreInfo = { id: string };

export type RenewPlatformDBLike = { getCoreInfo: (coreId: string) => Promise<CoreInfo | null> };
export type RenewCaLike = {
  signCsr: (opts: { csrPem: string; coreId: string; ip?: string | null; hostname?: string | null; days?: number }) => IssuedNodeCert;
  getCACertPem: () => string;
};
export type RenewLedgerLike = {
  issue: (opts: { coreId: string; kind: IssueKind; parent: string | null; parentNotAfter?: number | null; keyHash: string; now?: number }, sign: () => IssuedNodeCert) => IssueResult;
};
/** What a renewal needs from this core's configuration, read at each request. */
export type RenewContext = {
  /** `cluster.ca.nodeCertDays`. */
  nodeCertDays: number;
  /** The hosts this core is reached at (lowercased, as `CertRenewal.caHostOf`): a request is signed for one of them. */
  caHosts: string[];
};

type RenewHttpRequest = { body?: unknown; ip?: string | null };
type RenewResponse = { statusCode: number; body: Record<string, unknown>; issued?: { fingerprint: string; serial: string; parent: string; repeated?: boolean } };

/** The log line of a refusal meaning two identities for one core (`node-cert-fork`, `node-cert-superseded`), or null. */
export function identityRefusalLine (reason: string, coreId: string, from: string, fingerprint: string): string | null {
  const remedy = 'Check the core, then remove it from the cluster or issue it a new certificate (bin/bootstrap.js reissue-cert).';
  if (reason === 'node-cert-fork') {
    return `node-cert-fork: cores/cert refused for coreId ${JSON.stringify(coreId)} from ${from}: the certificate ${fingerprint} ` +
      `was already renewed for another key. Two holders of one node key: one of them is not the core. ${remedy}`;
  }
  if (reason === 'node-cert-superseded') {
    return `node-cert-superseded: cores/cert refused for coreId ${JSON.stringify(coreId)} from ${from}: the certificate ${fingerprint} ` +
      'is not of this core\'s live line of certificates (issued before its last join or reissue, or a second certificate ' +
      `issued outside the node certificate ledger). Another holder of this core's identity, or a core removed. ${remedy}`;
  }
  return null;
}

/**
 * Sign a renewal of `current` (the certificate presented, already checked)
 * for the key of `csrPem` through the ledger: names copied from `current`,
 * parent its fingerprint. Used by the route and by the CA holder renewing its
 * own certificate. Returns the ledger's result, or `{ ok: false, reason:
 * 'names' }` when `current` carries names this CA does not issue.
 */
export function issueRenewal ({ ca, ledger, coreId, current, csrPem, keyHash, nodeCertDays, now }: {
  ca: RenewCaLike; ledger: RenewLedgerLike; coreId: string; current: X509Certificate; csrPem: string; keyHash: string; nodeCertDays: number; now: number
}): IssueResult | { ok: false; reason: 'names'; message: string } {
  const names = namesOf(current, coreId);
  if ('problem' in names) return { ok: false, reason: 'names', message: names.problem };
  return ledger.issue({ coreId, kind: 'renewal', parent: current.fingerprint256, parentNotAfter: Date.parse(current.validTo), keyHash, now },
    () => ca.signCsr({ csrPem, coreId, ip: names.ip, hostname: names.hostname, days: nodeCertDays }));
}

/**
 * @param deps.platformDB - getCoreInfo (it never writes)
 * @param deps.ca - the cluster CA (ClusterCA)
 * @param deps.ledger - NodeCertLedger
 * @param deps.caProblem - why this core cannot sign now, or null (`cliOps.issuingCaProblem`)
 * @param deps.trustedCa - the PEM text of the CA file this core's rqlited trusts (`storages.engines.rqlite.tls.caFile`), null when it has none; throws when unreadable
 * @param deps.renewContext - this core's settings for a renewal; throws when unusable
 * @param [deps.log] - receives the reason of each refusal by a certificate of this cluster
 * @param [deps.logDebug] - receives the refusals anyone can cause (a certificate of no CA this core trusts)
 * @param [deps.logFork=deps.log] - receives the `node-cert-fork` and `node-cert-superseded` refusals (an error: two identities for one core)
 * @param [deps.logIssued=deps.log] - receives a line per certificate issued
 * @param [deps.now] - clock, injectable for tests
 */
export function makeHandler ({ platformDB, ca, ledger, caProblem, trustedCa, renewContext, log = () => {}, logDebug = () => {}, logFork = log, logIssued = log, now = Date.now }: {
  platformDB: RenewPlatformDBLike;
  ca: RenewCaLike;
  ledger: RenewLedgerLike;
  caProblem: () => string | null;
  trustedCa: () => string | null;
  renewContext: () => RenewContext;
  log?: (msg: string) => void;
  logDebug?: (msg: string) => void;
  logFork?: (msg: string) => void;
  logIssued?: (msg: string) => void;
  now?: () => number;
}) {
  for (const [name, dep] of Object.entries({ platformDB, ca, ledger, caProblem, trustedCa, renewContext })) {
    if (dep == null) throw new Error(`certRenewHandler: ${name} is required`);
  }

  return async function handle (req: RenewHttpRequest): Promise<RenewResponse> {
    const body = req?.body;
    const from = req?.ip ?? 'unknown ip';
    const shapeProblem = renewalShapeProblem(body);
    if (shapeProblem != null) return errResponse(400, 'invalid-body', shapeProblem);
    const r = body as RenewalRequest;
    const refuseWith = (logLine: (msg: string) => void, reason: string): RenewResponse => {
      logLine(`cores/cert refused for coreId ${JSON.stringify(r.coreId)} from ${from}: ${reason}`);
      return errResponse(401, 'renewal-refused', 'renewal request refused');
    };
    const refuse = (reason: string): RenewResponse => refuseWith(log, reason);
    const at = now();

    // 2. A certificate of this cluster: before anything else, so that no other caller reaches a 503 or a warning.
    let current: X509Certificate;
    try {
      current = new crypto.X509Certificate(r.certPem);
    } catch {
      return refuseWith(logDebug, 'the current certificate cannot be read');
    }
    let trustedPem: string | null;
    try {
      trustedPem = trustedCa();
    } catch (err) {
      return refuse('cannot read the CA certificate this core\'s rqlited trusts: ' + (err instanceof Error ? err.message : String(err)));
    }
    if (trustedPem == null) return refuseWith(logDebug, 'this core has no cluster CA (storages.engines.rqlite.tls is not set)');
    if (issuerAmong(current, caCertsOf(trustedPem)) == null) return refuseWith(logDebug, 'the current certificate is not issued by a cluster CA this core trusts');

    // 3. The current certificate and the proof of possession of its key.
    if (current.subject !== `CN=${r.coreId}`) return refuse('the current certificate is not for that core id');
    const notBefore = Date.parse(current.validFrom);
    const notAfter = Date.parse(current.validTo);
    // Its start may be a little ahead (openssl stamps it at signing time, in whole seconds).
    if (!(notBefore - NOT_BEFORE_SKEW_MS <= at && at < notAfter)) {
      return refuse(`the current certificate is not valid now (${current.validFrom} to ${current.validTo}); an expired one is renewed with reissue-cert`);
    }
    let context: RenewContext;
    try {
      context = renewContext();
    } catch (err) {
      return unavailable(r.coreId, 'cannot read the renewal settings: ' + (err instanceof Error ? err.message : String(err)));
    }
    if (signedForHost(r, current, context.caHosts) == null) return refuse('the signature does not verify with the current certificate\'s key for this core\'s names');
    if (!isFresh(r.ts, at)) return refuse(`request time ${new Date(r.ts).toISOString()} is more than 5 minutes from this core's clock`);

    // 4. This core can sign now.
    const problem = caProblem();
    if (problem != null) return unavailable(r.coreId, 'cannot sign: ' + problem);

    // 5. The chain to the CA this core signs with, the row, the request.
    let caCert: X509Certificate;
    try {
      caCert = new crypto.X509Certificate(ca.getCACertPem());
    } catch (err) {
      return unavailable(r.coreId, 'cannot read the cluster CA certificate: ' + (err instanceof Error ? err.message : String(err)));
    }
    if (!current.checkIssued(caCert) || !current.verify(caCert.publicKey)) return refuse('the current certificate is not issued by this cluster CA');
    if (await platformDB.getCoreInfo(r.coreId) == null) return refuse('no core-info row for that core id');
    const check = checkRequest(r.csrPem, { coreId: r.coreId });
    if (!check.ok) return refuse(`certificate request refused (${check.reason}): ${check.message}`);

    // 6. Sign through the ledger.
    const issued = issueRenewal({ ca, ledger, coreId: r.coreId, current, csrPem: r.csrPem, keyHash: check.keyHash, nodeCertDays: context.nodeCertDays, now: at });
    if (!issued.ok) {
      const identityLine = identityRefusalLine(issued.reason, r.coreId, from, current.fingerprint256);
      if (identityLine != null) {
        logFork(identityLine);
        return errResponse(401, 'renewal-refused', 'renewal request refused');
      }
      return refuse(issued.reason === 'names' ? `the current certificate: ${'message' in issued ? issued.message : ''}` : 'node certificate ledger: ' + issued.reason);
    }
    const repeated = 'repeated' in issued && issued.repeated === true;
    logIssued(`cores/cert: node certificate ${issued.cert.fingerprint} (serial ${issued.cert.serial}) ${repeated ? 'answered again' : 'issued'} to coreId ` +
      `${JSON.stringify(r.coreId)} from ${from}, renewing ${current.fingerprint256}`);
    return {
      statusCode: 200,
      body: { certPem: issued.cert.certPem, caCertPem: ca.getCACertPem() },
      issued: { fingerprint: issued.cert.fingerprint, serial: issued.cert.serial, parent: current.fingerprint256, ...(repeated ? { repeated: true } : {}) }
    };
  };

  function unavailable (coreId: string, reason: string): RenewResponse {
    log(`cores/cert not served for coreId ${JSON.stringify(coreId)}: ${reason}`);
    return errResponse(503, 'ca-unavailable', 'this core cannot sign node certificates now');
  }
}

function errResponse (statusCode: number, id: string, message: string): RenewResponse {
  return { statusCode, body: { error: { id, message } } };
}
