/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * [PLCM] the master's platform configuration step when the platform store
 * does not answer: started on its files' values, the master records boot
 * revisions of 0 once the store answers (a key read at boot changed since
 * reads as waiting for a restart, never the revision a previous start left
 * in the row); a restart of the workers is recorded only when the store
 * still answers at its end.
 */

const assert = require('node:assert/strict');
const pc = require('business/src/platformConfig/index.ts');
const { startMasterPlatformConfig } = require('business/src/platformConfig/master.ts');
const { stopPlatformConfigPolling } = require('business/src/platformConfig/boot.ts');

const CORE = 'core-plcm';
const KEY = 'test-only.atBoot';
const BY = Object.freeze({ kind: 'cli', coreId: 'other-core' });

/** A platform KV in memory that refuses every call while `down`. */
function memoryKv () {
  const rows = new Map();
  const kv = {
    down: false,
    guard () { if (kv.down) throw new Error('the store does not answer'); },
    async getPlatformKv (k) { kv.guard(); return rows.has(k) ? rows.get(k) : null; },
    async setPlatformKv (k, v) { kv.guard(); rows.set(k, v); },
    async setPlatformKvIfAbsent (k, v) { kv.guard(); if (rows.has(k)) return false; rows.set(k, v); return true; },
    async replacePlatformKvIfValue (k, old, v) {
      kv.guard();
      if (rows.get(k) !== old) return false;
      if (v == null) rows.delete(k); else rows.set(k, v);
      return true;
    },
    async listPlatformKvEntries (prefix) { kv.guard(); return [...rows].filter(([k]) => k.startsWith(prefix)).map(([key, value]) => ({ key, value })); }
  };
  return kv;
}

/** A configuration whose `platform-store` scope sits above the files. */
function fakeConfig () {
  const local = { core: { id: CORE }, platform: { configPollSeconds: 1 }, 'test-only': { atBoot: 'from-the-files' } };
  let store = {};
  const at = (tree, p) => p.split(':').reduce((n, s) => (n == null ? undefined : n[s]), tree);
  return {
    get: (p) => { const v = at(store, p); return v !== undefined ? v : at(local, p); },
    getLocal: (p) => at(local, p),
    replaceScopeConfig: (_scope, tree) => { store = tree; }
  };
}

async function until (check, what) {
  for (let i = 0; i < 60; i++) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('timed out waiting for ' + what);
}

describe('[PLCM] the master\'s platform configuration without the store at its start', function () {
  this.timeout(20000);
  let master = null;

  before(() => {
    pc.setSchemaForTests({ [KEY]: { schema: { type: 'string', maxLength: 40 }, appliesAt: 'restart', sensitive: false, capability: 'config' } });
  });
  after(() => {
    pc.setSchemaForTests(null);
  });
  afterEach(() => {
    master?.stop();
    master = null;
    stopPlatformConfigPolling();
  });

  it('[PLCM1] boot revisions read 0 once the store answers; a restart of the workers is recorded only when the store answers at its end', async () => {
    const kv = memoryKv();
    const config = fakeConfig();
    const set = await pc.setEntry(kv, KEY, 'from-the-store', BY);
    // A previous start of this core had loaded that revision.
    await pc.recordBoot(kv, CORE, set.rev, true);
    kv.down = true;
    master = await startMasterPlatformConfig({ config, db: kv, logger: { info: () => {}, warn: () => {} } });
    assert.equal(config.get('test-only:atBoot'), 'from-the-files', 'started on the files\' value');
    kv.down = false;
    const row = async () => JSON.parse(await kv.getPlatformKv(pc.CORE_REV_PREFIX + CORE));
    await until(async () => (await row()).bootRev === 0, 'bootRev 0');
    assert.equal((await row()).hostBootRev, 0);
    assert.deepEqual((await pc.restartPending(kv, [CORE])).workers, [CORE], 'its workers run the files\' value: a restart is pending');
    await until(() => config.get('test-only:atBoot') === 'from-the-store', 'the master loads the store once it answers');

    // A restart of the workers whose end finds the store gone: not recorded.
    await master.beforeWorkersRestart();
    kv.down = true;
    await master.afterWorkersRestart();
    kv.down = false;
    assert.equal((await row()).bootRev, 0, 'not recorded');
    // Then one that ends with the store answering.
    await master.beforeWorkersRestart();
    await master.afterWorkersRestart();
    assert.equal((await row()).bootRev, set.rev);
    assert.deepEqual((await pc.restartPending(kv, [CORE])).workers, []);
    assert.equal((await row()).hostBootRev, 0, 'the master itself still runs on its files\' boot values');
  });

  it('[PLCM2] a write of the value a row holds already changes nothing: no revision, no history entry, no restart asked', async () => {
    const kv = memoryKv();
    const first = await pc.setEntry(kv, KEY, 'same', BY);
    const restart = await pc.restartRevs(kv);
    const again = await pc.setEntry(kv, KEY, 'same', { kind: 'cli', coreId: 'third-core' });
    assert.equal(again.revBumped, false);
    assert.equal(again.rev, first.rev);
    assert.equal(await pc.currentRev(kv), first.rev);
    assert.deepEqual(await pc.restartRevs(kv), restart);
    assert.equal((await pc.listHistory(kv)).length, 1);
    assert.equal((await pc.getEntry(kv, KEY)).updatedBy.coreId, 'other-core', 'the row keeps its writer');
  });
});
