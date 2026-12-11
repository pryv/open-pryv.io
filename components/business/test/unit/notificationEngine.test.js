/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

const assert = require('node:assert/strict');
const { NotificationEngine } = require('../../src/notifications/NotificationEngine.ts');
const { pubsub } = require('messages');

/** Build a subscriber whose deliveries are collected for assertions. */
function fakeSubscriber (id, scopes) {
  const deliveries = [];
  return { id, scopes, deliver: (keys) => deliveries.push(keys), deliveries };
}

const eventInDiary = { kind: 'events', changeType: 'change', event: { id: 'e1', streamIds: ['diary'], type: 'note/txt', content: { status: 'unread' } } };

describe('[SNEN] NotificationEngine', function () {
  describe('[SNED] dispatch via onSignal', function () {
    it('[SNED1] delivers only the matched scope keys', function () {
      const engine = new NotificationEngine();
      const sub = fakeSubscriber('s1', [
        { key: 'diary', kind: 'events', query: { streams: [{ any: ['diary'] }] } },
        { key: 'health', kind: 'events', query: { streams: [{ any: ['health'] }] } },
        { key: 'unread', kind: 'events', query: { content: [{ field: 'content', path: ['status'], op: 'eq', value: 'unread' }] } }
      ]);
      engine.register('alice', sub);
      engine.onSignal('alice', eventInDiary);
      assert.deepEqual(sub.deliveries, [['diary', 'unread']]);
    });

    it('[SNED2] does not deliver when no scope matches', function () {
      const engine = new NotificationEngine();
      const sub = fakeSubscriber('s1', [{ key: 'health', kind: 'events', query: { streams: [{ any: ['health'] }] } }]);
      engine.register('alice', sub);
      engine.onSignal('alice', eventInDiary);
      assert.equal(sub.deliveries.length, 0);
    });

    it('[SNED3] only matches scopes of the signal kind', function () {
      const engine = new NotificationEngine();
      const sub = fakeSubscriber('s1', [{ key: 'streamScope', kind: 'streams', query: { streams: [{ any: ['diary'] }] } }]);
      engine.register('alice', sub);
      engine.onSignal('alice', eventInDiary); // kind 'events' -> stream scope ignored
      assert.equal(sub.deliveries.length, 0);
    });

    it('[SNED4] fans out to multiple subscribers independently', function () {
      const engine = new NotificationEngine();
      const a = fakeSubscriber('a', [{ key: 'd', kind: 'events', query: { streams: [{ any: ['diary'] }] } }]);
      const b = fakeSubscriber('b', [{ key: 'h', kind: 'events', query: { streams: [{ any: ['health'] }] } }]);
      engine.register('alice', a);
      engine.register('alice', b);
      engine.onSignal('alice', eventInDiary);
      assert.deepEqual(a.deliveries, [['d']]);
      assert.equal(b.deliveries.length, 0);
    });

    it('[SNED6] matches a streams-kind signal by id or parentId', function () {
      const engine = new NotificationEngine();
      const sub = fakeSubscriber('s1', [{ key: 'diaryTree', kind: 'streams', query: { streams: [{ any: ['diary'] }] } }]);
      engine.register('alice', sub);
      // a newly created child of :diary — matched via parentId
      engine.onSignal('alice', { kind: 'streams', changeType: 'create', stream: { id: 'diary-2025', parentId: 'diary' } });
      // the watched stream itself updated — matched via id
      engine.onSignal('alice', { kind: 'streams', changeType: 'update', stream: { id: 'diary', parentId: null } });
      // an unrelated stream — no match
      engine.onSignal('alice', { kind: 'streams', changeType: 'update', stream: { id: 'health', parentId: null } });
      assert.deepEqual(sub.deliveries, [['diaryTree'], ['diaryTree']]);
    });

    it('[SNED7] matches an accesses-kind signal by type / streams / accessIds', function () {
      const engine = new NotificationEngine();
      const sub = fakeSubscriber('s1', [
        { key: 'shared', kind: 'accesses', query: { types: ['shared'] } },
        { key: 'health', kind: 'accesses', query: { streams: [{ any: ['health'] }] } },
        { key: 'specific', kind: 'accesses', query: { accessIds: ['acc-1'] } }
      ]);
      engine.register('alice', sub);
      engine.onSignal('alice', { kind: 'accesses', changeType: 'create', access: { id: 'acc-1', type: 'shared', streamIds: ['health'] } });
      assert.deepEqual(sub.deliveries, [['shared', 'health', 'specific']]);
      // an app access on an unrelated stream with a different id -> no match
      engine.onSignal('alice', { kind: 'accesses', changeType: 'create', access: { id: 'acc-2', type: 'app', streamIds: ['other'] } });
      assert.deepEqual(sub.deliveries, [['shared', 'health', 'specific']]);
    });

    it('[SNED10] an accessIds scope matches every version of a listed access, listed with or without its serial', function () {
      const engine = new NotificationEngine();
      const sub = fakeSubscriber('s1', [
        { key: 'bare', kind: 'accesses', query: { accessIds: ['acc1'] } },
        { key: 'versioned', kind: 'accesses', query: { accessIds: ['acc1:2'] } }
      ]);
      engine.register('alice', sub);
      engine.onSignal('alice', { kind: 'accesses', changeType: 'update', access: { id: 'acc1:3', type: 'app', streamIds: [] } });
      engine.onSignal('alice', { kind: 'accesses', changeType: 'delete', access: { id: 'acc1' } });
      // another access whose id starts the same way is not matched
      engine.onSignal('alice', { kind: 'accesses', changeType: 'update', access: { id: 'acc10:1', type: 'app', streamIds: [] } });
      assert.deepEqual(sub.deliveries, [['bare', 'versioned'], ['bare', 'versioned']]);
    });

    it('[SNED8] a managed-store change is delivered only when the subscriber admits it now; other changes need no admission', async function () {
      const ticks = async () => { for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve)); };
      const engine = new NotificationEngine();
      const verdicts = { usage: true, budget: false, broken: 'throw' };
      const asked = [];
      const sub = fakeSubscriber('s1', [
        { key: 'm', kind: 'events', query: { streams: [{ any: [':_managed:usage', ':_managed:budget', ':_managed:broken'] }] } },
        { key: 'd', kind: 'events', query: { streams: [{ any: ['diary'] }] } }
      ]);
      sub.admit = async (payload) => {
        const id = payload.event.streamIds[0].slice(':_managed:'.length);
        asked.push(id);
        if (verdicts[id] === 'throw') throw new Error('no access');
        return verdicts[id];
      };
      const plain = fakeSubscriber('s2', [{ key: 'm', kind: 'events', query: { streams: [{ any: [':_managed:budget'] }] } }]);
      engine.register('alice', sub);
      engine.register('alice', plain);
      const managed = (id) => ({ kind: 'events', changeType: 'change', event: { id: 'e-' + id, streamIds: [':_managed:' + id], type: 'count/generic' } });
      for (const id of ['usage', 'budget', 'broken']) engine.onSignal('alice', managed(id));
      engine.onSignal('alice', eventInDiary);
      await ticks();
      assert.deepEqual(sub.deliveries, [['d'], ['m']], 'admitted usage only (diary at once, usage after its check)');
      assert.deepEqual(asked, ['usage', 'budget', 'broken'], 'asked for the managed changes only');
      assert.deepEqual(plain.deliveries, [['m']], 'a subscriber without admit gets the change on its scope alone');
    });

    it('[SNED9] accessAdmitsManagedSignal: an event read on one of its managed streams, a stream listed (or its parent)', async function () {
      const { accessAdmitsManagedSignal, touchesManagedStore } = require('../../src/notifications/NotificationEngine.ts');
      const readable = new Set(['usage']);
      const listable = new Set([':_managed:usage']);
      const access = {
        canGetEventsOnStream: async (id, storeId) => storeId === '_managed' && readable.has(id),
        canListStream: async (id) => listable.has(id)
      };
      const ev = (ids) => ({ kind: 'events', event: { streamIds: ids } });
      assert.equal(await accessAdmitsManagedSignal(access, ev([':_managed:usage'])), true);
      assert.equal(await accessAdmitsManagedSignal(access, ev([':local::_managed:usage'])), true, 'alias spelling');
      assert.equal(await accessAdmitsManagedSignal(access, ev([':_managed:budget'])), false);
      assert.equal(await accessAdmitsManagedSignal(null, ev([':_managed:usage'])), false, 'no access: refused');
      assert.equal(await accessAdmitsManagedSignal(access, { kind: 'streams', stream: { id: ':_managed:usage-llm', parentId: ':_managed:usage' } }), true);
      assert.equal(await accessAdmitsManagedSignal(access, { kind: 'streams', stream: { id: ':_managed:budget', parentId: null } }), false);
      assert.equal(touchesManagedStore(ev(['diary'])), false);
      assert.equal(touchesManagedStore(ev(['diary', ':_managed:usage'])), true);
      assert.equal(touchesManagedStore({ kind: 'streams', stream: { id: 'x', parentId: ':_managed:' } }), true);
    });

    it('[SNED11] a bulk signal matches a scope listing one of its streams in an `any` condition, whatever its types, content and `not` conditions; no other', function () {
      const engine = new NotificationEngine();
      const sub = fakeSubscriber('s1', [
        { key: 'typed', kind: 'events', query: { streams: [[{ any: ['parent', 'other'] }, { not: ['child'] }]], types: ['mass/kg'] } },
        { key: 'content', kind: 'events', query: { streams: [{ any: ['child'] }], content: [{ field: 'content', path: ['status'], op: 'eq', value: 'unread' }] } },
        { key: 'notOnly', kind: 'events', query: { streams: [[{ any: ['elsewhere'] }, { not: ['parent'] }]] } },
        { key: 'unrelated', kind: 'events', query: { streams: [{ any: ['health'] }] } },
        { key: 'emptied', kind: 'events', query: { streams: [[{ any: [] }]] } },
        { key: 'streamScope', kind: 'streams', query: { streams: [{ any: ['parent'] }] } }
      ]);
      engine.register('alice', sub);
      engine.onSignal('alice', { kind: 'events', changeType: 'bulk', bulk: true, event: { streamIds: ['child', 'parent'] } });
      assert.deepEqual(sub.deliveries, [['typed', 'content']]);
      const { coversStream } = require('../../src/notifications/NotificationEngine.ts');
      assert.equal(coversStream(['x'], {}), false, 'a query without stream conditions covers nothing (fail closed)');
      assert.equal(coversStream(['x'], { streams: [] }), false, 'nor one with an empty stream list');
      // the same streams as a per-event signal: types and conditions apply
      engine.onSignal('alice', { kind: 'events', changeType: 'change', event: { id: 'e1', streamIds: ['child', 'parent'], type: 'note/txt', content: {} } });
      assert.deepEqual(sub.deliveries, [['typed', 'content']]);
    });

    it('[SNED14] a bulk signal covers a group only when every `any` condition of it holds one of its streams: an `all` entry or a forced stream (never permission-checked) alone covers nothing', function () {
      const { coversStream } = require('../../src/notifications/NotificationEngine.ts');
      // { any: [mine], all: [child] } is prepared as two `any` conditions
      const allOnChild = { streams: [[{ any: ['mine'] }, { any: ['child'] }]] };
      assert.equal(coversStream(['child', 'parent'], allOnChild), false, 'the `all` part alone');
      assert.equal(coversStream(['mine'], allOnChild), false, 'the `any` part alone');
      assert.equal(coversStream(['mine', 'child'], allOnChild), true, 'both');
      // a forced stream is one more `any` condition of the group
      const forced = { streams: [[{ any: ['diary'] }, { any: ['forced'] }, { not: ['hidden'] }]] };
      assert.equal(coversStream(['forced'], forced), false, 'the forced stream alone');
      assert.equal(coversStream(['diary', 'forced'], forced), true);
      assert.equal(coversStream(['parent'], { streams: [[{ not: ['parent'] }]] }), false, 'a group of `not` only');
      assert.equal(coversStream(['child'], { streams: [[{ any: ['mine'] }, { any: ['child'] }], [{ any: ['child'] }]] }), true, 'groups are alternatives: one is enough');
      assert.equal(coversStream(['child'], { streams: [{ any: ['child'] }] }), true, 'a group written as a single condition');
      const engine = new NotificationEngine();
      const sub = fakeSubscriber('s1', [
        { key: 'allOnChild', kind: 'events', query: allOnChild },
        { key: 'mine', kind: 'events', query: { streams: [{ any: ['mine'] }] } }
      ]);
      engine.register('alice', sub);
      engine.onSignal('alice', { kind: 'events', changeType: 'bulk', bulk: true, event: { streamIds: ['child', 'parent'] } });
      assert.deepEqual(sub.deliveries, []);
      engine.onSignal('alice', { kind: 'events', changeType: 'bulk', bulk: true, event: { streamIds: ['mine', 'child'] } });
      assert.deepEqual(sub.deliveries, [['allOnChild', 'mine']]);
    });

    it('[SNED12] an update signal matches a scope its event matched before (`previous`), as well as one it matches now', function () {
      const engine = new NotificationEngine();
      const sub = fakeSubscriber('s1', [
        { key: 'left', kind: 'events', query: { streams: [{ any: ['diary'] }] } },
        { key: 'entered', kind: 'events', query: { streams: [{ any: ['health'] }] } },
        { key: 'unread', kind: 'events', query: { content: [{ field: 'content', path: ['status'], op: 'eq', value: 'unread' }] } },
        { key: 'unrelated', kind: 'events', query: { streams: [{ any: ['other'] }] } }
      ]);
      engine.register('alice', sub);
      engine.onSignal('alice', {
        kind: 'events',
        changeType: 'change',
        event: { id: 'e1', streamIds: ['health'], type: 'note/txt', content: { status: 'read' } },
        previous: { streamIds: ['diary'], type: 'note/txt', content: { status: 'unread' } }
      });
      assert.deepEqual(sub.deliveries, [['left', 'entered', 'unread']]);
    });

    it('[SNED13] a bulk or update signal touching the managed store goes through admission, on its streams and its previous ones', async function () {
      const ticks = async () => { for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve)); };
      const { touchesManagedStore, accessAdmitsManagedSignal } = require('../../src/notifications/NotificationEngine.ts');
      const engine = new NotificationEngine();
      const asked = [];
      const sub = fakeSubscriber('s1', [{ key: 'm', kind: 'events', query: { streams: [{ any: [':_managed:usage', 'diary'] }] } }]);
      sub.admit = async (payload) => { asked.push(payload.changeType); return payload.changeType === 'change'; };
      engine.register('alice', sub);
      engine.onSignal('alice', { kind: 'events', changeType: 'bulk', bulk: true, event: { streamIds: [':_managed:usage'] } });
      engine.onSignal('alice', { kind: 'events', changeType: 'change', event: { id: 'e', streamIds: ['diary'], type: 'note/txt' }, previous: { streamIds: [':_managed:usage'], type: 'note/txt' } });
      await ticks();
      assert.deepEqual(asked, ['bulk', 'change']);
      assert.deepEqual(sub.deliveries, [['m']], 'the bulk refused, the update admitted');
      assert.equal(touchesManagedStore({ kind: 'events', event: { streamIds: ['diary'] }, previous: { streamIds: [':_managed:usage'] } }), true);
      const access = { canGetEventsOnStream: async (id) => id === 'usage', canListStream: async () => false };
      assert.equal(await accessAdmitsManagedSignal(access, { kind: 'events', event: { streamIds: ['diary'] }, previous: { streamIds: [':_managed:usage'] } }), true, 'admitted on its previous streams');
    });

    it('[SNED5] ignores signals for other usernames', function () {
      const engine = new NotificationEngine();
      const sub = fakeSubscriber('s1', [{ key: 'd', kind: 'events', query: { streams: [{ any: ['diary'] }] } }]);
      engine.register('alice', sub);
      engine.onSignal('bob', eventInDiary);
      assert.equal(sub.deliveries.length, 0);
    });
  });

  describe('[SNER] registry lifecycle', function () {
    it('[SNER1] tracks subscriber count and clears on last unregister', function () {
      const engine = new NotificationEngine();
      const a = fakeSubscriber('a', []);
      const b = fakeSubscriber('b', []);
      engine.register('alice', a);
      engine.register('alice', b);
      assert.equal(engine.subscriberCount('alice'), 2);
      engine.unregister('alice', a);
      assert.equal(engine.subscriberCount('alice'), 1);
      engine.unregister('alice', b);
      assert.equal(engine.subscriberCount('alice'), 0);
    });
  });

  describe('[SNEP] pubsub wiring', function () {
    it('[SNEP1] delivers a scopedNotifications emit to a registered subscriber', function () {
      const engine = new NotificationEngine();
      const sub = fakeSubscriber('s1', [{ key: 'diary', kind: 'events', query: { streams: [{ any: ['diary'] }] } }]);
      engine.register('carol', sub);
      pubsub.scopedNotifications.emit('carol', eventInDiary);
      // forwardToInternal delivers synchronously in-process; a transport echo (if
      // any) would only repeat the same matched keys, deduped downstream.
      assert.ok(sub.deliveries.length >= 1, 'expected at least one delivery');
      assert.deepEqual(sub.deliveries[0], ['diary']);
      engine.unregister('carol', sub);
    });
  });
});
