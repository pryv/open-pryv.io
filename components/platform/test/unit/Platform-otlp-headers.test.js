/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

const assert = require('node:assert/strict');

const { Platform } = require('../../src/Platform.ts');
const otlp = require('business/src/observability/otlpHeaders.ts');

const ROOT = 'psoh-key-root-0123456789abcdef0123456789';
const OTHER_ROOT = 'psoh-other-root-0123456789abcdef01234567';
const CANARY = 'PSOH1-canary-Wq7z-' + 'h'.repeat(12);

/** A platform on an in-memory store holding the observability rows only. */
function platformWith (values, rows = new Map()) {
  const all = { 'core:id': 'core-a', 'auth:filesReadTokenSecret': 'a-files-read-token-secret-0123456789', 'integrity:algorithm': 'sha256', ...values };
  const db = {
    async setObservabilityValue (key, value) { rows.set(key, value); },
    async deleteObservabilityValue (key) { rows.delete(key); },
    async getObservabilityValue (key) { return rows.has(key) ? rows.get(key) : null; },
    async getAllObservabilityValues () { return [...rows].map(([key, value]) => ({ key, value })); }
  };
  const platform = new Platform();
  platform._setDependenciesForTests(db, null, { get: (key) => all[key] });
  return { platform, rows, db };
}

/** Captures the warnings of every logger of the process. */
function captureWarnings () {
  const seen = [];
  const { getLogger } = require('@pryv/boiler');
  const proto = Object.getPrototypeOf(getLogger('psoh-capture'));
  const original = proto.warn;
  proto.warn = function (...args) { seen.push(args.map(String).join(' ')); return original.apply(this, args); };
  return { seen, restore: () => { proto.warn = original; } };
}

/**
 * [PSOH1] the OTLP headers bound to the endpoint they were entered for (the
 * v2 envelope), the earlier unbound form still read, and the re-seal under a
 * new key root.
 */
describe('[PSOH1] the OTLP headers bound to their endpoint', () => {
  const headers = { 'x-api-key': 'k-' + CANARY };

  it('[PSOH1] a bound row applies where the endpoint in effect is the one it was entered for; never elsewhere (a stored endpoint changed, a file endpoint); the earlier form still applies, unbound', async () => {
    const { platform, rows } = platformWith({ 'auth:keyRoot': ROOT });
    rows.set('otlp-endpoint', JSON.stringify('https://a.example.com'));
    await platform.setObservabilityHeaders(headers, 'https://a.example.com/');
    assert.ok(!rows.get('otlp-headers').includes(CANARY), 'sealed');
    let r = await platform.getObservabilityResolution();
    assert.deepEqual(r.values.otlp.headers, headers);
    assert.deepEqual({ ...r.storedHeaders, fingerprint: undefined }, { set: true, count: 1, fingerprint: undefined, bound: true, endpointMatches: true, opens: true });
    assert.match(r.storedHeaders.fingerprint, /^[0-9a-f]{8}$/);
    const opened = otlp.openHeaders(otlp.headersKey(ROOT), rows.get('otlp-headers'));
    assert.deepEqual(opened, { form: 'v2', headers, endpoint: 'https://a.example.com' }, 'the trailing / dropped');
    // The stored endpoint changed behind the API: no stored header sent, one warning.
    const { seen, restore } = captureWarnings();
    try {
      rows.set('otlp-endpoint', JSON.stringify('https://b.example.com'));
      r = await platform.getObservabilityResolution();
      assert.deepEqual(r.values.otlp.headers, {});
      assert.equal(r.storedHeaders.endpointMatches, false);
      await platform.getObservabilityResolution();
      assert.equal(seen.filter((l) => /entered for another endpoint/.test(l)).length, 1, 'warned once');
      // A file endpoint other than the stored one: not sent either.
      rows.set('otlp-endpoint', JSON.stringify('https://a.example.com'));
      const local = platformWith({ 'auth:keyRoot': ROOT, observability: { otlp: { endpoint: 'https://c.example.com' } } }, rows).platform;
      assert.deepEqual((await local.getObservabilityResolution()).values.otlp.headers, {});
      assert.ok(!seen.join('\n').includes(CANARY) && !seen.join('\n').includes('x-api-key'));
    } finally {
      restore();
    }
    // The earlier form (an earlier release's set-header): read, unbound.
    const { platform: legacy, rows: legacyRows } = platformWith({ 'auth:keyRoot': ROOT });
    await legacy.setObservabilityValue('otlp-headers', JSON.stringify(headers));
    legacyRows.set('otlp-endpoint', JSON.stringify('https://anywhere.example.com'));
    const lr = await legacy.getObservabilityResolution();
    assert.deepEqual(lr.values.otlp.headers, headers);
    assert.deepEqual([lr.storedHeaders.bound, lr.storedHeaders.endpointMatches], [false, null]);
    // A row of another root: not opened, nothing sent.
    const other = platformWith({ 'auth:keyRoot': OTHER_ROOT }, rows).platform;
    const or = await other.getObservabilityResolution();
    assert.deepEqual([or.values.otlp.headers, or.storedHeaders.opens], [{}, false]);
    // An empty map removes the row.
    await platform.setObservabilityHeaders({}, null);
    assert.equal(rows.has('otlp-headers'), false);
  });

  it('[PSOH1] the re-seal under a new key root keeps the form (v2 bound to its endpoint, v1 unbound); current, unopened and missing rows are told apart', async () => {
    for (const write of [
      async (p) => await p.setObservabilityHeaders(headers, 'https://a.example.com'),
      async (p) => await p.setObservabilityValue('otlp-headers', JSON.stringify(headers))
    ]) {
      const { platform, rows, db } = platformWith({ 'auth:keyRoot': OTHER_ROOT });
      await write(platform);
      const before = rows.get('otlp-headers');
      const form = otlp.openHeaders(otlp.headersKey(OTHER_ROOT), before).form;
      assert.equal(await otlp.resealOtlpHeadersRow(db, OTHER_ROOT, ROOT, { dryRun: true }), 'resealed');
      assert.equal(rows.get('otlp-headers'), before, 'a dry run writes nothing');
      assert.equal(await otlp.resealOtlpHeadersRow(db, OTHER_ROOT, ROOT), 'resealed');
      const opened = otlp.openHeaders(otlp.headersKey(ROOT), rows.get('otlp-headers'));
      assert.equal(opened.form, form);
      assert.deepEqual(opened.headers, headers);
      if (form === 'v2') assert.equal(opened.endpoint, 'https://a.example.com');
      assert.equal(otlp.openHeaders(otlp.headersKey(OTHER_ROOT), rows.get('otlp-headers')), null, 'no longer under the former root');
      assert.equal(await otlp.resealOtlpHeadersRow(db, OTHER_ROOT, ROOT), 'current');
      assert.equal(await otlp.resealOtlpHeadersRow(db, 'psoh-third-root-0123456789abcdef0123456', 'psoh-fourth-root-0123456789abcdef012345'), 'unopened');
    }
    assert.equal(await otlp.resealOtlpHeadersRow(platformWith({}).db, OTHER_ROOT, ROOT), 'none');
  });
});
