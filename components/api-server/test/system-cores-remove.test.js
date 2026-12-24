/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * [SCRM] `bin/bootstrap.js remove-core` (cliOps.removeCore) against this
 * core's real platform store and routes, on a core that holds a cluster CA (a
 * temp directory): a core joined through POST /system/admin/cores/join is
 * removed (its rows and DNS entries gone although it joined, the act in the
 * platform trail), then its join request is not answered again and its
 * renewal through POST /system/admin/cores/cert is refused; a new bundle for
 * the same id joins again, and that join is recorded as lifting the removal.
 * The Raft step goes to a fake rqlite HTTP API (no second rqlited here).
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const timestamp = require('unix-timestamp');
const { injectTestConfigSnapshot } = require('test-helpers');
const { ClusterCA, NodeKey, CertRenewal, cliOps, consumer, nodeCertRenewer } = require('business/src/bootstrap/index.ts');
const shellTrail = require('../src/methods/helpers/shellActTrail.ts');
const { PLATFORM_TRAIL_USER_ID } = require('storages/interfaces/auditStorage/AuditStorage.ts');
const coreJoinBudget = require('../src/routes/coreJoinBudget.ts');

/* global initTests, initCore, coreRequest, assert, cuid */

const IP = '10.0.0.21';
const RQLITE = 'http://127.0.0.1:1';

describe('[SCRM] remove-core against the platform store and the join and renewal routes', function () {
  this.timeout(120000);

  let tmp, restoreConfig, ca, tokensPath, db, config, adminKey, auditActive, auditStorage, coreId;

  before(async function () {
    await initTests();
    await initCore();
    config = await require('@pryv/boiler').getConfig();
    adminKey = config.get('auth:adminAccessKey');
    auditActive = config.get('audit:active') === true;
    auditStorage = require('storages').auditStorage;
    db = require('storages').platformDB;
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pryv-scrm-'));
    ca = new ClusterCA({ dir: path.join(tmp, 'ca') });
    ca.ensure();
    tokensPath = path.join(tmp, 'tokens.json');
    restoreConfig = injectTestConfigSnapshot({ cluster: { ca: { path: ca.dir, nodeCertDays: 30 }, tokens: { path: tokensPath } } });
    coreId = 'scrm-' + cuid().slice(-8).toLowerCase();
  });

  after(async function () {
    if (restoreConfig != null) restoreConfig();
    if (db != null && coreId != null) {
      await db.deleteCoreInfo(coreId).catch(() => {});
      await db.deleteDnsRecord(coreId).catch(() => {});
      const lsc = await db.getDnsRecord('lsc').catch(() => null);
      if (lsc != null && Array.isArray(lsc.a) && lsc.a.includes(IP)) {
        const rest = lsc.a.filter((x) => x !== IP);
        if (rest.length === 0) await db.deleteDnsRecord('lsc');
        else await db.setDnsRecord('lsc', { ...lsc, a: rest });
      }
    }
    if (tmp != null) fs.rmSync(tmp, { recursive: true, force: true });
  });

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

  /** new-core then the joining core's consume, routed in-process to this core's join route; returns the request it sent. */
  async function issueAndJoin (tag) {
    const issued = await cliOps.newCore({
      platformDB: db,
      caDir: ca.dir,
      tokensPath,
      dnsDomain: null,
      ackUrlBase: 'https://ca-holder.example.com',
      secrets: { adminAccessKey: adminKey, filesReadTokenSecret: config.get('auth:filesReadTokenSecret') },
      rqlite: { raftPort: 4002, httpPort: 4001, joinAddresses: ['10.0.0.1:4002'] },
      coreId,
      ip: IP,
      outPath: path.join(tmp, coreId + '-' + tag + '.age')
    });
    const sent = [];
    const result = await consumer.consume({
      bundlePath: issued.outPath,
      passphrase: issued.passphrase,
      configDir: path.join(tmp, tag + '-config'),
      tlsDir: path.join(tmp, tag + '-tls'),
      httpClient: async (url, payload) => {
        sent.push(payload);
        const res = await coreRequest.post('/system/admin/cores/join').send(payload);
        return { statusCode: res.status, body: res.body };
      },
      clockSkewSeconds: 0,
      joinRetryDelayMs: 0,
      log: () => {}
    });
    assert.equal(result.coreId, coreId);
    return { issued, request: sent[0], tlsPaths: result.tlsPaths };
  }

  it('[SCRM1] a joined core removed: rows and DNS entries gone, the act recorded; its join request not answered again, its renewal refused; a new bundle joins again, recorded as lifting the removal', async () => {
    await coreJoinBudget.clear();
    const first = await issueAndJoin('first');
    // The core started: its own row (a release) and its name.
    const row = await db.getCoreInfo(coreId);
    await db.setCoreInfo(coreId, { ...row, available: true, release: '2.0.0' });
    await db.setDnsRecord(coreId, { a: [IP] });
    assert.ok((await db.getDnsRecord('lsc')).a.includes(IP));

    const removes = [];
    const fetchImpl = async (url, opts = {}) => {
      if (url.startsWith(RQLITE + '/nodes')) return { ok: true, status: 200, json: async () => ({ [coreId]: { voter: false }, 'other-core': { voter: true } }) };
      if (url === RQLITE + '/remove') { removes.push(JSON.parse(opts.body)); return { ok: true, status: 200, json: async () => ({}) }; }
      throw new Error('unexpected ' + url);
    };
    const since = timestamp.now();
    const result = await cliOps.removeCore({
      platformDB: db, caDir: ca.dir, tokensPath, coreId, ownCoreId: config.get('core:id'), rqliteBaseUrl: RQLITE, fetchImpl
    });
    assert.equal(result.complete, true, JSON.stringify(result));
    assert.deepEqual(removes, [{ id: coreId }]);
    assert.equal(result.tokens.closed, 1);
    assert.equal(await db.getCoreInfo(coreId), null, 'the row of a joined core removed');
    assert.equal(await db.getDnsRecord(coreId), null);
    const lsc = await db.getDnsRecord('lsc');
    assert.ok(lsc == null || !lsc.a.includes(IP), 'its IP out of lsc');

    // The record, written as the CLI writes it.
    const plan = shellTrail.shellTrailPlan(config, cliOps.REMOVE_CORE_ACT);
    assert.ok(plan == null || plan.problem == null, 'this process can write the trail: ' + JSON.stringify(plan?.problem));
    if (auditActive) assert.ok(plan != null, 'admin-acts selects the act for the platform trail');
    if (plan != null) await shellTrail.writeShellRecord(plan, 'bootstrap-cli', cliOps.removeCoreRecord(result));
    if (auditActive && plan != null) {
      const rows = await trail(cliOps.REMOVE_CORE_ACT, since);
      const mine = rows.filter((r) => r.content.record?.target?.coreId === coreId);
      assert.equal(mine.length, 1);
      assert.equal(mine[0].content.record.subject.via, 'cli');
      assert.equal(mine[0].content.record.result.raft, 'removed');
      assert.deepEqual(mine[0].content.record.result.rows, { coreInfoDeleted: true, perCoreDeleted: true });
      assert.ok(!JSON.stringify(mine[0]).includes(IP), 'no address recorded');
    }

    // Its join request again (a lost answer retried): closed.
    const replay = await coreRequest.post('/system/admin/cores/join').send(first.request);
    assert.equal(replay.status, 401);
    // Its renewal, its row back (only the deny refuses it).
    await db.setCoreInfo(coreId, { ...row, available: true, release: '2.0.0' });
    const host = nodeCertRenewer.renewalCaHosts(config)[0];
    const next = NodeKey.createKeyAndRequest({ coreId });
    const renewal = await coreRequest.post('/system/admin/cores/cert').send(CertRenewal.createRenewalRequest({
      coreId, certPem: fs.readFileSync(first.tlsPaths.certFile, 'utf8'), keyPem: fs.readFileSync(first.tlsPaths.keyFile, 'utf8'), csrPem: next.csrPem, caUrl: 'https://' + host
    }));
    assert.equal(renewal.status, 401);
    assert.equal(renewal.body.error.id, 'renewal-refused');
    await db.deleteCoreInfo(coreId);

    // Added again: a new bundle, its join lifts the removal.
    await coreJoinBudget.clear();
    const sinceJoin = timestamp.now();
    const second = await issueAndJoin('second');
    assert.equal(second.issued.removedAt, result.deniedAt);
    assert.equal(NodeKey.certMatchesKey(fs.readFileSync(second.tlsPaths.certFile, 'utf8'), fs.readFileSync(second.tlsPaths.keyFile, 'utf8')), true);
    if (auditActive) {
      const joins = (await trail('system.cores.join', sinceJoin)).filter((r) => r.content.record?.target?.coreId === coreId);
      assert.equal(joins.length, 1);
      assert.equal(joins[0].content.record.result.liftedRemovalAt, result.deniedAt);
    }
    await coreJoinBudget.clear();
  });
});
