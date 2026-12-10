/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const assert = require('node:assert');
const cuid = require('cuid');
const { produceStorageConnection } = require('./test-helpers');
const { databaseFixture, pollUntil } = require('test-helpers');
const { getMall } = require('mall');
const { pubsub } = require('messages');
const { flush } = require('../../src/metadata_updater.ts');

function sleep (ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

/**
 * [HFSN] A series metadata flush that extends an event's duration tells the
 * account's listeners as `events.update` does: one coarse signal and one
 * scoped signal, built from the event as stored, on the keyed channels the API
 * processes listen on. A flush that writes nothing tells nothing; a failing
 * notification never fails the flush.
 */
describe('[HFSN] series metadata flush: change notifications', function () {
  this.timeout(30_000);
  let pryv, mall, username, eventId, streamId;

  before(async function () {
    const database = await produceStorageConnection();
    pryv = databaseFixture(database);
    mall = await getMall();
    username = cuid();
    eventId = cuid();
    streamId = cuid();
    const user = await pryv.user(username, {});
    await user.stream({ id: streamId });
    await user.event({ id: eventId, type: 'series:mass/kg', streamIds: [streamId], time: 1791362385.939, duration: 0 });
  });

  after(async function () {
    await pryv.clean();
  });

  function listen () {
    const scoped = [];
    const coarse = [];
    const offScoped = pubsub.scopedNotifications.onAndGetRemovable(username, (payload) => { if (payload?.event?.id === eventId) scoped.push(payload); });
    const offCoarse = pubsub.notifications.onAndGetRemovable(username, (payload) => { if (payload === pubsub.USERNAME_BASED_EVENTS_CHANGED) coarse.push(payload); });
    return { scoped, coarse, off: () => { offScoped(); offCoarse(); } };
  }

  const request = (to, timestamp) => ({ request: { userId: username, eventId, authorId: cuid(), timestamp, dataExtent: { from: 0, to } } });

  it('[HFSN1] a flush that writes sends one coarse and one scoped signal, from the stored event; one that writes nothing sends none', async function () {
    const heard = listen();
    try {
      await flush(request(3e9, 1791362390));
      await pollUntil(async () => heard.scoped.length, (n) => n > 0, { timeoutMs: 10_000 });
      await sleep(300); // a second signal would land by now
      assert.strictEqual(heard.scoped.length, 1, JSON.stringify(heard.scoped));
      assert.strictEqual(heard.coarse.length, 1);
      const [signal] = heard.scoped;
      assert.deepStrictEqual([signal.kind, signal.changeType, signal.event.streamIds, signal.event.type], ['events', 'change', [streamId], 'series:mass/kg']);
      // shorter, then equal: the stored duration is kept, nothing is written
      await flush(request(1e9, 1791362391));
      await flush(request(3e9, 1791362392));
      await sleep(300);
    } finally {
      heard.off();
    }
    assert.strictEqual(heard.scoped.length, 1);
    assert.strictEqual(heard.coarse.length, 1);
    assert.strictEqual((await mall.events.getOne(username, eventId)).duration, 3);
  });

  it('[HFSN2] a notification that fails does not fail the flush', async function () {
    const channels = [pubsub.notifications, pubsub.scopedNotifications];
    const thrown = [];
    for (const c of channels) {
      c.emit = (key, payload) => {
        if (key === username) thrown.push(c === pubsub.notifications ? 'coarse' : 'scoped');
        throw new Error('broker down');
      };
    }
    try {
      await flush(request(4e9, 1791362393));
      // The notifier runs detached from the flush: both throwing emits are reached.
      await pollUntil(async () => thrown.length, (n) => n >= 2, { timeoutMs: 10_000 });
    } finally {
      for (const c of channels) delete c.emit; // back to the class method
    }
    assert.deepStrictEqual(thrown.sort(), ['coarse', 'scoped']);
    assert.strictEqual((await mall.events.getOne(username, eventId)).duration, 4);
  });
});
