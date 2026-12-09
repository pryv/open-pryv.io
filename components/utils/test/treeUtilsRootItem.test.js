/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

const treeUtils = require('../src/treeUtils.ts');
const assert = require('node:assert');

describe('[TRCR] tree utils: collecting from a root item', function () {
  it('[TRCR1] a root item without a children array gives itself only', function () {
    assert.deepStrictEqual(treeUtils.collectPluckFromRootItem({ id: 'a' }, 'id'), ['a']);
  });

  it('[TRCR2] a root item with children gives itself, then its descendants', function () {
    const root = { id: 'a', children: [{ id: 'b', children: [{ id: 'c' }] }, { id: 'd', children: [] }] };
    assert.deepStrictEqual(treeUtils.collectPluckFromRootItem(root, 'id'), ['a', 'b', 'c', 'd']);
  });
});
