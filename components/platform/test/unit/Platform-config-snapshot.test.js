/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const { Platform } = require('../../src/Platform.ts');

function platformWithAdminKey (adminKey, filesReadTokenSecret = 'a-files-read-token-secret-0123456789') {
  const values = { 'core:id': 'core-a', 'auth:adminAccessKey': adminKey, 'auth:filesReadTokenSecret': filesReadTokenSecret, 'integrity:algorithm': 'sha256' };
  const platform = new Platform();
  platform._setDependenciesForTests({}, null, { get: (key) => values[key] });
  return platform;
}

/**
 * The boot log and `bin/observability.js show` print a fingerprint of the
 * admin key so operators can compare it across cores. A plain SHA-256 prefix
 * let anyone holding a log line test candidate keys against it directly.
 */
describe('[PLFP] admin key fingerprint in the config snapshot', () => {
  it('[PLFP1] is keyed: not the SHA-256 of the key, the same for the same key, different for another', () => {
    const key = 'an-admin-key-for-plfp1-0123456789';
    const { snapshot } = platformWithAdminKey(key).getPlatformConfigSnapshot();
    const fingerprint = snapshot['auth.adminAccessKey.fingerprint'];
    assert.match(fingerprint, /^[0-9a-f]{16}$/);
    const plain = crypto.createHash('sha256').update(key).digest('hex');
    assert.ok(!plain.startsWith(fingerprint), 'not a SHA-256 prefix of the key');
    assert.ok(!JSON.stringify(snapshot).includes(plain.slice(0, 16)), 'no SHA-256 prefix anywhere in the snapshot');
    assert.equal(platformWithAdminKey(key).getPlatformConfigSnapshot().snapshot['auth.adminAccessKey.fingerprint'], fingerprint);
    assert.notEqual(platformWithAdminKey(key + 'x').getPlatformConfigSnapshot().snapshot['auth.adminAccessKey.fingerprint'], fingerprint);
  });

  it('[PLFP2] needs a second platform secret: the admin key alone does not give the fingerprint', () => {
    const key = 'an-admin-key-for-plfp2-0123456789';
    const fingerprint = platformWithAdminKey(key, 'secret-one-0123456789-abcdefghij').getPlatformConfigSnapshot().snapshot['auth.adminAccessKey.fingerprint'];
    assert.match(fingerprint, /^[0-9a-f]{16}$/);
    assert.notEqual(platformWithAdminKey(key, 'secret-two-0123456789-abcdefghij').getPlatformConfigSnapshot().snapshot['auth.adminAccessKey.fingerprint'], fingerprint);
    // Computable from the admin key alone (an HMAC keyed by it over any fixed label): not the logged value.
    const keyOnly = crypto.createHmac('sha256', key).update('pryv.io admin access key fingerprint v1').digest('hex').slice(0, 16);
    assert.notEqual(fingerprint, keyOnly);
  });
});

function platformWith (extra = {}) {
  const values = Object.assign({
    'core:id': 'core-a',
    'dns:domain': 'pcs.example.com',
    'auth:adminAccessKey': 'an-admin-key-for-pcs1-0123456789',
    'auth:filesReadTokenSecret': 'a-files-read-token-secret-0123456789',
    'integrity:algorithm': 'sha256'
  }, extra);
  const platform = new Platform();
  platform._setDependenciesForTests({}, null, { get: (key) => values[key] });
  return platform;
}

/**
 * The cluster credentials (rqlite HTTP API password, core-to-core key) are
 * platform-wide: the snapshot shows a keyed fingerprint of each when set, so
 * operators see a core that holds another value. A platform that sets neither
 * keeps the snapshot, and the hash, of earlier releases.
 */
describe('[PCS] cluster credentials in the config snapshot', () => {
  it('[PCSN1] unchanged snapshot and hash without them; a fingerprint of each, and a non-default peerAuth, when set', () => {
    // The snapshot of earlier releases, rebuilt here independently of the code.
    const adminFp = crypto.createHmac('sha256', 'a-files-read-token-secret-0123456789')
      .update('pryv.io admin access key fingerprint v2\nan-admin-key-for-pcs1-0123456789').digest('hex').slice(0, 16);
    const legacy = {
      'dns.domain': 'pcs.example.com',
      'integrity.algorithm': 'sha256',
      'versioning.deletionMode': null,
      'uploads.maxSizeMb': null,
      'auth.adminAccessKey.fingerprint': adminFp
    };
    const legacyHash = crypto.createHash('sha256').update(JSON.stringify(legacy)).digest('hex').slice(0, 16);
    for (const extra of [{}, { 'cluster:peerKey': '', 'storages:engines:rqlite:auth:password': '' }, { 'cluster:peerAuth': 'adminKey' }]) {
      const { snapshot, hash } = platformWith(extra).getPlatformConfigSnapshot();
      assert.deepEqual(snapshot, legacy, JSON.stringify(extra));
      assert.equal(hash, legacyHash, JSON.stringify(extra));
    }

    const password = 'an-rqlite-password-for-pcs1-0123456789';
    const peerKey = 'a-core-to-core-key-for-pcs1-0123456789';
    const set = platformWith({
      'storages:engines:rqlite:auth:password': password,
      'cluster:peerKey': peerKey,
      'cluster:peerAuth': 'signed-only'
    }).getPlatformConfigSnapshot();
    const rqliteFp = set.snapshot['storages.engines.rqlite.auth.fingerprint'];
    const peerFp = set.snapshot['cluster.peerKey.fingerprint'];
    assert.match(rqliteFp, /^[0-9a-f]{16}$/);
    assert.match(peerFp, /^[0-9a-f]{16}$/);
    assert.notEqual(rqliteFp, peerFp);
    assert.equal(set.snapshot['cluster.peerAuth'], 'signed-only');
    assert.equal(set.snapshot['auth.adminAccessKey.fingerprint'], adminFp, 'admin key fingerprint unchanged');
    assert.notEqual(set.hash, legacyHash);
    const text = JSON.stringify(set.snapshot);
    assert.ok(!text.includes(password) && !text.includes(peerKey), 'no secret in the snapshot');
    for (const secret of [password, peerKey]) {
      assert.ok(!text.includes(crypto.createHash('sha256').update(secret).digest('hex').slice(0, 16)), 'not a SHA-256 prefix');
    }

    // Another value on another core shows; the username is part of the rqlite fingerprint.
    const other = (extra) => platformWith(Object.assign({
      'storages:engines:rqlite:auth:password': password, 'cluster:peerKey': peerKey
    }, extra)).getPlatformConfigSnapshot().snapshot;
    assert.equal(other({})['storages.engines.rqlite.auth.fingerprint'], rqliteFp);
    assert.equal(other({})['cluster.peerKey.fingerprint'], peerFp);
    assert.equal('cluster.peerAuth' in other({}), false, 'adminKey (the default) is not listed');
    assert.notEqual(other({ 'storages:engines:rqlite:auth:password': password + 'x' })['storages.engines.rqlite.auth.fingerprint'], rqliteFp);
    assert.notEqual(other({ 'storages:engines:rqlite:auth:username': 'other' })['storages.engines.rqlite.auth.fingerprint'], rqliteFp);
    assert.equal(other({ 'storages:engines:rqlite:auth:username': 'pryv' })['storages.engines.rqlite.auth.fingerprint'], rqliteFp, 'pryv is the default username');
    assert.notEqual(other({ 'cluster:peerKey': peerKey + 'x' })['cluster.peerKey.fingerprint'], peerFp);
    // Keyed by the second secret, like the admin key's.
    assert.notEqual(other({ 'auth:filesReadTokenSecret': 'another-files-read-secret-0123456789' })['cluster.peerKey.fingerprint'], peerFp);
  });
});
