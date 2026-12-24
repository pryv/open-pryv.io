/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
/**
 * rqlited must not outlive the process that spawned it. A master that leaves
 * through `process.exit()` (a failed boot check, a config validation error)
 * without calling `stop()` used to leave rqlited running on the data dir, so
 * the next master found a second writer on the same files.
 *
 * A driver process starts rqliteProcess against a fake `rqlited` (a node HTTP
 * server answering /readyz that records its pid), then calls
 * `process.exit(1)` right away. The fake must be gone shortly after.
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { spawn } = require('node:child_process');

const SRC = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../src/rqliteProcess.ts');

function freePort () {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

function isAlive (pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

describe('[RQEX] rqlited does not outlive its parent', function () {
  this.timeout(20000);

  let dir, fakeBin, driver, pidFile, fakePid;

  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rqex-'));
    pidFile = path.join(dir, 'fake.pid');
    fakeBin = path.join(dir, 'fake-rqlited');
    fs.writeFileSync(fakeBin, [
      '#!/usr/bin/env node',
      "const http = require('node:http');",
      "const fs = require('node:fs');",
      "const i = process.argv.indexOf('-http-addr');",
      "const [host, port] = process.argv[i + 1].split(':');",
      `fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));`,
      "http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ os: { pid: process.pid } })); }).listen(Number(port), host);",
      "process.on('SIGTERM', () => process.exit(0));",
      ''
    ].join('\n'));
    fs.chmodSync(fakeBin, 0o755);
  });

  after(() => {
    if (fakePid && isAlive(fakePid)) process.kill(fakePid, 'SIGKILL');
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('[RQE1] process.exit() in the parent terminates the rqlited child', async () => {
    const httpPort = await freePort();
    driver = path.join(dir, 'driver.cjs');
    fs.writeFileSync(driver, [
      `const rp = require(${JSON.stringify(SRC)});`,
      'rp.start({',
      "  coreId: 'rqex',",
      `  binPath: ${JSON.stringify(fakeBin)},`,
      `  dataDir: ${JSON.stringify(path.join(dir, 'data'))},`,
      `  httpPort: ${httpPort},`,
      `  raftPort: ${httpPort + 1},`,
      '  readyTimeoutMs: 10000,',
      '  log: () => {}',
      '}).then(() => process.exit(1), (err) => { console.error(err); process.exit(2); });',
      ''
    ].join('\n'));

    const code = await new Promise((resolve) => {
      const p = spawn(process.execPath, [driver], { stdio: ['ignore', 'ignore', 'inherit'] });
      p.on('exit', resolve);
    });
    assert.equal(code, 1, 'the driver reached its process.exit(1) after rqlited was ready');

    fakePid = Number(fs.readFileSync(pidFile, 'utf8'));
    assert.ok(fakePid > 0);
    const deadline = Date.now() + 5000;
    while (isAlive(fakePid) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.equal(isAlive(fakePid), false, 'rqlited (fake) must be terminated when its parent exits');
  });

  it('[RQE2] start() fails when its own child exits while something else answers on the port', async () => {
    const { start } = require(SRC);
    const http = require('node:http');
    const stranger = http.createServer((req, res) => { res.writeHead(200); res.end(); });
    await new Promise((resolve) => stranger.listen(0, '127.0.0.1', resolve));
    const httpPort = stranger.address().port;
    const failingBin = path.join(dir, 'fake-rqlited-exits');
    fs.writeFileSync(failingBin, '#!/bin/sh\nexit 1\n');
    fs.chmodSync(failingBin, 0o755);
    try {
      await assert.rejects(
        start({
          coreId: 'rqex2',
          binPath: failingBin,
          dataDir: path.join(dir, 'data2'),
          httpPort,
          raftPort: httpPort + 1,
          readyTimeoutMs: 5000,
          log: () => {}
        }),
        /rqlited exited before becoming ready/
      );
    } finally {
      await new Promise((resolve) => stranger.close(resolve));
    }
  });

  it('[RQE3] start() fails when another rqlited answers on the port while its own child is still alive', async () => {
    const { start } = require(SRC);
    const http = require('node:http');
    // An orphan of the same core would answer readiness with its own pid.
    const orphan = http.createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ os: { pid: 1 } }));
    });
    await new Promise((resolve) => orphan.listen(0, '127.0.0.1', resolve));
    const httpPort = orphan.address().port;
    const idleBin = path.join(dir, 'fake-rqlited-idle');
    fs.writeFileSync(idleBin, '#!/bin/sh\nexec sleep 30\n');
    fs.chmodSync(idleBin, 0o755);
    try {
      await assert.rejects(
        start({
          coreId: 'rqex3',
          binPath: idleBin,
          dataDir: path.join(dir, 'data3'),
          httpPort,
          raftPort: httpPort + 1,
          readyTimeoutMs: 5000,
          log: () => {}
        }),
        /is not the one just started/
      );
    } finally {
      await new Promise((resolve) => orphan.close(resolve));
    }
  });

  /** A fake rqlited answering /readyz at once and /status (with its own pid, or none) as `statusMode` says. */
  function slowStatusBin (name, statusMode) {
    const bin = path.join(dir, name);
    fs.writeFileSync(bin, [
      '#!/usr/bin/env node',
      "const http = require('node:http');",
      "const i = process.argv.indexOf('-http-addr');",
      "const [host, port] = process.argv[i + 1].split(':');",
      'const started = Date.now();',
      'http.createServer((req, res) => {',
      "  const json = (body) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };",
      "  if (req.url.startsWith('/readyz')) return json({});",
      statusMode === 'late'
        // A node still applying its Raft log: /status answers only after 3 s (beyond one 2 s probe).
        ? '  setTimeout(() => json({ os: { pid: process.pid } }), Math.max(0, 3000 - (Date.now() - started)));'
        : '  json({});',
      '}).listen(Number(port), host);',
      "process.on('SIGTERM', () => process.exit(0));",
      ''
    ].join('\n'));
    fs.chmodSync(bin, 0o755);
    return bin;
  }

  it('[RQE4] start() succeeds when its own child answers /status only after a first probe timed out', async () => {
    const { start, stop } = require(SRC);
    const httpPort = await freePort();
    await start({
      coreId: 'rqex4',
      binPath: slowStatusBin('fake-rqlited-late-status', 'late'),
      dataDir: path.join(dir, 'data4'),
      httpPort,
      raftPort: httpPort + 1,
      readyTimeoutMs: 10000,
      log: () => {}
    });
    await stop(() => {});
  });

  /** A fake rqlited of a node whose store is open and that has no leader: `/readyz` 503, `/readyz?noleader` 200, `/status` its pid. */
  function noLeaderBin (name) {
    const bin = path.join(dir, name);
    fs.writeFileSync(bin, [
      '#!/usr/bin/env node',
      "const http = require('node:http');",
      "const i = process.argv.indexOf('-http-addr');",
      "const [host, port] = process.argv[i + 1].split(':');",
      'http.createServer((req, res) => {',
      "  if (req.url.startsWith('/readyz')) { res.writeHead(req.url.includes('noleader') ? 200 : 503); return res.end(); }",
      "  res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ os: { pid: process.pid } }));",
      '}).listen(Number(port), host);',
      "process.on('SIGTERM', () => process.exit(0));",
      ''
    ].join('\n'));
    fs.chmodSync(bin, 0o755);
    return bin;
  }

  /** A data dir with Raft state (`raft.db`), or without. */
  function dataDirWith (name, raftState) {
    const d = path.join(dir, name);
    fs.mkdirSync(d, { recursive: true });
    if (raftState) fs.writeFileSync(path.join(d, 'raft.db'), '');
    return d;
  }

  it('[RQNL6] a start that may go on without a leader: only a node that holds Raft state and does not join; its pid still checked; an rqlited that exits is fatal', async () => {
    const { start, stop } = require(SRC);
    const bin = noLeaderBin('fake-rqlited-noleader');
    const base = { coreId: 'rqnl6', binPath: bin, readyTimeoutMs: 800, bootstrapCluster: false, configuredJoinAddresses: null, log: () => {}, warn: () => {} };
    // Raft state, no join: started without a leader
    let httpPort = await freePort();
    const ready = await start({ ...base, dataDir: dataDirWith('rqnl6-state', true), httpPort, raftPort: httpPort + 1, mayStartWithoutLeader: true });
    assert.deepEqual(ready, { leader: false });
    await stop(() => {});
    // the same without the option: the readiness error
    httpPort = await freePort();
    await assert.rejects(start({ ...base, dataDir: dataDirWith('rqnl6-state-b', true), httpPort, raftPort: httpPort + 1 }), /did not become ready/);
    await stop(() => {});
    // no Raft state (a core that never was part of the platform): the readiness error
    httpPort = await freePort();
    await assert.rejects(start({ ...base, dataDir: dataDirWith('rqnl6-empty', false), httpPort, raftPort: httpPort + 1, mayStartWithoutLeader: true }), /did not become ready/);
    await stop(() => {});
    // a joining start (a non-voter with an empty Raft dir joins through discovery): the readiness error
    httpPort = await freePort();
    const joinDir = dataDirWith('rqnl6-join', false);
    await assert.rejects(start({ ...base, dataDir: joinDir, httpPort, raftPort: httpPort + 1, dnsDomain: 'rqnl6.invalid', discoveryEnabled: true, nonVoter: true, mayStartWithoutLeader: true }), /did not become ready/);
    assert.ok(fs.existsSync(path.join(joinDir, 'join-pending')), 'a joining start');
    await stop(() => {});
    // an rqlited that exits at start: fatal with the option
    httpPort = await freePort();
    const exits = path.join(dir, 'fake-rqlited-exits-rqnl6');
    fs.writeFileSync(exits, '#!/bin/sh\nexit 1\n');
    fs.chmodSync(exits, 0o755);
    await assert.rejects(start({ ...base, binPath: exits, dataDir: dataDirWith('rqnl6-exits', true), httpPort, raftPort: httpPort + 1, mayStartWithoutLeader: true }), /rqlited exited before becoming ready/);
  });

  it('[RQE5] start() refuses, and stops its child, when /status never gives a pid while the child is alive', async () => {
    const { start } = require(SRC);
    const httpPort = await freePort();
    await assert.rejects(
      start({
        coreId: 'rqex5',
        binPath: slowStatusBin('fake-rqlited-no-pid', 'none'),
        dataDir: path.join(dir, 'data5'),
        httpPort,
        raftPort: httpPort + 1,
        readyTimeoutMs: 3000,
        log: () => {}
      }),
      /its \/status gave no pid within/
    );
  });
});
