/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
/* global assert */

/**
 * [FSZU] The measuring and the rules of the field size limits (unit level):
 * sizes are the UTF-8 bytes of the JSON, measuring stops at the limit, and an
 * update is refused only when it makes a field over the limit larger.
 */

const { ACCOUNT_LIMIT_DEFAULTS, readAccountLimits } = require('business/src/limits/accountLimits.ts');
const limitsHelper = require('../src/methods/helpers/accountLimits.ts');
const { jsonBytes, jsonBytesOver, capRefusal, fieldRefusal, permissionsRefusal, attachmentsRefusal, mergedMap } = limitsHelper;

describe('[FSZU] field size limits: measuring and rules', function () {
  const corpus = [
    null, true, false, 0, -0, 1.5, 1e21, -12, '', 'plain', 'quote " and \\ back', 'tab\tnew\nline\u0000', 'é', '日本語', '😀', '\ud800', 'a\udc00b',
    [], {}, [null], [[], [[]]], [1, 'two', { three: [3] }], { a: undefined, b: 1, c: () => {} }, [undefined, () => {}],
    { 'clé "x"': { '': [] }, é: 'ü' }, JSON.parse('{"__proto__":{"x":1},"y":"z"}'), new Date(0), { d: new Date(0) },
    { nested: { deep: { deeper: [1, [2, [3, { x: null }]]] } } }, Array.from({ length: 50 }, (_, i) => ({ i, s: 'v' + i }))
  ];

  it('[FSZU1] jsonBytes is the byte length of JSON.stringify', () => {
    for (const value of corpus) {
      assert.strictEqual(jsonBytes(value), Buffer.byteLength(JSON.stringify(value)), JSON.stringify(value));
    }
    assert.strictEqual(jsonBytes(undefined), 0);
  });

  it('[FSZU2] jsonBytesOver is exact at the limit', () => {
    for (const value of corpus) {
      const size = Buffer.byteLength(JSON.stringify(value));
      assert.strictEqual(jsonBytesOver(value, size), false, 'at ' + JSON.stringify(value));
      assert.strictEqual(jsonBytesOver(value, size - 1), true, 'above ' + JSON.stringify(value));
    }
  });

  it('[FSZU3] measuring stops once past the limit, and does not recurse', () => {
    let reads = 0;
    const items = new Proxy(Array.from({ length: 5000 }, () => 'x'.repeat(10)), {
      get (target, property) {
        if (/^\d+$/.test(String(property))) reads++;
        return target[property];
      }
    });
    assert.strictEqual(jsonBytesOver(items, 10000), true);
    assert.ok(reads < 1000, reads + ' items read');
    reads = 0;
    assert.strictEqual(jsonBytesOver(items, 100000), false);
    assert.strictEqual(reads, 5000);
    let deep = [];
    for (let i = 0; i < 200000; i++) deep = [deep];
    assert.strictEqual(jsonBytes(deep), 400002);
    // a string longer than what is left is not serialized
    const stringify = JSON.stringify;
    let serialized = 0;
    JSON.stringify = (value) => { serialized++; return stringify(value); };
    try {
      assert.strictEqual(jsonBytesOver('x'.repeat(5000), 4000), true);
    } finally {
      JSON.stringify = stringify;
    }
    assert.strictEqual(serialized, 0);
  });

  it('[FSZU4] the limits read: defaults, 0 = off, an invalid value gives the default', () => {
    assert.deepStrictEqual(readAccountLimits(() => undefined), { ...ACCOUNT_LIMIT_DEFAULTS });
    const values = { 'limits:account:maxEvents': 5, 'limits:fields:maxClientDataBytes': 0, 'limits:accesses:maxPermissions': -1, 'limits:events:maxContentBytes': '12' };
    const limits = readAccountLimits((key) => values[key]);
    assert.strictEqual(limits.maxEvents, 5);
    assert.strictEqual(limits.maxClientDataBytes, 0);
    assert.strictEqual(limits.maxPermissions, 1000);
    assert.strictEqual(limits.maxContentBytes, 10485760);
    assert.strictEqual(limits.maxAccesses, 0);
  });

  it('[FSZU5] capRefusal: over the limit and larger than what is stored', () => {
    assert.strictEqual(capRefusal(10, 0, 10), false, 'fits');
    assert.strictEqual(capRefusal(10, 0, 11), true, 'a creation over');
    assert.strictEqual(capRefusal(10, 20, 20), false, 'kept as it is');
    assert.strictEqual(capRefusal(10, 20, 15), false, 'made smaller');
    assert.strictEqual(capRefusal(10, 20, 21), true, 'made larger');
    assert.strictEqual(capRefusal(0, 0, 1e9), false, 'off');
  });

  it('[FSZU6] fieldRefusal: bytes of the JSON, of the text for a description', () => {
    const limits = { ...ACCOUNT_LIMIT_DEFAULTS, maxContentBytes: 6, maxDescriptionBytes: 4 };
    assert.strictEqual(fieldRefusal(limits, 'content', 'éé'), null, '4 bytes and the quotes');
    const refused = fieldRefusal(limits, 'content', 'ééa');
    assert.strictEqual(refused.id, 'invalid-parameters-format');
    assert.deepStrictEqual(refused.data, { field: 'content', maxBytes: 6 });
    assert.strictEqual(fieldRefusal(limits, 'description', 'éé'), null);
    assert.deepStrictEqual(fieldRefusal(limits, 'description', 'ééa').data, { field: 'description', maxBytes: 4 });
    assert.strictEqual(fieldRefusal(limits, 'content', undefined), null);
    assert.strictEqual(fieldRefusal(limits, 'content', null), null);
    assert.strictEqual(fieldRefusal(limits, 'content', 'abcdefgh', 'ABCDEFGH'), null);
    assert.notStrictEqual(fieldRefusal(limits, 'content', 'abcdefghi', 'ABCDEFGH'), null);
  });

  it('[FSZU7] permissionsRefusal and attachmentsRefusal', () => {
    const limits = { ...ACCOUNT_LIMIT_DEFAULTS, maxPermissions: 2, maxAttachments: 3 };
    assert.strictEqual(permissionsRefusal(limits, [1, 2]), null);
    assert.deepStrictEqual(permissionsRefusal(limits, [1, 2, 3]).data, { field: 'permissions', maxItems: 2 });
    assert.strictEqual(permissionsRefusal(limits, [1, 2, 3], [1, 2, 3]), null);
    assert.notStrictEqual(permissionsRefusal(limits, [1, 2, 3, 4], [1, 2, 3]), null);
    assert.strictEqual(permissionsRefusal({ ...limits, maxPermissions: 0 }, [1, 2, 3]), null);
    assert.strictEqual(attachmentsRefusal(limits, 0, 3), null);
    assert.strictEqual(attachmentsRefusal(limits, 5, 0), null, 'no file added');
    const refused = attachmentsRefusal(limits, 3, 1);
    assert.strictEqual(refused.id, 'invalid-operation');
    assert.deepStrictEqual(refused.data, { maxAttachments: 3 });
    assert.strictEqual(attachmentsRefusal({ ...limits, maxAttachments: 0 }, 3, 100), null);
  });

  it('[FSZU8] mergedMap: one level, null removes, a null update clears', () => {
    assert.deepStrictEqual({ ...mergedMap({ a: 1, b: { x: 1 } }, { b: { y: 2 }, c: 3 }) }, { a: 1, b: { y: 2 }, c: 3 });
    assert.deepStrictEqual({ ...mergedMap({ a: 1 }, { a: null }) }, {});
    assert.strictEqual(mergedMap({ a: 1 }, null), null);
    assert.deepStrictEqual({ ...mergedMap(null, { a: 1 }) }, { a: 1 });
    assert.deepStrictEqual({ ...mergedMap(['x'], { a: 1 }) }, { a: 1 }, 'a stored value that is no map');
    const odd = mergedMap(JSON.parse('{"__proto__":{"a":1}}'), JSON.parse('{"__proto__":{"b":22}}'));
    assert.strictEqual(jsonBytes(odd), Buffer.byteLength('{"__proto__":{"b":22}}'));
  });
});
