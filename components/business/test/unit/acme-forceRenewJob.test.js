/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * [FRNJ] The master's side of the forced renewal (`forceRenewJob.ts`): the
 * checks known before an issuance answer at once, the renewal runs in the
 * background with its outcome logged, and a request while one runs joins it.
 */

const assert = require('node:assert/strict');
const { createForceRenewJob } = require('../../src/acme/forceRenewJob.ts');

/** An orchestrator whose forceRenew waits until the test settles it. */
function gatedOrchestrator ({ isRenewer = true, commonName = '*.ex.com' } = {}) {
  const calls = [];
  const gates = [];
  return {
    isRenewer,
    commonName,
    calls,
    gates,
    forceRenew (hostname) {
      calls.push(hostname);
      return new Promise((resolve, reject) => gates.push({ resolve, reject }));
    }
  };
}

describe('[FRNJ] forced renewal in the background', () => {
  it('[FRNJ1] answers at once while the issuance is still running, then logs its outcome', async () => {
    const lines = [];
    const job = createForceRenewJob({ log: (l) => lines.push(l), now: () => 1_700_000_000_000 });
    const orch = gatedOrchestrator();
    const answer = job.start(orch, undefined);
    assert.deepEqual(answer, { ok: true, hostname: '*.ex.com', startedAt: 1_700_000_000_000, alreadyRunning: false });
    assert.equal(orch.calls.length, 1, 'the issuance started');
    assert.equal(job.running, true, 'not waited for');
    assert.match(lines[0], /force-renew of \*\.ex\.com started in the background/);
    orch.gates[0].resolve({ renewed: true, hostname: '*.ex.com', expiresAt: Date.UTC(2027, 2, 1) });
    await job.whenIdle();
    assert.equal(job.running, false);
    assert.match(lines.at(-1), /force-renew of \*\.ex\.com done: certificate issued and stored, expires 2027-03-01T00:00:00\.000Z/);
  });

  it('[FRNJ2] a second request while one runs joins it: same start, no second order', async () => {
    const lines = [];
    let t = 1000;
    const job = createForceRenewJob({ log: (l) => lines.push(l), now: () => t++ });
    const orch = gatedOrchestrator();
    const first = job.start(orch, '*.ex.com');
    const second = job.start(orch, undefined);
    assert.equal(first.ok && first.alreadyRunning, false);
    assert.deepEqual(second, { ok: true, hostname: '*.ex.com', startedAt: first.startedAt, alreadyRunning: true });
    assert.equal(orch.calls.length, 1, 'one order only');
    assert.match(lines.at(-1), /joined, no second order/);
    orch.gates[0].resolve({ hostname: '*.ex.com' });
    await job.whenIdle();
    // Once it ended, a new request starts a new renewal.
    const third = job.start(orch, undefined);
    assert.equal(third.ok && third.alreadyRunning, false);
    assert.equal(orch.calls.length, 2);
    orch.gates[1].resolve({});
    await job.whenIdle();
  });

  it('[FRNJ3] what is known before the start is refused at once, and no issuance starts', () => {
    const job = createForceRenewJob({ log: () => {} });
    assert.deepEqual(job.start(null), { ok: false, error: 'letsEncrypt orchestrator not running on this core' });
    const follower = gatedOrchestrator({ isRenewer: false });
    assert.deepEqual(job.start(follower), { ok: false, error: 'not the certRenewer core' });
    const renewer = gatedOrchestrator();
    const other = job.start(renewer, 'other.ex.com');
    assert.equal(other.ok, false);
    assert.match(other.error, /"other\.ex\.com" is not this platform's certificate name \("\*\.ex\.com"\); omit the hostname/);
    assert.equal(follower.calls.length + renewer.calls.length, 0);
    assert.equal(job.running, false);
  });

  it('[FRNJ4] a failed issuance is logged (never thrown) and frees the next request', async () => {
    const lines = [];
    const job = createForceRenewJob({ log: (l) => lines.push(l) });
    const orch = gatedOrchestrator();
    job.start(orch);
    orch.gates[0].reject(new Error('Could not validate authorization'));
    await job.whenIdle();
    assert.match(lines.at(-1), /force-renew of \*\.ex\.com failed: Could not validate authorization/);
    // A forceRenew that throws synchronously is logged the same way.
    const throwing = { isRenewer: true, commonName: '*.ex.com', forceRenew () { throw new Error('boom'); } };
    assert.equal(job.start(throwing).ok, true);
    await job.whenIdle();
    assert.match(lines.at(-1), /failed: boom/);
  });

  it('[FRNJ6] a request while a renewal runs past 20 minutes is refused as stuck, not joined; the stuck one is not cleared', async () => {
    const lines = [];
    let t = Date.UTC(2027, 0, 1, 12, 0, 0);
    const job = createForceRenewJob({ log: (l) => lines.push(l), now: () => t });
    const orch = gatedOrchestrator();
    job.start(orch);
    t += 19 * 60 * 1000;
    assert.equal(job.start(orch).alreadyRunning, true, 'joined below the bound');
    t += 2 * 60 * 1000;
    const refused = job.start(orch);
    assert.equal(refused.ok, false);
    assert.match(refused.error, /a forced renewal started at 2027-01-01T12:00:00\.000Z has not ended; see the certRenewer core's log, and restart that core if it is stuck/);
    assert.match(lines.at(-1), /force-renew refused: a forced renewal started at/);
    assert.equal(orch.calls.length, 1, 'no second order');
    assert.equal(job.running, true, 'the stuck one stays the running one');
    orch.gates[0].resolve({});
    await job.whenIdle();
  });

  it('[FRNJ7] the shutdown logs a renewal in progress as interrupted, without waiting; nothing when idle', async () => {
    const lines = [];
    const job = createForceRenewJob({ log: (l) => lines.push(l), now: () => Date.UTC(2027, 0, 1) });
    job.interrupted();
    assert.equal(lines.length, 0, 'idle: no line');
    const orch = gatedOrchestrator();
    job.start(orch);
    job.interrupted();
    assert.match(lines.at(-1), /force-renew of \*\.ex\.com \(started 2027-01-01T00:00:00\.000Z\) interrupted by the shutdown, which does not wait for it/);
    assert.equal(job.running, true);
    orch.gates[0].resolve({});
    await job.whenIdle();
  });

  it('[FRNJ8] the state row: running at the start, then ok with its end; a join writes nothing', async () => {
    const written = [];
    let t = 1_000;
    const job = createForceRenewJob({ log: () => {}, now: () => t, core: 'core-a', store: { write: async (s) => { written.push(s); } } });
    const orch = gatedOrchestrator();
    job.start(orch);
    await job.recorded();
    assert.deepEqual(written, [{ running: true, startedAt: 1_000, endedAt: null, ok: null, error: null, core: 'core-a' }]);
    t = 2_000;
    assert.equal(job.start(orch).alreadyRunning, true);
    t = 5_000;
    orch.gates[0].resolve({});
    await job.whenIdle();
    assert.deepEqual(written.slice(1), [{ running: false, startedAt: 1_000, endedAt: 5_000, ok: true, error: null, core: 'core-a' }], 'no row for the join');
  });

  it('[FRNJ9] a failure is written with its bounded error; a store that fails is logged and holds nothing', async () => {
    const written = [];
    const lines = [];
    let fail = true;
    const store = { write: async (s) => { if (fail) { fail = false; throw new Error('store did not answer'); } written.push(s); } };
    const job = createForceRenewJob({ log: (l) => lines.push(l), now: () => 7, core: 'core-a', store });
    const orch = gatedOrchestrator();
    assert.equal(job.start(orch).ok, true, 'the start is answered although its row could not be written');
    await job.recorded();
    assert.match(lines.at(-1), /its state could not be written to the platform store/);
    orch.gates[0].reject(new Error('Could not validate: see https://acme.example/acme/authz/77\n  at x (y.js:1:1)'));
    await job.whenIdle();
    assert.deepEqual(written, [{ running: false, startedAt: 7, endedAt: 7, ok: false, error: 'Could not validate: see <acme.example>', core: 'core-a' }]);
  });

  it('[FRNJ10] the shutdown writes the job in progress as interrupted, waiting at most its bound', async () => {
    const written = [];
    const job = createForceRenewJob({ log: () => {}, now: () => 9, core: 'core-a', store: { write: async (s) => { written.push(s); } } });
    await job.interrupted(50);
    assert.deepEqual(written, [], 'idle: nothing written');
    const orch = gatedOrchestrator();
    job.start(orch);
    await job.interrupted(50);
    assert.deepEqual(written.at(-1), { running: false, startedAt: 9, endedAt: 9, ok: false, error: 'interrupted', core: 'core-a' });
    // A store that never answers: the shutdown is not held longer than the bound.
    const stuck = createForceRenewJob({ log: () => {}, store: { write: () => new Promise(() => {}) } });
    stuck.start(gatedOrchestrator());
    const t0 = Date.now();
    await stuck.interrupted(50);
    assert.ok(Date.now() - t0 < 1000, 'bounded');
    orch.gates[0].resolve({});
    await job.whenIdle();
  });

  it('[FRNJ11] the end row lands after a slow start row, never before it; an end after the shutdown is written over interrupted', async () => {
    const written = [];
    let releaseFirst;
    let first = true;
    const store = {
      write: async (s) => {
        if (first) { first = false; await new Promise((resolve) => { releaseFirst = resolve; }); }
        written.push(s.running ? 'start' : (s.error ?? 'ok'));
      }
    };
    const job = createForceRenewJob({ log: () => {}, now: () => 1, store });
    const orch = gatedOrchestrator();
    job.start(orch);
    orch.gates[0].resolve({});
    for (let i = 0; i < 10; i++) await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(written, [], 'the end waits for the start write');
    releaseFirst();
    await job.whenIdle();
    assert.deepEqual(written, ['start', 'ok']);
    const second = gatedOrchestrator();
    job.start(second);
    await job.interrupted(50);
    second.gates[0].resolve({});
    await job.whenIdle();
    assert.deepEqual(written.slice(2), ['start', 'interrupted', 'ok'], 'the late outcome is the last row');
  });

  it('[FRNJ5] with the real orchestrator: its certificate name decides the refusal, and the issuance runs after the answer', async () => {
    const { AcmeOrchestrator } = require('../../src/acme/AcmeOrchestrator.ts');
    const renews = [];
    let release;
    const orch = new AcmeOrchestrator({
      hostSpec: { commonName: '*.ex.com', altNames: ['ex.com'], challenge: 'dns-01' },
      certRenewer: {
        renew: (opts) => { renews.push(opts.hostname); return new Promise((resolve) => { release = () => resolve({ hostname: opts.hostname, expiresAt: Date.now() + 1000 }); }); },
        getCertificate: async () => null
      },
      fileMaterializer: { checkOnce: async () => ({ rotated: false }) },
      dnsWriter: {},
      isRenewer: true,
      log: () => {}
    });
    assert.equal(orch.commonName, '*.ex.com');
    const lines = [];
    const job = createForceRenewJob({ log: (l) => lines.push(l) });
    assert.equal(job.start(orch, 'ex.com').ok, false, 'not the certificate name');
    const answer = job.start(orch);
    assert.equal(answer.ok, true);
    for (let i = 0; i < 20 && renews.length === 0; i++) await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(renews, ['*.ex.com'], 'the order is running, the answer did not wait for it');
    release();
    await job.whenIdle();
    assert.match(lines.at(-1), /done: certificate issued and stored/);
  });
});
