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
import { renewalShapeProblem, signedForHost, namesOf, NOT_BEFORE_SKEW_MS } from './CertRenewal.ts';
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
 * 2. The current certificate: readable, `CN=<coreId>`, inside its validity
 *    (no grace for an expired one: `bin/bootstrap.js reissue-cert` is the way
 *    back); the signature verifies with its key for one of this core's
 *    names (`caHosts`); the time within 5 minutes.
 * 3. This core can sign now (`caProblem`) and reads its settings
 *    (`renewContext`): else 503 `ca-unavailable`.
 * 4. The current certificate is issued by this core's cluster CA; the core
 *    is registered (`core-info` row); the certificate request passes
 *    `NodeKey.checkRequest` (self-signature, `CN=<coreId>`, EC P-256).
 * 5. Signed through the node certificate ledger (`issueRenewal`): a denied
 *    core is refused; so is a second child key for one parent certificate
 *    (`node-cert-fork`, logged as an error: two holders of one key). The same
 *    key asking again is answered again; a certificate the ledger does not
 *    know (issued before it) is accepted on its chain, name and row, and
 *    becomes a root. Names copied from the current certificate, lifetime
 *    from `cluster.ca.nodeCertDays`.
 * Answer: `{ certPem, caCertPem }` (public material: the core checks it
 * against the CA it already trusts).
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
type RenewResponse = { statusCode: number; body: Record<string, unknown>; issued?: { fingerprint: string; serial: string; parent: string } };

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
 * @param deps.renewContext - this core's settings for a renewal; throws when unusable
 * @param [deps.log] - receives the reason of each refusal
 * @param [deps.logFork=deps.log] - receives the `node-cert-fork` refusals (an error: one key, two holders)
 * @param [deps.logIssued=deps.log] - receives a line per certificate issued
 * @param [deps.now] - clock, injectable for tests
 */
export function makeHandler ({ platformDB, ca, ledger, caProblem, renewContext, log = () => {}, logFork = log, logIssued = log, now = Date.now }: {
  platformDB: RenewPlatformDBLike;
  ca: RenewCaLike;
  ledger: RenewLedgerLike;
  caProblem: () => string | null;
  renewContext: () => RenewContext;
  log?: (msg: string) => void;
  logFork?: (msg: string) => void;
  logIssued?: (msg: string) => void;
  now?: () => number;
}) {
  for (const [name, dep] of Object.entries({ platformDB, ca, ledger, caProblem, renewContext })) {
    if (dep == null) throw new Error(`certRenewHandler: ${name} is required`);
  }

  return async function handle (req: RenewHttpRequest): Promise<RenewResponse> {
    const body = req?.body;
    const from = req?.ip ?? 'unknown ip';
    const shapeProblem = renewalShapeProblem(body);
    if (shapeProblem != null) return errResponse(400, 'invalid-body', shapeProblem);
    const r = body as RenewalRequest;
    const refuse = (reason: string): RenewResponse => {
      log(`cores/cert refused for coreId ${JSON.stringify(r.coreId)} from ${from}: ${reason}`);
      return errResponse(401, 'renewal-refused', 'renewal request refused');
    };
    const at = now();

    // 2. The current certificate and the proof of possession of its key.
    let current: X509Certificate;
    try {
      current = new crypto.X509Certificate(r.certPem);
    } catch {
      return refuse('the current certificate cannot be read');
    }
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

    // 3. This core can sign now.
    const problem = caProblem();
    if (problem != null) return unavailable(r.coreId, 'cannot sign: ' + problem);

    // 4. The chain, the row, the request.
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

    // 5. Sign through the ledger.
    const issued = issueRenewal({ ca, ledger, coreId: r.coreId, current, csrPem: r.csrPem, keyHash: check.keyHash, nodeCertDays: context.nodeCertDays, now: at });
    if (!issued.ok) {
      if (issued.reason === 'node-cert-fork') {
        logFork(`node-cert-fork: cores/cert refused for coreId ${JSON.stringify(r.coreId)} from ${from}: the certificate ${current.fingerprint256} ` +
          'was already renewed for another key. Two holders of one node key: one of them is not the core. Check the core, then remove it ' +
          'from the cluster or issue it a new certificate (bin/bootstrap.js reissue-cert).');
        return errResponse(401, 'renewal-refused', 'renewal request refused');
      }
      return refuse(issued.reason === 'names' ? `the current certificate: ${issued.message}` : 'node certificate ledger: ' + issued.reason);
    }
    logIssued(`cores/cert: node certificate ${issued.cert.fingerprint} (serial ${issued.cert.serial}) issued to coreId ${JSON.stringify(r.coreId)} ` +
      `from ${from}, renewing ${current.fingerprint256}`);
    return {
      statusCode: 200,
      body: { certPem: issued.cert.certPem, caCertPem: ca.getCACertPem() },
      issued: { fingerprint: issued.cert.fingerprint, serial: issued.cert.serial, parent: current.fingerprint256 }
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
