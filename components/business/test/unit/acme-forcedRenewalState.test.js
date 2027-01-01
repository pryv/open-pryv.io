/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * [FRST] The state row of the forced renewal (`forcedRenewalState.ts`): the
 * error kept short and printable, the row read back (null when absent or not
 * a state), a row still running past 20 minutes read as stale.
 */

const assert = require('node:assert/strict');
const {
  FORCED_RENEWAL_ROW, STALE_AFTER_MS, MAX_ERROR_LENGTH, boundedError, parse, readForcedRenewal, writeForcedRenewal
} = require('../../src/acme/forcedRenewalState.ts');

function fakeKv () {
  const rows = new Map();
  return {
    rows,
    getPlatformKv: async (k) => rows.get(k) ?? null,
    setPlatformKv: async (k, v) => { rows.set(k, v); }
  };
}

const T0 = Date.UTC(2027, 0, 1, 12, 0, 0);
const base = { running: true, startedAt: T0, endedAt: null, ok: null, error: null, core: 'core-a' };

describe('[FRST] forced renewal state row', () => {
  it('[FRST1] an ACME error is reduced to one short printable line: no stack, URLs to their host, no e-mail, no long token', () => {
    const err = new Error('urn:ietf:params:acme:error:unauthorized: Incorrect TXT record "Q2hhbGxlbmdlVmFsdWVUaGF0SXNMb25nRW5vdWdoX3RvX2JlX2FfdG9rZW4" found at _acme-challenge.ex.com; ' +
      'account https://acme-v02.api.letsencrypt.org/acme/acct/123456789 contact ops@ex.com\n    at Object.<anonymous> (/app/node_modules/acme-client/src/auto.js:121:17)');
    const out = boundedError(err);
    assert.equal(out, 'urn:ietf:params:acme:error:unauthorized: Incorrect TXT record "<redacted>" found at _acme-challenge.ex.com; account <acme-v02.api.letsencrypt.org> contact <email>');
    assert.ok(!out.includes('auto.js') && !out.includes('123456789') && !out.includes('ops@'));
    const long = boundedError(new Error('x '.repeat(400) + 'é\u0007'));
    assert.ok(long.length <= MAX_ERROR_LENGTH && long.endsWith('...'));
    assert.match(boundedError(new Error('tab\tand\u0000control é')), /^tab and control$/);
    assert.equal(boundedError({ some: 'object' }), 'unknown error');
    assert.equal(boundedError(new Error('')), 'unknown error');
    assert.equal(boundedError('plain string'), 'plain string');
    // An absolute path keeps its last part only (a host install's tlsDir names the OS user).
    assert.equal(boundedError(new Error("EACCES: permission denied, open '/home/someone/pryv/var-pryv/tls/privkey.pem'")),
      "EACCES: permission denied, open '<path>/privkey.pem'");
    assert.equal(boundedError('acme-v02.api.letsencrypt.org/acme/acct/123 and 1/2'), 'acme-v02.api.letsencrypt.org/acme/acct/123 and 1/2', 'a URL without its scheme, a fraction: as they are');
  });

  it('[FRST5] a first line of 1 MB (a store or proxy body put into a message) is cut before the replacements: bounded, and at once', () => {
    for (const line of ['a'.repeat(1_000_000), 'a@'.repeat(500_000), 'x:/'.repeat(350_000), 'é'.repeat(1_000_000)]) {
      const t0 = Date.now();
      const out = boundedError(new Error(line + '\nstack'));
      assert.ok(Date.now() - t0 < 500, `bounded time (${Date.now() - t0} ms)`);
      assert.ok(out.length <= MAX_ERROR_LENGTH, `bounded length (${out.length})`);
    }
  });

  it('[FRST6] a raw row (not written through writeForcedRenewal) is bounded at the read: error, core', async () => {
    const kv = fakeKv();
    kv.rows.set(FORCED_RENEWAL_ROW, JSON.stringify({ ...base, running: false, endedAt: T0 + 1, ok: false, error: 'see https://ca.example/acme/acct/1\n    at stack (/app/x.js:1:1)', core: 'c'.repeat(65) }));
    assert.deepEqual(await readForcedRenewal(kv, { now: T0 + 2 }), { ...base, running: false, endedAt: T0 + 1, ok: false, error: 'see <ca.example>', core: null });
    kv.rows.set(FORCED_RENEWAL_ROW, JSON.stringify({ ...base, core: 'core\u0007a' }));
    assert.equal((await readForcedRenewal(kv, { now: T0 + 2 })).core, null, 'not printable: null');
    kv.rows.set(FORCED_RENEWAL_ROW, JSON.stringify({ ...base, core: 'c'.repeat(64) }));
    assert.equal((await readForcedRenewal(kv, { now: T0 + 2 })).core, 'c'.repeat(64), '64 kept');
  });

  it('[FRST2] absent row: null (no forced renewal ever ran); a row that is not a state: null too', async () => {
    const kv = fakeKv();
    assert.equal(await readForcedRenewal(kv, { now: T0 }), null);
    for (const raw of ['not json', '[]', 'null', JSON.stringify({ ...base, running: 'yes' }), JSON.stringify({ ...base, ok: 1 }), JSON.stringify({ ...base, core: 7 }),
      JSON.stringify({ ...base, startedAt: null })]) {
      assert.equal(parse(raw), null, raw);
    }
    assert.equal(await readForcedRenewal({}, { now: T0 }), null, 'a store without the key-value methods');
  });

  it('[FRST3] written then read back as written, the error bounded at the write', async () => {
    const kv = fakeKv();
    await writeForcedRenewal(kv, base);
    assert.deepEqual(await readForcedRenewal(kv, { now: T0 + 1000 }), base);
    const failed = { running: false, startedAt: T0, endedAt: T0 + 60_000, ok: false, error: 'see https://ca.example/acme/order/42\nstack', core: 'core-a' };
    await writeForcedRenewal(kv, failed);
    assert.deepEqual(JSON.parse(kv.rows.get(FORCED_RENEWAL_ROW)).error, 'see <ca.example>', 'stored bounded');
    assert.deepEqual(await readForcedRenewal(kv, { now: T0 + 3 * STALE_AFTER_MS }), { ...failed, error: 'see <ca.example>' }, 'an ended row never goes stale');
  });

  it('[FRST4] a row still running past 20 minutes reads as ended, ok false, error stale (endedAt null); before that, running', async () => {
    const kv = fakeKv();
    await writeForcedRenewal(kv, base);
    assert.equal((await readForcedRenewal(kv, { now: T0 + STALE_AFTER_MS })).running, true, 'at the bound: still running');
    assert.deepEqual(await readForcedRenewal(kv, { now: T0 + STALE_AFTER_MS + 1 }), { ...base, running: false, endedAt: null, ok: false, error: 'stale' });
    assert.equal(JSON.parse(kv.rows.get(FORCED_RENEWAL_ROW)).running, true, 'a read never rewrites the row');
  });
});
