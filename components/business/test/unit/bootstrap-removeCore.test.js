/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
/**
 * [RMCORE] `bin/bootstrap.js remove-core` (cliOps.removeCore) on a CA holder
 * in a temp directory, with a fake platform store and a fake rqlite HTTP API:
 * each step (ledger deny, tokens revoked and closed, Raft removal, rows and
 * DNS entries removed even for a joined core), each refusal before anything
 * is done, a second run, a core never seen, the Raft leader unreachable; then
 * what the CA holder refuses the removed core (renewal, reissue, its join
 * answered again) and a later new join, which lifts the removal.
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync, execFileSync } = require('node:child_process');

const cliOps = require('../../src/bootstrap/cliOps.ts');
const ClusterCA = require('../../src/bootstrap/ClusterCA.ts').default;
const TokenStore = require('../../src/bootstrap/TokenStore.ts').default;
const NodeCertLedger = require('../../src/bootstrap/NodeCertLedger.ts').default;
const NodeKey = require('../../src/bootstrap/NodeKey.ts');
const JoinGrant = require('../../src/bootstrap/JoinGrant.ts');
const joinHandler = require('../../src/bootstrap/joinHandler.ts');
const { issueRenewal } = require('../../src/bootstrap/certRenewHandler.ts');
const DnsRegistration = require('../../src/bootstrap/DnsRegistration.ts');

const RQLITE = 'http://127.0.0.1:4001';
const DAY = 24 * 60 * 60 * 1000;
const SECRETS = { auth: { adminAccessKey: 'rm-admin-key-0123456789abcdef', filesReadTokenSecret: 'rm-files-secret-0123456789' } };

function fakeDB ({ cores = {}, dns = {}, userCores = [] } = {}) {
  const coreInfos = new Map(Object.entries(cores));
  const records = new Map(Object.entries(dns));
  const calls = [];
  return {
    async setCoreInfo (id, info) { calls.push('setCoreInfo ' + id); coreInfos.set(id, info); },
    async getCoreInfo (id) { return coreInfos.get(id) ?? null; },
    async deleteCoreInfo (id) { calls.push('deleteCoreInfo ' + id); coreInfos.delete(id); },
    async getAllCoreInfos () { return [...coreInfos.values()]; },
    async setDnsRecord (sub, rec) { calls.push('setDnsRecord ' + sub); records.set(sub, rec); },
    async getDnsRecord (sub) { return records.get(sub) ?? null; },
    async deleteDnsRecord (sub) { calls.push('deleteDnsRecord ' + sub); records.delete(sub); },
    async getAllUserCores () { return userCores; },
    _coreInfos: coreInfos,
    _dns: records,
    _calls: calls
  };
}

/** A fake rqlite HTTP API of this core: `/nodes` from `nodes` (removed ones leave it), `/remove`. */
function fakeRqlite (nodes, { removeStatus = 200, unreachable = false } = {}) {
  const calls = [];
  const fetchImpl = async (url, opts = {}) => {
    calls.push({ url, method: opts.method ?? 'GET', body: opts.body ?? null, authorization: opts.headers?.authorization });
    if (unreachable) throw new TypeError('fetch failed (connect ECONNREFUSED 127.0.0.1:4001)');
    if (url.startsWith(RQLITE + '/nodes')) return { ok: true, status: 200, json: async () => JSON.parse(JSON.stringify(nodes)) };
    if (url === RQLITE + '/remove') {
      if (removeStatus !== 200) return { ok: false, status: removeStatus, json: async () => ({}) };
      delete nodes[JSON.parse(opts.body).id];
      return { ok: true, status: 200, json: async () => ({}) };
    }
    throw new Error('unexpected url ' + url);
  };
  return { fetchImpl, calls, removes: () => calls.filter((c) => c.url.endsWith('/remove')).map((c) => JSON.parse(c.body)) };
}

describe('[RMCORE] remove-core', function () {
  this.timeout(60_000);

  let tmp, caDir, tokensPath, ca, tokenStore, ledger, now;
  // openssl is slow: one key and request for core-b, a second one.
  let keyPem, csrPem, otherKeyPem, otherCsrPem;

  before(function () {
    try { execFileSync('openssl', ['version'], { stdio: 'ignore' }); } catch {
      console.log('  skipping: openssl not available');
      this.skip();
    }
    ({ keyPem, csrPem } = NodeKey.createKeyAndRequest({ coreId: 'core-b' }));
    ({ keyPem: otherKeyPem, csrPem: otherCsrPem } = NodeKey.createKeyAndRequest({ coreId: 'core-b' }));
  });

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pryv-rmcore-'));
    caDir = path.join(tmp, 'ca');
    ca = new ClusterCA({ dir: caDir });
    ca.ensure();
    tokensPath = path.join(tmp, 'tokens.json');
    tokenStore = new TokenStore({ path: tokensPath });
    ledger = new NodeCertLedger({ path: NodeCertLedger.pathFor(tokensPath) });
    now = Date.now();
  });

  afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

  /** A core that joined: its row, its DNS entries, a used join token, a certificate in the ledger. */
  function joinedCore () {
    const db = fakeDB({
      cores: {
        'core-a': { id: 'core-a', ip: '203.0.113.1', available: true, release: '2.0.0' },
        'core-b': { id: 'core-b', ip: '203.0.113.7', available: true, release: '2.0.0', nodeCertNotAfter: now + 20 * DAY }
      },
      dns: { 'core-b': { a: ['203.0.113.7'] }, lsc: { a: ['203.0.113.1', '203.0.113.7'] } }
    });
    const used = tokenStore.mintJoin({ coreId: 'core-b', san: { ip: '203.0.113.7', hostname: null } });
    assert.deepEqual(tokenStore.consumeJoin(used.tokenId, { requestHash: 'a'.repeat(64) }), { ok: true, replay: false });
    const issued = ledger.issue({ coreId: 'core-b', kind: 'join', parent: null, keyHash: NodeKey.checkRequest(csrPem, { coreId: 'core-b' }).keyHash },
      () => ca.signCsr({ csrPem, coreId: 'core-b', ip: '203.0.113.7', hostname: null, days: 30 }));
    assert.equal(issued.ok, true);
    const rqlite = fakeRqlite({
      'core-a': { voter: true, reachable: true },
      'core-b': { voter: true, reachable: false },
      'core-c': { voter: true, reachable: true },
      'core-d': { voter: true, reachable: true }
    });
    return { db, used, cert: issued.cert, rqlite };
  }

  function remove (db, rqlite, extra = {}) {
    return cliOps.removeCore({ platformDB: db, caDir, tokensPath, coreId: 'core-b', ownCoreId: 'core-a', rqliteBaseUrl: RQLITE, fetchImpl: rqlite.fetchImpl, now, ...extra });
  }

  it('[RMCR1] a joined core: denied in the ledger, its tokens revoked or closed, removed from Raft, its row and DNS entries removed; recorded and reported', async () => {
    const { db, used, cert, rqlite } = joinedCore();
    const unused = tokenStore.mintJoin({ coreId: 'core-b' });
    const reissue = tokenStore.mintJoin({ coreId: 'core-b', kind: 'reissue' });
    const otherCore = tokenStore.mintJoin({ coreId: 'core-e' });

    const result = await remove(db, rqlite, { authHeader: 'Basic xyz' });
    assert.equal(result.complete, true);
    assert.equal(result.found, true);
    assert.equal(result.joined, true);
    assert.equal(result.alreadyRemoved, false);
    // 1. ledger
    assert.deepEqual(ledger.get('core-b').denied, { at: now });
    assert.equal(result.deniedAt, now);
    // 2. tokens: unused (both kinds) revoked, the used one closed, another core's untouched
    assert.equal(tokenStore.getJoin(unused.tokenId), null);
    assert.equal(tokenStore.getJoin(reissue.tokenId), null);
    assert.notEqual(tokenStore.getJoin(otherCore.tokenId), null);
    const closed = tokenStore.getJoin(used.tokenId);
    assert.equal(closed.closedAt, now);
    assert.equal(closed.macKey, '');
    assert.equal(closed.sealKey, '');
    assert.equal(closed.answers, 4);
    assert.deepEqual(result.tokens, { revoked: 2, closed: 1, alreadyClosed: 0, used: 1 });
    assert.deepEqual(tokenStore.consumeJoin(used.tokenId, { requestHash: 'a'.repeat(64), now }), { ok: false, reason: 'closed' }, 'its own request is not answered again');
    assert.equal(tokenStore.releaseJoin(used.tokenId, { requestHash: 'a'.repeat(64), replay: false }), false, 'a closed entry is never reopened');
    // 3. Raft, through this core's rqlite, with its credentials
    assert.deepEqual(rqlite.removes(), [{ id: 'core-b' }]);
    assert.ok(rqlite.calls.every((c) => c.url.startsWith(RQLITE) && c.authorization === 'Basic xyz'));
    assert.deepEqual(result.raft, { status: 'removed', wasVoter: true, votersAfter: 3 });
    // 4. rows and DNS, although it joined and is available; the other core's IP stays in lsc
    assert.equal(db._coreInfos.has('core-b'), false);
    assert.equal(db._coreInfos.has('core-a'), true);
    assert.equal(db._dns.has('core-b'), false);
    assert.deepEqual(db._dns.get('lsc'), { a: ['203.0.113.1'] });
    assert.deepEqual(result.rows, { status: 'done', coreInfoDeleted: true, perCoreDeleted: true, ips: ['203.0.113.7'], lscIpsAfter: ['203.0.113.1'] });
    // what it still holds
    assert.equal(result.certNotAfter, now + 20 * DAY > cert.notAfter ? now + 20 * DAY : cert.notAfter);
    assert.deepEqual(result.certs.map((c) => c.fingerprint), [cert.fingerprint]);

    const record = cliOps.removeCoreRecord(result);
    assert.deepEqual(record.target, { coreId: 'core-b' });
    assert.deepEqual(record.result, {
      deniedAt: now,
      alreadyRemoved: false,
      tokensRevoked: 2,
      joinTokensClosed: 1,
      raft: 'removed',
      rows: { coreInfoDeleted: true, perCoreDeleted: true },
      certNotAfter: result.certNotAfter,
      certFingerprints: [cert.fingerprint]
    });
    assert.ok(!JSON.stringify(record).includes('203.0.113'), 'no address in the record');
    assert.ok(!JSON.stringify(record).includes(used.token), 'no token in the record');

    const report = cliOps.removeCoreReport(result).join('\n');
    assert.match(report, /denied from now on/);
    assert.match(report, /1 used closed/);
    assert.match(report, /Raft {9}: removed \(a voter; 3 voter\(s\) left\)/);
    assert.match(report, /received the platform secrets[\s\S]*rotate them/);
    assert.ok(report.includes(new Date(result.certNotAfter).toISOString()), report);
    assert.match(report, /platform-config\.js core prune core-b/);
  });

  it('[RMCR2] idempotent: a second run keeps the first deny, finds the tokens closed, nothing in Raft nor in the rows; a core never seen is denied with a clear message', async () => {
    const { db, rqlite } = joinedCore();
    const first = await remove(db, rqlite);
    const second = await remove(db, rqlite, { now: now + 1000 });
    assert.equal(second.complete, true);
    assert.equal(second.alreadyRemoved, true);
    assert.equal(second.deniedAt, first.deniedAt, 'the date of the first removal');
    assert.deepEqual(second.tokens, { revoked: 0, closed: 0, alreadyClosed: 1, used: 1 });
    assert.deepEqual(second.raft, { status: 'absent' });
    assert.deepEqual(second.rows, { status: 'done', coreInfoDeleted: false, perCoreDeleted: false, ips: [], lscIpsAfter: ['203.0.113.1'] });
    assert.equal(rqlite.removes().length, 1, 'one Raft removal in all');
    const report = cliOps.removeCoreReport(second).join('\n');
    assert.match(report, /denied since/);
    assert.match(report, /not in the Raft configuration/);
    assert.match(report, /no IP known: pass --ip/);

    const never = await cliOps.removeCore({ platformDB: fakeDB(), caDir, tokensPath, coreId: 'core-z', rqliteBaseUrl: RQLITE, fetchImpl: fakeRqlite({}).fetchImpl, now });
    assert.equal(never.found, false);
    assert.equal(never.complete, true);
    assert.deepEqual(ledger.get('core-z').denied, { at: now });
    const lines = cliOps.removeCoreReport(never);
    assert.match(lines[0], /Core "core-z" was not found/);
    assert.ok(!lines.join('\n').includes('platform secrets'), 'nothing to rotate for a core never seen');
    const again = await cliOps.removeCore({ platformDB: fakeDB(), caDir, tokensPath, coreId: 'core-z', rqliteBaseUrl: RQLITE, fetchImpl: fakeRqlite({}).fetchImpl, now });
    assert.match(cliOps.removeCoreReport(again)[0], /was removed already/);
  });

  it('[RMCR3] refused before anything is done: a malformed id, this core, an invalid --ip, a core that does not hold the CA, accounts still assigned (unless --force)', async () => {
    const { db, used, rqlite } = joinedCore();
    const snapshot = () => JSON.stringify({ tokens: fs.readFileSync(tokensPath, 'utf8'), ledger: fs.readFileSync(ledger.path, 'utf8'), rows: [...db._coreInfos], dns: [...db._dns] });
    const before = snapshot();
    const cases = [
      [{ coreId: 'Core_B' }, /remove-core: /],
      [{ coreId: 'core-a' }, /"core-a" is this core/],
      [{ ip: 'not-an-ip' }, /is not an IP address/],
      [{ caDir: path.join(tmp, 'no-ca') }, /does not hold the cluster CA/]
    ];
    for (const [extra, message] of cases) {
      await assert.rejects(remove(db, rqlite, extra), message, JSON.stringify(extra));
    }
    const withAccounts = fakeDB({ cores: Object.fromEntries(db._coreInfos), dns: Object.fromEntries(db._dns), userCores: [{ username: 'alice', coreId: 'core-b' }, { username: 'bob', coreId: 'core-a' }] });
    await assert.rejects(remove(withAccounts, rqlite), /1 account\(s\) are assigned to core "core-b"[\s\S]*--force/);
    assert.equal(snapshot(), before, 'nothing written');
    assert.equal(rqlite.calls.length, 0, 'rqlite never called');
    assert.equal(withAccounts._calls.length, 0);

    const forced = await remove(withAccounts, rqlite, { force: true });
    assert.equal(forced.accounts, 1);
    assert.equal(cliOps.removeCoreRecord(forced).result.accountsAssigned, 1);
    assert.match(cliOps.removeCoreReport(forced).join('\n'), /1 still assigned to "core-b" \(removed with --force\)/);
    assert.equal(tokenStore.getJoin(used.tokenId).closedAt, now);
  });

  it('[RMCR4] the Raft step not done (rqlite or the leader unreachable, credentials refused): the local steps are done, the report says how to retry; a second run completes it', async () => {
    const { db, used } = joinedCore();
    const nodes = { 'core-a': { voter: true }, 'core-b': { voter: false } };
    const down = fakeRqlite(nodes, { unreachable: true });
    const result = await remove(db, down);
    assert.equal(result.complete, false);
    assert.equal(result.raft.status, 'failed');
    assert.match(result.raft.error, /ECONNREFUSED/);
    assert.deepEqual(ledger.get('core-b').denied, { at: now }, 'denied all the same');
    assert.equal(tokenStore.getJoin(used.tokenId).closedAt, now, 'tokens closed all the same');
    assert.equal(db._coreInfos.has('core-b'), false, 'rows removed all the same');
    assert.equal(cliOps.removeCoreRecord(result).result.raft, 'failed');
    assert.match(cliOps.removeCoreReport(result).join('\n'), /Raft {9}: NOT DONE \(.*ECONNREFUSED.*\)\. .*run again: node bin\/bootstrap\.js remove-core core-b/);

    const leaderGone = fakeRqlite(nodes, { removeStatus: 503 });
    const r2 = await remove(db, leaderGone);
    assert.deepEqual(r2.raft, { status: 'failed', error: `${RQLITE}/remove: HTTP 503 (the leader may be unreachable)` });
    const refused = await cliOps.removeRaftNode({ rqliteBaseUrl: RQLITE, coreId: 'core-b', fetchImpl: async () => ({ ok: false, status: 401, json: async () => ({}) }) });
    assert.match(refused.error, /HTTP 401.*set storages\.engines\.rqlite\.auth/);

    const up = fakeRqlite(nodes);
    const r3 = await remove(db, up);
    assert.equal(r3.complete, true);
    assert.deepEqual(r3.raft, { status: 'removed', wasVoter: false, votersAfter: 1 });
    // The list form of /nodes is read too.
    const list = await cliOps.removeRaftNode({ rqliteBaseUrl: RQLITE, coreId: 'core-x', fetchImpl: fakeRqlite({}).fetchImpl });
    assert.deepEqual(list, { status: 'absent' });
    const listForm = async (url, opts) => url.includes('/nodes')
      ? { ok: true, status: 200, json: async () => ({ nodes: [{ id: 'core-a', voter: true }, { id: 'core-x', voter: true }, { id: 'core-y', voter: true }] }) }
      : { ok: true, status: 200, json: async () => ({}) };
    assert.deepEqual(await cliOps.removeRaftNode({ rqliteBaseUrl: RQLITE, coreId: 'core-x', fetchImpl: listForm }), { status: 'removed', wasVoter: true, votersAfter: 2 });
    const twoLeft = cliOps.removeCoreReport({ ...r3, raft: { status: 'removed', wasVoter: true, votersAfter: 2 } }).join('\n');
    assert.match(twoLeft, /two voters left/);
  });

  it('[RMCR5] once removed, the CA holder signs nothing for it: no renewal, no reissue, its join request not answered again (the token closed before the MAC is checked)', async () => {
    const { db, rqlite, cert } = joinedCore();
    // Its join, through the real handler: answered, and a retry of the same request answered too.
    const joinDb = fakeDB({ cores: { 'core-b': { id: 'core-b', available: false } } });
    const logs = [];
    const handle = joinHandler.makeHandler({
      tokenStore,
      platformDB: joinDb,
      ca,
      ledger,
      caProblem: () => null,
      grantContext: () => ({ platformSecrets: SECRETS, nodeCertDays: 30, caUrl: 'https://core-a.example.com', rqlite: { raftPort: 4002, httpPort: 4001, joinAddresses: null } }),
      log: (m) => logs.push(m)
    });
    const minted = tokenStore.mintJoin({ coreId: 'core-b', san: { ip: '203.0.113.7', hostname: null } });
    const joiner = JoinGrant.createJoinRequest({ token: minted.token, coreId: 'core-b', csrPem: otherCsrPem });
    assert.equal((await handle({ body: joiner.request })).statusCode, 200);
    assert.equal((await handle({ body: joiner.request })).statusCode, 200, 'the retry of a lost answer');

    await remove(db, rqlite);

    const replay = await handle({ body: joiner.request });
    assert.equal(replay.statusCode, 401);
    assert.match(logs.pop(), /token closed \(the core was removed from the cluster\)/);
    // A request MACed with the blanked (empty) key is refused all the same.
    const emptyKeyMac = crypto.createHmac('sha256', Buffer.alloc(0)).update(JoinGrant.macInput({
      tokenId: joiner.request.tokenId, coreId: 'core-b', csrDer: JoinGrant.requestDer(joiner.request.csrPem), ephPub: joiner.request.ephPub, ts: joiner.request.ts, nonce: joiner.request.nonce
    })).digest('base64url');
    const forged = await handle({ body: { ...joiner.request, mac: emptyKeyMac } });
    assert.equal(forged.statusCode, 401);
    assert.match(logs.pop(), /token closed \(the core was removed from the cluster\)/, 'refused before any MAC is computed with the blank key');

    // A renewal of the certificate it holds: denied by the ledger.
    const keyHash = NodeKey.checkRequest(otherCsrPem, { coreId: 'core-b' }).keyHash;
    const renewal = issueRenewal({ ca, ledger, coreId: 'core-b', current: new crypto.X509Certificate(cert.certPem), csrPem: otherCsrPem, keyHash, nodeCertDays: 30, now });
    assert.deepEqual(renewal, { ok: false, reason: 'denied' });
    // A reissue: refused (its row is gone; with a row, the deny refuses it).
    const reissueDb = fakeDB({ cores: { 'core-b': { id: 'core-b', ip: '203.0.113.7' } } });
    await assert.rejects(cliOps.reissueCert({ platformDB: reissueDb, caDir, tokensPath, ackUrlBase: 'https://core-a.example.com', coreId: 'core-b', outPath: path.join(tmp, 'r.json') }),
      /was removed from the cluster/);
    assert.equal(fs.existsSync(path.join(tmp, 'r.json')), false);
    assert.ok(keyPem && otherKeyPem);
  });

  it('[RMCR6] a later new-core for the same id adds it again: new-core says it was removed; its join lifts the removal, logged and reported to the route', async () => {
    const { db, rqlite } = joinedCore();
    await remove(db, rqlite);
    const issued = await cliOps.newCore({
      platformDB: db,
      caDir,
      tokensPath,
      dnsDomain: 'mc.example.com',
      ackUrlBase: 'https://core-a.mc.example.com',
      secrets: { adminAccessKey: 'admin-key-0123456789abcdef0123', filesReadTokenSecret: 'files-secret-0123456789abcdef0' },
      rqlite: { raftPort: 4002, httpPort: 4001 },
      coreId: 'core-b',
      ip: '203.0.113.9',
      outPath: path.join(tmp, 'b.age')
    });
    assert.equal(issued.removedAt, now, 'no --replace needed: its row is gone; the removal is named');
    assert.deepEqual(ledger.get('core-b').denied, { at: now }, 'issuing alone lifts nothing');

    const entry = Object.entries(JSON.parse(fs.readFileSync(tokensPath, 'utf8')).tokens).find(([k, e]) => k.startsWith('id:') && e.coreId === 'core-b' && e.consumedAt == null);
    assert.ok(entry, 'the new join token');
    // The joining core's request, with the token of the bundle (read back from it).
    const Bundle = require('../../src/bootstrap/Bundle.ts');
    const BundleEncryption = require('../../src/bootstrap/BundleEncryption.ts');
    const bundle = BundleEncryption.decrypt(fs.readFileSync(issued.outPath, 'utf8'), issued.passphrase);
    Bundle.validate(bundle);
    const logs = [];
    const issuedLogs = [];
    const handle = joinHandler.makeHandler({
      tokenStore,
      platformDB: db,
      ca,
      ledger,
      caProblem: () => null,
      grantContext: () => ({ platformSecrets: SECRETS, nodeCertDays: 30, caUrl: 'https://core-a.example.com', rqlite: { raftPort: 4002, httpPort: 4001, joinAddresses: null } }),
      log: (m) => logs.push(m),
      logIssued: (m) => issuedLogs.push(m)
    });
    const joiner = JoinGrant.createJoinRequest({ token: bundle.cluster.joinToken, coreId: 'core-b', csrPem: otherCsrPem });
    const res = await handle({ body: joiner.request });
    assert.equal(res.statusCode, 200, JSON.stringify(res.body) + logs.join('\n'));
    assert.equal(res.issued.removedAt, now);
    assert.match(issuedLogs.pop(), /a new join of a core removed on [^)]*: its renewals are allowed again/);
    assert.equal(ledger.get('core-b').denied, null, 'lifted by the join');
    // A join of a core never removed carries no such field.
    const plain = tokenStore.mintJoin({ coreId: 'core-q', san: { ip: '203.0.113.10', hostname: null } });
    await db.setCoreInfo('core-q', { id: 'core-q', available: false });
    const { csrPem: qCsr } = NodeKey.createKeyAndRequest({ coreId: 'core-q' });
    const qRes = await handle({ body: JoinGrant.createJoinRequest({ token: plain.token, coreId: 'core-q', csrPem: qCsr }).request });
    assert.equal(qRes.statusCode, 200);
    assert.equal('removedAt' in qRes.issued, false);
    assert.doesNotMatch(issuedLogs.pop(), /removed on/);
  });

  it('[RMCR7] the ledger: deny keeps the date of the first deny; a first join after it reports the lifted deny, a renewal or a join of a core never denied reports none', () => {
    assert.deepEqual(ledger.deny('core-b', { now }), { at: now, already: false });
    assert.deepEqual(ledger.deny('core-b', { now: now + 5 }), { at: now, already: true });
    assert.deepEqual(ledger.get('core-b').denied, { at: now });
    const keyHash = NodeKey.checkRequest(csrPem, { coreId: 'core-b' }).keyHash;
    const sign = () => ca.signCsr({ csrPem, coreId: 'core-b', ip: null, hostname: null, days: 30 });
    const joined = ledger.issue({ coreId: 'core-b', kind: 'join', parent: null, keyHash, now }, sign);
    assert.equal(joined.ok, true);
    assert.deepEqual(joined.liftedDeny, { at: now });
    const again = ledger.issue({ coreId: 'core-b', kind: 'join', parent: null, keyHash, now }, sign);
    assert.equal(again.ok, true);
    assert.equal('liftedDeny' in again, false);
  });

  it('[RMCR8] DnsRegistration.unregisterNewCore with evenIfJoined: a joined, available core is removed (row, its own A record whatever it points at, its IP from lsc unless another core has it); without the flag, unchanged', async () => {
    const cores = {
      'core-a': { id: 'core-a', ip: '203.0.113.1', available: true, release: '2.0.0' },
      'core-b': { id: 'core-b', ip: '203.0.113.7', available: true, release: '2.0.0' },
      'core-c': { id: 'core-c', ip: '203.0.113.7', available: true, release: '2.0.0' }
    };
    const dns = { 'core-b': { a: ['198.51.100.1'] }, lsc: { a: ['203.0.113.1', '203.0.113.7'] } };
    const unchanged = fakeDB({ cores: { ...cores }, dns: { ...dns } });
    const plain = await DnsRegistration.unregisterNewCore({ platformDB: unchanged, coreId: 'core-b', ip: '203.0.113.7' });
    assert.deepEqual(plain, { coreInfoDeleted: false, perCoreDeleted: false, lscIpsAfter: ['203.0.113.1', '203.0.113.7'] });
    assert.deepEqual(unchanged._calls, [], 'the existing callers\' behaviour: a joined core left whole');

    const db = fakeDB({ cores: { ...cores }, dns: { ...dns } });
    const res = await DnsRegistration.unregisterNewCore({ platformDB: db, coreId: 'core-b', ip: '203.0.113.7', evenIfJoined: true });
    assert.deepEqual(res, { coreInfoDeleted: true, perCoreDeleted: true, lscIpsAfter: ['203.0.113.1', '203.0.113.7'] }, 'core-c has that IP: kept in lsc');
    assert.equal(db._coreInfos.has('core-b'), false);
    assert.equal(db._dns.has('core-b'), false);
    const last = await DnsRegistration.unregisterNewCore({ platformDB: db, coreId: 'core-c', ip: '203.0.113.7', evenIfJoined: true });
    assert.deepEqual(last.lscIpsAfter, ['203.0.113.1']);
    const lone = fakeDB({ cores: { 'core-a': cores['core-a'] }, dns: { lsc: { a: ['203.0.113.1'] } } });
    assert.deepEqual(await DnsRegistration.unregisterNewCore({ platformDB: lone, coreId: 'core-a', ip: '203.0.113.1', evenIfJoined: true }),
      { coreInfoDeleted: true, perCoreDeleted: false, lscIpsAfter: [] });
    assert.equal(lone._dns.has('lsc'), false, 'an empty lsc is deleted');
    // Without an IP: the row and the A record only.
    const noIp = fakeDB({ dns: { 'core-b': { a: ['198.51.100.1'] }, lsc: { a: ['198.51.100.1'] } } });
    assert.deepEqual(await DnsRegistration.unregisterNewCore({ platformDB: noIp, coreId: 'core-b', ip: null, evenIfJoined: true }),
      { coreInfoDeleted: false, perCoreDeleted: true, lscIpsAfter: ['198.51.100.1'] });
    // An engine that cannot delete a row: refused, not half done.
    const noDelete = fakeDB({ cores: { 'core-b': cores['core-b'] } });
    delete noDelete.deleteCoreInfo;
    await assert.rejects(DnsRegistration.unregisterNewCore({ platformDB: noDelete, coreId: 'core-b', ip: '203.0.113.7', evenIfJoined: true }), /cannot delete a core-info row/);
    await assert.rejects(DnsRegistration.unregisterNewCore({ platformDB: db, coreId: 'core-b', ip: null }), /ip is required/);
  });

  it('[RMCR9] the token store: closeByCoreId revokes unused tokens of every kind, closes used join entries once, leaves earlier-form used tokens and other cores alone', () => {
    const unused = tokenStore.mintJoin({ coreId: 'core-b' });
    const expired = tokenStore.mintJoin({ coreId: 'core-b', ttlMs: 1, now: now - 10 });
    const ack = tokenStore.mint({ coreId: 'core-b' });
    const ackUsed = tokenStore.mint({ coreId: 'core-b' });
    tokenStore.consume(ackUsed.token);
    const used = tokenStore.mintJoin({ coreId: 'core-b' });
    tokenStore.consumeJoin(used.tokenId, { requestHash: 'b'.repeat(64) });
    const other = tokenStore.mintJoin({ coreId: 'core-c' });
    const r1 = tokenStore.closeByCoreId('core-b', { now });
    assert.deepEqual({ revoked: r1.revoked, closed: r1.closed, alreadyClosed: r1.alreadyClosed }, { revoked: 3, closed: 1, alreadyClosed: 0 });
    assert.deepEqual(r1.usage.join, { unused: 1, expired: 1, used: 1 });
    assert.equal(tokenStore.getJoin(unused.tokenId), null);
    assert.equal(tokenStore.getJoin(expired.tokenId), null);
    assert.equal(tokenStore.verify(ack.token).reason, 'unknown');
    assert.equal(tokenStore.verify(ackUsed.token).reason, 'already-consumed', 'an earlier-form used token kept as it was');
    assert.notEqual(tokenStore.getJoin(other.tokenId), null);
    assert.equal(tokenStore.usageByCoreId('core-b').join.used, 1, 'still reported used (revoke-token)');
    const r2 = tokenStore.closeByCoreId('core-b', { now: now + 1 });
    assert.deepEqual({ revoked: r2.revoked, closed: r2.closed, alreadyClosed: r2.alreadyClosed }, { revoked: 0, closed: 0, alreadyClosed: 1 });
    assert.equal(tokenStore.getJoin(used.tokenId).closedAt, now, 'closed once');
    assert.throws(() => tokenStore.closeByCoreId(''), /coreId is required/);
  });

  it('[RMCRA] bin/bootstrap.js remove-core: needs a core id, refuses a flag it does not take and a stray argument; its usage text is printed', function () {
    const repoRoot = path.resolve(import.meta.dirname, '../../../..');
    const cli = (...args) => spawnSync(process.execPath, [path.join(repoRoot, 'bin/bootstrap.js'), ...args], { cwd: repoRoot, encoding: 'utf8' });
    for (const [args, message] of [
      [['remove-core'], /remove-core: <coreId> is required/],
      [['remove-core', 'core-x', '--replace'], /--replace: not an option of remove-core/],
      [['remove-core', 'core-x', 'core-y'], /unexpected argument "core-y"/],
      [['remove-core', 'core-x', '--ip'], /--ip needs a value/]
    ]) {
      const res = cli(...args);
      assert.equal(res.status, 1, args.join(' ') + ': ' + res.stdout + res.stderr);
      assert.match(res.stderr, message, args.join(' '));
    }
    const help = cli('--help');
    assert.equal(help.status, 0);
    assert.match(help.stdout, /remove-core <coreId> \[--ip <ip>\] \[--force\]/);
    assert.match(help.stdout, /remove-core:\n {2}Run on the CA holder/);
    assert.match(help.stdout, /admin\.cli\.cores\.removed/);
  });
});
