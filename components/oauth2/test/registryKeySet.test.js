/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * [ORKS] A registry client's key set goes with `private_key_jwt` only: a key
 * set on a client of another method would be a second way to authenticate
 * it, beside the method registered.
 */

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { checkedClientRow } = require('../src/clientRegistry.ts');

function publicJwks () {
  const { publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const pub = publicKey.export({ format: 'jwk' });
  return { keys: [{ kty: 'EC', crv: pub.crv, x: pub.x, y: pub.y, kid: 'k1' }] };
}

const base = {
  clientId: 'orks-app',
  kind: 'registry',
  redirectUris: ['https://app.example.com/cb'],
  grantTypes: ['authorization_code', 'refresh_token'],
  scope: ['read/a'],
  allowedAudiences: ['https://resource.example.com/base'],
};

describe('[ORKS] registry client key set and authentication method', function () {
  it('[ORKS1] an inline jwks on a client_secret_basic or none client is refused; on private_key_jwt it is kept', () => {
    const jwks = publicJwks();
    assert.throws(() => checkedClientRow({ ...base, tokenEndpointAuthMethod: 'client_secret_basic', clientSecretHash: 'h', jwks }, 1),
      /jwks, jwksUri and tokenEndpointAuthSigningAlgs go with private_key_jwt only/);
    assert.throws(() => checkedClientRow({ ...base, tokenEndpointAuthMethod: 'none', jwks }, 1),
      /go with private_key_jwt only/);
    assert.throws(() => checkedClientRow({ ...base, tokenEndpointAuthMethod: 'client_secret_basic', clientSecretHash: 'h', jwksUri: 'https://keys.example.com/jwks.json' }, 1),
      /go with private_key_jwt only/);
    const row = checkedClientRow({ ...base, tokenEndpointAuthMethod: 'private_key_jwt', jwks }, 1);
    assert.equal(row.jwks.keys.length, 1);
    checkedClientRow({ ...base, tokenEndpointAuthMethod: 'client_secret_basic', clientSecretHash: 'h' }, 1);
  });
});
