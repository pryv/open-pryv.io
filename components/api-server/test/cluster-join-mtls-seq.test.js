/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';
const require = createRequire(import.meta.url);
const __dirname = dirname(fileURLToPath(import.meta.url));

/**
 * [CJMT] The join by certificate request, its renewals and a core's removal
 * on a real Raft cluster: three rqlited processes over mutual TLS, each with
 * the node certificate the cluster CA issued for it.
 *
 * - CA holder: this test's core (its join and renewal routes, in process,
 *   with a cluster CA in a temp directory) and rqlited "a", started on the
 *   certificate `init-ca-holder` wrote.
 * - Joining cores "b" and "c": `new-core` writes a version 8 bundle (no
 *   secret, no key), `consumer.consume` generates the key on the joining
 *   side and sends `POST /system/admin/cores/join` to this core; each
 *   rqlited then starts on the files that join wrote and joins "a".
 *
 * - The three rqlited require the HTTP API credentials (`-auth`, a node
 *   joining presents them with `-join-as`), as an install made by
 *   `bin/init.js` does; every HTTP call of the test and `remove-core` send
 *   them. "b" joins as a voter, "c" as a non-voter (the default for a new
 *   core).
 *
 * Covered: replication over the issued certificates, read back from each
 * follower's own copy (`level=none`); a renewal through
 * `POST /system/admin/cores/cert` served by the running rqlited without a
 * restart while writes keep replicating; the same key asking again; a second
 * key for a renewed certificate (fork) and a renewal from the line a reissue
 * replaced (superseded) refused; `reissue-cert` + `request-cert`, for a
 * joined core and for the CA holder itself (whose new line it then renews
 * itself); `remove-core` of the non-voter "c" run on the CA holder while its
 * rqlited is a follower, then of the voter "b" while it is the leader;
 * renewals of the removed cores refused by the ledger's deny (their rows put
 * back, so no other check refuses them).
 *
 * Not covered here, on purpose:
 * - The renewal trigger: certificate lifetimes are whole days
 *   (`cluster.ca.nodeCertDays`), so a renewal is not waited for; each one is
 *   started the way an upgraded core starts its first one, by `renewals.json`
 *   not recording the key as generated on the core. Only the trigger
 *   differs: the request, the route, the ledger lineage, the install and the
 *   probe are the time-due path's. When a renewal is due by time is the
 *   renewer's unit tests' (bootstrap-nodeCertRenewer.test.js).
 * - The master's wiring: rqlited is started with `buildArgs` from the paths
 *   the join wrote (the production TLS arguments), not by `bin/master.js`;
 *   the renewer's `resolveCaUrls` (`cluster.ca.url`, the `caHolder` rows),
 *   its HTTPS client and trust choice, `isCaHolder` and `repairBeforeStart`
 *   are stubbed here and covered by the renewer's unit tests.
 * - Sockets between the cores' APIs: the join and renewal requests are
 *   routed to this core in process (`routed`), so the host a renewal is
 *   signed for is checked by the `renewalCaHosts` assertion only.
 * - The follower passing `/remove` on to the leader is observed on the
 *   rqlited this suite runs (its version is logged); the rqlited the image
 *   ships is checked by running this suite with RQLITED_BIN set to it.
 *
 * Three rqlited processes, a few seconds. rqlited from `bin-ext/rqlited` or
 * RQLITED_BIN: the suite fails without it, unless SKIP_2CORE=1 (as the
 * two-core suites); openssl on PATH. Ports: six from CLUSTER_JOIN_PORT_BASE,
 * else 14021 shifted by this checkout's rqlite port offset (beside the mTLS
 * and certificate reload tests of the rqlite engine, 14001 and 14011); the
 * suite refuses to start when one of them is taken (an rqlited left by an
 * aborted run: stop it by its pid).
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const net = require('node:net');
const { isDeepStrictEqual } = require('node:util');
const { spawn, spawnSync, execFileSync } = require('node:child_process');
const yaml = require('js-yaml');
const { injectTestConfigSnapshot } = require('test-helpers');
const { requireRqlited } = require('test-helpers/src/requireRqlited.ts');
const { getConfigUnsafe, getLogger } = require('@pryv/boiler');
const { buildArgs } = require('../../../storages/engines/rqlite/src/rqliteProcess.ts');
const { authFilePath, writeAuthFile, basicAuthHeader } = require('../../../storages/engines/rqlite/src/auth.ts');
const { BundleEncryption, NodeKey, NodeCertLedger, CertRenewal, ClusterCA, certRenewHandler, cliOps, consumer, resolveContext, nodeCertRenewer, applyBundle, DnsRegistration } = require('business/src/bootstrap/index.ts');
const coreJoinBudget = require('../src/routes/coreJoinBudget.ts');

/* global initTests, initCore, coreRequest, assert, cuid */

const RQLITED_BIN = process.env.RQLITED_BIN || path.resolve(__dirname, '../../../bin-ext/rqlited');
const JOIN_PATH = '/system/admin/cores/join';
const CERT_PATH = '/system/admin/cores/cert';
const REFUSED = { error: { id: 'renewal-refused', message: 'renewal request refused' } };
const BOOT_TIMEOUT_MS = 30_000;
// The rqlite HTTP API credentials of the three nodes (required, as a `bin/init.js` install has them).
const AUTH = { username: 'pryv', password: crypto.randomBytes(18).toString('base64url'), enforce: true };
const AUTH_HEADER = basicAuthHeader(AUTH);

describe('[CJMT] join by certificate request on a real Raft cluster (rqlited over mutual TLS)', function () {
  this.timeout(180_000);

  let tmp, restoreConfig, db, ctx, holderId, caDir, tokensPath, caFile, ackUrlBase, ports, lscBefore, adminKey;
  const nodes = {}; // name -> { name, id, ports, files, tls, proc, logs, caUrl }
  const joinedIds = [];
  const removedRows = {}; // core id -> its core-info row before remove-core
  let holderRowAdded = false;

  before(async function () {
    requireRqlited(RQLITED_BIN, this, '[CJMT] join by certificate request on rqlited');
    execFileSync('openssl', ['version'], { stdio: 'ignore' });
    ports = portPlan();
    // A port already taken (an rqlited left by an aborted run) would answer for the node this suite starts.
    for (const port of Object.values(ports).flatMap((p) => [p.http, p.raft])) {
      if (await portTaken(port)) {
        throw new Error(`port ${port} is already in use (an rqlited left by an aborted run of this suite? pgrep -fl rqlited, then stop it by its pid; or set CLUSTER_JOIN_PORT_BASE)`);
      }
    }
    await initTests();
    await initCore();
    const config = await require('@pryv/boiler').getConfig();
    db = require('storages').platformDB;
    adminKey = config.get('auth:adminAccessKey');
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pryv-cjmt-'));
    caDir = path.join(tmp, 'ca');
    fs.mkdirSync(path.join(tmp, 'tokens'));
    tokensPath = path.join(tmp, 'tokens', 'tokens.json');
    holderId = config.get('core:id');
    lscBefore = await db.getDnsRecord('lsc');

    // The CA holder: its CA and its own node certificate, through the ledger.
    const init = await cliOps.initCaHolder({ caDir, tokensPath, tlsDir: path.join(tmp, 'a-tls'), coreId: holderId, ip: '127.0.0.1', writeConfig: false });
    caFile = init.tlsPaths.caFile;
    restoreConfig = injectTestConfigSnapshot({
      cluster: { ca: { path: caDir, nodeCertDays: 30 }, tokens: { path: tokensPath } },
      storages: { engines: { rqlite: { tls: { caFile } } } }
    });
    ctx = resolveContext.resolveContext(config, {});
    ackUrlBase = ctx.ackUrlBase;
    await coreJoinBudget.clear();

    nodes.a = startNode('a', holderId, { ...init.tlsPaths, verifyClient: true }, null);
    await waitForReady(nodes.a);
  });

  after(async function () {
    this.timeout(60_000);
    // The followers first: the leader's stop is then not held by a cluster that waits for it.
    for (const name of ['c', 'b', 'a']) if (nodes[name] != null) await stopProc(nodes[name].proc);
    if (restoreConfig != null) restoreConfig();
    if (db != null) {
      for (const id of joinedIds) {
        await DnsRegistration.unregisterNewCore({ platformDB: db, coreId: id, ip: null, evenIfJoined: true }).catch(() => {});
      }
      if (holderRowAdded) await DnsRegistration.unregisterNewCore({ platformDB: db, coreId: holderId, ip: '127.0.0.1', evenIfJoined: true }).catch(() => {});
      if (lscBefore != null) await db.setDnsRecord('lsc', lscBefore).catch(() => {});
      else await db.deleteDnsRecord('lsc').catch(() => {});
    }
    if (tmp != null) await coreJoinBudget.clear().catch(() => {});
    if (tmp != null) fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('[CJMT1] a core joins with a version 8 bundle: key generated on the joining side, no secret in the bundle; its rqlited replicates over mutual TLS with the issued certificate', async () => {
    const b = await joinCore('b');
    // The certificate the join wrote is the one served on b's Raft port.
    assert.equal(await served(b), fingerprintOf(b.files.certFile));
    const issued = new crypto.X509Certificate(fs.readFileSync(b.files.certFile));
    assert.equal(issued.subject, 'CN=' + b.id);
    assert.ok(issued.checkIssued(new crypto.X509Certificate(fs.readFileSync(caFile))), 'issued by the cluster CA');
    await waitForMembers(nodes.a, [holderId, b.id]);
    await exec(nodes.a, [['CREATE TABLE IF NOT EXISTS cjmt (k INTEGER PRIMARY KEY, v TEXT)'], ['INSERT INTO cjmt (v) VALUES (?)', 'from-a']]);
    assert.deepEqual(await localUntil(b, [['SELECT v FROM cjmt WHERE v = ?', 'from-a']], [['from-a']]), [['from-a']], 'replicated to b\'s own copy');
    await exec(b, [['INSERT INTO cjmt (v) VALUES (?)', 'from-b']]);
    assert.deepEqual(await query(nodes.a, [['SELECT v FROM cjmt WHERE v = ?', 'from-b']]), [['from-b']], 'a write through b reaches the leader');
    // Without the credentials, the HTTP API refuses (they are on in this cluster).
    const bare = await fetch(httpUrl(b) + '/db/query?level=none', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify([['SELECT 1']]) });
    assert.equal(bare.status, 401);
  });

  it('[CJMT2] a renewal through POST /system/admin/cores/cert is served by the running rqlited without a restart, and writes keep replicating', async () => {
    const b = nodes.b;
    b.saved.first = readPair(b.files);
    const pid = b.proc.pid;
    markKeyNotGeneratedHere(b);
    const leader = await findLeader();
    const writing = { on: true };
    let written = 0;
    let writeError = null;
    const writer = (async () => {
      while (writing.on) {
        await exec(leader, [['INSERT INTO cjmt (v) VALUES (?)', 'renewal-' + written]]);
        written++;
        await sleep(50);
      }
    })().catch((err) => { writeError = err; });
    const outcome = await nodeCertRenewer.renewOnce(renewDeps(b));
    await sleep(300);
    writing.on = false;
    await writer;
    assert.equal(writeError, null, 'every write during the renewal accepted: ' + writeError?.message);
    assert.equal(outcome.action, 'renewed', JSON.stringify(outcome) + '\n' + b.renewLog.join('\n'));
    assert.equal(outcome.locally, false);
    assert.notEqual(outcome.fingerprint, b.saved.first.fingerprint);
    assert.equal(await served(b), outcome.fingerprint, 'the renewed certificate is served');
    assert.ok(b.renewLog.some((l) => /rqlited serves the renewed certificate/.test(l)), b.renewLog.join('\n'));
    assert.equal(b.proc.pid, pid);
    assert.equal(b.proc.exitCode, null, 'no restart');
    assert.ok(written > 0);
    const rows = await localUntil(b, [['SELECT COUNT(*) FROM cjmt WHERE v LIKE \'renewal-%\'']], [[written]]);
    assert.equal(rows[0][0], written, 'every write made during the renewal reached b\'s own copy');
    // On the CA holder: the ledger records it as the child of the joined certificate.
    const entry = ledger().get(b.id).certs.find((c) => c.fingerprint === outcome.fingerprint);
    assert.equal(entry.parent, b.saved.first.fingerprint);
    b.saved.second = readPair(b.files);
    console.log(`      renewed, served by the same rqlited; ${written} writes during the renewal`);
  });

  it('[CJMT3] the same key asking again gets the same certificate; a second key for the renewed certificate (a fork) is refused, nothing signed', async () => {
    const b = nodes.b;
    await coreJoinBudget.clear();
    const again = await postCert(renewalFrom(b.saved.first, NodeKey.createRequestForKey({ coreId: b.id, keyPem: b.saved.second.keyPem }), b));
    assert.equal(again.status, 200, JSON.stringify(again.body));
    assert.equal(new crypto.X509Certificate(again.body.certPem).fingerprint256, b.saved.second.fingerprint, 'the certificate already issued');
    const before = ledger().get(b.id).certs.length;
    const fork = await postCert(renewalFrom(b.saved.first, NodeKey.createKeyAndRequest({ coreId: b.id }).csrPem, b));
    assert.equal(fork.status, 401);
    assert.deepEqual(fork.body, REFUSED);
    assert.equal(ledger().get(b.id).certs.length, before, 'nothing signed for the other key');
    assert.equal(await served(b), b.saved.second.fingerprint, 'the core itself unaffected');
  });

  it('[CJMT4] reissue-cert + request-cert give the core a new line of certificates, served at once; a renewal from the line it replaced is refused (superseded), the new line renews', async () => {
    const b = nodes.b;
    await coreJoinBudget.clear();
    const ticketPath = path.join(tmp, b.id + '-reissue.json');
    await cliOps.reissueCert({ platformDB: db, caDir, tokensPath, dnsDomain: null, ackUrlBase, coreId: b.id, outPath: ticketPath, trustedCaFile: caFile });
    const ticket = nodeCertRenewer.parseReissueTicket(fs.readFileSync(ticketPath, 'utf8'));
    const reissued = await nodeCertRenewer.requestCert({ ticket, files: b.files, coreId: b.id, httpPost: routed(JOIN_PATH), retryDelayMs: 0 });
    assert.equal(await waitForServed(b, reissued.fingerprint), reissued.fingerprint, 'the reissued certificate is served');

    const before = ledger().get(b.id).certs.length;
    const superseded = await postCert(renewalFrom(b.saved.second, NodeKey.createKeyAndRequest({ coreId: b.id }).csrPem, b));
    assert.equal(superseded.status, 401);
    assert.deepEqual(superseded.body, REFUSED);
    assert.equal(ledger().get(b.id).certs.length, before, 'nothing signed from the replaced line');

    markKeyNotGeneratedHere(b);
    const outcome = await nodeCertRenewer.renewOnce(renewDeps(b));
    assert.equal(outcome.action, 'renewed', JSON.stringify(outcome) + '\n' + b.renewLog.join('\n'));
    assert.equal(await served(b), outcome.fingerprint);
    assert.equal(ledger().get(b.id).certs.find((c) => c.fingerprint === outcome.fingerprint).parent, reissued.fingerprint);
    await exec(nodes.a, [['INSERT INTO cjmt (v) VALUES (?)', 'after-reissue']]);
    assert.deepEqual(await localUntil(b, [['SELECT v FROM cjmt WHERE v = ?', 'after-reissue']], [['after-reissue']]), [['after-reissue']]);
  });

  it('[CJMT5] remove-core of a non-voter on the CA holder while its rqlited is a follower: the removal reaches the leader (or the command says how to finish it)', async () => {
    const c = await joinCore('c', { nonVoter: true });
    await waitForMembers(nodes.a, [holderId, nodes.b.id, c.id]);
    assert.equal(await raftState(c), 'Follower');
    assert.equal(await votersOf(nodes.a), 2, 'c joined as a non-voter');
    assert.deepEqual(await localUntil(c, [['SELECT v FROM cjmt WHERE v = ?', 'after-reissue']], [['after-reissue']]), [['after-reissue']], 'replicated to the non-voter\'s own copy');
    await transferLeadership(nodes.b);
    assert.equal(await raftState(nodes.a), 'Follower');

    removedRows[c.id] = await db.getCoreInfo(c.id);
    assert.ok(removedRows[c.id] != null);
    const result = await removeCore(c.id);
    console.log(`      rqlited ${rqlitedVersion()}: remove-core of a non-voter on a follower, Raft step: ${JSON.stringify(result.raft)}`);
    if (result.raft.status === 'removed') {
      assert.equal(result.raft.wasVoter, false, JSON.stringify(result.raft));
      assert.equal(result.raft.wasLeader, false);
      assert.equal(result.complete, true);
    } else {
      // A follower that does not pass the removal on: what the command reports is the way to finish it.
      assert.equal(result.raft.status, 'failed', JSON.stringify(result.raft));
      assert.equal(result.raft.notForwarded, true);
      assert.equal(result.raft.leader, nodes.b.id);
      const line = cliOps.removeCoreReport(result).find((l) => /Raft/.test(l));
      assert.match(line, new RegExp(`DELETE /remove with the body \\{"id":"${c.id}"\\}`));
      const del = await fetch(httpUrl(nodes.b) + '/remove', { method: 'DELETE', headers: authHeaders({ 'content-type': 'application/json' }), body: JSON.stringify({ id: c.id }) });
      assert.equal(del.status, 200);
      const again = await removeCore(c.id);
      assert.equal(again.raft.status, 'absent');
      assert.equal(again.complete, true);
    }
    await waitForMembers(nodes.a, [holderId, nodes.b.id], { exact: true });
    assert.equal(await db.getCoreInfo(c.id), null, 'its core-info row removed');
    assert.ok(ledger().get(c.id).denied != null, 'denied in the ledger');
    // Its host is under control here: stopped, as the docs say (it would keep running outside the cluster).
    await stopProc(c.proc);
  });

  it('[CJMT6] remove-core of a voter on the CA holder while its rqlited is the leader: removed from Raft at once, rows gone, the cluster goes on', async () => {
    const b = nodes.b;
    await transferLeadership(nodes.a);
    removedRows[b.id] = await db.getCoreInfo(b.id);
    assert.ok(removedRows[b.id] != null);
    const result = await removeCore(b.id);
    assert.equal(result.raft.status, 'removed', JSON.stringify(result.raft));
    assert.equal(result.raft.wasVoter, true);
    assert.equal(result.raft.wasLeader, false);
    assert.equal(result.complete, true);
    assert.ok(result.certNotAfter > Date.now(), 'the report names the end of its certificate');
    await waitForMembers(nodes.a, [holderId], { exact: true });
    assert.equal(await db.getCoreInfo(b.id), null);
    await stopProc(b.proc);
    await exec(nodes.a, [['INSERT INTO cjmt (v) VALUES (?)', 'alone']]);
    assert.deepEqual(await query(nodes.a, [['SELECT v FROM cjmt WHERE v = ?', 'alone']]), [['alone']]);
  });

  it('[CJMT7] after the removal, the removed cores\' renewals are refused by the ledger\'s deny (their rows put back: no other check refuses them)', async () => {
    await coreJoinBudget.clear();
    const loggerProto = Object.getPrototypeOf(getLogger('routes:system'));
    const warn = loggerProto.warn;
    const warned = [];
    loggerProto.warn = function (message, ...rest) { warned.push(String(message)); return warn.call(this, message, ...rest); };
    try {
      for (const n of [nodes.b, nodes.c]) {
        // The row back: the refusal can only come from the ledger, not from "no core-info row".
        await db.setCoreInfo(n.id, removedRows[n.id]);
        const before = readPair(n.files).fingerprint;
        markKeyNotGeneratedHere(n);
        warned.length = 0;
        const outcome = await nodeCertRenewer.renewOnce(renewDeps(n));
        assert.equal(outcome.action, 'failed', JSON.stringify(outcome));
        assert.match(outcome.reason, /HTTP 401/);
        assert.equal(readPair(n.files).fingerprint, before, 'its certificate unchanged');
        const refusals = warned.filter((l) => l.includes(`cores/cert refused for coreId ${JSON.stringify(n.id)}`));
        assert.equal(refusals.length, 1, warned.join('\n'));
        assert.match(refusals[0], /: node certificate ledger: denied$/, refusals[0]);
      }
    } finally {
      loggerProto.warn = warn;
      for (const n of [nodes.b, nodes.c]) await db.deleteCoreInfo(n.id).catch(() => {});
      await coreJoinBudget.clear();
    }
  });

  it('[CJMT8] reissue-cert + request-cert for the CA holder itself (the rollback step): served at once by its rqlited, and it renews its new line itself', async () => {
    const a = nodes.a;
    await coreJoinBudget.clear();
    if (await db.getCoreInfo(holderId) == null) {
      await DnsRegistration.registerNewCore({ platformDB: db, coreId: holderId, ip: '127.0.0.1', url: null, hosting: null });
      holderRowAdded = true;
    }
    const first = readPair(a.files);
    const ticketPath = path.join(tmp, 'holder-reissue.json');
    await cliOps.reissueCert({ platformDB: db, caDir, tokensPath, dnsDomain: null, ackUrlBase, coreId: holderId, outPath: ticketPath, trustedCaFile: caFile });
    const ticket = nodeCertRenewer.parseReissueTicket(fs.readFileSync(ticketPath, 'utf8'));
    const reissued = await nodeCertRenewer.requestCert({ ticket, files: a.files, coreId: holderId, httpPost: routed(JOIN_PATH), retryDelayMs: 0 });
    assert.notEqual(reissued.fingerprint, first.fingerprint);
    assert.equal(await waitForServed(a, reissued.fingerprint), reissued.fingerprint, 'the reissued certificate is served');

    // Its own renewal, signed here through the ledger, descends from the reissued certificate.
    markKeyNotGeneratedHere(a);
    const ca = new ClusterCA({ dir: caDir });
    const outcome = await nodeCertRenewer.renewOnce({
      ...renewDeps(a),
      isCaHolder: () => true,
      signLocally: ({ current, csrPem, keyHash, now }) => certRenewHandler.issueRenewal({ ca, ledger: ledger(), coreId: holderId, current, csrPem, keyHash, nodeCertDays: 30, now })
    });
    assert.equal(outcome.action, 'renewed', JSON.stringify(outcome) + '\n' + a.renewLog.join('\n'));
    assert.equal(outcome.locally, true);
    assert.equal(await served(a), outcome.fingerprint);
    assert.equal(ledger().get(holderId).certs.find((c) => c.fingerprint === outcome.fingerprint).parent, reissued.fingerprint);
    await exec(a, [['INSERT INTO cjmt (v) VALUES (?)', 'holder-reissued']]);
    assert.deepEqual(await query(a, [['SELECT v FROM cjmt WHERE v = ?', 'holder-reissued']]), [['holder-reissued']]);
  });

  // --- suite helpers ---

  function ledger () {
    return new NodeCertLedger({ path: NodeCertLedger.pathFor(tokensPath) });
  }

  /** new-core on the CA holder, consume on the joining side, then its rqlited on the files the join wrote. */
  async function joinCore (name, { nonVoter = false } = {}) {
    const id = 'cjmt-' + name + '-' + cuid().slice(-6).toLowerCase();
    joinedIds.push(id);
    const issued = await cliOps.newCore({
      platformDB: db,
      caDir,
      tokensPath,
      dnsDomain: null,
      ackUrlBase,
      secrets: ctx.secrets,
      rqlite: { raftPort: ports[name].raft, httpPort: ports[name].http, joinAddresses: ['127.0.0.1:' + ports.a.raft] },
      coreId: id,
      ip: '127.0.0.1',
      outPath: path.join(tmp, id + '.age'),
      trustedCaFile: caFile
    });
    const bundle = BundleEncryption.decrypt(fs.readFileSync(issued.outPath, 'utf8'), issued.passphrase);
    assert.equal(bundle.version, 8);
    assert.equal(bundle.platformSecrets, undefined, 'no secret in the bundle');
    assert.equal(bundle.node.keyPem, undefined, 'no key in the bundle');
    assert.equal(bundle.node.certPem, undefined);
    // No platform secret's value anywhere in it (every string of 8 characters or more given to new-core).
    const text = JSON.stringify(bundle);
    const secrets = stringsOf(ctx.secrets).filter((s) => s.length >= 8);
    assert.ok(secrets.includes(adminKey), 'the platform secrets given to new-core are walked');
    assert.equal(secrets.filter((s) => text.includes(s)).length, 0, 'no platform secret in the bundle');

    const result = await consumer.consume({
      bundlePath: issued.outPath,
      passphrase: issued.passphrase,
      configDir: path.join(tmp, id + '-config'),
      tlsDir: path.join(tmp, id + '-tls'),
      httpClient: routed(JOIN_PATH),
      clockSkewSeconds: 0,
      joinRetryDelayMs: 0,
      log: () => {}
    });
    assert.equal(result.coreId, id);
    const written = yaml.load(fs.readFileSync(result.configPath, 'utf8'));
    assert.equal(written.auth.adminAccessKey, adminKey, 'the secrets came with the grant');
    const tls = written.storages.engines.rqlite.tls;
    const node = startNode(name, id, tls, ['127.0.0.1:' + ports.a.raft], { nonVoter });
    node.files = nodeCertRenewer.bootstrapLayout(tls);
    assert.ok(node.files != null, 'the join wrote the bootstrap layout');
    node.caUrl = written.cluster.ca.url;
    assert.ok(nodeCertRenewer.renewalCaHosts(getConfigUnsafe(true)).includes(CertRenewal.caHostOf(node.caUrl)), 'the CA holder URL of the grant is one it signs renewals for');
    const key = fs.readFileSync(node.files.keyFile, 'utf8');
    assert.equal(NodeKey.certMatchesKey(fs.readFileSync(node.files.certFile, 'utf8'), key), true, 'its own key');
    await waitForReady(node);
    return node;
  }

  function startNode (name, id, tls, joinAddresses, { nonVoter = false } = {}) {
    const dir = path.join(tmp, name + '-data');
    fs.mkdirSync(dir, { recursive: true });
    // The credentials file as the core writes it (a sibling of the data directory, 0600).
    const authFile = authFilePath(dir);
    writeAuthFile(authFile, AUTH);
    const args = buildArgs({
      coreId: id,
      dataDir: dir,
      httpPort: ports[name].http,
      raftPort: ports[name].raft,
      coreIp: '127.0.0.1',
      joinAddresses,
      nonVoter,
      auth: AUTH,
      authFile,
      tls: { caFile: tls.caFile, certFile: tls.certFile, keyFile: tls.keyFile, verifyClient: tls.verifyClient === true }
    });
    const node = { name, id, ports: ports[name], args, logs: [], renewLog: [], saved: {}, files: nodeCertRenewer.bootstrapLayout(tls), spawnError: null };
    const proc = spawn(RQLITED_BIN, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    const push = (d) => { for (const l of d.toString().split('\n')) if (l.trim() !== '') node.logs.push(`[${name}] ${l}`); };
    proc.stdout.on('data', push);
    proc.stderr.on('data', push);
    proc.on('error', (err) => { node.spawnError = err; node.logs.push(`[${name}] spawn: ${err.message}`); });
    node.proc = proc;
    nodes[name] = node;
    return node;
  }

  function renewDeps (node) {
    node.renewLog.length = 0;
    const line = (m) => node.renewLog.push(m);
    return {
      coreId: node.id,
      files: node.files,
      isCaHolder: () => false,
      signLocally: () => { throw new Error('not the CA holder'); },
      resolveCaUrls: async () => [node.caUrl],
      httpPost: routed(CERT_PATH),
      probe: ({ certPem, keyPem }) => nodeCertRenewer.probeServedCert({ hosts: ['127.0.0.1'], port: node.ports.raft, certPem, keyPem }),
      probeWaitMs: 200,
      log: line,
      warn: line,
      error: line
    };
  }

  /** A renewal request presenting `pair` (an earlier certificate and its key) for `csrPem`. */
  function renewalFrom (pair, csrPem, node) {
    return CertRenewal.createRenewalRequest({ coreId: node.id, certPem: pair.certPem, keyPem: pair.keyPem, csrPem, caUrl: node.caUrl });
  }

  function postCert (body) {
    return coreRequest.post(CERT_PATH).send(body);
  }

  function removeCore (coreId) {
    return cliOps.removeCore({ platformDB: db, caDir, tokensPath, coreId, ownCoreId: holderId, trustedCaFile: caFile, rqliteBaseUrl: httpUrl(nodes.a), authHeader: AUTH_HEADER });
  }

  async function findLeader () {
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      for (const n of Object.values(nodes)) {
        if (isRunning(n.proc) && await raftState(n) === 'Leader') return n;
      }
      await sleep(200);
    }
    throw new Error('no leader');
  }

  /** Leadership moved to `target`, asked of the current leader's rqlite. */
  async function transferLeadership (target) {
    const leader = await findLeader();
    if (leader === target) return;
    const res = await fetch(httpUrl(leader) + '/leader', { method: 'POST', headers: authHeaders({ 'content-type': 'application/json' }), body: JSON.stringify({ id: target.id }) });
    assert.equal(res.status, 200, 'POST /leader: ' + await res.text());
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      if (await raftState(target) === 'Leader') return;
      await sleep(200);
    }
    throw new Error(`${target.name} not leader after the transfer`);
  }

  /** Ready, or throws at once when the process is gone (a bad argument, a certificate refused, a port taken). */
  async function waitForReady (node) {
    const start = Date.now();
    while (Date.now() - start < BOOT_TIMEOUT_MS) {
      if (!isRunning(node.proc) || node.spawnError != null) {
        await sleep(100); // the last output lines
        throw new Error(`rqlited ${node.name} exited before it was ready (${node.spawnError?.message ?? `exit ${node.proc.exitCode}, signal ${node.proc.signalCode}`}):\n` +
          node.logs.slice(-30).join('\n'));
      }
      try {
        if ((await fetch(httpUrl(node) + '/readyz')).ok) return;
      } catch { /* not up yet */ }
      await sleep(200);
    }
    console.log(Object.values(nodes).flatMap((n) => n.logs.slice(-20)).join('\n'));
    throw new Error(`rqlited ${node.name} not ready within ${BOOT_TIMEOUT_MS} ms`);
  }

  async function waitForServed (node, fp) {
    const deadline = Date.now() + 5000;
    let last = null;
    while (Date.now() < deadline) {
      last = await served(node);
      if (last === fp) return last;
      await sleep(50);
    }
    return last;
  }
});

// --- helpers ---

function portPlan () {
  let base = Number(process.env.CLUSTER_JOIN_PORT_BASE || 0);
  if (!base) {
    const url = getConfigUnsafe(true).get('storages:engines:rqlite:url') || 'http://localhost:4001';
    base = 14021 + (Number(new URL(url).port || 4001) - 4001);
  }
  return {
    a: { http: base, raft: base + 1 },
    b: { http: base + 2, raft: base + 3 },
    c: { http: base + 4, raft: base + 5 }
  };
}

/** The joining core's HTTP client, routed to this test's core in process (the real route). */
function routed (expectedPath) {
  return async (url, payload) => {
    const u = new URL(url);
    assert.equal(u.pathname, expectedPath);
    const res = await coreRequest.post(u.pathname).send(payload);
    return { statusCode: res.status, body: res.body };
  };
}

/** The next run renews: the key is recorded as not generated on this core (a core joined by an earlier release). */
function markKeyNotGeneratedHere (node) {
  const record = applyBundle.readRenewals(node.files.tlsDir);
  const chain = record != null && !('problem' in record) ? record.chain : [];
  fs.writeFileSync(path.join(node.files.tlsDir, 'renewals.json'), applyBundle.renewalsText({ keyGeneratedHere: false, chain }));
}

function readPair (files) {
  const certPem = fs.readFileSync(files.certFile, 'utf8');
  return { certPem, keyPem: fs.readFileSync(files.keyFile, 'utf8'), fingerprint: new crypto.X509Certificate(certPem).fingerprint256 };
}

function fingerprintOf (certFile) {
  return new crypto.X509Certificate(fs.readFileSync(certFile)).fingerprint256;
}

/** The fingerprint served on the node's Raft port (its own pair as client certificate). */
function served (node) {
  const pair = readPair(node.files);
  return nodeCertRenewer.probeServedCert({ hosts: ['127.0.0.1'], port: node.ports.raft, certPem: pair.certPem, keyPem: pair.keyPem });
}

async function raftState (node) {
  try {
    return (await (await fetch(httpUrl(node) + '/status', { headers: authHeaders() })).json())?.store?.raft?.state ?? null;
  } catch {
    return null;
  }
}

/** The number of voters `node`'s /nodes lists. */
async function votersOf (node) {
  const res = await fetch(httpUrl(node) + '/nodes?nonvoters', { headers: authHeaders() });
  assert.equal(res.status, 200);
  return Object.values(await res.json()).filter((n) => n.voter === true).length;
}

/** Wait until `node`'s /nodes lists `ids` (exactly, with `exact`), each reachable. */
async function waitForMembers (node, ids, { exact = false, timeoutMs = 30_000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(httpUrl(node) + '/nodes?nonvoters', { headers: authHeaders() });
      if (res.ok) {
        last = await res.json();
        const listed = Object.keys(last);
        const all = ids.every((id) => listed.includes(id) && last[id].reachable === true);
        if (all && (!exact || listed.length === ids.length)) return;
      }
    } catch { /* not up yet */ }
    await sleep(300);
  }
  throw new Error(`/nodes of ${node.name} never listed ${ids.join(', ')}${exact ? ' only' : ''}; last: ${JSON.stringify(last)}`);
}

function httpUrl (node) {
  return `http://127.0.0.1:${node.ports.http}`;
}

/** Request headers with the cluster's rqlite credentials. */
function authHeaders (extra = {}) {
  return { ...extra, authorization: AUTH_HEADER };
}

async function exec (node, statements) {
  const res = await fetch(httpUrl(node) + '/db/execute', { method: 'POST', headers: authHeaders({ 'Content-Type': 'application/json' }), body: JSON.stringify(statements) });
  const body = await res.json();
  assert.equal(res.status, 200, JSON.stringify(body));
  assert.ok(!body.results.some((r) => r.error), JSON.stringify(body));
}

/** A read at `level` (`strong`: through the leader; `none`: this node's own copy, never passed to the leader). */
async function query (node, statements, level = 'strong') {
  const res = await fetch(httpUrl(node) + '/db/query?level=' + level, { method: 'POST', headers: authHeaders({ 'Content-Type': 'application/json' }), body: JSON.stringify(statements) });
  const body = await res.json();
  assert.equal(res.status, 200, JSON.stringify(body));
  assert.ok(body.results[0].error == null, JSON.stringify(body));
  return body.results[0].values || [];
}

/**
 * `node`'s own copy (`level=none`), read until it answers `expected` or 10 s
 * passed (a statement may fail meanwhile: the table not replicated yet); the
 * last answer, or the last error's text.
 */
async function localUntil (node, statements, expected, { timeoutMs = 10_000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    let last;
    try {
      last = await query(node, statements, 'none');
    } catch (err) {
      last = err.message;
    }
    if (isDeepStrictEqual(last, expected) || Date.now() > deadline) return last;
    await sleep(100);
  }
}

/** Whether something listens on 127.0.0.1:`port`. */
function portTaken (port) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    socket.once('connect', () => { socket.destroy(); resolve(true); });
    socket.once('error', () => resolve(false));
  });
}

function isRunning (proc) {
  return proc != null && proc.exitCode == null && proc.signalCode == null;
}

/** Every string in `value` (objects and arrays walked). */
function stringsOf (value) {
  if (typeof value === 'string') return [value];
  if (value != null && typeof value === 'object') return Object.values(value).flatMap(stringsOf);
  return [];
}

function rqlitedVersion () {
  const out = spawnSync(RQLITED_BIN, ['-version'], { encoding: 'utf8' });
  return (String(out.stdout) + String(out.stderr)).match(/v\d+\.\d+\.\d+/)?.[0] ?? 'unknown';
}

async function stopProc (proc) {
  if (!isRunning(proc)) return;
  await new Promise((resolve) => {
    proc.once('exit', () => resolve());
    proc.kill('SIGTERM');
    setTimeout(() => { if (proc.exitCode == null) proc.kill('SIGKILL'); }, 5000).unref();
  });
}

function sleep (ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
