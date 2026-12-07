/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * [ORNI] No issuer derivable: the OAuth surface is skipped with one warning
 * that names every source the issuer is read from, not `service:api` alone.
 */

const assert = require('node:assert/strict');
const { registerRoutes } = require('../src/routes.ts');

describe('[ORNI] OAuth routes without an issuer', function () {
  it('[ORNI1] nothing mounted; the warning names oauth:issuer, dnsLess:publicUrl and service:api', () => {
    const mounted = [];
    const app = { get: (p) => mounted.push(p), post: (p) => mounted.push(p), use: (p) => mounted.push(p) };
    const warned = [];
    const orig = console.warn;
    console.warn = (...a) => warned.push(a.join(' '));
    try {
      registerRoutes(app, { config: { get: () => undefined } });
    } finally {
      console.warn = orig;
    }
    assert.deepEqual(mounted, []);
    assert.equal(warned.length, 1);
    assert.match(warned[0], /oauth:issuer, dnsLess:publicUrl, service:api/);
    assert.doesNotMatch(warned[0], /service:api not configured/);
  });
});
