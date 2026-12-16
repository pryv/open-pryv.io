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
        { name: 'any mixed ' + hidden, streams: JSON.stringify([{ any: [PLAIN, hidden] }]), plain: true },
        { name: 'all ' + hidden, streams: JSON.stringify([{ any: [PLAIN], all: [hidden] }]) },
        { name: 'not ' + hidden, streams: JSON.stringify([{ any: [PLAIN], not: [hidden] }]), plain: true }
      );
    }
    for (const reader of READERS) {
      for (const shape of shapes) {
        const res = await eventsGet(tokens[reader], { streams: shape.streams });
        const label = reader + ' / ' + shape.name;
        assert.strictEqual(res.status, 200, label + ': ' + JSON.stringify(res.body));
        assert.deepStrictEqual(hiddenEvents(res.body.events), [], label);
        if (shape.plain) assert.ok(res.body.events.some((e) => e.id === ids.plain), label + ': the plain event is missing');
      }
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

  it('[HDNB] streams.get lists no hidden stream to any access (root, state all, the namespace roots)', async function () {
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
    const named = await eventsGet(personal, { streams: [HIDDEN_FIELD] });
    assert.strictEqual(named.status, 200, JSON.stringify(named.body));
    assert.deepStrictEqual(named.body.events, []);
    const grant = await coreRequest.post('/' + username + '/accesses').set('Authorization', personal)
      .send({ type: 'app', name: 'hdng-' + cuid().slice(-6), permissions: [{ streamId: HIDDEN_FIELD, level: 'read' }] });
    assert.strictEqual(grant.status, 400, JSON.stringify(grant.body));
    assert.strictEqual(grant.body.error?.id, 'invalid-operation', JSON.stringify(grant.body));
  });
});
