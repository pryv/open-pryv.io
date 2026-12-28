/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * Stream ids and access names a caller can compute from a scope and a
 * counterparty (the CMC channels `<scope>:chats:<slug>` and
 * `<scope>:collectors:<slug>`, the relationship accesses' names). An access
 * that cannot read such a stream gets, on every call naming it, exactly the
 * answer an absent stream gets; a name of the relationship accesses' family is
 * refused on its shape, whether an access holds it or not. Otherwise either
 * would tell whether the account has a relationship with a given person on a
 * given scope.
 */

/* global initTests, initCore, coreRequest, getNewFixture, assert, cuid */

const { getMall } = require('mall');
const { getUsersRepository } = require('business/src/users/index.ts');
const { isComputableStreamId } = require('business/src/accesses/computableEventIds.ts');

describe('[CPSN] computable CMC stream ids and access names: no existence answer to an access that cannot read them', function () {
  this.timeout(120_000);

  const C = require('cmc');
  const APP_CODE = 'cpsnapp';
  const APP_SCOPE = C.NS_APPS + ':' + APP_CODE;
  const APP_SCOPE_2 = C.NS_APPS + ':cpsnother';
  const PLAIN = 'cpsn-plain';
  const HIDDEN = 'cpsn-hidden';

  let fixtures, fixturesUser, mall, username, userId;
  const tokens = {};
  const ids = {};

  const { counterpartySlug } = require('cmc/src/slug.ts');
  function slugOf (name) { return counterpartySlug({ username: name, host: 'cpsn.example.com' }); }
  // The answer with what legitimately differs taken out: the id named (in the
  // message and the data) and the server's meta.
  function shapeOf (res, id) {
    const body = JSON.parse(JSON.stringify(res.body ?? {}).split(id).join('<id>'));
    delete body.meta;
    return { status: res.status, body };
  }
  // Every call naming a stream by id, on `id`.
  function byStreamIdCalls (token, id) {
    return [
      { name: 'events.get', run: () => coreRequest.get('/' + username + '/events').query({ streams: JSON.stringify([id]) }).set('Authorization', token) },
      { name: 'events.get (do not expand)', run: () => coreRequest.get('/' + username + '/events').query({ streams: JSON.stringify([id + '!']) }).set('Authorization', token) },
      { name: 'streams.get parentId', run: () => coreRequest.get('/' + username + '/streams').query({ parentId: id }).set('Authorization', token) },
      { name: 'streams.update rename', run: () => coreRequest.put('/' + username + '/streams/' + encodeURIComponent(id)).set('Authorization', token).send({ name: 'renamed' }) },
      { name: 'streams.update trash', run: () => coreRequest.put('/' + username + '/streams/' + encodeURIComponent(id)).set('Authorization', token).send({ trashed: true }) },
      { name: 'streams.update move', run: () => coreRequest.put('/' + username + '/streams/' + encodeURIComponent(id)).set('Authorization', token).send({ parentId: PLAIN }) },
      { name: 'streams.delete', run: () => coreRequest.delete('/' + username + '/streams/' + encodeURIComponent(id)).set('Authorization', token) },
      { name: 'events.create', run: () => coreRequest.post('/' + username + '/events').set('Authorization', token).send({ streamIds: [id], type: 'note/txt', content: 'x' }) },
      { name: 'events.update streamIds', run: () => coreRequest.put('/' + username + '/events/' + ids.ownEvent).set('Authorization', token).send({ streamIds: [PLAIN, id] }) },
      { name: 'accesses.create permission', run: () => coreRequest.post('/' + username + '/accesses').set('Authorization', token).send({ name: 'cpsn-' + cuid(), permissions: [{ streamId: id, level: 'read' }] }) },
      { name: 'accesses.update permission', run: () => updateOwnAccess(token, [{ streamId: PLAIN, level: 'read' }, { streamId: id, level: 'read' }]) }
    ];
  }
  // `accesses.update` of a fresh access the token creates (an update changes
  // the head id); a token that may not create one updates an unknown id.
  async function updateOwnAccess (token, permissions) {
    const own = await coreRequest.post('/' + username + '/accesses').set('Authorization', token)
      .send({ name: 'cpsn-own-' + cuid(), permissions: [{ streamId: PLAIN, level: 'read' }] });
    const accessId = own.status === 201 ? own.body.access.id : 'cpsnnone';
    return await coreRequest.put('/' + username + '/accesses/' + accessId).set('Authorization', token).send({ permissions });
  }

  before(async function () {
    await initTests();
    await initCore();
    fixtures = getNewFixture();
    mall = await getMall();
    username = 'cpsn' + cuid().toLowerCase().slice(-10);
    tokens.personal = cuid();
    fixturesUser = await fixtures.user(username);
    await fixturesUser.access({ token: tokens.personal, type: 'personal' });
    await fixturesUser.session(tokens.personal);
    await fixturesUser.stream({ id: PLAIN, name: 'plain' });
    await fixturesUser.stream({ id: HIDDEN, name: 'hidden' });
    userId = await (await getUsersRepository()).getUserIdForUsername(username);
    await C.provisionUserStreams({ mall, userId, logger: { info () {}, warn () {}, debug () {}, error () {} } });
    const scope = await coreRequest.post('/' + username + '/streams').set('Authorization', tokens.personal)
      .send({ id: APP_SCOPE, parentId: C.NS_APPS, name: 'cpsn app' });
    assert.strictEqual(scope.status, 201, JSON.stringify(scope.body));
    // A relationship's channels, as the plugin creates them (each under the
    // stream its id names as parent).
    ids.chatsParent = C.chatsParentUnder(APP_SCOPE);
    ids.collectorsParent = C.collectorsParentUnder(APP_SCOPE);
    ids.chat = C.chatStreamUnder(APP_SCOPE, slugOf('alice'));
    ids.collector = C.collectorStreamUnder(APP_SCOPE, slugOf('alice'));
    for (const [id, parentId] of [[ids.chatsParent, APP_SCOPE], [ids.collectorsParent, APP_SCOPE], [ids.chat, ids.chatsParent], [ids.collector, ids.collectorsParent]]) {
      await mall.streams.create(userId, { id, parentId, name: id.split(':').pop() });
    }
    ids.absentChat = C.chatStreamUnder(APP_SCOPE, slugOf('nobody'));
    ids.absentCollector = C.collectorStreamUnder(APP_SCOPE, slugOf('nobody'));
    // A second scope with no relationship: its `chats` / `collectors` parents
    // do not exist (the parent judged from the id, two steps up).
    const scope2 = await coreRequest.post('/' + username + '/streams').set('Authorization', tokens.personal)
      .send({ id: APP_SCOPE_2, parentId: C.NS_APPS, name: 'cpsn app 2' });
    assert.strictEqual(scope2.status, 201, JSON.stringify(scope2.body));
    ids.absentChatsParent = C.chatsParentUnder(APP_SCOPE_2);
    ids.absentCollectorsParent = C.collectorsParentUnder(APP_SCOPE_2);

    // `outsider` manages another stream only; `starNone` manages everything
    // but the two scopes (`none` there); `anchored` manages everything but is
    // a registry OAuth session, kept out of `:_cmc:` by the anchor region;
    // `scopeReader` reads and contributes to the scope; `createOnly` may only
    // create events in it (it lists its streams).
    tokens.outsider = cuid();
    await fixturesUser.access({ token: tokens.outsider, type: 'app', permissions: [{ streamId: PLAIN, level: 'manage' }] });
    tokens.starNone = cuid();
    await fixturesUser.access({ token: tokens.starNone, type: 'app', permissions: [{ streamId: '*', level: 'manage' }, { streamId: APP_SCOPE, level: 'none' }, { streamId: APP_SCOPE_2, level: 'none' }] });
    tokens.anchored = cuid();
    await fixturesUser.access({ token: tokens.anchored, type: 'app', permissions: [{ streamId: '*', level: 'manage' }], clientData: { oauth: { lineage: 'registry' } } });
    tokens.scopeReader = cuid();
    await fixturesUser.access({ token: tokens.scopeReader, type: 'app', permissions: [{ streamId: APP_SCOPE, level: 'contribute' }] });
    tokens.createOnly = cuid();
    await fixturesUser.access({ token: tokens.createOnly, type: 'app', permissions: [{ streamId: APP_SCOPE, level: 'create-only' }] });
    const own = await coreRequest.post('/' + username + '/events').set('Authorization', tokens.personal)
      .send({ streamIds: [PLAIN], type: 'note/txt', content: 'own' });
    assert.strictEqual(own.status, 201, JSON.stringify(own.body));
    ids.ownEvent = own.body.event.id;
  });

  after(async function () {
    if (fixtures != null) {
      try { await fixtures.clean(); } catch (_e) { /* best-effort */ }
    }
  });

  it('[CPS1] the CMC channel ids are computable, the scope and other ids are not', function () {
    for (const id of [ids.chat, ids.collector, ids.chatsParent, ids.collectorsParent, ids.absentChat, ':local:' + ids.chat]) {
      assert.ok(isComputableStreamId(id), id);
    }
    for (const id of [APP_SCOPE, C.NS_APPS, C.NS_INBOX, PLAIN, APP_SCOPE + ':chats-style', 'x:_cmc:apps:a:chats', null]) {
      assert.ok(!isComputableStreamId(id), String(id));
    }
  });

  it('[CPS2] an existing channel the access cannot read answers each call exactly as an absent channel id', async function () {
    const pairs = [
      [ids.chat, ids.absentChat], [ids.collector, ids.absentCollector],
      [ids.chatsParent, ids.absentChatsParent], [ids.collectorsParent, ids.absentCollectorsParent]
    ];
    for (const who of ['outsider', 'starNone', 'anchored']) {
      const token = tokens[who];
      for (const [id, absentId] of pairs) {
        const existing = byStreamIdCalls(token, id);
        const absent = byStreamIdCalls(token, absentId);
        for (let i = 0; i < existing.length; i++) {
          const label = existing[i].name + ' / ' + id + ' / ' + who;
          const got = await existing[i].run();
          const missing = await absent[i].run();
          if (missing.status < 400) {
            // Only an access-creating call may pass (an anchored session may
            // name a channel in a permission; what it creates is anchored too):
            // then it passes on both ids alike.
            assert.ok(/^accesses\./.test(existing[i].name), 'control, absent id: ' + label + ': ' + JSON.stringify(missing.body));
            assert.strictEqual(got.status, missing.status, label + ': ' + JSON.stringify(got.body));
          } else {
            assert.deepStrictEqual(shapeOf(got, id), shapeOf(missing, absentId), label);
          }
        }
      }
    }
    // Nothing was changed through those calls.
    for (const id of [ids.chat, ids.collector, ids.chatsParent, ids.collectorsParent]) {
      const stored = await mall.streams.getOneWithNoChildren(userId, id, 'local');
      assert.ok(stored != null, id);
      assert.notStrictEqual(stored.name, 'renamed', id);
      assert.ok(!stored.trashed, id);
      assert.strictEqual(stored.parentId, id.slice(0, id.lastIndexOf(':')), id);
    }
    for (const id of [ids.absentChat, ids.absentCollector, ids.absentChatsParent, ids.absentCollectorsParent]) {
      assert.strictEqual(await mall.streams.getOneWithNoChildren(userId, id, 'local'), null, id);
    }
  });

  it('[CPS3] an access that reads the scope gets the usual answers', async function () {
    const events = await coreRequest.get('/' + username + '/events').query({ streams: JSON.stringify([ids.chat]) }).set('Authorization', tokens.scopeReader);
    assert.strictEqual(events.status, 200, JSON.stringify(events.body));
    const absent = await coreRequest.get('/' + username + '/events').query({ streams: JSON.stringify([ids.absentChat]) }).set('Authorization', tokens.scopeReader);
    assert.strictEqual(absent.status, 400, JSON.stringify(absent.body));
    assert.strictEqual(absent.body.error?.id, 'unknown-referenced-resource');
    const listed = await coreRequest.get('/' + username + '/streams').query({ parentId: ids.chatsParent }).set('Authorization', tokens.scopeReader);
    assert.strictEqual(listed.status, 200, JSON.stringify(listed.body));
    assert.deepStrictEqual(listed.body.streams.map((s) => s.id), [ids.chat]);
    // Reads but does not manage: refused as before, for a stream it knows exists.
    const rename = await coreRequest.put('/' + username + '/streams/' + encodeURIComponent(ids.chat)).set('Authorization', tokens.scopeReader).send({ name: 'renamed' });
    assert.strictEqual(rename.status, 403, JSON.stringify(rename.body));
    const personal = await coreRequest.get('/' + username + '/events').query({ streams: JSON.stringify([ids.collector]) }).set('Authorization', tokens.personal);
    assert.strictEqual(personal.status, 200, JSON.stringify(personal.body));
  });

  it('[CPS5] an access that lists a channel without reading it (create-only) keeps the refusal', async function () {
    const refused = await coreRequest.get('/' + username + '/events').query({ streams: JSON.stringify([ids.chat]) }).set('Authorization', tokens.createOnly);
    assert.strictEqual(refused.status, 403, JSON.stringify(refused.body));
    assert.strictEqual(refused.body.error?.id, 'forbidden');
    const absent = await coreRequest.get('/' + username + '/events').query({ streams: JSON.stringify([ids.absentChat]) }).set('Authorization', tokens.createOnly);
    assert.strictEqual(absent.status, 400, JSON.stringify(absent.body));
    assert.strictEqual(absent.body.error?.id, 'unknown-referenced-resource');
  });

  it('[CPS4] a stream with any other id the access cannot read keeps its answers', async function () {
    // `outsider` cannot read HIDDEN: a refusal, as before.
    const events = await coreRequest.get('/' + username + '/events').query({ streams: JSON.stringify([HIDDEN]) }).set('Authorization', tokens.outsider);
    assert.strictEqual(events.status, 403, JSON.stringify(events.body));
    assert.strictEqual(events.body.error?.id, 'forbidden');
    const rename = await coreRequest.put('/' + username + '/streams/' + HIDDEN).set('Authorization', tokens.outsider).send({ name: 'renamed' });
    assert.strictEqual(rename.status, 403, JSON.stringify(rename.body));
    const create = await coreRequest.post('/' + username + '/events').set('Authorization', tokens.outsider).send({ streamIds: [HIDDEN], type: 'note/txt', content: 'x' });
    assert.strictEqual(create.status, 403, JSON.stringify(create.body));
    // The scope itself (user-created, not derived from a counterparty) too.
    const scope = await coreRequest.get('/' + username + '/events').query({ streams: JSON.stringify([APP_SCOPE]) }).set('Authorization', tokens.outsider);
    assert.strictEqual(scope.status, 403, JSON.stringify(scope.body));
  });

  describe('[CPAN] relationship access names', function () {
    const backChannelName = (name) => 'cmc-back-channel-' + APP_CODE + '--' + slugOf(name);
    const dataGrantName = (name) => 'cmc:' + APP_CODE + ':' + name + '@cpsn.example.com';

    before(async function () {
      // The accesses the plugin creates for a relationship with alice (the
      // requester's back channel, the accepter's data grant), as stored.
      for (const name of [backChannelName('alice'), dataGrantName('alice')]) {
        await fixturesUser.access({ type: 'shared', name, token: cuid(), permissions: [{ streamId: ids.chat, level: 'contribute' }] });
      }
    });

    it('[CPN1] the names of the relationship accesses are refused on their shape, whether such an access exists or not', async function () {
      for (const token of [tokens.outsider, tokens.personal]) {
        for (const [name, absentName] of [[backChannelName('alice'), backChannelName('nobody')], [dataGrantName('alice'), dataGrantName('nobody')]]) {
          const create = (n) => coreRequest.post('/' + username + '/accesses').set('Authorization', token)
            .send({ type: 'shared', name: n, permissions: [{ streamId: PLAIN, level: 'read' }] });
          const got = await create(name);
          const missing = await create(absentName);
          assert.strictEqual(missing.status, 400, 'absent name: ' + JSON.stringify(missing.body));
          assert.strictEqual(missing.body.error?.data?.id, 'cmc-reserved-access-name', JSON.stringify(missing.body));
          assert.deepStrictEqual(shapeOf(got, name), shapeOf(missing, absentName), name);
        }
      }
      // Renaming an access into the family: the same refusal, app and personal tokens.
      for (const token of [tokens.outsider, tokens.personal]) {
        const own = await coreRequest.post('/' + username + '/accesses').set('Authorization', token)
          .send({ type: 'shared', name: 'cpsn-own-' + cuid(), permissions: [{ streamId: PLAIN, level: 'read' }] });
        assert.strictEqual(own.status, 201, JSON.stringify(own.body));
        const rename = await coreRequest.put('/' + username + '/accesses/' + own.body.access.id).set('Authorization', token)
          .send({ name: backChannelName('alice') });
        const renameAbsent = await coreRequest.put('/' + username + '/accesses/' + own.body.access.id).set('Authorization', token)
          .send({ name: backChannelName('nobody') });
        assert.strictEqual(renameAbsent.status, 400, JSON.stringify(renameAbsent.body));
        assert.deepStrictEqual(shapeOf(rename, backChannelName('alice')), shapeOf(renameAbsent, backChannelName('nobody')));
      }
    });

    it('[CPN3] the name an accept asks for its data grant is refused in the same shapes', async function () {
      // An accept trigger (the scope's app, the personal token): refused when
      // written, before anything is read or minted.
      for (const token of [tokens.scopeReader, tokens.personal]) {
        for (const [name, absentName] of [[backChannelName('alice'), backChannelName('nobody')], [dataGrantName('alice'), dataGrantName('nobody')]]) {
          const accept = (n) => coreRequest.post('/' + username + '/events').set('Authorization', token).send({
            streamIds: [APP_SCOPE], type: C.ET_ACCEPT, content: { capabilityUrl: 'https://cap@cpsn-peer.example.com/', accessName: n }
          });
          const got = await accept(name);
          const missing = await accept(absentName);
          assert.strictEqual(missing.status, 400, 'absent name: ' + JSON.stringify(missing.body));
          assert.strictEqual(missing.body.error?.data?.id, 'cmc-reserved-access-name', JSON.stringify(missing.body));
          assert.deepStrictEqual(shapeOf(got, name), shapeOf(missing, absentName), name);
        }
      }
      // The same name carried by an access request's invites.
      const request = (accessName) => coreRequest.post('/reg/access').send({
        requestingAppId: 'cpsn-app',
        requestedPermissions: [{ streamId: 'diary', level: 'read' }],
        cmcInvites: [{ capabilityUrl: 'https://cap@cpsn-peer.example.com/', accessName }]
      });
      const refused = await request(backChannelName('alice'));
      assert.strictEqual(refused.status, 400, JSON.stringify(refused.body));
      assert.strictEqual(refused.body.error?.data?.id, 'cmc-reserved-access-name', JSON.stringify(refused.body));
      const taken = await request('cpsn study grant');
      assert.strictEqual(taken.status, 201, JSON.stringify(taken.body));
    });

    it('[CPN2] other names, and an update keeping a stored name of the family, go on as before', async function () {
      const res = await coreRequest.post('/' + username + '/accesses').set('Authorization', tokens.outsider)
        .send({ type: 'shared', name: 'cmc-like but not derived', permissions: [{ streamId: PLAIN, level: 'read' }] });
      assert.strictEqual(res.status, 201, JSON.stringify(res.body));
      const list = await coreRequest.get('/' + username + '/accesses').set('Authorization', tokens.personal);
      const stored = list.body.accesses?.find((a) => a.name === dataGrantName('alice'));
      assert.ok(stored != null, JSON.stringify(list.body));
      const keep = await coreRequest.put('/' + username + '/accesses/' + stored.id).set('Authorization', tokens.personal)
        .send({ name: dataGrantName('alice'), expireAfter: 3600 });
      assert.strictEqual(keep.status, 200, JSON.stringify(keep.body));
    });
  });
});
