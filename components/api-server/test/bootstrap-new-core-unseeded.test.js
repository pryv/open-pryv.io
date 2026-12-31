/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * [BNCU] `bin/bootstrap.js new-core` against this core's real platform store:
 * without a row for a value a joining core requires at its first boot (the
 * bundle carries none), no bundle is issued, unless --allow-unseeded-store;
 * once the rows exist, the bundle is issued. Through cliOps and through the
 * command itself.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { childTestEnv } = require('test-helpers');
const { ClusterCA, cliOps } = require('business/src/bootstrap/index.ts');
const { unseededBootKeys } = require('business/src/platformConfig/joinRequirements.ts');
const pc = require('business/src/platformConfig/index.ts');

/* global initTests, initCore, assert, cuid */

const REPO_ROOT = path.resolve(import.meta.dirname, '../../..');
// The test configuration turns the password-reset and verification mails off: their pages are not required.
const REQUIRED = ['service.name', 'service.home', 'service.support', 'service.terms', 'service.eventTypes', 'auth.trustedApps'];
const BY = Object.freeze({ kind: 'cli', coreId: 'bncu' });

describe('[BNCU] new-core refuses a platform store without the values a joining core requires at its first boot', function () {
  this.timeout(120000);

  let tmp, ca, tokensPath, db, config, saved;
  const issued = [];

  before(async function () {
    await initTests();
    await initCore();
    config = await require('@pryv/boiler').getConfig();
    db = require('storages').platformDB;
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pryv-bncu-'));
    ca = new ClusterCA({ dir: path.join(tmp, 'ca') });
    ca.ensure();
    tokensPath = path.join(tmp, 'tokens.json');
    // The rows of the required keys, put back after.
    saved = new Map();
    for (const key of pc.BOOT_REQUIRED_KEYS) saved.set(key, await db.getPlatformKv(pc.ROW_PREFIX + key));
  });

  after(async function () {
    if (db != null) {
      for (const [key, raw] of saved ?? []) {
        if (raw == null) await db.deletePlatformKv(pc.ROW_PREFIX + key);
        else await db.setPlatformKv(pc.ROW_PREFIX + key, raw);
      }
      for (const { coreId, ip } of issued) {
        await db.deleteCoreInfo(coreId).catch(() => {});
        await db.deleteDnsRecord(coreId).catch(() => {});
        const lsc = await db.getDnsRecord('lsc').catch(() => null);
        if (lsc != null && Array.isArray(lsc.a) && lsc.a.includes(ip)) {
          const rest = lsc.a.filter((x) => x !== ip);
          if (rest.length === 0) await db.deleteDnsRecord('lsc');
          else await db.setDnsRecord('lsc', { ...lsc, a: rest });
        }
      }
    }
    if (tmp != null) fs.rmSync(tmp, { recursive: true, force: true });
  });

  async function unseed () {
    for (const key of pc.BOOT_REQUIRED_KEYS) await db.deletePlatformKv(pc.ROW_PREFIX + key);
  }

  // Values a row may hold (the test configuration's own may not be: an http: event types URL).
  const ROW_VALUES = Object.freeze({
    'service.name': 'Join Test',
    'service.home': 'https://home.example.com',
    'service.support': 'https://support.example.com',
    'service.terms': 'https://terms.example.com',
    'service.eventTypes': 'https://types.example.com/flat.json',
    'auth.trustedApps': '*@https://account.example.com'
  });

  async function seedRequired () {
    for (const key of REQUIRED) {
      const value = ROW_VALUES[key];
      assert.ok(pc.rowLoadable(key, value), key);
      await db.setPlatformKv(pc.ROW_PREFIX + key, JSON.stringify({ value, updatedAt: Date.now(), updatedBy: BY }));
    }
  }

  function newCoreOpts (tag, extra = {}) {
    const coreId = 'bncu-' + tag + '-' + cuid().slice(-6).toLowerCase();
    const ip = '10.0.7.' + (issued.length + 10);
    issued.push({ coreId, ip });
    return {
      platformDB: db,
      caDir: ca.dir,
      tokensPath,
      dnsDomain: null,
      ackUrlBase: 'https://ca-holder.example.com',
      secrets: { adminAccessKey: config.get('auth:adminAccessKey'), filesReadTokenSecret: config.get('auth:filesReadTokenSecret') },
      rqlite: { raftPort: 4002, httpPort: 4001, joinAddresses: ['10.0.0.1:4002'] },
      coreId,
      ip,
      outPath: path.join(tmp, coreId + '.age'),
      unseededBootKeys: () => unseededBootKeys(config, db),
      ...extra
    };
  }

  const tokensFor = (coreId) => cliOps.listTokens({ tokensPath }).filter((t) => t.coreId === coreId);

  it('[BNCU1] no row: the missing keys named, nothing registered, no token, no bundle', async () => {
    await unseed();
    assert.deepEqual(await unseededBootKeys(config, db), { ignored: false, missing: REQUIRED });
    const opts = newCoreOpts('refused');
    await assert.rejects(cliOps.newCore(opts), (err) => {
      assert.ok(err.message.startsWith('new-core: the platform store holds no value for ' + REQUIRED.join(', ') + ','), err.message);
      return true;
    });
    assert.equal(await db.getCoreInfo(opts.coreId), null);
    assert.deepEqual(tokensFor(opts.coreId), []);
    assert.equal(fs.existsSync(opts.outPath), false);
  });

  it('[BNCU2] once the rows exist the bundle is issued; the override issues without them, with a warning', async () => {
    await seedRequired();
    assert.deepEqual(await unseededBootKeys(config, db), { ignored: false, missing: [] });
    const seeded = newCoreOpts('seeded');
    const ok = await cliOps.newCore(seeded);
    assert.equal(ok.unseededWarning, null);
    assert.ok(fs.existsSync(seeded.outPath));
    assert.ok(await db.getCoreInfo(seeded.coreId));

    await db.deletePlatformKv(pc.ROW_PREFIX + 'auth.trustedApps');
    const forced = newCoreOpts('forced', { allowUnseededStore: true });
    const res = await cliOps.newCore(forced);
    assert.match(res.unseededWarning, /^the platform store holds no value for auth\.trustedApps, which/);
    assert.ok(fs.existsSync(forced.outPath));
    assert.equal(tokensFor(forced.coreId).length, 1);
  });

  it('[BNCU3] bin/bootstrap.js new-core: refused (exit 1, the keys named), then issued with --allow-unseeded-store (a warning)', async () => {
    await unseed();
    const run = (coreId, ip, ...extra) => spawnSync(process.execPath, [
      path.join(REPO_ROOT, 'bin/bootstrap.js'), 'new-core', '--id', coreId, '--ip', ip,
      '--ca-dir', ca.dir, '--tokens-path', tokensPath, '--out', path.join(tmp, coreId + '.age'), ...extra
    ], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      env: { ...process.env, ...childTestEnv(), dns__domain: 'bncu.example.com', core__url: 'https://ca-holder.example.com' },
      timeout: 60000
    });
    const refused = newCoreOpts('cli');
    let res = run(refused.coreId, refused.ip);
    assert.equal(res.status, 1, res.stdout + res.stderr);
    assert.ok(res.stderr.includes('holds no value for ' + REQUIRED.join(', ')), res.stderr);
    assert.match(res.stderr, /--allow-unseeded-store/);
    assert.equal(fs.existsSync(path.join(tmp, refused.coreId + '.age')), false);
    assert.equal(await db.getCoreInfo(refused.coreId), null);

    res = run(refused.coreId, refused.ip, '--allow-unseeded-store');
    assert.equal(res.status, 0, res.stdout + res.stderr);
    assert.match(res.stderr, /WARNING \(--allow-unseeded-store\): the platform store holds no value for service\.name/);
    assert.match(res.stdout, /Bundle written:/);
    assert.ok(fs.existsSync(path.join(tmp, refused.coreId + '.age')));
  });
});
