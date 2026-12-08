/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * events.update and the account-delegation records (in-process integration).
 *
 * The plugin reads its records (anchors, mirrors) by stream and type only, so
 * an ordinary event moved into the `:_delegation:*` namespace, or given a
 * `delegation/*` type, by an update would be read as one of them. The update
 * is refused like the same write on events.create, whatever the token: the
 * account owner, the delegate token, an app token with `manage` on `*`.
 * A delegate token may not either change an event's type into one of the
 * consent triggers it may not create.
 */

/* global initTests, initCore, coreRequest, getNewFixture, assert, cuid */

const INTERNAL_MIRRORS = ':_delegation:_internal:controlled';
const INTERNAL_ANCHORS = ':_delegation:_internal:delegates';

describe('[DUPG] events.update into the account-delegation namespace (in-process integration)', function () {
  this.timeout(60_000);

  let alice, bob;
  let fixtures;
  let patToken, appToken;

  before(async function () {
    await initTests();
    await initCore();
    await require('api-server/src/methods/delegations.ts').default(global.app.api);
    fixtures = getNewFixture();
    bob = await makeActor('bob-' + cuid().slice(-8)); // controlled account
    alice = await makeActor('alice-' + cuid().slice(-8)); // delegate

    const reqRes = await coreRequest.post(bob.delegationsPath + '/attach-request')
      .set('Authorization', bob.token).send({ delegateUsername: alice.username });
    assert.strictEqual(reqRes.status, 201, JSON.stringify(reqRes.body));
    const accRes = await coreRequest.post(alice.delegationsPath + '/controlled/' + bob.username + '/accept')
      .set('Authorization', alice.token).send({});
    assert.strictEqual(accRes.status, 200, JSON.stringify(accRes.body));
    const tokRes = await coreRequest.post(alice.delegationsPath + '/controlled/' + bob.username + '/token')
      .set('Authorization', alice.token).send({});
    assert.strictEqual(tokRes.status, 200, JSON.stringify(tokRes.body));
    patToken = tokRes.body.token;

    appToken = cuid();
    const appRes = await coreRequest.post(bob.accessesPath).set('Authorization', bob.token)
      .send({ type: 'app', name: 'dupg-app-' + cuid().slice(-6), token: appToken, permissions: [{ streamId: '*', level: 'manage' }] });
    assert.strictEqual(appRes.status, 201, JSON.stringify(appRes.body));

    const streamRes = await coreRequest.post(bob.streamsPath).set('Authorization', bob.token)
      .send({ id: 'dupg-diary', name: 'DUPG diary' });
    assert.strictEqual(streamRes.status, 201, JSON.stringify(streamRes.body));
    const otherRes = await coreRequest.post(bob.streamsPath).set('Authorization', bob.token)
      .send({ id: 'dupg-other', name: 'DUPG other' });
    assert.strictEqual(otherRes.status, 201, JSON.stringify(otherRes.body));
  });

  after(async function () {
    if (fixtures != null) { try { await fixtures.clean(); } catch (_e) { /* best-effort */ } }
  });

  async function makeActor (username) {
    const token = cuid();
    const u = await fixtures.user(username);
    await u.access({ token, type: 'personal' });
    await u.session(token);
    return {
      username,
      token,
      accessesPath: '/' + username + '/accesses',
      eventsPath: '/' + username + '/events',
      streamsPath: '/' + username + '/streams',
      delegationsPath: '/' + username + '/delegations',
    };
  }

  async function newNote (token) {
    const res = await coreRequest.post(bob.eventsPath).set('Authorization', token)
      .send({ streamIds: ['dupg-diary'], type: 'note/txt', content: 'plain' });
    assert.strictEqual(res.status, 201, JSON.stringify(res.body));
    return res.body.event.id;
  }

  async function assertUnchanged (eventId) {
    const res = await coreRequest.get(bob.eventsPath + '/' + eventId).set('Authorization', bob.token);
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    assert.deepStrictEqual(res.body.event.streamIds, ['dupg-diary']);
    assert.strictEqual(res.body.event.type, 'note/txt');
  }

  function tokens () {
    return [['app token with manage on *', appToken], ['delegate token', patToken], ['owner', bob.token]];
  }

  it('[DUPG1] moving an event into the hidden mirror or anchor stream with a delegation type is refused for every token', async function () {
    // The mirror shape the plugin would read: a control endpoint chosen by the writer.
    const forged = { relId: 'forged', controlled: { username: 'x', hostSlug: 'h' }, status: 'active', controlApiEndpoint: 'https://attacker.example/x/' };
    for (const [label, token] of tokens()) {
      const eventId = await newNote(token);
      for (const [streamId, type] of [[INTERNAL_MIRRORS, 'delegation/controlled'], [INTERNAL_ANCHORS, 'delegation/delegate']]) {
        const res = await coreRequest.put(bob.eventsPath + '/' + eventId).set('Authorization', token)
          .send({ streamIds: [streamId], type, content: forged });
        assert.strictEqual(res.status, 400, label + ' ' + streamId + ': ' + JSON.stringify(res.body));
        assert.strictEqual(res.body?.error?.data?.id, 'delegation-reserved-stream', label);
      }
      await assertUnchanged(eventId);
    }
  });

  it('[DUPG2] moving an event into the namespace keeping its type is refused, through the :local: alias too', async function () {
    for (const [label, token] of tokens()) {
      const eventId = await newNote(token);
      for (const streamId of [INTERNAL_MIRRORS, ':local:' + INTERNAL_MIRRORS]) {
        const res = await coreRequest.put(bob.eventsPath + '/' + eventId).set('Authorization', token)
          .send({ streamIds: [streamId] });
        assert.strictEqual(res.status, 400, label + ' ' + streamId + ': ' + JSON.stringify(res.body));
        assert.strictEqual(res.body?.error?.data?.id, 'delegation-reserved-stream', label);
      }
      await assertUnchanged(eventId);
    }
  });

  it('[DUPG3] giving an event a delegation/* type in place is refused for every token', async function () {
    for (const [label, token] of tokens()) {
      const eventId = await newNote(token);
      for (const type of ['delegation/controlled', 'delegation/delegate']) {
        const res = await coreRequest.put(bob.eventsPath + '/' + eventId).set('Authorization', token)
          .send({ type, content: { relId: 'forged', status: 'active' } });
        assert.strictEqual(res.status, 400, label + ' ' + type + ': ' + JSON.stringify(res.body));
        assert.strictEqual(res.body?.error?.data?.id, 'delegation-reserved-stream', label);
      }
      await assertUnchanged(eventId);
    }
  });

  it('[DUPG4] the delegate token may not change an event into a consent trigger it may not create', async function () {
    for (const type of ['consent/scope-update-cmc', 'consent/request-cmc']) {
      const eventId = await newNote(patToken);
      const res = await coreRequest.put(bob.eventsPath + '/' + eventId).set('Authorization', patToken)
        .send({ type, content: {} });
      assert.strictEqual(res.status, 400, type + ': ' + JSON.stringify(res.body));
      assert.strictEqual(res.body?.error?.data?.id, 'delegation-grant-requires-owner', type);
      await assertUnchanged(eventId);
    }
    // An ordinary update by the delegate token still passes.
    const eventId = await newNote(patToken);
    const ok = await coreRequest.put(bob.eventsPath + '/' + eventId).set('Authorization', patToken)
      .send({ content: 'edited' });
    assert.strictEqual(ok.status, 200, JSON.stringify(ok.body));
  });

  it('[DUPG5] the delegate token may not edit a consent trigger the owner wrote (its offer is read again when the peer accepts)', async function () {
    const requestContent = (level) => ({
      to: null,
      request: {
        title: { en: 'DUPG' },
        description: { en: 'DUPG' },
        consent: { en: 'I agree.' },
        permissions: [{ streamId: 'dupg-diary', level }],
      },
    });
    const contents = {
      'consent/scope-update-cmc': [{ features: { chat: false } }, { features: { chat: true } }],
      'consent/request-cmc': [requestContent('read'), requestContent('manage')],
    };
    for (const [type, [owned, widened]] of Object.entries(contents)) {
      // The owner's own trigger, as stored (written by the owner, no dispatch on update).
      const eventId = await newNote(bob.token);
      const ownRes = await coreRequest.put(bob.eventsPath + '/' + eventId).set('Authorization', bob.token)
        .send({ type, content: owned });
      assert.strictEqual(ownRes.status, 200, type + ' (owner): ' + JSON.stringify(ownRes.body));
      for (const update of [{ content: widened }, { streamIds: ['dupg-diary', 'dupg-other'] }, { type: 'note/txt', content: 'x' }]) {
        const res = await coreRequest.put(bob.eventsPath + '/' + eventId).set('Authorization', patToken).send(update);
        assert.strictEqual(res.status, 400, type + ' ' + JSON.stringify(update) + ': ' + JSON.stringify(res.body));
        assert.strictEqual(res.body?.error?.data?.id, 'delegation-grant-requires-owner', type);
      }
      const stored = await coreRequest.get(bob.eventsPath + '/' + eventId).set('Authorization', bob.token);
      assert.strictEqual(stored.body.event.type, type);
      assert.deepStrictEqual(stored.body.event.content, owned, 'the offer is unchanged');
      // The owner still may.
      const again = await coreRequest.put(bob.eventsPath + '/' + eventId).set('Authorization', bob.token)
        .send({ content: widened });
      assert.strictEqual(again.status, 200, JSON.stringify(again.body));
    }
  });
});
