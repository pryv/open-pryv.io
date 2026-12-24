/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * [SCJN] POST /system/admin/cores/join, the join by certificate request, on
 * a core that holds a cluster CA (a temp directory): reached without the
 * admin key (the token's MAC is the credential), an accepted join answers a
 * sealed grant (a certificate for the joining core's key, the platform
 * secrets of this core), every refusal is one 401 body and leaves the token
 * unused, the token serves one request (and that request's retries), the
 * accepted join is in the platform trail with the core id only.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const timestamp = require('unix-timestamp');
const { injectTestConfigSnapshot } = require('test-helpers');
const { ClusterCA, TokenStore, NodeKey, JoinGrant } = require('business/src/bootstrap/index.ts');
const { PLATFORM_TRAIL_USER_ID } = require('storages/interfaces/auditStorage/AuditStorage.ts');
const coreJoinBudget = require('../src/routes/coreJoinBudget.ts');

/* global initTests, initCore, coreRequest, assert, cuid */

const REFUSED = { error: { id: 'join-refused', message: 'join request refused' } };
const SAN = { ip: '10.0.0.9', hostname: null };

describe('[SCJN] join by certificate request: POST /system/admin/cores/join', function () {
  this.timeout(60000);

  let tmp, restoreConfig, tokenStore, ca, db, coreId, keyPem, csrPem, adminKey, auditActive, auditStorage;

  before(async function () {
    await initTests();
    await initCore();
    const config = await require('@pryv/boiler').getConfig();
    adminKey = config.get('auth:adminAccessKey');
    auditActive = config.get('audit:active') === true;
    auditStorage = require('storages').auditStorage;
    db = require('storages').platformDB;
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pryv-scjn-'));
    ca = new ClusterCA({ dir: path.join(tmp, 'ca') });
    ca.ensure();
    const tokensPath = path.join(tmp, 'tokens.json');
    tokenStore = new TokenStore({ path: tokensPath });
    restoreConfig = injectTestConfigSnapshot({ cluster: { ca: { path: ca.dir, nodeCertDays: 30 }, tokens: { path: tokensPath } } });
    coreId = 'scjn-' + cuid().slice(-8).toLowerCase();
    await db.setCoreInfo(coreId, { id: coreId, ip: SAN.ip, url: null, hosting: null, available: false });
    ({ keyPem, csrPem } = NodeKey.createKeyAndRequest({ coreId }));
  });

  after(async function () {
    if (restoreConfig != null) restoreConfig();
    if (db != null && coreId != null) await db.deleteCoreInfo(coreId);
    if (tmp != null) fs.rmSync(tmp, { recursive: true, force: true });
  });

  const nowSeconds = () => timestamp.now();
  /** Records of `methodId` in the platform trail since `since` (seconds), waiting for the ones written after the answer. */
  async function trail (methodId, since, atLeast = 1) {
    const deadline = Date.now() + 5000;
    for (;;) {
      const store = await auditStorage.forUser(PLATFORM_TRAIL_USER_ID);
      const rows = (await store.getEvents({ query: [{ type: 'streamsQuery', content: [[{ any: ['action-' + methodId] }]] }] }))
        .filter((e) => e.time >= since);
      if (rows.length >= atLeast || Date.now() > deadline) return rows;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }

  function mint () {
    return tokenStore.mintJoin({ coreId, san: SAN });
  }

  const post = (body) => coreRequest.post('/system/admin/cores/join').send(body);

  it('[SCJN1] an accepted join, without the admin key: a sealed grant with a certificate for the joining core\'s key and this core\'s secrets; recorded with the core id only', async () => {
    const minted = mint();
    const joiner = JoinGrant.createJoinRequest({ token: minted.token, coreId, csrPem });
    const since = nowSeconds();
    const res = await post(joiner.request);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.ok(!JSON.stringify(res.body).includes(adminKey), 'nothing in clear');
    const grant = JoinGrant.openGrant(res.body, joiner);

    assert.equal(NodeKey.certMatchesKey(grant.certPem, keyPem), true);
    const cert = new crypto.X509Certificate(grant.certPem);
    const caCert = new crypto.X509Certificate(ca.getCACertPem());
    assert.ok(cert.checkIssued(caCert) && cert.verify(caCert.publicKey), 'issued by this core\'s cluster CA');
    assert.equal(cert.subject, 'CN=' + coreId);
    assert.equal(cert.subjectAltName, `DNS:${coreId}, IP Address:${SAN.ip}`);
    const days = (Date.parse(cert.validTo) - Date.parse(cert.validFrom)) / 86400000;
    assert.ok(Math.abs(days - 30) < 1, 'cluster.ca.nodeCertDays: ' + days);
    assert.equal(grant.secretsVersion, 8);
    assert.equal(grant.platformSecrets.auth.adminAccessKey, adminKey, 'the secrets this core runs with');
    assert.equal(grant.platformSecrets.letsEncrypt?.atRestKeyPrevious, undefined, 'letsEncrypt.atRestKeyPrevious unset on this core');
    assert.ok(grant.cluster.cores.some((c) => c.id === coreId));
    assert.equal(typeof grant.caUrl, 'string');
    assert.equal(tokenStore.getJoin(minted.tokenId).requestHash, joiner.requestHash, 'the token is used');
    // The address recorded is the one the refusal budget keys on (clientIp, trusted proxies applied).
    assert.ok(['127.0.0.1', '::1'].includes(tokenStore.getJoin(minted.tokenId).consumerIp), 'normalised client address: ' + tokenStore.getJoin(minted.tokenId).consumerIp);

    if (!auditActive) return;
    const rows = await trail('system.cores.join', since);
    assert.equal(rows.length, 1);
    const record = rows[0].content.record;
    assert.deepEqual(record.target, { coreId });
    assert.deepEqual(record.subject, {}, 'no credential recorded');
    // The issued certificate's public values, for the trail to stand on its own.
    assert.equal(record.result.certFingerprint, cert.fingerprint256);
    assert.equal(record.result.certSerial, cert.serialNumber);
    assert.equal(record.result.replay, undefined);
    const all = JSON.stringify(rows[0]);
    for (const s of [minted.token, minted.tokenId, joiner.request.mac, adminKey]) assert.ok(!all.includes(s), 'the record holds no credential');
  });

  it('[SCJN2] refusals: a body of another shape (400), an unknown token or a MAC that does not verify (one 401 body, an admin key changes nothing); not stored; the token unused', async () => {
    const minted = mint();
    const { request } = JoinGrant.createJoinRequest({ token: minted.token, coreId, csrPem });
    const since = nowSeconds();
    const bad = await post({ ...request, ephPub: 'x' });
    assert.equal(bad.status, 400);
    assert.equal(bad.body.error.id, 'invalid-body');
    const unknown = await post(JoinGrant.createJoinRequest({ token: JoinGrant.newJoinToken().token, coreId, csrPem }).request);
    assert.equal(unknown.status, 401);
    assert.deepEqual(unknown.body, REFUSED);
    const other = JoinGrant.parseJoinToken(JoinGrant.newJoinToken().token);
    const forged = JoinGrant.createJoinRequest({ token: minted.tokenId + '.' + other.secret, coreId, csrPem }).request;
    const wrongMac = await post(forged).set('authorization', adminKey);
    assert.equal(wrongMac.status, 401, 'the admin key is not a credential of this route');
    assert.deepEqual(wrongMac.body, REFUSED);
    assert.equal(tokenStore.getJoin(minted.tokenId).consumedAt, null, 'token unused');
    if (!auditActive) return;
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal((await trail('system.cores.join', since, 0)).length, 0, 'a refusal is a log line, never a stored record');
  });

  it('[SCJN3] one token, one request: another request with it is refused, the same request (a lost answer) is answered again', async () => {
    const minted = mint();
    const first = JoinGrant.createJoinRequest({ token: minted.token, coreId, csrPem });
    assert.equal((await post(first.request)).status, 200);
    const second = JoinGrant.createJoinRequest({ token: minted.token, coreId, csrPem });
    const refused = await post(second.request);
    assert.equal(refused.status, 401);
    assert.deepEqual(refused.body, REFUSED);
    const retry = await post(first.request);
    assert.equal(retry.status, 200);
    assert.equal(NodeKey.certMatchesKey(JoinGrant.openGrant(retry.body, first).certPem, keyPem), true);
  });

  it('[SCJN6] an address past its budget of refused requests is answered 429, unread and not stored, until the window ends; an accepted join and a 503 do not count', async () => {
    await coreJoinBudget.clear();
    try {
      const minted = mint();
      const joiner = JoinGrant.createJoinRequest({ token: minted.token, coreId, csrPem });
      const since = nowSeconds();
      for (let i = 0; i < coreJoinBudget.REFUSALS_PER_WINDOW; i++) {
        const res = await post(JoinGrant.createJoinRequest({ token: JoinGrant.newJoinToken().token, coreId, csrPem }).request);
        assert.equal(res.status, 401, 'refusal ' + (i + 1));
      }
      const held = await post(joiner.request);
      assert.equal(held.status, 429);
      assert.equal(held.body.error.id, 'too-many-attempts');
      assert.ok(Number(held.headers['retry-after']) > 0);
      assert.equal(tokenStore.getJoin(minted.tokenId).consumedAt, null, 'not read: the token unused');
      if (auditActive) {
        await new Promise((resolve) => setTimeout(resolve, 200));
        assert.equal((await trail('system.cores.join', since, 0)).length, 0, 'nothing stored');
      }
      await coreJoinBudget.clear();
      assert.equal((await post(joiner.request)).status, 200, 'served once the window is over');
      assert.equal((await post(joiner.request)).status, 200, 'its retry too');
    } finally {
      await coreJoinBudget.clear();
    }
  });

  it('[SCJN7] a token file that cannot be read: 500; its error record holds no value the caller chose', async () => {
    const minted = mint();
    const { request } = JoinGrant.createJoinRequest({ token: minted.token, coreId, csrPem });
    const saved = fs.readFileSync(tokenStore.path, 'utf8');
    const since = nowSeconds();
    fs.writeFileSync(tokenStore.path, 'not json');
    try {
      const res = await post(request);
      assert.equal(res.status, 500);
      assert.ok(!JSON.stringify(res.body).includes(tokenStore.path), 'no server path in the answer');
    } finally {
      fs.writeFileSync(tokenStore.path, saved);
    }
    if (!auditActive) return;
    await new Promise((resolve) => setTimeout(resolve, 200));
    // An internal error is recorded by the error middleware (unlike a refusal), without the caller's core id.
    const rows = await trail('system.cores.join', since, 0);
    assert.ok(rows.length <= 1, JSON.stringify(rows.map((r) => r.content)));
    for (const row of rows) {
      assert.equal(row.content.record?.target, undefined, 'no target: ' + JSON.stringify(row.content));
      assert.ok(!JSON.stringify(row).includes(coreId), 'the caller\'s core id is not stored');
    }
  });

  it('[SCJN4] 503 when this core holds no cluster CA; the token unused', async () => {
    const minted = mint();
    const { request } = JoinGrant.createJoinRequest({ token: minted.token, coreId, csrPem });
    const restore = injectTestConfigSnapshot({ cluster: { ca: { path: path.join(tmp, 'no-ca') } } });
    try {
      const res = await post(request);
      assert.equal(res.status, 503);
      assert.equal(res.body.error.id, 'ca-unavailable');
    } finally {
      restore();
    }
    assert.equal(tokenStore.getJoin(minted.tokenId).consumedAt, null);
    assert.equal((await post(request)).status, 200, 'then served once the CA is there');
  });

  it('[SCJN5] new-core issues a version 8 bundle and a joining core consumes it through this route: its own key, this core\'s secrets; revoke-token then reports the token used', async () => {
    const { cliOps, consumer } = require('business/src/bootstrap/index.ts');
    const config = await require('@pryv/boiler').getConfig();
    const joinId = 'scjn-' + cuid().slice(-8).toLowerCase();
    const tokensPath = tokenStore.path;
    const issued = await cliOps.newCore({
      platformDB: db,
      caDir: ca.dir,
      tokensPath,
      dnsDomain: null,
      ackUrlBase: 'https://ca-holder.example.com',
      secrets: { adminAccessKey: adminKey, filesReadTokenSecret: config.get('auth:filesReadTokenSecret') },
      rqlite: { raftPort: 4002, httpPort: 4001, joinAddresses: ['10.0.0.1:4002'] },
      coreId: joinId,
      ip: '10.0.0.10',
      outPath: path.join(tmp, joinId + '.age')
    });
    try {
      const urls = [];
      // The joining core's HTTP client, routed to this core in-process.
      const httpClient = async (url, payload) => {
        urls.push(url);
        const res = await post(payload);
        return { statusCode: res.status, body: res.body };
      };
      const result = await consumer.consume({
        bundlePath: issued.outPath,
        passphrase: issued.passphrase,
        configDir: path.join(tmp, joinId + '-config'),
        tlsDir: path.join(tmp, joinId + '-tls'),
        httpClient,
        clockSkewSeconds: 0,
        joinRetryDelayMs: 0,
        log: () => {}
      });
      assert.deepEqual(urls, ['https://ca-holder.example.com/system/admin/cores/join']);
      assert.equal(result.coreId, joinId);
      const keyPemIn = fs.readFileSync(result.tlsPaths.keyFile, 'utf8');
      const certPemIn = fs.readFileSync(result.tlsPaths.certFile, 'utf8');
      assert.equal(NodeKey.certMatchesKey(certPemIn, keyPemIn), true);
      assert.equal(new crypto.X509Certificate(certPemIn).subjectAltName, `DNS:${joinId}, IP Address:10.0.0.10`);
      assert.ok(fs.readFileSync(result.configPath, 'utf8').includes(adminKey), 'this core\'s admin key, received in the grant');
      assert.equal(fs.existsSync(issued.outPath), false, 'the bundle deleted');
      const revoked = await cliOps.revokeToken({ tokensPath, coreId: joinId, platformDB: db, ip: '10.0.0.10' });
      assert.deepEqual(revoked.cases, ['used']);
    } finally {
      const { unregisterNewCore } = require('business/src/bootstrap/DnsRegistration.ts');
      await unregisterNewCore({ platformDB: db, coreId: joinId, ip: '10.0.0.10' }).catch(() => {});
      await db.deleteCoreInfo(joinId);
    }
  });
});
