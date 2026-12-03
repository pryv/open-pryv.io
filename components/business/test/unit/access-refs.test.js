/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * Access references: `<base>` or `<base>:<serial>`, the serial in the one form
 * the API writes it.
 */

const assert = require('node:assert/strict');
const { parseAccessRef, serializeAccessRef, accessBaseId } = require('../../src/accesses/refs.ts');

describe('[ACRF] access references', function () {
  it('[ACRF1] a bare id and a serial are read, and written back the same', function () {
    for (const [ref, parsed] of [
      ['ck1', { base: 'ck1', serial: null }],
      ['ck1:1', { base: 'ck1', serial: 1 }],
      ['ck1:120', { base: 'ck1', serial: 120 }],
    ]) {
      assert.deepEqual(parseAccessRef(ref), parsed);
      assert.equal(serializeAccessRef(parsed), ref);
      assert.equal(accessBaseId(ref), 'ck1');
    }
  });

  it('[ACRF2] anything else is no reference', function () {
    for (const ref of [
      '', ':', ':1', 'ck1:', 'ck1:0', 'ck1:-1', 'ck1:+1', 'ck1:01', 'ck1: 1', 'ck1:1 ', 'ck1:1\n', 'ck1:1e0', 'ck1:0x1',
      'ck1:1.0', 'ck1:x', 'ck1:1:2', 'ck1:99999999999999999999', null, undefined, 1, {}, ['ck1'],
    ]) {
      assert.throws(() => parseAccessRef(ref), undefined, JSON.stringify(ref));
      assert.equal(accessBaseId(ref), null, JSON.stringify(ref));
    }
  });
});
