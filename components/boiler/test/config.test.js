/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Config, PLATFORM_STORE_SCOPE } from '../src/config.ts';

const DEFAULT_CONFIG = `
services:
  mfa:
    active: false
    sessions:
      ttlSeconds: 1800
      maxPending: 10000
    methods:
      sms:
        endpoints:
          verify:
            url: ''
list:
  - name: a
`;

// Loaded as the 'base' scope (NODE_ENV-config.yml), between 'test' and the defaults.
const BASE_CONFIG = `
services:
  mfa:
    active: true
`;

describe('[BCFG] boiler config: values read are copies', function () {
  let dir;
  let config;

  before(function () {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'boiler-config-'));
    fs.writeFileSync(path.join(dir, 'default-config.yml'), DEFAULT_CONFIG);
    fs.writeFileSync(path.join(dir, 'base-config.yml'), BASE_CONFIG);
  });
  after(function () {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  beforeEach(function () {
    const noop = () => {};
    const logging = {
      getLogger: () => ({ debug: noop, warn: noop, info: noop, error: noop }),
      initLoggerWithConfig: noop
    };
    config = new Config().initSync({
      baseConfigDir: dir,
      skipOverrideConfig: true,
      extras: [{ scope: 'base-file', file: path.join(dir, 'base-config.yml') }]
    }, logging);
  });

  it('[BCFG1] a nested value of a removed scope does not survive in the lower scopes', function () {
    config.injectTestConfig({
      services: { mfa: { sessions: { maxPending: 2 }, methods: { sms: { endpoints: { verify: { success: { equals: 'ok' } } } } } } }
    });
    // Reading the parent keys merges the scopes.
    assert.strictEqual(config.get('services:mfa').sessions.maxPending, 2);
    assert.deepStrictEqual(config.get('services').mfa.methods.sms.endpoints.verify.success, { equals: 'ok' });
    assert.strictEqual(config.get().services.mfa.sessions.maxPending, 2);

    config.injectTestConfig({});

    const mfa = config.get('services:mfa');
    assert.strictEqual(mfa.sessions.maxPending, 10000);
    assert.strictEqual(mfa.sessions.ttlSeconds, 1800);
    assert.strictEqual(mfa.active, true);
    assert.deepStrictEqual(mfa.methods.sms.endpoints.verify, { url: '' });
    assert.strictEqual(config.get('services:mfa:methods:sms:endpoints:verify:success'), undefined);
    assert.strictEqual(config.has('services:mfa:methods:sms:endpoints:verify:success'), false);
    assert.strictEqual(config.getScopeAndValue('services:mfa:sessions:maxPending').scope, 'default-file');
  });

  it('[BCFG2] mutating a returned value does not change the config', function () {
    const mfa = config.get('services:mfa');
    mfa.sessions.maxPending = 1;
    mfa.active = 'changed';
    delete mfa.methods;
    config.get('list')[0].name = 'changed';
    config.get('list').push({ name: 'b' });
    config.get().services.mfa.sessions.ttlSeconds = 1;
    config.getScopeAndValue('services:mfa:sessions').value.ttlSeconds = 2;

    assert.deepStrictEqual(config.get('services:mfa'), {
      active: true,
      sessions: { ttlSeconds: 1800, maxPending: 10000 },
      methods: { sms: { endpoints: { verify: { url: '' } } } }
    });
    assert.deepStrictEqual(config.get('list'), [{ name: 'a' }]);
  });

  it('[BCFG3] scopes resolve as before: higher over lower, a non-object value stops the lookup', function () {
    config.injectTestConfig({ services: { mfa: { sessions: { ttlSeconds: 5 } } }, list: [{ name: 'test' }] });
    assert.deepStrictEqual(config.get('services:mfa:sessions'), { ttlSeconds: 5, maxPending: 10000 });
    assert.deepStrictEqual(config.get('list'), [{ name: 'test' }]);
    config.set('services:mfa:sessions', null);
    assert.strictEqual(config.get('services:mfa:sessions'), null);
    assert.strictEqual(config.has('services:mfa:sessions'), true);
    assert.strictEqual(config.get('services:mfa').sessions, null);
    assert.strictEqual(config.has('services:none'), false);
    assert.strictEqual(config.get('services:none'), undefined);
  });
});

describe('[BCFL] boiler config: override and bootstrap layers', function () {
  let dir;
  const noop = () => {};
  const logging = {
    getLogger: () => ({ debug: noop, warn: noop, info: noop, error: noop }),
    initLoggerWithConfig: noop
  };

  before(function () {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'boiler-layers-'));
    fs.writeFileSync(path.join(dir, 'default-config.yml'), 'a: default\nb: default\nc: default\nd: default\n');
    fs.writeFileSync(path.join(dir, 'base-config.yml'), 'a: base\nb: base\nc: base\n');
    fs.writeFileSync(path.join(dir, 'bootstrap-config.yml'), 'a: bootstrap\nb: bootstrap\n');
    fs.writeFileSync(path.join(dir, 'override-config.yml'), 'a: override\n');
  });
  after(function () {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('[BCFL1] override-config.yml wins over bootstrap-config.yml, which wins over the base file', function () {
    const config = new Config().initSync({
      baseConfigDir: dir,
      extras: [{ scope: 'base-file', file: path.join(dir, 'base-config.yml') }]
    }, logging);
    assert.strictEqual(config.get('a'), 'override');
    assert.strictEqual(config.get('b'), 'bootstrap');
    assert.strictEqual(config.get('c'), 'base');
    assert.strictEqual(config.get('d'), 'default');
  });

  it('[BCFL3] the platform-store scope outranks the files, the environment and the test scope, and can be replaced later', function () {
    const saved = { a: process.env.a, e: process.env.e };
    process.env.a = 'env';
    process.env.e = 'env';
    try {
      const config = new Config().initSync({
        baseConfigDir: dir,
        extras: [{ scope: 'base-file', file: path.join(dir, 'base-config.yml') }]
      }, logging);
      config.injectTestConfig({ f: 'test', o: { l: ['x', 'y'] } });
      assert.deepStrictEqual(Object.keys(config.store.stores).slice(0, 2), ['memory', PLATFORM_STORE_SCOPE]);
      assert.strictEqual(config.get('a'), 'override');
      assert.strictEqual(config.get('e'), 'env');

      config.replaceScopeConfig(PLATFORM_STORE_SCOPE, { a: 'store', b: 'store', c: 'store', e: 'store', f: 'store', n: { x: 1 }, o: { l: ['z'] } });
      for (const k of ['a', 'b', 'c', 'e', 'f']) assert.strictEqual(config.get(k), 'store', k);
      assert.strictEqual(config.getScopeAndValue('a').scope, PLATFORM_STORE_SCOPE);
      assert.deepStrictEqual(config.get('n'), { x: 1 });
      assert.deepStrictEqual(config.get('o'), { l: ['z'] }, 'a list replaces the longer one of a lower scope');
      // what the other scopes give
      assert.strictEqual(config.getLocal('a'), 'override');
      assert.strictEqual(config.getScopeAndValue('a', PLATFORM_STORE_SCOPE).scope, 'override-file');
      assert.strictEqual(config.getLocal('e'), 'env');
      assert.strictEqual(config.getLocal('n'), undefined);
      // still second after a replacement
      assert.deepStrictEqual(Object.keys(config.store.stores).slice(0, 2), ['memory', PLATFORM_STORE_SCOPE]);

      config.replaceScopeConfig(PLATFORM_STORE_SCOPE, {});
      assert.strictEqual(config.get('a'), 'override');
      assert.strictEqual(config.get('b'), 'bootstrap');
      assert.strictEqual(config.get('c'), 'base');
      assert.strictEqual(config.get('f'), 'test');
      assert.strictEqual(config.get('e'), 'env');
      assert.strictEqual(config.get('n'), undefined);
    } finally {
      for (const k of Object.keys(saved)) {
        if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
      }
    }
  });

  it('[BCFL4] config.set() writes the memory scope, never the platform-store scope', function () {
    const config = new Config().initSync({ baseConfigDir: dir, skipOverrideConfig: true }, logging);
    config.replaceScopeConfig(PLATFORM_STORE_SCOPE, { a: 'store' });
    config.set('a', 'set');
    assert.strictEqual(config.get('a'), 'set');
    assert.strictEqual(config.getScopeAndValue('a').scope, 'memory');
    config.replaceScopeConfig(PLATFORM_STORE_SCOPE, {});
    assert.strictEqual(config.get('a'), 'set', 'kept when the store scope is replaced');
  });

  it('[BCFL2] skipOverrideConfig skips both files', function () {
    const config = new Config().initSync({
      baseConfigDir: dir,
      skipOverrideConfig: true,
      extras: [{ scope: 'base-file', file: path.join(dir, 'base-config.yml') }]
    }, logging);
    assert.strictEqual(config.get('a'), 'base');
    assert.strictEqual(config.get('b'), 'base');
  });
});
