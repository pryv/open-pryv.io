/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * [ACMK] The CA account per ACME directory, and the revocation and
 * deactivation of an exposure, with the real acme-client over HTTP against
 * two mock ACME servers (`test/support/mockAcmeCa.js`: http-01
 * authorizations validated by fetching the challenge from this process's
 * http-01 listener). Two mocks on two ports stand for the staging and
 * production directories.
 *
 * Not proven here: the behaviour of Let's Encrypt itself (its account URLs,
 * its answer to a foreign `kid`, whether it still stores a contact, the
 * wording of its refusals).
 */

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { startMockCa, hasOpenssl } = require('../support/mockAcmeCa.js');

const acme = require('acme-client');
const AcmeClient = require('../../src/acme/AcmeClient.ts');
const { CertRenewer } = require('../../src/acme/CertRenewer.ts');
const { AcmeOrchestrator } = require('../../src/acme/AcmeOrchestrator.ts');
const { Http01ChallengeStore } = require('../../src/acme/Http01ChallengeStore.ts');
const { createHttp01Server } = require('../../src/acme/Http01Server.ts');

function memoryPlatformDB () {
  const kv = new Map();
  return {
    async setAcmeAccount (a) { kv.set('acme-account', structuredClone(a)); },
    async getAcmeAccount () { return kv.has('acme-account') ? structuredClone(kv.get('acme-account')) : null; },
    async setCertificate (h, c) { kv.set('cert/' + h, c); },
    async getCertificate (h) { return kv.get('cert/' + h) ?? null; },
    async getDnsRecord () { return null; },
    async setDnsRecord () {},
    async deleteDnsRecord () {},
    _kv: kv
  };
}

describe('[ACMK] the CA account per ACME directory, against mock ACME servers', function () {
  this.timeout(60_000);
  const atRestKey = crypto.randomBytes(32);
  let staging, production, listener, store, savedPort;

  before(async function () {
    if (!hasOpenssl()) {
      console.log('  skipping: openssl not available');
      this.skip();
    }
    store = new Http01ChallengeStore();
    listener = createHttp01Server({ store, port: 0, host: '127.0.0.1' });
    const { port } = await listener.listenAsync();
    // acme-client checks the challenge itself before telling the CA: on this port, not 80.
    savedPort = acme.axios.defaults.acmeSettings.httpChallengePort;
    acme.axios.defaults.acmeSettings.httpChallengePort = port;
    staging = await startMockCa({ challengePort: port });
    production = await startMockCa({ challengePort: port });
  });

  after(async () => {
    if (savedPort != null) acme.axios.defaults.acmeSettings.httpChallengePort = savedPort;
    await listener?.closeAsync().catch(() => {});
    await staging?.close();
    await production?.close();
  });

  const renewerOn = (directory, db, email = 'ops@example.com', log = () => {}) =>
    new CertRenewer({ platformDB: db, atRestKey, email, directoryUrl: directory.directoryUrl, log });
  const issue = (renewer) => renewer.renew({ hostname: 'localhost', http01Store: store, challengePriority: ['http-01'] });

  it('[ACMK1] an account of one directory cannot order on the other (the defect of one stored account); each directory issues with its own, both kept', async () => {
    const db = memoryPlatformDB();
    // An account as an earlier release stored it: created on the staging directory.
    const legacy = await AcmeClient.createAccount({ email: 'ops@example.com', directoryUrl: staging.directoryUrl });
    await assert.rejects(
      AcmeClient.issueCert({ commonName: 'localhost', account: legacy, directoryUrl: production.directoryUrl, challengePriority: ['http-01'], challengeCreateFn: async () => {}, challengeRemoveFn: async () => {} }),
      /accountDoesNotExist/,
      'the other directory refuses the order'
    );
    const AtRestEncryption = require('../../src/acme/AtRestEncryption.ts');
    const { AT_REST_PURPOSE } = require('../../src/acme/CertRenewer.ts');
    const derivedKey = AtRestEncryption.deriveKey(atRestKey, AT_REST_PURPOSE);
    await db.setAcmeAccount({ accountKey: AtRestEncryption.encrypt(legacy.accountKey, derivedKey, 'acme-account', 2), accountUrl: legacy.accountUrl, email: legacy.email });

    // Staging in use: the account of the earlier release is its own (same origin), and issues.
    const onStaging = await issue(renewerOn(staging, db));
    assert.equal(onStaging.hostname, 'localhost');
    assert.ok(staging.requests.some((r) => r.path === '/new-order' && r.kid === legacy.accountUrl));
    // Production (the staging flag flipped): an account of its own, created there, then an issuance.
    const accountsBefore = production.accounts.size;
    const onProduction = await issue(renewerOn(production, db));
    assert.ok(onProduction.expiresAt > Date.now());
    assert.equal(production.accounts.size, accountsBefore + 1, 'one account created on production');
    const row = db._kv.get('acme-account');
    assert.deepEqual(Object.keys(row.directories).sort(), [production.directoryUrl, staging.directoryUrl].sort(), 'both kept');
    assert.equal(row.directories[staging.directoryUrl].accountUrl, legacy.accountUrl);
    assert.ok(row.directories[production.directoryUrl].accountUrl.startsWith(production.origin));
    assert.equal(row.accountUrl, legacy.accountUrl, 'the top-level account an earlier release reads is unchanged');
    // And back: staging issues again with its account, no new one.
    const stagingAccounts = staging.accounts.size;
    await issue(renewerOn(staging, db));
    assert.equal(staging.accounts.size, stagingAccounts);
  });

  it('[ACMK2] a changed letsEncrypt.email reaches the CA as an account update (RFC 8555 7.3.2), the same account kept; no email: an empty contact', async () => {
    const db = memoryPlatformDB();
    const first = await renewerOn(production, db, 'old@example.com').ensureAccount();
    assert.deepEqual(production.accounts.get(first.accountUrl).contact, ['mailto:old@example.com']);
    const count = production.accounts.size;
    const updated = await renewerOn(production, db, 'new@example.com').ensureAccount();
    assert.equal(updated.accountUrl, first.accountUrl);
    assert.equal(production.accounts.size, count, 'no new account');
    assert.deepEqual(production.accounts.get(first.accountUrl).contact, ['mailto:new@example.com']);
    await renewerOn(production, db, null).ensureAccount();
    assert.deepEqual(production.accounts.get(first.accountUrl).contact, []);
    // The other directory, without an account yet: created with the contact configured then.
    const other = await renewerOn(staging, db, 'new@example.com').ensureAccount();
    assert.deepEqual(staging.accounts.get(other.accountUrl).contact, ['mailto:new@example.com']);
  });

  it('[ACMK3] the orchestrator rebuilt with a new email updates the contact when it starts on the renewing core, before any issuance', async () => {
    const db = memoryPlatformDB();
    const account = await renewerOn(production, db, 'before@example.com').ensureAccount();
    // A certificate far from expiry: the start issues nothing.
    await db.setCertificate('localhost', { certPem: 'x', chainPem: '', keyPem: 'x', issuedAt: Date.now(), expiresAt: Date.now() + 80 * 24 * 3600 * 1000 });
    const lines = [];
    const orchestrator = new AcmeOrchestrator({
      hostSpec: { commonName: 'localhost', altNames: [], challenge: 'http-01' },
      certRenewer: renewerOn(production, db, 'after@example.com', (l) => lines.push(l)),
      fileMaterializer: { checkOnce: async () => ({ rotated: false }) },
      dnsWriter: {},
      http01Store: store,
      isRenewer: true,
      log: (l) => lines.push(l)
    });
    const ordersBefore = production.requests.filter((r) => r.path === '/new-order').length;
    orchestrator.start();
    try {
      await new Promise((resolve) => setTimeout(resolve, 50));
      await orchestrator.whenIdle();
      assert.deepEqual(production.accounts.get(account.accountUrl).contact, ['mailto:after@example.com'], lines.join('\n'));
      assert.equal(production.requests.filter((r) => r.path === '/new-order').length, ordersBefore, 'nothing ordered');
    } finally {
      orchestrator.stop();
    }
    // Stopped: a tick does nothing.
    assert.deepEqual(await orchestrator.triggerRenewCheck(), { skipped: true, reason: 'stopped' });
  });

  it('[ACMK4] a certificate issued through an order is revoked with its own key (no account), reason keyCompromise; again: already revoked; with another key: refused', async () => {
    const db = memoryPlatformDB();
    const renewer = renewerOn(production, db);
    await issue(renewer);
    const { certPem, keyPem } = await renewer.getCertificate('localhost');
    const before = production.requests.length;
    assert.deepEqual(await AcmeClient.revokeCertificate({ certPem, keyPem, directoryUrl: production.directoryUrl }), { already: false });
    const sent = production.requests.slice(before).find((r) => r.path === '/revoke');
    assert.equal(sent.kid, null, 'not signed by an account');
    assert.equal(sent.jwk, true, 'signed with the certificate key');
    assert.deepEqual(production.revocationOf(certPem), { reason: 1 });
    const again = await AcmeClient.revokeCertificate({ certPem, keyPem, directoryUrl: production.directoryUrl });
    assert.equal(again.already, true);
    assert.match(again.detail, /alreadyRevoked: certificate already revoked/, 'the CA text kept');

    const other = production.issueDirect({ names: ['localhost'] });
    const stranger = production.issueDirect({ names: ['localhost'] });
    await assert.rejects(AcmeClient.revokeCertificate({ certPem: other.certPem, keyPem: stranger.keyPem, directoryUrl: production.directoryUrl }), /unauthorized/);
    assert.equal(production.revocationOf(other.certPem), null);
  });

  it('[ACMK5] an account deactivated (RFC 8555 7.3.6) orders nothing more; again: already deactivated; its certificate stays unrevoked', async () => {
    const db = memoryPlatformDB();
    const renewer = renewerOn(staging, db);
    await issue(renewer);
    const account = await renewer.getAccount();
    assert.deepEqual(await AcmeClient.deactivateAccount({ account, directoryUrl: staging.directoryUrl }), { already: false });
    assert.equal(staging.accounts.get(account.accountUrl).status, 'deactivated');
    await assert.rejects(issue(renewerOn(staging, db)), /deactivated/, 'no issuance with it');
    const again = await AcmeClient.deactivateAccount({ account, directoryUrl: staging.directoryUrl });
    assert.equal(again.already, true);
    assert.match(again.detail, /has status "deactivated"/, 'the CA text kept');
    // a refusal that only names the word is a failure, not "already"
    const refusing = { Client: class { async updateAccount () { throw new Error('serverInternal: the account cannot be deactivated now'); } } };
    await assert.rejects(AcmeClient.deactivateAccount({ account, directoryUrl: staging.directoryUrl, acmeLib: refusing }), /cannot be deactivated now/);
    const { certPem } = await renewer.getCertificate('localhost');
    assert.equal(staging.revocationOf(certPem), null, 'deactivation revokes nothing');
  });
});
