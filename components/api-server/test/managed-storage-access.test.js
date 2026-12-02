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

  let fixtures, holderUser, username, personal, rootToken, capped, diaryId;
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
    const user = holderUser = await fixtures.user(username);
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
    // withheld (`none`): as an absent stream
    res = await eventsOf(personal, [M('secret')]);
    assert.equal(res.status, 400);
    assert.equal(res.body.error.id, 'unknown-referenced-resource');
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
    for (const id of ['usage', 'budget', '']) {
      const res = await api('post', 'events', personal).send({ streamIds: [M(id)], type: 'count/generic', content: 9 });
      assert.equal(res.status, 403, 'create in ' + id);
    }
    // withheld (`none`): as an absent stream
    assert.equal((await api('post', 'events', personal).send({ streamIds: [M('secret')], type: 'count/generic', content: 9 })).status, 400);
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
    assert.equal((await api('get', 'streams', personal).query({ parentId: M('secret') })).status, 400, 'withheld: as an absent stream');
    // the store root: the readable part only (the policy holds no store-root entry)
    res = await api('get', 'streams', personal).query({ parentId: M('') });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.deepEqual(res.body.streams.map((s) => s.id).sort(), [M('budget'), M('usage')]);
  });

  it('[MGU14] streams.get at the store root lists the readable part: the guide\'s policy (no store-root entry), the holder and its apps; nothing widened', async () => {
    const guidePolicy = [{ streamId: M('usage'), level: 'read' }, { streamId: M('budget'), level: 'read' }];
    const listRoot = (token, parentId = M('')) => api('get', 'streams', token).query({ parentId });
    /** Every id of a stream tree. */
    const allIds = (streams) => streams.flatMap((s) => [s.id, ...allIds(s.children ?? [])]);
    function assertReadablePart (res, what) {
      assert.equal(res.status, 200, what + ': ' + JSON.stringify(res.body));
      assert.deepEqual(res.body.streams.map((s) => s.id).sort(), [M('budget'), M('usage')], what);
      assert.deepEqual(allIds(res.body.streams).sort(), [M('budget'), M('usage'), M('usage-llm')], what);
      for (const s of res.body.streams) assert.equal(s.parentId, null, what + ': the store root is not listable, so no parent shown');
    }
    setPolicy(guidePolicy);
    assertReadablePart(await listRoot(personal), 'personal');
    assertReadablePart(await listRoot(personal, ':local::_managed:'), 'personal, alias spelling of the root');
    // an app holding contribute on the store root, capped by the policy
    assertReadablePart(await listRoot(capped), 'capped app');
    // an app the holder made, reading `usage` only: that subtree only
    const created = await api('post', 'accesses', personal).send({ name: 'mgu-list-' + cuid().slice(-6), type: 'app', permissions: [{ streamId: M('usage'), level: 'read' }] });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const usageApp = created.body.access.token;
    let res = await listRoot(usageApp);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.deepEqual(allIds(res.body.streams).sort(), [M('usage'), M('usage-llm')]);
    // a stream and its descendant both covered: listed once
    setPolicy([...guidePolicy, { streamId: M('usage-llm'), level: 'read' }]);
    assertReadablePart(await listRoot(personal), 'personal, nested entries');
    // a descendant only: listed without its parent
    setPolicy([{ streamId: M('usage-llm'), level: 'read' }]);
    res = await listRoot(personal);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.deepEqual(res.body.streams.map((s) => [s.id, s.parentId]), [[M('usage-llm'), null]]);
    // negative: nothing readable there, refused as before (and as an app reading nothing of the store)
    setPolicy(guidePolicy);
    const noManaged = await api('post', 'accesses', personal).send({ name: 'mgu-none-' + cuid().slice(-6), type: 'app', permissions: [{ streamId: diaryId, level: 'read' }] });
    assert.equal(noManaged.status, 201, JSON.stringify(noManaged.body));
    const secretOnly = cuid();
    await holderUser.access({ token: secretOnly, type: 'app', name: 'mgu-secret-only', permissions: [{ streamId: M('secret'), level: 'read' }] });
    for (const [token, what] of [[noManaged.body.access.token, 'app without managed grant'], [secretOnly, 'app whose grant the policy does not cover']]) {
      res = await listRoot(token);
      assert.equal(res.status, 403, what + ': ' + JSON.stringify(res.body));
      assert.equal(res.body.error.id, 'forbidden');
    }
    setPolicy([]);
    for (const token of [personal, capped, usageApp]) assert.equal((await listRoot(token)).status, 403, 'empty policy: nothing to list');
    // the policy covering the store root: the whole tree but what it withholds (`none`)
    setPolicy([{ streamId: M(''), level: 'read' }, { streamId: M('secret'), level: 'none' }]);
    for (const [token, what] of [[personal, 'personal'], [capped, 'capped app']]) {
      res = await listRoot(token);
      assert.equal(res.status, 200, what + ': ' + JSON.stringify(res.body));
      const ids = allIds(res.body.streams);
      for (const id of [M('usage'), M('usage-llm'), M('budget')]) assert.ok(ids.includes(id), what + ' lists ' + id);
      assert.ok(!ids.includes(M('secret')), what + ': secret withheld');
    }
    // a withheld stream inside a listed subtree is not listed, trashed streams included (`state: 'all'`):
    // the policy's `none` on a child, for the holder and a capped app
    setPolicy([...guidePolicy, { streamId: M('usage-llm'), level: 'none' }]);
    for (const [token, what] of [[personal, 'personal'], [capped, 'capped app']]) {
      for (const state of [null, 'all']) {
        res = await api('get', 'streams', token).query(state == null ? { parentId: M('') } : { parentId: M(''), state });
        assert.equal(res.status, 200, what + ': ' + JSON.stringify(res.body));
        assert.deepEqual(allIds(res.body.streams).sort(), [M('budget'), M('usage')], what + ', state ' + state + ': usage-llm withheld');
      }
    }
    // an app's own `none` on a child of its grant
    setPolicy(guidePolicy);
    const ownNone = cuid();
    await holderUser.access({ token: ownNone, type: 'app', name: 'mgu-own-none-' + cuid().slice(-6), permissions: [{ streamId: M('usage'), level: 'read' }, { streamId: M('usage-llm'), level: 'none' }] });
    for (const state of [null, 'all']) {
      res = await api('get', 'streams', ownNone).query(state == null ? { parentId: M('') } : { parentId: M(''), state });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.deepEqual(allIds(res.body.streams), [M('usage')], 'own none, state ' + state);
    }
    // nothing more readable than before: the events reads are unchanged
    setPolicy(guidePolicy);
    assert.equal((await eventsOf(personal, [M('secret')])).status, 400);
    assert.equal((await eventsOf(capped, [M('secret')])).status, 400);
    assert.equal((await api('post', 'streams', personal).send({ id: M('x5'), name: 'x5', parentId: M('') })).status, 403, 'listing gives no write');
  });

  it('[MGU15] streams.get at the store root lists a readable stream under a withheld one, without its parent (trashed only with `state: \'all\'`)', async () => {
    const allIds = (streams) => streams.flatMap((s) => [s.id, ...allIds(s.children ?? [])]);
    const created = [];
    try {
      for (const id of ['secret-sub', 'secret-old']) {
        const res = await api('post', 'streams', rootToken).send({ id: M(id), name: id, parentId: M('secret') });
        assert.equal(res.status, 201, JSON.stringify(res.body));
        created.push(id);
      }
      assert.equal((await api('delete', 'streams/' + M('secret-old'), rootToken)).status, 200, 'trashed');
      setPolicy([
        { streamId: M('usage'), level: 'read' },
        { streamId: M('secret'), level: 'none' },
        { streamId: M('secret-sub'), level: 'read' },
        { streamId: M('secret-old'), level: 'read' }
      ]);
      for (const [token, what] of [[personal, 'personal'], [capped, 'capped app']]) {
        let res = await api('get', 'streams', token).query({ parentId: M('') });
        assert.equal(res.status, 200, what + ': ' + JSON.stringify(res.body));
        assert.deepEqual(res.body.streams.map((s) => [s.id, s.parentId]).sort(), [[M('secret-sub'), null], [M('usage'), null]], what);
        assert.deepEqual(allIds(res.body.streams).sort(), [M('secret-sub'), M('usage'), M('usage-llm')], what);
        res = await api('get', 'streams', token).query({ parentId: M(''), state: 'all' });
        assert.equal(res.status, 200, what + ': ' + JSON.stringify(res.body));
        assert.deepEqual(res.body.streams.map((s) => [s.id, s.parentId]).sort(), [[M('secret-old'), null], [M('secret-sub'), null], [M('usage'), null]], what + ', state all');
        assert.ok(!allIds(res.body.streams).includes(M('secret')), what + ': secret withheld');
      }
    } finally {
      for (const id of created) {
        for (let i = 0; i < 2; i++) await api('delete', 'streams/' + M(id), rootToken); // trashed, then deleted
      }
    }
  });

  it('[MGU16] streams.get at the account root: the holder lists nothing of the store, an app its own grants there (capped, withheld streams excluded)', async () => {
    const allIds = (streams) => streams.flatMap((s) => [s.id, ...allIds(s.children ?? [])]);
    const managedIds = (res) => allIds(res.body.streams).filter((id) => id.startsWith(M(''))).sort();
    let res = await api('get', 'streams', personal);
    assert.equal(res.status, 200);
    assert.deepEqual(managedIds(res), [], 'personal');
    const usageApp = cuid();
    await holderUser.access({ token: usageApp, type: 'app', name: 'mgu-root-usage-' + cuid().slice(-6), permissions: [{ streamId: M('usage'), level: 'read' }, { streamId: diaryId, level: 'read' }] });
    res = await api('get', 'streams', usageApp);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.deepEqual(managedIds(res), [M('usage'), M('usage-llm')], 'an app: its own grant');
    assert.equal(res.body.streams.find((s) => s.id === M('usage'))?.parentId, null);
    setPolicy([{ streamId: M('usage'), level: 'read' }, { streamId: M('usage-llm'), level: 'none' }]);
    res = await api('get', 'streams', usageApp);
    assert.deepEqual(managedIds(res), [M('usage')], 'the policy withholds usage-llm');
    setPolicy([{ streamId: M('budget'), level: 'read' }]);
    res = await api('get', 'streams', usageApp);
    assert.deepEqual(managedIds(res), [], 'a grant the policy does not cover');
    res = await api('get', 'streams', capped);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.deepEqual(managedIds(res), [], 'a store-root grant the policy does not cover');
    // a store-root grant, the policy covering the root: the store's tree but what the policy withholds
    setPolicy([{ streamId: M(''), level: 'read' }, { streamId: M('secret'), level: 'none' }]);
    res = await api('get', 'streams', capped);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.deepEqual(managedIds(res), [M(''), M('budget'), M('usage'), M('usage-llm')], 'store root covered');
    assert.deepEqual(managedIds(await api('get', 'streams', personal)), [], 'personal, store root covered');
  });

  it('[MGU6] alias spellings are judged as the stream they name', async () => {
    assert.equal((await api('post', 'events', personal).send({ streamIds: [':local::_managed:usage'], type: 'count/generic', content: 9 })).status, 403);
    assert.equal((await eventsOf(personal, [':local::_managed:secret'])).status, 400, 'withheld: as an absent stream');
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
    // Narrowing the policy narrows it at once: the stream is then withheld (as absent).
    setPolicy([{ streamId: M('budget'), level: 'read' }]);
    assert.equal((await eventsOf(token, [M('usage')])).status, 400);
  });

  it('[MGU8] an app holding contribute on the store root is capped by the policy', async () => {
    assert.equal((await eventsOf(capped, [M('usage')])).status, 200);
    assert.equal((await eventsOf(capped, [M('secret')])).status, 400, 'policy `none`: withheld, as an absent stream');
    assert.equal((await api('post', 'events', capped).send({ streamIds: [M('usage')], type: 'count/generic', content: 9 })).status, 403);
    assert.equal((await eventsOf(capped, [diaryId])).status, 200, 'its own grant elsewhere is unchanged');
  });

  it('[MGU9] a policy change applies at once to the personal token', async () => {
    assert.equal((await eventsOf(personal, [M('usage')])).status, 200);
    setPolicy([]);
    assert.equal((await eventsOf(personal, [M('usage')])).status, 400, 'withheld now: as an absent stream');
    assert.equal((await api('get', 'events/' + eventIds.usage, personal)).status, 403);
  });

  it('[MGU11] a withheld managed stream answers exactly as an absent one, on every method naming it (no existence oracle)', async () => {
    const absent = 'nope-' + cuid().slice(-8).toLowerCase();
    /** Status and error id of each call naming `id`, for `token`. */
    async function answers (token, id) {
      const calls = {
        'events.get': () => eventsOf(token, [M(id)]),
        'events.create': () => api('post', 'events', token).send({ streamIds: [M(id)], type: 'count/generic', content: 9 }),
        'events.update (streamIds)': () => api('put', 'events/' + eventIds.usage, token).send({ streamIds: [M(id)] }),
        'streams.get (parentId)': () => api('get', 'streams', token).query({ parentId: M(id) }),
        'streams.create (parentId)': () => api('post', 'streams', token).send({ name: 'x-' + cuid().slice(-6), parentId: M(id) }),
        'streams.update': () => api('put', 'streams/' + M(id), token).send({ name: 'renamed' }),
        'streams.update (parentId)': () => api('put', 'streams/' + M('usage-llm'), token).send({ parentId: M(id) }),
        'streams.delete': () => api('delete', 'streams/' + M(id), token)
      };
      const out = {};
      for (const [name, call] of Object.entries(calls)) {
        const res = await call();
        out[name] = res.status + ' ' + res.body.error?.id;
      }
      return out;
    }
    // `secret` (policy `none`) and `other` (not covered, the store root not covered either)
    const created = await api('post', 'streams', rootToken).send({ id: M('other-' + username.slice(-6).toLowerCase()), name: 'other', parentId: M('') });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const other = created.body.stream.id.slice(M('').length);
    for (const policy of [
      [{ streamId: M('usage'), level: 'read' }, { streamId: M('secret'), level: 'none' }],
      // the store root covered: an absent id takes the root's level in a walk
      [{ streamId: M(''), level: 'read' }, { streamId: M('secret'), level: 'none' }, { streamId: M('usage'), level: 'manage' }],
      [{ streamId: M(''), level: 'manage' }, { streamId: M('secret'), level: 'none' }]
    ]) {
      setPolicy(policy);
      const expected = await answers(personal, absent);
      for (const v of Object.values(expected)) assert.ok(!v.startsWith('403'), 'an absent id is never forbidden: ' + JSON.stringify(expected));
      assert.deepEqual(await answers(personal, 'secret'), expected, 'secret, policy ' + JSON.stringify(policy));
      if (!policy.some((p) => p.streamId === M(''))) {
        assert.deepEqual(await answers(personal, other), expected, 'not covered, policy ' + JSON.stringify(policy));
      }
      // an app the holder made, holding manage on the store root: capped the same way
      assert.deepEqual(await answers(capped, 'secret'), await answers(capped, absent), 'capped app, policy ' + JSON.stringify(policy));
    }
    // the platform access is not concerned: its own permissions decide (secret exists for it)
    setPolicy([]);
    assert.equal((await eventsOf(rootToken, [M('secret')])).status, 200);
  });

  it('[MGU12] a permission walk reads the managed tree once per access object, and still finds a stream created after', async () => {
    const AccessLogic = require('business/src/accesses/AccessLogic.ts').default;
    const mall = await getMall();
    const deep = ['d1', 'd2', 'd3', 'd4'].map((d) => d + '-' + username.slice(-6).toLowerCase());
    let parent = '';
    for (const id of deep) {
      const res = await api('post', 'streams', rootToken).send({ id: M(id), name: id, parentId: M(parent) });
      assert.equal(res.status, 201, JSON.stringify(res.body));
      parent = id;
    }
    setPolicy([{ streamId: M(deep[0]), level: 'read' }]);
    const userId = (await (await require('business/src/users/index.ts').getUsersRepository()).getUserIdForUsername(username));
    const counts = { tree: 0, one: 0 };
    const get = mall.streams.get;
    const getOne = mall.streams.getOneWithNoChildren;
    mall.streams.get = function (...args) { if (args[1]?.storeId === '_managed') counts.tree++; return get.apply(this, args); };
    mall.streams.getOneWithNoChildren = function (...args) { if (args[2] === '_managed') counts.one++; return getOne.apply(this, args); };
    try {
      const holder = new AccessLogic(userId, { id: 'p-' + cuid(), type: 'personal', token: personal });
      await holder.loadPermissions();
      assert.equal(await holder.canGetEventsOnStream(deep[3], '_managed'), true);
      assert.equal(await holder.canGetEventsOnStream(deep[2], '_managed'), true);
      assert.equal(await holder.canGetEventsOnStream('usage', '_managed'), false);
      assert.deepEqual(counts, { tree: 1, one: 0 }, 'one read of the tree, no stream-by-stream read');
      // a stream created after the read: read on its own, found
      const late = 'late-' + username.slice(-6).toLowerCase();
      const res = await api('post', 'streams', rootToken).send({ id: M(late), name: late, parentId: M(deep[3]) });
      assert.equal(res.status, 201, JSON.stringify(res.body));
      assert.equal(await holder.canGetEventsOnStream(late, '_managed'), true);
      assert.ok(counts.one >= 1, 'the unknown stream was read');
    } finally {
      mall.streams.get = get;
      mall.streams.getOneWithNoChildren = getOne;
    }
  });

  it('[MGU13] a scoped webhook of an app of the holder learns nothing more of a managed stream once the policy no longer gives it', async () => {
    setPolicy([{ streamId: M('usage'), level: 'read' }]);
    const app = await api('post', 'accesses', personal).send({ name: 'mgu-hook-' + cuid().slice(-6), type: 'app', permissions: [{ streamId: M('usage'), level: 'read' }] });
    assert.equal(app.status, 201, JSON.stringify(app.body));
    const hook = await api('post', 'webhooks', app.body.access.token).send({ url: 'https://mgu-hook.example/hook', scopes: { s: { kind: 'events', query: { streams: [M('usage')] } } } });
    assert.equal(hook.status, 201, JSON.stringify(hook.body));
    const storageLayer = await require('storage').getStorageLayer();
    const repository = new (require('business').webhooks.Repository)(storageLayer.webhooks, storageLayer.events, storageLayer.accesses);
    const userId = await (await require('business/src/users/index.ts').getUsersRepository()).getUserIdForUsername(username);
    // A copy of the stored webhook listening here, its calls recorded instead of made.
    const webhook = await repository.getById({ id: userId, username }, hook.body.webhook.id);
    const sent = [];
    // the prepared scope names the streams as a change signal carries them
    assert.deepEqual(webhook.scopes.s.prepared.streams, [[{ any: [M('usage'), M('usage-llm')] }]]);
    webhook.send = async (key) => { sent.push(key); };
    webhook.startListenting(username);
    const write = async () => {
      const res = await api('post', 'events', rootToken).send({ streamIds: [M('usage-llm')], type: 'count/generic', content: 1 });
      assert.equal(res.status, 201, JSON.stringify(res.body));
      for (let i = 0; i < 20; i++) await new Promise((resolve) => setTimeout(resolve, 10));
    };
    try {
      await write();
      assert.deepEqual(sent, ['s'], 'the scope matches while the policy gives it');
      setPolicy([{ streamId: M('budget'), level: 'read' }]);
      await write();
      assert.deepEqual(sent, ['s'], 'nothing once the policy no longer gives it');
      setPolicy([{ streamId: M('usage'), level: 'read' }]);
      await write();
      assert.deepEqual(sent, ['s', 's'], 'again once the policy gives it back');
    } finally {
      webhook.pubsubTurnOffListener?.();
      webhook.pubsubTurnOffListener = null;
    }
  });

  it('[MGU10] the platform access: its permissions on the store, nothing of the account', async () => {
    assert.equal((await eventsOf(rootToken, [M('secret')])).status, 200);
    assert.equal((await api('get', 'events/' + eventIds.secret, rootToken)).status, 200);
    assert.equal((await eventsOf(rootToken, [diaryId])).status, 403);
    assert.equal((await api('post', 'events', rootToken).send({ streamIds: [diaryId], type: 'count/generic', content: 9 })).status, 403);
    assert.equal((await api('post', 'streams', rootToken).send({ id: 'mgu-local-' + username, name: 'l' })).status, 403);
  });
});
