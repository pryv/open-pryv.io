/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
/* global initTests, initCore, coreRequest, getNewFixture, assert, cuid, app */

// A string holding a lone UTF-16 surrogate (an unpaired \uD800-\uDFFF JSON
// escape) is not valid Unicode text: PostgreSQL's jsonb refuses it and text
// columns replace it with U+FFFD, so a stored event would no longer match its
// integrity. Every method call holding one, in a value or an object key, at any
// depth and through any transport, is refused with 400 before the method runs,
// on every engine. Well-formed surrogate pairs (emoji) are kept as they are.
describe('[ISUR] lone UTF-16 surrogates in method parameters', function () {
  this.timeout(60_000);

  const http = require('node:http');
  const ioClient = require('socket.io-client');
  const setupSocketIO = require('../src/socket-io/index.ts').default;

  const HIGH = 'a\ud800b';
  const LOW = 'a\udc00b';
  const EMOJI = 'ok 😀 ok';

  let fixtures, username, token, streamId, eventId;
  let server, socketServer, port;
  const conns = [];

  before(async function () {
    await initTests();
    await initCore();
    fixtures = getNewFixture();
    username = 'isur-' + cuid().slice(-8);
    token = cuid();
    streamId = 'isur';
    eventId = cuid();
    const user = await fixtures.user(username);
    await user.access({ token, type: 'personal' });
    await user.session(token);
    await user.stream({ id: streamId, name: streamId });
    await user.event({ id: eventId, streamIds: [streamId], type: 'note/txt', content: 'x' });

    server = http.createServer(app.expressApp);
    socketServer = (await setupSocketIO(server, app.api, app.getCustomAuthFunction('test'))).io;
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = server.address().port;
  });

  after(async function () {
    for (const conn of conns.splice(0)) conn.disconnect();
    if (server != null) {
      server.closeAllConnections();
      await new Promise((resolve) => socketServer.close(() => resolve()));
    }
    if (fixtures != null) {
      try { await fixtures.clean(); } catch (_e) { /* best-effort */ }
    }
  });

  const post = (path, body) => coreRequest.post('/' + username + path).set('Authorization', token).send(body);
  const put = (path, body) => coreRequest.put('/' + username + path).set('Authorization', token).send(body);

  function assertRefused (res, label, path) {
    assert.strictEqual(res.status, 400, label + ': ' + res.status + ' ' + JSON.stringify(res.body));
    assert.strictEqual(res.body.error.id, 'invalid-parameters-format', label);
    assert.match(res.body.error.message, /lone UTF-16 surrogate/, label);
    if (path != null) assert.ok(res.body.error.message.startsWith('Invalid parameters: ' + path + ' '), label + ': ' + res.body.error.message);
  }

  async function eventCount () {
    const res = await coreRequest.get('/' + username + '/events').set('Authorization', token).query({ limit: 1000, state: 'all' });
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    return res.body.events.length;
  }

  it('[ISUR1] events.create and events.update refuse one in clientData (value or key), content (string or object) and description', async function () {
    const before = await eventCount();
    const base = { streamIds: [streamId], type: 'note/txt', content: 'y' };
    for (const [label, body, path] of [
      ['clientData value', { ...base, clientData: { a: HIGH } }, 'clientData.a'],
      ['clientData key', { ...base, clientData: { ['k' + LOW]: 1 } }, 'clientData["ka?b"]'],
      ['nested clientData', { ...base, clientData: { a: { b: ['ok', LOW] } } }, 'clientData.a.b[1]'],
      ['content string', { ...base, content: HIGH }, 'content'],
      ['content object', { ...base, type: 'isur/object', content: { a: [{ b: LOW }] } }, 'content.a[0].b'],
      ['description', { ...base, description: HIGH }, 'description'],
      ['streamIds', { ...base, streamIds: [streamId, LOW] }, 'streamIds[1]']
    ]) {
      assertRefused(await post('/events', body), 'create ' + label, path);
    }
    for (const [label, body] of [
      ['clientData', { clientData: { a: HIGH } }],
      ['content', { content: LOW }],
      ['description', { description: HIGH }]
    ]) {
      assertRefused(await put('/events/' + eventId, body), 'update ' + label);
    }
    assert.strictEqual(await eventCount(), before, 'no event was created');
  });

  it('[ISUR2] streams.create / update refuse one in the name or clientData', async function () {
    assertRefused(await post('/streams', { id: 'isur-s1', name: HIGH }), 'create name', 'name');
    assertRefused(await post('/streams', { id: 'isur-s2', name: 'ok', clientData: { a: LOW } }), 'create clientData', 'clientData.a');
    assertRefused(await put('/streams/' + streamId, { name: LOW }), 'update name');
  });

  it('[ISUR3] accesses.create refuses one in the name or clientData', async function () {
    const permissions = [{ streamId, level: 'read' }];
    assertRefused(await post('/accesses', { name: 'acc' + HIGH, permissions }), 'name', 'name');
    assertRefused(await post('/accesses', { name: 'isur-acc', permissions, clientData: { a: LOW } }), 'clientData', 'clientData.a');
  });

  it('[ISUR4] profile.update refuses one', async function () {
    assertRefused(await put('/profile/private', { a: { b: HIGH } }), 'private');
    assertRefused(await put('/profile/public', { ['k' + LOW]: 1 }), 'public');
  });

  it('[ISUR5] a batch call holding one is refused as a whole', async function () {
    const before = await eventCount();
    const res = await coreRequest.post('/' + username).set('Authorization', token).send([
      { method: 'events.create', params: { streamIds: [streamId], type: 'note/txt', content: 'fine' } },
      { method: 'events.create', params: { streamIds: [streamId], type: 'note/txt', content: 'y', clientData: { a: LOW } } }
    ]);
    assertRefused(res, 'batch', '[1].params.clientData.a');
    assert.strictEqual(await eventCount(), before, 'no call of the batch ran');
  });

  it('[ISUR6] a multipart events.create holding one in its event part is refused, the file is not attached', async function () {
    const before = await eventCount();
    const res = await coreRequest.post('/' + username + '/events').set('Authorization', token)
      .field('event', JSON.stringify({ streamIds: [streamId], type: 'file/attached', description: HIGH }))
      .attach('file', Buffer.from('hello'), { filename: 'hello.txt', contentType: 'text/plain' });
    assertRefused(res, 'multipart', 'description');
    assert.strictEqual(await eventCount(), before);
  });

  it('[ISUR7] socket.io refuses one in a method call and in a subscribe', async function () {
    const conn = ioClient.connect(`http://127.0.0.1:${port}/${username}?auth=${token}`,
      { forceNew: true, transports: ['websocket'], reconnection: false });
    conns.push(conn);
    await new Promise((resolve, reject) => { conn.once('connect', resolve); conn.once('connect_error', reject); });
    const emit = (method, params) => new Promise((resolve) => conn.emit(method, params, (err, result) => resolve({ err, result })));
    const created = await emit('events.create', { streamIds: [streamId], type: 'note/txt', content: HIGH });
    assert.strictEqual(created.err?.error?.id ?? created.err?.id, 'invalid-parameters-format', JSON.stringify(created));
    assert.match(created.err?.error?.message ?? created.err?.message, /lone UTF-16 surrogate/);
    for (const scope of [
      { key: 'isur' + HIGH, kind: 'events', query: { streams: [streamId] } },
      { key: 'isur', kind: 'events', query: { streams: [streamId], clientData: [{ path: 'a', eq: LOW }] } }
    ]) {
      const subscribed = await emit('subscribe', scope);
      assert.strictEqual(subscribed.err?.error?.id, 'invalid-parameters-format', JSON.stringify(subscribed));
      assert.match(subscribed.err.error.message, /lone UTF-16 surrogate/);
    }
    // a batch over the socket: the outer call is checked (it is not itself inside a batch)
    const batch = await emit('callBatch', [
      { method: 'events.create', params: { streamIds: [streamId], type: 'note/txt', content: 'fine' } },
      { method: 'events.create', params: { streamIds: [streamId], type: 'note/txt', content: LOW } }
    ]);
    assert.strictEqual(batch.err?.error?.id ?? batch.err?.id, 'invalid-parameters-format', JSON.stringify(batch));
    assert.match(batch.err?.error?.message ?? batch.err?.message, /^Invalid parameters: \[1\]\.params\.content holds a lone UTF-16 surrogate/);
    const listed = await emit('getSubscriptions', {});
    assert.deepStrictEqual(Object.keys(listed.result?.scopes ?? {}), [], JSON.stringify(listed));
    const fine = await emit('events.create', { streamIds: [streamId], type: 'note/txt', content: EMOJI });
    assert.strictEqual(fine.err, null, JSON.stringify(fine));
    assert.strictEqual(fine.result.event.content, EMOJI);
  });

  it('[ISUR8] valid surrogate pairs pass everywhere and read back unchanged', async function () {
    const created = await post('/events', {
      streamIds: [streamId], type: 'isur/object', content: { [EMOJI]: EMOJI }, description: EMOJI, clientData: { [EMOJI]: [EMOJI] }
    });
    assert.strictEqual(created.status, 201, JSON.stringify(created.body));
    const read = await coreRequest.get('/' + username + '/events/' + created.body.event.id).set('Authorization', token);
    assert.strictEqual(read.status, 200, JSON.stringify(read.body));
    assert.deepStrictEqual(read.body.event.content, { [EMOJI]: EMOJI });
    assert.strictEqual(read.body.event.description, EMOJI);
    assert.deepStrictEqual(read.body.event.clientData, { [EMOJI]: [EMOJI] });
    const updated = await put('/events/' + created.body.event.id, { clientData: { more: EMOJI } });
    assert.strictEqual(updated.status, 200, JSON.stringify(updated.body));
    const stream = await post('/streams', { id: 'isur-emoji', name: EMOJI, clientData: { a: EMOJI } });
    assert.strictEqual(stream.status, 201, JSON.stringify(stream.body));
    const access = await post('/accesses', { name: 'isur ' + EMOJI, permissions: [{ streamId, level: 'read' }], clientData: { a: EMOJI } });
    assert.strictEqual(access.status, 201, JSON.stringify(access.body));
    const profile = await put('/profile/private', { a: EMOJI });
    assert.strictEqual(profile.status, 200, JSON.stringify(profile.body));
    assert.strictEqual(profile.body.profile.a, EMOJI);
  });

  it('[ISUR9] after the refusals no stored event carries a replacement character', async function () {
    // the integrity of every stored event is also checked after each test
    const res = await coreRequest.get('/' + username + '/events').set('Authorization', token).query({ limit: 1000, state: 'all' });
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    assert.ok(!JSON.stringify(res.body.events).includes('�'), 'no U+FFFD in any stored event');
  });
});
