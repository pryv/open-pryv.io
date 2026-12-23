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
 * Does a running rqlited pick up a renewed node certificate + key for its Raft
 * TLS without a restart?
 *
 * Two real rqlited processes on Raft mTLS, each node with its own certificate.
 * The certificate served on a node's Raft port is read with `tls.connect`
 * before and after the files are replaced by rename, the way a renewal would
 * install them. Covered:
 * - the server side picks the new pair up at the next handshake, same process;
 * - writes keep replicating to the other node across the swap;
 * - key and certificate renamed 200 ms apart: the prior pair is served in the
 *   window, never a handshake failure;
 * - a pair whose files are not newer (mtime) than the loaded pair is NOT picked
 *   up until a file's mtime moves forward;
 * - the client side (outgoing Raft and cluster connections): once the first
 *   certificate has EXPIRED, the node that kept running reconnects to its
 *   restarted peer, which only works with the renewed certificate.
 *
 * Opt-in (two rqlited processes, about a minute, mostly waiting for the
 * first certificate to expire): RQLITE_CERT_RELOAD=1. rqlited from
 * `bin-ext/rqlited` or RQLITED_BIN; openssl on PATH (with `x509 -not_after`
 * for the expiry case, which is skipped otherwise). Ports: four from
 * RQLITE_CERT_RELOAD_PORT_BASE, else 14011 shifted by this checkout's rqlite
 * port offset (beside the two-node mTLS test's 14001-14004).
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const tls = require('node:tls');
const crypto = require('node:crypto');
const { spawn, spawnSync, execFileSync } = require('node:child_process');

const { buildArgs } = require('../src/rqliteProcess.ts');

const ENABLED = process.env.RQLITE_CERT_RELOAD === '1';
const RQLITED_BIN = process.env.RQLITED_BIN || path.resolve(__dirname, '../../../../bin-ext/rqlited');
// Lifetime of the first certificates; the expiry case waits for its end.
const FIRST_CERT_SECONDS = Number(process.env.RQLITE_CERT_RELOAD_FIRST_CERT_SECONDS || 45);
const BOOT_TIMEOUT_MS = 30_000;

describe('[RQCRL] rqlited Raft TLS certificate reload without restart', function () {
  this.timeout(300_000);

  let tmpDir;
  let caPem;
  let probe; // { key, cert } of a client certificate for the probe connections
  let notAfterSupported;
  let firstNotAfter; // Date
  let ports;
  const nodes = {}; // name -> { proc, dir, ports, args, logs }
  let gen = 1;

  before(async function () {
    if (!ENABLED) {
      console.log('  skipping: set RQLITE_CERT_RELOAD=1 to run (two rqlited processes, about a minute)');
      this.skip();
    }
    const { requireRqlited } = require('test-helpers/src/requireRqlited.ts');
    requireRqlited(RQLITED_BIN, this, '[RQCRL] rqlited certificate reload');
    execFileSync('openssl', ['version'], { stdio: 'ignore' });
    const help = spawnSync('openssl', ['x509', '-help'], { encoding: 'utf8' });
    notAfterSupported = /-not_after/.test(String(help.stdout) + String(help.stderr));

    ports = portPlan();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pryv-rqlite-reload-'));
    makeCa(tmpDir);
    caPem = fs.readFileSync(path.join(tmpDir, 'ca.crt'));
    firstNotAfter = new Date(Date.now() + FIRST_CERT_SECONDS * 1000);
    issue(tmpDir, 'probe', 'probe', {});
    issue(tmpDir, 'probe-short', 'probe-short', notAfterSupported ? { notAfter: firstNotAfter } : {});
    probe = readPair(tmpDir, 'probe');

    for (const name of ['a', 'b']) {
      const dir = path.join(tmpDir, name);
      fs.mkdirSync(dir);
      issue(dir, 'node', 'node-' + name, notAfterSupported ? { notAfter: firstNotAfter } : {});
    }

    nodes.a = startNode('a', ports.a, null);
    await waitForReady(nodes.a);
    nodes.b = startNode('b', ports.b, [`127.0.0.1:${ports.a.raft}`]);
    await waitForReady(nodes.b);
    await waitForClusterSize(httpUrl(nodes.a), 2, 30_000);
  });

  after(async function () {
    this.timeout(20_000);
    for (const n of Object.values(nodes)) await stopProc(n.proc);
    if (tmpDir != null) fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('[RQCR1] each node serves its own first certificate and the cluster replicates', async () => {
    for (const name of ['a', 'b']) {
      const r = await probeRaft(nodes[name]);
      assert.equal(r.ok, true, JSON.stringify(r));
      assert.equal(r.fp, fingerprint(path.join(nodes[name].dir, 'node.crt')));
    }
    await exec(httpUrl(nodes.a), [['CREATE TABLE IF NOT EXISTS t (k INTEGER PRIMARY KEY, v TEXT)']]);
  });

  it('[RQCR2] a renamed-in pair is served at the next handshake by the same process, and writes keep replicating', async () => {
    const node = nodes.a;
    const pid = node.proc.pid;
    const before = fingerprint(path.join(node.dir, 'node.crt'));
    const next = prepareNext(node, 'node-a');

    // Writes on the leader during the swap, read back on the other node.
    const leader = await findLeader();
    const other = leader === nodes.a ? nodes.b : nodes.a;
    const writing = { on: true };
    let written = 0;
    const writer = (async () => {
      while (writing.on) {
        await exec(httpUrl(leader), [['INSERT INTO t (v) VALUES (?)', 'swap-' + written]]);
        written++;
        await sleep(50);
      }
    })();

    await sleep(300);
    fs.renameSync(next.key, path.join(node.dir, 'node.key'));
    fs.renameSync(next.cert, path.join(node.dir, 'node.crt'));
    const swappedAt = Date.now();
    const served = await waitForServed(node, next.fp, 5000);
    const ms = Date.now() - swappedAt;
    await sleep(500);
    writing.on = false;
    await writer;

    assert.notEqual(next.fp, before);
    assert.equal(served.fp, next.fp, 'the new certificate is served');
    assert.equal(node.proc.pid, pid);
    assert.equal(node.proc.exitCode, null, 'no restart');
    assert(node.logs.some(l => /reloading certificate/.test(l)), 'rqlited logged the reload');
    console.log(`      new certificate served ${ms} ms after the rename; ${written} writes during the swap`);

    const rows = await query(httpUrl(other), [['SELECT COUNT(*) FROM t WHERE v LIKE \'swap-%\'']]);
    assert.equal(rows[0][0], written, 'every write made during the swap replicated to the other node');
  });

  it('[RQCR3] key and certificate renamed 200 ms apart: the prior pair is served in the window, never a failed handshake', async () => {
    for (const [node, first] of [[nodes.b, 'key'], [nodes.a, 'cert']]) {
      const prior = fingerprint(path.join(node.dir, 'node.crt'));
      const next = prepareNext(node, 'node-' + node.name);
      const logsBefore = node.logs.length;
      const firstPath = first === 'key' ? next.key : next.cert;
      const secondPath = first === 'key' ? next.cert : next.key;
      fs.renameSync(firstPath, path.join(node.dir, first === 'key' ? 'node.key' : 'node.crt'));
      const windowResults = [];
      const windowEnd = Date.now() + 200;
      while (Date.now() < windowEnd) {
        windowResults.push(await probeRaft(node));
        await sleep(10);
      }
      fs.renameSync(secondPath, path.join(node.dir, first === 'key' ? 'node.crt' : 'node.key'));
      const served = await waitForServed(node, next.fp, 5000);

      assert(windowResults.length > 3, 'probed during the window');
      for (const r of windowResults) {
        assert.equal(r.ok, true, `handshake failed in the window: ${JSON.stringify(r)}`);
        assert.equal(r.fp, prior, 'the prior certificate is served in the window');
      }
      assert.equal(served.fp, next.fp);
      const failed = node.logs.slice(logsBefore).find(l => /failed to reload certificate/.test(l));
      assert(failed != null, 'rqlited reported the mismatched pair and kept the prior one');
      console.log(`      node ${node.name}, ${first} first: ${windowResults.length} handshakes in the window, all on the prior certificate`);
      console.log(`      rqlited: ${failed.replace(/\S*pryv-rqlite-reload-\S*/g, '<tmp>')}`);
    }
  });

  it('[RQCR4] a pair whose files are not newer than the loaded pair is not picked up until an mtime moves forward', async () => {
    const node = nodes.b;
    const prior = fingerprint(path.join(node.dir, 'node.crt'));
    const next = prepareNext(node, 'node-b');
    const past = new Date(Date.now() - 3600_000);
    fs.utimesSync(next.key, past, past);
    fs.utimesSync(next.cert, past, past);
    fs.renameSync(next.key, path.join(node.dir, 'node.key'));
    fs.renameSync(next.cert, path.join(node.dir, 'node.crt'));
    await sleep(500);
    const stale = await probeRaft(node);
    assert.equal(stale.ok, true);
    assert.equal(stale.fp, prior, 'files with an older mtime are not reloaded');

    const now = new Date();
    fs.utimesSync(path.join(node.dir, 'node.crt'), now, now);
    const served = await waitForServed(node, next.fp, 5000);
    assert.equal(served.fp, next.fp, 'reloaded once the mtime moved forward');
  });

  it('[RQCR5] after the first certificate expired, the node that kept running reconnects to its restarted peer with the renewed certificate', async function () {
    if (!notAfterSupported) {
      console.log('      skipping: openssl without x509 -not_after');
      this.skip();
    }
    const wait = firstNotAfter.getTime() + 3000 - Date.now();
    if (wait > 0) {
      console.log(`      waiting ${Math.round(wait / 1000)} s for the first certificates to expire`);
      await sleep(wait);
    }
    // The expiry is enforced: a client certificate of the same lifetime is refused.
    const refused = await probeRaft(nodes.a, { pair: readPair(tmpDir, 'probe-short'), waitAfterMs: 1500 });
    assert.equal(refused.ok, false, 'an expired client certificate is refused: ' + JSON.stringify(refused));

    // Restart one node; the other one (running since before the swaps) must
    // dial it again, on new connections, with its renewed certificate.
    let attempt = 0;
    let survivor;
    while (true) {
      attempt++;
      const leader = await findLeader();
      survivor = leader;
      const restarted = leader === nodes.a ? nodes.b : nodes.a;
      await restartNode(restarted);
      await waitForClusterSize(httpUrl(survivor), 2, 30_000);
      await waitForClusterSize(httpUrl(restarted), 2, 30_000);
      const newLeader = await findLeader();
      console.log(`      attempt ${attempt}: restarted node ${restarted.name}, survivor ${survivor.name}, leader afterwards ${newLeader.name}`);
      // Survivor elected leader: its outgoing Raft connections to the restarted
      // node carried its certificate. Otherwise try once more.
      if (newLeader === survivor || attempt >= 3) {
        if (newLeader !== survivor) console.log('      survivor never re-elected: its outgoing Raft dialer is covered by the /nodes and forwarding checks only');
        break;
      }
    }
    // The survivor's cluster dialer: /nodes from the survivor reaches the restarted node.
    const nodesView = await (await fetch(httpUrl(survivor) + '/nodes?nonvoters')).json();
    for (const n of Object.values(nodesView)) assert.equal(n.reachable, true, JSON.stringify(nodesView));
    // Writes through each node, strong reads on the other.
    for (const [w, r] of [[nodes.a, nodes.b], [nodes.b, nodes.a]]) {
      await exec(httpUrl(w), [['INSERT INTO t (v) VALUES (?)', 'after-expiry-' + w.name]]);
      const rows = await query(httpUrl(r), [['SELECT COUNT(*) FROM t WHERE v = ?', 'after-expiry-' + w.name]]);
      assert.equal(rows[0][0], 1);
    }
    for (const name of ['a', 'b']) {
      const r = await probeRaft(nodes[name]);
      assert.equal(r.ok, true, 'each node serves a valid certificate after the expiry');
    }
  });

  // --- helpers that use the suite state ---

  function startNode (name, p, joinAddresses) {
    const dir = path.join(tmpDir, name);
    const dataDir = path.join(dir, 'data');
    fs.mkdirSync(dataDir, { recursive: true });
    const args = buildArgs({
      coreId: 'node-' + name,
      dataDir,
      httpPort: p.http,
      raftPort: p.raft,
      coreIp: '127.0.0.1',
      joinAddresses,
      tls: {
        caFile: path.join(tmpDir, 'ca.crt'),
        certFile: path.join(dir, 'node.crt'),
        keyFile: path.join(dir, 'node.key'),
        verifyClient: true
      }
    });
    const node = { name, dir, ports: p, args, logs: [] };
    spawnInto(node);
    return node;
  }

  async function restartNode (node) {
    await stopProc(node.proc);
    spawnInto(node);
    await waitForReady(node);
  }

  function prepareNext (node, cn) {
    gen++;
    const base = 'next-' + gen;
    issue(node.dir, base, cn, {});
    const key = path.join(node.dir, 'node.key.next');
    const cert = path.join(node.dir, 'node.crt.next');
    fs.renameSync(path.join(node.dir, base + '.key'), key);
    fs.renameSync(path.join(node.dir, base + '.crt'), cert);
    return { key, cert, fp: fingerprint(cert) };
  }

  async function findLeader () {
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      for (const n of Object.values(nodes)) {
        try {
          const status = await (await fetch(httpUrl(n) + '/status')).json();
          if (status?.store?.raft?.state === 'Leader') return n;
        } catch { /* restarting */ }
      }
      await sleep(200);
    }
    throw new Error('no leader');
  }

  function probeRaft (node, { pair = probe, waitAfterMs = 0 } = {}) {
    return probeTls(node.ports.raft, caPem, pair, waitAfterMs);
  }

  async function waitForServed (node, fp, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    let last = null;
    while (Date.now() < deadline) {
      last = await probeRaft(node);
      if (last.ok && last.fp === fp) return last;
      await sleep(10);
    }
    return last;
  }
});

// --- process helpers ---

function spawnInto (node) {
  const proc = spawn(RQLITED_BIN, node.args, { stdio: ['ignore', 'pipe', 'pipe'] });
  const push = (d) => { for (const l of d.toString().split('\n')) if (l.trim() !== '') node.logs.push(`[${node.name}] ${l}`); };
  proc.stdout.on('data', push);
  proc.stderr.on('data', push);
  node.proc = proc;
}

async function stopProc (proc) {
  if (proc == null || proc.exitCode != null) return;
  await new Promise((resolve) => {
    proc.once('exit', () => resolve());
    proc.kill('SIGTERM');
    setTimeout(() => { if (proc.exitCode == null) proc.kill('SIGKILL'); }, 5000).unref();
  });
}

function httpUrl (node) {
  return `http://127.0.0.1:${node.ports.http}`;
}

async function waitForReady (node) {
  const start = Date.now();
  while (Date.now() - start < BOOT_TIMEOUT_MS) {
    try {
      const res = await fetch(httpUrl(node) + '/readyz');
      if (res.ok) return;
    } catch { /* not up yet */ }
    await sleep(200);
  }
  console.log(node.logs.slice(-40).join('\n'));
  throw new Error(`rqlited ${node.name} not ready within ${BOOT_TIMEOUT_MS} ms`);
}

async function waitForClusterSize (url, size, timeoutMs) {
  const start = Date.now();
  let last = null;
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(url + '/nodes?nonvoters');
      if (res.ok) {
        last = await res.json();
        const all = Object.values(last);
        if (all.length >= size && all.every(n => n.reachable === true)) return;
      }
    } catch { /* not up yet */ }
    await sleep(300);
  }
  throw new Error(`cluster at ${url} not at size ${size} within ${timeoutMs} ms; last /nodes=${JSON.stringify(last)}`);
}

async function exec (url, statements) {
  const res = await fetch(url + '/db/execute', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(statements)
  });
  const body = await res.json();
  assert.equal(res.status, 200, JSON.stringify(body));
  assert(!body.results.some(r => r.error), JSON.stringify(body));
  return body;
}

async function query (url, statements) {
  const res = await fetch(url + '/db/query?level=strong', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(statements)
  });
  const body = await res.json();
  assert.equal(res.status, 200, JSON.stringify(body));
  return body.results[0].values || [];
}

/**
 * One TLS handshake to a Raft port with a client certificate. Returns the
 * fingerprint of the certificate the server presented. With `waitAfterMs`,
 * waits that long after the handshake for a refusal of the client certificate
 * (TLS 1.3 reports it after the client side completed).
 */
function probeTls (port, ca, pair, waitAfterMs) {
  return new Promise((resolve) => {
    let fp = null;
    let done = false;
    const socket = tls.connect({ host: '127.0.0.1', port, ca, key: pair.key, cert: pair.cert, servername: 'localhost' });
    const finish = (r) => {
      if (done) return;
      done = true;
      socket.destroy();
      resolve(r);
    };
    socket.once('secureConnect', () => {
      fp = socket.getPeerX509Certificate()?.fingerprint256 ?? null;
      if (!waitAfterMs) return finish({ ok: true, fp });
      setTimeout(() => finish({ ok: true, fp }), waitAfterMs);
    });
    socket.once('error', (e) => finish({ ok: false, fp, error: e.message }));
    socket.setTimeout(5000, () => finish({ ok: false, fp, error: 'timeout' }));
  });
}

// --- PKI helpers ---

function makeCa (dir) {
  const key = path.join(dir, 'ca.key');
  execFileSync('openssl', ['ecparam', '-name', 'prime256v1', '-genkey', '-noout', '-out', key]);
  execFileSync('openssl', ['req', '-x509', '-new', '-key', key, '-days', '2', '-out', path.join(dir, 'ca.crt'),
    '-subj', '/CN=pryv-test-reload-ca']);
}

/** `<dir>/<base>.key` + `<dir>/<base>.crt`, signed by the suite CA. */
function issue (dir, base, cn, { notAfter = null }) {
  const caDir = findCaDir(dir);
  const key = path.join(dir, base + '.key');
  const csr = path.join(dir, base + '.csr');
  const ext = path.join(dir, base + '.ext');
  execFileSync('openssl', ['ecparam', '-name', 'prime256v1', '-genkey', '-noout', '-out', key]);
  execFileSync('openssl', ['req', '-new', '-key', key, '-out', csr, '-subj', '/CN=' + cn]);
  fs.writeFileSync(ext, 'subjectAltName = IP:127.0.0.1, DNS:localhost\n');
  const validity = notAfter == null
    ? ['-days', '1']
    : ['-not_before', asn1Time(new Date(Date.now() - 3600_000)), '-not_after', asn1Time(notAfter)];
  execFileSync('openssl', ['x509', '-req', '-in', csr, '-CA', path.join(caDir, 'ca.crt'), '-CAkey', path.join(caDir, 'ca.key'),
    '-set_serial', '0x' + crypto.randomBytes(8).toString('hex'), '-out', path.join(dir, base + '.crt'),
    ...validity, '-extfile', ext], { stdio: ['ignore', 'ignore', 'pipe'] });
  fs.rmSync(csr);
  fs.rmSync(ext);
}

function findCaDir (dir) {
  return fs.existsSync(path.join(dir, 'ca.key')) ? dir : path.dirname(dir);
}

function asn1Time (d) {
  return d.toISOString().replace(/[-:T]/g, '').slice(0, 14) + 'Z';
}

function readPair (dir, base) {
  return { key: fs.readFileSync(path.join(dir, base + '.key')), cert: fs.readFileSync(path.join(dir, base + '.crt')) };
}

function fingerprint (certPath) {
  return new crypto.X509Certificate(fs.readFileSync(certPath)).fingerprint256;
}

function portPlan () {
  let base = Number(process.env.RQLITE_CERT_RELOAD_PORT_BASE || 0);
  if (!base) {
    require('test-helpers/src/api-server-tests-config.ts');
    const { getConfigUnsafe } = require('@pryv/boiler');
    const url = getConfigUnsafe(true).get('storages:engines:rqlite:url') || 'http://localhost:4001';
    base = 14011 + (Number(new URL(url).port || 4001) - 4001);
  }
  return { a: { http: base, raft: base + 1 }, b: { http: base + 2, raft: base + 3 } };
}

function sleep (ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}
