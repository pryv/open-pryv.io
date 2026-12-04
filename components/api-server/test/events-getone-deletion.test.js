/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/* global initTests, initCore, coreRequest, getNewFixture, assert, cuid */

/**
 * [EGDR] events.getOne on a deletion record (no streams kept) applies the rule
 * of the deletions listing: shown to an access that reads the whole store,
 * unknown to any other.
 */
describe('[EGDR] events.getOne on a deletion record', function () {
  let fixtures, username, personalToken, streamToken, starToken, deletedId;

  before(async function () {
    await initTests();
    await initCore();
    fixtures = getNewFixture();
    username = cuid();
    const user = await fixtures.user(username);
    await user.stream({ id: 'egdr-s', name: 'S' });
    personalToken = cuid();
    await user.access({ type: 'personal', token: personalToken });
    await user.session(personalToken);
    streamToken = cuid();
    await user.access({ type: 'app', token: streamToken, name: 'egdr-stream', permissions: [{ streamId: 'egdr-s', level: 'read' }] });
    starToken = cuid();
    await user.access({ type: 'app', token: starToken, name: 'egdr-star', permissions: [{ streamId: '*', level: 'read' }] });
    const created = await coreRequest.post(`/${username}/events`).set('Authorization', personalToken)
      .send({ streamIds: ['egdr-s'], type: 'note/txt', content: 'to delete' });
    assert.strictEqual(created.status, 201, JSON.stringify(created.body));
    deletedId = created.body.event.id;
    for (let i = 0; i < 2; i++) {
      const del = await coreRequest.delete(`/${username}/events/${deletedId}`).set('Authorization', personalToken);
      assert.strictEqual(del.status, 200, JSON.stringify(del.body));
    }
  });

  after(async function () {
    await fixtures.clean();
  });

  function getOne (token, query = {}) {
    return coreRequest.get(`/${username}/events/${deletedId}`).set('Authorization', token).query(query);
  }

  it('[EGDR1] an access that reads part of the store: unknown, with or without its history', async function () {
    for (const query of [{}, { includeHistory: true }]) {
      const res = await getOne(streamToken, query);
      assert.strictEqual(res.status, 404, JSON.stringify(res.body));
      assert.strictEqual(res.body.error?.id, 'unknown-resource');
      assert.strictEqual(res.body.event, undefined);
    }
  });

  it('[EGDR2] the personal access and an access that reads the whole store still see when it was deleted', async function () {
    for (const token of [personalToken, starToken]) {
      const res = await getOne(token);
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));
      assert.strictEqual(res.body.event.id, deletedId);
      assert.ok(res.body.event.deleted != null, JSON.stringify(res.body));
    }
  });
});
