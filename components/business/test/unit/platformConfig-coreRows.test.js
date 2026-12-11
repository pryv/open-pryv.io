/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * [PCC] the platform store's rows of one core (`core-config/<coreId>/<key>`)
 * and the three store scopes of the configuration: what "local" means once a
 * value may come from this core's rows, the platform rows or a cached copy.
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Config, PLATFORM_STORE_SCOPE, CORE_STORE_SCOPE, STORE_CACHE_SCOPE } = require('@pryv/boiler/src/config.ts');
const pc = require('business/src/platformConfig/index.ts');

const noop = () => {};
const logging = { getLogger: () => ({ debug: noop, warn: noop, info: noop, error: noop }), initLoggerWithConfig: noop };

describe('[PCC] per-core rows and the store scopes', function () {
  let dir;
  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pcc-'));
    fs.writeFileSync(path.join(dir, 'default-config.yml'), 'http:\n  port: 3000\nauth:\n  passwordComplexityMinLength: 0\n');
  });
  after(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  /** A boiler configuration whose operator's layer (`override-file`) holds `local`. */
  function boilerConfig (local) {
    fs.writeFileSync(path.join(dir, 'override-config.yml'), JSON.stringify(local ?? {}));
    return new Config().initSync({ baseConfigDir: dir }, logging);
  }

  it('[PCC1] "local" leaves out the three store scopes: the operator\'s floor, the seed candidate and the event types source', () => {
    for (const scope of [CORE_STORE_SCOPE, PLATFORM_STORE_SCOPE, STORE_CACHE_SCOPE]) {
      const c = boilerConfig({});
      c.replaceScopeConfig(scope, { auth: { passwordComplexityMinLength: 12 }, service: { name: 'Stored', eventTypes: 'https://store.example.com/t.json' } });
      // A value of a store scope is no floor of this core, and nothing to take over.
      assert.equal(pc.operatorLocal(c, 'auth:passwordComplexityMinLength'), undefined, scope);
      assert.deepEqual(pc.seedCandidate(c, 'service.name'), { skip: 'no local value' }, scope);
      // A value of any store scope is guarded.
      assert.deepEqual(pc.eventTypesSources(c), [{ url: 'https://store.example.com/t.json', guarded: true }], scope);
    }
    const files = boilerConfig({ auth: { passwordComplexityMinLength: 10 }, service: { name: 'Files' } });
    files.replaceScopeConfig(STORE_CACHE_SCOPE, { auth: { passwordComplexityMinLength: 4 }, service: { name: 'Cached' } });
    assert.equal(pc.operatorLocal(files, 'auth:passwordComplexityMinLength'), 10, 'the files, not the cache');
    assert.deepEqual(pc.seedCandidate(files, 'service.name'), { value: 'Files' });
  });
});
