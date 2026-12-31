/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
/**
 * [JOINGR] the cryptography of a join by certificate request (JoinGrant.ts):
 * the token and its derived keys, the request MAC, the sealed grant. Pure:
 * no file, no network (the request is a fixed PEM, never signed here).
 */

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const JoinGrant = require('../../src/bootstrap/JoinGrant.ts');

// Any one PEM block of a certificate request (its content is not checked here).
const CSR_PEM = '-----BEGIN CERTIFICATE REQUEST-----\n' +
  Buffer.from('a certificate request, as far as the MAC is concerned').toString('base64') +
  '\n-----END CERTIFICATE REQUEST-----\n';
const OTHER_CSR_PEM = CSR_PEM.replace('-----\n', '-----\n' + Buffer.from('xyz').toString('base64'));
const NOW = 1_800_000_000_000;
const GRANT = { certPem: 'cert', platformSecrets: { auth: { adminAccessKey: 'jg-admin-key', filesReadTokenSecret: 'jg-files' } } };

/** What the CA holder recomputes from a received request and its stored MAC key. */
function holderView (request) {
  const input = JoinGrant.macInput({ ...request, csrDer: JoinGrant.requestDer(request.csrPem) });
  return { input, hash: JoinGrant.requestHash(input) };
}

describe('[JOINGR] join request MAC and sealed grant', () => {
  it('[JGTK1] a token is <id>.<secret>; both sides derive the same two distinct keys; another token, other keys', () => {
    const { tokenId, secret, token } = JoinGrant.newJoinToken();
    assert.deepEqual(JoinGrant.parseJoinToken(token), { tokenId, secret });
    assert.equal(tokenId.length, 22);
    assert.equal(secret.length, 43);
    const a = JoinGrant.deriveTokenKeys(tokenId, secret);
    const b = JoinGrant.deriveTokenKeys(tokenId, secret);
    assert.ok(a.macKey.equals(b.macKey) && a.sealKey.equals(b.sealKey));
    assert.equal(a.macKey.length, 32);
    assert.ok(!a.macKey.equals(a.sealKey), 'two keys');
    const other = JoinGrant.newJoinToken();
    assert.ok(!JoinGrant.deriveTokenKeys(other.tokenId, other.secret).macKey.equals(a.macKey));
    for (const bad of [null, '', tokenId, token + '.x', 'a.b', tokenId + '.' + secret.slice(1), secret + '.' + tokenId]) {
      assert.equal(JoinGrant.parseJoinToken(bad), null, String(bad));
    }
    assert.throws(() => JoinGrant.deriveTokenKeys(tokenId, 'short'), /not a join token/);
  });

  it('[JGRQ1] a request built by the joining core verifies with the token\'s MAC key, is fresh, and has the expected shape', () => {
    const { token, tokenId, secret } = JoinGrant.newJoinToken();
    const { request, requestHash } = JoinGrant.createJoinRequest({ token, coreId: 'core-b', csrPem: CSR_PEM, now: NOW });
    assert.equal(JoinGrant.requestShapeProblem(request), null);
    assert.equal(request.tokenId, tokenId);
    assert.ok(!JSON.stringify(request).includes(secret), 'the secret never travels');
    const { macKey } = JoinGrant.deriveTokenKeys(tokenId, secret);
    const { input, hash } = holderView(request);
    assert.equal(JoinGrant.macMatches(macKey, input, request.mac), true);
    assert.equal(hash, requestHash, 'both sides name the request the same');
    assert.equal(JoinGrant.isFresh(request.ts, NOW + 4 * 60 * 1000), true);
  });

  it('[JGRQ2] tampered: any field changed (core id, request, ephemeral key, time, nonce, token id) fails the MAC', () => {
    const { token, tokenId, secret } = JoinGrant.newJoinToken();
    const { request } = JoinGrant.createJoinRequest({ token, coreId: 'core-b', csrPem: CSR_PEM, now: NOW });
    const { macKey } = JoinGrant.deriveTokenKeys(tokenId, secret);
    const changes = {
      coreId: 'core-c',
      csrPem: OTHER_CSR_PEM,
      ephPub: crypto.generateKeyPairSync('x25519').publicKey.export({ format: 'jwk' }).x,
      ts: NOW + 1,
      nonce: request.nonce.slice(0, -2) + (request.nonce.endsWith('AA') ? 'BB' : 'AA'),
      tokenId: JoinGrant.newJoinToken().tokenId
    };
    for (const [field, value] of Object.entries(changes)) {
      const tampered = { ...request, [field]: value };
      assert.equal(JoinGrant.requestShapeProblem(tampered), null, field + ' keeps the shape');
      assert.equal(JoinGrant.macMatches(macKey, holderView(tampered).input, tampered.mac), false, field);
    }
    const flipped = Buffer.from(request.mac, 'base64url');
    flipped[0] ^= 1;
    assert.equal(JoinGrant.macMatches(macKey, holderView(request).input, flipped.toString('base64url')), false, 'the MAC itself');
    for (const mac of [undefined, '', request.mac.slice(1), request.mac + 'A']) {
      assert.equal(JoinGrant.macMatches(macKey, holderView(request).input, mac), false, String(mac));
    }
  });

  it('[JGRQ3] wrong token: a request MACed with another token\'s key does not verify', () => {
    const real = JoinGrant.newJoinToken();
    const other = JoinGrant.newJoinToken();
    // Another token's secret under the real token's id.
    const forged = JoinGrant.createJoinRequest({ token: real.tokenId + '.' + other.secret, coreId: 'core-b', csrPem: CSR_PEM, now: NOW });
    const { macKey } = JoinGrant.deriveTokenKeys(real.tokenId, real.secret);
    assert.equal(JoinGrant.macMatches(macKey, holderView(forged.request).input, forged.request.mac), false);
  });

  it('[JGRQ4] expired: a request time more than 5 minutes from the clock, either way, is not fresh', () => {
    const { token } = JoinGrant.newJoinToken();
    const { request } = JoinGrant.createJoinRequest({ token, coreId: 'core-b', csrPem: CSR_PEM, now: NOW });
    assert.equal(JoinGrant.isFresh(request.ts, NOW + 5 * 60 * 1000), true);
    assert.equal(JoinGrant.isFresh(request.ts, NOW + 5 * 60 * 1000 + 1), false);
    assert.equal(JoinGrant.isFresh(request.ts, NOW - 5 * 60 * 1000 - 1), false);
    assert.equal(JoinGrant.isFresh(1.5, NOW), false);
  });

  it('[JGRQ5] shape: each field of another shape is named; nothing else is checked', () => {
    const { token } = JoinGrant.newJoinToken();
    const { request } = JoinGrant.createJoinRequest({ token, coreId: 'core-b', csrPem: CSR_PEM, now: NOW });
    const bad = {
      v: [2, '1', undefined],
      tokenId: ['x', 1, undefined],
      coreId: ['core b', '', 'a.' + 'b'.repeat(64), undefined],
      csrPem: ['not a pem', CSR_PEM + CSR_PEM, 'x'.repeat(9000), undefined],
      ephPub: ['short', 1, undefined],
      ts: ['1', 1.5, undefined],
      nonce: ['short', 'a b c d e f g h i j k l', undefined],
      mac: ['short', undefined]
    };
    for (const [field, values] of Object.entries(bad)) {
      for (const value of values) {
        const problem = JoinGrant.requestShapeProblem({ ...request, [field]: value });
        assert.ok(problem != null && problem.startsWith(field), field + '=' + String(value).slice(0, 20) + ': ' + problem);
      }
    }
    for (const body of [null, [], 'x']) assert.ok(JoinGrant.requestShapeProblem(body) != null);
  });

  it('[JGSL1] a grant sealed by the CA holder opens with the joining core\'s ephemeral key, the token and the request hash', () => {
    const { token, tokenId, secret } = JoinGrant.newJoinToken();
    const joiner = JoinGrant.createJoinRequest({ token, coreId: 'core-b', csrPem: CSR_PEM, now: NOW });
    const { sealKey } = JoinGrant.deriveTokenKeys(tokenId, secret);
    const sealed = JoinGrant.sealGrant(GRANT, { joinerEphPub: joiner.request.ephPub, sealKey, requestHash: holderView(joiner.request).hash });
    assert.ok(!JSON.stringify(sealed).includes('jg-admin-key'), 'nothing in clear');
    assert.deepEqual(JoinGrant.openGrant(sealed, joiner), GRANT);
    // Two seals of one grant differ (fresh issuer key and IV).
    const again = JoinGrant.sealGrant(GRANT, { joinerEphPub: joiner.request.ephPub, sealKey, requestHash: joiner.requestHash });
    assert.notEqual(again.ciphertext, sealed.ciphertext);
    assert.notEqual(again.issEphPub, sealed.issEphPub);
  });

  it('[JGSL2] wrong key: another ephemeral key, or another token\'s seal key, does not open the grant', () => {
    const { token, tokenId, secret } = JoinGrant.newJoinToken();
    const joiner = JoinGrant.createJoinRequest({ token, coreId: 'core-b', csrPem: CSR_PEM, now: NOW });
    const { sealKey } = JoinGrant.deriveTokenKeys(tokenId, secret);
    const sealed = JoinGrant.sealGrant(GRANT, { joinerEphPub: joiner.request.ephPub, sealKey, requestHash: joiner.requestHash });
    const otherEph = crypto.generateKeyPairSync('x25519').privateKey;
    assert.throws(() => JoinGrant.openGrant(sealed, { ...joiner, ephPrivateKey: otherEph }), /does not open/);
    const other = JoinGrant.newJoinToken();
    assert.throws(() => JoinGrant.openGrant(sealed, { ...joiner, sealKey: JoinGrant.deriveTokenKeys(other.tokenId, other.secret).sealKey }), /does not open/);
    // Sealed with the ECDH alone (no token key): the joining core refuses it.
    const ecdhOnly = JoinGrant.sealGrant(GRANT, { joinerEphPub: joiner.request.ephPub, sealKey: Buffer.alloc(32), requestHash: joiner.requestHash });
    assert.throws(() => JoinGrant.openGrant(ecdhOnly, joiner), /does not open/);
  });

  it('[JGSL3] replay: an answer bound to one request does not open for another request of the same core and token', () => {
    const { token, tokenId, secret } = JoinGrant.newJoinToken();
    const first = JoinGrant.createJoinRequest({ token, coreId: 'core-b', csrPem: CSR_PEM, now: NOW });
    const { sealKey } = JoinGrant.deriveTokenKeys(tokenId, secret);
    const sealed = JoinGrant.sealGrant(GRANT, { joinerEphPub: first.request.ephPub, sealKey, requestHash: first.requestHash });
    const second = JoinGrant.createJoinRequest({ token, coreId: 'core-b', csrPem: CSR_PEM, now: NOW + 1000 });
    // Same ephemeral key, other request hash: refused (the request hash is the KDF salt and the AAD).
    assert.throws(() => JoinGrant.openGrant(sealed, { ...first, requestHash: second.requestHash }), /does not open/);
  });

  it('[JGSL4] tampered: any byte of the answer changed, or another shape, is refused', () => {
    const { token, tokenId, secret } = JoinGrant.newJoinToken();
    const joiner = JoinGrant.createJoinRequest({ token, coreId: 'core-b', csrPem: CSR_PEM, now: NOW });
    const { sealKey } = JoinGrant.deriveTokenKeys(tokenId, secret);
    const sealed = JoinGrant.sealGrant(GRANT, { joinerEphPub: joiner.request.ephPub, sealKey, requestHash: joiner.requestHash });
    for (const field of ['ciphertext', 'tag', 'iv', 'issEphPub']) {
      const bytes = Buffer.from(sealed[field], 'base64url');
      bytes[bytes.length - 1] ^= 0x01;
      assert.throws(() => JoinGrant.openGrant({ ...sealed, [field]: bytes.toString('base64url') }, joiner), /does not open|not a sealed/, field);
    }
    for (const bad of [null, {}, { ...sealed, v: 2 }, { ...sealed, iv: 'x' }, { ...sealed, tag: undefined }]) {
      assert.throws(() => JoinGrant.openGrant(bad, joiner), /not a sealed join grant/);
    }
  });

  it('[JGSL5] an all-zero (low-order) ephemeral key is refused at sealing', () => {
    const { tokenId, secret } = JoinGrant.newJoinToken();
    const { sealKey } = JoinGrant.deriveTokenKeys(tokenId, secret);
    assert.throws(() => JoinGrant.sealGrant(GRANT, { joinerEphPub: Buffer.alloc(32).toString('base64url'), sealKey, requestHash: 'a'.repeat(64) }));
  });

  it('[GCMT1] the tag is 16 bytes; the same tag truncated to 12 bytes (a valid shorter GCM tag) is refused', () => {
    const { token, tokenId, secret } = JoinGrant.newJoinToken();
    const joiner = JoinGrant.createJoinRequest({ token, coreId: 'core-b', csrPem: CSR_PEM, now: NOW });
    const { sealKey } = JoinGrant.deriveTokenKeys(tokenId, secret);
    const sealed = JoinGrant.sealGrant(GRANT, { joinerEphPub: joiner.request.ephPub, sealKey, requestHash: joiner.requestHash });
    const tag = Buffer.from(sealed.tag, 'base64url');
    assert.equal(tag.length, 16);
    for (const len of [12, 8, 4]) {
      const truncated = { ...sealed, tag: tag.subarray(0, len).toString('base64url') };
      assert.throws(() => JoinGrant.openGrant(truncated, joiner), /not a sealed join grant|does not open/, len + ' bytes');
    }
  });
});
