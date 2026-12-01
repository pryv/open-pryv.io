/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
/* global initTests, initCore, assert */

/**
 * [DRPC] the boot validator refuses, inside the Docker image only, a user data
 * root (storages.engines.sqlite.path) that lands on the container's own
 * filesystem or on a tmpfs while an engine writes durable data there. The
 * mount table is injected, so nothing here depends on the host.
 *
 * `-seq` because the api-server mocha hooks run a Platform DB integrity
 * check; the tests themselves do not touch storage.
 */

const fs = require('node:fs');
const yaml = require('js-yaml');

const OVERLAY_ROOT = '1 0 0:50 / / rw,relatime master:1 - overlay overlay rw,lowerdir=/x';
const PROC = '2 1 0:52 / /proc rw,nosuid - proc proc rw';
function mount (id, mountPoint, fstype) {
  return `${id} 1 8:1 /x ${mountPoint} rw,relatime - ${fstype} /dev/sda1 rw`;
}

describe('[DRPC] config-validation user data root persistence', () => {
  let validation;

  before(async function () {
    this.timeout(30000);
    await initTests();
    await initCore();
    validation = require('../../../config/plugins/config-validation.js');
  });

  const DEFAULT_ENGINES = { base: 'postgresql', file: 'filesystem', audit: 'sqlite', series: 'postgresql' };
  const DISKLESS_ENGINES = { base: 'postgresql', file: 's3', audit: 'postgresql', series: 'postgresql' };

  function fakeConfig (sqlitePath, engines = DEFAULT_ENGINES, extra = {}) {
    const values = {
      'storages:base:engine': engines.base,
      'storages:file:engine': engines.file,
      'storages:audit:engine': engines.audit,
      'storages:series:engine': engines.series,
      'storages:engines:sqlite:path': sqlitePath,
      ...extra
    };
    return { get: (key) => values[key] };
  }

  function check (sqlitePath, mountLines, { env = { PRYV_IMAGE_TAG: 'dev' }, engines, extra } = {}) {
    const problems = [];
    const readMountinfo = typeof mountLines === 'function' ? mountLines : () => mountLines.join('\n') + '\n';
    validation.checkUserDataRootPersistence(fakeConfig(sqlitePath, engines, extra), problems, { env, readMountinfo });
    return problems;
  }

  it('[DRP1] outside the image nothing is checked, even on the root filesystem', () => {
    assert.deepStrictEqual(check('/app/var-pryv/users', [OVERLAY_ROOT], { env: {} }), []);
  });

  it('[DRP2] the default root on the container filesystem is a located problem', () => {
    const problems = check('/app/var-pryv/users', [OVERLAY_ROOT, PROC, mount(30, '/app/var-pryv/rqlite-data', 'ext4')]);
    assert.strictEqual(problems.length, 1, JSON.stringify(problems));
    assert.deepStrictEqual(problems[0].path, ['storages', 'engines', 'sqlite', 'path']);
    assert.match(problems[0].message, /ephemeral/);
    assert.match(problems[0].message, /PRYV_EPHEMERAL_DATA_OK/);
    assert.strictEqual(problems[0].payload.mountPoint, '/');
    assert.strictEqual(problems[0].payload.fstype, 'overlay');
  });

  it('[DRP3] a root under a bind mount passes', () => {
    assert.deepStrictEqual(check('/app/data/users', [OVERLAY_ROOT, mount(30, '/app/data', 'ext4')]), []);
  });

  it('[DRP4] a mount exactly at the root passes', () => {
    assert.deepStrictEqual(check('/app/var-pryv/users', [OVERLAY_ROOT, mount(30, '/app/var-pryv/users', 'xfs')]), []);
  });

  it('[DRP5] a tmpfs is ephemeral unless no engine writes durable data there', () => {
    const lines = [OVERLAY_ROOT, mount(30, '/app/var-pryv', 'tmpfs')];
    const problems = check('/app/var-pryv/users', lines);
    assert.strictEqual(problems.length, 1);
    assert.strictEqual(problems[0].payload.fstype, 'tmpfs');
    assert.deepStrictEqual(check('/app/var-pryv/users', lines, { engines: DISKLESS_ENGINES }), []);
  });

  it('[DRP6] PRYV_EPHEMERAL_DATA_OK=true opts out', () => {
    assert.deepStrictEqual(check('/app/var-pryv/users', [OVERLAY_ROOT], { env: { PRYV_IMAGE_TAG: 'dev', PRYV_EPHEMERAL_DATA_OK: 'true' } }), []);
  });

  it('[DRP7] an unreadable mount table skips the check', () => {
    assert.deepStrictEqual(check('/app/var-pryv/users', () => { throw new Error('ENOENT'); }), []);
  });

  it('[DRP8] a mount only covers whole path components', () => {
    const problems = check('/app/data/users', [OVERLAY_ROOT, mount(30, '/app/data2', 'ext4')]);
    assert.strictEqual(problems.length, 1);
    assert.strictEqual(problems[0].payload.mountPoint, '/');
  });

  it('[DRP9] escaped mount points are decoded', () => {
    assert.deepStrictEqual(check('/app/my data/users', [OVERLAY_ROOT, mount(30, '/app/my\\040data', 'ext4')]), []);
  });

  it('[DRP10] at the same mount point the later line wins', () => {
    assert.strictEqual(check('/app/data/users', [OVERLAY_ROOT, mount(30, '/app/data', 'ext4'), mount(31, '/app/data', 'tmpfs')]).length, 1);
    assert.deepStrictEqual(check('/app/data/users', [OVERLAY_ROOT, mount(30, '/app/data', 'tmpfs'), mount(31, '/app/data', 'ext4')]), []);
  });

  it('[DRP12] the managed store on SQLite: its root (default var-pryv/managed-users) is checked too, on its own path', () => {
    const SQLITE = { base: 'sqlite', file: 'filesystem', audit: 'sqlite', series: 'sqlite' };
    const usersOnVolume = [OVERLAY_ROOT, mount(30, '/app/data', 'ext4')];
    // store off: only the users root, which is on a volume
    assert.deepStrictEqual(check('/app/data/users', usersOnVolume, { engines: SQLITE }), []);
    // store on, default root: on the container filesystem
    let problems = check('/app/data/users', usersOnVolume, { engines: SQLITE, extra: { 'managedStorage:active': true } });
    assert.strictEqual(problems.length, 1, JSON.stringify(problems));
    assert.deepStrictEqual(problems[0].path, ['storages', 'managed', 'sqlite', 'path']);
    assert.match(problems[0].payload.path, /var-pryv\/managed-users$/);
    assert.match(problems[0].message, /managed/);
    assert.match(problems[0].message, /PRYV_EPHEMERAL_DATA_OK/);
    // a configured root on the volume passes; on a tmpfs it does not
    const onVolume = { 'managedStorage:active': true, 'storages:managed:sqlite:path': '/app/data/managed-users' };
    assert.deepStrictEqual(check('/app/data/users', usersOnVolume, { engines: SQLITE, extra: onVolume }), []);
    problems = check('/app/data/users', [...usersOnVolume, mount(31, '/app/data/managed-users', 'tmpfs')], { engines: SQLITE, extra: onVolume });
    assert.strictEqual(problems.length, 1);
    assert.strictEqual(problems[0].payload.fstype, 'tmpfs');
    // both roots ephemeral: two problems, each on its own path
    problems = check('/app/var-pryv/users', [OVERLAY_ROOT], { engines: SQLITE, extra: { 'managedStorage:active': true } });
    assert.deepStrictEqual(problems.map((p) => p.path.join('.')), ['storages.engines.sqlite.path', 'storages.managed.sqlite.path']);
  });

  it('[DRP13] the managed store on PostgreSQL (its engine, or the base engine) has no root to check', () => {
    const ACTIVE = { 'managedStorage:active': true };
    assert.deepStrictEqual(check('/app/var-pryv/users', [OVERLAY_ROOT], { engines: DISKLESS_ENGINES, extra: ACTIVE }), []);
    const SQLITE = { base: 'sqlite', file: 's3', audit: 'postgresql', series: 'postgresql' };
    const problems = check('/app/data/users', [OVERLAY_ROOT, mount(30, '/app/data', 'ext4')], { engines: SQLITE, extra: { ...ACTIVE, 'storages:managed:engine': 'postgresql' } });
    assert.deepStrictEqual(problems, []);
    // a managed store on SQLite under a PostgreSQL base: checked although no other engine writes to disk
    const managedSqlite = check('/app/var-pryv/users', [OVERLAY_ROOT], { engines: DISKLESS_ENGINES, extra: { ...ACTIVE, 'storages:managed:engine': 'sqlite' } });
    assert.deepStrictEqual(managedSqlite.map((p) => p.path.join('.')), ['storages.managed.sqlite.path']);
  });

  it('[DRP11] production-config.yml carries no environment placeholder and no storages block', () => {
    const file = require.resolve('../../../config/production-config.yml');
    const doc = yaml.load(fs.readFileSync(file, 'utf8'));
    assert.strictEqual(doc.storages, undefined);
    const found = [];
    (function walk (node, at) {
      if (typeof node === 'string') {
        if (/\$\{[A-Z_][A-Z0-9_]*\}/.test(node)) found.push(at);
      } else if (node && typeof node === 'object') {
        for (const [k, v] of Object.entries(node)) walk(v, at + '.' + k);
      }
    })(doc, '');
    assert.deepStrictEqual(found, []);
  });
});
