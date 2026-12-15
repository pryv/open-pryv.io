/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * Boot check of the service URLs a registration answer needs: set, or
 * derivable from this core's public URL (they are not platform-store keys).
 */

const assert = require('node:assert/strict');
const { checkDerivedServiceUrls } = require('../../../config/plugins/config-validation.js');

function fakeConfig (map) {
  return { get: (key) => map[key] };
}

describe('[DLSV] config-validation: service URLs that cannot be derived', () => {
  const URLS = { api: 'https://b.example.com/{username}/', register: 'https://b.example.com/reg/', access: 'https://b.example.com/reg/access/' };

  it('[DLSV1] refused when nothing supplies them: no public URL and no service.* value; dns.domain with dnsLess active and no URL derives nothing', () => {
    for (const map of [
      { service: { name: 'x' } },
      { service: { name: 'x' }, 'dns:domain': 'mc.example.com', 'dnsLess:isActive': true },
      { service: { name: 'x' }, 'dnsLess:isActive': false, 'dnsLess:publicUrl': 'https://single.example.com/' }
    ]) {
      const problems = [];
      checkDerivedServiceUrls(fakeConfig(map), problems);
      assert.equal(problems.length, 1, JSON.stringify(map));
      assert.match(problems[0].message, /cannot be derived: this core has no public URL/);
      assert.doesNotMatch(problems[0].message, /platform store/);
      assert.deepEqual(problems[0].payload.missing, ['api', 'register', 'access']);
    }
    const partial = [];
    checkDerivedServiceUrls(fakeConfig({ service: { api: URLS.api } }), partial);
    assert.deepEqual(partial[0].payload.missing, ['register', 'access']);
  });

  it('[DLSV2] not refused when set, or when a public URL derives them (the master: the workers derive)', () => {
    for (const map of [
      { service: URLS },
      // core.url as core-identity leaves it: explicit, or https://<id>.<domain> with dnsLess off
      { service: {}, 'core:url': 'https://b.example.com' },
      { service: {}, 'dnsLess:isActive': true, 'dnsLess:publicUrl': 'https://single.example.com/' }
    ]) {
      const ok = [];
      checkDerivedServiceUrls(fakeConfig(map), ok);
      assert.deepEqual(ok, [], JSON.stringify(map));
    }
  });
});
