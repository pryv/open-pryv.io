/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * [RJWS] A key set off `private_key_jwt` is refused when a write sets or
 * changes it; a row stored with one before that rule can still be reviewed,
 * suspended, resumed and have its testers renamed, its key set unchanged.
 * Run against an in-memory platform store.
 */

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const review = require('../src/clientReview.ts');
const cv = require('../src/clientValidation.ts');
const { checkedClientRow, getClient } = require('../src/clientRegistry.ts');
const { setClient } = require('../src/storage.ts');
const { renameTesterEverywhere } = require('../src/developer/lifecycle.ts');

function publicJwks (kid = 'k1') {
  const { publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const pub = publicKey.export({ format: 'jwk' });
  return { keys: [{ kty: 'EC', crv: pub.crv, x: pub.x, y: pub.y, kid }] };
}

function fakePlatform () {
  const kv = new Map();
  return {
    async setPlatformKv (k, v) { kv.set(k, v); },
    async getPlatformKv (k) { return kv.has(k) ? kv.get(k) : null; },
    async deletePlatformKv (k) { kv.delete(k); },
    async listPlatformKvKeys (p) { return [...kv.keys()].filter((k) => k.startsWith(p)); },
    async listPlatformKvEntries (p) { return [...kv.entries()].filter(([k]) => k.startsWith(p)).map(([key, value]) => ({ key, value })); },
    async setPlatformKvIfAbsent (k, v) { if (kv.has(k)) return false; kv.set(k, v); return true; },
    async replacePlatformKvIfValue (k, expected, next) {
      if (kv.get(k) !== expected) return false;
      if (next == null) kv.delete(k); else kv.set(k, next);
      return true;
    },
  };
}

const base = {
  kind: 'registry',
  redirectUris: ['https://app.example.com/cb'],
  grantTypes: ['authorization_code', 'refresh_token'],
  scope: ['read/a'],
  allowedAudiences: ['https://resource.example.com/base'],
  subjectType: 'public',
  clientName: 'Stray keys app',
};

describe('[RJWS] a stored key set off private_key_jwt', function () {
  it('[RJWS1] refused when the write sets it or changes it; kept when the write leaves it as stored', () => {
    const jwks = publicJwks();
    const row = { ...base, clientId: 'rjws-app', tokenEndpointAuthMethod: 'none', jwks };
    assert.throws(() => checkedClientRow(row, 1), /go with private_key_jwt only/, 'no stored row');
    const { jwks: _j, ...withoutKeys } = row;
    assert.throws(() => checkedClientRow(row, 1, withoutKeys), /go with private_key_jwt only/, 'introduced');
    assert.throws(() => checkedClientRow(row, 1, { ...row, jwks: publicJwks('k2') }), /go with private_key_jwt only/, 'changed');
    assert.throws(() => checkedClientRow({ ...row, jwksUri: 'https://keys.example.com/jwks.json' }, 1, row), /go with private_key_jwt only/, 'a jwksUri added');
    assert.throws(() => checkedClientRow({ ...row, tokenEndpointAuthMethod: 'client_secret_basic', clientSecretHash: 'h' }, 1, row),
      /go with private_key_jwt only/, 'another method');
    const kept = checkedClientRow({ ...row, clientName: 'Renamed' }, 2, row);
    assert.equal(kept.jwks.keys.length, 1);
    assert.equal(kept.clientName, 'Renamed');
  });

  it('[RJWS2] such a stored row is approved, withdrawn, suspended, resumed and keeps its testers renamed', async () => {
    const platform = fakePlatform();
    const jwks = publicJwks();
    // Written raw: the shape a row registered before the rule has.
    await setClient(platform, {
      ...base,
      clientId: 'rjws-dev',
      origin: 'developer',
      owner: { userId: 'u-owner' },
      tokenEndpointAuthMethod: 'none',
      jwks,
      testers: ['tess-one'],
      updatedAt: 1,
    });
    let row = await getClient(platform, 'rjws-dev');
    const approved = await review.approveClient(platform, 'rjws-dev', { digest: cv.validationDigest(row), by: 'u1' });
    assert.equal(approved.changed, true);
    assert.deepEqual(approved.client.jwks, jwks);
    assert.equal((await review.withdrawReview(platform, 'rjws-dev', { by: 'u1' })).changed, true);
    assert.equal((await review.setClientStatus(platform, 'rjws-dev', { status: 'suspended', by: 'u1' })).client.status, 'suspended');
    assert.equal((await review.setClientStatus(platform, 'rjws-dev', { status: 'active', by: 'u1' })).client.status, 'active');
    assert.equal(await renameTesterEverywhere(platform, 'tess-one', 'tess-new'), 1);
    row = await getClient(platform, 'rjws-dev');
    assert.deepEqual(row.testers, ['tess-new']);
    assert.deepEqual(row.jwks, jwks);
  });
});
