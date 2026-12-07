/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const assert = require('node:assert');
const { lastForwardedValue } = require('../../src/clientIp.ts');

// X-Forwarded-Host / -Proto from a trusted proxy: the value that proxy wrote,
// the last one; a value the client sent ahead of it is never read.
describe('[XFHR] last entry of a forwarding header', function () {
  it('[XFHR1] the last entry of a list, trimmed; a single value as is', function () {
    assert.strictEqual(lastForwardedValue('client.example, edge.example'), 'edge.example');
    assert.strictEqual(lastForwardedValue('http,https '), 'https');
    assert.strictEqual(lastForwardedValue('edge.example'), 'edge.example');
  });

  it('[XFHR2] repeated headers read as one list', function () {
    assert.strictEqual(lastForwardedValue(['client.example', 'edge.example']), 'edge.example');
  });

  it('[XFHR3] nothing usable: null', function () {
    for (const raw of [undefined, null, '', ' ', 'a.example, ', 3]) {
      assert.strictEqual(lastForwardedValue(raw), null, JSON.stringify(raw));
    }
  });
});
