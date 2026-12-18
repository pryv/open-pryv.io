/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * [PSSO1] the third-party sign-in keys of a core in the platform store: their
 * schemas, and the shared check (`describeSsoConfig`) against the boot's.
 */

const assert = require('node:assert/strict');
const pc = require('business/src/platformConfig/index.ts');
const { CORE_SCHEMA, earlyLocalCheck } = require('business/src/platformConfig/schema.ts');
const { describeSsoConfig, ssoConfigProblems } = require('sso/src/configCheck.ts');
const bootValidation = require('../../../../config/plugins/config-validation.js');

const CANARY = 'PSSO1-canary-4Rt8-' + 's'.repeat(12);
const provider = (extra = {}) => ({ issuer: 'https://idp.example.com', clientId: 'cid', clientSecret: CANARY, ...extra });

describe('[PSSO1] the sign-in keys of a core and their check', function () {
  it('[PSSO1] schemas: early restart keys, owner-only with a second factor; the providers a sealed secret of at most 10 closed entries', () => {
    for (const key of ['sso.enabled', 'sso.landingPageURL', 'sso.callbackBaseURL', 'sso.providers']) {
      const def = CORE_SCHEMA[key];
      assert.ok(def != null, key);
      assert.deepEqual([def.early, def.appliesAt, def.ownerOnly, def.stepUp, def.localCheck], [true, 'restart', true, true, earlyLocalCheck], key);
      assert.equal(typeof def.crossCheck, 'function', key);
    }
    assert.equal(pc.secretOf(CORE_SCHEMA['sso.providers']) != null, true);
    assert.deepEqual(pc.secretOf(CORE_SCHEMA['sso.providers']).boundTo, [], 'the issuer is sealed with its secret: no destination key');
    assert.equal(CORE_SCHEMA['sso.providers'].replaces, true);
    const ok = (key, value) => pc.valueErrors(key, value, 'core') == null;
    assert.ok(ok('sso.providers', { google: provider({ label: 'Google' }) }));
    assert.ok(!ok('sso.providers', { google: provider({ extra: 1 }) }), 'closed');
    assert.ok(!ok('sso.providers', { 'Bad Id': provider() }), 'id');
    assert.ok(!ok('sso.providers', { trailing_: provider() }), 'an id the boot refuses');
    assert.ok(!ok('sso.providers', { g: provider({ issuer: 'http://idp.example.com' }) }), 'https issuer');
    assert.ok(!ok('sso.providers', { g: provider({ issuer: 'https://user:pw@idp.example.com' }) }), 'no user-info');
    assert.ok(!ok('sso.providers', { g: provider({ clientSecret: '' }) }));
    assert.ok(!ok('sso.providers', { g: provider({ label: 'a\nb' }) }), 'no control character in a label');
    const eleven = Object.fromEntries(Array.from({ length: 11 }, (_, i) => ['p' + i, provider()]));
    assert.ok(!ok('sso.providers', eleven), 'at most 10');
    assert.ok(ok('sso.landingPageURL', '') && ok('sso.landingPageURL', 'https://app.example.com/sso'));
    assert.ok(!ok('sso.landingPageURL', 'https://app.example.com/sso#x'), 'no fragment');
    assert.ok(!ok('sso.callbackBaseURL', 'http://core.example.com'));
    const refused = pc.valueErrors('sso.providers', { g: provider({ clientSecret: 'x'.repeat(2000) + CANARY }) }, 'core');
    assert.deepEqual(pc.secretErrorPaths(CORE_SCHEMA['sso.providers'], refused).every((p) => !p.includes(CANARY)), true);
  });

  it('[PSSO1] the shared check reports what the boot refuses, on a table of configurations; no message quotes a provider\'s value', () => {
    const base = { 'sso:enabled': true, 'sso:stateKey': 'Qm7xT2pL9vR4wZ8nB3kH6yJ1cF5gD0sAe4Ru', 'sso:landingPageURL': 'https://app.example.com/sso', 'sharedSecrets:enabled': true };
    const table = [
      ['disabled', { 'sso:enabled': false, 'dns:active': true, 'sso:providers': { bad: {} } }, 0],
      ['valid', { ...base, 'sso:providers': { google: provider() } }, 0],
      ['dns', { ...base, 'dns:active': true, 'sso:providers': { google: provider() } }, 1],
      ['shared secrets off', { ...base, 'sharedSecrets:enabled': false }, 1],
      ['callback base http', { ...base, 'sso:callbackBaseURL': 'http://x.example.com' }, 1],
      ['landing fragment', { ...base, 'sso:landingPageURL': 'https://a.example.com/#x' }, 1],
      ['list', { ...base, 'sso:providers': [provider()] }, 1],
      ['bad id', { ...base, 'sso:providers': { 'Bad Id': provider() } }, 1],
      ['issuer http', { ...base, 'sso:providers': { g: provider({ issuer: 'http://' + CANARY + '.example.com' }) } }, 1],
      ['no client secret', { ...base, 'sso:providers': { g: provider({ clientSecret: '' }) } }, 1],
      ['no landing page', { ...base, 'sso:landingPageURL': '', 'sso:providers': { g: provider() } }, 1],
      ['no state key', { ...base, 'sso:stateKey': '', 'sso:providers': { g: provider() } }, 1]
    ];
    for (const [name, map, expected] of table) {
      const reader = { get: (k) => map[k] };
      const shared = describeSsoConfig(reader);
      assert.equal(shared.length, expected, name + ': ' + JSON.stringify(shared));
      // The boot: its structural check and its requirements of the sso paths.
      const boot = [];
      bootValidation.checkSsoConfig(reader, boot);
      bootValidation.checkRequiredWhen(reader, boot);
      const bootSso = boot.filter((p) => p.path?.[0] === 'sso');
      assert.equal(bootSso.length, expected, name + ' (boot): ' + JSON.stringify(bootSso));
      assert.deepEqual(ssoConfigProblems(reader).map((p) => p.message), bootSso.filter((p) => p.payload?.path == null).map((p) => p.message), name);
      assert.ok(!JSON.stringify([shared, bootSso]).includes(CANARY), name + ': no value of a provider quoted');
    }
  });
});
