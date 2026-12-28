/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * Integration test: runs lib-js test suite against local API + HFS servers.
 *
 * Architecture (mirrors production nginx setup):
 *   HTTPS proxy (:3000, backloop.dev) -> API server (HTTP :3001)
 *                                     -> HFS server (HTTP :4000) for /events/x/series
 *
 * Test files are required directly - mocha flags (--grep, --reporter, -b) work normally.
 *
 * lib-js is provisioned automatically on first run: cloned into
 * `external-ressources/lib-js` + `npm install`ed when missing. A failed
 * provisioning fails the suite — it never skips.
 */

const path = require('node:path');
const fs = require('node:fs');
const { execSync, spawn } = require('node:child_process');
const { resolveTestSeriesEngine } = require('test-helpers/src/resolveTestSeriesEngine.ts');

const LIB_JS_DIR = path.resolve(__dirname, '../../../external-ressources/lib-js');
const SERVICE_CORE_DIR = path.resolve(__dirname, '../../../');
const API_SERVER_BIN = path.resolve(__dirname, '../../api-server/bin/server');
const HFS_SERVER_BIN = path.resolve(__dirname, '../../hfs-server/bin/server');
const PROXY_BIN = path.resolve(__dirname, 'proxy.js');
const OVERRIDE_SRC = path.resolve(__dirname, '../../../config/libjs-test-config.yml');
const OVERRIDE_DST = path.resolve(__dirname, '../../../config/override-config.yml');

// Ports are overridable so the suite can coexist with other local servers
const PROXY_PORT = parseInt(process.env.EXTERNALS_PROXY_PORT || '3000', 10); // HTTPS — what lib-js connects to
const API_PORT = parseInt(process.env.EXTERNALS_API_PORT || '3001', 10); // HTTP — API server (plain, behind proxy)
const HFS_PORT = parseInt(process.env.EXTERNALS_HFS_PORT || '4000', 10); // HTTP — HFS server
// The tcp_pubsub broker port. Like the engine ports below it is re-derived from
// this workspace's test-config.yml (default 4222) so parallel checkouts don't
// collide on the canonical port — the spawned dev servers run
// NODE_ENV=development and skip test-config.yml, so it is passed through as a
// `tcpBroker__port` env override (see engineEnvFromTestConfig).
const TCP_BROKER_PORT = parseInt(process.env.EXTERNALS_TCP_BROKER_PORT || tcpBrokerPortFromTestConfig() || '4222', 10);
const SERVER_URL = 'https://l.backloop.dev:' + PROXY_PORT + '/';

// Test files skipped against this server because of its platform.piiMode.
//
// Service.userIdForEmail.test.js — exercises lib-js's email->username
// recovery (`GET /reg/:email/username`). The server runs in the hashed
// platform.piiMode default (2.0.0-rc.3+), where that route returns 410
// Gone by design, so both its assertions ([UEMA] expects a username,
// [UEMB] expects null) cannot pass. The route + lib-js method still work
// against a cleartext-opt-out deployment; open-pryv.io's own suite covers
// the 410 behaviour. Skipped here rather than running externals in a
// different mode than the rest of the matrix (which would leave cleartext
// rows that later hashed components' integrity checks trip on).
const SKIP_TEST_FILES = new Set(['Service.userIdForEmail.test.js']);

function libJsAvailable () {
  return fs.existsSync(path.join(LIB_JS_DIR, 'node_modules'));
}

// The API/HFS servers below are spawned with NODE_ENV=development (the
// lib-js flow needs the relaxed dev validation), so they DON'T load
// config/test-config.yml — meaning they'd ignore this workspace's engine
// port offsets and hit the canonical PG :5432 / rqlite :4001 / influx :8086.
// In a parallel-workspace checkout (or alongside another local test run)
// that shared infra is neither isolated nor reset by `just clean-test-data`, so
// a stale `jslibtest6` survives on the shared PG while its platform email
// index on the shared rqlite gets wiped — split state, [UEMA] fails 404.
// Boiler honors `storages__engines__*` ENV overrides regardless of
// NODE_ENV, so re-derive the workspace's offsets from test-config.yml and
// pass them through, pinning the spawned servers to the SAME isolated,
// clean-test-data-reset instances the rest of the suite uses.
function engineEnvFromTestConfig () {
  const env = {};
  try {
    const cfg = fs.readFileSync(path.resolve(SERVICE_CORE_DIR, 'config/test-config.yml'), 'utf8');
    const pgPort = cfg.match(/postgresql:[\s\S]*?port:\s*(\d+)/);
    const rqUrl = cfg.match(/rqlite:[\s\S]*?url:\s*(\S+)/);
    const rqRaft = cfg.match(/rqlite:[\s\S]*?raftPort:\s*(\d+)/);
    const influxPort = cfg.match(/influxdb:[\s\S]*?port:\s*(\d+)/);
    if (pgPort) env.storages__engines__postgresql__port = pgPort[1];
    if (rqUrl) env.storages__engines__rqlite__url = rqUrl[1];
    if (rqRaft) env.storages__engines__rqlite__raftPort = rqRaft[1];
    if (influxPort) env.storages__engines__influxdb__port = influxPort[1];
  } catch (e) {
    console.log('[ELJS] could not read test-config.yml engine ports — spawned servers use canonical ports:', e.message);
  }
  // Pin the spawned servers' tcp_pubsub broker to this workspace's isolated port
  // too (the API server acts as broker, HFS connects to it as subscriber), so a
  // parallel checkout doesn't collide on the canonical 4222.
  env.tcpBroker__port = String(TCP_BROKER_PORT);
  // The engine of the run (`just test-sqlite` sets STORAGE_ENGINE=sqlite):
  // the servers would otherwise boot on the default PostgreSQL. Same mapping
  // as the other components' test helpers.
  if (process.env.STORAGE_ENGINE === 'sqlite') {
    env.storages__base__engine = 'sqlite';
    env.storages__series__engine = resolveTestSeriesEngine('sqlite');
  }
  return env;
}

/** An `auth.<key>` scalar of this workspace's test-config.yml (as written), or null. */
function authSettingFromTestConfig (key) {
  try {
    const cfg = fs.readFileSync(path.resolve(SERVICE_CORE_DIR, 'config/test-config.yml'), 'utf8');
    const m = cfg.match(new RegExp('^auth:[\\s\\S]*?\\n\\s+' + key + ':\\s*(\\S+)', 'm'));
    return m ? m[1] : null;
  } catch (e) {
    return null;
  }
}

/** Read the isolated tcpBroker port from this workspace's test-config.yml, or null. */
function tcpBrokerPortFromTestConfig () {
  try {
    const cfg = fs.readFileSync(path.resolve(SERVICE_CORE_DIR, 'config/test-config.yml'), 'utf8');
    const m = cfg.match(/tcpBroker:[\s\S]*?port:\s*(\d+)/);
    return m ? m[1] : null;
  } catch (e) {
    return null;
  }
}

// Provision lib-js on the fly so the integration suite always runs.
// Synchronous on purpose: the suite's test files are require()d at module
// load below, so the checkout must exist before this module finishes
// loading. One-time cost per checkout; a failure here fails the suite.
function provisionLibJs () {
  if (!fs.existsSync(path.join(LIB_JS_DIR, '.git'))) {
    console.log('[ELJS] lib-js not found — cloning into external-ressources/ …');
    fs.mkdirSync(path.dirname(LIB_JS_DIR), { recursive: true });
    execSync('git clone --depth 1 https://github.com/pryv/lib-js.git lib-js', {
      cwd: path.dirname(LIB_JS_DIR), stdio: 'inherit'
    });
  }
  console.log('[ELJS] installing lib-js dependencies …');
  execSync('npm install --no-audit --no-fund', { cwd: LIB_JS_DIR, stdio: 'inherit' });
}

if (!libJsAvailable()) {
  provisionLibJs();
}

{
  // --- Setup env before any lib-js require ---
  process.env.TEST_PRYVLIB_DNSLESS_URL = SERVER_URL;

  const childProcesses = [];

  // Start API + HFS + proxy before all tests
  before(async function () {
    // Above the three waits below (20 + 30 + 30 s) and the leftover cleanup,
    // so a slow start fails with the wait's own report, not a bare timeout.
    this.timeout(90000);
    let overlay = fs.readFileSync(OVERRIDE_SRC, 'utf8');
    overlay = overlay
      .replace('port: 3001', 'port: ' + API_PORT + '\n  hfsPort: ' + HFS_PORT)
      .replaceAll('l.backloop.dev:3000', 'l.backloop.dev:' + PROXY_PORT);
    // Access tokens are stored under keys derived from auth.keyRoot. On
    // SQLite the spawned servers write into the user databases the rest of the
    // run reads (the PostgreSQL dev servers use a database of their own), so
    // they must derive the same keys as the test processes.
    const testAdminKey = authSettingFromTestConfig('adminAccessKey');
    if (testAdminKey != null) overlay = overlay.replace(/adminAccessKey: .*/, 'adminAccessKey: ' + testAdminKey);
    const testKeyRoot = authSettingFromTestConfig('keyRoot');
    if (testKeyRoot != null) overlay = overlay.replace(/keyRoot: .*/, 'keyRoot: ' + testKeyRoot);
    fs.writeFileSync(OVERRIDE_DST, overlay);

    // Kill leftover servers of OUR OWN from a previous run (including tcp_pubsub
    // broker); fail fast if a port is held by a foreign process instead.
    for (const port of [PROXY_PORT, API_PORT, HFS_PORT, TCP_BROKER_PORT]) {
      killOwnLeftoverOnPort(port);
    }
    await new Promise(resolve => setTimeout(resolve, 1000));

    // Child output goes to log files — boot failures are undiagnosable otherwise
    const logFd = (name) => fs.openSync('/tmp/externals-' + name + '.log', 'w');

    // Pin spawned dev servers to this workspace's isolated engine instances
    // (see engineEnvFromTestConfig above) — otherwise they hit shared
    // canonical ports and [UEMA] flakes on split platform state.
    const engineEnv = engineEnvFromTestConfig();

    // The dev servers inherit platform__piiHmacKey from scripts/components-run
    // and run in the hashed default — same mode as every other component, so
    // the rows this suite writes to the shared PlatformDB stay consistent with
    // the matrix's hashed integrity checks. (Running cleartext here would leave
    // cleartext rows that every later hashed component's integrity check trips
    // on.) The lib-js Service.userIdForEmail conformance is skipped instead —
    // see loadTestFiles below.

    // 1. API server (HTTP, no SSL — proxy handles HTTPS)
    childProcesses.push(spawn(process.execPath, [API_SERVER_BIN], {
      cwd: SERVICE_CORE_DIR,
      env: { ...process.env, ...engineEnv, NODE_ENV: 'development', PRYV_BOILER_SUFFIX: '-libjs-api' },
      stdio: ['ignore', logFd('api'), logFd('api-err')]
    }));

    // 2. HFS server (HTTP)
    childProcesses.push(spawn(process.execPath, [HFS_SERVER_BIN], {
      cwd: SERVICE_CORE_DIR,
      env: { ...process.env, ...engineEnv, NODE_ENV: 'development', PRYV_BOILER_SUFFIX: '-libjs-hfs' },
      stdio: ['ignore', logFd('hfs'), logFd('hfs-err')]
    }));

    // 3. HTTPS proxy (backloop.dev, routes series→HFS, rest→API)
    childProcesses.push(spawn(process.execPath, [PROXY_BIN, '' + PROXY_PORT, '' + API_PORT, '' + HFS_PORT], {
      cwd: SERVICE_CORE_DIR,
      stdio: ['ignore', logFd('proxy'), logFd('proxy-err')]
    }));
    const [apiProc, hfsProc, proxyProc] = childProcesses;

    // Each wait that times out says what it last got and prints the server's
    // own log (masked): a CI flake is otherwise undiagnosable.
    // Wait for API server to be ready (plain HTTP, no SSL)
    await waitForServer('http://127.0.0.1:' + API_PORT + '/', 20000, false, () => childReport('api', apiProc));
    // Wait for HFS server too (any HTTP response means it is listening)
    await waitForServer('http://127.0.0.1:' + HFS_PORT + '/', 30000, true, () => childReport('hfs', hfsProc));
    // Wait for proxy to be ready (it sits in front of everything)
    await waitForServer(SERVER_URL + 'reg/service/info', 30000, false, () => childReport('proxy', proxyProc));
  });

  // Stop all child processes after tests
  after(function (done) {
    try { fs.unlinkSync(OVERRIDE_DST); } catch (e) { /* */ }
    let remaining = childProcesses.length;
    if (remaining === 0) return done();
    let settled = false;
    for (const proc of childProcesses) {
      proc.on('exit', () => { if (--remaining === 0 && !settled) { settled = true; done(); } });
      proc.kill('SIGTERM');
    }
    setTimeout(() => {
      for (const proc of childProcesses) {
        try { proc.kill('SIGKILL'); } catch (e) { /* */ }
      }
      if (!settled) { settled = true; done(); }
    }, 3000).unref();
  });

  // Change CWD to lib-js root so relative paths (e.g. ./test/Y.png) resolve correctly
  process.chdir(path.join(LIB_JS_DIR, 'components/pryv'));

  // --- Load lib-js globals (expect, pryv, testData) ---
  require(path.join(LIB_JS_DIR, 'test/load-helpers'));

  // --- Load pryv component tests ---
  loadTestFiles('pryv');

  // --- Load pryv-socket.io add-on + tests ---
  require(path.join(LIB_JS_DIR, 'components/pryv-socket.io/src'))(global.pryv);
  loadTestFiles('pryv-socket.io');

  // --- Load pryv-monitor add-on + tests ---
  require(path.join(LIB_JS_DIR, 'components/pryv-monitor/src'))(global.pryv);

  // Set up monitor globals (unique stream per run)
  const { createId: cuid } = require('@paralleldrive/cuid2');
  const monTestStreamId = global.testStreamId = 'mon-' + cuid().slice(0, 8);
  global.prepareAndCreateBaseStreams = async () => {
    await global.testData.prepare();
    global.apiEndpoint = global.testData.apiEndpointWithToken;
    global.conn = new global.pryv.Connection(global.apiEndpoint);
    const res = await global.conn.api([{
      method: 'streams.create',
      params: { id: monTestStreamId, name: monTestStreamId }
    }]);
    if (!res[0].stream && (!res[0].error || res[0].error.id !== 'item-already-exists')) {
      throw new Error('Failed creating monitor stream: ' + JSON.stringify(res[0].error));
    }
  };
  loadTestFiles('pryv-monitor');
}

function loadTestFiles (component) {
  const testDir = path.join(LIB_JS_DIR, 'components', component, 'test');
  if (!fs.existsSync(testDir)) return;
  fs.readdirSync(testDir)
    .filter(f => f.endsWith('.test.js'))
    .filter(f => !SKIP_TEST_FILES.has(f))
    .sort()
    .forEach(f => require(path.join(testDir, f)));
}

/**
 * Resolves once `url` answers 200 (any status with `anyResponse`). On timeout
 * the error names the last outcome (an error code or a status) and appends
 * `report()`, if given.
 */
function waitForServer (url, timeoutMs, anyResponse, report) {
  const mod = url.startsWith('https') ? require('node:https') : require('node:http');
  const deadline = Date.now() + timeoutMs;
  let last = 'no attempt finished';
  return new Promise((resolve, reject) => {
    (function attempt () {
      if (Date.now() > deadline) {
        return reject(new Error('Server not ready after ' + timeoutMs + 'ms: ' + url + ' (last: ' + last + ')' +
          (report != null ? '\n' + report() : '')));
      }
      const req = mod.get(url, { rejectUnauthorized: false }, (res) => {
        res.on('data', () => {});
        res.on('end', () => {
          if (anyResponse || res.statusCode === 200) return resolve();
          last = 'HTTP ' + res.statusCode;
          setTimeout(attempt, 500);
        });
      });
      req.on('error', (err) => { last = err.code || err.message; setTimeout(attempt, 500); });
      req.end();
    })();
  });
}

/**
 * A spawned server's state and the tail of its two log files, masked: URL
 * credentials, query strings and long tokens (a log may carry a secret, and CI
 * logs are public).
 */
function childReport (name, proc) {
  const mask = (text) => text
    .replace(/(:\/\/[^:/@\s]+:)[^@\s]+@/g, '$1<redacted>@')
    .replace(/\?[^\s'"]+/g, '?<redacted>')
    .replace(/[A-Za-z0-9+/_=-]{32,}/g, '<long>');
  const tail = (file) => {
    try {
      const text = fs.readFileSync(file, 'utf8');
      return text.length > 3000 ? '...' + text.slice(-3000) : (text || '(empty)');
    } catch (e) {
      return '(not readable: ' + e.code + ')';
    }
  };
  const state = proc.exitCode != null || proc.signalCode != null
    ? 'exited (code ' + proc.exitCode + ', signal ' + proc.signalCode + ')'
    : 'running';
  return '[' + name + '] ' + state + '\n' +
    '--- /tmp/externals-' + name + '.log\n' + mask(tail('/tmp/externals-' + name + '.log')) + '\n' +
    '--- /tmp/externals-' + name + '-err.log\n' + mask(tail('/tmp/externals-' + name + '-err.log'));
}

/**
 * Kill a leftover child of a previous run still listening on the port
 * (identified by its command line referencing this repository checkout).
 * Throws if the port is held by a foreign process — killing it blindly
 * (the previous `fuser -k`, Linux-only) could take down unrelated dev
 * servers; pick other ports via EXTERNALS_*_PORT instead.
 */
function killOwnLeftoverOnPort (port) {
  let out = '';
  try {
    out = execSync('lsof -ti :' + port, { stdio: ['ignore', 'pipe', 'ignore'] }).toString();
  } catch (e) { return; } // no listener on that port
  for (const pidStr of out.trim().split('\n').filter(Boolean)) {
    const pid = parseInt(pidStr, 10);
    let command = '';
    try {
      command = execSync('ps -o command= -p ' + pid, { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
    } catch (e) { continue; } // already gone
    if (command.includes(SERVICE_CORE_DIR)) {
      try { process.kill(pid, 'SIGKILL'); } catch (e) { /* already gone */ }
    } else {
      throw new Error('Port ' + port + ' is in use by a foreign process (pid ' + pid + ': ' + command + '). ' +
        'Free the port or set EXTERNALS_PROXY_PORT / EXTERNALS_API_PORT / EXTERNALS_HFS_PORT / EXTERNALS_TCP_BROKER_PORT.');
    }
  }
}
