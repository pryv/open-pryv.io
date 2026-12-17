/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * Named-only stream regions: the shared-secrets namespace and the emails
 * container. Neither is ever in a wildcard read; past that, each keeps its own
 * rule for an access that is not the personal one:
 *   - shared secrets: an access reaches its own substream only (the root is
 *     listed as the place that holds it, nothing else of the namespace);
 *   - emails: no access but the personal one reaches the container.
 * The same rule holds on every read path: events.get, the single reads,
 * streams.get (the listing, `parentId`) and the stream deletion records.
 */

/* global initTests, initCore, coreRequest, getNewFixture, assert, cuid */

const timestamp = require('unix-timestamp');

describe('[NMRA] named-only stream regions', function () {
  this.timeout(120_000);

  const SS_ROOT = ':_shared-secrets:';
  const EMAILS = ':_emails:';

  let fixtures, fixturesUser, username, personal;
  let appA, appB, sharedStar, appNone;
  let itemA, itemB, emailItemId;

  function streamsGet (token, query = {}) {
    return coreRequest.get('/' + username + '/streams').set('Authorization', token).query(query);
  }
  function eventsGet (token, query = {}) {
    return coreRequest.get('/' + username + '/events').set('Authorization', token).query(Object.assign({ limit: 1000, state: 'all' }, query));
  }
  function flatIds (nodes, out = []) {
    for (const n of (nodes || [])) { out.push(n.id); flatIds(n.children, out); }
    return out;
  }
  async function apiApp (permissions) {
    const res = await coreRequest.post('/' + username + '/accesses').set('Authorization', personal)
      .send({ name: 'nmr-' + cuid(), type: 'app', permissions });
    assert.strictEqual(res.status, 201, JSON.stringify(res.body));
    return { token: res.body.access.token, id: res.body.access.id };
  }
  async function createSecret (token) {
    const res = await coreRequest.post('/' + username + '/shared-secrets').set('Authorization', token).send({
      ttl: 300,
      title: 'nmr',
      onConsumed: { message: 'used' },
      secret: { x: 1 }
    });
    assert.strictEqual(res.status, 201, JSON.stringify(res.body));
    return res.body.sharedSecret.id ?? res.body.sharedSecret.eventId;
  }

  before(async function () {
    await initTests();
    await initCore();
    fixtures = getNewFixture();
    username = 'nmr' + cuid().toLowerCase().slice(-10);
    personal = cuid();
    fixturesUser = await fixtures.user(username, { email: cuid() + '@nmr.example.com' });
    await fixturesUser.access({ token: personal, type: 'personal' });
    await fixturesUser.session(personal);
    await fixturesUser.stream({ id: 'nmr-plain', name: 'plain' });
    // Seeds the emails container (one event per address).
    const added = await coreRequest.put('/' + username + '/account').set('Authorization', personal)
      .send({ emails: { add: [cuid() + '@nmr-extra.example.com'] } });
    assert.strictEqual(added.status, 200, JSON.stringify(added.body));
    const named = await eventsGet(personal, { streams: JSON.stringify([EMAILS]) });
    assert.strictEqual(named.status, 200, JSON.stringify(named.body));
    emailItemId = named.body.events[0]?.id;
    assert.ok(emailItemId != null, 'an email item: ' + JSON.stringify(named.body));

    appA = await apiApp([{ streamId: '*', level: 'read' }]);
    appB = await apiApp([{ streamId: '*', level: 'read' }]);
    appNone = await apiApp([{ streamId: 'nmr-plain', level: 'read' }]);
    sharedStar = cuid();
    await fixturesUser.access({ token: sharedStar, type: 'shared', permissions: [{ streamId: '*', level: 'read' }] });
    itemA = await createSecret(appA.token);
    itemB = await createSecret(appB.token);
    assert.ok(itemA != null && itemB != null);
  });

  after(async function () {
    await fixtures.clean();
  });

  it('[NMR1] streams.get never lists the emails container to an access other than the personal one', async function () {
    const own = await streamsGet(personal);
    assert.strictEqual(own.status, 200, JSON.stringify(own.body));
    assert.ok(flatIds(own.body.streams).includes(EMAILS), 'personal lists it: ' + JSON.stringify(flatIds(own.body.streams)));
    for (const [label, token] of [['app *', appA.token], ['shared *', sharedStar], ['app plain', appNone.token]]) {
      for (const query of [{}, { state: 'all' }]) {
        const res = await streamsGet(token, query);
        assert.strictEqual(res.status, 200, label + ' ' + JSON.stringify(res.body));
        assert.ok(!flatIds(res.body.streams).includes(EMAILS), label + ' ' + JSON.stringify(query) + ': ' + JSON.stringify(flatIds(res.body.streams)));
      }
    }
  });

  it('[NMR2] streams.get with the emails container as parentId is refused to an access other than the personal one, whatever its permissions', async function () {
    const own = await streamsGet(personal, { parentId: EMAILS });
    assert.strictEqual(own.status, 200, JSON.stringify(own.body));
    for (const [label, token] of [['app *', appA.token], ['shared *', sharedStar], ['app plain', appNone.token]]) {
      for (const parentId of [EMAILS, ':local:' + EMAILS]) {
        const res = await streamsGet(token, { parentId });
        assert.strictEqual(res.status, 403, label + ' ' + parentId + ': ' + JSON.stringify(res.body));
        assert.strictEqual(res.body.error?.id, 'forbidden', JSON.stringify(res.body));
      }
    }
  });

  it('[NMR3] shared secrets: streams.get lists an access its own substream and the root, nothing else of the namespace', async function () {
    const own = await streamsGet(personal);
    const personalIds = flatIds(own.body.streams);
    for (const id of [SS_ROOT, SS_ROOT + appA.id, SS_ROOT + appB.id]) assert.ok(personalIds.includes(id), 'personal: ' + id);
    const res = await streamsGet(appA.token);
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    const ids = flatIds(res.body.streams);
    assert.ok(ids.includes(SS_ROOT) && ids.includes(SS_ROOT + appA.id), JSON.stringify(ids));
    assert.ok(!ids.includes(SS_ROOT + appB.id), JSON.stringify(ids));
    const shared = flatIds((await streamsGet(sharedStar)).body.streams);
    assert.ok(!shared.some((id) => id.startsWith(SS_ROOT + appA.id) || id.startsWith(SS_ROOT + appB.id)), JSON.stringify(shared));

    assert.strictEqual((await streamsGet(appA.token, { parentId: SS_ROOT + appA.id })).status, 200);
    for (const parentId of [SS_ROOT, SS_ROOT + appB.id, SS_ROOT + 'missing' + cuid()]) {
      const refused = await streamsGet(appA.token, { parentId });
      assert.strictEqual(refused.status, 403, parentId + ': ' + JSON.stringify(refused.body));
    }
  });

  it('[NMR4] shared secrets: another access\'s substream spelled with the local-store prefix is refused as the plain spelling', async function () {
    for (const id of [SS_ROOT + appB.id, SS_ROOT + 'missing' + cuid()]) {
      const res = await streamsGet(appA.token, { parentId: ':local:' + id });
      assert.strictEqual(res.status, 403, id + ': ' + JSON.stringify(res.body));
      assert.strictEqual(res.body.error?.id, 'forbidden', JSON.stringify(res.body));
    }
  });

  it('[NMR5] stream deletion records: an access other than the personal one gets none of another access\'s substream nor of the emails container', async function () {
    const deleted = timestamp.now();
    const otherSubstream = SS_ROOT + 'nmrgone' + cuid().toLowerCase().slice(-8);
    const emailsChild = EMAILS + 'nmrgone' + cuid().toLowerCase().slice(-8);
    for (const id of [otherSubstream, emailsChild, 'nmr-gone']) await fixturesUser.stream({ id, name: id, deleted });
    const query = { includeDeletionsSince: timestamp.now('-1h') };
    const appRes = await streamsGet(appA.token, query);
    assert.strictEqual(appRes.status, 200, JSON.stringify(appRes.body));
    const appIds = appRes.body.streamDeletions.map((d) => d.id);
    assert.ok(appIds.includes('nmr-gone'), JSON.stringify(appIds));
    for (const id of [otherSubstream, emailsChild]) assert.ok(!appIds.includes(id), 'app: ' + id);
    const personalIds = (await streamsGet(personal, query)).body.streamDeletions.map((d) => d.id);
    for (const id of [otherSubstream, emailsChild, 'nmr-gone']) assert.ok(personalIds.includes(id), 'personal: ' + id);
  });

  it('[NMR6] events reads: never in a wildcard; an access reads its own shared secrets by name, another\'s is refused, the emails container answers nothing', async function () {
    for (const token of [personal, appA.token, sharedStar]) {
      const star = await eventsGet(token);
      assert.strictEqual(star.status, 200, JSON.stringify(star.body));
      const ids = star.body.events.map((e) => e.id);
      for (const id of [itemA, itemB, emailItemId]) assert.ok(!ids.includes(id), 'wildcard: ' + id);
    }
    const ownItems = await eventsGet(appA.token, { streams: JSON.stringify([SS_ROOT + appA.id]) });
    assert.strictEqual(ownItems.status, 200, JSON.stringify(ownItems.body));
    assert.deepStrictEqual(ownItems.body.events.map((e) => e.id), [itemA]);
    for (const streams of [[SS_ROOT + appB.id], [SS_ROOT]]) {
      const refused = await eventsGet(appA.token, { streams: JSON.stringify(streams) });
      assert.strictEqual(refused.status, 403, JSON.stringify(streams) + ' ' + JSON.stringify(refused.body));
    }
    const emails = await eventsGet(appA.token, { streams: JSON.stringify([EMAILS]) });
    assert.strictEqual(emails.status, 200, JSON.stringify(emails.body));
    assert.deepStrictEqual(emails.body.events, []);
    const personalItems = await eventsGet(personal, { streams: JSON.stringify([SS_ROOT, EMAILS]) });
    const personalIds = personalItems.body.events.map((e) => e.id);
    for (const id of [itemA, itemB, emailItemId]) assert.ok(personalIds.includes(id), 'personal: ' + id);

    for (const [token, id, status] of [[appA.token, itemA, 200], [appA.token, itemB, 403], [appA.token, emailItemId, 403], [personal, itemB, 200], [personal, emailItemId, 200]]) {
      const one = await coreRequest.get('/' + username + '/events/' + id).set('Authorization', token);
      assert.strictEqual(one.status, status, id + ': ' + JSON.stringify(one.body));
    }
  });

  it('[NMRD] events reads: a stream below the emails container (written storage-side) is read by no access other than the personal one, named or granted', async function () {
    const { getMall } = require('mall');
    const { getUsersRepository } = require('business/src/users/index.ts');
    const userId = await (await getUsersRepository()).getUserIdForUsername(username);
    const child = EMAILS + 'nmrd' + cuid().toLowerCase().slice(-8);
    await fixturesUser.stream({ id: child, parentId: EMAILS, name: child });
    const childEventId = (await (await getMall()).events.create(userId, { streamIds: [child], type: 'note/txt', content: 'nmrd' })).id;
    const granted = cuid();
    await fixturesUser.access({ token: granted, type: 'app', permissions: [{ streamId: child, level: 'read' }] });

    for (const [label, token, query] of [
      ['app * named', appA.token, { streams: JSON.stringify([child]) }],
      ['app * named, marker', appA.token, { streams: JSON.stringify([child + '!']) }],
      ['app * in all', appA.token, { streams: JSON.stringify([{ any: ['nmr-plain'], all: [child] }]) }],
      ['granted, no streams', granted, {}],
      ['granted, named', granted, { streams: JSON.stringify([child]) }]
    ]) {
      const res = await eventsGet(token, query);
      assert.strictEqual(res.status, 200, label + ': ' + JSON.stringify(res.body));
      assert.ok(!res.body.events.some((e) => e.id === childEventId), label + ': ' + JSON.stringify(res.body.events.map((e) => e.id)));
    }
    // control: the personal access reads it by name
    const own = await eventsGet(personal, { streams: JSON.stringify([child]) });
    assert.deepStrictEqual(own.body.events.map((e) => e.id), [childEventId]);
  });

  it('[NMRE] events reads: another access\'s shared-secret substream is refused whether it exists or not', async function () {
    for (const id of [SS_ROOT + appB.id, SS_ROOT + 'missing' + cuid(), SS_ROOT + 'missing' + cuid() + '!']) {
      const res = await eventsGet(appA.token, { streams: JSON.stringify([id]) });
      assert.strictEqual(res.status, 403, id + ': ' + JSON.stringify(res.body));
      assert.strictEqual(res.body.error?.id, 'forbidden', JSON.stringify(res.body));
    }
  });

  it('[NMRF] events reads: the marker, local-store and `all` spellings of the two namespaces answer as the plain ones', async function () {
    for (const streams of [[EMAILS + '!'], [':local:' + EMAILS], [{ any: ['nmr-plain'], all: [EMAILS + '!'] }], [{ any: ['nmr-plain'], all: [EMAILS] }]]) {
      const res = await eventsGet(appA.token, { streams: JSON.stringify(streams) });
      assert.strictEqual(res.status, 200, JSON.stringify(streams) + ': ' + JSON.stringify(res.body));
      assert.ok(!res.body.events.some((e) => e.id === emailItemId || (e.streamIds || []).some((s) => s.startsWith(EMAILS))),
        JSON.stringify(streams) + ': ' + JSON.stringify(res.body.events));
    }
    for (const streams of [[SS_ROOT + appB.id + '!'], [':local:' + SS_ROOT + appB.id]]) {
      const res = await eventsGet(appA.token, { streams: JSON.stringify(streams) });
      assert.strictEqual(res.status, 403, JSON.stringify(streams) + ': ' + JSON.stringify(res.body));
    }
    const ownLocal = await eventsGet(appA.token, { streams: JSON.stringify([':local:' + SS_ROOT + appA.id]) });
    assert.strictEqual(ownLocal.status, 200, JSON.stringify(ownLocal.body));
    assert.deepStrictEqual(ownLocal.body.events.map((e) => e.id), [itemA]);
  });

  it('[NMRG] streams.get: an access\'s own substream spelled with the local-store prefix is listed, also before its first secret', async function () {
    const res = await streamsGet(appA.token, { parentId: ':local:' + SS_ROOT + appA.id });
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    const fresh = await apiApp([{ streamId: 'nmr-plain', level: 'read' }]);
    for (const parentId of [':local:' + SS_ROOT + fresh.id, SS_ROOT + fresh.id]) {
      const first = await streamsGet(fresh.token, { parentId });
      assert.strictEqual(first.status, 200, parentId + ': ' + JSON.stringify(first.body));
      assert.deepStrictEqual(first.body.streams, []);
    }
  });
});
