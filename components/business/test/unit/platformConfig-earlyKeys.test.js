/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * [PCK] the keys read before the platform store answers (through the boot
 * cache), and the account limits held as platform rows.
 */

const assert = require('node:assert/strict');
const pc = require('business/src/platformConfig/index.ts');

describe('[PCK] the keys read before the store answers, and the account limits', function () {
  const { SCHEMA, CORE_SCHEMA, setDataStoreProbe } = require('business/src/platformConfig/schema.ts');
  const ok = (key, value, family = 'platform') => pc.valueErrors(key, value, family) == null;
  const local = (tree) => ({ get: () => { throw new Error('local only'); }, getLocal: (p) => p.split(':').reduce((n, s) => (n == null ? undefined : n[s]), tree) });
  after(() => setDataStoreProbe(null));

  it('[PCK19] integrity switches, log levels: early, the strict value only for a switch; the content indexes stay in the files', () => {
    for (const k of ['integrity.isActive.events', 'integrity.isActive.attachments', 'integrity.isActive.accesses']) {
      assert.equal(SCHEMA[k].early, true, k);
      assert.deepEqual([SCHEMA[k].stepUp, SCHEMA[k].ownerOnly], [true, true], k);
      assert.ok(ok(k, true), k);
      assert.ok(!ok(k, false), k + ': turning a check off stays a file line');
    }
    assert.equal(SCHEMA['integrity.isActive.accesses'].appliesAt, 'host-restart', 'the master writes accesses too');
    assert.equal(SCHEMA['integrity.algorithm'], undefined);
    // Reconciled before the store answers, by a process that drops what it does not declare: not a row in this release.
    assert.equal(SCHEMA['storages.contentIndexes'], undefined);
    assert.match(pc.NOT_IN_STORE['storages.contentIndexes.**'] ?? '', /reconciled when each process starts the storages/);
    for (const k of ['logs.console.level', 'logs.file.level']) {
      assert.ok(ok(k, 'debug', 'core'));
      assert.ok(!ok(k, 'verbose', 'core'));
      assert.equal(CORE_SCHEMA[k].early, true);
    }
    const early = [...Object.entries(SCHEMA), ...Object.entries(CORE_SCHEMA)].filter(([, d]) => d.early === true).map(([k]) => k).sort();
    assert.deepEqual(early, ['integrity.isActive.accesses', 'integrity.isActive.attachments', 'integrity.isActive.events', 'logs.console.level', 'logs.file.level',
      'oauth.extensionOptions', 'sso.callbackBaseURL', 'sso.enabled', 'sso.landingPageURL', 'sso.providers'],
    'the list is frozen: a key read before the store answers is a decision');
  });

  it('[PCK22] a core without a boot cache cannot apply a key read before the store answers: listed as not applied there', () => {
    const early = [...Object.entries(SCHEMA), ...Object.entries(CORE_SCHEMA)].filter(([, d]) => d.early === true);
    const withCache = local({ storages: { engines: { sqlite: { path: '/data/pryv/users' } } } });
    const off = local({ storages: { engines: { sqlite: { path: '/data/pryv/users' } } }, platform: { configStore: { cacheFile: false } } });
    const noDataDir = local({});
    for (const [key, def] of early) {
      const family = Object.prototype.hasOwnProperty.call(CORE_SCHEMA, key) ? 'core' : 'platform';
      const value = family === 'core' ? 'debug' : true;
      assert.equal(pc.rowNotApplied(withCache, { key, value }, undefined, family), null, key + ': applied where the cache is');
      for (const [name, reader] of [['cacheFile: false', off], ['no data directory', noDataDir]]) {
        const why = pc.rowNotApplied(reader, { key, value }, undefined, family);
        assert.equal(why?.reason, 'not-applicable', key + ', ' + name);
        assert.match(why.detail, /no boot cache/, key + ', ' + name);
      }
      assert.equal(typeof def.localCheck, 'function', key);
    }
  });

  it('[PCK20] account limits: platform rows with a second factor; a field limit is never turned off by a row; a counted quota applies only where the data store counts it', () => {
    const keys = Object.keys(SCHEMA).filter((k) => /^limits\./.test(k)).sort();
    assert.deepEqual(keys, ['limits.accesses.maxPermissions', 'limits.account.maxAccesses', 'limits.account.maxAttachmentBytes', 'limits.account.maxEvents',
      'limits.events.maxAttachments', 'limits.events.maxContentBytes', 'limits.fields.maxClientDataBytes', 'limits.fields.maxDescriptionBytes']);
    for (const k of keys) {
      assert.equal(SCHEMA[k].stepUp, true, k);
      assert.equal(SCHEMA[k].appliesAt, 'live', k);
    }
    for (const k of ['limits.account.maxEvents', 'limits.account.maxAccesses']) assert.ok(ok(k, 0), k + ': a quota may be off');
    for (const k of ['limits.fields.maxClientDataBytes', 'limits.accesses.maxPermissions', 'limits.events.maxAttachments', 'limits.events.maxContentBytes']) {
      assert.ok(!ok(k, 0), k + ' refuses 0');
    }
    assert.ok(!ok('limits.fields.maxClientDataBytes', 1023));
    const check = SCHEMA['limits.account.maxEvents'].localCheck;
    setDataStoreProbe(null);
    assert.match(check(local({}), 100), /not started yet/);
    assert.equal(check(local({}), 0), null, 'off needs no counting');
    setDataStoreProbe(() => ({}));
    assert.match(check(local({}), 100), /cannot be applied/);
    setDataStoreProbe(() => ({ getLocalUsage () {}, countLocalEvents () {} }));
    assert.equal(check(local({}), 100), null);
    assert.match(check(local({ custom: { dataStores: [{ id: 'local', override: true, path: '/x' }] } }), 100), /data store of its own/);
    assert.equal(SCHEMA['limits.account.maxAccesses'].localCheck(local({}), 5), null, 'not a counted quota');
  });
});
