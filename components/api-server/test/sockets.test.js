/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
/**
 * Tests Socket.IO access to the API.
 */

const timestamp = require('unix-timestamp');
const _ = require('lodash');
const assert = require('node:assert');
const async = require('async');
const io = require('socket.io-client');
const queryString = require('qs');
const charlatan = require('charlatan');
const superagent = require('superagent');

const { context } = require('./test-helpers');
const helpers = require('./helpers');
const ErrorIds = require('errors').ErrorIds;
const server = helpers.dependencies.instanceManager;
const streamsMethodsSchema = require('../src/schema/streamsMethods.ts');
const eventsMethodsSchema = require('../src/schema/eventsMethods.ts');
const validation = helpers.validation;
const testData = helpers.dynData({ prefix: 'sock' });
const { integrity } = require('business');
const { ConditionVariable } = require('test-helpers').syncPrimitives;

describe('[SK01] Socket.IO', function () {
  const user = structuredClone(testData.users[0]);
  const namespace = '/' + user.username;
  const otherUser = testData.users[1];
  let token = null;
  let otherToken = null;
  let cleanupConnections = [];

  // Connects to `namespace` given `queryParams`. Connections are disconnected
  // after each test automatically.
  function connect (namespace, queryParams) {
    const paramsWithNS = queryParams || {};
    const url = server.url + namespace + '?' + queryString.stringify(paramsWithNS);
    const conn = io.connect(url, { forceNew: true });
    cleanupConnections.push(conn);
    return conn;
  }

  // Disconnects all connections in cleanupConnections; then empties it.
  afterEach(() => {
    for (const conn of cleanupConnections) {
      conn.disconnect();
    }
    cleanupConnections = [];
  });

  let ioCons = {};
  // Waits until all the connections stored as properties of `ioCons` are
  // connected.
  function whenAllConnectedDo (callback) {
    const conKeys = Object.keys(ioCons); let conCount = 0;
    conKeys.forEach(function (key) {
      ioCons[key].once('connect', function () {
        conCount++;
        if (conCount === conKeys.length) {
          callback();
        }
      });
    });
  }

  // Reset ioCons to be empty.
  afterEach(() => {
    ioCons = {};
  });

  // Reset database contents for the tests here.
  before(function (done) {
    let request = null; let otherRequest = null;
    async.series([
      testData.resetUsers,
      testData.resetAccesses,
      function (stepDone) {
        // have some accesses ready for another account to check notifications
        testData.resetAccesses(stepDone, otherUser, null, true);
      },
      server.ensureStarted.bind(server, helpers.dependencies.settings),
      function (stepDone) {
        request = helpers.request(server.url);
        request.login(user, stepDone);
      },
      function (stepDone) {
        otherRequest = helpers.request(server.url);
        otherRequest.login(otherUser, stepDone);
      }
    ], function (err) {
      if (err) {
        return done(err);
      }
      token = request && request.token;
      otherToken = otherRequest && otherRequest.token;
      done();
    });
  });

  beforeEach(function (done) {
    async.series([testData.resetStreams, testData.resetEvents], done);
  });

  it('[25M0] must dynamically create a namespace for the user', function (done) {
    ioCons.con = connect(namespace, { auth: token });
    // We expect communication to work.
    ioCons.con.once('connect', done);
    ioCons.con.once('connect_error', function (err) {
      done(err || new Error('Connection failed.'));
    });
  });

  it('[9ZH8] must send correct CORS headers', async function () {
    const url = server.url +
            '/socket.io/' +
            namespace +
            '?auth=' +
            token +
            '&EIO=4&transport=polling';
    const res = await superagent
      .get(url)
      .set('Origin', 'https://www.bogus.com:6752');
    assert.strictEqual(res.headers['access-control-allow-origin'], 'https://www.bogus.com:6752');
    assert.strictEqual(res.headers['access-control-allow-credentials'], 'true');
  });

  it('[NSF4] Engine.IO answers forbid MIME sniffing: polling handshake and Engine.IO error', async function () {
    const handshake = await superagent
      .get(server.url + '/socket.io/' + namespace + '?auth=' + token + '&EIO=4&transport=polling');
    assert.strictEqual(handshake.status, 200);
    assert.strictEqual(handshake.headers['x-content-type-options'], 'nosniff', 'handshake');
    const unknownTransport = await superagent
      .get(server.url + '/socket.io/?EIO=4&transport=bogus')
      .ok(() => true);
    assert.strictEqual(unknownTransport.status, 400);
    assert.strictEqual(unknownTransport.headers['x-content-type-options'], 'nosniff', 'Engine.IO error');
  });

  it('[VGKX] must connect with twice user name in the path (DnsLess)', function (done) {
    const dashUser = testData.users[4]; let dashRequest = null;
    async.series([
      function (stepDone) {
        testData.resetAccesses(stepDone, dashUser, null, true);
      },
      function (stepDone) {
        dashRequest = helpers.request(server.url);
        dashRequest.login(dashUser, stepDone);
      },
      function (stepDone) {
        ioCons.con = connect('/' + dashUser.username + '/' + dashUser.username, { auth: testData.accesses[2].token });
        ioCons.con.once('error', function (e) {
          stepDone(e || new Error('Communication failed.'));
        });
        ioCons.con.once('connect', stepDone);
      }
    ], done);
  });

  it('[VGKH] must connect to a user with a dash in the username', function (done) {
    const dashUser = testData.users[4]; let dashRequest = null;
    async.series([
      function (stepDone) {
        testData.resetAccesses(stepDone, dashUser, null, true);
      },
      function (stepDone) {
        dashRequest = helpers.request(server.url);
        dashRequest.login(dashUser, stepDone);
      },
      function (stepDone) {
        ioCons.con = connect('/' + dashUser.username, {
          auth: testData.accesses[2].token
        });
        ioCons.con.once('error', function (e) {
          stepDone(e || new Error('Communication failed.'));
        });
        ioCons.con.once('connect', stepDone);
      }
    ], done);
  });

  it('[OSOT] must refuse connection if no valid access token is provided', function (done) {
    ioCons.con = connect(namespace);
    ioCons.con.once('connect', function () {
      done(new Error('Connecting should have failed'));
    });
    ioCons.con.once('connect_error', function () {
      // We expect failure, so we're done here.
      done();
    });
  });

  describe('[SK02] calling API methods', function () {
    it('[FI6F] must properly route method call messages for events and return the results, including meta', function (done) {
      ioCons.con = connect(namespace, { auth: token });
      const params = {
        sortAscending: true,
        state: 'all',
        includeDeletions: true,
        modifiedSince: -10000,
        limit: 1000
      };
      ioCons.con.emit('events.get', params, async function (err, result) {
        assert.ok(err == null);
        const separatedEvents = validation.separateAccountStreamsAndOtherEvents(result.events);
        result.events = separatedEvents.events;
        validation.checkSchema(result, eventsMethodsSchema.get.result);
        validation.sanitizeEvents(result.events);
        const testEvents = structuredClone(testData.events);
        const chronologicalEvents = _.sortBy(testEvents, 'time');
        const expectedEvents = validation.removeDeletionsAndHistory(chronologicalEvents);
        // lets separate core events from all other events and validate them separatelly
        // validate account streams events
        const actualAccountStreamsEvents = separatedEvents.accountStreamsEvents;
        validation.validateAccountEvents(actualAccountStreamsEvents);
        expectedEvents.forEach(integrity.events.set);
        assert.deepStrictEqual(result.events, testData.addCorrectAttachmentIds(expectedEvents));
        // check deletions
        const deleted = _.filter(testData.events, { deleted: true });
        for (const el of deleted) {
          const deletion = _.find(result.eventDeletions, { id: el.id });
          assert.ok(deletion);
          assert.strictEqual(deletion.deleted, true);
        }
        // check untrashed
        const resultEvents = _.sortBy(result.events, 'id');
        const activeTestEvents = _(validation.removeDeletions(testData.events))
          .reject('headId')
          .sortBy('id')
          .value();
        activeTestEvents.forEach(integrity.events.set);
        assert.deepStrictEqual(resultEvents, testData.addCorrectAttachmentIds(activeTestEvents));
        validation.checkMeta(result);
        done();
      });
    });

    // A socket.io call's audit source is the client address resolved at
    // handshake time: from a trusted (loopback) peer, the forwarded client.
    it('[SKCI] audits socket.io calls with the client address from the handshake', async function () {
      const { pollUntil } = require('test-helpers');
      // A dedicated app access: its audit rows are this test's socket.io call only
      // (other tests in this suite make socket.io calls with the shared token).
      const created = await superagent.post(server.url + namespace + '/accesses')
        .set('Authorization', token)
        .send({ name: 'skip-audit-' + Date.now(), permissions: [{ streamId: '*', level: 'read' }] });
      const appToken = created.body.access.token;
      const appAccessId = created.body.access.id;
      const url = server.url + namespace + '?' + queryString.stringify({ auth: appToken });
      const conn = io.connect(url, { forceNew: true, extraHeaders: { 'X-Forwarded-For': '203.0.113.5' } });
      cleanupConnections.push(conn);
      await new Promise((resolve, reject) => { conn.once('connect', resolve); conn.once('connect_error', reject); });

      await new Promise((resolve, reject) => conn.emit('events.get', { limit: 1 }, (err) => err ? reject(err) : resolve()));
      const isMarked = (e) => e.content?.source?.name === 'socket.io';
      const rows = await pollUntil(async () => {
        const res = await superagent.get(server.url + namespace + '/events')
          .set('Authorization', token)
          .query({ streams: JSON.stringify([':_audit:access-' + appAccessId]), limit: 20 });
        return res.body.events ?? [];
      }, (rows) => rows.some(isMarked));
      const row = rows.find(isMarked);
      assert.ok(row, 'audit row of the socket.io call: ' + JSON.stringify(rows.map((e) => ({ s: e.content?.source, q: e.content?.query, a: e.content?.action })).slice(0, 5)));
      assert.deepStrictEqual(row.content.source, { name: 'socket.io', ip: '203.0.113.5' });
    });

    it('[SKMC] calls running at the same time on one connection are each audited under their own method', async function () {
      const { getConfig } = require('@pryv/boiler');
      if ((await getConfig()).get('audit:active') !== true) { this.skip(); }
      const { pollUntil } = require('test-helpers');
      const created = await superagent.post(server.url + namespace + '/accesses')
        .set('Authorization', token)
        .send({ name: 'skmc-' + Date.now(), permissions: [{ streamId: '*', level: 'read' }] });
      const appToken = created.body.access.token;
      const appAccessId = created.body.access.id;
      const conn = io.connect(server.url + namespace + '?' + queryString.stringify({ auth: appToken }), { forceNew: true });
      cleanupConnections.push(conn);
      await new Promise((resolve, reject) => { conn.once('connect', resolve); conn.once('connect_error', reject); });
      // Interleaved, none awaited before the next is sent.
      const methods = [];
      for (let i = 0; i < 5; i++) methods.push('events.get', 'streams.get');
      await Promise.all(methods.map((m) => new Promise((resolve, reject) =>
        conn.emit(m, m === 'events.get' ? { limit: 1 } : {}, (err) => err ? reject(err) : resolve()))));
      const isSocket = (e) => e.content?.source?.name === 'socket.io';
      const rows = await pollUntil(async () => {
        const res = await superagent.get(server.url + namespace + '/events')
          .set('Authorization', token)
          .query({ streams: JSON.stringify([':_audit:access-' + appAccessId]), limit: 50 });
        return (res.body.events ?? []).filter(isSocket);
      }, (rows) => rows.length >= methods.length);
      const actions = rows.map((e) => e.content?.action).sort();
      assert.deepStrictEqual(actions, [...methods].sort(), 'one audit row per call, under its own method');
    });

    it('[O3SW] must properly route method call messages for streams and return the results', function (done) {
      ioCons.con = connect(namespace, { auth: token });
      const expected = structuredClone(testData.streams);
      validation.addStoreStreams(expected);
      ioCons.con.emit('streams.get', { state: 'all' }, function (err, result) {
        assert.ok(err == null);
        result.streams = validation.removeAccountStreams(result.streams);
        validation.checkSchema(result, streamsMethodsSchema.get.result);
        assert.deepStrictEqual(result.streams, validation.removeDeletions(expected));
        done();
      });
    });

    it('[TO6Z] must accept streamQuery as Javascript Object', function (done) {
      ioCons.con = connect(namespace, { auth: token });
      ioCons.con.emit('events.get', { streams: { any: [testData.streams[0].children[1].id], all: [testData.streams[8].id] } }, function (err, res) {
        assert.ok(err == null);
        assert.ok(res.events != null);
        done();
      });
    });

    it('[NGUZ] must not crash when callers omit the callback', function (done) {
      ioCons.con = connect(namespace, { auth: token });
      ioCons.con.emit('events.get', {} /* no callback here */);
      process.nextTick(function () {
        assert.strictEqual(server.crashed(), false);
        done();
      });
    });

    describe('[SRA] a reply argument that is not a function', function () {
      // A client may put any JSON value where the acknowledgement function
      // would be. The server must answer the call (or drop the answer) without
      // the process going down, and the connection must keep working.
      const NON_FUNCTION_VALUES = [42, null, {}, 'x'];

      function connected (con) {
        if (con.connected) return Promise.resolve();
        return new Promise((resolve, reject) => {
          con.once('connect', resolve);
          con.once('connect_error', (err) => reject(err || new Error('Connection failed.')));
        });
      }

      // Emits a well-formed call and resolves with its answer; rejects when the
      // connection drops or no answer comes within the delay.
      function answered (con, method, params) {
        return new Promise((resolve, reject) => {
          const timer = setTimeout(() => {
            con.off('disconnect', onDisconnect);
            reject(new Error(method + ' got no answer'));
          }, 5000);
          function onDisconnect (reason) {
            clearTimeout(timer);
            reject(new Error('connection dropped before ' + method + ' answered: ' + reason));
          }
          con.once('disconnect', onDisconnect);
          con.emit(method, params, function (err, res) {
            clearTimeout(timer);
            con.off('disconnect', onDisconnect);
            resolve({ err, res });
          });
        });
      }

      const settle = () => new Promise((resolve) => setTimeout(resolve, 300));

      async function checkServerStaysUp (method, params) {
        const con = connect(namespace, { auth: token });
        await connected(con);
        for (const value of NON_FUNCTION_VALUES) {
          con.emit(method, params, value);
          await settle();
          const { err, res } = await answered(con, 'events.get', { limit: 1 });
          assert.ok(err == null, 'well-formed call after ' + method + ' with ' + JSON.stringify(value) + ': ' + JSON.stringify(err));
          assert.ok(Array.isArray(res.events));
          assert.strictEqual(server.crashed(), false, 'server process after ' + method + ' with ' + JSON.stringify(value));
        }
      }

      it('[SRA1] an unknown method is handled and the next call answers', async function () {
        await checkServerStaysUp('badTarget.get', {});
      });

      it('[SRA2] a successful method call is handled and the next call answers', async function () {
        await checkServerStaysUp('events.get', { limit: 1 });
      });

      it('[SRA3] subscribe is handled and the next call answers', async function () {
        await checkServerStaysUp('subscribe', { key: 'sra', kind: 'events', query: { streams: [testData.streams[0].id] } });
      });

      it('[SRA4] getSubscriptions is handled and the next call answers', async function () {
        await checkServerStaysUp('getSubscriptions', null);
      });
    });

    it('[ACA3] must fail if the called target does not exist', function (done) {
      ioCons.con = connect(namespace, { auth: token });
      ioCons.con.emit('badTarget.get', {}, function (err) {
        validation.checkSchema(err, validation.schemas.errorResult);
        assert.deepStrictEqual(err.error.id, ErrorIds.InvalidMethod);
        done();
      });
    });

    it('[L8WJ] must fail if the called method does not exist', function (done) {
      ioCons.con = connect(namespace, { auth: token });
      ioCons.con.emit('streams.badMethod', {}, function (err) {
        validation.checkSchema(err, validation.schemas.errorResult);
        assert.deepStrictEqual(err.error.id, ErrorIds.InvalidMethod);
        done();
      });
    });

    it('[SNCW] must return API errors properly, including meta', function (done) {
      ioCons.con = connect(namespace, { auth: token });
      ioCons.con.emit('events.create', { badParam: 'bad-data' }, function (err /*, result */) {
        validation.checkSchema(err, validation.schemas.errorResult);
        validation.checkMeta(err);
        done();
      });
    });

    describe('[SKUD] upload descriptors', function () {
      const fs = require('node:fs');
      const os = require('node:os');
      const path = require('node:path');
      let sentinelDir, sentinelPath;
      const sentinelContent = 'skud-sentinel-' + charlatan.Lorem.characters(12);

      before(function () {
        sentinelDir = fs.mkdtempSync(path.join(os.tmpdir(), 'skud-'));
        sentinelPath = path.join(sentinelDir, 'sentinel.txt');
        fs.writeFileSync(sentinelPath, sentinelContent);
      });
      after(function () {
        if (sentinelDir != null) fs.rmSync(sentinelDir, { recursive: true, force: true });
      });

      function descriptor () {
        return { fieldname: 'file', originalname: 'sentinel.txt', mimetype: 'text/plain', path: sentinelPath, size: sentinelContent.length };
      }
      function emit (conn, method, params) {
        return new Promise((resolve) => conn.emit(method, params, (err, result) => resolve({ err, result })));
      }

      it('[SKUD1] a socket.io events.create cannot carry upload descriptors', async function () {
        ioCons.con = connect(namespace, { auth: token });
        const marker = 'skud1-' + charlatan.Lorem.characters(10);
        const streamId = testData.streams[0].id;
        const { err, result } = await emit(ioCons.con, 'events.create',
          { streamIds: [streamId], type: 'note/txt', content: marker, files: [descriptor()] });
        assert.ok(err != null, 'expected an error, got ' + JSON.stringify(result));
        assert.strictEqual(err.error.id, ErrorIds.InvalidParametersFormat);
        const read = await emit(ioCons.con, 'events.get', { streams: [streamId], state: 'all', limit: 1000 });
        assert.ok(read.err == null, JSON.stringify(read.err));
        const stored = read.result.events.filter((e) => e.content === marker);
        assert.strictEqual(stored.length, 0, 'no event may be created');
      });

      it('[SKUD2] a socket.io events.update cannot carry upload descriptors', async function () {
        ioCons.con = connect(namespace, { auth: token });
        const streamId = testData.streams[0].id;
        const created = await emit(ioCons.con, 'events.create', { streamIds: [streamId], type: 'note/txt', content: 'skud2' });
        assert.ok(created.err == null, JSON.stringify(created.err));
        const eventId = created.result.event.id;
        const { err } = await emit(ioCons.con, 'events.update',
          { id: eventId, update: { description: 'skud2-updated' }, files: [descriptor()] });
        assert.ok(err != null, 'expected an error');
        assert.strictEqual(err.error.id, ErrorIds.InvalidParametersFormat);
        const read = await emit(ioCons.con, 'events.getOne', { id: eventId });
        assert.ok(read.err == null, JSON.stringify(read.err));
        assert.strictEqual((read.result.event.attachments || []).length, 0, 'no attachment may be stored');
        assert.notStrictEqual(read.result.event.description, 'skud2-updated', 'the update must not be applied');
      });
    });

    it('[744Z] must notify other sockets for the same user about events changes', () => {
      ioCons.con1 = connect(namespace, { auth: token }); // personal access
      ioCons.con2 = connect(namespace, { auth: testData.accesses[2].token }); // "read all" access
      return new Promise((resolve, reject) => {
        ioCons.con2.on('eventsChanged', function () {
          resolve();
        });
        whenAllConnectedDo(function () {
          const params = {
            time: timestamp.fromDate('2012-03-22T10:00'),
            duration: timestamp.duration('3h33m'),
            type: 'test/test',
            streamIds: [testData.streams[0].id]
          };
          ioCons.con1.emit('events.create', params, function (err /*, result */) {
            if (err) { reject(err); }
          });
        });
      });
    });

    it('[GJLT] must notify other sockets for the same user (only) about streams changes', function () {
      ioCons.con1 = connect(namespace, { auth: token }); // personal access
      ioCons.otherCon = connect('/' + otherUser.username, { auth: otherToken });
      return new Promise((resolve, reject) => {
        // We do _not_ want otherCon to be notified.
        ioCons.otherCon.once('streamsChanged', reject);
        // NOTE How to test if no notifications are sent to otherCon? We reject
        //  if we receive one - but have to wait for notifications to get in to
        //  make this effective. Let's sacrifice 100ms.
        setTimeout(resolve, 100);
        // Now create a stream for con1.
        whenAllConnectedDo(function () {
          const params = {
            name: 'Rutabaga',
            parentId: undefined
          };
          ioCons.con1.emit('streams.create', params, (err) => {
            if (err) { reject(err); }
          });
        });
      });
    });

    it('[JC99] must notify on each change', async function () {
      const tokens = [token, testData.accesses[2].token];
      const socketConnections = tokens.map((token) => connect(namespace, { auth: token }));
      const createConnection = socketConnections[0];
      const counts = socketConnections.map(() => 0);
      const donePromises = socketConnections.map((conn, i) => {
        const [promise, cb] = expectNCalls(2);
        conn.on('streamsChanged', () => { counts[i]++; cb(); });
        return promise;
      });
      // A socket only receives the changes made once it is connected: wait for
      // every one of them before changing anything.
      await Promise.all(socketConnections.map((conn) => new Promise((resolve, reject) => {
        conn.once('connect', resolve);
        conn.once('connect_error', reject);
      })));
      await createStream(createConnection, { name: 'foo' });
      await createStream(createConnection, { name: 'bar' });
      let timer;
      const missing = new Promise((resolve, reject) => {
        timer = setTimeout(() => reject(new Error('streamsChanged received per socket: ' + JSON.stringify(counts) + ', expected 2 each')), 10000);
      });
      try {
        await Promise.race([Promise.all(donePromises), missing]);
      } finally {
        clearTimeout(timer);
      }
      function createStream (conn, params) {
        return new Promise((resolve, reject) => conn.emit('streams.create', params, (err, res) => {
          if (err) return reject(new Error('streams.create failed: ' + JSON.stringify(err)));
          resolve(res);
        }));
      }
    });
  });

  describe('[SK03] when using an access with a "create-only" permission', function () {
    it('[K2OO] must allow a connection', function (done) {
      let streamId, createOnlyToken;
      async.series([
        function (stepDone) {
          superagent
            .post(server.url + '/' + user.username + '/streams')
            .set('Authorization', token)
            .send({
              id: charlatan.Lorem.word(),
              name: charlatan.Lorem.word()
            })
            .end(function (err, res) {
              assert.ok(err == null);
              streamId = res.body.stream.id;
              stepDone();
            });
        },
        function (stepDone) {
          superagent
            .post(server.url + '/' + user.username + '/accesses')
            .set('Authorization', token)
            .send({
              name: charlatan.Lorem.word(),
              type: 'app',
              permissions: [
                {
                  streamId,
                  level: 'create-only'
                }
              ]
            })
            .end(function (err, res) {
              assert.ok(err == null);
              createOnlyToken = res.body.access.token;
              stepDone();
            });
        },
        function (stepDone) {
          ioCons.con = connect(namespace, { auth: createOnlyToken });
          ioCons.con.once('connect', function () {
            stepDone();
          });
          ioCons.con.once('error', function (/* err */) {
            stepDone(new Error('Connecting should have failed'));
          });
        }
      ], done);
    });
  });

  describe('[SK05] scoped notifications', function () {
    const inScopeStream = testData.streams[0].id;
    const otherStream = testData.streams[8].id;

    function createParams (streamId) {
      return { time: timestamp.now(), type: 'test/test', streamIds: [streamId] };
    }

    // Polls `predicate` until it holds or `timeoutMs` has passed; answers its last value.
    async function waitUntil (predicate, timeoutMs = 5000) {
      const deadline = Date.now() + timeoutMs;
      while (!predicate() && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      return predicate();
    }

    it('[SNSK1] delivers notificationsChanged with the matched key, not the legacy eventsChanged', function () {
      ioCons.con1 = connect(namespace, { auth: token });
      return new Promise((resolve, reject) => {
        ioCons.con1.on('eventsChanged', () => reject(new Error('scoped connection must not receive legacy eventsChanged')));
        ioCons.con1.on('notificationsChanged', (payload) => {
          try { assert.deepStrictEqual(payload.keys, ['s0']); resolve(); } catch (e) { reject(e); }
        });
        whenAllConnectedDo(function () {
          ioCons.con1.emit('subscribe', { key: 's0', kind: 'events', query: { streams: [inScopeStream] } }, function (err, ack) {
            if (err) return reject(err);
            try { assert.deepStrictEqual(ack.keys, ['s0']); } catch (e) { return reject(e); }
            ioCons.con1.emit('events.create', createParams(inScopeStream), function (err2) { if (err2) reject(err2); });
          });
        });
      });
    });

    it('[SNSK2] getSubscriptions returns the registered scopes', function () {
      ioCons.con1 = connect(namespace, { auth: token });
      return new Promise((resolve, reject) => {
        whenAllConnectedDo(function () {
          ioCons.con1.emit('subscribe', { key: 's0', kind: 'events', query: { streams: [inScopeStream] } }, function (err) {
            if (err) return reject(err);
            ioCons.con1.emit('getSubscriptions', null, function (err2, res) {
              if (err2) return reject(err2);
              try {
                assert.ok(res.scopes.s0, 'expected scope s0');
                assert.strictEqual(res.scopes.s0.kind, 'events');
                resolve();
              } catch (e) { reject(e); }
            });
          });
        });
      });
    });

    it('[SNSK3] does not deliver for an out-of-scope change', function () {
      ioCons.con1 = connect(namespace, { auth: token });
      return new Promise((resolve, reject) => {
        ioCons.con1.on('notificationsChanged', () => reject(new Error('must not fire for out-of-scope change')));
        whenAllConnectedDo(function () {
          ioCons.con1.emit('subscribe', { key: 'sOther', kind: 'events', query: { streams: [otherStream] } }, function (err) {
            if (err) return reject(err);
            ioCons.con1.emit('events.create', createParams(inScopeStream), function (err2) { if (err2) reject(err2); });
            setTimeout(resolve, 300);
          });
        });
      });
    });

    it('[SNST1] delivers a streams-kind scope when a child stream is created under the watched parent', function () {
      ioCons.con1 = connect(namespace, { auth: token });
      return new Promise((resolve, reject) => {
        ioCons.con1.on('notificationsChanged', (payload) => {
          try { assert.deepStrictEqual(payload.keys, ['st']); resolve(); } catch (e) { reject(e); }
        });
        whenAllConnectedDo(function () {
          ioCons.con1.emit('subscribe', { key: 'st', kind: 'streams', query: { streams: [inScopeStream] } }, function (err) {
            if (err) return reject(err);
            ioCons.con1.emit('streams.create', { name: 'scoped-child-' + Date.now(), parentId: inScopeStream }, function (err2) { if (err2) reject(err2); });
          });
        });
      });
    });

    it('[SND10R] disconnects a socket whose access is revoked (deleted)', function () {
      return new Promise((resolve, reject) => {
        superagent
          .post(server.url + '/' + user.username + '/accesses')
          .set('Authorization', token)
          .send({ name: 'd10-' + Date.now(), type: 'app', permissions: [{ streamId: inScopeStream, level: 'read' }] })
          .end(function (err, res) {
            if (err) return reject(err);
            const accessId = res.body.access.id;
            const appToken = res.body.access.token;
            ioCons.con1 = connect(namespace, { auth: appToken });
            ioCons.con1.on('disconnect', function () { resolve(); });
            ioCons.con1.once('connect', function () {
              // Revoke the access -> accessesChanged -> revalidate -> disconnect.
              superagent
                .del(server.url + '/' + user.username + '/accesses/' + accessId)
                .set('Authorization', token)
                .end(function (err2) { if (err2) reject(err2); });
            });
          });
      });
    });

    it('[SNAU1] accessUpdated reaches only the sockets of the updated access; the others get accessesChanged', function () {
      const createApp = (name) => new Promise((resolve, reject) => {
        superagent.post(server.url + '/' + user.username + '/accesses').set('Authorization', token)
          .send({ name, type: 'app', permissions: [{ streamId: inScopeStream, level: 'read' }] })
          .end((err, res) => err ? reject(err) : resolve(res.body.access));
      });
      return (async () => {
        const accA = await createApp('snau-a-' + Date.now());
        const accB = await createApp('snau-b-' + Date.now());
        const conA = ioCons.con1 = connect(namespace, { auth: accA.token });
        const conB = ioCons.con2 = connect(namespace, { auth: accB.token });
        const conP = ioCons.con3 = connect(namespace, { auth: token });
        const received = { A: [], B: [], P: [] };
        let personalCoarse = 0;
        for (const [k, c] of [['A', conA], ['B', conB], ['P', conP]]) c.on('accessUpdated', (p) => received[k].push(p));
        conP.on('accessesChanged', () => { personalCoarse++; });
        await Promise.all([conA, conB, conP].map((c) => new Promise((resolve) => c.once('connect', resolve))));
        await new Promise((resolve, reject) => {
          superagent.put(server.url + '/' + user.username + '/accesses/' + accA.id).set('Authorization', token)
            .send({ name: 'snau-a-renamed-' + Date.now() })
            .end((err) => err ? reject(err) : resolve());
        });
        await new Promise((resolve) => setTimeout(resolve, 500));
        assert.strictEqual(received.A.length, 1, JSON.stringify(received));
        assert.strictEqual(received.A[0].accessId.split(':')[0], accA.id.split(':')[0]);
        assert.deepStrictEqual(received.B, []);
        assert.deepStrictEqual(received.P, []);
        assert.ok(personalCoarse >= 1, 'the personal socket still gets accessesChanged');
      })();
    });

    it('[SNAC1] delivers an accesses-kind scope when a matching access is created', function () {
      ioCons.con1 = connect(namespace, { auth: token }); // personal access (required for accesses-kind)
      return new Promise((resolve, reject) => {
        ioCons.con1.on('notificationsChanged', (payload) => {
          try { assert.deepStrictEqual(payload.keys, ['sh']); resolve(); } catch (e) { reject(e); }
        });
        whenAllConnectedDo(function () {
          ioCons.con1.emit('subscribe', { key: 'sh', kind: 'accesses', query: { types: ['shared'] } }, function (err) {
            if (err) return reject(err);
            superagent
              .post(server.url + '/' + user.username + '/accesses')
              .set('Authorization', token)
              .send({ name: 'snac-' + Date.now(), type: 'shared', permissions: [{ streamId: inScopeStream, level: 'read' }] })
              .end(function (err2) { if (err2) reject(err2); });
          });
        });
      });
    });

    it('[SNAC2] rejects an accesses-kind scope from a non-personal access', function () {
      ioCons.con1 = connect(namespace, { auth: testData.accesses[2].token }); // "read all" app access
      return new Promise((resolve, reject) => {
        whenAllConnectedDo(function () {
          ioCons.con1.emit('subscribe', { key: 'sh', kind: 'accesses', query: { types: ['shared'] } }, function (ackErr, ack) {
            try {
              const errObj = (ack && ack.error) || ackErr;
              assert.ok(errObj != null, 'expected a forbidden error for a non-personal accesses scope');
              resolve();
            } catch (e) { reject(e); }
          });
        });
      });
    });

    it('[SNAC3] an accesses-kind scope on given access ids keeps its filter after the scopes are resolved again', function () {
      const createApp = (name) => new Promise((resolve, reject) => {
        superagent.post(server.url + '/' + user.username + '/accesses').set('Authorization', token)
          .send({ name, type: 'app', permissions: [{ streamId: inScopeStream, level: 'read' }] })
          .end((err, res) => err ? reject(err) : resolve(res.body.access));
      });
      const rename = (accessId, name) => new Promise((resolve, reject) => {
        superagent.put(server.url + '/' + user.username + '/accesses/' + accessId).set('Authorization', token)
          .send({ name })
          .end((err) => err ? reject(err) : resolve());
      });
      const emit = (con, name, payload) => new Promise((resolve, reject) => {
        con.emit(name, payload, (err, res) => {
          const error = err ?? res?.error;
          return error != null ? reject(new Error(JSON.stringify(error))) : resolve(res);
        });
      });
      return (async () => {
        const watched = await createApp('snac3-watched-' + Date.now());
        const other = await createApp('snac3-other-' + Date.now());
        const con = ioCons.con1 = connect(namespace, { auth: token });
        const received = [];
        con.on('notificationsChanged', (payload) => received.push(payload.keys));
        await new Promise((resolve) => con.once('connect', resolve));
        await emit(con, 'subscribe', { key: 'ac', kind: 'accesses', query: { accessIds: [watched.id] } });
        await emit(con, 'subscribe', { key: 'ev', kind: 'events', query: { streams: [inScopeStream] } });
        await emit(con, 'subscribe', { key: 'mark', kind: 'events', query: { streams: [otherStream] } });
        // A stream change resolves every scope of the connection again. The
        // 'ev' scope covers the new child stream only once that pass is done,
        // and a pass resolves all the scopes before any is used again: an
        // event in the child reaching 'ev' proves 'ac' was resolved again too.
        const childId = 'snac3-' + Date.now();
        await emit(con, 'streams.create', { id: childId, name: childId, parentId: inScopeStream });
        const keysOf = (key) => received.filter((keys) => keys.includes(key));
        for (let attempt = 0; keysOf('ev').length === 0; attempt++) {
          assert.ok(attempt < 40, 'the scopes were not resolved again after the stream change');
          await emit(con, 'events.create', createParams(childId));
          await waitUntil(() => keysOf('ev').length > 0, 250);
        }
        await rename(other.id, 'snac3-other-renamed-' + Date.now());
        // Signals are delivered in order: once an event created after the
        // rename has reached 'mark', a delivery for the rename would be here.
        await emit(con, 'events.create', createParams(otherStream));
        assert.ok(await waitUntil(() => keysOf('mark').length > 0), 'the marker event is delivered');
        assert.deepStrictEqual(keysOf('ac'), [], 'a change of an access not listed must not be delivered');
        // A deletion names the access by the id it was created with.
        await new Promise((resolve, reject) => {
          superagent.del(server.url + '/' + user.username + '/accesses/' + watched.id).set('Authorization', token)
            .end((err) => err ? reject(err) : resolve());
        });
        assert.ok(await waitUntil(() => keysOf('ac').length > 0), 'the deletion of the listed access is delivered');
        assert.deepStrictEqual(keysOf('ac'), [['ac']]);
      })();
    });

    it('[SNAC4] an accesses-kind scope on an access id is notified of the updates of that access, listed with or without its serial', function () {
      const update = (accessId, name) => new Promise((resolve, reject) => {
        superagent.put(server.url + '/' + user.username + '/accesses/' + accessId).set('Authorization', token)
          .send({ name })
          .end((err, res) => err ? reject(err) : resolve(res.body.access));
      });
      const emit = (con, name, payload) => new Promise((resolve, reject) => {
        con.emit(name, payload, (err, res) => {
          const error = err ?? res?.error;
          return error != null ? reject(new Error(JSON.stringify(error))) : resolve(res);
        });
      });
      return (async () => {
        const watched = await new Promise((resolve, reject) => {
          superagent.post(server.url + '/' + user.username + '/accesses').set('Authorization', token)
            .send({ name: 'snac4-' + Date.now(), type: 'app', permissions: [{ streamId: inScopeStream, level: 'read' }] })
            .end((err, res) => err ? reject(err) : resolve(res.body.access));
        });
        const baseId = watched.id.split(':')[0];
        const con = ioCons.con1 = connect(namespace, { auth: token });
        const received = [];
        con.on('notificationsChanged', (payload) => received.push(payload.keys));
        await new Promise((resolve) => con.once('connect', resolve));
        await emit(con, 'subscribe', { key: 'asCreated', kind: 'accesses', query: { accessIds: [watched.id] } });
        await emit(con, 'subscribe', { key: 'base', kind: 'accesses', query: { accessIds: [baseId] } });
        const v1 = await update(watched.id, 'snac4-renamed-' + Date.now());
        assert.notStrictEqual(v1.id, watched.id, 'an update answers a new versioned id');
        assert.ok(await waitUntil(() => received.length >= 1), 'the update is delivered');
        assert.deepStrictEqual(received, [['asCreated', 'base']]);
        // A scope listing a later version still matches the next one.
        await emit(con, 'subscribe', { key: 'v1', kind: 'accesses', query: { accessIds: [v1.id] } });
        await update(v1.id, 'snac4-renamed-again-' + Date.now());
        assert.ok(await waitUntil(() => received.length >= 2), 'the second update is delivered');
        assert.deepStrictEqual(received, [['asCreated', 'base'], ['asCreated', 'base', 'v1']]);
      })();
    });

    it('[SNSK5] a scope on a stream covers a child stream created after subscribing', function () {
      ioCons.con1 = connect(namespace, { auth: token });
      const childId = 'snsk5-' + Date.now();
      return new Promise((resolve, reject) => {
        ioCons.con1.on('notificationsChanged', (payload) => {
          try { assert.deepStrictEqual(payload.keys, ['p']); resolve(); } catch (e) { reject(e); }
        });
        whenAllConnectedDo(function () {
          ioCons.con1.emit('subscribe', { key: 'p', kind: 'events', query: { streams: [inScopeStream] } }, function (err) {
            if (err) return reject(err);
            ioCons.con1.emit('streams.create', { id: childId, name: childId, parentId: inScopeStream }, function (err2) {
              if (err2) return reject(err2);
              // the scope is resolved again on the stream change (asynchronously)
              setTimeout(() => {
                ioCons.con1.emit('events.create', createParams(childId), function (err3) { if (err3) reject(err3); });
              }, 300);
            });
          });
        });
      });
    });

    it('[SNSK6] a scope written as a stream query object survives the re-preparation a stream change triggers, and is listed as written', function () {
      const emit = (con, name, payload) => new Promise((resolve, reject) => {
        con.emit(name, payload, (err, res) => {
          const error = err ?? res?.error;
          return error != null ? reject(new Error(JSON.stringify(error))) : resolve(res);
        });
      });
      return (async () => {
        const query = { streams: [{ any: [inScopeStream], not: [otherStream] }] };
        const con = ioCons.con1 = connect(namespace, { auth: token });
        const received = [];
        con.on('notificationsChanged', (payload) => received.push(payload.keys));
        await new Promise((resolve) => con.once('connect', resolve));
        await emit(con, 'subscribe', { key: 'obj', kind: 'events', query });
        // A stream change prepares every scope again; an event in the new
        // child reaches the scope only once that pass kept it.
        const childId = 'snsk6-' + Date.now();
        await emit(con, 'streams.create', { id: childId, name: childId, parentId: inScopeStream });
        for (let attempt = 0; received.length === 0; attempt++) {
          assert.ok(attempt < 40, 'the scope was not kept after the stream change');
          await emit(con, 'events.create', createParams(childId));
          await waitUntil(() => received.length > 0, 250);
        }
        assert.deepStrictEqual(received[0], ['obj']);
        const listed = await emit(con, 'getSubscriptions', null);
        assert.deepStrictEqual(listed.scopes, { obj: { kind: 'events', query } }, 'listed as written');
      })();
    });

    it('[SNSK4] stops delivering after unsubscribe', function () {
      ioCons.con1 = connect(namespace, { auth: token });
      return new Promise((resolve, reject) => {
        ioCons.con1.on('notificationsChanged', () => reject(new Error('must not fire after unsubscribe')));
        whenAllConnectedDo(function () {
          ioCons.con1.emit('subscribe', { key: 's0', kind: 'events', query: { streams: [inScopeStream] } }, function (err) {
            if (err) return reject(err);
            ioCons.con1.emit('unsubscribe', { key: 's0' }, function (err2) {
              if (err2) return reject(err2);
              ioCons.con1.emit('events.create', createParams(inScopeStream), function (err3) { if (err3) reject(err3); });
              setTimeout(resolve, 300);
            });
          });
        });
      });
    });
  });

  describe('[SK04] when spawning 2 api-server processes, A and B', () => {
    // Servers A and B, length will be 2
    let servers = [];

    before(function () {
      if (!process.env.PRYV_TRANSPORT) { this.skip(); }
    });

    // Client connections that we make. If you add your connection here, it
    // will get #close()d.
    let connections;
    beforeEach(() => {
      connections = [];
    });
    // Closes all `connections` after each test.
    afterEach(() => {
      for (const conn of connections) {
        conn.disconnect();
      }
    });

    function sleep (ms) {
      return new Promise((resolve) => setTimeout(resolve, ms));
    }

    // Spawns A and B.
    beforeEach(async () => {
      // Stop a few servers here; this is just so that we can maybe backloopim
      // some memory and sockets. Actual cleanup is done in `after()` below.
      if (servers && servers.length > 0) {
        for (const server of servers) { server.stop(); }
      }
      // Spawn two new servers.
      servers = await Promise.all(context.spawn_multi(2));
      // give a chance to Socket.io to set-up.
      await sleep(1000);
    });

    it('[JJRA] changes made in A notify clients of B', async () => {
      if (token == null) { throw new Error('AF: token must be set'); }
      // Aggregate user data to be more contextual
      const user = {
        username: testData.users[0].username,
        token
      };
      const eventReceived = new ConditionVariable();
      const conn1 = connectTo(servers[0], user);
      const conn2 = connectTo(servers[1], user);
      const msgs = [];
      conn2.on('eventsChanged', () => {
        msgs.push('ec');
        eventReceived.broadcast();
      });
      conn2.on('error', (data) => {
        throw new Error(data);
      });
      await addEvent(conn1);
      if (msgs.length === 0) { await eventReceived.wait(1000); }
      assert.deepEqual(msgs, ['ec']);
    });

    // Connect to `server` using `user` as credentials.
    function connectTo (server, user) {
      const namespace = `/${user.username}`;
      const params = { auth: user.token, resource: namespace };
      const url = server.url(namespace) + `?${queryString.stringify(params)}`;
      const conn = io.connect(url, { forceNew: true });
      // Automatically add all created connections to the cleanup array:
      connections.push(conn);
      return conn;
    }

    // Creates an event, using socket connection `conn`.
    function addEvent (conn) {
      const stream = testData.streams[0];
      const attributes = {
        type: 'mass/kg',
        content: '1',
        streamIds: [stream.id]
      };
      return new Promise((resolve) => conn.emit('events.create', attributes, resolve));
    }
  });

  describe('[SK06] audit rows for socket calls (breach-scope enrichment)', function () {
    before(async function () {
      const { getConfig } = require('@pryv/boiler');
      const config = await getConfig();
      // The socket path historically produced NO audit row at all; it is now
      // wired best-effort. This assertion only runs when audit storage is on.
      if (config.get('audit:active') !== true) { this.skip(); }
    });

    it('[SKAU] an events.get over socket.io is audited with recordCount + scopedStreamIds', function () {
      const scopedStream = testData.streams[0].id;
      ioCons.con = connect(namespace, { auth: token });
      return new Promise((resolve, reject) => {
        ioCons.con.once('connect_error', (e) => reject(e || new Error('connect failed')));
        ioCons.con.once('connect', function () {
          ioCons.con.emit('events.get', { streams: [scopedStream] }, function (err) {
            if (err) { return reject(err instanceof Error ? err : new Error(JSON.stringify(err))); }
            // audit is best-effort and awaited before the ack, but the storage
            // write can settle a tick later; give it a short buffer then read.
            setTimeout(async () => {
              try {
                const url = server.url + '/' + user.username + '/events?' +
                  queryString.stringify({ streams: [':_audit:'] });
                const res = await superagent.get(url).set('Authorization', token);
                const logs = res.body.events || [];
                const log = logs.find((l) => l.content &&
                  l.content.action === 'events.get' &&
                  Array.isArray(l.content.scopedStreamIds) &&
                  l.content.scopedStreamIds.includes(scopedStream));
                assert.ok(log, 'socket events.get produced an audit row scoped to the read stream');
                assert.strictEqual(typeof log.content.recordCount, 'number', 'recordCount present on the socket audit row');
                resolve();
              } catch (e) { reject(e); }
            }, 400);
          });
        });
      });
    });
  });

  after(async function () {
    await testData.cleanup();
  });
});

// Returns a tuple of a (promise, callback). The promise fulfills when the
// callback is called `n` times.
/**
 * @param {number} n
 * @returns {[Promise<void>, () => void]}
 */
function expectNCalls (n) {
  let callCount = 0;
  let deferred;
  const promise = new Promise((resolve) => {
    deferred = resolve;
  });
  const fun = () => {
    callCount += 1;
    if (deferred == null) { throw new Error('AF: deferred promise is created synchronously.'); }
    if (callCount >= n) { deferred(); }
  };
  return [promise, fun];
}

/**
 * @typedef {{
 *   name: string;
 *   token: string;
 * }} User
 */

/**
 * @typedef {{
 *   on: (event: string, cb: () => void) => void;
 *   emit: (event: string, params: any, cb: () => void) => void;
 * }} SocketIO$Client
 */
