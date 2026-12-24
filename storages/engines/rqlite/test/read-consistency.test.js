/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
import assert from 'node:assert';
const require = createRequire(import.meta.url);
const { DBrqlite } = require('../src/DBrqlite.ts');

// Routing- and uniqueness-critical PlatformDB reads must be issued at
// rqlite `strong` read consistency: without it, a `weak` (default) read
// during a leader-core restart / Raft election can serve stale or empty
// node-local state, so core-resolution (`auth.cores`) transiently
// mis-routes a user to the wrong core or reports them unknown.
describe('[RQRC] rqlite read consistency', () => {
  let db;
  let urls;
  let originalFetch;

  // Stub fetch so we capture the request URL without needing a live rqlite.
  // Returns a well-formed rqlite response so callers get a value back.
  function stubFetch (value) {
    urls = [];
    originalFetch = global.fetch;
    global.fetch = async (url) => {
      urls.push(url);
      return {
        ok: true,
        async json () {
          return { results: [{ columns: ['value'], values: value == null ? [] : [[value]] }] };
        },
        async text () { return ''; }
      };
    };
  }

  beforeEach(() => { db = new DBrqlite('http://localhost:4001'); });
  afterEach(() => { if (originalFetch) global.fetch = originalFetch; });

  it('[RQRC1] getUserCore reads at level=strong', async () => {
    stubFetch('core-a');
    const core = await db.getUserCore('alice');
    assert.equal(core, 'core-a');
    assert.equal(urls.length, 1);
    assert.match(urls[0], /[?&]level=strong(&|$)/);
  });

  it('[RQRC2] getUsersUniqueField reads at level=strong', async () => {
    stubFetch('alice');
    const username = await db.getUsersUniqueField('email', 'alice@example.com');
    assert.equal(username, 'alice');
    assert.match(urls[0], /[?&]level=strong(&|$)/);
  });

  it('[RQRC3] getUserIndexedField reads at level=strong', async () => {
    stubFetch('token');
    const value = await db.getUserIndexedField('alice', 'insurancenumber');
    assert.equal(value, 'token');
    assert.match(urls[0], /[?&]level=strong(&|$)/);
  });

  it('[RQRC4] non-routing reads keep the default (no level override)', async () => {
    stubFetch(JSON.stringify({ id: 'core-a' })); // getCoreInfo JSON-parses the value
    await db.getCoreInfo('core-a');
    assert.doesNotMatch(urls[0], /[?&]level=/);
  });

  it('[RQRC5] the cached routing read of getUserCore uses level=linearizable', async () => {
    stubFetch('core-a');
    assert.equal(await db.getUserCore('alice', 'routing'), 'core-a');
    assert.match(urls[0], /[?&]level=linearizable(&|$)/);
  });

  it('[RQRC6] an empty results array (no leader yet) fails a read at every level instead of reading as no row', async () => {
    originalFetch = global.fetch;
    global.fetch = async () => ({ ok: true, async json () { return { results: [] }; }, async text () { return ''; } });
    db.readWaitMs = 0;
    await assert.rejects(db.getUserCore('alice'), /no result at level strong/);
    await assert.rejects(db.getUserCore('alice', 'routing'), /no result at level linearizable/);
    await assert.rejects(db.query('SELECT 1'), { name: 'RqliteNoAnswerError', message: /no result at level default/ });
  });
});

// A read without an answer (no leader, leader unreachable, rqlited not
// reachable) is not "no row": it is sent again for `readWaitMs`, then fails.
describe('[RQNR] rqlite reads without an answer', () => {
  const ANSWERS = [
    { results: [], error: 'dial tcp 127.0.0.1:4002: connect: connection refused' },
    { results: [], error: 'not leader' },
    { results: [] },
    { error: 'leadership lost' },
    { results: [{ columns: ['value'], values: [['x']] }], error: 'leadership lost while committing log' },
    {},
    503,
    'connection'
  ];
  const ROW = { results: [{ columns: ['value'], values: [[JSON.stringify({ id: 'x', value: 'x', expiresAt: Date.now() + 60_000 })]] }] };
  let db, originalFetch, calls, urls;

  function answer (bodies) {
    calls = 0;
    urls = [];
    global.fetch = async (url) => {
      urls.push(url);
      const body = bodies[Math.min(calls++, bodies.length - 1)];
      if (body === 'connection') throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
      if (typeof body === 'number') return { ok: false, status: body, async text () { return 'leader not found'; } };
      return { ok: true, async json () { return body; }, async text () { return ''; } };
    };
  }

  beforeEach(() => { db = new DBrqlite('http://localhost:4001'); db.readWaitMs = 0; originalFetch = global.fetch; });
  afterEach(() => { global.fetch = originalFetch; });

  const READS = [
    ['query', (d) => d.query('SELECT 1')],
    ['getCoreInfo', (d) => d.getCoreInfo('core-a')],
    ['getInvitationToken', (d) => d.getInvitationToken('t')],
    ['getDnsRecord', (d) => d.getDnsRecord('www')],
    ['getAccessState', (d) => d.getAccessState('k')],
    ['getPlatformKv', (d) => d.getPlatformKv('oauth-client/x')],
    ['getAllCoreInfos', (d) => d.getAllCoreInfos()],
    ['listPlatformKvEntries', (d) => d.listPlatformKvEntries('oauth-client/')]
  ];

  it('[RQNR1] every unanswered body, HTTP 503 and a refused connection reject at the default level, one call each', async () => {
    for (const body of ANSWERS) {
      for (const [name, read] of READS) {
        answer([body]);
        await assert.rejects(read(db), { name: 'RqliteNoAnswerError', message: /no result at level default/ }, name + ' ' + JSON.stringify(body));
        assert.equal(calls, 1, name + ' ' + JSON.stringify(body));
      }
    }
  });

  it('[RQNR2] an answered result without rows is still "no row"', async () => {
    for (const body of [{ results: [{ columns: ['value'] }] }, { results: [{}] }, { results: [{ columns: ['value'], values: [] }] }]) {
      answer([body]);
      assert.deepEqual(await db.query('SELECT 1'), [], JSON.stringify(body));
      answer([body]);
      assert.equal(await db.getCoreInfo('core-a'), null, JSON.stringify(body));
      answer([body]);
      assert.deepEqual(await db.getAllCoreInfos(), [], JSON.stringify(body));
    }
  });

  it('[RQNR3] within the wait, an unanswered read is sent again until answered; an SQL error or another HTTP failure is not', async () => {
    db.readWaitMs = 3000;
    answer([{ results: [] }, 'connection', ROW]);
    assert.deepEqual(await db.getCoreInfo('core-a'), JSON.parse(ROW.results[0].values[0][0]));
    assert.equal(calls, 3);
    answer([{ results: [{ error: 'no such table: keyValue' }] }, ROW]);
    await assert.rejects(db.query('SELECT 1'), /^Error: rqlite SQL error: no such table/);
    assert.equal(calls, 1);
    answer([500, ROW]);
    await assert.rejects(db.query('SELECT 1'), /rqlite query failed \(500\)/);
    assert.equal(calls, 1);
  });

  it('[RQNR4] the wait is bounded; after a wait in vain the next read makes one attempt; an answered read restores the wait', async () => {
    db.readWaitMs = 250;
    answer([{ results: [] }]);
    const started = Date.now();
    await assert.rejects(db.query('SELECT 1'), { name: 'RqliteNoAnswerError' });
    assert.ok(calls >= 2 && calls <= 4, String(calls));
    assert.ok(Date.now() - started < 1000);
    answer([{ results: [] }, ROW]);
    await assert.rejects(db.query('SELECT 1'), { name: 'RqliteNoAnswerError' });
    assert.equal(calls, 1, 'one attempt while the outage lasts');
    answer([ROW]);
    await db.query('PRAGMA integrity_check', undefined, 'none');
    answer([{ results: [] }, ROW]);
    await assert.rejects(db.query('SELECT 1'), { name: 'RqliteNoAnswerError' });
    assert.equal(calls, 1, 'a node-local read answered without a leader does not end the outage');
    answer([ROW]);
    await db.query('SELECT 1');
    answer([{ results: [] }, ROW]);
    await db.query('SELECT 1');
    assert.equal(calls, 2, 'the wait is back once a read was answered');
  });

  it('[RQNR5] setUserUniqueFieldIfNotExists reads back at level=strong and rejects on a no-answer, never false', async () => {
    answer([{ results: [{ rows_affected: 1 }] }, { results: [{ columns: ['value'], values: [['alice']] }] }]);
    assert.equal(await db.setUserUniqueFieldIfNotExists('alice', 'email', 'a@example.com'), true);
    assert.match(urls[1], /[?&]level=strong(&|$)/);
    answer([{ results: [{ rows_affected: 1 }] }, { results: [] }]);
    await assert.rejects(db.setUserUniqueFieldIfNotExists('alice', 'email', 'a@example.com'), { name: 'RqliteNoAnswerError' });
  });

  it('[RQNR6] bumpWindowedCounter: a refused budget whose read-back is unanswered answers now + 1000', async () => {
    answer([{ results: [{ rows_affected: 0 }] }, { results: [], error: 'not leader' }]);
    assert.equal(await db.bumpWindowedCounter('k', 3, 60_000, 1_000_000), 1_001_000);
    assert.equal(calls, 2);
    answer([{ results: [{ rows_affected: 0 }] }, { results: [{ error: 'disk I/O error' }] }]);
    await assert.rejects(db.bumpWindowedCounter('k', 3, 60_000, 1_000_000), /disk I\/O error/);
  });

  it('[RQNR8] isPlatformNoAnswer recognises the engine error, also wrapped, and nothing else', async () => {
    const { isPlatformNoAnswer } = require('../../../interfaces/platformStorage/noAnswer.ts');
    answer([{ results: [] }]);
    const err = await db.query('SELECT 1').catch((e) => e);
    assert.equal(isPlatformNoAnswer(err), true);
    assert.equal(isPlatformNoAnswer({ message: 'x', innerError: err }), true);
    assert.equal(isPlatformNoAnswer(new Error('wrapped', { cause: err })), true);
    assert.equal(isPlatformNoAnswer(new Error('rqlite query failed (500): boom')), false);
    assert.equal(isPlatformNoAnswer(null), false);
  });

  it('[RQNR7] readWaitMs is taken from the engine configuration and checked', () => {
    assert.equal(new DBrqlite('http://localhost:4001').readWaitMs, 3000);
    assert.equal(new DBrqlite('http://localhost:4001', { readWaitMs: 0 }).readWaitMs, 0);
    assert.equal(new DBrqlite('http://localhost:4001', { readWaitMs: 500 }).readWaitMs, 500);
    assert.throws(() => new DBrqlite('http://localhost:4001', { readWaitMs: -1 }), /readWaitMs/);
    assert.throws(() => new DBrqlite('http://localhost:4001', { readWaitMs: '3000' }), /readWaitMs/);
  });
});

// A follower whose leader is unreachable answers a forwarded write with HTTP
// 200, an error and no result.
describe('[RQNA] rqlite writes without a result', () => {
  const ANSWERS = [
    { results: [], error: 'dial tcp 127.0.0.1:4002: connect: connection refused' },
    { results: [], error: 'not leader' },
    { results: [] },
    { error: 'leadership lost' },
    { results: [{ rows_affected: 1 }], error: 'leadership lost while committing log' },
    {}
  ];
  let db, originalFetch, calls;

  function answer (bodies) {
    calls = 0;
    global.fetch = async () => {
      const body = bodies[Math.min(calls++, bodies.length - 1)];
      if (typeof body === 'number') return { ok: false, status: body, async text () { return 'leader not found'; } };
      return { ok: true, async json () { return body; }, async text () { return ''; } };
    };
  }

  beforeEach(() => { db = new DBrqlite('http://localhost:4001'); originalFetch = global.fetch; });
  afterEach(() => { global.fetch = originalFetch; });

  it('[RQNA1] a write answered without a result, or with an error, is an error, and is not sent again', async () => {
    for (const body of ANSWERS) {
      answer([body]);
      await assert.rejects(db.execute('DELETE FROM keyValue'), { name: 'RqliteNoAnswerError', message: /rqlite execute got no result/ }, JSON.stringify(body));
      assert.equal(calls, 1);
      await assert.rejects(db.setUserUniqueField('alice', 'email', 'alice@example.com'), /got no result/, JSON.stringify(body));
    }
  });

  it('[RQNA2] an answered write passes, one that changed nothing included; an SQL error keeps its message', async () => {
    answer([{ results: [{ time: 0.1 }] }]);
    assert.deepEqual(await db.execute('CREATE TABLE t (a)'), { time: 0.1 });
    answer([{ results: [{ rows_affected: 0 }] }]);
    await db.deleteUserUniqueField('email', 'nobody');
    answer([{ results: [{ error: 'near "x": syntax error' }] }]);
    await assert.rejects(db.execute('x'), /^Error: rqlite SQL error: near "x"/);
  });

  it('[RQNA4] an expired access request still reads as gone when it cannot be dropped', async () => {
    const expired = { results: [{ columns: ['value'], values: [[JSON.stringify({ value: {}, expiresAt: 1 })]] }] };
    answer([expired, { results: [], error: 'not leader' }]);
    assert.equal(await db.getAccessState('k'), null);
    assert.equal(calls, 2);
  });

  it('[RQNA3] init waits for a leader, within its limit; another failure is not waited for', async () => {
    answer([{ results: [], error: 'not leader' }, { results: [] }, 503, { results: [{ time: 0.1 }] }]);
    await db.init();
    assert.equal(calls, 4);
    db.initWaitMs = 300;
    answer([{ results: [], error: 'not leader' }]);
    await assert.rejects(db.init(), /got no result: not leader/);
    assert.ok(calls >= 2 && calls <= 4, String(calls));
    db.initWaitMs = 15_000;
    answer([{ results: [{ error: 'disk I/O error' }] }]);
    await assert.rejects(db.init(), /disk I\/O error/);
    assert.equal(calls, 1);
  });

  it('[DBNL1] init in a process that may start without the store: false within its wait on no answer or no connection; true when answered; credentials or SQL refused still throw', async () => {
    answer([503]);
    const started = Date.now();
    assert.equal(await db.init({ mayNotAnswer: true, waitMs: 200 }), false);
    assert.ok(Date.now() - started < 2000);
    global.fetch = async () => { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }); };
    assert.equal(await db.init({ mayNotAnswer: true, waitMs: 100 }), false);
    // without the option a refused connection is thrown as before
    await assert.rejects(db.init(), /fetch failed/);
    answer([{ results: [{ time: 0.1 }] }]);
    assert.equal(await db.init({ mayNotAnswer: true, waitMs: 100 }), true);
    answer([401]);
    await assert.rejects(db.init({ mayNotAnswer: true, waitMs: 100 }), { name: 'RqliteAuthError' });
    answer([{ results: [{ error: 'disk I/O error' }] }]);
    await assert.rejects(db.init({ mayNotAnswer: true, waitMs: 100 }), /disk I\/O error/);
  });
});

// Reads that tolerate a short delay may be answered by this node's own copy
// when it is fresh (`level=none&freshness=...&freshness_strict`), once the node
// was seen in sync (`syncLocalReads`); a refused, unanswered or failed
// attempt, and a row not found in `localHit` mode, fall back to the
// default-level read.
describe('[RQLR] node-local reads', () => {
  const LOCAL = /[?&]level=none&freshness=1000ms&freshness_strict(&|$)/;
  const row = (value) => ({ results: [{ columns: ['value'], values: [[value]] }] });
  const NO_ROW = { results: [{ columns: ['value'] }] };
  const SYNC_READ = '/db/query?level=strong&raft_index';
  const STATUS = '/status?key=store';
  let db, originalFetch, calls, urls, bodies, syncChecks, syncStatus, syncAnswer, statusStatus, raftIndex, fsmIndexes;
  // When set, the sync check's read answers only once this promise resolves
  // (`'never'`: not before the request is aborted).
  let syncHeld = null;

  // The two requests of a sync check are counted apart: the strong read answers
  // `syncStatus` (200: `syncAnswer`, or the index `raftIndex`), `/status` `statusStatus` and the next of `fsmIndexes`
  // (the last one repeated).
  function answer (answers) {
    calls = 0;
    urls = [];
    bodies = [];
    syncChecks = [];
    global.fetch = async (url, init) => {
      if (url.endsWith(SYNC_READ)) {
        syncChecks.push(url);
        if (syncHeld === 'never') {
          return await new Promise((resolve, reject) => {
            init.signal.addEventListener('abort', () => reject(init.signal.reason));
          });
        }
        if (syncHeld != null) await syncHeld;
        return {
          ok: syncStatus === 200,
          status: syncStatus,
          async json () { return syncAnswer ?? { ...row(1), raft_index: raftIndex }; },
          async text () { return ''; }
        };
      }
      if (url.endsWith(STATUS)) {
        syncChecks.push(url);
        if (statusStatus !== 200) return { ok: false, status: statusStatus, async text () { return ''; } };
        const fsmIndex = fsmIndexes.length > 1 ? fsmIndexes.shift() : fsmIndexes[0];
        return { ok: true, status: 200, async json () { return { fsm_index: fsmIndex }; } };
      }
      urls.push(url);
      bodies.push(init?.body);
      const body = answers[Math.min(calls++, answers.length - 1)];
      if (body === 'connection') throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
      if (body === 'not json') return { ok: true, async json () { throw new SyntaxError('Unexpected token'); }, async text () { return 'x'; } };
      if (typeof body === 'number') return { ok: false, status: body, async text () { return 'refused'; } };
      return { ok: true, async json () { return body; }, async text () { return ''; } };
    };
  }

  beforeEach(async () => {
    db = new DBrqlite('http://localhost:4001');
    originalFetch = global.fetch;
    syncStatus = 200;
    syncAnswer = null;
    statusStatus = 200;
    raftIndex = 7;
    fsmIndexes = [7];
    answer([]);
    assert.equal(await db.syncLocalReads(), true);
  });
  afterEach(() => { global.fetch = originalFetch; });

  it('[RQLR1] localHit: a row found locally is the answer, one request', async () => {
    answer([row('v1')]);
    assert.equal(await db.getPlatformKv('oauth-client/x', 'localHit'), 'v1');
    assert.equal(calls, 1);
    assert.match(urls[0], LOCAL);
  });

  it('[RQLR2] localHit: no row locally is confirmed by a default-level read', async () => {
    answer([NO_ROW, row('v2')]);
    assert.equal(await db.getPlatformKv('oauth-client/x', 'localHit'), 'v2');
    assert.equal(calls, 2);
    assert.match(urls[0], LOCAL);
    assert.doesNotMatch(urls[1], /[?&]level=/);
    answer([NO_ROW, NO_ROW]);
    assert.equal(await db.getPlatformKv('oauth-client/x', 'localHit'), null);
    assert.equal(calls, 2);
  });

  it('[RQLR3] local: no row locally is the answer, one request', async () => {
    answer([NO_ROW, row('never read')]);
    assert.equal(await db.getPlatformKv('oauth-client-revoked/x', 'local'), null);
    assert.equal(calls, 1);
    assert.match(urls[0], LOCAL);
  });

  it('[RQLR4] a refused, unanswered or failed local attempt is made once, then the default read at once; 401 is final', async () => {
    db.readWaitMs = 3000;
    const REFUSALS = [{ results: [], error: 'stale read' }, { results: [{ error: 'stale read' }] }, 503, 500, 'not json', 'connection'];
    for (const refusal of REFUSALS) {
      for (const mode of ['local', 'localHit']) {
        answer([]);
        assert.equal(await db.syncLocalReads(), true);
        answer([refusal, row('leader')]);
        const started = Date.now();
        assert.equal(await db.getPlatformKv('k', mode), 'leader', JSON.stringify(refusal));
        assert.ok(Date.now() - started < 90, 'no retry pause after the local attempt');
        assert.equal(calls, 2, JSON.stringify(refusal));
        assert.match(urls[0], LOCAL);
        assert.doesNotMatch(urls[1], /[?&]level=/);
        // The fail-fast flag is untouched: a default read still waits.
        answer([{ results: [] }, row('x')]);
        assert.equal(await db.getPlatformKv('k'), 'x');
        assert.equal(calls, 2);
      }
    }
    answer([]);
    await db.syncLocalReads();
    answer([401, row('never read')]);
    await assert.rejects(db.getPlatformKv('k', 'localHit'), { name: 'RqliteAuthError' });
    assert.equal(calls, 1);
  });

  it('[RQLR5] getAccessState localHit: same request; an expired row found locally reads null and is deleted only if unchanged', async () => {
    const live = JSON.stringify({ value: { a: 1 }, expiresAt: Date.now() + 60_000 });
    answer([row(live)]);
    assert.deepEqual((await db.getAccessState('oauth-at/x', 'localHit')).value, { a: 1 });
    assert.equal(calls, 1);
    assert.match(urls[0], LOCAL);
    const expired = JSON.stringify({ value: {}, expiresAt: 1 });
    answer([row(expired), { results: [{ rows_affected: 1 }] }]);
    assert.equal(await db.getAccessState('oauth-at/x', 'localHit'), null);
    assert.equal(calls, 2);
    assert.match(urls[0], LOCAL);
    assert.match(urls[1], /\/db\/execute/);
    assert.deepEqual(JSON.parse(bodies[1]), [['DELETE FROM keyValue WHERE key = ? AND value = ?', 'access-state/oauth-at/x', expired]]);
    // A default read too: the key may be taken again between the read and the delete.
    answer([row(expired), { results: [{ rows_affected: 1 }] }]);
    assert.equal(await db.getAccessState('oauth-at/x'), null);
    assert.deepEqual(JSON.parse(bodies[1]), [['DELETE FROM keyValue WHERE key = ? AND value = ?', 'access-state/oauth-at/x', expired]]);
    // So does the sweep, which counts what it removed.
    answer([{ results: [{ columns: ['key', 'value'], values: [['access-state/oauth-at/x', expired]] }] }, { results: [{ rows_affected: 0 }] }]);
    assert.deepEqual(await db.sweepExpiredAccessStates(), { removed: 0 });
    assert.deepEqual(JSON.parse(bodies[1]), [['DELETE FROM keyValue WHERE key = ? AND value = ?', 'access-state/oauth-at/x', expired]]);
  });

  it('[RQLR6] no mode keeps the default level; 0 turns node-local reads off; the bound is checked', async () => {
    const state = row(JSON.stringify({ value: 'v', expiresAt: Date.now() + 60_000 }));
    answer([state]);
    await db.getPlatformKv('k');
    await db.getAccessState('k');
    assert.equal(calls, 2);
    for (const url of urls) assert.doesNotMatch(url, /[?&]level=/);
    const off = new DBrqlite('http://localhost:4001', { localReadFreshnessMs: 0 });
    answer([state]);
    await off.syncLocalReads();
    await off.getPlatformKv('k', 'localHit');
    await off.getAccessState('k', 'local');
    for (const url of urls) assert.doesNotMatch(url, /[?&]level=/);
    assert.equal(new DBrqlite('http://localhost:4001').localReadFreshnessMs, 1000);
    for (const bad of [-1, NaN, '1s']) {
      assert.throws(() => new DBrqlite('http://localhost:4001', { localReadFreshnessMs: bad }), /localReadFreshnessMs must be a number/);
    }
    for (const bad of [1.5, 60_001, 1e21]) {
      assert.throws(() => new DBrqlite('http://localhost:4001', { localReadFreshnessMs: bad }), /localReadFreshnessMs must be a whole number/);
    }
    assert.equal(new DBrqlite('http://localhost:4001', { localReadFreshnessMs: 60_000 }).localReadFreshnessMs, 60_000);
    const quick = new DBrqlite('http://localhost:4001', { localReadFreshnessMs: 250 });
    answer([row('v')]);
    await quick.syncLocalReads();
    await quick.getPlatformKv('k', 'local');
    assert.match(urls[0], /[?&]level=none&freshness=250ms&freshness_strict(&|$)/);
  });

  it('[RQLR7] node-local reads wait until the node was once seen in sync, and again after contact was lost', async () => {
    // A node that is not (yet) in sync: mode reads go to the leader, and a check starts.
    const fresh = new DBrqlite('http://localhost:4001');
    syncStatus = 503;
    answer([row('leader')]);
    assert.equal(await fresh.getPlatformKv('k', 'local'), 'leader');
    assert.equal(calls, 1);
    assert.doesNotMatch(urls[0], /[?&]level=/);
    assert.equal(await fresh.syncLocalReads(), false);
    assert.ok(syncChecks.length >= 1);
    for (const url of syncChecks) assert.ok(url.endsWith(SYNC_READ), 'no index: nothing to compare');
    // Once in sync, node-local.
    syncStatus = 200;
    assert.equal(await fresh.syncLocalReads(), true);
    answer([row('local')]);
    assert.equal(await fresh.getPlatformKv('k', 'local'), 'local');
    assert.match(urls[0], LOCAL);
    // A local attempt refused as stale: back to the leader until in sync again.
    syncStatus = 503;
    answer([{ results: [], error: 'stale read' }, row('leader')]);
    assert.equal(await fresh.getPlatformKv('k', 'local'), 'leader');
    answer([row('leader')]);
    assert.equal(await fresh.getPlatformKv('k', 'localHit'), 'leader');
    assert.equal(calls, 1);
    assert.doesNotMatch(urls[0], /[?&]level=/);
    // A default read without an answer, or a write, clears it too.
    for (const lose of [
      async () => { answer([{ results: [] }]); fresh.readWaitMs = 0; await assert.rejects(fresh.getPlatformKv('k')); },
      async () => { answer([{ results: [], error: 'not leader' }]); await assert.rejects(fresh.setPlatformKv('k', 'v')); }
    ]) {
      syncStatus = 200;
      assert.equal(await fresh.syncLocalReads(), true);
      await lose();
      syncStatus = 503;
      answer([row('leader')]);
      assert.equal(await fresh.getPlatformKv('k', 'local'), 'leader');
      assert.doesNotMatch(urls[0], /[?&]level=/);
    }
  });

  it('[RQLR8] the in-sync mark: lost when a write cannot connect, after an idle spell, and never set by a check answered across a loss', async () => {
    const notLocal = async (d) => {
      syncStatus = 503;
      answer([row('leader')]);
      assert.equal(await d.getPlatformKv('k', 'local'), 'leader');
      assert.equal(calls, 1);
      assert.doesNotMatch(urls[0], /[?&]level=/);
      syncStatus = 200;
    };
    // A write whose connection fails: the error is rethrown as is, the mark is lost.
    answer(['connection']);
    await assert.rejects(db.setPlatformKv('k', 'v'), { name: 'TypeError' });
    await notLocal(db);

    // Answered exchanges keep the mark; an idle spell longer than localSyncIdleMs drops it.
    db.localSyncIdleMs = 150;
    answer([]);
    assert.equal(await db.syncLocalReads(), true);
    for (let i = 0; i < 4; i++) {
      await new Promise((resolve) => setTimeout(resolve, 60));
      answer([row('local')]);
      assert.equal(await db.getPlatformKv('k', 'local'), 'local');
      assert.match(urls[0], LOCAL, 'still in sync after ' + i);
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
    await notLocal(db);

    // A check answered OK while contact was lost does not set the mark.
    const across = new DBrqlite('http://localhost:4001', { readWaitMs: 0 });
    let release;
    syncHeld = new Promise((resolve) => { release = resolve; });
    try {
      answer([{ results: [] }]);
      const check = across.syncLocalReads();
      await assert.rejects(across.getPlatformKv('other'), { name: 'RqliteNoAnswerError' });
      release();
      assert.equal(await check, false);
    } finally {
      syncHeld = null;
    }
    await notLocal(across);
    answer([]);
    assert.equal(await across.syncLocalReads(), true, 'a new check sets it');
  });

  it('[RQLR9] in sync only once this node applied the entry of a read confirmed through Raft', async () => {
    const behind = new DBrqlite('http://localhost:4001');
    answer([]);
    // Behind, then caught up while the check waits.
    raftIndex = 42;
    fsmIndexes = [40, 41, 42];
    assert.equal(await behind.syncLocalReads(), true);
    assert.equal(syncChecks.filter((url) => url.endsWith(STATUS)).length, 3);
    // Still behind at the end of the wait, and answers that show nothing.
    const never = async (what) => {
      const lagging = new DBrqlite('http://localhost:4001');
      lagging.localSyncWaitMs = 80;
      answer([row('leader')]);
      assert.equal(await lagging.syncLocalReads(), false, what);
      const checks = syncChecks.length;
      assert.equal(await lagging.getPlatformKv('k', 'local'), 'leader', what);
      assert.doesNotMatch(urls[0], /[?&]level=/);
      assert.equal(syncChecks.length, checks, 'no new check at once: ' + what);
      return checks;
    };
    fsmIndexes = [41];
    await never('applied index behind');
    for (const index of [undefined, '42', NaN]) {
      fsmIndexes = [index];
      await never('applied index ' + index);
    }
    fsmIndexes = [42];
    for (const index of [undefined, 0, '42']) {
      raftIndex = index;
      await never('no usable index: ' + index);
    }
    raftIndex = 42;
    // An error answer of the read, and a status the node does not give: no polling.
    for (const bad of [{ results: [], error: 'not leader', raft_index: 42 }, { results: [{ error: 'x' }], raft_index: 42 }, { results: [], raft_index: 42 }]) {
      syncAnswer = bad;
      assert.equal(await never(JSON.stringify(bad)), 1);
    }
    syncAnswer = null;
    for (const status of [401, 403, 500, 503]) {
      statusStatus = status;
      assert.equal(await never('/status ' + status), 2, 'one read, one status');
    }
    statusStatus = 200;
    // A read that never answers: the check ends at its wait.
    syncHeld = 'never';
    try {
      const started = Date.now();
      await never('no answer');
      assert.ok(Date.now() - started < 1500, 'ended at localSyncWaitMs');
    } finally {
      syncHeld = null;
    }
    // Every reader of the mark sees a later check that passes.
    answer([]);
    assert.equal(await behind.syncLocalReads(), true);
  });

  it('[RQLRA] reads start a check again after a pause; a node that cannot answer one is said once and left alone longer', async () => {
    const warnings = [];
    const make = () => {
      const d = new DBrqlite('http://localhost:4001', { logger: { warn: (m) => warnings.push(m) } });
      d.localSyncRetryMs = 40;
      d.localSyncUnavailableRetryMs = 150;
      return d;
    };
    const read = async (d) => {
      answer([row('leader')]);
      assert.equal(await d.getPlatformKv('k', 'local'), 'leader');
      // The check a read starts is not waited for.
      await new Promise((resolve) => setTimeout(resolve, 10));
      return syncChecks.length;
    };
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

    const behind = make();
    syncStatus = 503;
    assert.equal(await read(behind), 1);
    assert.equal(await read(behind), 0, 'paused');
    await sleep(50);
    assert.equal(await read(behind), 1, 'checked again');
    assert.deepEqual(warnings, []);

    for (const refuse of [() => { syncStatus = 401; }, () => { syncStatus = 200; statusStatus = 403; }, () => { statusStatus = 200; raftIndex = undefined; }]) {
      refuse();
      warnings.length = 0;
      const left = make();
      assert.ok(await read(left) > 0);
      await sleep(60);
      assert.equal(await read(left), 0, 'left alone past the normal pause');
      await sleep(150);
      assert.ok(await read(left) > 0, 'tried again');
      assert.equal(warnings.length, 1, 'said once');
      assert.match(warnings[0], /localReadFreshnessMs/);
    }
  });
});
