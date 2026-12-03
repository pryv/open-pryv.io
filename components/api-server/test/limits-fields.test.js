/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
/* global initTests, initCore, coreRequest, getNewFixture, assert, cuid, app */

/**
 * [FSZE] Size limits of event fields (limits.events.maxContentBytes,
 * limits.fields.maxClientDataBytes, limits.fields.maxDescriptionBytes) and of
 * an event's attachments (limits.events.maxAttachments), over HTTP, batch and
 * multipart. New writes only: an item stored larger stays readable and can be
 * updated, as long as the update does not make the field larger.
 */

const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const ioClient = require('socket.io-client');
const setupSocketIO = require('../src/socket-io/index.ts').default;
const { withInjectedConfig } = require('test-helpers');

/** A string whose JSON form is exactly `bytes` long. */
const text = (bytes, letter = 'a') => letter.repeat(bytes - 2);
/** A map `{ k: '...' }` whose JSON form is exactly `bytes` long. */
const map = (bytes, key = 'k') => ({ [key]: 'a'.repeat(bytes - Buffer.byteLength(JSON.stringify({ [key]: '' }))) });

function assertTooLarge (res, field, maxBytes) {
  assert.strictEqual(res.status, 400, JSON.stringify(res.body).slice(0, 300));
  assert.strictEqual(res.body.error.id, 'invalid-parameters-format');
  assert.deepStrictEqual(res.body.error.data, { field, maxBytes });
}

describe('[FSZE] event field size limits', function () {
  this.timeout(30000);
  let fixtures, username, userId, token, streamId, mall, tmpDir, savedTmp;

  before(async function () {
    // a temp directory of its own: the upload temp files are counted below
    savedTmp = process.env.TMPDIR;
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fsze-'));
    process.env.TMPDIR = tmpDir;
    await initTests();
    await initCore();
    mall = await require('mall').getMall();
    fixtures = getNewFixture();
  });

  beforeEach(async function () {
    username = cuid();
    token = cuid();
    streamId = 's-' + username;
    const user = await fixtures.user(username, {});
    userId = user.attrs.id;
    await user.access({ type: 'personal', token });
    await user.session(token);
    await user.stream({ id: streamId, name: streamId });
  });

  afterEach(async function () {
    await fixtures.clean();
  });

  after(function () {
    if (savedTmp == null) delete process.env.TMPDIR; else process.env.TMPDIR = savedTmp;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function create (props) {
    return coreRequest.post('/' + username + '/events').set('Authorization', token)
      .send({ streamIds: [streamId], type: 'note/txt', content: 'x', ...props });
  }
  function update (id, changes) {
    return coreRequest.put('/' + username + '/events/' + id).set('Authorization', token).send(changes);
  }
  function get (id) {
    return coreRequest.get('/' + username + '/events/' + id).set('Authorization', token);
  }
  async function notes () {
    return (await coreRequest.get('/' + username + '/events').query({ streams: [streamId] }).set('Authorization', token)).body.events;
  }
  /** Written in the store directly, as the platform's own records are. */
  function seed (props) {
    return mall.events.create(userId, { id: cuid(), streamIds: [streamId], type: 'note/txt', time: Date.now() / 1000, content: 'x', created: 1, createdBy: 'test', modified: 1, modifiedBy: 'test', ...props });
  }

  it('[FSZE1] creation: accepted at the limit, refused one byte above, for content, clientData and description', async function () {
    await withInjectedConfig({ limits: { events: { maxContentBytes: 200 }, fields: { maxClientDataBytes: 100, maxDescriptionBytes: 50 } } }, async () => {
      const full = await create({ content: text(200), clientData: map(100), description: 'd'.repeat(50) });
      assert.strictEqual(full.status, 201, JSON.stringify(full.body));
      assertTooLarge(await create({ content: text(201) }), 'content', 200);
      assertTooLarge(await create({ clientData: map(101) }), 'clientData', 100);
      assertTooLarge(await create({ description: 'd'.repeat(51) }), 'description', 50);
      // content of any JSON form
      assertTooLarge(await create({ type: 'test/object', content: { list: Array.from({ length: 100 }, () => 1) } }), 'content', 200);
    });
  });

  it('[FSZE2] sizes are UTF-8 bytes, not characters', async function () {
    await withInjectedConfig({ limits: { events: { maxContentBytes: 100 }, fields: { maxDescriptionBytes: 100 } } }, async () => {
      assert.strictEqual((await create({ content: 'é'.repeat(49), description: 'é'.repeat(50) })).status, 201);
      assertTooLarge(await create({ content: 'é'.repeat(50) }), 'content', 100);
      assertTooLarge(await create({ description: 'é'.repeat(51) }), 'description', 100);
    });
  });

  it('[FSZE3] 0 turns each limit off; the defaults accept 64 KiB and 10 MiB', async function () {
    await withInjectedConfig({ limits: { events: { maxContentBytes: 0 }, fields: { maxClientDataBytes: 0, maxDescriptionBytes: 0 } } }, async () => {
      const res = await create({ type: 'test/blob', content: 'a'.repeat(10485760), clientData: map(65537), description: 'd'.repeat(65537) });
      assert.strictEqual(res.status, 201);
    });
    assert.strictEqual((await create({ type: 'test/blob', content: text(10485760), clientData: map(65536), description: 'd'.repeat(65536) })).status, 201);
    assertTooLarge(await create({ type: 'test/blob', content: text(10485761) }), 'content', 10485760);
    assertTooLarge(await create({ clientData: map(65537) }), 'clientData', 65536);
    assertTooLarge(await create({ description: 'd'.repeat(65537) }), 'description', 65536);
  });

  it('[FSZE4] an event stored larger is readable, updatable, trashable and deletable; an update may keep or shrink the field, never grow it', async function () {
    await withInjectedConfig({ limits: { events: { maxContentBytes: 100 }, fields: { maxClientDataBytes: 100, maxDescriptionBytes: 50 } } }, async () => {
      const { id } = await seed({ content: text(300), clientData: map(300), description: 'd'.repeat(300) });
      const read = await get(id);
      assert.strictEqual(read.status, 200);
      assert.strictEqual(read.body.event.content, text(300));
      // another field
      assert.strictEqual((await update(id, { time: 1000 })).status, 200);
      // the same values
      const same = await update(id, { content: text(300), clientData: map(300), description: 'd'.repeat(300) });
      assert.strictEqual(same.status, 200, JSON.stringify(same.body).slice(0, 300));
      // larger
      assertTooLarge(await update(id, { content: text(301) }), 'content', 100);
      assertTooLarge(await update(id, { clientData: map(301) }), 'clientData', 100);
      assertTooLarge(await update(id, { description: 'd'.repeat(301) }), 'description', 50);
      // smaller, still over, then growing back
      assert.strictEqual((await update(id, { content: text(200), clientData: map(200), description: 'd'.repeat(200) })).status, 200);
      assertTooLarge(await update(id, { content: text(201) }), 'content', 100);
      // within the limit, then over it
      assert.strictEqual((await update(id, { content: text(100) })).status, 200);
      assertTooLarge(await update(id, { content: text(101) }), 'content', 100);
      const trashed = await coreRequest.delete('/' + username + '/events/' + id).set('Authorization', token);
      assert.strictEqual(trashed.status, 200);
      assert.strictEqual(trashed.body.event.trashed, true);
      assert.strictEqual((await coreRequest.delete('/' + username + '/events/' + id).set('Authorization', token)).status, 200);
    });
  });

  it('[FSZE5] clientData is judged as merged: a small addition past the limit is refused, removing a key is accepted', async function () {
    await withInjectedConfig({ limits: { fields: { maxClientDataBytes: 100 } } }, async () => {
      const created = await create({ clientData: map(90, 'a') });
      assert.strictEqual(created.status, 201);
      const id = created.body.event.id;
      assertTooLarge(await update(id, { clientData: { b: '123456789' } }), 'clientData', 100);
      const replaced = await update(id, { clientData: { a: null, b: '123456789' } });
      assert.strictEqual(replaced.status, 200);
      assert.deepStrictEqual(replaced.body.event.clientData, { b: '123456789' });
      const { id: legacy } = await seed({ clientData: { ...map(200, 'a'), ...map(200, 'b') } });
      assert.strictEqual((await update(legacy, { clientData: { a: null } })).status, 200);
      assertTooLarge(await update(legacy, { clientData: { c: 1 } }), 'clientData', 100);
    });
  });

  it('[FSZE6] batch: an event over the limit fails alone', async function () {
    await withInjectedConfig({ limits: { events: { maxContentBytes: 100 } } }, async () => {
      const call = (content) => ({ method: 'events.create', params: { streamIds: [streamId], type: 'note/txt', content } });
      const res = await coreRequest.post('/' + username).set('Authorization', token).send([call(text(100)), call(text(101)), call(text(10))]);
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));
      assert.deepStrictEqual(res.body.results.map((r) => r.error?.id ?? 'ok'), ['ok', 'invalid-parameters-format', 'ok']);
      assert.deepStrictEqual(res.body.results[1].error.data, { field: 'content', maxBytes: 100 });
    });
  });

  // ---- attachments

  function uploadTemps () {
    return fs.readdirSync(tmpDir).filter((name) => /^[0-9a-f]{32}$/.test(name));
  }
  function withFiles (request, count, event) {
    request.set('Authorization', token);
    if (event != null) request.field('event', JSON.stringify(event));
    for (let i = 0; i < count; i++) request.attach('file' + i, Buffer.from('file ' + i), 'f' + i + '.txt');
    return request;
  }
  async function noTempLeft () {
    for (let i = 0; i < 100 && uploadTemps().length > 0; i++) await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepStrictEqual(uploadTemps(), []);
  }

  it('[FSZE7] attachments: creating or adding past limits.events.maxAttachments is refused, and the uploaded temp files are removed', async function () {
    await withInjectedConfig({ limits: { events: { maxAttachments: 3 } } }, async () => {
      const event = { streamIds: [streamId], type: 'note/txt', content: 'x' };
      const refused = await withFiles(coreRequest.post('/' + username + '/events'), 4, event);
      assert.strictEqual(refused.status, 400, JSON.stringify(refused.body));
      assert.strictEqual(refused.body.error.id, 'invalid-operation');
      assert.deepStrictEqual(refused.body.error.data, { maxAttachments: 3 });
      await noTempLeft();
      assert.strictEqual((await notes()).length, 0, 'nothing stored');

      const created = await withFiles(coreRequest.post('/' + username + '/events'), 3, event);
      assert.strictEqual(created.status, 201, JSON.stringify(created.body));
      const id = created.body.event.id;
      const added = await withFiles(coreRequest.post('/' + username + '/events/' + id), 1);
      assert.strictEqual(added.status, 400, JSON.stringify(added.body));
      assert.deepStrictEqual(added.body.error.data, { maxAttachments: 3 });
      await noTempLeft();
      // every other update, and removing a file, pass
      assert.strictEqual((await update(id, { description: 'still updatable' })).status, 200);
      const removed = await coreRequest.delete('/' + username + '/events/' + id + '/' + created.body.event.attachments[0].id).set('Authorization', token);
      assert.strictEqual(removed.status, 200, JSON.stringify(removed.body));
      const again = await withFiles(coreRequest.post('/' + username + '/events/' + id), 1);
      assert.strictEqual(again.status, 200, JSON.stringify(again.body));
      assert.strictEqual(again.body.event.attachments.length, 3);
    });
    // lowered below what is stored: no new file, everything else as before
    await withInjectedConfig({ limits: { events: { maxAttachments: 1 } } }, async () => {
      const [{ id }] = await notes();
      assert.strictEqual((await withFiles(coreRequest.post('/' + username + '/events/' + id), 1)).status, 400);
      assert.strictEqual((await update(id, { description: 'over' })).status, 200);
    });
    await withInjectedConfig({ limits: { events: { maxAttachments: 0 } } }, async () => {
      assert.strictEqual((await withFiles(coreRequest.post('/' + username + '/events'), 5, { streamIds: [streamId], type: 'note/txt', content: 'x' })).status, 201);
    });
  });

  it('[FSZE8] a multipart event over the content limit is refused and its temp files removed', async function () {
    await withInjectedConfig({ limits: { events: { maxContentBytes: 100 } } }, async () => {
      const res = await withFiles(coreRequest.post('/' + username + '/events'), 2, { streamIds: [streamId], type: 'note/txt', content: text(101) });
      assertTooLarge(res, 'content', 100);
      await noTempLeft();
    });
  });

  it('[FSZEA] the content of a series event is the server\'s: created whatever the limit', async function () {
    await withInjectedConfig({ limits: { events: { maxContentBytes: 1 } } }, async () => {
      const res = await create({ type: 'series:mass/kg', content: undefined });
      assert.strictEqual(res.status, 201, JSON.stringify(res.body));
      assert.ok(res.body.event.content.elementType != null);
    });
  });

  it('[FSZE9] socket.io: the same error', async function () {
    const server = http.createServer(app.expressApp);
    const { io } = await setupSocketIO(server, app.api, app.getCustomAuthFunction('test'));
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const conn = ioClient.connect(`http://127.0.0.1:${server.address().port}/${username}?auth=${token}`,
      { forceNew: true, transports: ['websocket'], reconnection: false });
    try {
      await new Promise((resolve, reject) => { conn.on('connect', resolve); conn.on('connect_error', reject); });
      await withInjectedConfig({ limits: { events: { maxContentBytes: 100 } } }, async () => {
        const call = (content) => new Promise((resolve) => conn.emit('events.create', { streamIds: [streamId], type: 'note/txt', content }, (err, result) => resolve({ err, result })));
        const refused = await call(text(101));
        assert.strictEqual(refused.err?.error?.id ?? refused.err?.id, 'invalid-parameters-format', JSON.stringify(refused));
        assert.deepStrictEqual(refused.err.error?.data ?? refused.err.data, { field: 'content', maxBytes: 100 });
        const accepted = await call(text(100));
        assert.strictEqual(accepted.err, null, JSON.stringify(accepted.err));
      });
    } finally {
      conn.disconnect();
      server.closeAllConnections();
      await new Promise((resolve) => io.close(() => resolve()));
    }
  });
});
