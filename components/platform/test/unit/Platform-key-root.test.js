/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

const assert = require('node:assert/strict');

const { Platform } = require('../../src/Platform.ts');

const ROOT = 'the-former-admin-key-0123456789abcdef';
const NEW_ADMIN = 'a-rotated-admin-key-0123456789abcdef';
const FILES_SECRET = 'a-files-read-token-secret-0123456789';

/** A platform on an in-memory store holding the observability rows only. */
function platformWith (values, rows = new Map()) {
  const all = { 'core:id': 'core-a', 'auth:filesReadTokenSecret': FILES_SECRET, 'integrity:algorithm': 'sha256', ...values };
  const db = {
    async setObservabilityValue (key, value) { rows.set(key, value); },
    async getAllObservabilityValues () { return [...rows].map(([key, value]) => ({ key, value })); }
  };
  const platform = new Platform();
  platform._setDependenciesForTests(db, null, { get: (key) => all[key] });
  return { platform, rows };
}

/**
 * [PLKR] the key root in the platform layer: the snapshot line, and the
 * observability credentials derived from it.
 */
describe('[PLKR] Platform and the key root', () => {
  it('[PLKR1] the snapshot carries auth.keyRoot.fingerprint only when the key is set: a platform without it keeps its hash', () => {
    const without = platformWith({ 'auth:adminAccessKey': ROOT }).platform.getPlatformConfigSnapshot();
    assert.equal('auth.keyRoot.fingerprint' in without.snapshot, false);
    const withRoot = platformWith({ 'auth:adminAccessKey': ROOT, 'auth:keyRoot': ROOT }).platform.getPlatformConfigSnapshot();
    const fp = withRoot.snapshot['auth.keyRoot.fingerprint'];
    assert.match(fp, /^[0-9a-f]{16}$/);
    assert.notEqual(fp, withRoot.snapshot['auth.adminAccessKey.fingerprint'], 'its own label: equal to the admin key, another fingerprint');
    assert.ok(!JSON.stringify(withRoot.snapshot).includes(ROOT));
    // a core with the root and one without (rolling upgrade): the snapshots differ by that line only
    const rest = { ...withRoot.snapshot };
    delete rest['auth.keyRoot.fingerprint'];
    assert.deepEqual(rest, without.snapshot);
    assert.notEqual(withRoot.hash, without.hash);
    // two cores with different roots tell it in their logs
    const other = platformWith({ 'auth:adminAccessKey': ROOT, 'auth:keyRoot': 'another-root-0123456789abcdef0123' }).platform.getPlatformConfigSnapshot();
    assert.notEqual(other.snapshot['auth.keyRoot.fingerprint'], fp);
  });

  it('[PLKR2] OTLP headers stored under the admin key alone read under auth.keyRoot = that key with a rotated admin key, and back', async () => {
    const headers = { 'api-key': 'a-backend-credential' };
    const { platform: legacy, rows } = platformWith({ 'auth:adminAccessKey': ROOT });
    await legacy.setObservabilityValue('otlp-headers', JSON.stringify(headers));
    assert.ok(!rows.get('otlp-headers').includes('a-backend-credential'), 'encrypted at rest');
    const upgraded = platformWith({ 'auth:keyRoot': ROOT, 'auth:adminAccessKey': NEW_ADMIN }, rows).platform;
    assert.deepEqual(await upgraded.getStoredObservabilityHeaders(), headers);
    // rotated without the root: the credential no longer opens (the start refuses that root first)
    assert.deepEqual(await platformWith({ 'auth:adminAccessKey': NEW_ADMIN }, rows).platform.getStoredObservabilityHeaders(), {});
    // written by this release, read as an earlier release sees it
    const rows2 = new Map();
    await platformWith({ 'auth:keyRoot': ROOT, 'auth:adminAccessKey': NEW_ADMIN }, rows2).platform.setObservabilityValue('otlp-headers', JSON.stringify(headers));
    assert.deepEqual(await platformWith({ 'auth:adminAccessKey': ROOT }, rows2).platform.getStoredObservabilityHeaders(), headers);
  });
});
