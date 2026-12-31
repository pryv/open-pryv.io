/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
/* global initTests, initCore, coreRequest, getNewFixture, assert, cuid */

const timestamp = require('unix-timestamp');
const { Readable } = require('node:stream');
const { ReadableDeletionsStream } = require('../src/methods/streams/ReadableDeletionsStream.ts');

// Deletion records keep no streams: they are returned only to an access that
// reads the whole store, and in the same order / limit / skip on both engines.
describe('[DLSC] event and stream deletion records', function () {
  this.timeout(30000);
  let fixtures, fixturesUser, username, personalToken;
  const deletedIds = [];

  async function app (permissions) {
    const res = await coreRequest.post(`/${username}/accesses`).set('Authorization', personalToken)
      .send({ name: 'dlsc-' + cuid(), type: 'app', permissions });
    assert.strictEqual(res.status, 201, JSON.stringify(res.body));
    return res.body.access.token;
  }

  function deletions (token, extra = {}) {
    return coreRequest.get(`/${username}/events`).set('Authorization', token)
      .query(Object.assign({ state: 'all', modifiedSince: timestamp.now('-1h'), includeDeletions: true }, extra));
  }

  function streamDeletions (token) {
    return coreRequest.get(`/${username}/streams`).set('Authorization', token)
      .query({ includeDeletionsSince: timestamp.now('-1h') });
  }

  before(async function () {
    await initTests();
    await initCore();
    fixtures = getNewFixture();
    username = cuid();
    personalToken = cuid();
    fixturesUser = await fixtures.user(username);
    const user = fixturesUser;
    await user.stream({ id: 'dlsc-a', name: 'A' });
    await user.stream({ id: 'dlsc-b', name: 'B' });
    await user.stream({ id: 'dlsc-gone', name: 'Gone' });
    await user.access({ type: 'personal', token: personalToken });
    await user.session(personalToken);
    for (let i = 0; i < 3; i++) {
      const created = await coreRequest.post(`/${username}/events`).set('Authorization', personalToken)
        .send({ streamIds: ['dlsc-a'], type: 'note/txt', content: 'gone ' + i });
      const id = created.body.event.id;
      await coreRequest.del(`/${username}/events/${id}`).set('Authorization', personalToken);
      await coreRequest.del(`/${username}/events/${id}`).set('Authorization', personalToken);
      deletedIds.push(id);
      await new Promise((resolve) => setTimeout(resolve, 20)); // distinct deletion times
    }
    await coreRequest.del(`/${username}/streams/dlsc-gone`).set('Authorization', personalToken);
    await coreRequest.del(`/${username}/streams/dlsc-gone`).set('Authorization', personalToken).query({ mergeEventsWithParent: false });
  });

  after(async function () {
    await fixtures.clean();
  });

  it('[DLS1] the personal access and a `*` read app get the records', async function () {
    for (const token of [personalToken, await app([{ streamId: '*', level: 'read' }])]) {
      const res = await deletions(token);
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));
      for (const id of deletedIds) assert.ok(res.body.eventDeletions.some((d) => d.id === id), id);
      const streams = await streamDeletions(token);
      assert.ok(streams.body.streamDeletions.some((d) => d.id === 'dlsc-gone'), JSON.stringify(streams.body));
    }
  });

  it('[DLS2] an access reading part of the store gets none', async function () {
    const scoped = [
      [{ streamId: 'dlsc-a', level: 'read' }],
      [{ streamId: '*', level: 'read' }, { streamId: 'dlsc-b', level: 'none' }],
      [{ streamId: '*', level: 'read' }, { streamId: 'dlsc-b', level: 'create-only' }]
    ];
    for (const permissions of scoped) {
      const token = await app(permissions);
      const res = await deletions(token);
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));
      assert.deepStrictEqual(res.body.eventDeletions, [], JSON.stringify(permissions));
      const streams = await streamDeletions(token);
      assert.deepStrictEqual(streams.body.streamDeletions, [], JSON.stringify(permissions));
    }
  });

  it('[DLS3] limit, skip and sortAscending apply to the records', async function () {
    const all = (await deletions(personalToken, { sortAscending: true })).body.eventDeletions
      .filter((d) => deletedIds.includes(d.id)).map((d) => d.id);
    assert.deepStrictEqual(all, deletedIds, 'oldest deletion first');
    const desc = (await deletions(personalToken)).body.eventDeletions.map((d) => d.id).filter((id) => deletedIds.includes(id));
    assert.deepStrictEqual(desc, [...deletedIds].reverse(), 'newest deletion first by default');
    const limited = (await deletions(personalToken, { limit: 2, sortAscending: false })).body.eventDeletions;
    assert.strictEqual(limited.length, 2);
    const skipped = (await deletions(personalToken, { limit: 1, skip: 1, sortAscending: false })).body.eventDeletions;
    assert.deepStrictEqual(skipped.map((d) => d.id), [desc[1]]);
  });

  it('[DLS4] with streams kept on the record, only the readable ones pass', async function () {
    const access = {
      isPersonal: () => false,
      canGetEventsOnStream: async (streamId) => streamId === 'a',
      isStreamForbiddenForReading: async () => false,
      isStreamWithin: async () => false,
      getForcedStreamsGetEventsStreamIds: () => null
    };
    const records = [{ id: '1', streamIds: ['a'] }, { id: '2', streamIds: ['b'] }, { id: '3' }, { id: '4', streamIds: ['b', 'a'] }];
    const out = [];
    for await (const r of Readable.from(records).pipe(new ReadableDeletionsStream(access))) out.push(r.id);
    assert.deepStrictEqual(out, ['1', '4']);
  });

  // A record without streams at an id a caller can compute: to an access
  // reading the whole store, only when it reads where the plugin keeps the
  // events at such ids (the relationship record under the app scopes; the
  // ledgers and keys in the hidden members stream, which no `*` read reaches).
  it('[DLS8] a record without streams at a computable id passes only when its home stream is readable', async function () {
    const C = require('cmc/src/constants.ts');
    const { computableEventHomeStreamId } = require('business/src/accesses/computableEventIds.ts');
    // As a real `*` read answers: every stream, the hidden ones included (the
    // hidden regions are judged by the event reads, not by this method).
    let readsApps = true;
    const asked = [];
    const access = {
      isPersonal: () => false,
      canGetEventsOnStream: async (streamId) => { asked.push(streamId); return streamId === C.NS_APPS ? readsApps : true; },
      isStreamForbiddenForReading: async () => false,
      isStreamWithin: async () => false,
      getForcedStreamsGetEventsStreamIds: () => null
    };
    const ledgerIds = ['cmcml_x', 'cmcrh_x', 'cmcpk_v1', 'cmcrk_v1'];
    for (const id of ledgerIds) assert.strictEqual(computableEventHomeStreamId(id), null, id);
    assert.strictEqual(computableEventHomeStreamId('cmcrl_x'), C.NS_APPS);
    assert.strictEqual(computableEventHomeStreamId(cuid()), null);
    const records = [{ id: 'cmcrl_x' }, ...ledgerIds.map((id) => ({ id })), { id: 'random' }];
    const run = async (options) => {
      const out = [];
      for await (const r of Readable.from(records).pipe(new ReadableDeletionsStream(access, options))) out.push(r.id);
      return out;
    };
    assert.deepStrictEqual(await run({ keepRecordsWithoutStreams: true }), ['cmcrl_x', 'random']);
    assert.deepStrictEqual(asked, [C.NS_APPS], 'only the record asks for its home stream');
    // Kept out of the app scopes (an anchored access): the record is dropped too.
    readsApps = false;
    assert.deepStrictEqual(await run({ keepRecordsWithoutStreams: true }), ['random']);
    // The personal access gets them all; an access not reading the whole store none.
    assert.deepStrictEqual(await run({ keepRecordsWithoutStreams: true, keepComputableIdsWithoutStreams: true }), records.map((r) => r.id));
    assert.deepStrictEqual(await run({}), []);
  });

  // With streams kept on the record (keep-everything), a record is returned only
  // when the live event would be: one of its streams readable and none of them
  // withheld from the access.
  it('[DLS5] a record that also sits in a stream withheld from the access is not returned', async function () {
    const { injectTestConfigSnapshot } = require('test-helpers');
    const deleted = timestamp.now();
    const both = cuid();
    const readableOnly = cuid();
    const base = { type: 'note/txt', time: deleted, created: deleted, createdBy: 'dlsc', modified: deleted, modifiedBy: 'dlsc', deleted };
    await fixturesUser.event(Object.assign({ id: both, streamIds: ['dlsc-a', 'dlsc-b'] }, base));
    await fixturesUser.event(Object.assign({ id: readableOnly, streamIds: ['dlsc-a'] }, base));
    const restore = injectTestConfigSnapshot({ versioning: { deletionMode: 'keep-everything' } });
    try {
      for (const level of ['none', 'create-only']) {
        const token = await app([{ streamId: 'dlsc-a', level: 'read' }, { streamId: 'dlsc-b', level }]);
        const res = await deletions(token);
        assert.strictEqual(res.status, 200, JSON.stringify(res.body));
        const ids = res.body.eventDeletions.map((d) => d.id);
        assert.ok(ids.includes(readableOnly), level + ': ' + JSON.stringify(ids));
        assert.ok(!ids.includes(both), level + ': ' + JSON.stringify(ids));
      }
    } finally {
      restore();
    }
  });

  // Reading the whole store does not reach the plugin-internal subtrees (hidden
  // regions), with streams kept on the record, for any access, the personal one
  // included; a consumed shared secret of another access reaches the personal
  // access only.
  it('[DLS6] a `*` read app does not get the records of plugin-internal streams', async function () {
    const { injectTestConfigSnapshot } = require('test-helpers');
    const deleted = timestamp.now();
    const base = { type: 'note/txt', time: deleted, created: deleted, createdBy: 'dlsc', modified: deleted, modifiedBy: 'dlsc', deleted };
    const readable = cuid();
    const internal = [cuid(), cuid(), cuid()];
    await fixturesUser.event(Object.assign({ id: readable, streamIds: ['dlsc-a'] }, base));
    await fixturesUser.event(Object.assign({ id: internal[0], streamIds: [':_cmc:_internal'] }, base));
    await fixturesUser.event(Object.assign({ id: internal[1], streamIds: [':_delegation:_internal'] }, base));
    // a consumed shared secret of another access
    await fixturesUser.event(Object.assign({ id: internal[2], streamIds: [':_shared-secrets:' + cuid()] }, base));
    const restore = injectTestConfigSnapshot({ versioning: { deletionMode: 'keep-everything' } });
    try {
      const appRes = await deletions(await app([{ streamId: '*', level: 'read' }]));
      assert.strictEqual(appRes.status, 200, JSON.stringify(appRes.body));
      const appIds = appRes.body.eventDeletions.map((d) => d.id);
      assert.ok(appIds.includes(readable), JSON.stringify(appIds));
      for (const id of deletedIds) assert.ok(appIds.includes(id), 'record without streams: ' + id);
      for (const id of internal) assert.ok(!appIds.includes(id), 'internal: ' + JSON.stringify(appIds));

      const personalRes = await deletions(personalToken);
      assert.strictEqual(personalRes.status, 200, JSON.stringify(personalRes.body));
      const personalIds = personalRes.body.eventDeletions.map((d) => d.id);
      for (const id of [readable, internal[2], ...deletedIds]) assert.ok(personalIds.includes(id), 'personal: ' + id);
      for (const id of internal.slice(0, 2)) assert.ok(!personalIds.includes(id), 'personal, hidden region: ' + id);
    } finally {
      restore();
    }
    // records kept with streams under keep-everything, read in another mode
    const later = (await deletions(await app([{ streamId: '*', level: 'read' }]))).body.eventDeletions.map((d) => d.id);
    for (const id of [readable, ...deletedIds]) assert.ok(later.includes(id), 'other mode: ' + id);
    for (const id of internal) assert.ok(!later.includes(id), 'other mode, internal: ' + JSON.stringify(later));
  });

  // Stream deletion records name only the stream: the ones of plugin-internal
  // streams (hidden regions) are returned to no access, those of emails streams
  // to the personal access only.
  it('[DLS7] a `*` read app does not get the stream records of plugin-internal or emails streams', async function () {
    const deleted = timestamp.now();
    const internal = [':_cmc:_internal:offer:' + cuid(), ':_delegation:_internal:' + cuid(), ':_emails:' + cuid()];
    for (const id of internal) await fixturesUser.stream({ id, name: id, deleted });

    const appRes = await streamDeletions(await app([{ streamId: '*', level: 'read' }]));
    assert.strictEqual(appRes.status, 200, JSON.stringify(appRes.body));
    const appIds = appRes.body.streamDeletions.map((d) => d.id);
    assert.ok(appIds.includes('dlsc-gone'), JSON.stringify(appIds));
    for (const id of internal) assert.ok(!appIds.includes(id), 'internal: ' + JSON.stringify(appIds));

    const personalRes = await streamDeletions(personalToken);
    assert.strictEqual(personalRes.status, 200, JSON.stringify(personalRes.body));
    const personalIds = personalRes.body.streamDeletions.map((d) => d.id);
    for (const id of ['dlsc-gone', internal[2]]) assert.ok(personalIds.includes(id), 'personal: ' + id);
    for (const id of internal.slice(0, 2)) assert.ok(!personalIds.includes(id), 'personal, hidden region: ' + id);
  });
});
