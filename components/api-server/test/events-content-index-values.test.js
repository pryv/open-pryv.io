/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/* global initTests, initCore, coreRequest, getNewFixture, assert, cuid */

const { createHash } = require('node:crypto');

// With a path declared in `storages.contentIndexes`, an event whose value at
// that path is too large for an index entry is still created, and found by
// the conditions that name it; keys of an ordinary size are found as before.
// On PostgreSQL the declaration builds the indexes; SQLite reads by scan, and
// answers the same.
describe('[CQIV] events on a declared content path: values too large for an index', function () {
  this.timeout(60_000);

  const isPG = process.env.STORAGE_ENGINE === 'postgresql';
  const DECLARATIONS = [{ field: 'clientData', path: 'sourceKey' }, { field: 'content', path: '$' }];
  const noopLogger = { debug () {}, info () {}, warn () {}, error () {} };
  // Large and poorly compressible: past what a B-tree entry holds.
  const BIG = Array.from({ length: 320 }, (_, k) => createHash('md5').update('cqiv-' + k).digest('hex')).join('');
  const SHORT = 'imp-' + cuid();

  let fixtures, username, token;

  async function reconcile (declarations) {
    if (!isPG) return;
    const { reconcileContentIndexes } = require('storages/engines/postgresql/src/contentIndexReconciler.ts');
    await reconcileContentIndexes(require('storages').databasePG, declarations, noopLogger);
  }

  before(async function () {
    await initTests();
    await initCore();
    fixtures = getNewFixture();
    username = 'cqiv-' + cuid().slice(-8);
    token = cuid();
    const user = await fixtures.user(username);
    await user.access({ token, type: 'personal' });
    await user.session(token);
    await user.stream({ id: 'imports', name: 'imports' });
    await reconcile(DECLARATIONS);
  });

  after(async function () {
    await reconcile([]);
    if (fixtures != null) {
      try { await fixtures.clean(); } catch (_e) { /* best-effort */ }
    }
  });

  function create (event) {
    return coreRequest.post('/' + username + '/events').set('Authorization', token)
      .send({ streamIds: ['imports'], type: 'note/txt', ...event });
  }

  function get (query) {
    return coreRequest.get('/' + username + '/events').set('Authorization', token).query(query);
  }

  async function idsOf (query) {
    const res = await get(query);
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    return res.body.events.map((e) => e.id).sort();
  }

  it('[CQIV1] events.create with a 10 kB clientData key is created, and events.get finds it by that key', async function () {
    const big = await create({ content: 'big key', clientData: { sourceKey: BIG } });
    assert.strictEqual(big.status, 201, JSON.stringify(big.body));
    const short = await create({ content: 'short key', clientData: { sourceKey: SHORT } });
    assert.strictEqual(short.status, 201, JSON.stringify(short.body));
    const bigId = big.body.event.id;
    const shortId = short.body.event.id;

    assert.deepStrictEqual(await idsOf({ clientData: JSON.stringify([{ path: 'sourceKey', eq: BIG }]) }), [bigId]);
    assert.deepStrictEqual(await idsOf({ clientData: JSON.stringify([{ path: 'sourceKey', eq: SHORT }]), types: ['note/txt'] }), [shortId]);
    assert.deepStrictEqual(await idsOf({ clientData: JSON.stringify([{ path: 'sourceKey', in: [SHORT, BIG] }]) }), [bigId, shortId].sort());
    assert.deepStrictEqual(await idsOf({ clientData: JSON.stringify([{ path: 'sourceKey', prefix: BIG.slice(0, 32) }]) }), [bigId]);
    assert.deepStrictEqual(await idsOf({ clientData: JSON.stringify([{ path: 'sourceKey', prefix: BIG.slice(0, 600) }]) }), [bigId]);
  });

  it('[CQIV2] a large string content on a declared root path is created, and found by it', async function () {
    const res = await create({ content: BIG + '-content' });
    assert.strictEqual(res.status, 201, JSON.stringify(res.body));
    assert.deepStrictEqual(await idsOf({ content: JSON.stringify([{ path: '$', eq: BIG + '-content' }]) }), [res.body.event.id]);
    assert.deepStrictEqual(await idsOf({ content: JSON.stringify([{ path: '$', prefix: BIG.slice(0, 64) }]) }), [res.body.event.id]);
  });

  it('[CQIV3] events.update to a 10 kB value on declared paths succeeds, and events.get finds it by that value', async function () {
    const created = await create({ content: 'to update', clientData: { sourceKey: 'imp-' + cuid() } });
    assert.strictEqual(created.status, 201, JSON.stringify(created.body));
    const id = created.body.event.id;
    const updated = await coreRequest.put('/' + username + '/events/' + id).set('Authorization', token)
      .send({ content: BIG + '-updated', clientData: { sourceKey: BIG + '-updated' } });
    assert.strictEqual(updated.status, 200, JSON.stringify(updated.body));
    assert.deepStrictEqual(await idsOf({ clientData: JSON.stringify([{ path: 'sourceKey', eq: BIG + '-updated' }]) }), [id]);
    assert.deepStrictEqual(await idsOf({ content: JSON.stringify([{ path: '$', eq: BIG + '-updated' }]) }), [id]);
  });
});
