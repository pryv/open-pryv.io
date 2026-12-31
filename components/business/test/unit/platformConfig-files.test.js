/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * [PLCF] what each line of a core's own configuration does now that the
 * platform store holds values (the files report), and the fingerprints of
 * the secrets of a core's files published for drift.
 */

const assert = require('node:assert/strict');
const { filesReport } = require('business/src/platformConfig/filesReport.ts');
const { secretFingerprints, secretFingerprint, SECRET_FINGERPRINT_KEYS } = require('business/src/platformConfig/secretFingerprints.ts');
const { createHmac } = require('node:crypto');

const BY = Object.freeze({ kind: 'cli', coreId: 'core-a' });
const row = (key, value) => [key, { key, value, updatedAt: 1, updatedBy: BY }];

/** The layers of a configuration, highest first, as boiler orders them. */
function scopesOf ({ override = {}, env = {}, base = {}, defaults = { portal: {}, oauth: {}, platform: {} } }) {
  return [
    { name: 'memory', tree: {} },
    { name: 'platform-store', tree: {} },
    { name: 'override-file', tree: override },
    { name: 'test', tree: {} },
    { name: 'env', tree: { PATH: '/usr/bin', ...env } },
    { name: 'base', tree: base },
    { name: 'default-file', tree: defaults }
  ];
}
function readerOf (local) {
  const at = (tree, p) => p.split(':').reduce((n, s) => (n == null ? undefined : n[s]), tree);
  return { get: (p) => at(local, p), getLocal: (p) => at(local, p) };
}
const byKey = (lines) => Object.fromEntries(lines.map((l) => [l.key, l]));

describe('[PLCF] files report and secret fingerprints', function () {
  it('[PLCF1] removable (the default, the store row applied here), movable (a schema key), floor (with the reason); no value reported', () => {
    const defaults = {
      service: { name: 'Default name' },
      portal: { spaces: ['admin', 'developer'] },
      http: { port: 3000 },
      auth: { adminAccessKey: 'REPLACE ME' }
    };
    const override = {
      service: { name: 'Default name', home: 'https://home.example', terms: 'https://terms.example', support: 'https://support.example' },
      portal: { spaces: ['admin'], modules: { order: ['users'] } },
      http: { port: 443 },
      auth: { adminAccessKey: 'a-secret-value-of-the-test' },
      unknownTop: { x: 1 }
    };
    const rows = new Map([row('service.terms', 'https://terms.example'), row('service.support', 'https://other.example'), row('portal.modules.order', ['users'])]);
    const lines = byKey(filesReport({ scopes: scopesOf({ override, env: { http: { port: 444 } }, defaults }), rows, config: readerOf(override) }));
    assert.deepEqual(Object.keys(lines).sort(), ['auth.adminAccessKey', 'http.port', 'portal.modules.order', 'portal.spaces', 'service.home', 'service.name', 'service.support', 'service.terms']);
    assert.deepEqual({ status: lines['service.name'].status, layers: lines['service.name'].layers }, { status: 'removable', layers: ['override-file'] });
    assert.match(lines['service.name'].reason, /default/);
    assert.equal(lines['portal.modules.order'].status, 'removable', 'equal to the store row this core applies');
    assert.match(lines['portal.modules.order'].reason, /store row/);
    // Required at boot: removable once equal to the row (the boot cache or the store gives it), with the caveat.
    assert.equal(lines['service.terms'].status, 'removable', 'equal to the row, required at boot: the boot cache gives it');
    assert.match(lines['service.terms'].reason, /boot cache.*downgraded/);
    assert.equal(lines['service.support'].status, 'movable');
    assert.match(lines['service.support'].reason, /another value/);
    assert.equal(lines['service.home'].status, 'movable');
    assert.match(lines['service.home'].reason, /boot checks/);
    assert.equal(lines['portal.spaces'].status, 'movable');
    assert.deepEqual({ status: lines['http.port'].status, layers: lines['http.port'].layers }, { status: 'floor', layers: ['override-file', 'env'] });
    assert.match(lines['http.port'].reason, /per core/);
    assert.equal(lines['auth.adminAccessKey'].status, 'floor');
    assert.match(lines['auth.adminAccessKey'].reason, /secret/);
    assert.ok(!JSON.stringify(lines).includes('a-secret-value-of-the-test'), 'no value');
  });

  it('[PLCF2] a core that pins a key or ignores the store keeps the line (floor); a row not applied here does not make it removable', () => {
    const override = { portal: { spaces: ['admin'] }, platform: { configStore: { localOnly: ['portal.spaces'] } } };
    const rows = new Map([row('portal.spaces', ['admin'])]);
    assert.match(byKey(filesReport({ scopes: scopesOf({ override }), rows, config: readerOf(override) }))['portal.spaces'].reason, /localOnly/);
    const ignoring = { portal: { spaces: ['admin'] }, platform: { configStore: { ignore: true } } };
    const line = byKey(filesReport({ scopes: scopesOf({ override: ignoring }), rows, config: readerOf(ignoring) }))['portal.spaces'];
    assert.deepEqual({ status: line.status }, { status: 'floor' });
    assert.match(line.reason, /ignore/);
    // `delegated` on a core without an OAuth extension: the row is not applied here.
    const mode = { oauth: { clientRegistration: { mode: 'delegated' } } };
    const notApplied = byKey(filesReport({ scopes: scopesOf({ override: mode }), rows: new Map([row('oauth.clientRegistration.mode', 'delegated')]), config: readerOf(mode) }));
    assert.equal(notApplied['oauth.clientRegistration.mode'].status, 'floor');
    assert.match(notApplied['oauth.clientRegistration.mode'].reason, /not applied/);
  });

  it('[PLCF4] a subtree the effective configuration reports as one redacted entry (secret, opaque) is one key: no inner name listed', () => {
    const override = {
      services: { mfa: { sms: { endpoints: { verify: { url: 'https://sms.example', headers: { 'x-vendor-key': 'k' } } } } } },
      oauth: { extensionOptions: { vendorSetting: { nested: 1 } } },
      storages: { engines: { postgresql: { password: 'pg-password-of-the-test' } } }
    };
    const lines = filesReport({ scopes: scopesOf({ override, defaults: { services: {}, oauth: {}, storages: {}, portal: {}, platform: {} } }), rows: new Map(), config: readerOf(override) });
    const keys = lines.map((l) => l.key).sort();
    assert.deepEqual(keys, ['oauth.extensionOptions', 'services.mfa.sms.endpoints', 'storages.engines.postgresql.password']);
    assert.ok(!JSON.stringify(lines).includes('x-vendor-key') && !JSON.stringify(lines).includes('vendorSetting'), 'no inner name');
  });

  it('[PLCF3] secret fingerprints: HMAC of a label keyed by the secret itself, 8 hex characters, only for the secrets set and strong enough', () => {
    const KEY_ONE = 'key-one-long-random-enough-0123456789';
    const config = readerOf({
      auth: { adminAccessKey: KEY_ONE, filesReadTokenSecret: '' },
      cluster: { peerKey: 'peer-key-long-random-enough-9876543210' },
      // Too short, a placeholder: a guess of it is tested offline in no time, nothing published.
      platform: { piiHmacKey: 'short-key' },
      letsEncrypt: { atRestKey: 'REPLACE ME' }
    });
    const fps = secretFingerprints(config);
    assert.deepEqual(Object.keys(fps).sort(), ['auth.adminAccessKey', 'cluster.peerKey']);
    assert.equal(fps['auth.adminAccessKey'], createHmac('sha256', KEY_ONE).update('pryv-secret-fingerprint:auth.adminAccessKey').digest('hex').slice(0, 8));
    assert.match(fps['cluster.peerKey'], /^[0-9a-f]{8}$/);
    assert.equal(secretFingerprint('same', 'auth.adminAccessKey'), secretFingerprint('same', 'auth.adminAccessKey'), 'equal secrets, equal fingerprints');
    assert.notEqual(secretFingerprint('same', 'auth.adminAccessKey'), secretFingerprint('same', 'cluster.peerKey'), 'one per key');
    assert.notEqual(secretFingerprint('same', 'auth.adminAccessKey'), secretFingerprint('other', 'auth.adminAccessKey'));
    for (const key of ['auth.adminAccessKey', 'auth.filesReadTokenSecret', 'platform.piiHmacKey', 'letsEncrypt.atRestKey', 'cluster.peerKey',
      'accountErasure.ledger.hmacKey', 'storages.engines.rqlite.auth.password']) assert.ok(SECRET_FINGERPRINT_KEYS.includes(key), key);
  });

  it('[PLCF5] an at-rest key is fingerprinted on its decoded bytes: base64 and base64url spellings of one key agree, another key differs', () => {
    const key = Buffer.from('fbfffe3ffbbf00ff10fffefd0001fbfffe3ffbbf00ff10fffefd0001aabbccdd', 'hex');
    const base64 = key.toString('base64');
    const base64url = key.toString('base64url');
    assert.notEqual(base64, base64url, 'two spellings');
    for (const setting of ['letsEncrypt.atRestKey', 'letsEncrypt.atRestKeyPrevious']) {
      assert.equal(secretFingerprint(base64, setting), secretFingerprint(base64url, setting), setting);
      assert.equal(secretFingerprint(base64, setting), createHmac('sha256', key).update('pryv-secret-fingerprint:' + setting).digest('hex').slice(0, 8));
      assert.notEqual(secretFingerprint(base64, setting), secretFingerprint(Buffer.alloc(32, 7).toString('base64'), setting));
    }
    assert.notEqual(secretFingerprint(base64, 'letsEncrypt.atRestKey'), secretFingerprint(base64, 'letsEncrypt.atRestKeyPrevious'), 'one per setting');
    // a setting used as written keeps its string as the key
    assert.equal(secretFingerprint(base64, 'auth.adminAccessKey'), createHmac('sha256', base64).update('pryv-secret-fingerprint:auth.adminAccessKey').digest('hex').slice(0, 8));
    const fps = secretFingerprints(readerOf({ letsEncrypt: { atRestKey: base64url } }));
    assert.equal(fps['letsEncrypt.atRestKey'], secretFingerprint(base64, 'letsEncrypt.atRestKey'));
  });

  it('[PLCF6] accountErasure.ledger.hmacKey is fingerprinted on the bytes the ledger decodes: with or without padding, with spaces around, one value; a value that does not decode, as written', () => {
    const setting = 'accountErasure.ledger.hmacKey';
    const key = Buffer.from('00ff10fffefd0001fbfffe3ffbbf00ff10fffefd0001aabbccddfbfffe3ffbbf', 'hex');
    const padded = key.toString('base64');
    assert.ok(padded.endsWith('='), 'a padded spelling');
    const expected = createHmac('sha256', key).update('pryv-secret-fingerprint:' + setting).digest('hex').slice(0, 8);
    for (const spelling of [padded, padded.replace(/=+$/, ''), '  ' + padded + '\n']) assert.equal(secretFingerprint(spelling, setting), expected, JSON.stringify(spelling));
    const notDecoding = 'a-ledger-key-that-is-not-base64-of-32-bytes';
    assert.equal(secretFingerprint(notDecoding, setting), createHmac('sha256', notDecoding).update('pryv-secret-fingerprint:' + setting).digest('hex').slice(0, 8));
    const fps = secretFingerprints(readerOf({ accountErasure: { ledger: { hmacKey: padded.replace(/=+$/, '') } } }));
    assert.equal(fps[setting], expected);
  });
});
