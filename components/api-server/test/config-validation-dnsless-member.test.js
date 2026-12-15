/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * Boot check of the service URLs a registration answer needs: set, derivable
 * from a public URL, or (deferred) held by the platform store.
 */

const assert = require('node:assert/strict');
const { checkDerivedServiceUrls } = require('../../../config/plugins/config-validation.js');

function fakeConfig (map) {
  return { get: (key) => map[key] };
}

describe('[DLSV] config-validation: service URLs that cannot be derived', () => {
  const URLS = { api: 'https://b.example.com/{username}/', register: 'https://b.example.com/reg/', access: 'https://b.example.com/reg/access/' };

  it('[DLSV1] refused when nothing can supply them: no public URL, no service.* value, no store', () => {
    for (const defer of [null, () => false]) {
      const problems = [];
      checkDerivedServiceUrls(fakeConfig({ service: { name: 'x' } }), problems, defer);
      assert.equal(problems.length, 1);
      assert.match(problems[0].message, /cannot be derived: this core has no public URL/);
      assert.deepEqual(problems[0].payload.missing, ['api', 'register', 'access']);
    }
  });

  it('[DLSV2] not refused when set, when a public URL derives them (the master: the workers derive), or deferred when the store may hold them', () => {
    for (const map of [
      { service: URLS },
      { service: {}, 'core:url': 'https://b.example.com' },
      { service: {}, 'dnsLess:publicUrl': 'https://single.example.com/' },
      { service: {}, 'dns:domain': 'mc.example.com' }
    ]) {
      const ok = [];
      checkDerivedServiceUrls(fakeConfig(map), ok);
      assert.deepEqual(ok, [], JSON.stringify(map));
    }
    const deferred = [];
    const problems = [];
    checkDerivedServiceUrls(fakeConfig({ service: { api: URLS.api } }), problems,
      (key, message, recheck) => { deferred.push({ key, recheck }); return true; });
    assert.deepEqual(problems, [], 'deferred, not refused');
    assert.deepEqual(deferred.map((d) => d.key), ['service.register', 'service.access']);
    // Once the store is loaded: still refused without the values, fine with them.
    assert.match(deferred[0].recheck(fakeConfig({ service: { api: URLS.api } })), /cannot be derived/);
    assert.equal(deferred[0].recheck(fakeConfig({ service: URLS })), null);
  });
});
