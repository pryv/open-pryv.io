/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * [MGU] The managed store through the API, for the personal token and the
 * accesses it creates: every events and streams method against managed ids
 * (canonical and alias spellings) gets what the user policy gives and
 * nothing more; a platform access gets its own permissions there and nothing
 * of the account. Runs only on a core where the managed store is mounted
 * (`managedStorage.active`). The platform access is written storage-direct
 * here, with its marker.
 */

/* global initTests, initCore, coreRequest, getNewFixture, assert, cuid */

const { getMall } = require('mall');
const { setPolicySourceForTests } = require('business/src/accesses/managedStorePolicy.ts');

const M = (id) => ':_managed:' + id;

describe('[MGU] managed store: the personal token and its accesses', function () {
  this.timeout(30000);

  let fixtures, username, personal, rootToken, capped, diaryId;
  const eventIds = {};

  function setPolicy (permissions) {
    setPolicySourceForTests({ active: true, permissions });
  }

  before(async function () {
    await initTests();
    await initCore();
    const mall = await getMall();
    if (!mall.storesById.has('_managed')) return this.skip();

    fixtures = getNewFixture();
    username = cuid();
    personal = cuid();
    rootToken = cuid();
    capped = cuid();
    diaryId = 'diary-' + username;
    const user = await fixtures.user(username);
    await user.stream({ id: diaryId, name: 'Diary' });
    await user.access({ token: personal, type: 'personal' });
    await user.session(personal);
    await user.access({
      token: rootToken,
      type: 'app',
      name: 'platform:root',
      permissions: [{ streamId: M(''), level: 'manage' }],
      clientData: { managedStorage: { role: 'root' } }
    });
    await user.access({
      token: capped,
      type: 'app',
      name: 'mgu-capped',
      permissions: [{ streamId: M(''), level: 'contribute' }, { streamId: diaryId, level: 'read' }]
    });

    setPolicy([]);
    for (const [id, parentId] of [['usage', ''], ['usage-llm', 'usage'], ['budget', ''], ['secret', '']]) {
      const res = await api('post', 'streams', rootToken).send({ id: M(id), name: id, parentId: M(parentId) });
      assert.equal(res.status, 201, 'root creates ' + id + ': ' + JSON.stringify(res.body));
    }
    for (const id of ['usage', 'usage-llm', 'budget', 'secret']) {
      const res = await api('post', 'events', rootToken).send({ streamIds: [M(id)], type: 'count/generic', content: 1 });
      assert.equal(res.status, 201, 'root writes in ' + id + ': ' + JSON.stringify(res.body));
      eventIds[id] = res.body.event.id;
    }
  });

  beforeEach(() => setPolicy([
    { streamId: M('usage'), level: 'read' },
    { streamId: M('budget'), level: 'read' },
    { streamId: M('secret'), level: 'none' }
  ]));

  after(async () => {
    setPolicySourceForTests(null);
    if (fixtures != null) await fixtures.clean();
  });

  function api (method, path, token) {
    return coreRequest[method]('/' + username + '/' + path).set('Authorization', token);
  }
  async function eventsOf (token, streams) {
    const query = { limit: 100 };
    if (streams != null) query.streams = JSON.stringify(streams);
    return await api('get', 'events', token).query(query);
  }
  const idsOf = (res) => (res.body.events ?? []).map((e) => e.id).sort();

  it('[MGU1] events.get: explicit managed streams give what the policy reads, the root only the readable part', async () => {
    let res = await eventsOf(personal, [M('usage')]);
    assert.equal(res.status, 200);
    assert.deepEqual(idsOf(res), [eventIds.usage, eventIds['usage-llm']].sort());
    res = await eventsOf(personal, [M('secret')]);
    assert.equal(res.status, 403);
    res = await eventsOf(personal, [M('')]);
    assert.equal(res.status, 200);
    assert.deepEqual(idsOf(res), [eventIds.usage, eventIds['usage-llm'], eventIds.budget].sort());
  });

  it('[MGU2] events.get without streams never includes the managed store', async () => {
    for (const token of [personal, capped, rootToken]) {
      const res = await eventsOf(token, null);
      assert.equal(res.status, 200);
      for (const id of Object.values(eventIds)) assert.ok(!idsOf(res).includes(id), 'implicit read of ' + id);
    }
  });

  it('[MGU3] events.getOne / create / update / delete with the personal token', async () => {
    assert.equal((await api('get', 'events/' + eventIds['usage-llm'], personal)).status, 200);
    assert.equal((await api('get', 'events/' + eventIds.secret, personal)).status, 403);
    for (const id of ['usage', 'budget', 'secret', '']) {
      const res = await api('post', 'events', personal).send({ streamIds: [M(id)], type: 'count/generic', content: 9 });
      assert.equal(res.status, 403, 'create in ' + id);
    }
    assert.equal((await api('put', 'events/' + eventIds.usage, personal).send({ content: 9 })).status, 403);
    assert.equal((await api('put', 'events/' + eventIds.usage, personal).send({ streamIds: [diaryId] })).status, 403);
    assert.equal((await api('delete', 'events/' + eventIds.usage, personal)).status, 403);
    assert.equal((await api('get', 'events/' + eventIds.usage, rootToken)).body.event.content, 1, 'unchanged');
  });

  it('[MGU4] streams.create / update / delete / move with the personal token', async () => {
    assert.equal((await api('post', 'streams', personal).send({ id: M('x1'), name: 'x1', parentId: M('usage') })).status, 403);
    assert.equal((await api('post', 'streams', personal).send({ id: M('x2'), name: 'x2', parentId: M('') })).status, 403);
    assert.equal((await api('post', 'streams', personal).send({ id: M('x3'), name: 'x3' })).status, 403, 'at the top: judged on the store root');
    assert.equal((await api('put', 'streams/' + M('usage'), personal).send({ name: 'renamed' })).status, 403);
    assert.equal((await api('put', 'streams/' + M('usage-llm'), personal).send({ parentId: null })).status, 403);
    assert.equal((await api('put', 'streams/' + M('usage-llm'), personal).send({ parentId: M('budget') })).status, 403);
    assert.equal((await api('delete', 'streams/' + M('usage'), personal)).status, 403);
  });

  it('[MGU5] streams.get: never at the root, a readable parent lists, a withheld one does not', async () => {
    let res = await api('get', 'streams', personal);
    assert.equal(res.status, 200);
    assert.ok(!res.body.streams.some((s) => s.id === M('')), 'the store root is not listed');
    res = await api('get', 'streams', personal).query({ parentId: M('usage') });
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.streams.map((s) => s.id), [M('usage-llm')]);
    assert.equal((await api('get', 'streams', personal).query({ parentId: M('secret') })).status, 403);
    assert.equal((await api('get', 'streams', personal).query({ parentId: M('') })).status, 403);
  });

  it('[MGU6] alias spellings are judged as the stream they name', async () => {
    assert.equal((await api('post', 'events', personal).send({ streamIds: [':local::_managed:usage'], type: 'count/generic', content: 9 })).status, 403);
    assert.equal((await eventsOf(personal, [':local::_managed:secret'])).status, 403);
    assert.equal((await api('post', 'streams', personal).send({ id: 'x4', name: 'x4', parentId: ':local::_managed:usage' })).status, 403);
  });

  it('[MGU7] accesses.create: the holder hands on at most the policy; what it creates is capped', async () => {
    const create = (name, permissions) => api('post', 'accesses', personal).send({ name, type: 'app', permissions });
    assert.equal((await create('mgu-w1', [{ streamId: M('usage'), level: 'contribute' }])).status, 403);
    assert.equal((await create('mgu-w2', [{ streamId: M('secret'), level: 'read' }])).status, 403);
    assert.equal((await create('mgu-w3', [{ streamId: M(''), level: 'read' }])).status, 403);
    const ok = await create('mgu-r1', [{ streamId: M('usage'), level: 'read' }]);
    assert.equal(ok.status, 201, JSON.stringify(ok.body));
    const token = ok.body.access.token;
    assert.deepEqual(idsOf(await eventsOf(token, [M('usage')])), [eventIds.usage, eventIds['usage-llm']].sort());
    assert.equal((await api('post', 'events', token).send({ streamIds: [M('usage')], type: 'count/generic', content: 9 })).status, 403);
    // Narrowing the policy narrows it at once.
    setPolicy([{ streamId: M('budget'), level: 'read' }]);
    assert.equal((await eventsOf(token, [M('usage')])).status, 403);
  });

  it('[MGU8] an app holding contribute on the store root is capped by the policy', async () => {
    assert.equal((await eventsOf(capped, [M('usage')])).status, 200);
    assert.equal((await eventsOf(capped, [M('secret')])).status, 403);
    assert.equal((await api('post', 'events', capped).send({ streamIds: [M('usage')], type: 'count/generic', content: 9 })).status, 403);
    assert.equal((await eventsOf(capped, [diaryId])).status, 200, 'its own grant elsewhere is unchanged');
  });

  it('[MGU9] a policy change applies at once to the personal token', async () => {
    assert.equal((await eventsOf(personal, [M('usage')])).status, 200);
    setPolicy([]);
    assert.equal((await eventsOf(personal, [M('usage')])).status, 403);
    assert.equal((await api('get', 'events/' + eventIds.usage, personal)).status, 403);
  });

  it('[MGU10] the platform access: its permissions on the store, nothing of the account', async () => {
    assert.equal((await eventsOf(rootToken, [M('secret')])).status, 200);
    assert.equal((await api('get', 'events/' + eventIds.secret, rootToken)).status, 200);
    assert.equal((await eventsOf(rootToken, [diaryId])).status, 403);
    assert.equal((await api('post', 'events', rootToken).send({ streamIds: [diaryId], type: 'count/generic', content: 9 })).status, 403);
    assert.equal((await api('post', 'streams', rootToken).send({ id: 'mgu-local-' + username, name: 'l' })).status, 403);
  });
});
