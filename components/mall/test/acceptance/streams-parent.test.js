/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
/* global assert, initTests, initCore, getNewFixture, charlatan, cuid */

require('test-helpers/src/api-server-tests-config.ts');
const { getMall } = require('mall');

/**
 * [MSPR] mall.streams.create refuses a parent that does not exist, as the
 * streams API does: a stream written under an absent parent is never shown
 * by any read (an invisible orphan).
 */
describe('[MSPR] mall: stream create under an absent parent', function () {
  let mall, fixtures, userId;

  before(async function () {
    await initTests();
    await initCore();
    mall = await getMall();
    fixtures = getNewFixture();
    const user = await fixtures.user(charlatan.Lorem.characters(7), {});
    userId = user.attrs.id;
  });

  after(async function () {
    await fixtures.clean();
  });

  async function assertRefused (id, parentId) {
    await assert.rejects(
      mall.streams.create(userId, { id, name: 'child ' + id, parentId }),
      (err) => {
        assert.strictEqual(err.id, 'unknown-referenced-resource');
        assert.strictEqual(err.httpStatus, 400);
        assert.deepStrictEqual(err.data, { parentId });
        return true;
      });
    assert.strictEqual(await mall.streams.getOneWithNoChildren(userId, id), null, 'nothing written');
  }

  it('[MSPR1] a parent id that never existed is refused with unknown-referenced-resource', async function () {
    await assertRefused('mspr-' + cuid(), 'mspr-' + cuid());
  });

  it('[MSPR2] a parent that was deleted is refused, nothing is written', async function () {
    const parentId = 'mspr-' + cuid();
    await mall.streams.create(userId, { id: parentId, name: 'parent ' + parentId, parentId: null });
    await mall.streams.delete(userId, parentId);
    await assertRefused('mspr-' + cuid(), parentId);
  });

  it('[MSPR3] a namespaced parent that is absent is refused', async function () {
    const ns = ':_cmc:mspr-' + cuid().toLowerCase();
    await assertRefused(ns + ':x', ns);
  });

  it('[MSPR4] parent then child: both created, the child is read back under its parent', async function () {
    const parentId = 'mspr-' + cuid();
    const childId = 'mspr-' + cuid();
    await mall.streams.create(userId, { id: parentId, name: 'parent ' + parentId, parentId: null });
    const child = await mall.streams.create(userId, { id: childId, name: 'child ' + childId, parentId });
    assert.strictEqual(child.parentId, parentId);
    const [tree] = await mall.streams.get(userId, { id: parentId, childrenDepth: 1 });
    assert.deepStrictEqual(tree.children.map((s) => s.id), [childId]);
  });

  it('[MSPR5] a trashed parent is still accepted at this layer (the streams API judges it)', async function () {
    const parentId = 'mspr-' + cuid();
    await mall.streams.create(userId, { id: parentId, name: 'parent ' + parentId, parentId: null, trashed: true });
    const child = await mall.streams.create(userId, { id: 'mspr-' + cuid(), name: 'child', parentId });
    assert.strictEqual(child.parentId, parentId);
  });
});
