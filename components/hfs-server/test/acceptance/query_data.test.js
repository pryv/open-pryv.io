/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
// Tests pertaining to storing data in a hf series.

const { ErrorIds } = require('errors');
const cuid = require('cuid');
const assert = require('node:assert');
const superagent = require('superagent');
const { spawnContext, produceStorageConnection } = require('./test-helpers');
const testHelpers = require('test-helpers');
const databaseFixture = testHelpers.databaseFixture;

describe('[HFSQ] Querying data from a HF series', function () {
  let database, pryv;
  before(async function () {
    database = await produceStorageConnection();
    pryv = databaseFixture(database);
  });
  after(async function () {
    await pryv.clean();
  });
  // Set up a few ids that we'll use for testing. NOTE that these ids will
  // change on every test run.
  let userId, streamId, streamId2, eventId, accessToken, createOnlyToken, secondStreamToken;
  let deniedChildId, emailsEventId, mixedEventId, hiddenEventId, starReadToken, starNoneToken;
  let computableEventId, trashedComputableEventId, absentComputableEventId;
  before(() => {
    const computableId = () => 'cmcrl_' + require('node:crypto').randomBytes(16).toString('hex');
    computableEventId = computableId();
    trashedComputableEventId = computableId();
    absentComputableEventId = computableId();
    hiddenEventId = cuid();
    deniedChildId = cuid();
    emailsEventId = cuid();
    mixedEventId = cuid();
    starReadToken = cuid();
    starNoneToken = cuid();
    userId = cuid();
    streamId = cuid();
    streamId2 = cuid();
    eventId = cuid();
    accessToken = cuid();
    createOnlyToken = cuid();
    secondStreamToken = cuid();
  });
  // Build the fixture
  before(async () => {
    const user = await pryv.user(userId, {});
    await user.stream({ id: streamId });
    await user.stream({ id: streamId2 });
    await user.stream({ id: deniedChildId, parentId: streamId });
    await user.event({
      id: eventId,
      type: 'series:mass/kg',
      streamIds: [streamId, streamId2]
    });
    await user.event({ id: emailsEventId, type: 'series:mass/kg', streamIds: [':_emails:'] });
    await user.event({ id: mixedEventId, type: 'series:mass/kg', streamIds: [streamId, deniedChildId] });
    await user.event({ id: hiddenEventId, type: 'series:mass/kg', streamIds: [':_delegation:_internal:controlled'] });
    await user.event({ id: computableEventId, type: 'series:mass/kg', streamIds: [streamId, deniedChildId] });
    await user.event({ id: trashedComputableEventId, type: 'series:mass/kg', streamIds: [streamId, deniedChildId], trashed: true });
    await user.access({ token: starReadToken, type: 'app', permissions: [{ streamId: '*', level: 'read' }] });
    await user.access({
      token: starNoneToken,
      type: 'app',
      permissions: [{ streamId: '*', level: 'read' }, { streamId: deniedChildId, level: 'none' }]
    });
    await user.access({ token: accessToken, type: 'personal' });
    await user.session(accessToken);
    await user.access({
      token: createOnlyToken,
      type: 'app',
      permissions: [
        {
          streamId,
          level: 'create-only'
        }
      ]
    });
    await user.access({
      token: secondStreamToken,
      type: 'app',
      permissions: [
        {
          streamId: streamId2,
          level: 'read'
        }
      ]
    });
  });
  // Now start a HFS server.
  let server;
  before(async () => {
    server = await spawnContext.spawn();
  });
  after(async () => {
    await server.stop();
  });
  it('[Q1X1] should should accept a query with authentication token header', function () {
    return server
      .request()
      .get(`/${userId}/events/${eventId}/series`)
      .set('authorization', accessToken)
      .expect(200);
  });
  // Fixes #210
  it('[Q1X2] should accept a query with authentication token in url parameter', function () {
    return server
      .request()
      .get(`/${userId}/events/${eventId}/series?auth=` + accessToken)
      .expect(200);
  });
  it('[Q1X3] must accept basic auth schema', async function () {
    const url = new URL(server.baseUrl);
    const basicAuthUrl = url.href.replace(url.hostname, accessToken + '@' + url.hostname);
    const apiEndPointUrl = new URL(userId + '/events/' + eventId + '/series', basicAuthUrl).toString();
    const res = await superagent.get(apiEndPointUrl);
    assert.equal(res.status, 200);
  });
  // Fixes #212
  it('[RAIJ] should return core-metadata in every call', async function () {
    const res = await server
      .request()
      .get(`/${userId}/events/${eventId}/series`)
      .set('authorization', accessToken);
    assert.strictEqual(res.status, 200);
    assert.ok(res.body.meta !== undefined);
  });
  it("[XAI2] should accept a query when the authorized permission is on the event's 2nd streamId", async function () {
    const res = await server
      .request()
      .get(`/${userId}/events/${eventId}/series`)
      .set('authorization', secondStreamToken);
    assert.strictEqual(res.status, 200);
  });
  it('[I2ZH] should refuse a query for an unknown user', function () {
    return server
      .request()
      .get('/some-user/events/some-eventId/series')
      .set('authorization', 'someToken')
      .expect(404)
      .then((res) => {
        assert.ok(res.body.error);
        assert.strictEqual(res.body.error.id, ErrorIds.UnknownResource);
      });
  });
  it('[EYCA] should refuse a query missing the authorization token', function () {
    return server
      .request()
      .get(`/${userId}/events/${eventId}/series`)
      .expect(401)
      .then((res) => {
        assert.ok(res.body.error);
        assert.strictEqual(res.body.error.id, ErrorIds.MissingHeader);
      });
  });
  it('[OINY] should refuse a query containing an unauthorized token', function () {
    return server
      .request()
      .get(`/${userId}/events/${eventId}/series`)
      .set('authorization', 'invalid-auth')
      .expect(403)
      .then((res) => {
        assert.ok(res.body.error);
        assert.strictEqual(res.body.error.id, ErrorIds.InvalidAccessToken);
      });
  });
  it('[Q991] should return an unknown resource error when querying data ' +
        'for an nonexistent event id', function () {
    const nonexistentEventId = 'nonexistent-event-id';
    return server
      .request()
      .get(`/${userId}/events/` + nonexistentEventId + '/series')
      .set('authorization', accessToken)
      .expect(404)
      .then((res) => {
        const error = res.body.error;
        assert.ok(error);
        assert.strictEqual(error.id, ErrorIds.UnknownResource);
        assert.match(error.message, /Unknown event/);
      });
  });
  it('[QMC7] should refuse a query containing parameters with the wrong format', function () {
    return server
      .request()
      .get(`/${userId}/events/${eventId}/series`)
      .set('authorization', accessToken)
      .query({
        fromDeltaTime: 'hi-i-am-not-a-deltaTime',
        toDeltaTime: 'i-am-not-a-deltaTime-either'
      })
      .expect(400)
      .then((res) => {
        const err = res.body.error;
        assert.strictEqual(err.id, ErrorIds.InvalidParametersFormat);
      });
  });
  it('[QAR1] should refuse a bound given as an array or an object', async function () {
    for (const query of ['fromDeltaTime[]=5', 'toDeltaTime[]=5', 'fromDeltaTime[a]=5', 'toDeltaTime[]=1&toDeltaTime[]=2']) {
      const res = await server
        .request()
        .get(`/${userId}/events/${eventId}/series?` + query)
        .set('authorization', accessToken);
      assert.strictEqual(res.status, 400, query + ': ' + JSON.stringify(res.body));
      assert.strictEqual(res.body.error.id, ErrorIds.InvalidParametersFormat, query);
    }
  });
  it('[HGVV] should refuse a query when toTime is before fromTime', function () {
    return server
      .request()
      .get(`/${userId}/events/${eventId}/series`)
      .set('authorization', accessToken)
      .query({
        fromDeltaTime: 1000,
        toDeltaTime: 200
      })
      .expect(400)
      .then((res) => {
        const err = res.body.error;
        assert.strictEqual(err.id, ErrorIds.InvalidParametersFormat);
      });
  });
  it('[HFX1] should refuse a star read app token the series of an emails container item', async function () {
    const denied = await server.request().get(`/${userId}/events/${emailsEventId}/series`).set('authorization', starReadToken);
    assert.strictEqual(denied.status, 403);
    const own = await server.request().get(`/${userId}/events/${emailsEventId}/series`).set('authorization', accessToken);
    assert.strictEqual(own.status, 200);
  });
  it('[HFX3] the series of an event in a hidden region answers as a missing event (404), to the personal token too, for reads and writes', async function () {
    for (const token of [accessToken, starReadToken]) {
      const hidden = await server.request().get(`/${userId}/events/${hiddenEventId}/series`).set('authorization', token);
      const missing = await server.request().get(`/${userId}/events/hfx3-missing/series`).set('authorization', token);
      assert.strictEqual(hidden.status, 404, JSON.stringify(hidden.body));
      assert.strictEqual(hidden.body.error?.id, ErrorIds.UnknownResource);
      assert.strictEqual(hidden.body.error?.id, missing.body.error?.id);
    }
    const write = await server.request().post(`/${userId}/events/${hiddenEventId}/series`).set('authorization', accessToken)
      .send({ format: 'flatJSON', fields: ['deltaTime', 'value'], points: [[0, 1]] });
    assert.strictEqual(write.status, 404, JSON.stringify(write.body));
    assert.strictEqual(write.body.error?.id, ErrorIds.UnknownResource);
  });
  it('[HFX4] the series of an event with a computable id the token cannot read answers as an absent id of that shape (404), for reads and writes', async function () {
    const points = { format: 'flatJSON', fields: ['deltaTime', 'value'], points: [[0, 1]] };
    const read = (id) => server.request().get(`/${userId}/events/${id}/series`).set('authorization', starNoneToken);
    const write = (id) => server.request().post(`/${userId}/events/${id}/series`).set('authorization', starNoneToken).send(points);
    // The batch route loads its events the same way.
    const batch = (id) => server.request().post(`/${userId}/series/batch`).set('authorization', starNoneToken)
      .send({ format: 'seriesBatch', data: [{ eventId: id, data: points }] });
    // The answer with what legitimately differs taken out: the id named and the server's meta.
    const shapeOf = (res, id) => {
      const body = JSON.parse(JSON.stringify(res.body ?? {}).split(id).join('<id>'));
      delete body.meta;
      return { status: res.status, body };
    };
    for (const id of [computableEventId, trashedComputableEventId]) {
      for (const [name, call] of [['read', read], ['write', write], ['batch', batch]]) {
        const denied = await call(id);
        const missing = await call(absentComputableEventId);
        assert.strictEqual(missing.status, 404, 'control, ' + name + ': ' + JSON.stringify(missing.body));
        assert.deepStrictEqual(shapeOf(denied, id), shapeOf(missing, absentComputableEventId), name + ' / ' + id);
      }
    }
    // A token that reads it is answered as before.
    const allowed = await server.request().get(`/${userId}/events/${computableEventId}/series`).set('authorization', accessToken);
    assert.strictEqual(allowed.status, 200, JSON.stringify(allowed.body));
  });
  it('[HFX2] should refuse the series of an event that has a stream the token is denied', async function () {
    const denied = await server.request().get(`/${userId}/events/${mixedEventId}/series`).set('authorization', starNoneToken);
    assert.strictEqual(denied.status, 403);
    const allowed = await server.request().get(`/${userId}/events/${eventId}/series`).set('authorization', starNoneToken);
    assert.strictEqual(allowed.status, 200);
  });
  it('[XI4M] should refuse a query with a "create-only" token', async function () {
    const res = await server
      .request()
      .get(`/${userId}/events/${eventId}/series`)
      .set('authorization', createOnlyToken)
      .query({
        fromDeltaTime: 0,
        toDeltaTime: 100
      });
    assert.equal(res.status, 403);
  });
});
