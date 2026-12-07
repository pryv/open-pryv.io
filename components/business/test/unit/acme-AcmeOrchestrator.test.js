/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
/**
 * Unit tests for AcmeOrchestrator.
 *
 * Uses a fake CertRenewer + fake FileMaterializer to test the interval /
 * renew-decision logic without touching ACME, PlatformDB or the fs.
 * The building blocks are covered by their own test files.
 */

const assert = require('node:assert/strict');

const { AcmeOrchestrator } = require('../../src/acme/AcmeOrchestrator.ts');

function makeFakeRenewer () {
  const calls = [];
  let stored = null;
  return {
    _calls: calls,
    _setStored (c) { stored = c; },
    async getCertificate () { return stored; },
    async renew (opts) {
      calls.push(opts);
      const result = {
        hostname: opts.hostname,
        issuedAt: Date.now(),
        expiresAt: Date.now() + 90 * 24 * 3600 * 1000
      };
      stored = { ...result, certPem: 'LEAF', chainPem: '', keyPem: 'K' };
      return result;
    }
  };
}
function makeFakeFm () {
  const calls = [];
  return {
    _calls: calls,
    async checkOnce () { calls.push(Date.now()); return { rotated: false, reason: 'unchanged' }; }
  };
}
const dummyDnsWriter = { async create () {}, async remove () {} };

describe('[ACMEORCH] AcmeOrchestrator', function () {
  this.timeout(5000);

  describe('constructor validation', () => {
    it('rejects missing required deps', () => {
      const ok = {
        hostSpec: { commonName: 'h', altNames: [], challenge: 'dns-01' },
        certRenewer: makeFakeRenewer(),
        fileMaterializer: makeFakeFm(),
        dnsWriter: dummyDnsWriter
      };
      assert.throws(() => new AcmeOrchestrator({ ...ok, hostSpec: null }), /hostSpec/);
      assert.throws(() => new AcmeOrchestrator({ ...ok, certRenewer: null }), /certRenewer/);
      assert.throws(() => new AcmeOrchestrator({ ...ok, fileMaterializer: null }), /fileMaterializer/);
      assert.throws(() => new AcmeOrchestrator({ ...ok, dnsWriter: null }), /dnsWriter/);
    });
  });

  describe('triggerRenewCheck()', () => {
    const hostSpec = { commonName: '*.ex.com', altNames: ['ex.com'], challenge: 'dns-01' };

    it('no-ops when isRenewer=false', async () => {
      const renewer = makeFakeRenewer();
      const orch = new AcmeOrchestrator({
        hostSpec,
        certRenewer: renewer,
        fileMaterializer: makeFakeFm(),
        dnsWriter: dummyDnsWriter,
        isRenewer: false,
        log: () => {}
      });
      const r = await orch.triggerRenewCheck();
      assert.deepEqual(r, { skipped: true, reason: 'not-renewer' });
      assert.equal(renewer._calls.length, 0);
    });

    it('issues initial cert when none stored', async () => {
      const renewer = makeFakeRenewer();
      const orch = new AcmeOrchestrator({
        hostSpec,
        certRenewer: renewer,
        fileMaterializer: makeFakeFm(),
        dnsWriter: dummyDnsWriter,
        isRenewer: true,
        log: () => {}
      });
      const r = await orch.triggerRenewCheck();
      assert.equal(r.renewed, true);
      assert.equal(r.hostname, '*.ex.com');
      assert.equal(renewer._calls.length, 1);
      assert.deepEqual(renewer._calls[0].altNames, ['ex.com']);
      assert.deepEqual(renewer._calls[0].challengePriority, ['dns-01']);
    });

    it('renews when stored cert is within renewBeforeDays', async () => {
      const renewer = makeFakeRenewer();
      // Cert expiring in 10 days; renewBeforeDays=30 → renew.
      renewer._setStored({ expiresAt: Date.now() + 10 * 24 * 3600 * 1000 });
      const orch = new AcmeOrchestrator({
        hostSpec,
        certRenewer: renewer,
        fileMaterializer: makeFakeFm(),
        dnsWriter: dummyDnsWriter,
        isRenewer: true,
        renewBeforeDays: 30,
        log: () => {}
      });
      const r = await orch.triggerRenewCheck();
      assert.equal(r.renewed, true);
    });

    it('skips when stored cert expires well after renewBeforeDays', async () => {
      const renewer = makeFakeRenewer();
      // Cert expiring in 60 days; renewBeforeDays=30 → skip.
      renewer._setStored({ expiresAt: Date.now() + 60 * 24 * 3600 * 1000 });
      const orch = new AcmeOrchestrator({
        hostSpec,
        certRenewer: renewer,
        fileMaterializer: makeFakeFm(),
        dnsWriter: dummyDnsWriter,
        isRenewer: true,
        renewBeforeDays: 30,
        log: () => {}
      });
      const r = await orch.triggerRenewCheck();
      assert.equal(r.skipped, true);
      assert.equal(r.reason, 'not-yet-due');
      assert.equal(r.daysLeft, 60);
      assert.equal(renewer._calls.length, 0);
    });

    it('uses http-01 priority when hostSpec says so', async () => {
      const renewer = makeFakeRenewer();
      const orch = new AcmeOrchestrator({
        hostSpec: { commonName: 'h.test', altNames: [], challenge: 'http-01' },
        certRenewer: renewer,
        fileMaterializer: makeFakeFm(),
        dnsWriter: dummyDnsWriter,
        isRenewer: true,
        log: () => {}
      });
      await orch.triggerRenewCheck();
      assert.deepEqual(renewer._calls[0].challengePriority, ['http-01']);
    });
  });

  describe('forceRenew()', () => {
    const hostSpec = { commonName: '*.ex.com', altNames: ['ex.com'], challenge: 'dns-01' };

    it('throws on a non-renewer core', async () => {
      const orch = new AcmeOrchestrator({
        hostSpec,
        certRenewer: makeFakeRenewer(),
        fileMaterializer: makeFakeFm(),
        dnsWriter: dummyDnsWriter,
        isRenewer: false,
        log: () => {}
      });
      await assert.rejects(orch.forceRenew(), /not the certRenewer core/);
      assert.equal(orch.isRenewer, false);
    });

    it('issues even when stored cert is well outside renewBeforeDays', async () => {
      const renewer = makeFakeRenewer();
      // Stored cert valid for 60 days — triggerRenewCheck would skip it,
      // but forceRenew must issue anyway.
      renewer._setStored({ expiresAt: Date.now() + 60 * 24 * 3600 * 1000 });
      const fm = makeFakeFm();
      const orch = new AcmeOrchestrator({
        hostSpec,
        certRenewer: renewer,
        fileMaterializer: fm,
        dnsWriter: dummyDnsWriter,
        isRenewer: true,
        renewBeforeDays: 30,
        log: () => {}
      });
      const result = await orch.forceRenew();
      assert.equal(result.renewed, true);
      assert.equal(result.hostname, '*.ex.com');
      assert.equal(renewer._calls.length, 1);
      // Materialize was triggered after issue (so the new cert lands on
      // disk on this core right away).
      assert.equal(fm._calls.length, 1);
    });

    it('uses primary hostSpec defaults when hostname omitted', async () => {
      const renewer = makeFakeRenewer();
      const orch = new AcmeOrchestrator({
        hostSpec,
        certRenewer: renewer,
        fileMaterializer: makeFakeFm(),
        dnsWriter: dummyDnsWriter,
        isRenewer: true,
        log: () => {}
      });
      await orch.forceRenew();
      assert.equal(renewer._calls[0].hostname, '*.ex.com');
      assert.deepEqual(renewer._calls[0].altNames, ['ex.com']);
      assert.deepEqual(renewer._calls[0].challengePriority, ['dns-01']);
    });

    it('[ACFRH] refuses a hostname other than the primary one, accepts the primary one named', async () => {
      const renewer = makeFakeRenewer();
      const orch = new AcmeOrchestrator({
        hostSpec,
        certRenewer: renewer,
        fileMaterializer: makeFakeFm(),
        dnsWriter: dummyDnsWriter,
        isRenewer: true,
        log: () => {}
      });
      await assert.rejects(orch.forceRenew('other.example.com'), /"other\.example\.com" is not this platform's certificate name/);
      assert.equal(renewer._calls.length, 0);
      await orch.forceRenew('*.ex.com');
      assert.equal(renewer._calls[0].hostname, '*.ex.com');
      assert.deepEqual(renewer._calls[0].altNames, ['ex.com']);
    });

    it('[ACSF1] one issuance at a time: a tick skips while forceRenew runs, forceRenew waits for a running issuance', async () => {
      const renewer = makeFakeRenewer();
      const gates = [];
      let running = 0;
      let maxRunning = 0;
      const plainRenew = renewer.renew;
      renewer.renew = async (opts) => {
        running++;
        maxRunning = Math.max(maxRunning, running);
        await new Promise((resolve) => gates.push(resolve));
        try { return await plainRenew(opts); } finally { running--; }
      };
      const orch = new AcmeOrchestrator({
        hostSpec,
        certRenewer: renewer,
        fileMaterializer: makeFakeFm(),
        dnsWriter: dummyDnsWriter,
        isRenewer: true,
        log: () => {}
      });
      const tick = () => new Promise((resolve) => setImmediate(resolve));

      // forceRenew first: a renew tick (no cert stored yet) skips meanwhile.
      const forced = orch.forceRenew();
      await tick();
      assert.deepEqual(await orch.triggerRenewCheck(), { skipped: true, reason: 'in-flight' });
      gates.shift()();
      assert.equal((await forced).renewed, true);
      assert.equal(renewer._calls.length, 1);

      // An issuance in progress (the cert is due): forceRenew waits for it.
      renewer._setStored(null);
      const ticked = orch.triggerRenewCheck();
      await tick();
      assert.equal(gates.length, 1);
      const forcedAfter = orch.forceRenew();
      await tick();
      assert.equal(gates.length, 1, 'forceRenew did not start a second order beside the first');
      gates.shift()();
      assert.equal((await ticked).renewed, true);
      await tick();
      assert.equal(gates.length, 1, 'forceRenew starts once the first one ended');
      gates.shift()();
      assert.equal((await forcedAfter).renewed, true);
      assert.equal(maxRunning, 1);
      assert.equal(renewer._calls.length, 3);
    });

    it('[ACSF2] a tick whose stored-cert read overlaps a forceRenew does not order again on its stale reading', async () => {
      const renewer = makeFakeRenewer();
      const readGates = [];
      const plainGet = renewer.getCertificate;
      renewer.getCertificate = async (h) => {
        const reading = await plainGet(h);
        await new Promise((resolve) => readGates.push(resolve));
        return reading;
      };
      const orch = new AcmeOrchestrator({
        hostSpec,
        certRenewer: renewer,
        fileMaterializer: makeFakeFm(),
        dnsWriter: dummyDnsWriter,
        isRenewer: true,
        log: () => {}
      });
      const tick = () => new Promise((resolve) => setImmediate(resolve));

      // The tick reads "no cert" and waits on its read; a forceRenew starts.
      const ticked = orch.triggerRenewCheck();
      await tick();
      assert.equal(readGates.length, 1);
      const forced = orch.forceRenew();
      readGates.shift()();
      assert.deepEqual(await ticked, { skipped: true, reason: 'in-flight' });
      assert.equal((await forced).renewed, true);
      assert.equal(renewer._calls.length, 1);

      // The same when the forced issuance ran to its end during the read.
      renewer._setStored(null);
      const ticked2 = orch.triggerRenewCheck();
      await tick();
      assert.equal((await orch.forceRenew()).renewed, true);
      readGates.shift()();
      assert.deepEqual(await ticked2, { skipped: true, reason: 'in-flight' });
      assert.equal(renewer._calls.length, 2);
    });
  });

  describe('start() / stop()', () => {
    it('immediately triggers one materialize tick on start', async () => {
      const fm = makeFakeFm();
      const orch = new AcmeOrchestrator({
        hostSpec: { commonName: 'h.test', altNames: [], challenge: 'http-01' },
        certRenewer: makeFakeRenewer(),
        fileMaterializer: fm,
        dnsWriter: dummyDnsWriter,
        isRenewer: false,
        materializeIntervalMs: 100_000,
        renewIntervalMs: 100_000,
        log: () => {}
      });
      orch.start();
      // Immediate prime — let microtasks run
      await new Promise(resolve => setImmediate(resolve));
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(fm._calls.length, 1);
      orch.stop();
    });

    it('immediately triggers one renew check on start when isRenewer=true', async () => {
      const renewer = makeFakeRenewer();
      const orch = new AcmeOrchestrator({
        // dns-01: orchestrator's start() guard now refuses http-01 (the only
        // challenge type this codebase doesn't implement) — pick dns-01 so the
        // renew chain actually runs.
        hostSpec: { commonName: 'h.test', altNames: [], challenge: 'dns-01' },
        certRenewer: renewer,
        fileMaterializer: makeFakeFm(),
        dnsWriter: dummyDnsWriter,
        isRenewer: true,
        materializeIntervalMs: 100_000,
        renewIntervalMs: 100_000,
        log: () => {}
      });
      orch.start();
      // Poll for the renew callback — survives slow CI runners / contended
      // event loops better than a fixed setTimeout.
      const deadline = Date.now() + 500;
      while (renewer._calls.length < 1 && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      assert.equal(renewer._calls.length, 1);
      orch.stop();
    });

    it('throws on double start', () => {
      const orch = new AcmeOrchestrator({
        hostSpec: { commonName: 'h.test', altNames: [], challenge: 'http-01' },
        certRenewer: makeFakeRenewer(),
        fileMaterializer: makeFakeFm(),
        dnsWriter: dummyDnsWriter,
        isRenewer: false,
        materializeIntervalMs: 100_000,
        log: () => {}
      });
      orch.start();
      assert.throws(() => orch.start(), /already running/);
      orch.stop();
    });

    it('stop() is idempotent and clears timers', () => {
      const orch = new AcmeOrchestrator({
        hostSpec: { commonName: 'h.test', altNames: [], challenge: 'http-01' },
        certRenewer: makeFakeRenewer(),
        fileMaterializer: makeFakeFm(),
        dnsWriter: dummyDnsWriter,
        isRenewer: true,
        materializeIntervalMs: 100_000,
        renewIntervalMs: 100_000,
        log: () => {}
      });
      orch.start();
      orch.stop();
      orch.stop(); // second call is a no-op
    });

    async function firstMaterializeLog (error) {
      const logs = [];
      const orch = new AcmeOrchestrator({
        hostSpec: { commonName: '*.ex.com', altNames: [], challenge: 'dns-01' },
        certRenewer: makeFakeRenewer(),
        fileMaterializer: { async checkOnce () { throw error; } },
        dnsWriter: dummyDnsWriter,
        isRenewer: false,
        materializeIntervalMs: 100_000,
        log: (m) => logs.push(m)
      });
      orch.start();
      await new Promise((resolve) => setImmediate(resolve));
      orch.stop();
      return logs.filter((l) => l.startsWith('initial materialize'));
    }

    it('[ACML1] a platform DB without leader is logged as a retry, not an error', async () => {
      const logs = await firstMaterializeLog(new Error('rqlite query failed (503): leader not found\n'));
      assert.deepEqual(logs, ['initial materialize: platform DB leader unavailable (restarting?), retrying on the next tick']);
    });

    it('[ACML3] a platform read that got no answer is logged as a retry, not an error', async () => {
      const err = Object.assign(new Error('rqlite query got no result at level default: HTTP 503: leader not found'), { name: 'RqliteNoAnswerError' });
      const logs = await firstMaterializeLog(err);
      assert.deepEqual(logs, ['initial materialize: platform DB leader unavailable (restarting?), retrying on the next tick']);
    });

    it('[ACML2] any other failure is still logged as an error with its message', async () => {
      const logs = await firstMaterializeLog(new Error('rqlite query failed (500): boom'));
      assert.deepEqual(logs, ['initial materialize error: rqlite query failed (500): boom']);
    });
  });
});
