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
/* global initTests, initCore, getNewFixture, assert, cuid */

/**
 * A core (`bin/master.js` and its workers) started while the platform store
 * does not answer: on its boot cache when the file holds the mark of a start
 * of this release checked against the store with the same key settings, the
 * key root checked as soon as the store answers (a match restarts the workers
 * once, a mismatch stops the core with exit 1); refused otherwise, as before.
 *
 * The core reaches the suite's platform store through a proxy of this test
 * (`storages.engines.rqlite.external`): `up` forwards, `noleader` answers as
 * an rqlited whose other cores are out of reach, `dead` closes every
 * connection.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const http = require('node:http');
const { spawn } = require('node:child_process');
const { getConfigSync } = require('@pryv/boiler');
const { childTestEnv } = require('test-helpers');
const { keyRootAtBoot, KEY_ROOT_CHECK_ROW, keyRootProgressRowKey } = require('business/src/keys/keyRootGuard.ts');
const { forgetRecordedKeyRootsForTests } = require('business/src/keys/keyRoot.ts');
const { BOOT_CACHE_KEY_PURPOSE, canonical } = require('business/src/platformConfig/bootCache.ts');
const { deriveFromRoot } = require('business/src/keys/keyRoot.ts');
const { createHmac } = require('node:crypto');

const REPO_ROOT = path.resolve(__dirname, '../../../');
const MASTER = path.join(REPO_ROOT, 'bin/master.js');
const CORE_ID = 'sdms-a';

function freePort () {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

/** The proxy in front of the suite's rqlited (see the file comment). */
function startStoreProxy (target) {
  const state = { mode: 'up', sockets: new Set() };
  const server = http.createServer(async (req, res) => {
    if (state.mode === 'dead') { req.socket.destroy(); return; }
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks);
    if (state.mode === 'noleader') {
      const url = new URL(req.url, 'http://x');
      const send = (status, text) => { res.writeHead(status, { 'content-type': 'text/plain' }); res.end(text); };
      if (url.pathname === '/readyz') return url.searchParams.has('noleader') ? send(200, '[+]node ok') : send(503, 'leader not found');
      if (url.pathname === '/db/query' && url.searchParams.get('level') !== 'none') return send(503, 'leader not found');
      if (url.pathname === '/db/execute') return send(503, 'leader not found');
    }
    try {
      const headers = { ...req.headers };
      delete headers.host;
      delete headers['content-length'];
      const r = await fetch(target + req.url, { method: req.method, headers, body: ['GET', 'HEAD'].includes(req.method) ? undefined : body });
      const out = Buffer.from(await r.arrayBuffer());
      res.writeHead(r.status, { 'content-type': r.headers.get('content-type') ?? 'application/json' });
      res.end(out);
    } catch (err) {
      res.writeHead(502);
      res.end(String(err));
    }
  });
  server.on('connection', (s) => { state.sockets.add(s); s.on('close', () => state.sockets.delete(s)); });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => {
    resolve({
      url: 'http://127.0.0.1:' + server.address().port,
      set (mode) {
        state.mode = mode;
        if (mode !== 'up') for (const s of state.sockets) s.destroy();
      },
      close: () => new Promise((resolve) => { for (const s of state.sockets) s.destroy(); server.close(() => resolve()); })
    });
  }));
}

describe('[SDMS] a core started by bin/master.js while the platform store does not answer', function () {
  this.timeout(0);

  let platformDB, config, adminKey, tmp, proxy, fixtures, username, token, checkRow;
  const core = { id: CORE_ID };
  const running = new Set();
  const outputs = [];

  async function startMaster (env = {}) {
    const childEnv = {
      ...process.env,
      ...childTestEnv(),
      core__id: core.id,
      // the boot cache is read at the start of each process (skipped in tests otherwise)
      PRYV_BOILER_LATE_SYNC: '1',
      platform__configStore__cacheFile: core.cacheFile,
      storages__engines__rqlite__external: 'true',
      storages__engines__rqlite__url: proxy.url,
      storages__engines__rqlite__readyTimeoutMs: '2000',
      platform__configPollSeconds: '1',
      http__port: String(core.port),
      http__previewsPort: String(core.previewsPort),
      tcpBroker__port: String(core.brokerPort),
      cluster__apiWorkers: '1',
      cluster__hfsWorkers: '0',
      cluster__previewsWorker: 'false',
      logs__console__active: 'true',
      logs__console__level: 'info',
      ...env
    };
    const child = spawn('node', [MASTER], { cwd: REPO_ROOT, env: childEnv, stdio: ['ignore', 'pipe', 'pipe'] });
    running.add(child);
    let output = '';
    child.stdout.on('data', (d) => { output += d; });
    child.stderr.on('data', (d) => { output += d; });
    const exited = new Promise((resolve) => child.once('exit', (code, signal) => { running.delete(child); resolve({ code, signal }); }));
    const deadline = Date.now() + 180000;
    while (Date.now() < deadline) {
      const done = await Promise.race([exited, new Promise((resolve) => setTimeout(() => resolve(null), 300))]);
      if (done != null) {
        outputs.push(output);
        return { ready: false, status: done.code, output };
      }
      if (/Master process ready/.test(output)) {
        try {
          await fetch('http://127.0.0.1:' + core.port + '/');
          core.child = child;
          core.exited = exited;
          core.output = () => output;
          return { ready: true, output };
        } catch { /* the worker is not listening yet */ }
      }
    }
    await stopChild(child, exited);
    throw new Error('the master was neither ready nor stopped within 180 s:\n' + output);
  }

  async function stopChild (child, exited) {
    if (child.exitCode != null || child.signalCode != null) return;
    child.kill('SIGTERM');
    const done = await Promise.race([exited, new Promise((resolve) => setTimeout(() => resolve(null), 30000))]);
    if (done == null) {
      child.kill('SIGKILL');
      await exited;
    }
  }

  async function stopMaster () {
    if (core.child == null) return;
    await stopChild(core.child, core.exited);
    outputs.push(core.output());
    core.child = null;
  }

  async function waitFor (what, fn, ms = 60000) {
    const deadline = Date.now() + ms;
    for (;;) {
      if (await fn()) return;
      if (Date.now() > deadline) throw new Error('timed out waiting for ' + what + '\n' + (core.output?.() ?? ''));
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }

  async function accessInfo () {
    const res = await fetch('http://127.0.0.1:' + core.port + '/' + username + '/access-info', { headers: { authorization: token } });
    await res.text();
    return res.status;
  }

  const cache = () => JSON.parse(fs.readFileSync(core.cacheFile, 'utf8'));

  /** Rewrites the cache file with `edit` applied, signed again under the key root (as the master would). */
  function resign (edit) {
    const content = cache();
    const { mac, ...rest } = content;
    edit(rest);
    const key = deriveFromRoot(adminKey, BOOT_CACHE_KEY_PURPOSE + ':' + core.id);
    rest.mac = createHmac('sha256', key).update(canonical(rest)).digest('hex');
    fs.writeFileSync(core.cacheFile, JSON.stringify(rest), { mode: 0o600 });
  }

  /** A normal start with the store up then a stop: the cache holds the mark. */
  async function checkedStart () {
    proxy.set('up');
    const res = await startMaster();
    assert.ok(res.ready, 'the master did not start with the store up:\n' + res.output);
    await stopMaster();
    assert.ok(cache().checked != null, 'the boot cache holds the mark of the checked start');
  }

  before(async function () {
    await initTests();
    await initCore();
    platformDB = require('storages').platformDB;
    config = getConfigSync();
    adminKey = config.get('auth:keyRoot') || config.get('auth:adminAccessKey');
    await keyRootAtBoot({ kv: platformDB, config, coreId: require('platform').platform.coreId, log: () => {}, warn: () => {} });
    checkRow = await platformDB.getPlatformKv(KEY_ROOT_CHECK_ROW);
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sdms-'));
    core.cacheFile = path.join(tmp, 'cache.json');
    core.port = await freePort();
    core.previewsPort = await freePort();
    core.brokerPort = await freePort();
    proxy = await startStoreProxy(config.get('storages:engines:rqlite:url'));
    fixtures = getNewFixture();
    username = 'sdms' + cuid().slice(-12).toLowerCase();
    const user = await fixtures.user(username);
    token = cuid();
    await user.access({ type: 'app', token, name: 'sdms-app', permissions: [{ streamId: '*', level: 'read' }] });
  });

  afterEach(async () => {
    await stopMaster();
    proxy?.set('up');
    if (checkRow != null) await platformDB.setPlatformKv(KEY_ROOT_CHECK_ROW, checkRow);
    forgetRecordedKeyRootsForTests();
  });

  after(async () => {
    for (const child of [...running]) child.kill('SIGKILL');
    await proxy?.close();
    if (platformDB != null) {
      await platformDB.deletePlatformKv(keyRootProgressRowKey(CORE_ID));
      await platformDB.deleteCoreInfo(CORE_ID);
    }
    await fixtures?.clean();
    if (tmp != null) fs.rmSync(tmp, { recursive: true, force: true });
    for (const out of outputs) assert.ok(!out.includes(adminKey), 'an output holds the key root');
  });

  it('[SDMS4] a master started with the store up: its API worker killed while the store does not answer is replaced and serves', async () => {
    proxy.set('up');
    const res = await startMaster();
    assert.ok(res.ready, res.output);
    proxy.set('dead');
    const before = core.output().length;
    const workerPid = Number(/API worker w0 started \(pid (\d+)\)/.exec(core.output())[1]);
    process.kill(workerPid, 'SIGKILL');
    await waitFor('the replacement worker', async () => /API worker w1 started/.test(core.output().slice(before)) && (await accessInfo().catch(() => 0)) === 200);
    assert.doesNotMatch(core.output().slice(before), /keeps dying soon after start/);
    // what it left out (its registration, the hosted sites, the adapter routes): the workers restarted once the store answers
    assert.match(core.output(), /a worker started while the platform store did not answer: the workers are restarted once it answers/);
    proxy.set('up');
    await waitFor('the restart of the workers', () => /API worker w2 started/.test(core.output()));
    await waitFor('the replaced worker serving', async () => (await accessInfo().catch(() => 0)) === 200);
  });

  it('[SDMS1] a checked start, then a start while the store closes every connection: serves on the boot cache, checks the key root once the store answers, restarts its workers once', async () => {
    await checkedStart();
    const markAt = cache().checked.at;
    proxy.set('dead');
    const res = await startMaster();
    assert.ok(res.ready, 'the master did not start without the store:\n' + res.output);
    assert.match(res.output, /KEY ROOT NOT CHECKED/);
    assert.doesNotMatch(res.output, /Running pending schema migrations/);
    assert.equal(await accessInfo(), 200, 'a token of this core is served');
    assert.match(res.output, /\[migrations\] neither run nor announced: this core started without the platform store/);
    proxy.set('up');
    await waitFor('the key-root check', () => /checked against the platform store/.test(core.output()));
    await waitFor('the deferred registration', () => /this core is registered: the platform store answers again/.test(core.output()));
    await waitFor('the restart of the workers', () => /API worker w1 started/.test(core.output()));
    await waitFor('the replaced worker serving', async () => (await accessInfo().catch(() => 0)) === 200);
    assert.ok(cache().checked.at > markAt, 'a fresh mark once checked');
  });

  it('[SDMS6] the same while the store answers without a leader', async () => {
    await checkedStart();
    proxy.set('noleader');
    const res = await startMaster();
    assert.ok(res.ready, res.output);
    assert.match(res.output, /KEY ROOT NOT CHECKED/);
    assert.equal(await accessInfo(), 200);
    proxy.set('up');
    await waitFor('the key-root check', () => /checked against the platform store/.test(core.output()));
  });

  it('[SDMS2] the platform records another key root when the store answers again: the core stops with exit 1 and the mark leaves the cache', async () => {
    await checkedStart();
    proxy.set('dead');
    const res = await startMaster();
    assert.ok(res.ready, res.output);
    const other = JSON.parse(checkRow);
    other.checks = ['0123456789abcdef'];
    await platformDB.setPlatformKv(KEY_ROOT_CHECK_ROW, JSON.stringify(other));
    proxy.set('up');
    const done = await Promise.race([core.exited, new Promise((resolve) => setTimeout(() => resolve(null), 60000))]);
    assert.ok(done != null, 'the master did not stop:\n' + core.output());
    assert.equal(done.code, 1, core.output());
    assert.match(core.output(), /FATAL: key root: the key root of this core is not the one/);
    assert.match(core.output(), /served .* without the check\. Stopping\./);
    outputs.push(core.output());
    core.child = null;
    assert.equal(cache().checked, undefined, 'the mark is removed');
    // the next start while the store does not answer is refused
    await platformDB.setPlatformKv(KEY_ROOT_CHECK_ROW, checkRow);
    proxy.set('dead');
    const again = await startMaster();
    assert.equal(again.ready, false);
    assert.equal(again.status, 1);
    assert.match(again.output, /no start of this core was checked against the platform store/);
  });

  it('[SDMS8] a core of a multi-core platform (its routing read needs the store): an account of its own users index is served while unchecked, another name answers 503', async () => {
    const multi = { core__url: 'http://127.0.0.1:' + core.port };
    proxy.set('up');
    const res0 = await startMaster(multi);
    assert.ok(res0.ready, res0.output);
    // outside a start on the boot cache (a checked master, its worker replaced during an outage): no fallback, 503
    proxy.set('dead');
    const before = core.output().length;
    process.kill(Number(/API worker w0 started \(pid (\d+)\)/.exec(core.output())[1]), 'SIGKILL');
    await waitFor('the replacement worker listening', async () => /API worker w1 started/.test(core.output().slice(before)) &&
      (await fetch('http://127.0.0.1:' + core.port + '/').then((r) => r.status).catch(() => 0)) > 0);
    assert.equal(await accessInfo(), 503, 'a worker of a checked master serves no account without the placement read');
    proxy.set('up');
    await stopMaster();
    assert.ok(cache().checked != null);
    proxy.set('dead');
    const res = await startMaster(multi);
    assert.ok(res.ready, res.output);
    assert.equal(await accessInfo(), 200, 'an account of this core is served');
    const other = await fetch('http://127.0.0.1:' + core.port + '/sdms8nobody' + cuid().slice(-6).toLowerCase() + '/access-info', { headers: { authorization: token } });
    await other.text();
    assert.equal(other.status, 503, 'a name this core does not hold: the routing read gets no answer');
  });

  it('[SDMS7] a start with the store up whose key-root row is not readable compared nothing: it starts (as before) but writes no mark, so a start without the store is refused', async () => {
    await checkedStart();
    await platformDB.setPlatformKv(KEY_ROOT_CHECK_ROW, 'sdms7-not-a-key-root-row');
    proxy.set('up');
    const res = await startMaster();
    assert.ok(res.ready, res.output);
    assert.match(res.output, /no mark of a checked start written \(the key-root check gave 'unreadable'\)/);
    await stopMaster();
    assert.equal(cache().checked, undefined, 'no mark');
    await platformDB.setPlatformKv(KEY_ROOT_CHECK_ROW, checkRow);
    proxy.set('dead');
    const again = await startMaster();
    assert.equal(again.ready, false);
    assert.match(again.output, /no start of this core was checked against the platform store/);
  });

  it('[SDMS3] refused as before, exit 1 with the reason, never forking: no cache, a damaged cache, no mark, the mark of another release, a key setting changed, the switch off', async () => {
    const refused = async (what, prepare, pattern, env = {}) => {
      await checkedStart();
      prepare();
      proxy.set('dead');
      const res = await startMaster(env);
      if (res.ready) {
        await stopMaster();
        assert.fail(what + ': the master started');
      }
      assert.equal(res.status, 1, what + ':\n' + res.output);
      assert.match(res.output, /rqlited did not become ready within/, what);
      assert.match(res.output, pattern, what + ':\n' + res.output);
      assert.doesNotMatch(res.output, /Forking \d+ API worker/, what);
    };
    await refused('no cache', () => fs.rmSync(core.cacheFile), /there is no boot cache/);
    await refused('a damaged cache', () => {
      const t = cache();
      t.rev = t.rev + 1;
      fs.writeFileSync(core.cacheFile, JSON.stringify(t), { mode: 0o600 });
    }, /the boot cache is not usable \(its mac does not match/);
    await refused('no mark', () => resign((c) => { delete c.checked; }), /no start of this core was checked/);
    await refused('another release', () => resign((c) => { c.checked.release = '0.0.1'; }), /the last checked start was made by release 0\.0\.1/);
    await refused('a key setting changed', () => {}, /the key settings changed since the last checked start/,
      { auth__keyRootPrevious: 'sdms3-a-former-root-' + 'p7v'.repeat(8) });
    await refused('the switch off', () => {}, /platform\.configStore\.startWithoutStore is false/,
      { platform__configStore__startWithoutStore: 'false' });
  });
});
