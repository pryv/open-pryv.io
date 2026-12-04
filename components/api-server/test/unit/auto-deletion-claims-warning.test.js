/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const assert = require('node:assert');
const { warnsAtFailedClaims } = require('../../src/methods/accountAutoDeletion.ts');

describe('[ADCW] failed claims of a transfer: when a warning is logged', function () {
  it('[ADCW1] at 10, then at 100, 1000 and every power of ten; never in between', function () {
    for (const count of [10, 100, 1000, 10000]) assert.strictEqual(warnsAtFailedClaims(count), true, String(count));
    for (const count of [0, 1, 9, 11, 50, 99, 101, 999, 1001]) assert.strictEqual(warnsAtFailedClaims(count), false, String(count));
  });
});
