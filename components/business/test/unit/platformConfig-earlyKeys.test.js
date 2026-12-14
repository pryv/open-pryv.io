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

  it('[PCK19] integrity switches, content indexes, log levels: early, the strict value only for a switch, the declarations the engine builds', () => {
    for (const k of ['integrity.isActive.events', 'integrity.isActive.attachments', 'integrity.isActive.accesses']) {
      assert.equal(SCHEMA[k].early, true, k);
      assert.deepEqual([SCHEMA[k].stepUp, SCHEMA[k].ownerOnly], [true, true], k);
      assert.ok(ok(k, true), k);
      assert.ok(!ok(k, false), k + ': turning a check off stays a file line');
    }
    assert.equal(SCHEMA['integrity.isActive.accesses'].appliesAt, 'host-restart', 'the master writes accesses too');
    assert.equal(SCHEMA['integrity.algorithm'], undefined);
    const ci = 'storages.contentIndexes';
    assert.equal(SCHEMA[ci].early, true);
    assert.ok(ok(ci, []));
    assert.ok(ok(ci, [{ field: 'content', path: 'drug.codes.atc', types: ['medication/exposure-assertion-v1'] }, { path: 'a' }]));
    for (const bad of [[{ field: 'other', path: 'a' }], [{ types: ['x/y'] }], [{ path: 'a', extra: 1 }], [{ path: 'a', types: ["x'y"] }],
      Array.from({ length: 51 }, () => ({ path: 'a' }))]) {
      assert.ok(!ok(ci, bad), JSON.stringify(bad).slice(0, 80));
    }
    assert.equal(SCHEMA[ci].localCheck(local({ storages: { base: { engine: 'postgresql' } } }), []), null);
    assert.match(SCHEMA[ci].localCheck(local({ storages: { base: { engine: 'sqlite' } } }), []), /no content indexes/);
    for (const k of ['logs.console.level', 'logs.file.level']) {
      assert.ok(ok(k, 'debug', 'core'));
      assert.ok(!ok(k, 'verbose', 'core'));
      assert.equal(CORE_SCHEMA[k].early, true);
    }
    const early = [...Object.entries(SCHEMA), ...Object.entries(CORE_SCHEMA)].filter(([, d]) => d.early === true).map(([k]) => k).sort();
    assert.deepEqual(early, ['integrity.isActive.accesses', 'integrity.isActive.attachments', 'integrity.isActive.events', 'logs.console.level', 'logs.file.level', 'storages.contentIndexes'],
      'the list is frozen: a key read before the store answers is a decision');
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
