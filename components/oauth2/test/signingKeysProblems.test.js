/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * [PSSK1] the check of a list of signing keys without a throw nor the cache
 * (`signingKeysProblems`, the value check of the platform-store row), the
 * reader calling it, the public thumbprint.
 */

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const signingKeys = require('../src/signingKeys.ts');
const { computeThumbprint } = require('../src/jwks.ts');

const pem = (bits = 2048) => crypto.generateKeyPairSync('rsa', { modulusLength: bits }).privateKey.export({ type: 'pkcs8', format: 'pem' });

describe('[PSSK1] signing keys checked without a throw (signingKeysProblems)', function () {
  this.timeout(30000);
  const PEM = pem();
  const body = PEM.split('\n').filter((l) => !l.startsWith('-----')).join('');

  it('[PSSK1] a bad PEM, a key of 1024 bits, an EC key, a duplicate kid, a file in a stored list: each a problem, none quoting the input; the reader throws the same', () => {
    assert.deepEqual(signingKeys.signingKeysProblems(undefined), []);
    assert.deepEqual(signingKeys.signingKeysProblems([{ kid: 'k1', privateKeyPem: PEM, createdAt: 1 }]), [], 'extra members are ignored');
    const ec = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' });
    const cases = [
      [{ kid: 'x' }, /must be a list/],
      [[{ kid: 'k', privateKeyPem: 'garbage ' + body.slice(0, 60) }], /cannot be read/],
      [[{ kid: 'k', privateKeyPem: pem(1024) }], /1024 bits, at least 2048 required/],
      [[{ kid: 'k', privateKeyPem: ec }], /an RSA key is required/],
      [[{ kid: 'secret-looking-kid', privateKeyPem: PEM }, { kid: 'secret-looking-kid', privateKeyPem: PEM }], /duplicate kid/],
      [[{ kid: 'k', privateKeyFile: '/etc/pryv/key.pem' }], /never a file name/],
      [[{ kid: 'k', privateKeyPem: PEM, privateKeyFile: '/x' }], /exactly one of/]
    ];
    for (const [value, re] of cases) {
      const problems = signingKeys.signingKeysProblems(value);
      assert.equal(problems.length, 1, JSON.stringify(problems));
      assert.match(problems[0], re);
      for (const needle of [body.slice(0, 40), body.slice(-40), 'secret-looking-kid', '/etc/pryv']) assert.ok(!problems[0].includes(needle), problems[0]);
    }
    // Several problems are all listed.
    assert.equal(signingKeys.signingKeysProblems([{ kid: 'a b' }, { kid: 'k', privateKeyPem: 'x' }]).length, 2);
    // The files' list: a file is allowed (not read here); the reader reads it.
    assert.deepEqual(signingKeys.signingKeysProblems([{ kid: 'k', privateKeyFile: '/nonexistent.pem' }], { allowFiles: true }), []);
    assert.throws(() => signingKeys.loadSigningKeys({ get: () => [{ kid: 'k', privateKeyFile: '/nonexistent.pem' }] }), /cannot read privateKeyFile \(ENOENT\)/);
    assert.throws(() => signingKeys.loadSigningKeys({ get: () => [{ kid: 'k', privateKeyPem: pem(1024) }] }), /1024 bits/);
    signingKeys._resetForTests();
  });

  it('[PSSK1A] the public thumbprint is RFC 7638\'s; parseSigningKey answers a key or a problem without the input', () => {
    const parsed = signingKeys.parseSigningKey('k1', PEM);
    assert.ok('key' in parsed);
    assert.equal(signingKeys.publicThumbprint(parsed.key), computeThumbprint({ kty: 'RSA', n: parsed.key.publicJwk.n, e: parsed.key.publicJwk.e }));
    const bad = signingKeys.parseSigningKey('k1', 'garbage');
    assert.match(bad.problem, /cannot be read/);
  });
});
