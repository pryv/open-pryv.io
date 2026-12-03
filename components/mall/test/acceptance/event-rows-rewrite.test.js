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
const { integrity } = require('business');

/**
 * [LGEN] The local events store's row-level maintenance methods, on the
 * engine under test: `_getRowsOfTypesPage` and `_rewriteRowContent`.
 */
describe('[LGEN] local events store: rows of given types, and their rewrite', function () {
  let mall, store, fixtures, userId, otherUserId, streamId;
  const TYPE = 'test/rows-' + Date.now();
  const ids = {};

  before(async function () {
    await initTests();
    await initCore();
    mall = await getMall();
    store = mall.events.eventsStores.get('local');
    fixtures = getNewFixture();
    const user = await fixtures.user(charlatan.Lorem.characters(7), {});
    const other = await fixtures.user(charlatan.Lorem.characters(8), {});
    userId = user.attrs.id;
    otherUserId = other.attrs.id;
    streamId = cuid();
    await user.stream({ id: streamId, name: 'rows' });
    for (let i = 0; i < 5; i++) {
      ids['e' + i] = 'row' + i + cuid();
      await mall.events.create(userId, { id: ids['e' + i], type: TYPE, streamIds: [streamId], time: 1000 + i, content: { n: i } });
    }
    ids.version = 'row9' + cuid();
    await mall.events.create(userId, { id: ids.version, headId: ids.e0, type: TYPE, streamIds: [streamId], time: 1000, content: { n: 'v' } }, null, true);
    await mall.events.create(userId, { type: 'note/txt', streamIds: [streamId], time: 1, content: 'other type' });
  });

  after(async function () {
    await fixtures.clean();
  });

  // The content to write, with the integrity the row must then have (none stays none).
  const withContent = (s, content) => ({ content, integrity: s.integrity == null ? null : integrity.events.hash({ ...s, id: s.headId ?? s.id, content }) });
  const row = async (id) => (await store._getRowsOfTypesPage(userId, [TYPE, 'note/txt'], null, 100)).find((r) => r.id === id);

  it('[LGE1] pages in id order, heads and version rows with their own id; rewriting the rows read moves none', async function () {
    const seen = [];
    let afterId = null;
    for (;;) {
      const page = await store._getRowsOfTypesPage(userId, [TYPE], afterId, 2);
      for (const r of page) {
        seen.push(r.id);
        assert.strictEqual(await store._rewriteRowContent(userId, r.id, (s) => withContent(s, { ...s.content, paged: true })), true);
      }
      if (page.length < 2) break;
      afterId = page[page.length - 1].id;
    }
    assert.deepStrictEqual(seen, [ids.e0, ids.e1, ids.e2, ids.e3, ids.e4, ids.version]);
    const version = await row(ids.version);
    assert.strictEqual(version.headId, ids.e0);
    assert.deepStrictEqual(version.content, { n: 'v', paged: true });
    assert.deepStrictEqual((await row(ids.e0)).content, { n: 0, paged: true }, 'the head of the version row is its own row');
    assert.deepStrictEqual(await store._getRowsOfTypesPage(otherUserId, [TYPE], null, 10), []);
  });

  it('[LGE2] the callback gets the row as stored now; only content and integrity change, no version row is added', async function () {
    const read = await row(ids.e1);
    await mall.events.update(userId, { ...(await mall.events.getOne(userId, ids.e1)), content: { n: 'changed since' } }, null, { skipVersioning: true });
    const before = await row(ids.e1);
    let given;
    assert.strictEqual(await store._rewriteRowContent(userId, ids.e1, (s) => {
      given = structuredClone(s);
      return { content: { n: 'rewritten' }, integrity: 'EVENT:0:x' };
    }), true);
    assert.notDeepStrictEqual(read.content, given.content);
    assert.deepStrictEqual(given, before);
    const after = await row(ids.e1);
    assert.deepStrictEqual(after, { ...before, content: { n: 'rewritten' }, integrity: 'EVENT:0:x' });
    assert.strictEqual((await store._getRowsOfTypesPage(userId, [TYPE], null, 100)).length, 6);
    assert.ok((await mall.events.get(userId, { streams: [{ any: [streamId] }], limit: 100 })).some((e) => e.id === ids.e1), 'still in its stream');
    await mall.events.update(userId, { ...(await mall.events.getOne(userId, ids.e1)), content: { n: 1 } }, null, { skipVersioning: true });
  });

  it('[LGE3] nothing is written when the callback returns null, throws, or for an unknown id or another account\'s row', async function () {
    const before = await row(ids.e2);
    assert.strictEqual(await store._rewriteRowContent(userId, ids.e2, () => null), false);
    await assert.rejects(async () => { await store._rewriteRowContent(userId, ids.e2, () => { throw new Error('refused'); }); }, /refused/);
    let called = 0;
    const rewrite = () => { called++; return { content: 'x' }; };
    assert.strictEqual(await store._rewriteRowContent(userId, cuid(), rewrite), false);
    assert.strictEqual(await store._rewriteRowContent(otherUserId, ids.e2, rewrite), false);
    assert.strictEqual(called, 0);
    assert.deepStrictEqual(await row(ids.e2), before);
  });

  it('[LGE4] a null integrity is stored as none and stays so, and concurrent rewrites of one row are applied one after the other', async function () {
    await store._rewriteRowContent(userId, ids.version, () => ({ content: { count: 0 }, integrity: null }));
    assert.strictEqual((await row(ids.version)).integrity, undefined);
    await Promise.all(Array.from({ length: 5 }, () =>
      store._rewriteRowContent(userId, ids.version, (s) => ({ content: { count: s.content.count + 1 }, integrity: s.integrity }))));
    const after = await row(ids.version);
    assert.deepStrictEqual(after.content, { count: 5 });
    assert.strictEqual(after.integrity, undefined);
  });
});
