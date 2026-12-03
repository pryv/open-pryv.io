/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const assert = require('node:assert');

const { isCodeShaped, normalizeVerifyCode, formatVerifyCode } = require('../../src/emails/verificationCode.ts');

describe('[VCU] email verification code: shape and normalization', function () {
  it('[VCU01] a short value is a code, a link token is not; the code keeps its 8 symbols', function () {
    const token = 'a'.repeat(43);
    const cases = [
      // [raw, isCodeShaped, normalizeVerifyCode]
      [token, false, null],
      ['ABCDEFGHJKLMNPQRS', false, null],
      ['K7QM-2XRD', true, 'K7QM2XRD'],
      [' k7qm 2xrd ', true, 'K7QM2XRD'],
      ['K7QM-2XR', true, null],
      ['K7QM-2XRD0O1I', true, 'K7QM2XRD'],
      ['', true, null]
    ];
    for (const [raw, shaped, normalized] of cases) {
      assert.strictEqual(isCodeShaped(raw), shaped, JSON.stringify(raw));
      assert.strictEqual(normalizeVerifyCode(raw), normalized, JSON.stringify(raw));
    }
    assert.strictEqual(isCodeShaped(undefined), false);
    assert.strictEqual(formatVerifyCode('K7QM2XRD'), 'K7QM-2XRD');
  });
});
