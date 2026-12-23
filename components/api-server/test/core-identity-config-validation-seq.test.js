/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
/* global initTests, initCore, assert */

/**
 * [CVCI] the boot validator checks core.id (one lowercase DNS label) and, on
 * a multi-core deployment, core.url: peers send it the admin key, so it must
 * be an https origin unless cluster.allowInsecurePeerUrl is set.
 *
 * `-seq` because the api-server mocha hooks run a Platform DB integrity
 * check; the tests themselves do not touch storage.
 */

describe('[CVCI] config-validation core identity', () => {
  let validation;

  before(async function () {
    this.timeout(30000);
    await initTests();
    await initCore();
    validation = require('../../../config/plugins/config-validation.js');
  });

  function check (values) {
    const problems = [];
    validation.checkCoreIdentity({ get: (key) => values[key] }, problems);
    return problems;
  }

  it('[CVCI1] valid ids and https core URLs are not problems', () => {
    assert.deepEqual(check({ 'core:id': 'single', 'core:isSingleCore': true, 'core:url': 'http://127.0.0.1:3000' }), []);
    assert.deepEqual(check({ 'core:id': 'use1', 'core:isSingleCore': false, 'core:url': 'https://use1.pryv.me' }), []);
  });

  it('[CVCI2] refuses a core id outside the grammar', () => {
    for (const id of ['Use1', 'core_a', 'a/b', 'x.y']) {
      const problems = check({ 'core:id': id, 'core:isSingleCore': true });
      assert.equal(problems.length, 1, id);
      assert.deepEqual(problems[0].path, ['core', 'id']);
    }
  });

  it('[CVCI3] refuses an http, credential-bearing or path-carrying multi-core core.url', () => {
    for (const url of ['http://core-a.example.com', 'https://u:p@core-a.example.com', 'https://core-a.example.com/x', 'https://core-a.example.com/#f']) {
      const problems = check({ 'core:id': 'core-a', 'core:isSingleCore': false, 'core:url': url });
      assert.equal(problems.length, 1, url);
      assert.deepEqual(problems[0].path, ['core', 'url']);
    }
  });

  it('[CVCI4] http is accepted with cluster.allowInsecurePeerUrl (development and test clusters)', () => {
    assert.deepEqual(check({
      'core:id': 'core-a', 'core:isSingleCore': false, 'core:url': 'http://127.0.0.1:3001', 'cluster:allowInsecurePeerUrl': true
    }), []);
  });

  describe('the core-to-core credential (cluster.peerKey, cluster.peerAuth)', () => {
    const PEER_KEY = 'cvpk-peer-key-0123456789-abcdefghijkl';
    const ADMIN_KEY = 'cvpk-admin-key-0123456789-abcdefghijk';
    function checkPeer (values) {
      const problems = [];
      validation.checkPeerAuth({ get: (key) => values[key] }, problems);
      return problems;
    }

    it('[CV-PK1] a signing mode without cluster.peerKey refuses the boot; the default and a key alone do not', () => {
      assert.deepEqual(checkPeer({}), []);
      assert.deepEqual(checkPeer({ 'cluster:peerAuth': 'adminKey', 'cluster:peerKey': '' }), []);
      assert.deepEqual(checkPeer({ 'cluster:peerKey': PEER_KEY, 'auth:adminAccessKey': ADMIN_KEY }), []);
      for (const mode of ['signed', 'signed-only']) {
        assert.deepEqual(checkPeer({ 'cluster:peerAuth': mode, 'cluster:peerKey': PEER_KEY, 'auth:adminAccessKey': ADMIN_KEY }), [], mode);
        const problems = checkPeer({ 'cluster:peerAuth': mode, 'cluster:peerKey': '' });
        assert.equal(problems.length, 1, mode);
        assert.deepEqual(problems[0].path, ['cluster', 'peerKey']);
        assert.match(problems[0].message, /cluster.peerKey is not set: set the same random key on every core/);
      }
    });

    it('[CV-PK2] a cluster.peerKey equal to the admin key refuses the boot', () => {
      const problems = checkPeer({ 'cluster:peerKey': ADMIN_KEY, 'auth:adminAccessKey': ADMIN_KEY, 'cluster:peerAuth': 'signed' });
      assert.equal(problems.length, 1);
      assert.match(problems[0].message, /cluster.peerKey must differ from auth.adminAccessKey/);
    });

    it('[CV-PK3] an unknown cluster.peerAuth refuses the boot; a weak or placeholder key too', () => {
      const problems = checkPeer({ 'cluster:peerAuth': 'signed_only', 'cluster:peerKey': PEER_KEY });
      assert.equal(problems.length, 1);
      assert.deepEqual(problems[0].path, ['cluster', 'peerAuth']);
      assert.match(problems[0].message, /must be one of adminKey, signed, signed-only/);
      const secrets = (value) => {
        const out = [];
        validation.checkOptionalSecrets({ get: (key) => (key === 'cluster:peerKey' ? value : undefined) }, out);
        return out.filter((p) => p.payload.path === 'cluster:peerKey');
      };
      assert.deepEqual(secrets(''), [], 'empty: off');
      assert.deepEqual(secrets(PEER_KEY), []);
      assert.equal(secrets('REPLACE_ME').length, 1, 'placeholder');
      assert.equal(secrets(42).length, 1, 'not a string');
    });

    it('[CV-PK5] the problems carry no configured value, neither in the message nor in the payload (a key written as the mode)', () => {
      const problems = checkPeer({ 'cluster:peerAuth': PEER_KEY, 'cluster:peerKey': '' });
      assert.equal(problems.length, 1);
      assert.match(problems[0].message, /must be one of adminKey, signed, signed-only \(got a string\)/);
      assert.ok(!JSON.stringify(problems).includes(PEER_KEY), JSON.stringify(problems));
      assert.deepEqual(problems[0].payload, { path: 'cluster:peerAuth' });
    });

    it('[CV-PK6] a cluster.peerKey equal to auth.filesReadTokenSecret or to the rqlite password refuses the boot', () => {
      for (const other of ['auth:filesReadTokenSecret', 'storages:engines:rqlite:auth:password']) {
        const problems = checkPeer({ 'cluster:peerKey': PEER_KEY, 'auth:adminAccessKey': ADMIN_KEY, [other]: PEER_KEY });
        assert.equal(problems.length, 1, other);
        assert.match(problems[0].message, new RegExp('cluster.peerKey must differ from ' + other.replace(/:/g, '\\.')));
        assert.ok(!JSON.stringify(problems).includes(PEER_KEY));
      }
    });

    it('[CV-PK4] a multi-core node still sending the admin key is told so at boot', () => {
      const warns = (values) => validation.peerAuthWarnings({ get: (key) => values[key] });
      assert.equal(warns({ 'core:isSingleCore': false }).length, 1);
      assert.match(warns({ 'core:isSingleCore': false })[0], /cluster.peerAuth: adminKey/);
      assert.deepEqual(warns({ 'core:isSingleCore': false, 'cluster:peerAuth': 'signed', 'cluster:peerKey': PEER_KEY }), []);
      assert.deepEqual(warns({ 'core:isSingleCore': true }), []);
    });

    it('[RQAW1] an rqlite platform database without credentials is told so at boot; a password or another platform engine is not', () => {
      const warns = (values) => validation.rqliteAuthWarnings({ get: (key) => values[key] });
      const unset = warns({ 'storages:platform:engine': 'rqlite' });
      assert.equal(unset.length, 1);
      assert.match(unset[0], /storages\.engines\.rqlite\.auth\.password is not set/);
      assert.deepEqual(warns({ 'storages:platform:engine': 'rqlite', 'storages:engines:rqlite:auth': { password: '' } }).length, 1);
      assert.deepEqual(warns({ 'storages:platform:engine': 'rqlite', 'storages:engines:rqlite:auth': { password: PEER_KEY } }), []);
      assert.deepEqual(warns({ 'storages:platform:engine': 'postgresql' }), []);
      // A shape the boot refuses (checkRqliteAuth) is a problem, not this warning.
      assert.deepEqual(warns({ 'storages:platform:engine': 'rqlite', 'storages:engines:rqlite:auth': 'a-string' }), []);
      // Part of the boot's warnings.
      assert.ok(validation.collectWarnings({ get: (key) => ({ 'storages:platform:engine': 'rqlite' })[key] })
        .some((w) => /rqlite\.auth\.password is not set/.test(w)));
    });
  });
});
