/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { checkRequest } from './NodeKey.ts';
import { validatePlatformSecrets } from './Bundle.ts';
import type { PlatformSecretsAssembled } from './Bundle.ts';
import type { IssuedNodeCert } from './ClusterCA.ts';
import type { IssueKind, IssueResult } from './NodeCertLedger.ts';
import type { JoinTokenEntry, JoinConsumeResult } from './TokenStore.ts';
import { isClosedJoin } from './TokenStore.ts';
import { requestShapeProblem, requestDer, macInput, macMatches, requestHash, isFresh, grantSealer } from './JoinGrant.ts';
import type { SealedGrant } from './JoinGrant.ts';
/**
 * POST /system/admin/cores/join handler, on the CA holder.
 *
 * A joining core sends a certificate request for the key it generated,
 * authenticated by the MAC of its join token (see JoinGrant.ts); it gets
 * back its node certificate and the platform secrets, sealed to its
 * ephemeral key and the token. The token is the only credential: no admin
 * key, no session.
 *
 * Order (nothing is spent before every check passed):
 * 1. Body shape: 400 `invalid-body` otherwise. Every refusal after this is
 *    one uniform 401 `join-refused`, its reason logged only.
 * 2. Join entry of `tokenId` exists, not closed (`remove-core` closes the
 *    used entries of the core it removes), not expired (kind `join`, or `reissue`:
 *    a token of `bin/bootstrap.js reissue-cert`, answered with a certificate
 *    only, no secret, and refused for a denied core); MAC verified
 *    (constant time); `coreId` the token's; time within 5 minutes.
 * 3. A used token: only the same request again, within 10 minutes of its
 *    use, four answers at most (the joining core retrying a lost answer; the
 *    answer is sealed to that core's keys, useless to anyone else).
 * 4. The core is pre-registered (`core-info` row).
 * 5. This core can sign now (`caProblem`) and holds usable platform secrets
 *    (`grantContext`): else 503 `ca-unavailable`, the reason logged, the
 *    token unused. Only a holder of a valid MAC gets here: no oracle.
 * 6. The certificate request: self-signature, subject exactly `CN=<coreId>`,
 *    key EC P-256 (`NodeKey.checkRequest`); the key agreement of the answer
 *    (`JoinGrant.grantSealer`: an unusable ephemeral key is refused here).
 * 7. The token is used for this request (`TokenStore.consumeJoin`).
 * 8. Signed through the node certificate ledger (`kind: 'join'` with the
 *    token's mint time: a denied core is added again only by a token minted
 *    after its removal; `'reissue'`; `'join-replay'` / `'reissue-replay'`
 *    for the same request again: refused for a core denied since, never
 *    lifting a deny, never moving its live root), names from the token entry and
 *    lifetime from `cluster.ca.nodeCertDays`, never from the request. A
 *    signing failure gives the use back and is thrown.
 * 9. The grant (certificate, CA certificate, platform secrets read now, the
 *    platform's cores, this core's URL), sealed (a failure gives the use back).
 *
 * Decoupled from Express (like ackHandler.ts): the route in
 * `api-server/src/routes/system.ts` is a thin adapter.
 *
 * Possible return.statusCode values: 200 (sealed grant), 400, 401, 503.
 * A failure of the token store, the ledger, the signing or `platformDB` is
 * thrown: the route passes it on as an internal error. Thrown after the MAC
 * verified, it carries the token's core id (`JoinHandlerError.joinCoreId`).
 */

/** Version of the secrets a grant carries (the fields of a version 7 bundle plus `letsEncrypt.atRestKeyPrevious`). */
export const GRANT_SECRETS_VERSION = 8;

type CoreInfo = { id: string; url?: string | null; hosting?: string | null; available?: boolean };
type DnsRecord = { a?: string[] };

export type JoinTokenStoreLike = {
  getJoin: (tokenId: string) => JoinTokenEntry | null;
  consumeJoin: (tokenId: string, opts: { requestHash: string; consumerIp?: string | null; now?: number }) => JoinConsumeResult;
  releaseJoin: (tokenId: string, opts: { requestHash: string; replay: boolean }) => boolean;
};
export type JoinPlatformDBLike = {
  getCoreInfo: (coreId: string) => Promise<CoreInfo | null>;
  getAllCoreInfos?: () => Promise<CoreInfo[]>;
  getDnsRecord?: (subdomain: string) => Promise<DnsRecord | null>;
};
export type JoinCaLike = {
  signCsr: (opts: { csrPem: string; coreId: string; ip?: string | null; hostname?: string | null; days?: number }) => IssuedNodeCert;
  getCACertPem: () => string;
};
export type JoinLedgerLike = {
  issue: (opts: { coreId: string; kind: IssueKind; parent: string | null; keyHash: string; tokenIssuedAt?: number | null; now?: number }, sign: () => IssuedNodeCert) => IssueResult;
};
/** What the grant needs from this core's configuration, read at each join. */
export type JoinGrantContext = {
  platformSecrets: PlatformSecretsAssembled;
  /** `cluster.ca.nodeCertDays`. */
  nodeCertDays: number;
  /** This core's URL: where the joined core asks for its renewals. */
  caUrl: string;
  rqlite: { raftPort: number; httpPort: number; joinAddresses: string[] | null };
};

type JoinHttpRequest = { body?: unknown; ip?: string | null };
/**
 * An error thrown by the handler once the request's MAC verified carries the
 * core id of the token (`joinCoreId`), for the caller's log line: never the
 * unverified value of the body.
 */
export type JoinHandlerError = Error & { joinCoreId?: string };
/** `issued` (an accepted join only): public values of the certificate, for the record of the act. */
/** `issued.removedAt`: the join lifted the removal of that core (`remove-core`) done at that time. */
type JoinResponse = { statusCode: number; body: Record<string, unknown>; issued?: { fingerprint: string; serial: string; replay: boolean; reissue: boolean; removedAt?: number } };

/**
 * @param deps.tokenStore - TokenStore (join entries)
 * @param deps.platformDB - getCoreInfo / getAllCoreInfos / getDnsRecord (it never writes)
 * @param deps.ca - the cluster CA (ClusterCA)
 * @param deps.ledger - NodeCertLedger
 * @param deps.caProblem - why this core cannot sign now, or null (`cliOps.issuingCaProblem`)
 * @param deps.grantContext - reads the grant's context from this core's configuration; throws when unusable
 * @param [deps.log] - receives the reason of each refusal (an unknown token id excepted)
 * @param [deps.logDebug] - receives the refusals of an unknown token id (anyone can cause them)
 * @param [deps.logIssued=deps.log] - receives a line per certificate issued (fingerprint, serial, core id, address)
 * @param [deps.now] - clock, injectable for tests
 */
export function makeHandler ({ tokenStore, platformDB, ca, ledger, caProblem, grantContext, log = () => {}, logDebug = () => {}, logIssued = log, now = Date.now }: {
  tokenStore: JoinTokenStoreLike;
  platformDB: JoinPlatformDBLike;
  ca: JoinCaLike;
  ledger: JoinLedgerLike;
  caProblem: () => string | null;
  grantContext: () => JoinGrantContext;
  log?: (msg: string) => void;
  logDebug?: (msg: string) => void;
  logIssued?: (msg: string) => void;
  now?: () => number;
}) {
  for (const [name, dep] of Object.entries({ tokenStore, platformDB, ca, ledger, caProblem, grantContext })) {
    if (dep == null) throw new Error(`joinHandler: ${name} is required`);
  }

  return async function handle (req: JoinHttpRequest): Promise<JoinResponse> {
    // Set once the MAC verified: the core id an error thrown afterwards is tied to.
    const verified: { coreId: string | null } = { coreId: null };
    try {
      return await handleRequest(req, verified);
    } catch (err) {
      if (verified.coreId != null && err != null && typeof err === 'object') (err as JoinHandlerError).joinCoreId = verified.coreId;
      throw err;
    }
  };

  async function handleRequest (req: JoinHttpRequest, verified: { coreId: string | null }): Promise<JoinResponse> {
    const body = req?.body;
    const consumerIp = req?.ip ?? null;
    const shapeProblem = requestShapeProblem(body);
    if (shapeProblem != null) return errResponse(400, 'invalid-body', shapeProblem);
    const r = body as { tokenId: string; coreId: string; csrPem: string; ephPub: string; ts: number; nonce: string; mac: string };
    const refuse = (reason: string): JoinResponse => {
      log(`cores/join refused for coreId ${JSON.stringify(r.coreId)} from ${consumerIp ?? 'unknown ip'}: ${reason}`);
      return errResponse(401, 'join-refused', 'join request refused');
    };
    const at = now();

    // 2. The token entry, the MAC, the core id, the time.
    const entry = tokenStore.getJoin(r.tokenId);
    if (entry == null) {
      // Anyone can send this one: at debug only (the route logs one line per refusal).
      logDebug(`cores/join refused for coreId ${JSON.stringify(r.coreId)} from ${consumerIp ?? 'unknown ip'}: token unknown`);
      return errResponse(401, 'join-refused', 'join request refused');
    }
    // Closed by `remove-core`: its keys are blanked, so never let the MAC check
    // run on them. Anyone who knows the token id can cause this one: at debug.
    if (isClosedJoin(entry)) {
      logDebug(`cores/join refused for coreId ${JSON.stringify(r.coreId)} from ${consumerIp ?? 'unknown ip'}: token closed (the core was removed from the cluster)`);
      return errResponse(401, 'join-refused', 'join request refused');
    }
    // Before the MAC, so a retry of a used token is refused once the token's
    // own lifetime ended, even inside its 10 minutes of retries.
    if (entry.expiresAt <= at) return refuse('token expired');
    const csrDer = requestDer(r.csrPem) as Buffer; // shape checked
    const input = macInput({ tokenId: r.tokenId, coreId: r.coreId, csrDer, ephPub: r.ephPub, ts: r.ts, nonce: r.nonce });
    if (!macMatches(Buffer.from(entry.macKey, 'base64'), input, r.mac)) return refuse('MAC does not verify');
    if (r.coreId !== entry.coreId) return refuse(`token was issued for coreId ${JSON.stringify(entry.coreId)}`);
    verified.coreId = entry.coreId;
    if (!isFresh(r.ts, at)) return refuse(`request time ${new Date(r.ts).toISOString()} is more than 5 minutes from this core's clock`);
    const reqHash = requestHash(input);

    // 3. A used token answers only the same request again (checked again under the lock at 7).
    if (entry.consumedAt != null && entry.requestHash !== reqHash) return refuse('token already used by another request');

    // 4. Pre-registered.
    const existing = await platformDB.getCoreInfo(r.coreId);
    if (existing == null) return refuse('no pre-registered core-info row (run new-core on the issuing core)');

    // 5. This core can sign and grant now.
    const problem = caProblem();
    if (problem != null) return unavailable(r.coreId, 'cannot sign: ' + problem);
    // A reissue token (bin/bootstrap.js reissue-cert) gets a certificate only: no secret is read for it.
    const reissue = entry.kind === 'reissue';
    let context: JoinGrantContext;
    try {
      context = grantContext();
      if (!reissue) validatePlatformSecrets(context.platformSecrets, { version: GRANT_SECRETS_VERSION, context: 'join grant', where: 'platformSecrets' });
    } catch (err) {
      return unavailable(r.coreId, 'cannot read the platform secrets to grant: ' + (err instanceof Error ? err.message : String(err)));
    }

    // 6. The certificate request.
    const check = checkRequest(r.csrPem, { coreId: r.coreId });
    if (!check.ok) return refuse(`certificate request refused (${check.reason}): ${check.message}`);

    // The key agreement of the answer: an unusable ephemeral key (a low-order point) is refused now.
    let seal: (grant: Record<string, unknown>) => SealedGrant;
    try {
      seal = grantSealer({ joinerEphPub: r.ephPub, sealKey: Buffer.from(entry.sealKey, 'base64'), requestHash: reqHash });
    } catch (err) {
      return refuse('unusable ephemeral key: ' + (err instanceof Error ? err.message : String(err)));
    }

    // Reads the grant needs, before the token is used.
    const allCores = typeof platformDB.getAllCoreInfos === 'function' ? await platformDB.getAllCoreInfos() : [existing];
    const lscDns = typeof platformDB.getDnsRecord === 'function' ? await platformDB.getDnsRecord('lsc') : null;
    const caCertPem = ca.getCACertPem();

    // 7. Use the token for this request.
    const used = tokenStore.consumeJoin(r.tokenId, { requestHash: reqHash, consumerIp, now: at });
    if (!used.ok) return refuse('token ' + used.reason);
    const giveBack = () => tokenStore.releaseJoin(r.tokenId, { requestHash: reqHash, replay: used.replay });

    // 8. Sign (names and lifetime from the token entry and this core's
    //    configuration). A replay is refused for a core denied since its
    //    join, never lifts a deny and never moves the core's live root (a
    //    reissue answered twice included). A first join lifts a deny only
    //    with a token minted after it (the token's `issuedAt`).
    // A reissue is refused for a denied core, first use or not.
    const kind: IssueKind = reissue ? (used.replay ? 'reissue-replay' : 'reissue') : used.replay ? 'join-replay' : 'join';
    let issued: IssueResult;
    try {
      issued = ledger.issue({ coreId: r.coreId, kind, parent: null, keyHash: check.keyHash, tokenIssuedAt: entry.issuedAt, now: at },
        () => ca.signCsr({ csrPem: r.csrPem, coreId: r.coreId, ip: entry.san.ip, hostname: entry.san.hostname, days: context.nodeCertDays }));
    } catch (err) {
      giveBack();
      throw err;
    }
    if (!issued.ok) {
      giveBack();
      return refuse('node certificate ledger: ' + issued.reason + (issued.reason === 'denied' && kind === 'join'
        ? ' (the core was removed with remove-core after this token was minted: only a bundle of a later new-core adds it again)'
        : ''));
    }

    // 9. The grant, sealed to the request.
    const grant: Record<string, unknown> = reissue
      ? { kind: 'reissue', certPem: issued.cert.certPem, caCertPem }
      : {
          certPem: issued.cert.certPem,
          caCertPem,
          secretsVersion: GRANT_SECRETS_VERSION,
          platformSecrets: context.platformSecrets,
          rqlite: context.rqlite,
          cluster: {
            cores: allCores.map((c: CoreInfo) => ({ id: c.id, url: c.url ?? null, hosting: c.hosting ?? null, available: c.available !== false })),
            lscIps: (lscDns && Array.isArray(lscDns.a)) ? lscDns.a : []
          },
          caUrl: context.caUrl
        };
    let sealed: SealedGrant;
    try {
      sealed = seal(grant);
    } catch (err) {
      giveBack();
      throw err;
    }
    const liftedDeny = issued.liftedDeny ?? null;
    logIssued(`cores/join: node certificate ${issued.cert.fingerprint} (serial ${issued.cert.serial}) issued to coreId ${JSON.stringify(r.coreId)} ` +
      `from ${consumerIp ?? 'unknown ip'}${reissue ? ' (reissue: certificate only)' : ''}${used.replay ? ' (same request answered again)' : ''}` +
      (liftedDeny != null ? ` (a new join of a core removed on ${new Date(liftedDeny.at).toISOString()}: its renewals are allowed again)` : ''));
    return {
      statusCode: 200,
      body: sealed as unknown as Record<string, unknown>,
      issued: { fingerprint: issued.cert.fingerprint, serial: issued.cert.serial, replay: used.replay, reissue, ...(liftedDeny != null ? { removedAt: liftedDeny.at } : {}) }
    };
  }

  function unavailable (coreId: string, reason: string): JoinResponse {
    log(`cores/join not served for coreId ${JSON.stringify(coreId)}: ${reason}`);
    return errResponse(503, 'ca-unavailable', 'this core cannot sign node certificates now');
  }
}

function errResponse (statusCode: number, id: string, message: string): JoinResponse {
  return { statusCode, body: { error: { id, message } } };
}
