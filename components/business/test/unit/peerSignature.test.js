/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const assert = require('node:assert/strict');
const {
  signPeerCall, verifyPeerCall, peerCallAuthorization, readPeerAuth, peerAuthConfigProblems,
  registrationForwardSigningKey, registrationForwardVerifyKeys, isPeerAuthorization
} = require('../../src/auth/peerSignature.ts');

/**
 * [PRSG] signed core-to-core calls: the header a core sends to another core
 * instead of the admin key, and how the receiver checks it.
 */

const KEY = 'peer-key-0123456789-abcdefghijklmnop';
const ADMIN = 'admin-key-0123456789-abcdefghijklmn';
const T0 = 1_800_000_000_000;
const BODY = JSON.stringify({ username: 'alice', namespace: 'ehr', blindedValue: 'x' });
const CALL = { method: 'POST', path: '/system/ext-id/holds' };
const HOSTS = ['core-b.example.org'];

function signed (over = {}) {
  return signPeerCall(Object.assign({ key: KEY, from: 'core-a', to: 'core-b.example.org', body: BODY, ts: T0 }, CALL, over));
}
function verify (header, over = {}) {
  return verifyPeerCall(header, 'key' in over ? over.key : KEY, Object.assign({ ownHosts: HOSTS, body: BODY, now: T0 + 1000 }, CALL, over));
}
function configOf (values) {
  return { get: (k) => values[k] };
}

describe('[PRSG] signed core-to-core calls', function () {
  it('[PRSG1] a signed call verifies, and names the calling core', () => {
    const header = signed();
    assert.ok(header.startsWith('CorePeer v1;from=core-a;to=core-b.example.org;ts='), header);
    assert.ok(isPeerAuthorization(header));
    assert.deepEqual(verify(header), { from: 'core-a' });
    // The destination compares case-insensitively, the host carries its port.
    assert.deepEqual(verify(signed({ to: 'Core-B.example.org:8443' }), { ownHosts: ['core-b.example.org:8443'] }), { from: 'core-a' });
    assert.ok(!header.includes(KEY), 'the key never travels');
  });

  it('[PRSG2] another key is refused', () => {
    assert.deepEqual(verify(signed(), { key: 'another-key-0123456789-abcdefghijk' }), { refused: 'bad signature' });
    assert.deepEqual(verify(signed(), { key: '' }), { refused: 'no key configured' });
    assert.deepEqual(verify(signed(), { key: null }), { refused: 'no key configured' });
  });

  it('[PRSG3] a time outside 60 s is refused, on both sides', () => {
    assert.deepEqual(verify(signed(), { now: T0 + 60_000 }), { from: 'core-a' });
    assert.deepEqual(verify(signed(), { now: T0 + 60_001 }), { refused: 'expired' });
    assert.deepEqual(verify(signed(), { now: T0 - 60_001 }), { refused: 'expired' });
  });

  it('[PRSG4] another destination host is refused; only the configured hosts count', () => {
    assert.deepEqual(verify(signed({ to: 'evil.example.net' })), { refused: 'other destination' });
    assert.deepEqual(verify(signed(), { ownHosts: ['core-c.example.org'] }), { refused: 'other destination' });
    assert.deepEqual(verify(signed(), { ownHosts: [] }), { refused: 'other destination' });
    // A forged `to` (to pass the host check) breaks the signature.
    const forged = signed({ to: 'evil.example.net' }).replace('to=evil.example.net', 'to=core-b.example.org');
    assert.deepEqual(verify(forged), { refused: 'bad signature' });
  });

  it('[PRSG5] another method or path is refused', () => {
    assert.deepEqual(verify(signed(), { method: 'PUT' }), { refused: 'bad signature' });
    assert.deepEqual(verify(signed(), { path: '/system/delegation/invite' }), { refused: 'bad signature' });
    assert.deepEqual(verify(signed(), { method: 'post' }), { from: 'core-a' }, 'the method compares upper-cased');
  });

  it('[PRSG6] a changed body is refused', () => {
    assert.deepEqual(verify(signed(), { body: BODY.replace('alice', 'mallory') }), { refused: 'body mismatch' });
    assert.deepEqual(verify(signed(), { body: '{}' }), { refused: 'body mismatch' });
    // The body hash of the header itself is signed.
    const header = signed();
    const otherHash = require('node:crypto').createHash('sha256').update('{}').digest('hex');
    assert.deepEqual(verify(header.replace(/bh=[0-9a-f]+/, 'bh=' + otherHash), { body: '{}' }), { refused: 'bad signature' });
  });

  it('[PRSG7] malformed headers are refused without throwing', () => {
    const good = signed();
    const cases = [
      undefined, null, 42, '', 'CorePeer', 'CorePeer ', 'Bearer ' + good.slice(9), ADMIN,
      good.replace('CorePeer v1', 'CorePeer v2'),
      good.replace(/;sig=[0-9a-f]+/, ''),
      good.replace(/;bh=[0-9a-f]+/, ''),
      good.replace(/;ts=[0-9]+/, ''),
      good.replace(/;ts=[0-9]+/, ';ts=soon'),
      good.replace(/;ts=[0-9]+/, ';ts=-5'),
      good.replace('from=core-a', 'from=Core_A'),
      good.replace('from=core-a', 'from=%E0%A4%A'),
      good.replace(/;sig=[0-9a-f]+/, ';sig=zz'),
      good + ';from=core-c',
      good + ';novalue',
      good + ' extra'
    ];
    for (const header of cases) {
      const verdict = verify(header);
      assert.deepEqual(verdict, { refused: 'malformed' }, String(header).slice(0, 60));
    }
    assert.equal(isPeerAuthorization(ADMIN), false);
    assert.equal(isPeerAuthorization('corepeer v1;x=y'), true, 'the scheme compares case-insensitively');
  });

  it('[PRSG8] what a core sends: the admin key by default, a signed call with signing on, never both', () => {
    const call = { url: 'https://core-b.example.org/', method: 'POST', path: '/system/ext-id/holds', body: BODY, from: 'core-a' };
    assert.deepEqual(peerCallAuthorization(configOf({ 'auth:adminAccessKey': ADMIN, 'cluster:peerKey': KEY }), call), { authorization: ADMIN });
    for (const mode of ['signed', 'signed-only']) {
      const out = peerCallAuthorization(configOf({ 'auth:adminAccessKey': ADMIN, 'cluster:peerKey': KEY, 'cluster:peerAuth': mode }), call);
      assert.ok(out.authorization.startsWith('CorePeer v1;from=core-a;to=core-b.example.org;'), mode);
      assert.ok(!out.authorization.includes(ADMIN), mode);
      assert.deepEqual(verifyPeerCall(out.authorization, KEY, { ...CALL, ownHosts: HOSTS, body: BODY }), { from: 'core-a' });
    }
    assert.match(peerCallAuthorization(configOf({ 'auth:adminAccessKey': ADMIN, 'cluster:peerAuth': 'signed' }), call).failure, /cluster.peerKey is not set/);
    assert.match(peerCallAuthorization(configOf({}), call).failure, /no core-to-core credential/);
    const fromConfig = peerCallAuthorization(configOf({ 'cluster:peerKey': KEY, 'cluster:peerAuth': 'signed', 'core:id': 'core-z' }), { ...call, from: undefined });
    assert.ok(fromConfig.authorization.includes('from=core-z'));
    assert.match(peerCallAuthorization(configOf({ 'cluster:peerKey': KEY, 'cluster:peerAuth': 'signed' }), { ...call, from: undefined }).failure, /core.id/);
  });

  it('[PRSG9] the registration forward key follows the mode; config problems', () => {
    const base = { 'auth:adminAccessKey': ADMIN, 'cluster:peerKey': KEY };
    assert.equal(registrationForwardSigningKey(configOf(base)), ADMIN);
    assert.equal(registrationForwardSigningKey(configOf({ ...base, 'cluster:peerAuth': 'signed' })), KEY);
    assert.deepEqual(registrationForwardVerifyKeys(configOf(base)), [KEY, ADMIN]);
    assert.deepEqual(registrationForwardVerifyKeys(configOf({ ...base, 'cluster:peerAuth': 'signed' })), [KEY, ADMIN]);
    assert.deepEqual(registrationForwardVerifyKeys(configOf({ ...base, 'cluster:peerAuth': 'signed-only' })), [KEY]);
    assert.deepEqual(registrationForwardVerifyKeys(configOf({ 'auth:adminAccessKey': ADMIN })), [ADMIN]);
    assert.deepEqual(readPeerAuth(configOf({ 'cluster:peerAuth': 'bogus', 'cluster:peerKey': '' })), { mode: 'adminKey', key: null });

    const problems = (values) => peerAuthConfigProblems((k) => values[k]).map((p) => p.message);
    assert.deepEqual(problems({}), []);
    assert.deepEqual(problems({ 'cluster:peerAuth': 'adminKey', 'cluster:peerKey': '' }), []);
    assert.deepEqual(problems({ 'cluster:peerAuth': 'signed-only', 'cluster:peerKey': KEY, 'auth:adminAccessKey': ADMIN }), []);
    assert.match(problems({ 'cluster:peerAuth': 'signed' })[0], /cluster.peerKey is not set/);
    assert.match(problems({ 'cluster:peerAuth': 'sign' })[0], /must be one of adminKey, signed, signed-only/);
    assert.match(problems({ 'cluster:peerKey': ADMIN, 'auth:adminAccessKey': ADMIN })[0], /must differ from auth.adminAccessKey/);
  });

  it('[PRSGA] a field outside the five signed ones, or a time not written as the signer writes it, is refused', () => {
    const good = signed();
    const ts = /;ts=([0-9]+)/.exec(good)[1];
    for (const header of [
      good + ';nonce=abc',
      good.replace(';sig=', ';x-extra=1;sig='),
      good.replace(';ts=' + ts, ';ts=0' + ts),
      good.replace(';ts=' + ts, ';ts=00' + ts),
      good.replace(';ts=' + ts, ';ts=%2B' + ts)
    ]) {
      assert.deepEqual(verify(header), { refused: 'malformed' }, header.slice(0, 120));
    }
    assert.deepEqual(verify(good), { from: 'core-a' });
  });

  it('[PRSGB] cluster.peerKey must also differ from auth.filesReadTokenSecret and the rqlite password', () => {
    const problems = (values) => peerAuthConfigProblems((k) => values[k]).map((p) => p.message);
    assert.match(problems({ 'cluster:peerKey': KEY, 'auth:filesReadTokenSecret': KEY }).join(), /cluster\.peerKey must differ from auth\.filesReadTokenSecret/);
    assert.match(problems({ 'cluster:peerKey': KEY, 'storages:engines:rqlite:auth:password': KEY }).join(), /cluster\.peerKey must differ from storages\.engines\.rqlite\.auth\.password/);
    assert.deepEqual(problems({ 'cluster:peerKey': KEY, 'auth:filesReadTokenSecret': 'other', 'storages:engines:rqlite:auth:password': 'other2' }), []);
  });

  it('[PRSGC] an unknown cluster.peerAuth is reported by its kind, never its value (a key written in its place)', () => {
    const problems = (values) => peerAuthConfigProblems((k) => values[k]).map((p) => p.message);
    for (const [value, kind] of [[KEY, 'a string'], [12345, 'a number'], [[KEY], 'an array'], [{ k: KEY }, 'an object']]) {
      const [message] = problems({ 'cluster:peerAuth': value });
      assert.match(message, new RegExp('must be one of adminKey, signed, signed-only \\(got ' + kind + '\\)'));
      assert.ok(!message.includes(KEY) && !message.includes('12345'), message);
    }
  });
});
