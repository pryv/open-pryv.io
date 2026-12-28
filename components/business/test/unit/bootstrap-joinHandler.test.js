/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
/**
 * [JOINHD] the join handler (joinHandler.ts) with a real token store, a real
 * cluster CA and ledger in a temp directory and a fake platform store: the
 * accepted join, every refusal (the token stays unused), the retry of the
 * same request, the signing failure. No express, no rqlited.
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const TokenStore = require('../../src/bootstrap/TokenStore.ts').default;
const ClusterCA = require('../../src/bootstrap/ClusterCA.ts').default;
const NodeCertLedger = require('../../src/bootstrap/NodeCertLedger.ts').default;
const NodeKey = require('../../src/bootstrap/NodeKey.ts');
const JoinGrant = require('../../src/bootstrap/JoinGrant.ts');
const joinHandler = require('../../src/bootstrap/joinHandler.ts');

const REFUSED = { error: { id: 'join-refused', message: 'join request refused' } };
const SECRETS = {
  auth: { adminAccessKey: 'jh-admin-key-0123456789abcdef', filesReadTokenSecret: 'jh-files-secret-0123456789' },
  cluster: { peerKey: 'jh-peer-key-0123456789abcdef', peerAuth: 'signed' }
};
const SAN = { ip: '10.0.0.7', hostname: 'core-b.mc.example.com' };
const MIN = 60 * 1000;

describe('[JOINHD] join handler', function () {
  this.timeout(20000);

  let tmp, tokenStore, ca, ledger, db, logs, clock, caProblem, grantContext;
  // One key and request for the whole file (openssl is slow); `other*` for a second key.
  let keyPem, csrPem, otherCsrPem;

  before(() => {
    ({ keyPem, csrPem } = NodeKey.createKeyAndRequest({ coreId: 'core-b' }));
    ({ csrPem: otherCsrPem } = NodeKey.createKeyAndRequest({ coreId: 'core-b' }));
  });

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pryv-join-'));
    tokenStore = new TokenStore({ path: path.join(tmp, 'tokens.json') });
    ca = new ClusterCA({ dir: path.join(tmp, 'ca') });
    ca.ensure();
    ledger = new NodeCertLedger({ path: NodeCertLedger.pathFor(tokenStore.path) });
    db = fakeDB({ 'core-a': { id: 'core-a', url: 'https://core-a.mc.example.com', available: true }, 'core-b': { id: 'core-b', available: false } }, { lsc: { a: ['10.0.0.1'] } });
    logs = [];
    clock = Date.now();
    caProblem = () => null;
    grantContext = () => ({ platformSecrets: SECRETS, nodeCertDays: 30, caUrl: 'https://core-a.mc.example.com', rqlite: { raftPort: 4002, httpPort: 4001, joinAddresses: null } });
  });

  afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

  function fakeDB (cores, dns = {}) {
    return {
      async getCoreInfo (id) { return cores[id] ?? null; },
      async getAllCoreInfos () { return Object.values(cores); },
      async getDnsRecord (sub) { return dns[sub] ?? null; }
    };
  }

  function handler (over = {}) {
    return joinHandler.makeHandler({ tokenStore, platformDB: db, ca, ledger, caProblem, grantContext, log: (m) => logs.push(m), logDebug: (m) => logs.push('debug: ' + m), now: () => clock, ...over });
  }

  function mint (coreId = 'core-b', opts = {}) {
    return tokenStore.mintJoin({ coreId, san: SAN, now: clock, ...opts });
  }

  function joinRequest (token, { coreId = 'core-b', csr = csrPem, at = clock } = {}) {
    return JoinGrant.createJoinRequest({ token, coreId, csrPem: csr, now: at });
  }

  /** The token is still usable: unused, no request recorded. */
  function assertUnused (tokenId) {
    const entry = tokenStore.getJoin(tokenId);
    assert.equal(entry.consumedAt, null, 'token unused');
    assert.equal(entry.requestHash, null);
  }

  it('[JHOK1] an accepted join: a certificate for the joining core\'s key, signed by the CA, names from the token, the secrets read now, sealed', async () => {
    const minted = mint();
    const joiner = joinRequest(minted.token);
    const res = await handler()({ body: joiner.request, ip: '203.0.113.9' });
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.ok(!JSON.stringify(res.body).includes(SECRETS.auth.adminAccessKey), 'sealed');
    const grant = JoinGrant.openGrant(res.body, joiner);

    const cert = new crypto.X509Certificate(grant.certPem);
    assert.equal(NodeKey.certMatchesKey(grant.certPem, keyPem), true, 'for the key the joining core generated');
    const caCert = new crypto.X509Certificate(ca.getCACertPem());
    assert.ok(cert.checkIssued(caCert) && cert.verify(caCert.publicKey), 'issued by the cluster CA');
    assert.equal(cert.subject, 'CN=core-b');
    assert.equal(cert.subjectAltName, 'DNS:core-b, DNS:core-b.mc.example.com, IP Address:10.0.0.7');
    const days = (Date.parse(cert.validTo) - Date.parse(cert.validFrom)) / (24 * 60 * MIN);
    assert.ok(Math.abs(days - 30) < 1, 'lifetime from cluster.ca.nodeCertDays: ' + days);
    assert.equal(grant.caCertPem, ca.getCACertPem());
    assert.equal(grant.secretsVersion, 8);
    assert.deepEqual(grant.platformSecrets, SECRETS);
    assert.equal(grant.caUrl, 'https://core-a.mc.example.com');
    assert.deepEqual(grant.cluster.lscIps, ['10.0.0.1']);
    assert.deepEqual(grant.cluster.cores.map((c) => c.id), ['core-a', 'core-b']);

    const entry = tokenStore.getJoin(minted.tokenId);
    assert.equal(entry.consumedAt, clock);
    assert.equal(entry.consumerIp, '203.0.113.9');
    assert.equal(entry.requestHash, joiner.requestHash);
    const recorded = ledger.get('core-b').certs;
    assert.equal(recorded.length, 1);
    assert.equal(recorded[0].fingerprint, cert.fingerprint256);
    assert.equal(recorded[0].parent, null);
    assert.equal(logs.length, 1);
    assert.match(logs[0], /issued to coreId "core-b"/);
  });

  it('[ARKJ1] the grant carries letsEncrypt.atRestKeyPrevious while the CA holder has it set (with letsEncrypt.atRestKey), and not when it is unset', async () => {
    const { platformSecretsOf } = require('../../src/bootstrap/resolveContext.ts');
    const AT_REST = Buffer.alloc(32, 7).toString('base64');
    const PREVIOUS = Buffer.alloc(32, 8).toString('base64');
    const base = { adminAccessKey: SECRETS.auth.adminAccessKey, filesReadTokenSecret: SECRETS.auth.filesReadTokenSecret, letsEncryptAtRestKey: AT_REST };
    const grantFor = async (secrets) => {
      grantContext = () => ({ platformSecrets: platformSecretsOf(secrets), nodeCertDays: 30, caUrl: 'https://core-a.mc.example.com', rqlite: { raftPort: 4002, httpPort: 4001, joinAddresses: null } });
      const joiner = joinRequest(mint().token);
      const res = await handler()({ body: joiner.request, ip: '203.0.113.9' });
      assert.equal(res.statusCode, 200, JSON.stringify(res.body));
      assert.ok(!JSON.stringify(res.body).includes(PREVIOUS), 'sealed');
      return JoinGrant.openGrant(res.body, joiner);
    };
    const during = await grantFor({ ...base, letsEncryptAtRestKeyPrevious: PREVIOUS });
    assert.equal(during.secretsVersion, 8);
    assert.deepEqual(during.platformSecrets.letsEncrypt, { atRestKey: AT_REST, atRestKeyPrevious: PREVIOUS });
    const after = await grantFor({ ...base, letsEncryptAtRestKeyPrevious: null });
    assert.deepEqual(after.platformSecrets.letsEncrypt, { atRestKey: AT_REST });
    // Without letsEncrypt.atRestKey there is nothing it could be the former value of.
    const none = await grantFor({ ...base, letsEncryptAtRestKey: null, letsEncryptAtRestKeyPrevious: PREVIOUS });
    assert.equal(none.platformSecrets.letsEncrypt, undefined);
  });

  it('[JHOK2] the names come from the token entry, never from the request (a request asking for other names gets the token\'s)', async () => {
    const reqDir = fs.mkdtempSync(path.join(tmp, 'req-'));
    const { execFileSync } = require('node:child_process');
    const key = path.join(reqDir, 'k.pem');
    execFileSync('openssl', ['ecparam', '-name', 'prime256v1', '-genkey', '-noout', '-out', key]);
    execFileSync('openssl', ['req', '-new', '-sha256', '-key', key, '-subj', '/CN=core-b', '-addext', 'subjectAltName=DNS:evil.example.com,IP:1.2.3.4', '-out', path.join(reqDir, 'r.csr')]);
    const minted = mint();
    const joiner = joinRequest(minted.token, { csr: fs.readFileSync(path.join(reqDir, 'r.csr'), 'utf8') });
    const res = await handler()({ body: joiner.request });
    assert.equal(res.statusCode, 200);
    const cert = new crypto.X509Certificate(JoinGrant.openGrant(res.body, joiner).certPem);
    assert.equal(cert.subjectAltName, 'DNS:core-b, DNS:core-b.mc.example.com, IP Address:10.0.0.7');
  });

  it('[JHBD1] 400 on a body of another shape, the token unused', async () => {
    const minted = mint();
    const { request } = joinRequest(minted.token);
    for (const body of [undefined, {}, { ...request, v: 2 }, { ...request, mac: 'x' }, { ...request, csrPem: 'x' }]) {
      const res = await handler()({ body });
      assert.equal(res.statusCode, 400, JSON.stringify(body));
      assert.equal(res.body.error.id, 'invalid-body');
    }
    assertUnused(minted.tokenId);
  });

  describe('refusals: one 401 body, the reason logged, the token unused', () => {
    async function refused (body, reason, h = handler()) {
      const res = await h({ body });
      assert.equal(res.statusCode, 401, JSON.stringify(res.body));
      assert.deepEqual(res.body, REFUSED);
      assert.match(logs[logs.length - 1], reason);
    }

    it('[JHRF1] an unknown token id (anyone can send one: logged at debug)', async () => {
      const { request } = joinRequest(JoinGrant.newJoinToken().token);
      await refused(request, /^debug: .*token unknown/);
    });

    // Mutation caught: the key agreement left after the token is used.
    it('[JHRF10] an ephemeral key that is a low-order point (valid MAC): refused before the token is used, nothing signed', async () => {
      const minted = mint();
      const { tokenId, secret } = JoinGrant.parseJoinToken(minted.token);
      const { macKey } = JoinGrant.deriveTokenKeys(tokenId, secret);
      const ephPub = Buffer.alloc(32).toString('base64url'); // the all-zero X25519 point
      const nonce = crypto.randomBytes(16).toString('base64url');
      const input = JoinGrant.macInput({ tokenId, coreId: 'core-b', csrDer: JoinGrant.requestDer(csrPem), ephPub, ts: clock, nonce });
      const body = { v: 1, tokenId, coreId: 'core-b', csrPem, ephPub, ts: clock, nonce, mac: JoinGrant.computeMac(macKey, input) };
      await refused(body, /unusable ephemeral key/);
      assertUnused(minted.tokenId);
      assert.equal(ledger.get('core-b'), null, 'no orphan certificate');
    });

    it('[JHRF2] an expired token', async () => {
      const minted = mint('core-b', { ttlMs: MIN });
      const { request } = joinRequest(minted.token);
      clock += MIN;
      await refused(request, /token expired/);
    });

    it('[JHRF3] a MAC that does not verify: another token\'s secret, a field changed after MAC', async () => {
      const minted = mint();
      const other = JoinGrant.parseJoinToken(JoinGrant.newJoinToken().token);
      const forged = joinRequest(minted.tokenId + '.' + other.secret);
      await refused(forged.request, /MAC does not verify/);
      const { request } = joinRequest(minted.token);
      await refused({ ...request, csrPem: otherCsrPem }, /MAC does not verify/);
      await refused({ ...request, ephPub: forged.request.ephPub }, /MAC does not verify/);
      assertUnused(minted.tokenId);
    });

    it('[JHRF4] a token issued for another core (valid MAC, another core id)', async () => {
      const minted = mint('core-c');
      const { request } = joinRequest(minted.token, { coreId: 'core-b' });
      await refused(request, /issued for coreId "core-c"/);
      assertUnused(minted.tokenId);
    });

    it('[JHRF5] a request time more than 5 minutes from the clock', async () => {
      const minted = mint();
      const { request } = joinRequest(minted.token, { at: clock - 6 * MIN });
      await refused(request, /more than 5 minutes/);
      assertUnused(minted.tokenId);
    });

    it('[JHRF6] a core without a pre-registered row', async () => {
      const minted = mint();
      db = fakeDB({});
      const { request } = joinRequest(minted.token);
      await refused(request, /no pre-registered core-info row/);
      assertUnused(minted.tokenId);
    });

    it('[JHRF7] a certificate request for another name, or whose signature does not verify', async () => {
      const { csrPem: otherName } = NodeKey.createKeyAndRequest({ coreId: 'core-x' });
      const minted = mint();
      await refused(joinRequest(minted.token, { csr: otherName }).request, /certificate request refused \(subject\)/);
      // The request info of the other key under the first key's signature.
      const der = (pem) => Buffer.from(pem.replace(/-----[^-]+-----/g, '').replace(/\s/g, ''), 'base64');
      const a = der(csrPem);
      const b = der(otherCsrPem);
      const forged = Buffer.from(b);
      a.subarray(a.length - 60).copy(forged, forged.length - 60);
      const forgedPem = '-----BEGIN CERTIFICATE REQUEST-----\n' + forged.toString('base64') + '\n-----END CERTIFICATE REQUEST-----\n';
      await refused(joinRequest(minted.token, { csr: forgedPem }).request, /certificate request refused/);
      assertUnused(minted.tokenId);
    });

    it('[JHRF8] a used token: another request is refused, even of the same core with the same key', async () => {
      const minted = mint();
      const first = joinRequest(minted.token);
      assert.equal((await handler()({ body: first.request })).statusCode, 200);
      const second = joinRequest(minted.token);
      await refused(second.request, /already used by another request/);
      assert.equal(tokenStore.getJoin(minted.tokenId).requestHash, first.requestHash, 'the first request stays recorded');
    });

    it('[JHRF9] a race lost under the lock (the token used by another request between the checks and the use)', async () => {
      const minted = mint();
      const joiner = joinRequest(minted.token);
      const racing = { ...tokenStore, getJoin: (id) => tokenStore.getJoin(id), releaseJoin: () => false, consumeJoin: () => ({ ok: false, reason: 'already-consumed' }) };
      await refused(joiner.request, /token already-consumed/, handler({ tokenStore: racing }));
      assert.equal(ledger.get('core-b'), null, 'nothing signed');
    });
  });

  it('[JHUN1] 503 when this core cannot sign, or has no usable secrets to grant; the token unused', async () => {
    const minted = mint();
    const { request } = joinRequest(minted.token);
    caProblem = () => 'this core does not hold the cluster CA';
    let res = await handler()({ body: request });
    assert.equal(res.statusCode, 503);
    assert.deepEqual(res.body, { error: { id: 'ca-unavailable', message: 'this core cannot sign node certificates now' } });
    assert.match(logs.pop(), /does not hold the cluster CA/);
    caProblem = () => null;
    grantContext = () => { throw new Error('auth.adminAccessKey is not set (still on placeholder)'); };
    res = await handler()({ body: request });
    assert.equal(res.statusCode, 503);
    assert.match(logs.pop(), /placeholder/);
    grantContext = () => ({ platformSecrets: { auth: { adminAccessKey: 'x' } }, nodeCertDays: 30, caUrl: 'u', rqlite: {} });
    res = await handler()({ body: request });
    assert.equal(res.statusCode, 503, 'secrets that a joining core would refuse are not sent');
    assert.match(logs.pop(), /filesReadTokenSecret is required/);
    assertUnused(minted.tokenId);
    assert.equal(ledger.get('core-b'), null);
  });

  it('[JHSG1] a signing failure gives the use back: the token is usable again, nothing recorded', async () => {
    const minted = mint();
    const joiner = joinRequest(minted.token);
    const failing = { getCACertPem: () => ca.getCACertPem(), signCsr: () => { throw new Error('openssl x509 failed'); } };
    await assert.rejects(handler({ ca: failing })({ body: joiner.request }), /openssl x509 failed/);
    assertUnused(minted.tokenId);
    assert.equal(ledger.get('core-b'), null);
    const res = await handler()({ body: joiner.request });
    assert.equal(res.statusCode, 200, 'the same request then succeeds');
  });

  it('[JHSG2] an error thrown after the MAC verified carries the token\'s core id; before it, none (the body\'s value is never attached)', async () => {
    const minted = mint();
    const joiner = joinRequest(minted.token);
    const failing = { getCACertPem: () => ca.getCACertPem(), signCsr: () => { throw new Error('openssl x509 failed'); } };
    await assert.rejects(handler({ ca: failing })({ body: joiner.request }), (err) => err.joinCoreId === 'core-b');
    const broken = { getJoin: () => { throw new Error('TokenStore: cannot parse'); } };
    const claimed = joinRequest(minted.token, { coreId: 'core-x' });
    await assert.rejects(handler({ tokenStore: { ...tokenStore, ...broken } })({ body: claimed.request }),
      (err) => /cannot parse/.test(err.message) && err.joinCoreId === undefined);
  });

  it('[JHRP1] the same request again (a lost answer): answered again, sealed to the same keys, at most 4 answers, within 10 minutes', async () => {
    const minted = mint();
    const joiner = joinRequest(minted.token);
    for (let i = 1; i <= 4; i++) {
      const res = await handler()({ body: joiner.request });
      assert.equal(res.statusCode, 200, 'answer ' + i);
      assert.equal(NodeKey.certMatchesKey(JoinGrant.openGrant(res.body, joiner).certPem, keyPem), true);
    }
    assert.equal(tokenStore.getJoin(minted.tokenId).answers, 4);
    const fifth = await handler()({ body: joiner.request });
    assert.equal(fifth.statusCode, 401);
    assert.match(logs.pop(), /token answer-limit/);

    // Within the window only (the request time stays fresh: a test clock past 10 minutes needs a newer ts).
    const late = mint();
    const lateJoiner = joinRequest(late.token);
    assert.equal((await handler()({ body: lateJoiner.request })).statusCode, 200);
    assert.equal(tokenStore.consumeJoin(late.tokenId, { requestHash: lateJoiner.requestHash, now: clock + 10 * MIN + 1 }).ok, false);
  });

  // Mutation caught: a replay issued as a first join (it would lift the deny).
  it('[JHRP2] the same request again after the core was denied: refused, the deny kept, the answer count given back; the accepted join reports the certificate and whether it was a replay', async () => {
    const minted = mint();
    const joiner = joinRequest(minted.token);
    const first = await handler()({ body: joiner.request });
    assert.equal(first.statusCode, 200);
    const cert = new crypto.X509Certificate(JoinGrant.openGrant(first.body, joiner).certPem);
    assert.deepEqual(first.issued, { fingerprint: cert.fingerprint256, serial: cert.serialNumber, replay: false, reissue: false });
    const again = await handler()({ body: joiner.request });
    assert.equal(again.issued.replay, true);
    // The operator removes the core: the ledger denies it.
    ledger.deny('core-b', { now: clock });
    const replay = await handler()({ body: joiner.request });
    assert.equal(replay.statusCode, 401);
    assert.deepEqual(replay.body, REFUSED);
    assert.match(logs.pop(), /node certificate ledger: denied/);
    assert.deepEqual(ledger.get('core-b').denied, { at: clock }, 'still denied');
    assert.equal(ledger.get('core-b').certs.length, 2, 'nothing more signed');
    assert.equal(tokenStore.getJoin(minted.tokenId).answers, 2, 'the refused replay is not counted');
  });

  describe('[JHRI] a reissue token (bin/bootstrap.js reissue-cert)', () => {
    it('[JHRI1] answered with a certificate only: for the key, names from the token, no platform secret (none read), recorded as a reissue', async () => {
      const minted = mint('core-b', { kind: 'reissue' });
      const joiner = joinRequest(minted.token);
      // Secrets a join would refuse: a reissue does not validate nor send them.
      grantContext = () => ({ platformSecrets: { auth: { adminAccessKey: 'x' } }, nodeCertDays: 30, caUrl: 'u', rqlite: {} });
      const res = await handler()({ body: joiner.request, ip: '203.0.113.9' });
      assert.equal(res.statusCode, 200, JSON.stringify(res.body));
      const grant = JoinGrant.openGrant(res.body, joiner);
      assert.deepEqual(Object.keys(grant).sort(), ['caCertPem', 'certPem', 'kind']);
      assert.equal(grant.kind, 'reissue');
      assert.equal(NodeKey.certMatchesKey(grant.certPem, keyPem), true);
      const cert = new crypto.X509Certificate(grant.certPem);
      assert.equal(cert.subjectAltName, 'DNS:core-b, DNS:core-b.mc.example.com, IP Address:10.0.0.7');
      assert.equal(res.issued.reissue, true);
      assert.equal(tokenStore.getJoin(minted.tokenId).consumedAt, clock, 'the token is used');
      assert.equal(ledger.get('core-b').certs[0].fingerprint, cert.fingerprint256);
      assert.match(logs[0], /reissue: certificate only/);
    });

    // Mutation caught: a reissue issued as a join (it would lift the deny).
    it('[JHRI2] refused for a denied core, the token given back unused and the deny kept; a join token of that core is still served', async () => {
      ledger.deny('core-b', { now: clock });
      const minted = mint('core-b', { kind: 'reissue' });
      const res = await handler()({ body: joinRequest(minted.token).request });
      assert.equal(res.statusCode, 401);
      assert.deepEqual(res.body, REFUSED);
      assert.match(logs.pop(), /node certificate ledger: denied/);
      assertUnused(minted.tokenId);
      assert.notEqual(ledger.get('core-b').denied, null);
      // The operator chose to add the core again (new-core, after the removal): a join lifts the deny.
      const join = mint('core-b', { now: clock + 1 });
      assert.equal((await handler()({ body: joinRequest(join.token).request })).statusCode, 200);
      assert.equal(ledger.get('core-b').denied, null);
    });

    // Mutation caught: a reissue answered again moves the live root (the certificate the core installed no longer renews).
    it('[JHRI3] the same reissue request answered twice: the second answer keeps the live root, the certificate of the first still renews', async () => {
      const { issueRenewal } = require('../../src/bootstrap/certRenewHandler.ts');
      const minted = mint('core-b', { kind: 'reissue' });
      const joiner = joinRequest(minted.token);
      const first = await handler()({ body: joiner.request });
      assert.equal(first.statusCode, 200, JSON.stringify(first.body));
      const second = await handler()({ body: joiner.request });
      assert.equal(second.statusCode, 200);
      assert.equal(second.issued.replay, true);
      assert.equal(ledger.get('core-b').root, first.issued.fingerprint, 'the live root is the first answer\'s certificate');
      const installed = JoinGrant.openGrant(first.body, joiner).certPem;
      const next = NodeKey.checkRequest(otherCsrPem, { coreId: 'core-b' }).keyHash;
      const renewed = issueRenewal({ ca, ledger, coreId: 'core-b', current: new crypto.X509Certificate(installed), csrPem: otherCsrPem, keyHash: next, nodeCertDays: 30, now: clock + MIN });
      assert.equal(renewed.ok, true, JSON.stringify(renewed));
    });
  });

  // Mutation caught: the token's mint time ignored (a join in flight during remove-core lifts the deny it just wrote).
  it('[JHDN1] a join whose token was minted before the core was removed is refused, whatever the order of the steps; a token minted after the removal adds it again', async () => {
    const before = mint();
    // remove-core runs while that join is being answered: its deny and the closing of the
    // tokens land between the use of the token and the signing (two locks, two processes).
    const racing = {
      getJoin: (id) => tokenStore.getJoin(id),
      consumeJoin: (id, opts) => {
        const used = tokenStore.consumeJoin(id, opts);
        ledger.deny('core-b', { now: clock });
        tokenStore.closeByCoreId('core-b', { now: clock });
        return used;
      },
      releaseJoin: (id, opts) => tokenStore.releaseJoin(id, opts)
    };
    const res = await handler({ tokenStore: racing })({ body: joinRequest(before.token).request });
    assert.equal(res.statusCode, 401);
    assert.match(logs.pop(), /node certificate ledger: denied \(the core was removed with remove-core after this token was minted/);
    assert.deepEqual(ledger.get('core-b').denied, { at: clock }, 'still denied');
    assert.equal(ledger.get('core-b').certs.length, 0, 'nothing signed');
    assert.notEqual(tokenStore.getJoin(before.tokenId).closedAt, null, 'the entry stays closed');
    // At the ledger: a token minted at the very time of the deny does not lift it; one minted after does.
    const keyHash = NodeKey.checkRequest(csrPem, { coreId: 'core-b' }).keyHash;
    const sign = () => ca.signCsr({ csrPem, coreId: 'core-b', days: 30 });
    assert.deepEqual(ledger.issue({ coreId: 'core-b', kind: 'join', parent: null, keyHash, tokenIssuedAt: clock, now: clock + 1 }, sign), { ok: false, reason: 'denied' });
    assert.deepEqual(ledger.issue({ coreId: 'core-b', kind: 'join', parent: null, keyHash, now: clock + 1 }, sign), { ok: false, reason: 'denied' }, 'no token time: refused');
    // new-core after the removal.
    clock += MIN;
    const after = mint();
    const ok = await handler()({ body: joinRequest(after.token).request });
    assert.equal(ok.statusCode, 200, logs.join('\n'));
    assert.equal(ok.issued.removedAt, clock - MIN);
    assert.equal(ledger.get('core-b').denied, null);
  });
});
