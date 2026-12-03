/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * [WRRS] the rolling restart of a core's workers, on a real cluster (a
 * primary process wired as bin/master.js wires it, two HTTP workers on one
 * port): the port keeps answering while each worker is replaced, the old
 * pids are gone, no exit is counted as a crash; a replacement that dies
 * before it listens stops the run and the old workers keep serving.
 */

import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const PRIMARY = fileURLToPath(new URL('../fixtures/rolling-restart/primary.js', import.meta.url));

async function freePort () {
  return await new Promise((resolve, reject) => {
    const server = net.createServer();
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
    server.on('error', reject);
  });
}

function get (port) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/', agent: false, timeout: 2000 }, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve({ ok: res.statusCode === 200, pid: body }));
    });
    req.on('error', (err) => resolve({ ok: false, error: err.message }));
    req.on('timeout', () => { req.destroy(); resolve({ ok: false, error: 'timeout' }); });
  });
}

async function startPrimary () {
  const port = await freePort();
  const child = fork(PRIMARY, [], { env: { ...process.env, RR_PORT: String(port) }, stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  const messages = [];
  const waiters = [];
  child.on('message', (m) => {
    messages.push(m);
    for (const w of waiters.splice(0)) w();
  });
  const next = async (op) => {
    for (let i = 0; i < 600; i++) {
      const found = messages.find((m) => m.op === op);
      if (found != null) return found;
      await new Promise((resolve) => { waiters.push(resolve); setTimeout(resolve, 100); });
    }
    throw new Error('no ' + op + ' from the primary');
  };
  const ready = await next('ready');
  return { child, port, ready, next, stop: () => { child.send({ op: 'stop' }); } };
}

describe('[WRRS] rolling restart of the workers', function () {
  this.timeout(60000);

  it('[WRRS1] two workers replaced one at a time: the port keeps answering, the old pids are gone, no crash counted', async () => {
    const p = await startPrimary();
    try {
      assert.equal(p.ready.pids.length, 2);
      assert.equal((await get(p.port)).ok, true);
      const run = { stop: false };
      let failures = 0;
      let answered = 0;
      const seen = new Set();
      const load = (async () => {
        while (!run.stop) {
          const r = await get(p.port);
          if (r.ok) { answered++; seen.add(r.pid); } else failures++;
        }
      })();
      p.child.send({ op: 'restart' });
      const done = await p.next('done');
      run.stop = true;
      await load;
      assert.equal(done.reply.started, true, 'the request is answered at once, the run starts');
      assert.equal(done.reply.state.state, 'running');
      assert.equal(done.againStarted, false, 'one run at a time');
      assert.equal(done.state.state, 'done', JSON.stringify(done.state));
      assert.deepEqual({ total: done.state.total, replaced: done.state.replaced }, { total: 2, replaced: 2 });
      assert.equal(done.pids.length, 2, 'two workers again');
      for (const pid of p.ready.pids) assert.ok(!done.pids.includes(pid), 'old worker ' + pid + ' is gone');
      assert.equal(done.crashes, 0, 'no exit counted as a crash');
      assert.equal(done.forks, 4, 'two forks at start, one per replaced worker');
      assert.equal(failures, 0, 'every request answered during the restart (' + answered + ' answered)');
      assert.ok(answered > 5, 'requests ran during the restart');
      assert.ok(done.pids.some((pid) => seen.has(String(pid))), 'a new worker answered');
    } finally {
      p.stop();
    }
  });

  it('[WRRS2] a replacement that dies before it listens stops the run: the old workers keep serving, nothing counted as a crash nor forked again', async () => {
    const p = await startPrimary();
    try {
      p.child.send({ op: 'restart', failReplacement: true });
      const done = await p.next('done');
      assert.equal(done.state.state, 'failed');
      assert.match(done.state.error, /died before it listened/);
      assert.equal(done.state.replaced, 0);
      assert.deepEqual(done.pids, p.ready.pids, 'the old workers still run');
      assert.equal(done.crashes, 0);
      assert.equal(done.forks, 3, 'one failed replacement, not forked again');
      assert.equal((await get(p.port)).ok, true);
    } finally {
      p.stop();
    }
  });
});
