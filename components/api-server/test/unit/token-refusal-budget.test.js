/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const assert = require('node:assert');

/**
 * [TKRB] the bound on the records of refused script tokens: one per token id
 * and reason per window, the next one counting the refusals left out; a
 * window of 0 records every refusal; past the tracked pairs, a new pair is
 * not recorded until windows expire.
 */

describe('[TKRB] script token refusal records, bounded', function () {
  const { createRefusalBudget } = require('api-server/src/routes/tokenRefusalBudget.ts');

  it('[TKRB1] one record per pair and window; the next carries the count left out; pairs are apart', () => {
    const b = createRefusalBudget({ windowMs: () => 1000, maxKeys: 10 });
    assert.deepStrictEqual(b.take('t1/revoked', 0), { record: true, suppressed: 0 });
    for (let i = 1; i <= 5; i++) assert.deepStrictEqual(b.take('t1/revoked', i * 100), { record: false, suppressed: 0 });
    assert.deepStrictEqual(b.take('t1/route', 600), { record: true, suppressed: 0 }, 'another reason');
    assert.deepStrictEqual(b.take('t2/revoked', 600), { record: true, suppressed: 0 }, 'another token');
    assert.deepStrictEqual(b.take('t1/revoked', 1000), { record: true, suppressed: 5 }, 'the window is over');
    assert.deepStrictEqual(b.take('t1/revoked', 1500), { record: false, suppressed: 0 });
    assert.deepStrictEqual(b.take('t1/revoked', 5000), { record: true, suppressed: 1 });
  });

  it('[TKRB2] a window of 0 records every refusal and tracks nothing; a full table records no new pair until a window ends', () => {
    const zero = createRefusalBudget({ windowMs: () => 0, maxKeys: 2 });
    for (let i = 0; i < 5; i++) assert.deepStrictEqual(zero.take('t/x', i), { record: true, suppressed: 0 });
    assert.strictEqual(zero.size(), 0);
    const full = createRefusalBudget({ windowMs: () => 1000, maxKeys: 2 });
    assert.strictEqual(full.take('a', 0).record, true);
    assert.strictEqual(full.take('b', 0).record, true);
    assert.strictEqual(full.take('c', 10).record, false, 'no room');
    assert.strictEqual(full.size(), 2);
    assert.strictEqual(full.take('c', 1000).record, true, 'room once the windows ended');
  });
});
