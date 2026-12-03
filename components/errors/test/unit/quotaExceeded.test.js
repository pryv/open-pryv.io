/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const assert = require('node:assert');
const { factory, ErrorIds } = require('../../src/index.ts');

describe('[QTXE] errors.quotaExceeded', function () {
  it('[QTXE1] 403 quota-exceeded, with the quota and its limit and no figure of what is held', function () {
    for (const quota of ['events', 'attachmentBytes', 'accesses']) {
      const err = factory.quotaExceeded(quota, 42);
      assert.strictEqual(err.id, 'quota-exceeded');
      assert.strictEqual(err.id, ErrorIds.QuotaExceeded);
      assert.strictEqual(err.httpStatus, 403);
      assert.deepStrictEqual(err.data, { quota, limit: 42 });
      assert.match(err.message, /quota of 42 /);
      assert.strictEqual(err.httpHeaders, undefined);
    }
  });
});
