/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
/**
 * What `bin/bootstrap.js new-core` takes from the issuing core's config:
 * which secrets go into a join bundle, and which are left out.
 */

const assert = require('node:assert/strict');

const { resolveContext, DEFAULT_CA_DIR, DEFAULT_TOKENS_PATH, httpPortFromUrl } =
  require('../../src/bootstrap/resolveContext.ts');
const { isBase64Key32 } = require('../../src/bootstrap/Bundle.ts');

const BASE = {
  'core:url': 'https://core-a.example.com',
  'auth:adminAccessKey': 'issuing-core-admin-access-key-0123456789',
  'auth:filesReadTokenSecret': 'issuing-core-files-read-secret-0123456789'
};

function configOf (values) {
  const all = { ...BASE, ...values };
  return { get: (key) => all[key] };
}

describe('[BRCX] bootstrap resolveContext', () => {
  it('[BRCX1] with only the required secrets set, carries them and no optional secret', () => {
    const ctx = resolveContext(configOf({}), {});
    assert.deepEqual(ctx, {
      caDir: DEFAULT_CA_DIR,
      nodeCertDays: 30,
      tokensPath: DEFAULT_TOKENS_PATH,
      dnsDomain: null,
      ackUrlBase: 'https://core-a.example.com',
      secrets: {
        adminAccessKey: BASE['auth:adminAccessKey'],
        filesReadTokenSecret: BASE['auth:filesReadTokenSecret'],
        keyRoot: null,
        letsEncryptAtRestKey: null,
        letsEncryptAtRestKeyPrevious: null,
        piiHmacKey: null,
        peer: null,
        rqliteAuth: null,
        ledgerHmacKey: null,
        keyRootPrevious: null,
        totpSecretsKey: null,
        transferIdentitySecretsKey: null
      },
      rqlite: { raftPort: 4002, httpPort: 4001, joinAddresses: null },
      trustedCaFile: null
    });
  });

  it('[BRCXP] platformSecretsOf: the two required secrets, then each optional one only when set (keyRootPrevious with keyRoot only); a bundle accepts the result', () => {
    const { platformSecretsOf } = require('../../src/bootstrap/resolveContext.ts');
    const { validatePlatformSecrets } = require('../../src/bootstrap/Bundle.ts');
    const minimal = platformSecretsOf(resolveContext(configOf({}), {}).secrets);
    assert.deepEqual(minimal, { auth: { adminAccessKey: BASE['auth:adminAccessKey'], filesReadTokenSecret: BASE['auth:filesReadTokenSecret'] } });
    const key32 = Buffer.alloc(32, 7).toString('base64');
    const full = platformSecretsOf({
      adminAccessKey: 'a',
      filesReadTokenSecret: 'f',
      keyRoot: 'root',
      keyRootPrevious: 'prev',
      letsEncryptAtRestKey: 'le',
      piiHmacKey: 'pii',
      peer: { peerKey: 'pk', peerAuth: 'signed' },
      rqliteAuth: { username: 'u', password: 'p', enforce: true },
      ledgerHmacKey: 'lk',
      totpSecretsKey: key32,
      transferIdentitySecretsKey: key32
    });
    assert.deepEqual(full, {
      auth: { adminAccessKey: 'a', filesReadTokenSecret: 'f', keyRoot: 'root', keyRootPrevious: 'prev' },
      letsEncrypt: { atRestKey: 'le' },
      platform: { piiHmacKey: 'pii' },
      cluster: { peerKey: 'pk', peerAuth: 'signed' },
      rqlite: { auth: { username: 'u', password: 'p', enforce: true } },
      accountErasure: { ledger: { hmacKey: 'lk' } },
      mfa: { totpSecretsKey: key32 },
      account: { transferIdentitySecretsKey: key32 }
    });
    assert.equal(validatePlatformSecrets(full, { version: 7 }), full);
    assert.equal(platformSecretsOf({ adminAccessKey: 'a', filesReadTokenSecret: 'f', keyRootPrevious: 'prev' }).auth.keyRootPrevious, undefined);
  });

  it('[BRCXA] the CA this core\'s rqlited trusts: storages.engines.rqlite.tls.caFile, null without Raft TLS', () => {
    const tls = { caFile: '/etc/pryv/tls/ca.crt', certFile: '/etc/pryv/tls/node.crt', keyFile: '/etc/pryv/tls/node.key' };
    assert.equal(resolveContext(configOf({ 'storages:engines:rqlite:tls': tls }), {}).trustedCaFile, '/etc/pryv/tls/ca.crt');
    for (const value of [undefined, null, {}, { caFile: '' }]) {
      assert.equal(resolveContext(configOf({ 'storages:engines:rqlite:tls': value }), {}).trustedCaFile, null, JSON.stringify(value));
    }
  });

  it('[DLJN9] without dns.domain, sends this core\'s Raft address (core.ip:raftPort) to join through; with one, none', () => {
    assert.deepEqual(resolveContext(configOf({ 'core:ip': '10.0.0.5' }), {}).rqlite.joinAddresses, ['10.0.0.5:4002']);
    assert.deepEqual(resolveContext(configOf({ 'core:ip': 'fd00::1', 'storages:engines:rqlite:raftPort': 4102 }), {}).rqlite.joinAddresses,
      ['[fd00::1]:4102']);
    assert.equal(resolveContext(configOf({ 'core:ip': '10.0.0.5', 'dns:domain': 'mc.example.com' }), {}).rqlite.joinAddresses, null);
    assert.equal(resolveContext(configOf({}), {}).rqlite.joinAddresses, null, 'no core.ip');
  });

  it('[BRCX2] refuses to ship a bundle when a required secret is unset or on its placeholder', () => {
    for (const key of ['auth:adminAccessKey', 'auth:filesReadTokenSecret']) {
      for (const value of [undefined, '', 'REPLACE ME']) {
        assert.throws(() => resolveContext(configOf({ [key]: value }), {}),
          new RegExp(key.replace(':', '\\.') + ' is not set'), `${key} = ${value}`);
      }
    }
  });

  it('[BRCX3] takes the ack URL from core.url, else dnsLess.publicUrl, and fails without either', () => {
    const dnsLess = resolveContext(configOf({ 'core:url': undefined, 'dnsLess:publicUrl': 'https://single.example.com' }), {});
    assert.equal(dnsLess.ackUrlBase, 'https://single.example.com');
    assert.throws(() => resolveContext(configOf({ 'core:url': undefined }), {}), /Cannot derive ack URL/);
  });

  it('[BRCX4] bundle v4: carries cluster.peerKey with its mode, never a placeholder key', () => {
    const signed = resolveContext(configOf({
      'cluster:peerKey': 'issuing-core-peer-key-0123456789abcdef',
      'cluster:peerAuth': 'signed'
    }), {});
    assert.deepEqual(signed.secrets.peer, { peerKey: 'issuing-core-peer-key-0123456789abcdef', peerAuth: 'signed' });

    const defaultMode = resolveContext(configOf({ 'cluster:peerKey': 'issuing-core-peer-key-0123456789abcdef' }), {});
    assert.equal(defaultMode.secrets.peer.peerAuth, 'adminKey');

    for (const value of [undefined, '', 'REPLACE ME']) {
      const none = resolveContext(configOf({ 'cluster:peerKey': value, 'cluster:peerAuth': 'signed' }), {});
      assert.equal(none.secrets.peer, null, `peerKey = ${value}`);
    }
  });

  it('[BRCX5] bundle v4: carries storages.engines.rqlite.auth when a usable password is set', () => {
    const withAuth = resolveContext(configOf({
      'storages:engines:rqlite:auth': { password: 'issuing-core-rqlite-password-0123', enforce: 'false' }
    }), {});
    assert.deepEqual(withAuth.secrets.rqliteAuth, { username: 'pryv', password: 'issuing-core-rqlite-password-0123', enforce: false });

    for (const auth of [undefined, {}, { password: '' }, { password: 'REPLACE ME' }]) {
      const none = resolveContext(configOf({ 'storages:engines:rqlite:auth': auth }), {});
      assert.equal(none.secrets.rqliteAuth, null, `auth = ${JSON.stringify(auth)}`);
    }
  });

  it('[BRCX6] carries letsEncrypt.atRestKey and platform.piiHmacKey only when usable', () => {
    const set = resolveContext(configOf({
      'letsEncrypt:atRestKey': 'issuing-core-at-rest-key-0123456789',
      'platform:piiHmacKey': 'issuing-core-pii-pepper-0123456789'
    }), {});
    assert.equal(set.secrets.letsEncryptAtRestKey, 'issuing-core-at-rest-key-0123456789');
    assert.equal(set.secrets.piiHmacKey, 'issuing-core-pii-pepper-0123456789');

    const placeholders = resolveContext(configOf({ 'letsEncrypt:atRestKey': 'REPLACE ME', 'platform:piiHmacKey': 'REPLACE ME' }), {});
    assert.equal(placeholders.secrets.letsEncryptAtRestKey, null);
    assert.equal(placeholders.secrets.piiHmacKey, null);
  });

  it('[ARKJ4] the join grant\'s secrets: letsEncrypt.atRestKeyPrevious when set (with letsEncrypt.atRestKey only); an unusable or equal one refuses', () => {
    const { platformSecretsOf } = require('../../src/bootstrap/resolveContext.ts');
    const { validatePlatformSecrets } = require('../../src/bootstrap/Bundle.ts');
    const AT_REST = Buffer.alloc(32, 9).toString('base64');
    const PREVIOUS = Buffer.alloc(32, 10).toString('base64');
    const during = resolveContext(configOf({ 'letsEncrypt:atRestKey': AT_REST, 'letsEncrypt:atRestKeyPrevious': PREVIOUS }), {}).secrets;
    assert.equal(during.letsEncryptAtRestKeyPrevious, PREVIOUS);
    const secrets = platformSecretsOf(during);
    assert.deepEqual(secrets.letsEncrypt, { atRestKey: AT_REST, atRestKeyPrevious: PREVIOUS });
    assert.equal(validatePlatformSecrets(secrets, { version: 8 }), secrets);
    assert.throws(() => validatePlatformSecrets(secrets, { version: 7 }), /secrets of version 7 carry no bundle\.platformSecrets\.letsEncrypt\.atRestKeyPrevious/);
    for (const value of [undefined, '']) {
      const unset = resolveContext(configOf({ 'letsEncrypt:atRestKey': AT_REST, 'letsEncrypt:atRestKeyPrevious': value }), {}).secrets;
      assert.equal(unset.letsEncryptAtRestKeyPrevious, null, String(value));
      assert.deepEqual(platformSecretsOf(unset).letsEncrypt, { atRestKey: AT_REST });
    }
    // no usable letsEncrypt.atRestKey: the former key is not sent (the joiner would refuse it)
    assert.equal(resolveContext(configOf({ 'letsEncrypt:atRestKeyPrevious': PREVIOUS }), {}).secrets.letsEncryptAtRestKeyPrevious, null);
    for (const value of ['REPLACE ME', 'not-a-key', Buffer.alloc(16, 1).toString('base64')]) {
      assert.throws(() => resolveContext(configOf({ 'letsEncrypt:atRestKey': AT_REST, 'letsEncrypt:atRestKeyPrevious': value }), {}),
        (err) => err.message.startsWith('letsEncrypt.atRestKeyPrevious is set but is not a usable value') && !err.message.includes(value), value);
    }
    assert.throws(() => resolveContext(configOf({ 'letsEncrypt:atRestKey': AT_REST, 'letsEncrypt:atRestKeyPrevious': AT_REST }), {}),
      /letsEncrypt\.atRestKeyPrevious equals letsEncrypt\.atRestKey/);
  });

  it('[BRCX8] bundle v5: carries accountErasure.ledger.hmacKey only when it is a valid key', () => {
    const KEY = Buffer.alloc(32, 3).toString('base64');
    assert.equal(resolveContext(configOf({ 'accountErasure:ledger:hmacKey': KEY }), {}).secrets.ledgerHmacKey, KEY);
    assert.equal(resolveContext(configOf({ 'accountErasure:ledger:hmacKey': ' ' + KEY + ' ' }), {}).secrets.ledgerHmacKey, KEY, 'trimmed');
    for (const value of [undefined, '', 'REPLACE ME', 'too-short-for-a-key', Buffer.alloc(16, 3).toString('base64')]) {
      assert.equal(resolveContext(configOf({ 'accountErasure:ledger:hmacKey': value }), {}).secrets.ledgerHmacKey, null, String(value));
    }
  });

  it('[BRCX9] bundle v6: carries auth.keyRoot when set, none when unset; a placeholder refuses the bundle', () => {
    const KEY_ROOT = 'issuing-core-key-root-0123456789abcdef';
    assert.equal(resolveContext(configOf({ 'auth:keyRoot': KEY_ROOT }), {}).secrets.keyRoot, KEY_ROOT);
    for (const value of [undefined, '']) {
      assert.equal(resolveContext(configOf({ 'auth:keyRoot': value }), {}).secrets.keyRoot, null, String(value));
    }
    for (const value of ['REPLACE ME', 'changeme', 42]) {
      assert.throws(() => resolveContext(configOf({ 'auth:keyRoot': value }), {}), /auth\.keyRoot is set but is not a usable secret/, String(value));
    }
  });

  it('[KRCB] bundle v7: carries auth.keyRootPrevious (with auth.keyRoot only) and the pinned TOTP and identity keys when set; an unusable one refuses the bundle', () => {
    const KEY_ROOT = 'issuing-core-key-root-0123456789abcdef';
    const PREVIOUS = 'issuing-core-previous-root-0123456789';
    const TOTP = Buffer.alloc(32, 4).toString('base64');
    const IDENTITY = Buffer.alloc(32, 5).toString('base64');
    const full = resolveContext(configOf({
      'auth:keyRoot': KEY_ROOT,
      'auth:keyRootPrevious': PREVIOUS,
      'services:mfa:methods:totp:secretsKey': TOTP,
      'account:autoDeletion:transfer:identitySecretsKey': IDENTITY
    }), {}).secrets;
    assert.deepEqual([full.keyRootPrevious, full.totpSecretsKey, full.transferIdentitySecretsKey], [PREVIOUS, TOTP, IDENTITY]);
    // no auth.keyRoot: the previous root is not sent (the joiner would refuse it)
    assert.equal(resolveContext(configOf({ 'auth:keyRootPrevious': PREVIOUS }), {}).secrets.keyRootPrevious, null);
    for (const value of [undefined, '']) {
      const none = resolveContext(configOf({ 'auth:keyRoot': KEY_ROOT, 'auth:keyRootPrevious': value, 'services:mfa:methods:totp:secretsKey': value }), {}).secrets;
      assert.deepEqual([none.keyRootPrevious, none.totpSecretsKey, none.transferIdentitySecretsKey], [null, null, null], String(value));
    }
    for (const [key, value] of [
      ['auth:keyRootPrevious', 'REPLACE ME'],
      ['services:mfa:methods:totp:secretsKey', 'not-a-key'],
      ['services:mfa:methods:totp:secretsKey', Buffer.alloc(16, 1).toString('base64')],
      ['account:autoDeletion:transfer:identitySecretsKey', 'changeme']
    ]) {
      assert.throws(() => resolveContext(configOf({ 'auth:keyRoot': KEY_ROOT, [key]: value }), {}),
        (err) => err.message.startsWith(key.replace(/:/g, '.') + ' is set but is not a usable value') && !err.message.includes(String(value)), key);
    }
    // a key in the URL-safe alphabet, which the resolvers accept: carried, and the bundle validates
    const urlSafe = Buffer.alloc(32, 0xfb).toString('base64url');
    assert.ok(/[-_]/.test(urlSafe));
    const ctx = resolveContext(configOf({ 'auth:keyRoot': KEY_ROOT, 'services:mfa:methods:totp:secretsKey': urlSafe, 'account:autoDeletion:transfer:identitySecretsKey': urlSafe }), {});
    assert.deepEqual([ctx.secrets.totpSecretsKey, ctx.secrets.transferIdentitySecretsKey], [urlSafe, urlSafe]);
    assert.equal(isBase64Key32(urlSafe), true);
    assert.equal(isBase64Key32(Buffer.alloc(31, 1).toString('base64url')), false);
  });

  it('[BRCX7] flags win over config for the CA and token paths; rqlite ports follow the config', () => {
    const ctx = resolveContext(configOf({
      'cluster:ca:path': '/cfg/ca',
      'cluster:tokens:path': '/cfg/tokens.json',
      'dns:domain': 'example.com',
      'storages:engines:rqlite:raftPort': '4102',
      'storages:engines:rqlite:url': 'http://127.0.0.1:4101'
    }), { 'ca-dir': '/flag/ca' });
    assert.equal(ctx.caDir, '/flag/ca');
    assert.equal(ctx.tokensPath, '/cfg/tokens.json');
    assert.equal(ctx.dnsDomain, 'example.com');
    assert.deepEqual(ctx.rqlite, { raftPort: 4102, httpPort: 4101, joinAddresses: null });

    assert.equal(httpPortFromUrl('https://rqlite.internal'), 443);
    assert.equal(httpPortFromUrl('not a url'), null);
  });

  it('[BRCX8] the node certificate lifetime: cluster.ca.nodeCertDays, 30 when unset, refused when unusable', () => {
    assert.equal(resolveContext(configOf({ 'cluster:ca:nodeCertDays': 365 }), {}).nodeCertDays, 365);
    assert.equal(resolveContext(configOf({ 'cluster:ca:nodeCertDays': '90' }), {}).nodeCertDays, 90);
    for (const bad of [0, -1, 3651, 1.5, 'thirty', true]) {
      assert.throws(() => resolveContext(configOf({ 'cluster:ca:nodeCertDays': bad }), {}), /cluster\.ca\.nodeCertDays must be a whole number of days from 1 to 3650/, String(bad));
    }
  });
});
