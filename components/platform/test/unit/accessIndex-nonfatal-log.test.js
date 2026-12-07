/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

const assert = require('node:assert/strict');
const { getLogger } = require('@pryv/boiler');

const accessIndex = require('../../src/accessIndex.ts');
const { platform: platformSingleton } = require('../../src/index.ts');

/**
 * The access-creation hooks never reject; what they log names the real
 * cause: "platform unavailable" only when the platform could not be had, the
 * failing write's own error otherwise.
 */

function fakeHandle (failure) {
  return {
    hashFor: (_field, value) => value,
    piiModeIsHashed: false,
    async setPlatformKv () { throw new Error(failure); },
    async getPlatformKv () { return null; },
    async deletePlatformKv () {},
    async listPlatformKvKeys () { return []; },
    async listPlatformKvEntries () { return []; }
  };
}

describe('[AIXW] access-index hooks log the cause of a failure', () => {
  let warnings, loggerProto, originalWarn;

  beforeEach(() => {
    warnings = [];
    loggerProto = Object.getPrototypeOf(getLogger('aixw'));
    originalWarn = loggerProto.warn;
    loggerProto.warn = function (...args) {
      if (this.name === 'access-index') warnings.push(String(args[0]));
      return originalWarn.apply(this, args);
    };
  });

  afterEach(() => {
    loggerProto.warn = originalWarn;
    delete platformSingleton.init;
  });

  it('[AIXW1] a failing index write is logged with its error, not as the platform being unavailable', async () => {
    platformSingleton.init = async () => fakeHandle('aixw write refused');
    await accessIndex.reindexAccessNonFatal('aixw-user', { id: 'aixw-acc1', type: 'app' });
    assert.equal(warnings.length, 1, warnings.join('|'));
    assert.match(warnings[0], /could not index access aixw-acc1: aixw write refused/);
    assert.doesNotMatch(warnings[0], /platform unavailable/);
  });

  it('[AIXW2] a platform that cannot be had is logged as unavailable', async () => {
    platformSingleton.init = async () => { throw new Error('aixw no store'); };
    await accessIndex.reindexAccessNonFatal('aixw-user', { id: 'aixw-acc2', type: 'app' });
    assert.equal(warnings.length, 1, warnings.join('|'));
    assert.match(warnings[0], /platform unavailable, could not index access aixw-acc2: aixw no store/);
  });

  it('[AIXW3] a failing tombstone write is logged with its error, not as the platform being unavailable', async () => {
    platformSingleton.init = async () => fakeHandle('aixw tombstone refused');
    await accessIndex.tombstoneAccessesNonFatal('aixw-user', [{ id: 'aixw-acc3', type: 'app' }], 1);
    assert.equal(warnings.length, 1, warnings.join('|'));
    assert.match(warnings[0], /could not tombstone deleted access\(es\): aixw tombstone refused/);
    assert.doesNotMatch(warnings[0], /platform unavailable/);
  });
});
