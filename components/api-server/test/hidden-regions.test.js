/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * Hidden stream regions: the plugin-internal subtrees of the consent plugin
 * (`:_cmc:_internal`) and of account delegation (`:_delegation:_internal`)
 * are never returned by an API read, to any access (the personal one
 * included), whatever its permissions. A permission inside a region is
 * refused when an access is created or updated, and ignored on read if one is
 * stored anyway. The one read exception: a consent-link capability access
 * reads the offer of its own capability through events.get.
 * Hidden account fields (configuration `isShown: false`) are a separate rule,
 * checked here as unchanged.
 */

/* global initTests, initCore, coreRequest, getNewFixture, assert, cuid, withInjectedConfig */

const timestamp = require('unix-timestamp');
const fs = require('fs');
const os = require('os');
const nodePath = require('path');
const { getMall } = require('mall');
const { getUsersRepository } = require('business/src/users/index.ts');

describe('[HDNR] hidden stream regions', function () {
  this.timeout(120_000);

  const C = require('cmc');
  const D = require('delegation');
  const CMC_INTERNAL = C.NS_INTERNAL;
  const DELEGATION_INTERNAL = D.NS_INTERNAL;
  const CONTROLLED = D.controlledStreamId();
  const PLAIN = 'hdn-plain';
  const APP_SCOPE = C.NS_APPS + ':hdnapp';

  let fixtures, fixturesUser, mall, username, userId, personal;
  const tokens = {};
  const ids = {};
  let offers; // { [capabilityId]: { eventId, token } }
  let capA, capB;

  function isHidden (streamId) {
    const id = String(streamId).replace(/^(:local:)+/, '');
    return id === CMC_INTERNAL || id.startsWith(CMC_INTERNAL + ':') ||
      id === DELEGATION_INTERNAL || id.startsWith(DELEGATION_INTERNAL + ':');
  }
  function hiddenEvents (events) {
    return (events || []).filter((e) => (e.streamIds || []).some(isHidden));
  }
  function flatStreamIds (nodes, out = []) {
    for (const n of (nodes || [])) { out.push(n.id); flatStreamIds(n.children, out); }
    return out;
  }
  function eventsGet (token, query) {
    return coreRequest.get('/' + username + '/events').set('Authorization', token).query(Object.assign({ limit: 1000 }, query));
  }
  function eventPath (id) { return '/' + username + '/events/' + id; }

  async function requestCapability () {
    const res = await coreRequest.post('/' + username + '/events').set('Authorization', personal).send({
      streamIds: [APP_SCOPE],
      type: 'consent/request-cmc',
      content: {
        to: null,
        capabilityRequested: true,
        request: {
          title: { en: 'Hidden regions' },
          description: { en: 'Share data.' },
          consent: { en: 'I agree.' },
          permissions: [{ streamId: PLAIN, level: 'read' }]
        }
      }
    });
    assert.strictEqual(res.status, 201, JSON.stringify(res.body));
    const url = res.body.event.content.capabilityUrl;
    assert.ok(typeof url === 'string' && url.length > 0, JSON.stringify(res.body.event.content));
    return decodeURIComponent(new URL(url).username);
  }

  before(async function () {
    await initTests();
    await initCore();
    fixtures = getNewFixture();
    mall = await getMall();
    username = 'hdnr' + cuid().toLowerCase().slice(-10);
    personal = cuid();
    fixturesUser = await fixtures.user(username);
    await fixturesUser.access({ token: personal, type: 'personal' });
    await fixturesUser.session(personal);
    await fixturesUser.stream({ id: PLAIN, name: 'plain' });
    userId = await (await getUsersRepository()).getUserIdForUsername(username);
    await C.provisionUserStreams({ mall, userId, logger: { info () {}, warn () {}, debug () {}, error () {} } });
    await D.store.ensureParents(mall, userId);
    const scope = await coreRequest.post('/' + username + '/streams').set('Authorization', personal)
      .send({ id: APP_SCOPE, parentId: C.NS_APPS, name: 'hdn app' });
    assert.strictEqual(scope.status, 201, JSON.stringify(scope.body));

    async function seed (key, streamIds) {
      ids[key] = (await mall.events.create(userId, { streamIds, type: 'note/txt', content: key })).id;
    }
    await seed('cmcRetry', [C.NS_INTERNAL_RETRIES]);
    await seed('cmcInternalRoot', [CMC_INTERNAL]);
    await seed('controlled', [CONTROLLED]);
    await seed('delegationInternalRoot', [DELEGATION_INTERNAL]);
    await seed('cmcRoot', [C.NS]);
    await seed('delegationRoot', [D.NS]);
    await seed('plain', [PLAIN]);

    // Two consent-link capabilities: each mints an offer stream with its
    // offer event and a capability access reading it.
    const capTokens = [await requestCapability(), await requestCapability()];
    const internalTree = await mall.streams.get(userId, { id: CMC_INTERNAL, storeId: 'local', childrenDepth: -1, includeTrashed: true });
    const internalIds = flatStreamIds(internalTree);
    const internalEvents = await mall.events.get(userId, { streams: [{ any: internalIds }], limit: 1000 });
    offers = {};
    for (const e of internalEvents) {
      const offerStream = (e.streamIds || []).find((s) => s.startsWith(CMC_INTERNAL + ':offer:'));
      if (offerStream != null) offers[offerStream.slice((CMC_INTERNAL + ':offer:').length)] = { eventId: e.id };
    }
    for (const capToken of capTokens) {
      const info = await coreRequest.get('/' + username + '/access-info').set('Authorization', capToken);
      assert.strictEqual(info.status, 200, JSON.stringify(info.body));
      const capId = info.body.clientData?.cmc?.capabilityId;
      if (offers[capId] != null) offers[capId].token = capToken;
    }
    [capA, capB] = Object.keys(offers).filter((id) => offers[id].token != null);
    assert.ok(capA != null && capB != null, 'two capabilities: ' + JSON.stringify(offers));

    // Accesses stored directly (as a restore or an earlier release could have
    // written them): the API refuses some of these grants.
    async function stored (key, type, permissions, clientData) {
      tokens[key] = cuid();
      await fixturesUser.access(Object.assign({ token: tokens[key], type, permissions }, clientData ? { clientData } : {}));
    }
    await stored('appStar', 'app', [{ streamId: '*', level: 'read' }]);
    await stored('sharedStar', 'shared', [{ streamId: '*', level: 'read' }]);
    await stored('appManage', 'app', [{ streamId: '*', level: 'manage' }]);
    await stored('delegationGrant', 'app', [{ streamId: CONTROLLED, level: 'read' }, { streamId: PLAIN, level: 'read' }]);
    await stored('cmcGrant', 'app', [{ streamId: C.NS_INTERNAL_RETRIES, level: 'read' }, { streamId: PLAIN, level: 'read' }]);
    await stored('capCross', 'shared', [
      { streamId: C.offerStreamIdFor(capA), level: 'read' },
      { streamId: C.offerStreamIdFor(capB), level: 'read' }
    ], { cmc: { kind: 'capability', capabilityId: capA } });
    tokens.personal = personal;
  });

  after(async function () {
    if (fixtures != null) {
      try { await fixtures.clean(); } catch (_e) { /* best-effort */ }
    }
  });

  const READERS = ['personal', 'appStar', 'sharedStar'];

  it('[HDN3] events.get (default, `*`, the namespace roots, the internal roots with `!`) returns no hidden event to personal, app and shared', async function () {
    const shapes = [
      { name: 'default', query: {} },
      { name: '*', query: { streams: ['*'] } },
      { name: 'cmc root', query: { streams: C.NS }, visible: 'cmcRoot' },
      { name: 'delegation root', query: { streams: [D.NS] }, visible: 'delegationRoot' },
      { name: 'cmc internal root, do not expand', query: { streams: CMC_INTERNAL + '!' } },
      { name: 'delegation internal root, do not expand', query: { streams: DELEGATION_INTERNAL + '!' } }
    ];
    for (const reader of READERS) {
      for (const shape of shapes) {
        const res = await eventsGet(tokens[reader], shape.query);
        const label = reader + ' / ' + shape.name;
        assert.strictEqual(res.status, 200, label + ': ' + JSON.stringify(res.body));
        assert.deepStrictEqual(hiddenEvents(res.body.events), [], label);
        if (shape.visible != null) assert.ok(res.body.events.some((e) => e.id === ids[shape.visible]), label + ': visible event missing');
      }
    }
  });

  it('[HDN4] events.get naming a hidden id (bare, any, all, not) answers without hidden events, never an error', async function () {
    const shapes = [];
    for (const hidden of [C.NS_INTERNAL_RETRIES, CONTROLLED, ':local:' + CONTROLLED]) {
      shapes.push(
        { name: 'bare ' + hidden, streams: hidden },
        { name: 'any alone ' + hidden, streams: JSON.stringify([{ any: [hidden] }]) },
        { name: 'any mixed ' + hidden, streams: JSON.stringify([{ any: [PLAIN, hidden] }]), plain: true },
        // an `all` entry that cannot hold makes the query match nothing (never widens it)
        { name: 'all ' + hidden, streams: JSON.stringify([{ any: [PLAIN], all: [hidden] }]), none: true },
        { name: 'not ' + hidden, streams: JSON.stringify([{ any: [PLAIN], not: [hidden] }]), plain: true }
      );
    }
    shapes.push({ name: 'internal root alone, do not expand', streams: JSON.stringify([{ any: [CMC_INTERNAL + '!'] }]) });
    for (const reader of READERS) {
      for (const shape of shapes) {
        const res = await eventsGet(tokens[reader], { streams: shape.streams });
        const label = reader + ' / ' + shape.name;
        assert.strictEqual(res.status, 200, label + ': ' + JSON.stringify(res.body));
        assert.deepStrictEqual(hiddenEvents(res.body.events), [], label);
        if (shape.plain) assert.ok(res.body.events.some((e) => e.id === ids.plain), label + ': the plain event is missing');
        if (shape.none) assert.deepStrictEqual(res.body.events.map((e) => e.id), [], label + ': matches nothing');
      }
    }
  });

  it('[HDN5] an access holding a stored read grant inside the delegation region gets nothing of it from events.get', async function () {
    for (const query of [{}, { streams: ['*'] }]) {
      const res = await eventsGet(tokens.delegationGrant, query);
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));
      assert.deepStrictEqual(hiddenEvents(res.body.events).map((e) => e.id), [], JSON.stringify(query));
      assert.ok(res.body.events.some((e) => e.id === ids.plain), 'its other grant still reads');
    }
  });

  it('[HDN6] an access holding a stored read grant inside the consent region gets nothing of it from events.get', async function () {
    for (const query of [{}, { streams: ['*'] }]) {
      const res = await eventsGet(tokens.cmcGrant, query);
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));
      assert.deepStrictEqual(hiddenEvents(res.body.events).map((e) => e.id), [], JSON.stringify(query));
      assert.ok(res.body.events.some((e) => e.id === ids.plain), 'its other grant still reads');
    }
  });

  it('[HDN7] a capability access reads exactly its own offer event through events.get; events.getOne still answers 404', async function () {
    const res = await eventsGet(offers[capA].token, {});
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    assert.deepStrictEqual(hiddenEvents(res.body.events).map((e) => e.id), [offers[capA].eventId], JSON.stringify(res.body.events));
    const one = await coreRequest.get(eventPath(offers[capA].eventId)).set('Authorization', offers[capA].token);
    assert.strictEqual(one.status, 404, JSON.stringify(one.body));
    assert.strictEqual(one.body.error?.id, 'unknown-resource', JSON.stringify(one.body));
  });

  it('[HDN8] a capability access does not read the offer of another capability, even with a stored grant on it', async function () {
    const res = await eventsGet(tokens.capCross, {});
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    assert.deepStrictEqual(hiddenEvents(res.body.events).map((e) => e.id), [offers[capA].eventId], JSON.stringify(res.body.events));
  });

  it('[HDN9] events.getOne, update and delete of a hidden event answer 404, personal included, with delegation turned off too', async function () {
    async function check (label) {
      for (const key of ['cmcRetry', 'controlled', 'delegationInternalRoot']) {
        for (const reader of ['personal', 'appManage']) {
          const calls = [
            coreRequest.get(eventPath(ids[key])).set('Authorization', tokens[reader]),
            coreRequest.put(eventPath(ids[key])).set('Authorization', tokens[reader]).send({ description: 'changed' }),
            coreRequest.delete(eventPath(ids[key])).set('Authorization', tokens[reader])
          ];
          for (const res of await Promise.all(calls)) {
            assert.strictEqual(res.status, 404, label + ' / ' + key + ' / ' + reader + ': ' + JSON.stringify(res.body));
            assert.strictEqual(res.body.error?.id, 'unknown-resource', JSON.stringify(res.body));
          }
        }
        const stored = await mall.events.getOne(userId, ids[key]);
        assert.strictEqual(stored.description, undefined, label + ' / ' + key + ': unchanged');
        assert.ok(!stored.trashed, label + ' / ' + key + ': not trashed');
      }
    }
    await check('delegation on');
    const registerEvents = async () => { await require('api-server/src/methods/events.ts').default(global.app.api); };
    try {
      await withInjectedConfig({ delegation: { active: false } }, async () => {
        await registerEvents();
        await check('delegation off');
      });
    } finally {
      await registerEvents();
    }
  });

  it('[HDNA] an attachment of a hidden event answers as a missing event (404), to the personal access too', async function () {
    const tmp = nodePath.join(os.tmpdir(), 'hdna-' + process.pid + '.txt');
    fs.writeFileSync(tmp, 'hidden file');
    let file;
    try {
      const ev = await mall.events.createWithAttachments(userId, { streamIds: [CONTROLLED], type: 'file/attached' },
        [{ fileName: 'hidden.txt', type: 'text/plain', size: 11, attachmentData: fs.createReadStream(tmp) }]);
      file = { eventId: ev.id, fileId: ev.attachments[0].id };
    } finally {
      fs.unlinkSync(tmp);
    }
    for (const reader of ['personal', 'appStar']) {
      const res = await coreRequest.get(eventPath(file.eventId) + '/' + file.fileId).set('Authorization', tokens[reader]);
      assert.strictEqual(res.status, 404, reader + ': ' + res.status + ' ' + JSON.stringify(res.body));
      assert.strictEqual(res.body.error?.id, 'unknown-resource', reader + ': ' + JSON.stringify(res.body));
      const missing = await coreRequest.get(eventPath(cuid()) + '/' + file.fileId).set('Authorization', tokens[reader]);
      assert.strictEqual(missing.status, 404, 'control, missing event: ' + JSON.stringify(missing.body));
      assert.strictEqual(missing.body.error?.id, res.body.error?.id, 'same answer as a missing event');
    }
  });

  it('[HDNB] streams.get lists no hidden stream to any access (root, state all, the namespace roots)', async function () {
    // premise: the hidden streams exist, and the namespace roots list their visible children
    for (const id of [CMC_INTERNAL, C.NS_INTERNAL_RETRIES, DELEGATION_INTERNAL, CONTROLLED, C.offerStreamIdFor(capA)]) {
      assert.ok(await mall.streams.getOneWithNoChildren(userId, id, 'local') != null, 'premise: ' + id + ' exists');
    }
    const underCmc = await coreRequest.get('/' + username + '/streams').set('Authorization', personal).query({ parentId: C.NS });
    assert.ok(flatStreamIds(underCmc.body.streams).includes(C.NS_APPS), 'control: :_cmc:apps listed: ' + JSON.stringify(underCmc.body));
    const queries = [{}, { state: 'all' }, { parentId: C.NS }, { parentId: D.NS }];
    for (const reader of [...READERS, 'appManage']) {
      for (const query of queries) {
        const res = await coreRequest.get('/' + username + '/streams').set('Authorization', tokens[reader]).query(query);
        assert.strictEqual(res.status, 200, reader + ' ' + JSON.stringify(query) + ': ' + JSON.stringify(res.body));
        assert.deepStrictEqual(flatStreamIds(res.body.streams).filter(isHidden), [], reader + ' ' + JSON.stringify(query));
      }
    }
    for (const token of [offers[capA].token, tokens.capCross, tokens.delegationGrant, tokens.cmcGrant]) {
      const res = await coreRequest.get('/' + username + '/streams').set('Authorization', token);
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));
      assert.deepStrictEqual(flatStreamIds(res.body.streams).filter(isHidden), [], JSON.stringify(res.body.streams));
    }
  });

  it('[HDNC] streams.get with a parentId inside a region answers unknown-referenced-resource, for an existing and a missing id alike', async function () {
    const parents = [C.NS_INTERNAL_RETRIES, CMC_INTERNAL, CMC_INTERNAL + ':hdn-missing', DELEGATION_INTERNAL, CONTROLLED, ':local:' + CMC_INTERNAL];
    for (const reader of ['personal', 'appStar']) {
      for (const parentId of parents) {
        const res = await coreRequest.get('/' + username + '/streams').set('Authorization', tokens[reader]).query({ parentId });
        const label = reader + ' / ' + parentId;
        assert.strictEqual(res.status, 400, label + ': ' + JSON.stringify(res.body));
        assert.strictEqual(res.body.error?.id, 'unknown-referenced-resource', label + ': ' + JSON.stringify(res.body));
      }
    }
  });

  it('[HDND] deletion records of hidden events and streams are not returned to the personal access', async function () {
    const { injectTestConfigSnapshot } = require('test-helpers');
    const deleted = timestamp.now();
    const base = { type: 'note/txt', time: deleted, created: deleted, createdBy: 'hdnd', modified: deleted, modifiedBy: 'hdnd', deleted };
    const readable = cuid();
    const hiddenEventIds = [cuid(), cuid()];
    await fixturesUser.event(Object.assign({ id: readable, streamIds: [PLAIN] }, base));
    await fixturesUser.event(Object.assign({ id: hiddenEventIds[0], streamIds: [CMC_INTERNAL] }, base));
    await fixturesUser.event(Object.assign({ id: hiddenEventIds[1], streamIds: [CONTROLLED] }, base));
    const hiddenStreamIds = [CMC_INTERNAL + ':offer:' + cuid(), DELEGATION_INTERNAL + ':' + cuid()];
    for (const id of hiddenStreamIds) await fixturesUser.stream({ id, name: id, deleted });
    const restore = injectTestConfigSnapshot({ versioning: { deletionMode: 'keep-everything' } });
    try {
      const res = await eventsGet(personal, { state: 'all', modifiedSince: timestamp.now('-1h'), includeDeletions: true });
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));
      const recordIds = res.body.eventDeletions.map((d) => d.id);
      assert.ok(recordIds.includes(readable), JSON.stringify(recordIds));
      for (const id of hiddenEventIds) assert.ok(!recordIds.includes(id), 'hidden event record: ' + JSON.stringify(recordIds));
    } finally {
      restore();
    }
    const streams = await coreRequest.get('/' + username + '/streams').set('Authorization', personal)
      .query({ includeDeletionsSince: timestamp.now('-1h') });
    assert.strictEqual(streams.status, 200, JSON.stringify(streams.body));
    const streamRecordIds = streams.body.streamDeletions.map((d) => d.id);
    for (const id of hiddenStreamIds) assert.ok(!streamRecordIds.includes(id), 'hidden stream record: ' + JSON.stringify(streamRecordIds));
  });

  it('[HDNL] streams.get with delegation turned off: still no hidden stream, parentId unknown, no hidden deletion record', async function () {
    const goneId = DELEGATION_INTERNAL + ':' + cuid();
    await fixturesUser.stream({ id: goneId, name: goneId, deleted: timestamp.now() });
    const registerStreams = async () => { await require('api-server/src/methods/streams.ts').default(global.app.api); };
    try {
      await withInjectedConfig({ delegation: { active: false } }, async () => {
        await registerStreams();
        for (const reader of ['personal', 'appStar']) {
          for (const query of [{}, { state: 'all' }, { parentId: D.NS }]) {
            const res = await coreRequest.get('/' + username + '/streams').set('Authorization', tokens[reader]).query(query);
            assert.strictEqual(res.status, 200, reader + ' ' + JSON.stringify(query) + ': ' + JSON.stringify(res.body));
            assert.deepStrictEqual(flatStreamIds(res.body.streams).filter(isHidden), [], reader + ' ' + JSON.stringify(query));
          }
          const parent = await coreRequest.get('/' + username + '/streams').set('Authorization', tokens[reader]).query({ parentId: CONTROLLED });
          assert.strictEqual(parent.body.error?.id, 'unknown-referenced-resource', reader + ': ' + JSON.stringify(parent.body));
        }
        const records = await coreRequest.get('/' + username + '/streams').set('Authorization', personal)
          .query({ includeDeletionsSince: timestamp.now('-1h') });
        assert.strictEqual(records.status, 200, JSON.stringify(records.body));
        assert.ok(!records.body.streamDeletions.some((d) => d.id === goneId), JSON.stringify(records.body.streamDeletions));
      });
    } finally {
      await registerStreams();
    }
  });

  it('[HDNM] default deletion mode: a hidden event\'s deletion record keeps no streams, so it is listed (id and time only)', async function () {
    const { injectTestConfigSnapshot } = require('test-helpers');
    const restore = injectTestConfigSnapshot({ versioning: { deletionMode: 'keep-nothing' } });
    try {
      const ev = await mall.events.create(userId, { streamIds: [CONTROLLED], type: 'note/txt', content: 'hdnm' });
      await mall.events.delete(userId, ev);
      const res = await eventsGet(personal, { state: 'all', modifiedSince: timestamp.now('-1h'), includeDeletions: true });
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));
      const record = res.body.eventDeletions.find((d) => d.id === ev.id);
      assert.ok(record != null, 'the record (no streams kept) is listed: ' + JSON.stringify(res.body.eventDeletions));
      assert.strictEqual(record.streamIds, undefined, 'it carries no streams: ' + JSON.stringify(record));
      assert.strictEqual(record.content, undefined, 'nor content: ' + JSON.stringify(record));
    } finally {
      restore();
    }
  });

  it('[HDNE] accesses.create and accesses.update naming a stream of either region answer 403 with the region\'s id, personal caller included', async function () {
    const cases = [
      [C.NS_INTERNAL_RETRIES, 'cmc-protected-stream-grant'],
      [C.offerStreamIdFor(capA), 'cmc-protected-stream-grant'],
      [':local:' + CMC_INTERNAL, 'cmc-protected-stream-grant'],
      [CONTROLLED, 'delegation-protected-stream-grant'],
      [DELEGATION_INTERNAL, 'delegation-protected-stream-grant'],
      [':local:' + CONTROLLED, 'delegation-protected-stream-grant']
    ];
    const plain = await coreRequest.post('/' + username + '/accesses').set('Authorization', personal)
      .send({ type: 'app', name: 'hdne-plain-' + cuid().slice(-6), permissions: [{ streamId: PLAIN, level: 'read' }] });
    assert.strictEqual(plain.status, 201, JSON.stringify(plain.body));
    for (const [streamId, errorId] of cases) {
      for (const [caller, type] of [['personal', 'app'], ['appManage', 'shared']]) {
        const res = await coreRequest.post('/' + username + '/accesses').set('Authorization', tokens[caller])
          .send({ type, name: 'hdne-' + cuid().slice(-8), permissions: [{ streamId, level: 'read' }] });
        const label = caller + ' create / ' + streamId;
        assert.strictEqual(res.status, 403, label + ': ' + JSON.stringify(res.body));
        assert.strictEqual(res.body.error?.data?.id, errorId, label + ': ' + JSON.stringify(res.body));
      }
      const upd = await coreRequest.put('/' + username + '/accesses/' + plain.body.access.id).set('Authorization', personal)
        .send({ permissions: [{ streamId: PLAIN, level: 'read' }, { streamId, level: 'read' }] });
      assert.strictEqual(upd.status, 403, 'personal update / ' + streamId + ': ' + JSON.stringify(upd.body));
      assert.strictEqual(upd.body.error?.data?.id, errorId, 'personal update / ' + streamId + ': ' + JSON.stringify(upd.body));
    }
    // an app caller updating an access it created
    const child = await coreRequest.post('/' + username + '/accesses').set('Authorization', tokens.appManage)
      .send({ type: 'shared', name: 'hdne-child-' + cuid().slice(-6), permissions: [{ streamId: PLAIN, level: 'read' }] });
    assert.strictEqual(child.status, 201, JSON.stringify(child.body));
    for (const [streamId, errorId] of cases) {
      const upd = await coreRequest.put('/' + username + '/accesses/' + child.body.access.id).set('Authorization', tokens.appManage)
        .send({ permissions: [{ streamId: PLAIN, level: 'read' }, { streamId, level: 'read' }] });
      assert.strictEqual(upd.status, 403, 'app update / ' + streamId + ': ' + JSON.stringify(upd.body));
      assert.strictEqual(upd.body.error?.data?.id, errorId, 'app update / ' + streamId + ': ' + JSON.stringify(upd.body));
    }
    // accesses.checkApp answers the same for an existing and a missing hidden stream (no name, no existence)
    for (const [streamId, errorId] of [...cases, [C.NS_INTERNAL + ':hdne-missing', 'cmc-protected-stream-grant'], [DELEGATION_INTERNAL + ':hdne-missing', 'delegation-protected-stream-grant']]) {
      const res = await coreRequest.post('/' + username + '/accesses/check-app').set('Authorization', personal)
        .send({ requestingAppId: 'hdne-app', requestedPermissions: [{ streamId, level: 'read', defaultName: 'x' }] });
      assert.strictEqual(res.status, 403, 'checkApp / ' + streamId + ': ' + JSON.stringify(res.body));
      assert.strictEqual(res.body.error?.data?.id, errorId, 'checkApp / ' + streamId + ': ' + JSON.stringify(res.body));
    }
    // a batch call passes its params as sent: an extra top-level `permissions` beside `update` is judged too,
    // the same answer for an existing and a missing hidden stream
    for (const [streamId, errorId] of [[C.NS_INTERNAL_RETRIES, 'cmc-protected-stream-grant'], [CONTROLLED, 'delegation-protected-stream-grant'], [DELEGATION_INTERNAL + ':hdne-missing', 'delegation-protected-stream-grant']]) {
      const batch = await coreRequest.post('/' + username).set('Authorization', personal)
        .send([{ method: 'accesses.update', params: { id: plain.body.access.id, permissions: [], update: { permissions: [{ streamId, level: 'read', defaultName: 'x' }] } } }]);
      assert.strictEqual(batch.status, 200, 'batch update / ' + streamId + ': ' + JSON.stringify(batch.body));
      const [answer] = batch.body.results;
      assert.strictEqual(answer?.error?.id, 'forbidden', 'batch update / ' + streamId + ': ' + JSON.stringify(answer));
      assert.strictEqual(answer?.error?.data?.id, errorId, 'batch update / ' + streamId + ': ' + JSON.stringify(answer));
    }
    const list = await coreRequest.get('/' + username + '/accesses').set('Authorization', personal);
    assert.strictEqual(list.status, 200, JSON.stringify(list.body));
    const created = (list.body.accesses || []).filter((a) => String(a.name).startsWith('hdne-'));
    assert.deepStrictEqual(created.filter((a) => (a.permissions || []).some((p) => typeof p.streamId === 'string' && isHidden(p.streamId))).map((a) => a.name), [],
      'no access granting a hidden stream was stored');
  });

  it('[HDNG] hidden account fields are unchanged: not read, not listed, not granted', async function () {
    const HIDDEN_FIELD = ':_system:invitationToken';
    for (const reader of ['personal', 'appStar']) {
      const res = await eventsGet(tokens[reader], {});
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));
      assert.ok(!res.body.events.some((e) => (e.streamIds || []).includes(HIDDEN_FIELD)), reader + ': hidden field event');
      const streams = await coreRequest.get('/' + username + '/streams').set('Authorization', tokens[reader]);
      assert.strictEqual(streams.status, 200, JSON.stringify(streams.body));
      assert.ok(!flatStreamIds(streams.body.streams).includes(HIDDEN_FIELD), reader + ': hidden field listed');
    }
    // Listed under the account stream too (the account store's listing).
    const underAccount = await coreRequest.get('/' + username + '/streams').query({ parentId: ':_system:account' }).set('Authorization', personal);
    assert.strictEqual(underAccount.status, 200, JSON.stringify(underAccount.body));
    const accountIds = flatStreamIds(underAccount.body.streams);
    assert.ok(accountIds.length > 0, 'shown account fields listed');
    assert.ok(!accountIds.includes(HIDDEN_FIELD), 'hidden field listed under the account stream');
    const named = await eventsGet(personal, { streams: [HIDDEN_FIELD] });
    assert.strictEqual(named.status, 200, JSON.stringify(named.body));
    assert.deepStrictEqual(named.body.events, []);
    const grant = await coreRequest.post('/' + username + '/accesses').set('Authorization', personal)
      .send({ type: 'app', name: 'hdng-' + cuid().slice(-6), permissions: [{ streamId: HIDDEN_FIELD, level: 'read' }] });
    assert.strictEqual(grant.status, 400, JSON.stringify(grant.body));
    assert.strictEqual(grant.body.error?.id, 'invalid-operation', JSON.stringify(grant.body));
  });
});

/**
 * Writes follow the reads: no API method creates, changes, moves or deletes a
 * stream of a hidden region (nor a stream holding one), nor writes an event
 * into one, for any access, whether delegation is active or not; the answer
 * never tells whether the hidden stream exists.
 */
describe('[HDNW] hidden stream regions: writes', function () {
  this.timeout(120_000);

  const C = require('cmc');
  const D = require('delegation');
  const CMC_INTERNAL = C.NS_INTERNAL;
  const DELEGATION_INTERNAL = D.NS_INTERNAL;
  const CONTROLLED = D.controlledStreamId();
  const PLAIN = 'hdnw-plain';
  const USER_STREAM = 'hdnw-user';

  let fixtures, mall, username, userId;
  const tokens = {};
  const ids = {};

  function isHidden (streamId) {
    const id = String(streamId).replace(/^(:local:)+/, '');
    return id === CMC_INTERNAL || id.startsWith(CMC_INTERNAL + ':') ||
      id === DELEGATION_INTERNAL || id.startsWith(DELEGATION_INTERNAL + ':');
  }
  function shape (res) {
    return [res.status, res.body?.error?.id, res.body?.error?.data?.id];
  }
  function streamsPath (id) { return '/' + username + '/streams' + (id == null ? '' : '/' + encodeURIComponent(id)); }
  async function stored (id) { return await mall.streams.getOneWithNoChildren(userId, id, 'local'); }

  before(async function () {
    await initTests();
    await initCore();
    fixtures = getNewFixture();
    mall = await getMall();
    username = 'hdnw' + cuid().toLowerCase().slice(-10);
    tokens.personal = cuid();
    tokens.appManage = cuid();
    const user = await fixtures.user(username);
    await user.access({ token: tokens.personal, type: 'personal' });
    await user.session(tokens.personal);
    await user.access({ token: tokens.appManage, type: 'app', permissions: [{ streamId: '*', level: 'manage' }] });
    await user.stream({ id: PLAIN, name: 'plain' });
    await user.stream({ id: USER_STREAM, name: 'user stream' });
    userId = await (await getUsersRepository()).getUserIdForUsername(username);
    await C.provisionUserStreams({ mall, userId, logger: { info () {}, warn () {}, debug () {}, error () {} } });
    await D.store.ensureParents(mall, userId);
    ids.controlled = (await mall.events.create(userId, { streamIds: [CONTROLLED], type: 'note/txt', content: 'controlled' })).id;
    ids.retry = (await mall.events.create(userId, { streamIds: [C.NS_INTERNAL_RETRIES], type: 'note/txt', content: 'retry' })).id;
  });

  after(async function () {
    if (fixtures != null) {
      try { await fixtures.clean(); } catch (_e) { /* best-effort */ }
    }
  });

  /** Run `check(label)` with delegation off (the streams and events methods registered again). */
  async function delegationOff (check) {
    const register = async () => {
      await require('api-server/src/methods/streams.ts').default(global.app.api);
      await require('api-server/src/methods/events.ts').default(global.app.api);
    };
    try {
      await withInjectedConfig({ delegation: { active: false } }, async () => {
        await register();
        await check('delegation off');
      });
    } finally {
      await register();
    }
  }

  async function assertRegionsUntouched (label) {
    for (const [id, parentId] of [[CMC_INTERNAL, C.NS], [C.NS_INTERNAL_RETRIES, CMC_INTERNAL], [DELEGATION_INTERNAL, D.NS], [CONTROLLED, DELEGATION_INTERNAL], [D.NS, null], [USER_STREAM, null]]) {
      const s = await stored(id);
      assert.ok(s != null, label + ': ' + id + ' still exists');
      assert.ok(!s.trashed, label + ': ' + id + ' not trashed');
      assert.strictEqual(s.parentId ?? null, parentId, label + ': ' + id + ' not moved');
      assert.ok(!String(s.name).startsWith('hdnw-renamed'), label + ': ' + id + ' not renamed');
    }
    const controlled = await mall.events.getOne(userId, ids.controlled);
    assert.deepStrictEqual(controlled.streamIds, [CONTROLLED], label + ': the hidden event stays in its stream');
    const forged = await mall.events.get(userId, { streams: [{ any: [CONTROLLED, C.NS_INTERNAL_RETRIES] }], limit: 100 });
    assert.deepStrictEqual(forged.map((e) => e.id).sort(), [ids.controlled, ids.retry].sort(), label + ': no event written into the regions');
    for (const missing of [CMC_INTERNAL + ':hdnw-new', DELEGATION_INTERNAL + ':hdnw-new', DELEGATION_INTERNAL + ':hdnw-forged']) {
      assert.strictEqual(await stored(missing), null, label + ': ' + missing + ' not created');
    }
  }

  async function checkStreamWrites (label) {
    for (const reader of ['personal', 'appManage']) {
      const token = tokens[reader];
      const at = (what) => label + ' / ' + reader + ' / ' + what;
      for (const [existing, missing] of [[C.NS_INTERNAL_RETRIES, CMC_INTERNAL + ':hdnw-missing'], [CONTROLLED, DELEGATION_INTERNAL + ':hdnw-missing'], [DELEGATION_INTERNAL, DELEGATION_INTERNAL + ':hdnw-missing2']]) {
        // rename
        const upd = await coreRequest.put(streamsPath(existing)).set('Authorization', token).send({ name: 'hdnw-renamed-' + cuid().slice(-4) });
        const updMissing = await coreRequest.put(streamsPath(missing)).set('Authorization', token).send({ name: 'hdnw-renamed-' + cuid().slice(-4) });
        assert.notStrictEqual(upd.status, 200, at('update ' + existing) + ': ' + JSON.stringify(upd.body));
        assert.strictEqual(upd.body.stream, undefined, at('update ' + existing) + ': no stream in the answer');
        assert.deepStrictEqual(shape(upd), shape(updMissing), at('update ' + existing + ' answers as a missing stream'));
        // trash, then delete with the events merged into the parent
        for (const query of [{}, { mergeEventsWithParent: true }]) {
          const del = await coreRequest.delete(streamsPath(existing)).set('Authorization', token).query(query);
          const delMissing = await coreRequest.delete(streamsPath(missing)).set('Authorization', token).query(query);
          assert.notStrictEqual(del.status, 200, at('delete ' + existing) + ': ' + JSON.stringify(del.body));
          assert.deepStrictEqual(shape(del), shape(delMissing), at('delete ' + existing + ' answers as a missing stream'));
        }
        // create under the hidden stream
        const sub = await coreRequest.post(streamsPath()).set('Authorization', token).send({ id: existing + ':hdnw-new', parentId: existing, name: 'hdnw-new-' + cuid().slice(-4) });
        const subMissing = await coreRequest.post(streamsPath()).set('Authorization', token).send({ id: missing + ':hdnw-new', parentId: missing, name: 'hdnw-new-' + cuid().slice(-4) });
        assert.notStrictEqual(sub.status, 201, at('create under ' + existing) + ': ' + JSON.stringify(sub.body));
        assert.deepStrictEqual(shape(sub), shape(subMissing), at('create under ' + existing + ' answers as under a missing stream'));
        // move a user stream into the hidden stream
        const move = await coreRequest.put(streamsPath(USER_STREAM)).set('Authorization', token).send({ parentId: existing });
        const moveMissing = await coreRequest.put(streamsPath(USER_STREAM)).set('Authorization', token).send({ parentId: missing });
        assert.notStrictEqual(move.status, 200, at('move into ' + existing) + ': ' + JSON.stringify(move.body));
        assert.deepStrictEqual(shape(move), shape(moveMissing), at('move into ' + existing + ' answers as into a missing stream'));
      }
      // a hidden id created under a visible parent
      const forged = await coreRequest.post(streamsPath()).set('Authorization', token).send({ id: DELEGATION_INTERNAL + ':hdnw-forged', parentId: D.NS, name: 'hdnw-forged' });
      assert.notStrictEqual(forged.status, 201, at('create a hidden id') + ': ' + JSON.stringify(forged.body));
      // the stream holding a region is neither moved, trashed nor deleted
      for (const query of [{}, { mergeEventsWithParent: true }]) {
        const del = await coreRequest.delete(streamsPath(D.NS)).set('Authorization', token).query(query);
        assert.notStrictEqual(del.status, 200, at('delete the namespace root') + ': ' + JSON.stringify(del.body));
      }
      const moveRoot = await coreRequest.put(streamsPath(D.NS)).set('Authorization', token).send({ parentId: PLAIN });
      assert.notStrictEqual(moveRoot.status, 200, at('move the namespace root') + ': ' + JSON.stringify(moveRoot.body));
      const trashRoot = await coreRequest.put(streamsPath(D.NS)).set('Authorization', token).send({ trashed: true });
      assert.notStrictEqual(trashRoot.status, 200, at('trash the namespace root') + ': ' + JSON.stringify(trashRoot.body));
      await assertRegionsUntouched(at('after the stream writes'));
      const read = await coreRequest.get('/' + username + '/events').set('Authorization', tokens.personal).query({ streams: JSON.stringify([D.NS]), state: 'all', limit: 100 });
      assert.strictEqual(read.status, 200, JSON.stringify(read.body));
      assert.deepStrictEqual(read.body.events.filter((e) => (e.streamIds || []).some(isHidden) || e.id === ids.controlled), [], at('nothing read'));
    }
  }

  async function checkEventWrites (label) {
    for (const reader of ['personal', 'appManage']) {
      const token = tokens[reader];
      const at = (what) => label + ' / ' + reader + ' / ' + what;
      for (const [existing, missing] of [[CONTROLLED, DELEGATION_INTERNAL + ':hdnw-missing'], [C.NS_INTERNAL_RETRIES, CMC_INTERNAL + ':hdnw-missing'], [':local:' + CONTROLLED, ':local:' + DELEGATION_INTERNAL + ':hdnw-missing']]) {
        const created = await coreRequest.post('/' + username + '/events').set('Authorization', token).send({ streamIds: [existing], type: 'note/txt', content: 'forged' });
        const createdMissing = await coreRequest.post('/' + username + '/events').set('Authorization', token).send({ streamIds: [missing], type: 'note/txt', content: 'forged' });
        assert.notStrictEqual(created.status, 201, at('create in ' + existing) + ': ' + JSON.stringify(created.body));
        assert.deepStrictEqual(shape(created), shape(createdMissing), at('create in ' + existing + ' answers as in a missing stream'));
        const plain = await coreRequest.post('/' + username + '/events').set('Authorization', token).send({ streamIds: [PLAIN], type: 'note/txt', content: 'plain' });
        assert.strictEqual(plain.status, 201, JSON.stringify(plain.body));
        const moved = await coreRequest.put('/' + username + '/events/' + plain.body.event.id).set('Authorization', token).send({ streamIds: [PLAIN, existing] });
        const movedMissing = await coreRequest.put('/' + username + '/events/' + plain.body.event.id).set('Authorization', token).send({ streamIds: [PLAIN, missing] });
        assert.notStrictEqual(moved.status, 200, at('move into ' + existing) + ': ' + JSON.stringify(moved.body));
        assert.deepStrictEqual(shape(moved), shape(movedMissing), at('move into ' + existing + ' answers as into a missing stream'));
        assert.deepStrictEqual((await mall.events.getOne(userId, plain.body.event.id)).streamIds, [PLAIN], at('the event was not moved'));
      }
      await assertRegionsUntouched(at('after the event writes'));
    }
  }

  it('[HDNJ] streams.update, streams.delete and streams.create never reach a hidden stream, and answer as for a missing one', async function () {
    await checkStreamWrites('delegation on');
  });

  it('[HDNO] the same with delegation turned off', async function () {
    await delegationOff(checkStreamWrites);
  });

  it('[HDNK] events.create and events.update never write into a hidden stream, and answer as for a missing one', async function () {
    await checkEventWrites('delegation on');
  });

  it('[HDNP] the same with delegation turned off', async function () {
    await delegationOff(checkEventWrites);
  });
});
