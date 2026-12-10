/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
require('./test-helper');
const assert = require('node:assert');
const { pubsub } = require('messages');
const { createStoredEventChangeNotifier, notifierByUserId } = require('../../src/methods/helpers/eventChangeNotifications.ts');

/**
 * [ECNT] The notifier of the writes the core makes outside an API call: the
 * coarse `eventsChanged` always, the scoped signal only from a live stored
 * row read back by id (never for a deleted or missing row, nor when the read
 * fails or no id is given), a shared-secret item redacted as a read returns
 * it; it never throws and its promise never rejects.
 */
describe('[ECNT] event change notifications of the core\'s own writes', function () {
  let username, coarse, scoped, offs;
  const user = () => ({ id: 'ecnt-user-id', username });

  beforeEach(function () {
    username = 'ecnt-' + Math.random().toString(36).slice(2, 10);
    coarse = [];
    scoped = [];
    offs = [
      pubsub.notifications.onAndGetRemovable(username, (m) => { coarse.push(m); }),
      pubsub.scopedNotifications.onAndGetRemovable(username, (p) => { scoped.push(p); })
    ];
  });

  afterEach(function () {
    for (const off of offs) off();
  });

  /** A logger recording what it was given, by level. */
  function recordingLogger () {
    const lines = { debug: [], warn: [] };
    return { lines, debug: (...a) => lines.debug.push(a), warn: (...a) => lines.warn.push(a) };
  }

  it('[ECNT1] a stored row: one coarse signal and one scoped signal with exactly the matchable fields of the row read back', async function () {
    const reads = [];
    const row = { id: 'e1', streamIds: ['diary'], type: 'note/txt', content: 'stored', clientData: { k: 1 }, time: 1, created: 1, createdBy: 'a', modified: 2, modifiedBy: 'b', integrity: 'x' };
    const notify = createStoredEventChangeNotifier(async (userId, eventId) => { reads.push([userId, eventId]); return row; });
    await notify(user(), 'e1');
    assert.deepStrictEqual(reads, [['ecnt-user-id', 'e1']]);
    assert.deepStrictEqual(coarse, [pubsub.USERNAME_BASED_EVENTS_CHANGED]);
    assert.deepStrictEqual(scoped, [{
      kind: 'events',
      changeType: 'change',
      event: { id: 'e1', streamIds: ['diary'], type: 'note/txt', content: 'stored', clientData: { k: 1 } }
    }]);
  });

  it('[ECNT2] a deleted row and a missing row: the coarse signal only', async function () {
    const rows = { gone: { id: 'gone', streamIds: ['diary'], type: 'note/txt', deleted: 1000 }, missing: null };
    const notify = createStoredEventChangeNotifier(async (_u, eventId) => rows[eventId]);
    await notify(user(), 'gone');
    await notify(user(), 'missing');
    assert.strictEqual(coarse.length, 2);
    assert.deepStrictEqual(scoped, []);
  });

  it('[ECNT3] a failing read: the coarse signal only, the promise resolves, the failure is logged at warn', async function () {
    const logger = recordingLogger();
    const notify = createStoredEventChangeNotifier(async () => { throw new Error('store down'); }, logger);
    const sync = createStoredEventChangeNotifier(() => { throw new Error('sync throw'); }, logger);
    await notify(user(), 'e1');
    await sync(user(), 'e2');
    assert.strictEqual(coarse.length, 2);
    assert.deepStrictEqual(scoped, []);
    assert.strictEqual(logger.lines.warn.length, 2, JSON.stringify(logger.lines));
    assert.strictEqual(logger.lines.warn[0][1].eventId, 'e1');
    assert.match(logger.lines.warn[0][1].error, /store down/);
  });

  it('[ECNT4] no event id (undefined, null, empty): the coarse signal only, no read', async function () {
    let reads = 0;
    const notify = createStoredEventChangeNotifier(async () => { reads++; return { id: 'x', streamIds: ['diary'] }; });
    for (const id of [undefined, null, '']) await notify(user(), id);
    assert.strictEqual(reads, 0);
    assert.strictEqual(coarse.length, 3);
    assert.deepStrictEqual(scoped, []);
  });

  it('[ECNT5] a shared-secret item: the scoped signal carries it as a read returns it, without the secret, the key hash or the signature value', async function () {
    const SECRET = 'ecnt-secret-mark';
    const PASS = 'ecnt-pass-mark';
    const row = {
      id: 'item1',
      streamIds: [':_shared-secrets:acc-1'],
      type: 'shared-secret/item',
      content: { status: 'pending', secret: SECRET, keyHash: 'ecnt-hash', signature: { type: 'secret', value: PASS } },
      integrity: 'ecnt-integrity'
    };
    const notify = createStoredEventChangeNotifier(async () => structuredClone(row));
    await notify(user(), 'item1');
    assert.strictEqual(scoped.length, 1);
    const text = JSON.stringify(scoped[0]);
    for (const mark of [SECRET, PASS, 'ecnt-hash', 'keyHash']) assert.ok(!text.includes(mark), mark + ' came out: ' + text);
    assert.deepStrictEqual(scoped[0].event.content, { status: 'pending', signature: { type: 'secret' } });
    assert.deepStrictEqual(scoped[0].event.streamIds, [':_shared-secrets:acc-1']);
  });

  it('[ECNT6] by user id: the username is looked up; an unknown account or a failed lookup sends nothing and never throws', async function () {
    const notify = createStoredEventChangeNotifier(async (_u, id) => ({ id, streamIds: ['diary'], type: 'note/txt' }));
    const lookups = [];
    const byId = notifierByUserId(notify, async (userId) => {
      lookups.push(userId);
      if (userId === 'known') return username;
      if (userId === 'failing') throw new Error('lookup failed');
      return null;
    });
    byId('known', { id: 'e1' });
    byId('unknown', { id: 'e2' });
    byId('failing', { id: 'e3' });
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.deepStrictEqual(lookups, ['known', 'unknown', 'failing']);
    assert.strictEqual(coarse.length, 1);
    assert.deepStrictEqual(scoped.map((s) => s.event.id), ['e1']);
  });
});
