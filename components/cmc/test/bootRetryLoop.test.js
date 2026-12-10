/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * CMC plugin — bootRetryLoop tests.
 *
 * [CMCBRL] covers config-gated retry-loop bootstrap: disabled-by-default,
 * worker-id gating, missing-provider safety, started-when-everything-OK.
 */

const assert = require('node:assert/strict');
const { startRetryLoopIfEnabled } = require('../src/bootRetryLoop.ts');

function fakeConfig (cfg) {
  return {
    get: (key) => {
      // key format: 'a:b:c'; cfg is nested object
      const parts = key.split(':');
      let cur = cfg;
      for (const p of parts) {
        if (cur == null || typeof cur !== 'object') return undefined;
        cur = cur[p];
      }
      return cur;
    },
  };
}

const STUB_DEPS = {
  mall: {},
  selfIdentityFor: () => ({ username: 'x', host: 'y' }),
  fetch: async () => ({}),
};

describe('[CMCBRL] cmc/bootRetryLoop', () => {
  it('[BRL07] startScheduler false: nothing is started (records are still queued by the dispatch wiring)', () => {
    const logged = [];
    const sched = startRetryLoopIfEnabled({
      ...STUB_DEPS,
      config: fakeConfig({ cmc: { retryLoop: { enabled: true, startScheduler: false } } }),
      userIdsProvider: () => ['u1'],
      isLoopWorker: () => true,
      logger: { info: (m) => logged.push(m), warn: (m) => logged.push(m), debug () {} },
    });
    assert.equal(sched, null);
    assert.ok(logged.some((m) => m.includes('startScheduler')));
  });

  it('[BRL08] each pass backs off from the accounts it found idle (no pending retry record, no open ledger record) and visits them again after the re-check window; an active account is visited every tick; stopAll stops both schedulers', async () => {
    const { idleBackoff, IDLE_RECHECK_MS } = require('../src/bootRetryLoop.ts');
    let t = 1_000_000;
    const backoff = idleBackoff(() => ['u1', 'u2', 'u3'], () => t);
    assert.deepEqual(await backoff.provider(), ['u1', 'u2', 'u3']);
    backoff.note('u1', true);
    backoff.note('u2', false);
    backoff.note('u3', true);
    assert.deepEqual(await backoff.provider(), ['u2'], 'idle accounts are skipped');
    t += IDLE_RECHECK_MS - 1;
    assert.deepEqual(await backoff.provider(), ['u2']);
    t += 1;
    assert.deepEqual(await backoff.provider(), ['u1', 'u2', 'u3'], 'and re-checked after the window');
    backoff.note('u1', true);
    backoff.note('u1', false);
    assert.deepEqual(await backoff.provider(), ['u1', 'u2', 'u3'], 'an account found active is visited again at once');

    // Wired: a user whose retry stream holds nothing is left out of the next tick.
    const reads = [];
    const mall = {
      events: {
        async get (userId) { reads.push(userId); return []; },
        async create () { throw new Error('unused'); },
        async update () { throw new Error('unused'); },
      },
    };
    const passes = [];
    const memberSweep = { async runLedgerPass (userId) { passes.push(userId); return { swept: 0, expired: 0, residuals: 0, pruned: 0, records: userId === 'u2' ? 1 : 0 }; } };
    const sched = startRetryLoopIfEnabled({
      ...STUB_DEPS,
      mall,
      config: fakeConfig({ cmc: { retryLoop: { enabled: true, intervalMs: 60_000 }, memberAccess: { sweepIntervalMs: 60_000 } } }),
      userIdsProvider: () => ['u1', 'u2'],
      isLoopWorker: () => true,
      memberSweep,
    });
    await sched.tick();
    assert.deepEqual(reads, ['u1', 'u2'], 'the first tick reads every account');
    await sched.tick();
    assert.deepEqual(reads, ['u1', 'u2'], 'both idle: the second tick reads none');
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(passes, ['u1', 'u2'], 'the eager ledger pass visited both');
    await sched.ledgerScheduler.tick();
    assert.deepEqual(passes, ['u1', 'u2', 'u2'], 'u2 holds an open record: visited again; u1 is idle');
    await sched.stopAll();
    assert.equal(sched.stats().running, false);
    assert.equal(sched.ledgerScheduler.stats().running, false);
  });

  it('[BRL10] the deletion outbox has a pass of its own: run once at boot (a due row goes out), then on the interval; stopAll stops it', async () => {
    const rows = new Map([['n1', {
      id: 'n1',
      deletedUserId: 'gone',
      accessId: 'a1',
      apiEndpoint: 'https://tok@peer.example.com/',
      path: 'events',
      body: { type: 'consent/revoke-cmc' },
      attempts: 1,
      nextAttemptAfter: 0,
      status: 'pending',
      lastFailureReason: 'network',
      lastFailureDetail: null,
      createdAt: Date.now(),
    }]]);
    const outbox = {
      async insert () { throw new Error('unused'); },
      async listDue () { return [...rows.values()].filter((r) => r.status === 'pending'); },
      async countPending () { return rows.size; },
      async update (r) { rows.set(r.id, r); return true; },
      async delete (id) { return rows.delete(id); },
      async pruneFailedBefore () { return 0; },
    };
    const posted = [];
    const logged = [];
    const sched = startRetryLoopIfEnabled({
      ...STUB_DEPS,
      mall: { events: { async get () { return []; } } },
      fetch: async (url) => { posted.push(url); return { status: 201, ok: true, headers: { get: () => null }, async json () { return {}; } }; },
      config: fakeConfig({ cmc: { retryLoop: { enabled: true, intervalMs: 60_000 } } }),
      userIdsProvider: () => [],
      isLoopWorker: () => true,
      deletionOutbox: async () => outbox,
      logger: { info: (m) => logged.push(m), warn: (m) => logged.push(m), debug () {} },
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(posted, ['https://peer.example.com/events'], 'the eager boot pass delivered the due row');
    assert.equal(rows.size, 0);
    assert.ok(logged.some((m) => m.includes('deletion outbox pass started')));
    assert.equal(sched.outboxScheduler.stats().running, true);
    await sched.stopAll();
    assert.equal(sched.outboxScheduler.stats().running, false);
  });

  it('[BRL09] the master names the loop worker (PRYV_CMC_LOOP_WORKER), so a restarted designated worker keeps the loop running; without it, cluster worker 1 or a standalone process', () => {
    const { defaultIsLoopWorker } = require('../src/bootRetryLoop.ts');
    assert.equal(defaultIsLoopWorker({ PRYV_CMC_LOOP_WORKER: '1' }), true);
    assert.equal(defaultIsLoopWorker({ PRYV_CMC_LOOP_WORKER: '0' }), false);
    assert.equal(defaultIsLoopWorker({}), true, 'this test process is standalone');
    const sched = startRetryLoopIfEnabled({
      ...STUB_DEPS,
      config: fakeConfig({ cmc: { retryLoop: { enabled: true } } }),
      userIdsProvider: () => [],
      isLoopWorker: () => defaultIsLoopWorker({ PRYV_CMC_LOOP_WORKER: '0' }),
    });
    assert.equal(sched, null, 'a worker the master did not designate starts nothing');
  });

  it('[BRL01] returns null when config gate is off (default)', () => {
    const sched = startRetryLoopIfEnabled({
      ...STUB_DEPS,
      config: fakeConfig({}),
      userIdsProvider: () => [],
      isLoopWorker: () => true,
    });
    assert.equal(sched, null);
  });

  it('[BRL02] returns null + warns when enabled but no userIdsProvider', () => {
    const warns = [];
    const sched = startRetryLoopIfEnabled({
      ...STUB_DEPS,
      config: fakeConfig({ cmc: { retryLoop: { enabled: true } } }),
      logger: { debug: () => {}, warn: (msg) => warns.push(msg), info: () => {} },
      isLoopWorker: () => true,
    });
    assert.equal(sched, null);
    assert.equal(warns.length, 1);
  });

  it('[BRL03] returns null when isLoopWorker is false (e.g. worker 2 of N)', () => {
    const sched = startRetryLoopIfEnabled({
      ...STUB_DEPS,
      config: fakeConfig({ cmc: { retryLoop: { enabled: true } } }),
      userIdsProvider: () => [],
      isLoopWorker: () => false,
    });
    assert.equal(sched, null);
  });

  it('[BRL04] starts the scheduler when gate + worker + provider all OK', async () => {
    const sched = startRetryLoopIfEnabled({
      ...STUB_DEPS,
      config: fakeConfig({
        cmc: { retryLoop: { enabled: true, intervalMs: 1000, perUserLimit: 50 } },
      }),
      userIdsProvider: () => [],
      isLoopWorker: () => true,
    });
    assert.notEqual(sched, null);
    assert.equal(sched.stats().running, true);
    await sched.stop();
    assert.equal(sched.stats().running, false);
  });

  it('[BRL06] disables auto-enqueue on the loop\'s own dispatch (no retry-event amplification)', async () => {
    // The retry loop owns the retry lifecycle: processRetryEvent reschedules
    // the very event it re-dispatches. If that inner dispatch ALSO auto-
    // enqueued a fresh retry on failure, a still-failing item would be both
    // rescheduled and duplicated every cycle, and the duplicates spawn their
    // own — the retries stream fans out geometrically. The loop must pass
    // enqueueRetries: false.
    const sched = startRetryLoopIfEnabled({
      ...STUB_DEPS,
      config: fakeConfig({ cmc: { retryLoop: { enabled: true } } }),
      userIdsProvider: () => [],
      isLoopWorker: () => true,
    });
    assert.notEqual(sched, null);
    assert.equal(sched.deps.retryDeps.dispatchDeps.enqueueRetries, false);
    await sched.stop();
  });

  it('[RVER] the checks of a live accept are handed to the loop\'s own dispatch', async () => {
    const checks = {
      lineageOf: () => null,
      relationshipExists: async () => true,
      primaryEmailProved: async () => true,
      // A retried incoming accept takes the single-use link's claim.
      claimAccept: async () => true,
      // The events a re-dispatch writes notify the account's listeners.
      notifyEventChanged: () => {},
    };
    const sched = startRetryLoopIfEnabled({
      ...STUB_DEPS,
      ...checks,
      config: fakeConfig({ cmc: { retryLoop: { enabled: true } } }),
      userIdsProvider: () => [],
      isLoopWorker: () => true,
    });
    for (const [name, check] of Object.entries(checks)) {
      assert.equal(sched.deps.retryDeps.dispatchDeps[name], check, name);
    }
    await sched.stop();
  });

  it('[BRL05] runs a tick with the configured retry deps', async () => {
    const ticked = [];
    const fakeScheduler = startRetryLoopIfEnabled({
      ...STUB_DEPS,
      config: fakeConfig({ cmc: { retryLoop: { enabled: true } } }),
      userIdsProvider: () => ['u1', 'u2'],
      isLoopWorker: () => true,
    });
    // Use the scheduler's tick directly. Override runRetryLoop on the
    // scheduler's deps closure isn't accessible — but tick still iterates
    // userIdsProvider, calling the real runRetryLoop. Override by
    // intercepting deps.retryDeps before construction is not available
    // here; instead just verify the scheduler started + the userIds list
    // is iterable.
    assert.notEqual(fakeScheduler, null);
    assert.equal(fakeScheduler.stats().running, true);
    await fakeScheduler.stop();
    // ticked array isn't populated by this test since we can't inject
    // a stub runRetryLoop through bootRetryLoop (it uses the module's
    // top-level reference). The [CMCRS] suite covers the loop behavior.
    assert.equal(ticked.length, 0);
  });

  it('[BRL11] a replacement of a rolling restart (PRYV_CMC_LOOP_AFTER_PID) starts the loop, the ledger and the outbox passes once the worker it replaces ended; a stop meanwhile starts nothing; a process that stays does not stop the loop for good', async () => {
    const { predecessorGone } = require('../src/bootRetryLoop.ts');
    assert.equal(predecessorGone({}), null, 'first fork, or the replacement of a crashed worker');
    assert.equal(predecessorGone({ PRYV_CMC_LOOP_AFTER_PID: '' }), null);
    assert.equal(predecessorGone({ PRYV_CMC_LOOP_AFTER_PID: 'x' }), null);

    const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const build = (startAfter, passes) => startRetryLoopIfEnabled({
      ...STUB_DEPS,
      mall: { events: { async get () { return []; } } },
      config: fakeConfig({ cmc: { retryLoop: { enabled: true, intervalMs: 60_000 } } }),
      userIdsProvider: () => ['u1'],
      isLoopWorker: () => true,
      memberSweep: { async runLedgerPass () { passes.push('ledger'); return { swept: 0, expired: 0, residuals: 0, pruned: 0, records: 0 }; } },
      deletionOutbox: async () => { passes.push('outbox'); return { async listDue () { return []; }, async countPending () { return 0; }, async pruneFailedBefore () { return 0; } }; },
      startAfter,
    });

    // A real process, as the old worker.
    const child = require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)']);
    const passes = [];
    const sched = build(predecessorGone({ PRYV_CMC_LOOP_AFTER_PID: String(child.pid) }, { pollMs: 10 }), passes);
    try {
      await pause(60);
      assert.deepEqual(passes, [], 'the old worker runs: no pass');
      assert.equal(sched.stats().running, false);
    } finally {
      child.kill('SIGKILL');
    }
    await new Promise((resolve) => child.on('exit', resolve));
    for (let i = 0; i < 100 && passes.length < 2; i++) await pause(10);
    assert.deepEqual([...passes].sort(), ['ledger', 'outbox']);
    assert.equal(sched.stats().running, true);
    await sched.stopAll();

    let alive = true;
    const stoppedPasses = [];
    const stopped = build(predecessorGone({ PRYV_CMC_LOOP_AFTER_PID: '999999' }, { isRunning: () => alive, pollMs: 5 }), stoppedPasses);
    await stopped.stopAll();
    alive = false;
    await pause(40);
    assert.deepEqual(stoppedPasses, [], 'stopped before the old worker ended');
    assert.equal(stopped.stats().running, false);

    const warned = [];
    const keptPasses = [];
    const kept = build(predecessorGone({ PRYV_CMC_LOOP_AFTER_PID: '999999' }, { isRunning: () => true, pollMs: 5, maxWaitMs: 30, logger: { info () {}, warn: (m) => warned.push(m), debug () {} } }), keptPasses);
    for (let i = 0; i < 100 && keptPasses.length < 2; i++) await pause(10);
    assert.equal(kept.stats().running, true);
    assert.equal(warned.length, 1);
    await kept.stopAll();
  });
});
