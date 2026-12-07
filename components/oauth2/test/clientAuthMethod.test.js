/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * [OCAM] Client authentication follows the registered method: a secret client
 * never authenticates by an assertion, a private_key_jwt client never by a
 * secret, and a confidential client whose credential is missing is refused,
 * not taken for a public one. Rows without a method keep the rule on the
 * credentials on file.
 */

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { authenticateClient, mintSecret } = require('../src/clientSecret.ts');
const { CLIENT_ASSERTION_TYPE } = require('../src/clientAssertion.ts');

const ISSUER = 'https://reg.pryv.me';
const TOKEN_ENDPOINT = ISSUER + '/oauth2/token';
const AUDS = [ISSUER, TOKEN_ENDPOINT];
const CLIENT_ID = 'ocam-app';
const FAILED = { ok: false, status: 401, error: 'invalid_client', description: 'client authentication failed' };
const REQUIRED = { ok: false, status: 401, error: 'invalid_client', description: 'client authentication required' };

function fakePlatform () {
  const state = new Map();
  return {
    async setAccessStateIfAbsent (k, v, exp) {
      if (state.has(k)) return false;
      state.set(k, { value: v, expiresAt: exp });
      return true;
    },
  };
}

function makeKey () {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const pub = publicKey.export({ format: 'jwk' });
  return { privateKey, publicJwk: { kty: 'EC', crv: pub.crv, x: pub.x, y: pub.y } };
}

function assertion (key) {
  const now = Math.floor(Date.now() / 1000);
  const h = Buffer.from(JSON.stringify({ alg: 'ES256', typ: 'JWT' })).toString('base64url');
  const p = Buffer.from(JSON.stringify({
    iss: CLIENT_ID, sub: CLIENT_ID, aud: TOKEN_ENDPOINT, jti: 'jti-' + crypto.randomUUID(), exp: now + 120, iat: now,
  })).toString('base64url');
  const sig = crypto.sign('sha256', Buffer.from(`${h}.${p}`), { key: key.privateKey, dsaEncoding: 'ieee-p1363' });
  return `${h}.${p}.${sig.toString('base64url')}`;
}

/** Silence (and collect) the server-log warnings written while `body` runs. */
async function quiet (body) {
  const warned = [];
  const orig = console.warn;
  console.warn = (...a) => warned.push(a.join(' '));
  try { await body(); } finally { console.warn = orig; }
  return warned;
}

describe('[OCAM] client authentication follows the registered method', function () {
  this.timeout(20000);
  let key, secret;
  before(async () => {
    key = makeKey();
    secret = await mintSecret();
  });
  const withAssertion = (client) => authenticateClient({
    client, clientId: CLIENT_ID, assertion: assertion(key), assertionType: CLIENT_ASSERTION_TYPE, platform: fakePlatform(), expectedAudiences: AUDS,
  });
  const withSecret = (client, s = secret.plaintext) => authenticateClient({ client, clientId: CLIENT_ID, presentedSecret: s });
  const withNothing = (client) => authenticateClient({ client, clientId: CLIENT_ID });

  it('[OCAM1] a client_secret_basic client with a key set on file: its secret authenticates, an assertion by that key is refused', async () => {
    const client = { tokenEndpointAuthMethod: 'client_secret_basic', clientSecretHash: secret.hash, jwks: { keys: [key.publicJwk] } };
    assert.deepEqual(await withSecret(client), { ok: true });
    const warned = await quiet(async () => { assert.deepEqual(await withAssertion(client), FAILED); });
    assert.match(warned.join('\n'), /client assertion refused: the client is registered for client_secret_basic/);
    // client_secret_post is a secret method too
    await quiet(async () => {
      assert.deepEqual(await withAssertion({ ...client, tokenEndpointAuthMethod: 'client_secret_post' }), FAILED);
    });
  });

  it('[OCAM2] a private_key_jwt client with a secret left on file: an assertion authenticates, the secret does not', async () => {
    const client = { tokenEndpointAuthMethod: 'private_key_jwt', clientSecretHash: secret.hash, jwks: { keys: [key.publicJwk] } };
    assert.deepEqual(await withAssertion(client), { ok: true });
    assert.deepEqual(await withSecret(client), REQUIRED);
    assert.deepEqual(await withNothing(client), REQUIRED);
  });

  it('[OCAM3] a confidential client whose method has no credential on file is refused, never public', async () => {
    const secretless = { tokenEndpointAuthMethod: 'client_secret_basic' };
    const keyless = { tokenEndpointAuthMethod: 'private_key_jwt', clientSecretHash: secret.hash };
    const warned = await quiet(async () => {
      assert.deepEqual(await withNothing(secretless), FAILED);
      assert.deepEqual(await withSecret(secretless), FAILED);
      assert.deepEqual(await withNothing(keyless), FAILED);
      assert.deepEqual(await withSecret(keyless), FAILED);
      assert.deepEqual(await withAssertion(keyless), FAILED);
    });
    assert.match(warned.join('\n'), /registered for client_secret_basic with no client secret on file/);
    assert.match(warned.join('\n'), /registered for private_key_jwt with no key set on file/);
  });

  it('[OCAM4] rows without a method and none clients are unchanged: the credentials on file decide', async () => {
    const appAccount = { clientSecretHash: secret.hash, jwks: { keys: [key.publicJwk] } };
    assert.deepEqual(await withSecret(appAccount), { ok: true });
    assert.deepEqual(await withAssertion(appAccount), { ok: true });
    assert.deepEqual(await withNothing(appAccount), REQUIRED);
    assert.deepEqual(await withNothing({ tokenEndpointAuthMethod: 'none' }), { ok: true });
    assert.deepEqual(await withNothing(null), { ok: true });
    assert.deepEqual(await withSecret({ tokenEndpointAuthMethod: 'none' }, 'anything'), { ok: true });
  });
});
