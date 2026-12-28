/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
/**
 * Unit tests for Bundle assembly + schema validation.
 */

const assert = require('node:assert/strict');
const Bundle = require('../../src/bootstrap/Bundle.ts');

function validInput (overrides = {}) {
  const base = {
    cluster: {
      domain: 'mc.example.com',
      ackUrl: 'https://core-a.mc.example.com',
      joinToken: '0123456789abcdef0123456789abcdef',
      caCertPem: '-----BEGIN CERTIFICATE-----\nMIIB...\n-----END CERTIFICATE-----\n'
    },
    node: {
      id: 'core-b',
      certPem: '-----BEGIN CERTIFICATE-----\nMIIC...\n-----END CERTIFICATE-----\n',
      keyPem: '-----BEGIN PRIVATE KEY-----\nMIGHAgEAM...\n-----END PRIVATE KEY-----\n'
    },
    platformSecrets: {
      auth: {
        adminAccessKey: 'admin-key-0123456789abcdef0123',
        filesReadTokenSecret: 'files-secret-0123456789abcdef0'
      }
    }
  };
  return Object.assign({}, base, overrides);
}

describe('[BUNDLE] Bundle assembly & validation', () => {
  describe('[BV8] version 8: a request ticket', () => {
    const JoinGrant = require('../../src/bootstrap/JoinGrant.ts');
    const BundleEncryption = require('../../src/bootstrap/BundleEncryption.ts');
    const CA = '-----BEGIN CERTIFICATE-----\nMIIB...\n-----END CERTIFICATE-----\n';
    const requestInput = (overrides = {}) => ({
      cluster: { domain: 'mc.example.com', joinUrl: 'https://core-a.mc.example.com/system/admin/cores/join', joinToken: JoinGrant.newJoinToken().token, caCertPem: CA },
      node: { id: 'core-b', ip: '203.0.113.7', hosting: 'us-east-1', url: null },
      rqlite: { raftPort: 4002, httpPort: 4001 },
      ...overrides
    });

    it('[BV81] assembleRequest: version 8, the join URL, token, CA and identity; no secret, no certificate, no key; survives encryption and validation', () => {
      const b = Bundle.assembleRequest(requestInput());
      assert.equal(b.version, 8);
      assert.equal(Bundle.isRequestBundle(b), true);
      assert.deepEqual(Object.keys(b).sort(), ['cluster', 'issuedAt', 'node', 'rqlite', 'version']);
      assert.deepEqual(Object.keys(b.cluster).sort(), ['ca', 'domain', 'joinToken', 'joinUrl']);
      assert.deepEqual(Object.keys(b.node).sort(), ['hosting', 'id', 'ip', 'url']);
      const back = Bundle.validate(BundleEncryption.decrypt(BundleEncryption.encrypt(b, 'pass-0123456789'), 'pass-0123456789'));
      assert.deepEqual(back, b);
      assert.equal(Bundle.isRequestBundle(Bundle.assemble(validInput())), false);
      const dnsless = Bundle.assembleRequest(requestInput({ cluster: { ...requestInput().cluster, domain: '' }, rqlite: { raftPort: 4002, httpPort: 4001, joinAddresses: ['10.0.0.5:4002'] } }));
      assert.deepEqual(Bundle.validate(dnsless).rqlite.joinAddresses, ['10.0.0.5:4002']);
    });

    it('[BV82] a version 8 bundle carrying a secret, a node certificate or key, or an ack URL is refused', () => {
      const b = Bundle.assembleRequest(requestInput());
      const variants = [
        [{ ...b, platformSecrets: validInput().platformSecrets }, /carries no platform secret/],
        [{ ...b, node: { ...b.node, keyPem: validInput().node.keyPem } }, /carries no node certificate or key/],
        [{ ...b, node: { ...b.node, certPem: validInput().node.certPem } }, /carries no node certificate or key/],
        [{ ...b, cluster: { ...b.cluster, ackUrl: 'https://core-a.mc.example.com/system/admin/cores/ack' } }, /has no ack URL/]
      ];
      for (const [bad, re] of variants) assert.throws(() => Bundle.validate(bad), re);
    });

    it('[BV83] a malformed version 8 bundle is refused: token, join URL, CA, core id, missing fields; version 9 unknown', () => {
      const b = Bundle.assembleRequest(requestInput());
      const variants = [
        [{ ...b, cluster: { ...b.cluster, joinToken: '0123456789abcdef0123456789abcdef' } }, /cluster\.joinToken is not a join token/],
        [{ ...b, cluster: { ...b.cluster, joinUrl: 'ftp://core-a.example.com/x' } }, /cluster\.joinUrl must be an http\(s\) URL/],
        [{ ...b, cluster: { ...b.cluster, joinUrl: 'https://u:p@core-a.example.com/x' } }, /without credentials/],
        [{ ...b, cluster: { ...b.cluster, ca: { certPem: 'nope' } } }, /cluster\.ca\.certPem must be a PEM certificate/],
        [{ ...b, node: { ...b.node, id: 'Core_B' } }, /node\.id is not a core id/],
        [{ ...b, rqlite: { raftPort: 4002 } }, /bundle\.rqlite\.httpPort is required/],
        [{ ...b, rqlite: { raftPort: 4002, httpPort: 4001, joinAddresses: ['x'] } }, /rqlite\.joinAddresses must be a list/]
      ];
      for (const key of ['issuedAt', 'cluster', 'node', 'rqlite']) {
        const missing = { ...b };
        delete missing[key];
        variants.push([missing, new RegExp(`bundle\\.${key} is required`)]);
      }
      for (const [bad, re] of variants) assert.throws(() => Bundle.validate(bad), re, JSON.stringify(bad).slice(0, 80));
      assert.throws(() => Bundle.validate({ ...b, version: 9 }), /unsupported version 9 \(this binary understands versions 1\.\.8\)/);
      assert.throws(() => Bundle.assembleRequest(requestInput({ node: { id: 'core-b' }, cluster: { ...requestInput().cluster, joinToken: 'short' } })), /not a join token/);
    });
  });

  describe('assemble()', () => {
    it('produces a bundle with the lowest version that carries it (6 without a field of 7) and a current issuedAt', () => {
      const before = Date.now();
      const b = Bundle.assemble(validInput());
      const after = Date.now();
      assert.equal(b.version, Bundle.BASE_VERSION);
      const issued = Date.parse(b.issuedAt);
      assert(issued >= before && issued <= after, `issuedAt=${b.issuedAt}`);
    });

    it('omits platformSecrets.letsEncrypt when input has no atRestKey', () => {
      const b = Bundle.assemble(validInput());
      assert.equal(b.platformSecrets.letsEncrypt, undefined);
    });

    it('carries platformSecrets.letsEncrypt.atRestKey when provided', () => {
      const input = validInput();
      input.platformSecrets.letsEncrypt = { atRestKey: 'aGVsbG8td29ybGQtMzItYnl0ZS1iYXNlNjQta2V5LXg9' };
      const b = Bundle.assemble(input);
      assert.equal(
        b.platformSecrets.letsEncrypt.atRestKey,
        'aGVsbG8td29ybGQtMzItYnl0ZS1iYXNlNjQta2V5LXg9'
      );
    });

    it('copies cluster / node / platformSecrets verbatim', () => {
      const input = validInput();
      const b = Bundle.assemble(input);
      assert.equal(b.cluster.domain, input.cluster.domain);
      assert.equal(b.cluster.ackUrl, input.cluster.ackUrl);
      assert.equal(b.cluster.joinToken, input.cluster.joinToken);
      assert.equal(b.cluster.ca.certPem, input.cluster.caCertPem);
      assert.equal(b.node.id, input.node.id);
      assert.equal(b.node.certPem, input.node.certPem);
      assert.equal(b.node.keyPem, input.node.keyPem);
      assert.deepEqual(b.platformSecrets.auth, input.platformSecrets.auth);
    });

    it('defaults optional node fields to null', () => {
      const b = Bundle.assemble(validInput());
      assert.equal(b.node.ip, null);
      assert.equal(b.node.hosting, null);
      assert.equal(b.node.url, null);
    });

    it('preserves node.ip / hosting / url when provided', () => {
      const input = validInput();
      input.node.ip = '1.2.3.4';
      input.node.hosting = 'us-east-1';
      input.node.url = 'https://api.example.com';
      const b = Bundle.assemble(input);
      assert.equal(b.node.ip, '1.2.3.4');
      assert.equal(b.node.hosting, 'us-east-1');
      assert.equal(b.node.url, 'https://api.example.com');
    });

    it('defaults rqlite ports to 4001/4002', () => {
      const b = Bundle.assemble(validInput());
      assert.equal(b.rqlite.raftPort, 4002);
      assert.equal(b.rqlite.httpPort, 4001);
    });

    it('respects custom rqlite ports', () => {
      const input = validInput();
      input.rqlite = { raftPort: 9002, httpPort: 9001 };
      const b = Bundle.assemble(input);
      assert.equal(b.rqlite.raftPort, 9002);
      assert.equal(b.rqlite.httpPort, 9001);
    });

    it('[DLJN8] carries rqlite.joinAddresses (v6, optional) through encryption and validation; omitted when null or empty; malformed refused', () => {
      const BundleEncryption = require('../../src/bootstrap/BundleEncryption.ts');
      const input = validInput({ cluster: { ...validInput().cluster, domain: '' } });
      input.rqlite = { raftPort: 4002, httpPort: 4001, joinAddresses: ['10.0.0.5:4002', '[fd00::1]:4102'] };
      const b = Bundle.assemble(input);
      assert.equal(b.version, 6);
      const back = Bundle.validate(BundleEncryption.decrypt(BundleEncryption.encrypt(b, 'pass-0123456789'), 'pass-0123456789'));
      assert.deepEqual(back.rqlite.joinAddresses, ['10.0.0.5:4002', '[fd00::1]:4102']);
      for (const joinAddresses of [null, undefined, []]) {
        input.rqlite = { raftPort: 4002, httpPort: 4001, joinAddresses };
        assert.equal('joinAddresses' in Bundle.assemble(input).rqlite, false, JSON.stringify(joinAddresses));
      }
      for (const joinAddresses of [['http://10.0.0.5:4002'], ['10.0.0.5'], [4002], 'x:1', Array(17).fill('10.0.0.5:4002')]) {
        const bad = { ...Bundle.assemble(validInput()) };
        bad.rqlite = { raftPort: 4002, httpPort: 4001, joinAddresses };
        assert.throws(() => Bundle.validate(bad), /rqlite\.joinAddresses must be a list/, JSON.stringify(joinAddresses));
      }
      input.rqlite = { raftPort: 4002, httpPort: 4001, joinAddresses: ['not an address'] };
      assert.throws(() => Bundle.assemble(input), /rqlite\.joinAddresses must be a list/);
    });

    for (const k of ['cluster', 'node', 'platformSecrets']) {
      it(`throws when ${k} is missing`, () => {
        const input = validInput();
        delete input[k];
        assert.throws(() => Bundle.assemble(input), new RegExp(`input.${k}`));
      });
    }

    for (const k of ['domain', 'ackUrl', 'joinToken', 'caCertPem']) {
      it(`throws when cluster.${k} is missing`, () => {
        const input = validInput();
        delete input.cluster[k];
        assert.throws(() => Bundle.assemble(input), new RegExp(`cluster.${k}`));
      });
    }

    for (const k of ['id', 'certPem', 'keyPem']) {
      it(`throws when node.${k} is missing`, () => {
        const input = validInput();
        delete input.node[k];
        assert.throws(() => Bundle.assemble(input), new RegExp(`node.${k}`));
      });
    }

    for (const k of ['adminAccessKey', 'filesReadTokenSecret']) {
      it(`throws when platformSecrets.auth.${k} is missing`, () => {
        const input = validInput();
        delete input.platformSecrets.auth[k];
        assert.throws(() => Bundle.assemble(input), new RegExp(`auth.${k}`));
      });
    }
  });

  describe('validate()', () => {
    it('accepts a freshly assembled bundle', () => {
      const b = Bundle.assemble(validInput());
      assert.equal(Bundle.validate(b), b);
    });

    it('rejects a non-object', () => {
      assert.throws(() => Bundle.validate(null), /not an object/);
      assert.throws(() => Bundle.validate('hi'), /not an object/);
    });

    it('rejects forward-compat unknown version', () => {
      const b = Bundle.assemble(validInput());
      b.version = 99;
      assert.throws(() => Bundle.validate(b), /unsupported version 99/);
    });

    it('rejects version 0', () => {
      const b = Bundle.assemble(validInput());
      b.version = 0;
      assert.throws(() => Bundle.validate(b), /unsupported version 0/);
    });

    it('accepts a v1-shaped bundle (legacy compat)', () => {
      const b = Bundle.assemble(validInput());
      b.version = 1;
      delete b.platformSecrets.letsEncrypt;
      assert.equal(Bundle.validate(b), b);
    });

    it('accepts a bundle carrying platformSecrets.letsEncrypt.atRestKey (v2 field, still optional in current version)', () => {
      const input = validInput();
      input.platformSecrets.letsEncrypt = { atRestKey: 'YQ==' };
      const b = Bundle.assemble(input);
      assert.equal(b.version, Bundle.BASE_VERSION);
      assert.equal(Bundle.validate(b), b);
    });

    it('rejects platformSecrets.letsEncrypt without atRestKey', () => {
      const b = Bundle.assemble(validInput());
      b.platformSecrets.letsEncrypt = {};
      assert.throws(() => Bundle.validate(b), /atRestKey must be a non-empty string/);
    });

    it('rejects platformSecrets.letsEncrypt.atRestKey of wrong type', () => {
      const b = Bundle.assemble(validInput());
      b.platformSecrets.letsEncrypt = { atRestKey: 42 };
      assert.throws(() => Bundle.validate(b), /atRestKey must be a non-empty string/);
    });

    it('accepts a v3 bundle carrying platformSecrets.platform.piiHmacKey', () => {
      const input = validInput();
      input.platformSecrets.platform = { piiHmacKey: 'cGVwcGVy' };
      const b = Bundle.assemble(input);
      assert.equal(b.version, Bundle.BASE_VERSION);
      assert.equal(Bundle.validate(b), b);
      assert.equal(b.platformSecrets.platform.piiHmacKey, 'cGVwcGVy');
    });

    it('omits platformSecrets.platform when issuer has no piiHmacKey', () => {
      const b = Bundle.assemble(validInput());
      assert.equal(b.platformSecrets.platform, undefined);
    });

    it('rejects platformSecrets.platform without piiHmacKey', () => {
      const b = Bundle.assemble(validInput());
      b.platformSecrets.platform = {};
      assert.throws(() => Bundle.validate(b), /piiHmacKey must be a non-empty string/);
    });

    it('rejects platformSecrets.platform.piiHmacKey of wrong type', () => {
      const b = Bundle.assemble(validInput());
      b.platformSecrets.platform = { piiHmacKey: 42 };
      assert.throws(() => Bundle.validate(b), /piiHmacKey must be a non-empty string/);
    });

    it('rejects missing top-level key', () => {
      const b = Bundle.assemble(validInput());
      delete b.cluster;
      assert.throws(() => Bundle.validate(b), /cluster/);
    });

    it('rejects non-PEM ca.certPem', () => {
      const b = Bundle.assemble(validInput());
      b.cluster.ca.certPem = 'not a cert';
      assert.throws(() => Bundle.validate(b), /ca\.certPem must be a PEM certificate/);
    });

    it('rejects trivially short joinToken', () => {
      const b = Bundle.assemble(validInput());
      b.cluster.joinToken = 'short';
      assert.throws(() => Bundle.validate(b), /joinToken/);
    });

    it('rejects non-PEM node.certPem / keyPem', () => {
      const b = Bundle.assemble(validInput());
      b.node.certPem = 'not a cert';
      assert.throws(() => Bundle.validate(b), /node\.certPem/);
      const b2 = Bundle.assemble(validInput());
      b2.node.keyPem = 'not a key';
      assert.throws(() => Bundle.validate(b2), /node\.keyPem/);
    });

    it('rejects missing platform secret', () => {
      const b = Bundle.assemble(validInput());
      delete b.platformSecrets.auth.adminAccessKey;
      assert.throws(() => Bundle.validate(b), /adminAccessKey/);
    });

    it('rejects missing rqlite port', () => {
      const b = Bundle.assemble(validInput());
      delete b.rqlite.raftPort;
      assert.throws(() => Bundle.validate(b), /raftPort/);
    });
  });

  describe('[BV4] version 4: cluster credentials', () => {
    const PEER = { peerKey: 'a-core-to-core-key-0123456789abcdef', peerAuth: 'signed-only' };
    const RQLITE_AUTH = { username: 'pryv', password: 'an-rqlite-password-0123456789abcdef', enforce: true };

    it('[BV41] carries platformSecrets.cluster and platformSecrets.rqlite.auth when given, and validates', () => {
      const input = validInput();
      input.platformSecrets.cluster = PEER;
      input.platformSecrets.rqlite = { auth: RQLITE_AUTH };
      const b = Bundle.assemble(input);
      assert.equal(b.version, Bundle.BASE_VERSION);
      assert.deepEqual(b.platformSecrets.cluster, PEER);
      assert.deepEqual(b.platformSecrets.rqlite, { auth: RQLITE_AUTH });
      assert.equal(Bundle.validate(b), b);
      // enforce: false (the first rollout phase of the issuing core) is carried as is
      input.platformSecrets.rqlite = { auth: { ...RQLITE_AUTH, enforce: false } };
      assert.equal(Bundle.assemble(input).platformSecrets.rqlite.auth.enforce, false);
      // a key without a mode carries the default mode
      input.platformSecrets.cluster = { peerKey: PEER.peerKey };
      assert.equal(Bundle.assemble(input).platformSecrets.cluster.peerAuth, 'adminKey');
    });

    it('[BV42] omits both fields when the issuing core has neither; a v3 bundle still validates', () => {
      const input = validInput();
      input.platformSecrets.cluster = null;
      input.platformSecrets.rqlite = null;
      const b = Bundle.assemble(input);
      assert.equal(b.version, Bundle.BASE_VERSION);
      assert.equal('cluster' in b.platformSecrets, false);
      assert.equal('rqlite' in b.platformSecrets, false);
      assert.equal(Bundle.validate(b), b);
      const v3 = Bundle.assemble(validInput());
      v3.version = 3;
      v3.platformSecrets.platform = { piiHmacKey: 'cGVwcGVy' };
      assert.equal(Bundle.validate(v3), v3);
    });

    it('[BV43] refuses malformed optional fields', () => {
      const withField = (field, value) => {
        const b = Bundle.assemble(validInput());
        b.platformSecrets[field] = value;
        return b;
      };
      const cases = [
        ['cluster', 'a-string', /platformSecrets\.cluster must be an object/],
        ['cluster', [], /platformSecrets\.cluster must be an object/],
        ['cluster', { peerAuth: 'signed' }, /cluster\.peerKey must be a non-empty string/],
        ['cluster', { peerKey: '', peerAuth: 'signed' }, /cluster\.peerKey must be a non-empty string/],
        ['cluster', { peerKey: PEER.peerKey }, /cluster\.peerAuth must be one of/],
        ['cluster', { peerKey: PEER.peerKey, peerAuth: 'none' }, /cluster\.peerAuth must be one of/],
        ['rqlite', 'a-string', /platformSecrets\.rqlite must be an object/],
        ['rqlite', {}, /platformSecrets\.rqlite\.auth must be an object/],
        ['rqlite', { auth: { ...RQLITE_AUTH, username: 'a:b' } }, /auth\.username must match/],
        ['rqlite', { auth: { ...RQLITE_AUTH, username: undefined } }, /auth\.username must match/],
        ['rqlite', { auth: { ...RQLITE_AUTH, password: '' } }, /auth\.password must be a non-empty string/],
        ['rqlite', { auth: { ...RQLITE_AUTH, password: 42 } }, /auth\.password must be a non-empty string/],
        ['rqlite', { auth: { ...RQLITE_AUTH, enforce: 'true' } }, /auth\.enforce must be a boolean/]
      ];
      for (const [field, value, expected] of cases) {
        assert.throws(() => Bundle.validate(withField(field, value)), expected, JSON.stringify(value));
      }
    });
  });

  describe('[BV5] version 5: the erasure ledger key', () => {
    const LEDGER_KEY = Buffer.alloc(32, 5).toString('base64');

    it('[BV51] carries platformSecrets.accountErasure.ledger.hmacKey when given, omits it otherwise; a v4 bundle still validates', () => {
      const input = validInput();
      input.platformSecrets.accountErasure = { ledger: { hmacKey: LEDGER_KEY } };
      const b = Bundle.assemble(input);
      assert.ok(b.version >= 5);
      assert.deepEqual(b.platformSecrets.accountErasure, { ledger: { hmacKey: LEDGER_KEY } });
      assert.equal(Bundle.validate(b), b);
      const without = Bundle.assemble(validInput());
      assert.equal('accountErasure' in without.platformSecrets, false);
      const v4 = Bundle.assemble(validInput());
      v4.version = 4;
      assert.equal(Bundle.validate(v4), v4);
    });

    it('[BV52] refuses a malformed ledger key field', () => {
      for (const value of ['a-string', [], {}, { ledger: 'x' }, { ledger: {} }, { ledger: { hmacKey: '' } }, { ledger: { hmacKey: 42 } }]) {
        const b = Bundle.assemble(validInput());
        b.platformSecrets.accountErasure = value;
        assert.throws(() => Bundle.validate(b), /platformSecrets\.accountErasure/, JSON.stringify(value));
      }
    });
  });

  describe('[BV6] version 6: the key root', () => {
    const KEY_ROOT = 'the former admin key value 0123456789';

    it('[BV61] carries platformSecrets.auth.keyRoot when given, omits it otherwise; a v5 bundle still validates', () => {
      const input = validInput();
      input.platformSecrets.auth.keyRoot = KEY_ROOT;
      const b = Bundle.assemble(input);
      assert.equal(b.version, 6);
      assert.equal(b.platformSecrets.auth.keyRoot, KEY_ROOT);
      assert.equal(Bundle.validate(b), b);
      const without = Bundle.assemble(validInput());
      assert.equal('keyRoot' in without.platformSecrets.auth, false);
      assert.equal(Bundle.validate(without), without);
      const v5 = Bundle.assemble(validInput());
      v5.version = 5;
      assert.equal(Bundle.validate(v5), v5);
    });

    it('[BV62] refuses an empty or non-string key root', () => {
      for (const value of ['', 42, null, {}]) {
        const b = Bundle.assemble(validInput());
        b.platformSecrets.auth.keyRoot = value;
        assert.throws(() => Bundle.validate(b), /platformSecrets\.auth\.keyRoot must be a non-empty string/, JSON.stringify(value));
      }
    });
  });

  describe('[KRC9] version 7: the previous key root and the pinned TOTP and identity keys', () => {
    const KEY_ROOT = 'the-new-key-root-0123456789abcdef0123';
    const PREVIOUS = 'the-previous-key-root-0123456789abcd';
    const TOTP = Buffer.alloc(32, 7).toString('base64');
    const IDENTITY = Buffer.alloc(32, 8).toString('base64');
    const withV7 = (fields) => {
      const input = validInput();
      input.platformSecrets.auth.keyRoot = KEY_ROOT;
      if (fields.previous) input.platformSecrets.auth.keyRootPrevious = PREVIOUS;
      if (fields.totp) input.platformSecrets.mfa = { totpSecretsKey: TOTP };
      if (fields.identity) input.platformSecrets.account = { transferIdentitySecretsKey: IDENTITY };
      return Bundle.assemble(input);
    };

    it('[KRC9] stamps the lowest sufficient version: 7 with any of the three fields, 6 without; a v6 bundle still validates', () => {
      assert.equal(Bundle.BUNDLE_VERSION, 8);
      assert.equal(Bundle.SECRETS_VERSION, 8);
      assert.equal(withV7({}).version, 6, 'none of the three: 6, a joiner of the release before still joins');
      for (const fields of [{ previous: true }, { totp: true }, { identity: true }, { previous: true, totp: true, identity: true }]) {
        const b = withV7(fields);
        assert.equal(b.version, 7, JSON.stringify(fields));
        assert.equal(Bundle.validate(b), b);
      }
      const all = withV7({ previous: true, totp: true, identity: true });
      assert.equal(all.platformSecrets.auth.keyRootPrevious, PREVIOUS);
      assert.deepEqual(all.platformSecrets.mfa, { totpSecretsKey: TOTP });
      assert.deepEqual(all.platformSecrets.account, { transferIdentitySecretsKey: IDENTITY });
      const v6 = withV7({});
      assert.equal(Bundle.validate(v6), v6);
      // a version 6 bundle with a field of 7 is refused: a joiner of the release before would drop it
      const stamped6 = withV7({ totp: true });
      stamped6.version = 6;
      assert.throws(() => Bundle.validate(stamped6), /a version 6 bundle carries a field of version 7/);
      // a bundle of the earlier form stamped 8 (a request ticket carries no secret), a version this binary does not know
      const v8 = withV7({});
      v8.version = 8;
      assert.throws(() => Bundle.validate(v8), /a version 8 bundle carries no platform secret/);
      v8.version = 9;
      assert.throws(() => Bundle.validate(v8), /unsupported version 9/);
    });

    it('[KRC9a] refuses malformed fields of version 7, with no value in the message', () => {
      const cases = [
        [(b) => { b.platformSecrets.auth.keyRootPrevious = ''; }, /keyRootPrevious must be a non-empty string/],
        [(b) => { b.platformSecrets.auth.keyRootPrevious = 42; }, /keyRootPrevious must be a non-empty string/],
        [(b) => { b.platformSecrets.auth.keyRootPrevious = KEY_ROOT; }, /keyRootPrevious must differ from platformSecrets\.auth\.keyRoot/],
        [(b) => { delete b.platformSecrets.auth.keyRoot; }, /keyRootPrevious comes with platformSecrets\.auth\.keyRoot only/],
        [(b) => { b.platformSecrets.mfa = { totpSecretsKey: 'not-a-key' }; }, /platformSecrets\.mfa must be/],
        [(b) => { b.platformSecrets.mfa = { totpSecretsKey: Buffer.alloc(16, 1).toString('base64') }; }, /platformSecrets\.mfa must be/],
        [(b) => { b.platformSecrets.mfa = 'x'; }, /platformSecrets\.mfa must be/],
        [(b) => { b.platformSecrets.account = {}; }, /platformSecrets\.account must be/]
      ];
      for (const [mutate, expected] of cases) {
        const b = withV7({ previous: true, totp: true, identity: true });
        mutate(b);
        let err = null;
        try { Bundle.validate(b); } catch (e) { err = e; }
        assert.ok(err != null, String(expected));
        assert.match(err.message, expected);
        for (const s of [KEY_ROOT, PREVIOUS, TOTP, IDENTITY]) assert.ok(!err.message.includes(s), 'no value in the message');
      }
      const input = validInput();
      input.platformSecrets.mfa = { totpSecretsKey: 'short' };
      assert.throws(() => Bundle.assemble(input), /Bundle\.assemble: platformSecrets\.mfa must be/);
    });

    it('[ARKJ3] a bundle of the earlier form never carries letsEncrypt.atRestKeyPrevious: assemble leaves it out, validate refuses it', () => {
      const AT_REST = Buffer.alloc(32, 5).toString('base64');
      const PREVIOUS_AT_REST = Buffer.alloc(32, 6).toString('base64');
      const input = validInput();
      input.platformSecrets.letsEncrypt = { atRestKey: AT_REST, atRestKeyPrevious: PREVIOUS_AT_REST };
      const b = Bundle.assemble(input);
      assert.deepEqual(b.platformSecrets.letsEncrypt, { atRestKey: AT_REST });
      assert.equal(b.version, 6, 'no field of a later version');
      for (const version of [6, 7]) {
        const carried = { ...b, version, platformSecrets: { ...b.platformSecrets, letsEncrypt: { atRestKey: AT_REST, atRestKeyPrevious: PREVIOUS_AT_REST } } };
        assert.throws(() => Bundle.validate(carried), new RegExp(`secrets of version ${version} carry no bundle\\.platformSecrets\\.letsEncrypt\\.atRestKeyPrevious`));
      }
    });

    it('[KRC9b] a key in the URL-safe alphabet (accepted by the resolvers) is carried and validates', () => {
      const urlSafe = Buffer.alloc(32, 0xfb).toString('base64url');
      const input = validInput();
      input.platformSecrets.auth.keyRoot = KEY_ROOT;
      input.platformSecrets.mfa = { totpSecretsKey: urlSafe };
      input.platformSecrets.account = { transferIdentitySecretsKey: urlSafe };
      const b = Bundle.assemble(input);
      assert.equal(b.version, 7);
      assert.equal(Bundle.validate(b), b);
      assert.equal(b.platformSecrets.mfa.totpSecretsKey, urlSafe);
    });
  });

  describe('[BVPS] validatePlatformSecrets (a bundle\'s, or a join grant\'s)', () => {
    const secrets = () => structuredClone(validInput().platformSecrets);

    it('[BVPS1] accepts the secrets of a bundle and returns them; names its caller and the field in each refusal', () => {
      const s = secrets();
      s.cluster = { peerKey: 'peer-key-0123456789abcdef0123', peerAuth: 'signed' };
      assert.equal(Bundle.validatePlatformSecrets(s), s);
      const opts = { version: 7, context: 'join grant', where: 'platformSecrets' };
      assert.throws(() => Bundle.validatePlatformSecrets({}, opts), /^Error: join grant: platformSecrets\.auth is required$/);
      const noFiles = secrets();
      delete noFiles.auth.filesReadTokenSecret;
      assert.throws(() => Bundle.validatePlatformSecrets(noFiles, opts), /join grant: platformSecrets\.auth\.filesReadTokenSecret is required/);
      const badPeer = secrets();
      badPeer.cluster = { peerKey: 'k', peerAuth: 'other' };
      assert.throws(() => Bundle.validatePlatformSecrets(badPeer, opts), /join grant: platformSecrets\.cluster\.peerAuth must be one of/);
      assert.throws(() => Bundle.validatePlatformSecrets(null), /Bundle\.validate: bundle\.platformSecrets is not an object/);
    });

    it('[BVPS2] refuses a field of a version above the one given, and a version this binary does not know', () => {
      const s = secrets();
      s.mfa = { totpSecretsKey: Buffer.alloc(32, 1).toString('base64') };
      assert.equal(Bundle.validatePlatformSecrets(s, { version: 7 }), s);
      assert.throws(() => Bundle.validatePlatformSecrets(s, { version: 6 }), /a version 6 bundle carries a field of version 7/);
      assert.throws(() => Bundle.validatePlatformSecrets(secrets(), { version: Bundle.BUNDLE_VERSION + 1 }), /unsupported secrets version/);
    });
  });
});
