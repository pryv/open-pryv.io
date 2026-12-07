/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * resolveUserCore with an injected platform: which accounts are remote, and
 * which core addresses are refused as unusable.
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const assert = require('node:assert');
const { resolveUserCore, usableCoreUrlOf } = require('../../../src/routes/reg/userCore.ts');

const OWN_URL = 'https://core-a.example.com/';

/** A two-core platform where this core is core-a; `urls` gives each core's url. */
function platformWith (urls) {
  return {
    isSingleCore: false,
    coreId: 'core-a',
    getUserCore: async (username) => username === 'remote-user' ? 'core-b' : 'core-a',
    coreIdToUrl: (id) => urls[id] ?? OWN_URL
  };
}

describe('[UCRS] resolveUserCore', function () {
  it('[UCRS1] another core whose url resolves to this core\'s own url is unavailable, not remote; a usable url is remote', async function () {
    for (const bad of [OWN_URL, '', 'null/']) {
      const platform = platformWith({ 'core-a': OWN_URL, 'core-b': bad });
      const outcome = await resolveUserCore('remote-user', { platform });
      assert.strictEqual(outcome.kind, 'unavailable', JSON.stringify({ bad, outcome }));
      assert.strictEqual(outcome.reason, 'core-unresolvable');
      assert.strictEqual(usableCoreUrlOf(platform, 'core-b'), null);
    }
    const platform = platformWith({ 'core-a': OWN_URL, 'core-b': 'https://core-b.example.com/' });
    assert.deepStrictEqual(await resolveUserCore('remote-user', { platform }), { kind: 'remote', coreUrl: 'https://core-b.example.com/' });
    assert.deepStrictEqual(await resolveUserCore('local-user', { platform }), { kind: 'local' });
    // This core's own url is usable for this core itself.
    assert.strictEqual(usableCoreUrlOf(platform, 'core-a'), OWN_URL);
  });
});
