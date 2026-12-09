/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

// A connection to the broker port counts only once the broker said `welcome`:
// another service bound to that port must not leave the process waiting
// forever, and publications made before the welcome must not be lost. The
// broker, for its part, must not buffer without bound for a subscriber that
// stopped reading.

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
require('test-helpers/src/api-server-tests-config.ts');
require('api-server/test/unit/test-helper');
const assert = require('node:assert');
const net = require('node:net');
const { getConfig } = require('@pryv/boiler');

const tcpPubsub = require('../src/tcp_pubsub.ts');
const { describeBindError } = require('test-helpers/src/portHolder.ts');

// A server on the broker port; `state.mode` decides how a NEW connection is
// served: 'silent' (accepts, never writes, reads nothing: another service),
// 'garbage' (writes a line that is not ours, as a NATS server greets) or
// 'broker' (speaks the protocol, its welcome delayed by `state.welcomeDelayMs`).
function makeServer (port) {
  const state = { mode: 'silent', welcomeDelayMs: 0, pubs: [], subs: [] };
  const sockets = new Set();
  let nextCid = 1;
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('error', () => {});
    socket.on('close', () => sockets.delete(socket));
    if (state.mode === 'silent') return;
    if (state.mode === 'garbage') { socket.write('INFO {"server_id":"not-pryv"}\r\n'); return; }
    const cid = 'w' + (nextCid++);
    const welcome = () => { if (!socket.destroyed) socket.write(JSON.stringify({ t: 'welcome', cid }) + '\n'); };
    if (state.welcomeDelayMs > 0) setTimeout(welcome, state.welcomeDelayMs); else welcome();
    let buffer = '';
    socket.on('data', (chunk) => {
      buffer += chunk.toString();
      let nl;
      while ((nl = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        if (line.length === 0) continue;
        const msg = JSON.parse(line);
        if (msg.t === 'sub') {
          state.subs.push(msg.scope);
          socket.write(JSON.stringify({ t: 'subok', scope: msg.scope, n: msg.n }) + '\n');
        } else if (msg.t === 'ping') {
          socket.write(JSON.stringify({ t: 'pong' }) + '\n');
        } else if (msg.t === 'pub') {
          state.pubs.push(msg.event);
        }
      }
    });
  });
  return {
    state,
    listen () {
      return new Promise((resolve, reject) => {
        const rejectDescribed = (err) => reject(describeBindError(err, port, 'tcpBroker:port'));
        server.once('error', rejectDescribed);
        server.listen(port, '127.0.0.1', () => { server.removeListener('error', rejectDescribed); resolve(); });
      });
    },
    close () {
      return new Promise((resolve) => {
        for (const s of sockets) s.destroy();
        sockets.clear();
        server.close(() => resolve());
      });
    }
  };
}

function waitFor (predicate, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const timer = setInterval(() => {
      if (predicate()) { clearInterval(timer); resolve(); } else if (Date.now() - started > timeoutMs) { clearInterval(timer); reject(new Error('timeout waiting for condition')); }
    }, 25);
  });
}

function sleep (ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

// Settles with `promise`, or rejects after `ms` (a hang shows as a clear failure).
function within (promise, ms, what) {
  let timer;
  const expired = new Promise((resolve, reject) => { timer = setTimeout(() => reject(new Error(what + ' did not settle within ' + ms + ' ms')), ms); });
  return Promise.race([promise, expired]).finally(() => clearTimeout(timer));
}

describe('[TCWT] TcpPubsub: a connection counts once the broker said welcome', function () {
  this.timeout(20000);
  let port;
  let srv;

  before(async () => {
    const config = await getConfig();
    port = config.get('tcpBroker:port');
  });

  beforeEach(async () => {
    tcpPubsub._closeForTests();
    tcpPubsub._setWelcomeTimeoutForTests(300);
    srv = makeServer(port);
    await srv.listen();
  });

  afterEach(async () => {
    tcpPubsub._closeForTests();
    tcpPubsub._setWelcomeTimeoutForTests(2000);
    if (srv) await srv.close();
  });

  async function failsThenConnectsOnceABrokerAnswers () {
    const states = [];
    const remove = tcpPubsub.onConnectionStateChange((state) => states.push(state));
    try {
      await within(tcpPubsub.init(), 3000, 'init()');
      assert.strictEqual(tcpPubsub._isConnectedForTests(), false, 'no welcome: not connected');
      await waitFor(() => states.includes('disconnected'));
      srv.state.mode = 'broker';
      await waitFor(() => tcpPubsub._isConnectedForTests(), 8000);
      await waitFor(() => states.includes('reconnected'));
    } finally {
      remove();
    }
  }

  it('[TCWT1] a port that accepts and stays silent fails the attempt in bounded time; the reconnects reach a broker started later', async () => {
    await failsThenConnectsOnceABrokerAnswers();
  });

  it('[TCWT2] a port that answers with a line that is not ours is handled the same way', async () => {
    srv.state.mode = 'garbage';
    await failsThenConnectsOnceABrokerAnswers();
  });

  it('[TCWT3] a publication made while a connect attempt is in flight is not lost when that attempt fails', async () => {
    const firstAttempt = tcpPubsub.init(); // the silent server holds this attempt for 300 ms
    await sleep(100);
    await tcpPubsub.deliver('tcwt3-scope', 'evt-tcwt3', '');
    await within(firstAttempt, 3000, 'init()');
    srv.state.mode = 'broker';
    await waitFor(() => srv.state.pubs.includes('evt-tcwt3'), 8000);
  });

  it('[TCWT4] a subscription and a publication made before the welcome are sent on it, the subscription first', async () => {
    tcpPubsub._setWelcomeTimeoutForTests(2000);
    srv.state.mode = 'broker';
    srv.state.welcomeDelayMs = 400;
    const firstAttempt = tcpPubsub.init();
    await sleep(100);
    const sub = await tcpPubsub.subscribe('tcwt4-scope', { _emit () {} });
    await tcpPubsub.deliver('tcwt4-scope', 'evt-tcwt4', '');
    await within(firstAttempt, 3000, 'init()');
    await waitFor(() => srv.state.pubs.includes('evt-tcwt4'));
    assert.deepStrictEqual(srv.state.subs, ['tcwt4-scope']);
    await waitFor(() => sub.isConfirmed());
  });

  it('[TCFP] flushPublished waits for a connect under way, then answers routed', async () => {
    tcpPubsub._setWelcomeTimeoutForTests(2000);
    srv.state.mode = 'broker';
    srv.state.welcomeDelayMs = 500;
    tcpPubsub.init();
    await sleep(100); // the client exists, its welcome is pending
    tcpPubsub.deliver('tcfp-scope', 'evt-tcfp', '');
    assert.strictEqual(await tcpPubsub.flushPublished(3000), 'routed');
    assert.ok(srv.state.pubs.includes('evt-tcfp'), 'the publication reached the broker before the answer');
  });

  it('[TCFU1] flushPublished on a port that never welcomes answers unreachable once the attempt under way failed, not at its timeout', async () => {
    tcpPubsub.init(); // the silent server holds this attempt for 300 ms
    const started = Date.now();
    assert.strictEqual(await tcpPubsub.flushPublished(6000), 'unreachable');
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 3000, 'answered after ' + elapsed + ' ms');
    // Called again, with no attempt under way: at once.
    const again = Date.now();
    assert.strictEqual(await tcpPubsub.flushPublished(6000), 'unreachable');
    assert.ok(Date.now() - again < 1000, 'second answer after ' + (Date.now() - again) + ' ms');
  });
});

describe('[TCBL] TcpPubsub broker: a subscriber that stops reading', function () {
  this.timeout(20000);
  let port;
  let reader;

  before(async () => {
    const config = await getConfig();
    port = config.get('tcpBroker:port');
  });

  afterEach(() => {
    if (reader) reader.destroy();
    reader = null;
    tcpPubsub._setSubscriberBacklogLimitForTests(32 * 1024 * 1024);
    tcpPubsub._closeForTests();
  });

  it('[TCBL1] is disconnected once its unread backlog passes the limit; the other clients stay connected', async () => {
    tcpPubsub._closeForTests();
    await tcpPubsub.init(); // the port is free: this process is the broker
    await waitFor(() => tcpPubsub._isConnectedForTests());
    tcpPubsub._setSubscriberBacklogLimitForTests(64 * 1024);

    // A subscriber that subscribes, then stops reading.
    reader = net.createConnection({ port, host: '127.0.0.1' });
    let closed = false;
    reader.on('close', () => { closed = true; });
    reader.on('error', () => {});
    await new Promise((resolve) => {
      let buffer = '';
      let subSent = false;
      const onData = (chunk) => {
        buffer += chunk.toString();
        if (buffer.includes('"welcome"') && !subSent) {
          subSent = true;
          reader.write(JSON.stringify({ t: 'sub', scope: 'tcbl-scope', n: 1 }) + '\n');
        }
        if (buffer.includes('"subok"')) { reader.removeListener('data', onData); reader.pause(); resolve(); }
      };
      reader.on('data', onData);
    });

    // More than the kernel buffers of both ends hold.
    const payload = 'x'.repeat(64 * 1024);
    for (let i = 0; i < 800; i++) {
      await tcpPubsub.deliver('tcbl-scope', 'evt-tcbl', payload);
      if (i % 20 === 0) await sleep(10);
    }
    // Reading again: what the kernel holds comes in, then the end of the
    // connection if the broker dropped it (without the limit it never does).
    reader.resume();
    await waitFor(() => closed, 8000);
    assert.strictEqual(tcpPubsub._isConnectedForTests(), true, 'the broker keeps serving the other clients');
  });
});
