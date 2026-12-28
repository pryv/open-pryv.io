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
      { name: 'accesses.create permission', run: () => coreRequest.post('/' + username + '/accesses').set('Authorization', token).send({ name: 'cpsn-' + cuid(), permissions: [{ streamId: id, level: 'read' }] }) }
    ];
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

    // `outsider` manages another stream only; `starNone` manages everything
    // but the scope (`none` there); `scopeReader` reads and contributes to the
    // scope.
    tokens.outsider = cuid();
    await fixturesUser.access({ token: tokens.outsider, type: 'app', permissions: [{ streamId: PLAIN, level: 'manage' }] });
    tokens.starNone = cuid();
    await fixturesUser.access({ token: tokens.starNone, type: 'app', permissions: [{ streamId: '*', level: 'manage' }, { streamId: APP_SCOPE, level: 'none' }] });
    tokens.scopeReader = cuid();
    await fixturesUser.access({ token: tokens.scopeReader, type: 'app', permissions: [{ streamId: APP_SCOPE, level: 'contribute' }] });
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
    for (const token of [tokens.outsider, tokens.starNone]) {
      for (const [id, absentId] of [[ids.chat, ids.absentChat], [ids.collector, ids.absentCollector]]) {
        const existing = byStreamIdCalls(token, id);
        const absent = byStreamIdCalls(token, absentId);
        for (let i = 0; i < existing.length; i++) {
          const label = existing[i].name + ' / ' + id + ' / ' + (token === tokens.outsider ? 'outsider' : 'starNone');
          const got = await existing[i].run();
          const missing = await absent[i].run();
          assert.ok(missing.status >= 400, 'control, absent id: ' + label + ': ' + JSON.stringify(missing.body));
          assert.deepStrictEqual(shapeOf(got, id), shapeOf(missing, absentId), label);
        }
      }
    }
    // Nothing was changed through those calls.
    for (const id of [ids.chat, ids.collector]) {
      const stored = await mall.streams.getOneWithNoChildren(userId, id, 'local');
      assert.ok(stored != null, id);
      assert.notStrictEqual(stored.name, 'renamed', id);
      assert.ok(!stored.trashed, id);
      assert.strictEqual(stored.parentId, id === ids.chat ? ids.chatsParent : ids.collectorsParent);
    }
    for (const id of [ids.absentChat, ids.absentCollector]) {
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
      // Renaming an access into the family: the same refusal.
      const own = await coreRequest.post('/' + username + '/accesses').set('Authorization', tokens.outsider)
        .send({ type: 'shared', name: 'cpsn-own-' + cuid(), permissions: [{ streamId: PLAIN, level: 'read' }] });
      assert.strictEqual(own.status, 201, JSON.stringify(own.body));
      const rename = await coreRequest.put('/' + username + '/accesses/' + own.body.access.id).set('Authorization', tokens.outsider)
        .send({ name: backChannelName('alice') });
      const renameAbsent = await coreRequest.put('/' + username + '/accesses/' + own.body.access.id).set('Authorization', tokens.outsider)
        .send({ name: backChannelName('nobody') });
      assert.strictEqual(renameAbsent.status, 400, JSON.stringify(renameAbsent.body));
      assert.deepStrictEqual(shapeOf(rename, backChannelName('alice')), shapeOf(renameAbsent, backChannelName('nobody')));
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
