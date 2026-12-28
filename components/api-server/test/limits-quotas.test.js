/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
/* global initTests, initCore, coreRequest, getNewFixture, assert, cuid */

/**
 * [QTAE] Account quotas (limits.account.maxEvents, maxAttachmentBytes,
 * maxAccesses), off by default. Past one, only what adds to the account is
 * refused, with 403 quota-exceeded; everything else keeps working.
 * [QTAX] What the consent plugin writes and receives at the quota.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const sinon = require('sinon');
const { withInjectedConfig } = require('test-helpers');
const { buildFetchShim } = require('./cmc-fetch-shim.cjs');

function assertQuota (res, quota, limit) {
  assert.strictEqual(res.status, 403, JSON.stringify(res.body).slice(0, 300));
  assert.strictEqual(res.body.error.id, 'quota-exceeded');
  assert.deepStrictEqual(res.body.error.data, { quota, limit });
}
function assertOk (res, status = 200) {
  assert.strictEqual(res.status, status, JSON.stringify(res.body).slice(0, 400));
  return res.body;
}

describe('[QTAE] account quotas', function () {
  this.timeout(60000);
  let fixtures, fixtureUser, username, userId, token, streamId, mall, storageLayer, quotas, clock, tmpDir, savedTmp;

  before(async function () {
    savedTmp = process.env.TMPDIR;
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qtae-'));
    process.env.TMPDIR = tmpDir;
    await initTests();
    await initCore();
    mall = await require('mall').getMall();
    storageLayer = await require('storage').getStorageLayer();
    quotas = require('../src/methods/helpers/accountQuotas.ts');
    fixtures = getNewFixture();
  });

  beforeEach(async function () {
    clock = Date.now();
    quotas.usage.now = () => clock;
    username = cuid();
    token = cuid();
    streamId = 's-' + username;
    const user = await fixtures.user(username, {});
    fixtureUser = user;
    userId = user.attrs.id;
    await user.access({ type: 'personal', token });
    await user.session(token);
    await user.stream({ id: streamId, name: streamId });
  });

  afterEach(async function () {
    sinon.restore();
    quotas.usage.now = Date.now;
    await fixtures.clean();
  });

  after(function () {
    if (savedTmp == null) delete process.env.TMPDIR; else process.env.TMPDIR = savedTmp;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const send = (method, p, body, auth = token) => coreRequest[method]('/' + username + p).set('Authorization', auth).send(body);
  const createEvent = (props = {}) => send('post', '/events', { streamIds: [streamId], type: 'note/txt', content: 'x', ...props });
  const createAccess = (props = {}) => send('post', '/accesses', { type: 'shared', name: cuid(), permissions: [{ streamId, level: 'read' }], ...props });
  function upload (p, files, event) {
    const req = coreRequest.post('/' + username + p).set('Authorization', token);
    if (event != null) req.field('event', JSON.stringify(event));
    files.forEach((size, i) => req.attach('f' + i, Buffer.alloc(size, 0x61), 'f' + i + '.txt'));
    return req;
  }
  const withQuota = (account, fn) => withInjectedConfig({ limits: { account } }, fn);
  const heldEvents = async () => (await mall.localUsage(userId, { maxEvents: 100000 })).events;
  const heldAccesses = () => storageLayer.accesses.countHeld(userId, 100000, quotas.NOT_HELD);

  it('[QTAE1] off by default: nothing is counted, account.get shows no quota', async function () {
    const usage = sinon.spy(mall, 'localUsage');
    const held = sinon.spy(storageLayer.accesses, 'countHeld');
    assertOk(await createEvent(), 201);
    assertOk(await upload('/events', [10], { streamIds: [streamId], type: 'note/txt', content: 'x' }), 201);
    assertOk(await createAccess(), 201);
    assert.strictEqual(usage.callCount, 0);
    assert.strictEqual(held.callCount, 0);
    assert.strictEqual(assertOk(await send('get', '/account')).account.quotas, undefined);
  });

  it('[QTAE2] maxEvents: creations past it are refused, everything else passes, a deletion frees room', async function () {
    const base = await heldEvents();
    await withQuota({ maxEvents: base + 5 }, async () => {
      const created = [];
      for (let i = 0; i < 4; i++) created.push(assertOk(await createEvent(), 201).event);
      // a creation that fails takes no room
      for (let i = 0; i < 3; i++) assert.strictEqual((await createEvent({ id: created[0].id })).body.error?.id, 'item-already-exists');
      created.push(assertOk(await createEvent(), 201).event);
      assertQuota(await createEvent(), 'events', base + 5);
      // updates, trash, reads, streams, account, profile, accesses, sign-in
      assertOk(await send('put', '/events/' + created[0].id, { content: 'updated' }));
      assertOk(await send('get', '/events'));
      assertOk(await send('post', '/streams', { name: 'still' }), 201);
      assertOk(await send('put', '/account', { language: 'fr' }));
      assertOk(await send('put', '/profile/public', { a: 1 }));
      assertOk(await createAccess(), 201);
      assertOk(await upload('/events/' + created[0].id, [10]));
      assertOk(await send('delete', '/events/' + created[1].id));
      // trashed still counts
      clock += 5000;
      assertQuota(await createEvent(), 'events', base + 5);
      assertOk(await send('delete', '/events/' + created[1].id));
      // refused from memory, until the figure is counted again
      assertQuota(await createEvent(), 'events', base + 5);
      clock += 5000;
      assertOk(await createEvent(), 201);
      assertQuota(await createEvent(), 'events', base + 5);
    });
    assertOk(await createEvent(), 201);
  });

  it('[QTAE3] deletion records and history versions do not count', async function () {
    const event = assertOk(await createEvent(), 201).event;
    for (let i = 0; i < 3; i++) assertOk(await send('put', '/events/' + event.id, { content: 'v' + i }));
    await mall.events.create(userId, { ...event, id: cuid(), headId: event.id });
    assertOk(await send('delete', '/events/' + event.id));
    assertOk(await send('delete', '/events/' + event.id));
    const base = await heldEvents();
    await withQuota({ maxEvents: base + 1 }, async () => {
      assertOk(await createEvent(), 201);
      assertQuota(await createEvent(), 'events', base + 1);
    });
  });

  it('[QTAE4] maxEvents: a batch fills the room left, one count at most two', async function () {
    const base = await heldEvents();
    const usage = sinon.spy(mall, 'localUsage');
    await withQuota({ maxEvents: base + 4 }, async () => {
      const calls = Array.from({ length: 10 }, () => ({ method: 'events.create', params: { streamIds: [streamId], type: 'note/txt', content: 'x' } }));
      const results = assertOk(await coreRequest.post('/' + username).set('Authorization', token).send(calls)).results;
      assert.deepStrictEqual(results.map((r) => r.error?.id ?? 'ok'), [...Array(4).fill('ok'), ...Array(6).fill('quota-exceeded')]);
    });
    assert.ok(usage.callCount <= 2, usage.callCount + ' counts');
  });

  it('[QTAE5] what the platform writes itself passes: a shared secret', async function () {
    assertOk(await createEvent(), 201);
    await withQuota({ maxEvents: 1 }, async () => {
      assertQuota(await createEvent(), 'events', 1);
      const app = assertOk(await createAccess({ type: 'app', permissions: [{ streamId: '*', level: 'read' }] }), 201).access;
      const before = await heldEvents();
      assertOk(await send('post', '/shared-secrets', { ttl: 300, title: 'A title', onConsumed: { message: 'Used.' }, secret: { a: 1 } }, app.token), 201);
      assert.strictEqual(await heldEvents(), before + 1);
    });
  });

  it('[QTAE6] account fields written as events pass: they are not held in the events store', async function () {
    assertOk(await createEvent(), 201);
    await withQuota({ maxEvents: 1 }, async () => {
      assertQuota(await createEvent(), 'events', 1);
      const res = await createEvent({ streamIds: [':_system:language'], type: 'language/iso-639-1', content: 'de' });
      assert.strictEqual(assertOk(res, 201).event.content, 'de');
    });
  });

  it('[QTAE7] maxAttachmentBytes: a file past it is refused on creation and on update, nothing is stored, temp files go', async function () {
    const event = { streamIds: [streamId], type: 'note/txt', content: 'x' };
    await withQuota({ maxAttachmentBytes: 1000 }, async () => {
      const first = assertOk(await upload('/events', [600], event), 201).event;
      const before = await heldEvents();
      assertQuota(await upload('/events', [200, 201], event), 'attachmentBytes', 1000);
      assert.strictEqual(await heldEvents(), before, 'no event stored');
      assertQuota(await upload('/events/' + first.id, [401]), 'attachmentBytes', 1000);
      for (let i = 0; i < 100 && fs.readdirSync(tmpDir).some((n) => /^[0-9a-f]{32}$/.test(n)); i++) await new Promise((resolve) => setTimeout(resolve, 20));
      assert.deepStrictEqual(fs.readdirSync(tmpDir).filter((n) => /^[0-9a-f]{32}$/.test(n)), []);
      // an event without a file, and exactly the room left
      assertOk(await createEvent(), 201);
      assertOk(await upload('/events/' + first.id, [400]));
      assertQuota(await upload('/events', [1], event), 'attachmentBytes', 1000);
      assertOk(await send('delete', '/events/' + first.id + '/' + first.attachments[0].id));
      clock += 5000;
      assertOk(await upload('/events', [600], event), 201);
    });
    assert.strictEqual((await mall.localUsage(userId, { attachmentBytes: true })).attachmentBytes, 1000);
  });

  it('[QTAE8] maxAccesses: expired accesses count, sign-ins do not; updates, deletions and sign-ins pass', async function () {
    const base = await heldAccesses();
    const usersRepository = await require('business/src/users/index.ts').getUsersRepository();
    await usersRepository.setUserPassword(userId, 'a-password-1', 'test');
    await withQuota({ maxAccesses: base + 3 }, async () => {
      const a = assertOk(await createAccess(), 201).access;
      assertOk(await createAccess({ expireAfter: 0 }), 201);
      for (let i = 0; i < 10; i++) await fixtureUser.access({ type: 'personal', token: cuid() });
      const login = () => coreRequest.post('/' + username + '/auth/login').set('Origin', 'http://test.pryv.local')
        .send({ username, password: 'a-password-1', appId: 'pryv-test' });
      assertOk(await login());
      // a creation that fails takes no room
      for (let i = 0; i < 3; i++) assert.strictEqual((await createAccess({ name: a.name })).body.error?.id, 'item-already-exists');
      assertOk(await createAccess(), 201);
      assertQuota(await createAccess(), 'accesses', base + 3);
      assertQuota(await createAccess({ type: 'app', permissions: [{ streamId: 'new-stream', defaultName: 'New', level: 'read' }] }), 'accesses', base + 3);
      assert.strictEqual(assertOk(await send('get', '/streams')).streams.some((s) => s.id === 'new-stream'), false, 'no stream made for a refused access');
      assertOk(await login());
      const updated = assertOk(await send('put', '/accesses/' + a.id, { name: cuid() })).access;
      assertOk(await send('delete', '/accesses/' + updated.id));
      clock += 5000;
      assertOk(await createAccess(), 201);
    });
  });

  it('[QTAE9] account.get shows the quotas set, with their use', async function () {
    const base = { events: await heldEvents(), accesses: await heldAccesses() };
    await withQuota({ maxEvents: base.events + 100, maxAccesses: base.accesses + 10 }, async () => {
      assertOk(await createEvent(), 201);
      assertOk(await createAccess(), 201);
      assert.deepStrictEqual(assertOk(await send('get', '/account')).account.quotas, {
        events: { limit: base.events + 100, used: base.events + 1 },
        accesses: { limit: base.accesses + 10, used: base.accesses + 1 }
      });
    });
    await withQuota({ maxAttachmentBytes: 5000 }, async () => {
      assertOk(await upload('/events', [123], { streamIds: [streamId], type: 'note/txt', content: 'x' }), 201);
      assert.deepStrictEqual(assertOk(await send('get', '/account')).account.quotas, { attachmentBytes: { limit: 5000, used: 123 } });
    });
  });

  it('[QTAE10] a figure that cannot be counted fails the creation: nothing is stored', async function () {
    const before = await heldEvents();
    const accessesBefore = await heldAccesses();
    await withQuota({ maxEvents: 100000, maxAccesses: 100000 }, async () => {
      sinon.stub(mall, 'localUsage').rejects(new Error('no count today'));
      sinon.stub(storageLayer.accesses, 'countHeld').rejects(new Error('no count today'));
      const event = await createEvent();
      assert.strictEqual(event.status, 500, JSON.stringify(event.body));
      const access = await createAccess();
      assert.strictEqual(access.status, 500, JSON.stringify(access.body));
      // the account page keeps working, without the figures
      const account = assertOk(await send('get', '/account')).account;
      assert.strictEqual(account.username, username);
      assert.strictEqual(account.quotas, undefined);
      sinon.restore();
    });
    assert.strictEqual(await heldEvents(), before);
    assert.strictEqual(await heldAccesses(), accessesBefore);
  });

  it('[QTAE11] a caller without the permission gets its own error, not the quota', async function () {
    const reader = assertOk(await createAccess(), 201).access;
    await withQuota({ maxEvents: 1, maxAccesses: 1 }, async () => {
      const event = await send('post', '/events', { streamIds: [streamId], type: 'note/txt', content: 'x' }, reader.token);
      assert.strictEqual(event.body.error.id, 'forbidden');
      const access = await send('post', '/accesses', { type: 'shared', name: cuid(), permissions: [{ streamId: '*', level: 'manage' }] }, reader.token);
      assert.strictEqual(access.body.error.id, 'forbidden');
    });
  });
});

describe('[QTAX] account quotas and the consent plugin', function () {
  this.timeout(90000);
  let fixtures, alice, bob, originalFetch, scope, mall, quotas;

  before(async function () {
    await initTests();
    await initCore();
    mall = await require('mall').getMall();
    quotas = require('../src/methods/helpers/accountQuotas.ts');
    originalFetch = globalThis.fetch;
    globalThis.fetch = buildFetchShim(originalFetch, global.coreServer);
    fixtures = getNewFixture();
    alice = await makeActor('alice-' + cuid().slice(-8));
    bob = await makeActor('bob-' + cuid().slice(-8));
    scope = ':_cmc:apps:quota-app:study';
    assertOk(await send(alice, 'post', '/streams', { id: scope, parentId: ':_cmc:apps:quota-app', name: 'Study' }), 201);
  });

  afterEach(() => sinon.restore());

  after(async function () {
    if (originalFetch != null) globalThis.fetch = originalFetch;
    if (fixtures != null) await fixtures.clean();
  });

  const send = (actor, method, p, body, auth = actor.token) => coreRequest[method]('/' + actor.username + p).set('Authorization', auth).send(body);
  const full = (fn) => withInjectedConfig({ limits: { account: { maxEvents: 1, maxAccesses: 1 } } }, fn);

  async function makeActor (username) {
    const token = cuid();
    const user = await fixtures.user(username);
    await user.access({ token, type: 'personal' });
    await user.session(token);
    const actor = { username, token, id: user.attrs.id };
    assertOk(await send(actor, 'post', '/streams', { id: ':_cmc:apps:quota-app', parentId: ':_cmc:apps', name: 'Quota app' }), 201);
    await user.stream({ id: 'n-' + username, name: 'n-' + username });
    return actor;
  }
  async function poll (label, fn) {
    for (const until = Date.now() + 15000; Date.now() < until;) {
      const value = await fn();
      if (value != null && value !== false) return value;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error('timed out: ' + label);
  }
  const invite = (extra = {}) => send(alice, 'post', '/events', {
    streamIds: [scope],
    type: 'consent/request-cmc',
    content: {
      to: null,
      capabilityRequested: true,
      request: { title: { en: 'T' }, description: { en: 'D' }, consent: { en: 'C' }, permissions: [{ streamId: 'n-' + bob.username, level: 'read' }], ...extra },
      requesterMeta: { username: alice.username, appId: 'quota-app' }
    }
  });
  const accept = (capabilityUrl) => send(bob, 'post', '/events', { streamIds: [':_cmc:apps:quota-app'], type: 'consent/accept-cmc', content: { capabilityUrl, accessName: cuid() } });
  async function settled (actor, eventId) {
    return await poll('trigger ' + eventId, async () => {
      const content = (await send(actor, 'get', '/events/' + eventId)).body.event?.content;
      return (content?.status === 'completed' || content?.status === 'failed') ? content : null;
    });
  }
  const grantsOf = async (actor) => assertOk(await send(actor, 'get', '/accesses')).accesses.filter((a) => a.clientData?.cmc?.role === 'counterparty');

  it('[QTAX1] at the access quota an accept still mints its accesses, on both sides', async function () {
    const capabilityUrl = assertOk(await invite(), 201).event.content.capabilityUrl;
    await withInjectedConfig({ limits: { account: { maxAccesses: 1 } } }, async () => {
      for (const actor of [alice, bob]) {
        await send(actor, 'post', '/accesses', { type: 'shared', name: cuid(), permissions: [{ streamId: 'n-' + actor.username, level: 'read' }] });
        assertQuota(await send(actor, 'post', '/accesses', { type: 'shared', name: cuid(), permissions: [{ streamId: 'n-' + actor.username, level: 'read' }] }), 'accesses', 1);
      }
      const trigger = assertOk(await accept(capabilityUrl), 201).event;
      const outcome = await settled(bob, trigger.id);
      assert.strictEqual(outcome.status, 'completed', JSON.stringify(outcome));
      await poll('back-channel of alice', async () => (await grantsOf(alice)).length > 0);
      await poll('grant of bob', async () => (await grantsOf(bob)).length > 0);
    });
  });

  it('[QTAX2] at the event quota: new invites and accepts are refused; a revocation is accepted, delivered and ends the relationship on both sides', async function () {
    const other = assertOk(await invite(), 201).event.content.capabilityUrl;
    const grant = (await grantsOf(bob))[0];
    const aliceGrants = (await grantsOf(alice)).length;
    assert.ok(grant != null && aliceGrants > 0, 'a relationship to end');
    // the back-channel of the handshake is in place
    await poll('back-channel arrival', async () => (await send(bob, 'get', '/events?streams[]=:_cmc:inbox')).body.events?.some((e) => e.type === 'consent/back-channel-cmc' && e.content.status === 'completed'));
    await full(async () => {
      for (const actor of [alice, bob]) {
        assertQuota(await send(actor, 'post', '/events', { streamIds: ['n-' + actor.username], type: 'note/txt', content: 'x' }), 'events', 1);
      }
      assertQuota(await invite(), 'events', 1);
      assertQuota(await accept(other), 'events', 1);
      const revoke = assertOk(await send(bob, 'post', '/events', {
        streamIds: [':_cmc:apps:quota-app'], type: 'consent/revoke-cmc', content: { accessId: grant.id, reason: { en: 'enough' } }
      }), 201).event;
      const outcome = await settled(bob, revoke.id);
      assert.strictEqual(outcome.status, 'completed', JSON.stringify(outcome));
      await poll('the revocation in the inbox of alice', async () =>
        (await send(alice, 'get', '/events?streams[]=:_cmc:inbox')).body.events?.some((e) => e.type === 'consent/revoke-cmc' && e.content.accessId === grant.id));
      await poll('the grant of bob is gone', async () => !(await grantsOf(bob)).some((a) => a.id === grant.id));
      await poll('the back-channel of alice is gone', async () => (await grantsOf(alice)).length < aliceGrants);
      // the inbox is not a way around: only a relationship access writes there
      const direct = await send(alice, 'post', '/events', { streamIds: [':_cmc:inbox'], type: 'note/txt', content: 'x' });
      assert.notStrictEqual(direct.status, 201, JSON.stringify(direct.body));
    });
  });

  /** A relationship made now; `{ grant }`: the access bob gave alice. */
  async function relate () {
    const before = new Set((await grantsOf(bob)).map((a) => a.id));
    const capabilityUrl = assertOk(await invite(), 201).event.content.capabilityUrl;
    const trigger = assertOk(await accept(capabilityUrl), 201).event;
    assert.strictEqual((await settled(bob, trigger.id)).status, 'completed');
    return await poll('the grant of bob', async () => (await grantsOf(bob)).find((a) => !before.has(a.id)));
  }
  const revoke = (accessId, extra = {}) => send(bob, 'post', '/events', { streamIds: [':_cmc:apps:quota-app'], type: 'consent/revoke-cmc', content: { accessId, ...extra } });
  const seed = (actor, props) => mall.events.create(actor.id, { id: cuid(), type: 'note/txt', time: 1, content: {}, created: 1, createdBy: 'test', modified: 1, modifiedBy: 'test', ...props });

  it('[QTAX3] a withdrawal passes when it names a relationship, with a bounded size and number; one that names nothing does not', async function () {
    const grant = await relate();
    await full(async () => {
      for (let i = 0; i < 3; i++) assertQuota(await revoke('no-such-access', { filler: 'x' }), 'events', 1);
      assertQuota(await revoke(grant.id, { filler: 'a'.repeat(20000) }), 'events', 1);
      const stored = [];
      for (let i = 0; i < quotas.ENDINGS_PER_TARGET; i++) {
        stored.push(await seed(bob, { streamIds: [':_cmc:apps:quota-app'], type: 'consent/revoke-cmc', content: { accessId: grant.id } }));
      }
      assertQuota(await revoke(grant.id), 'events', 1);
      for (let i = 0; i < 2; i++) assertOk(await send(bob, 'delete', '/events/' + stored[0].id));
      const ended = assertOk(await revoke(grant.id), 201).event;
      assert.strictEqual((await settled(bob, ended.id)).status, 'completed');
      await poll('the grant of bob is gone', async () => !(await grantsOf(bob)).some((a) => a.id === grant.id));
    });
  });

  it('[QTAX4] an update cannot turn what a full account was allowed to write into an ordinary event', async function () {
    const grant = await relate();
    await full(async () => {
      const event = assertOk(await revoke(grant.id), 201).event;
      await settled(bob, event.id);
      const update = (changes) => send(bob, 'put', '/events/' + event.id, changes);
      assertQuota(await update({ type: 'note/txt', streamIds: ['n-' + bob.username], content: 'a'.repeat(100000) }), 'events', 1);
      assertQuota(await update({ type: 'note/txt', content: 'x' }), 'events', 1);
      assertQuota(await update({ content: { accessId: 'another' } }), 'events', 1);
      assertQuota(await update({ clientData: { k: 'a'.repeat(20000) } }), 'events', 1);
      assertOk(await update({ description: 'noted' }));
      assertOk(await update({ clientData: { seen: true } }));
      assertOk(await send(bob, 'delete', '/events/' + event.id));
    });
    // an ordinary event of a full account is updated as ever
    const note = assertOk(await send(bob, 'post', '/events', { streamIds: ['n-' + bob.username], type: 'note/txt', content: 'x' }), 201).event;
    await full(async () => { assertOk(await send(bob, 'put', '/events/' + note.id, { type: 'test/blob', content: 'a'.repeat(100000) })); });
  });

  it('[QTAX5] deliveries to the inbox: bounded per relationship and type, and in size; a withdrawal is not held up by the rest', async function () {
    const grant = await relate();
    const deliver = (type, content) => send(bob, 'post', '/events', { streamIds: [':_cmc:inbox'], type, content }, grant.token);
    const offer = (extra = {}) => ({ to: null, request: { title: { en: 'T' }, description: { en: 'D' }, consent: { en: 'C' }, permissions: [{ streamId: 'x', level: 'read' }] }, ...extra });
    await full(async () => {
      assertOk(await deliver('consent/request-cmc', offer()), 201);
      assertQuota(await deliver('consent/request-cmc', offer({ filler: 'a'.repeat(270000) })), 'events', 1);
      for (let i = 1; i < quotas.ARRIVALS_PER_WRITER; i++) {
        await seed(bob, { streamIds: [':_cmc:inbox'], type: 'consent/request-cmc', createdBy: grant.id + (i % 2 ? ' caller' + i : '') });
      }
      assertQuota(await deliver('consent/request-cmc', offer()), 'events', 1);
      const refused = await send(bob, 'post', '/events', { streamIds: [':_cmc:inbox'], type: 'consent/request-cmc', content: offer() });
      assert.notStrictEqual(refused.status, 201, 'the holder writes nothing there');
      assertOk(await deliver('consent/revoke-cmc', { accessId: grant.id }), 201);
      await poll('the grant is gone', async () => !(await grantsOf(bob)).some((a) => a.id === grant.id));
    });
  });

  it('[QTAX6] a refusal of an offer passes and reaches the requester; the refusals stored are bounded', async function () {
    const capabilityUrl = assertOk(await invite(), 201).event.content.capabilityUrl;
    const refuse = (content) => send(bob, 'post', '/events', { streamIds: [':_cmc:apps:quota-app'], type: 'consent/refuse-cmc', content });
    // Bob holds at least one event, so the account is full under `full`
    // whatever ran before this test.
    assertOk(await send(bob, 'post', '/events', { streamIds: ['n-' + bob.username], type: 'note/txt', content: 'held' }), 201);
    await full(async () => {
      assertQuota(await refuse({ capabilityUrl, filler: 'a'.repeat(20000) }), 'events', 1);
      const trigger = assertOk(await refuse({ capabilityUrl }), 201).event;
      const outcome = await settled(bob, trigger.id);
      assert.strictEqual(outcome.status, 'completed', JSON.stringify(outcome));
      const asked = sinon.stub(mall, 'countLocalEvents').callsFake(async (_userId, query, max) => {
        assert.deepStrictEqual(query, { type: 'consent/refuse-cmc', streamPrefix: ':_cmc:apps' });
        assert.strictEqual(max, quotas.MAX_REFUSALS);
        return max;
      });
      assertQuota(await refuse({ capabilityUrl }), 'events', 1);
      assert.strictEqual(asked.callCount, 1);
      sinon.restore();
    });
  });

  it('[QTAX7] closing a link passes while the link is open', async function () {
    const links = async () => assertOk(await send(alice, 'get', '/accesses')).accesses.filter((a) => a.clientData?.cmc?.kind === 'capability' && a.clientData.cmc.capability?.state === 'open');
    const before = new Set((await links()).map((a) => a.id));
    assertOk(await invite(), 201);
    const capabilityId = (await links()).find((a) => !before.has(a.id)).clientData.cmc.capabilityId;
    const close = (id) => send(alice, 'post', '/events', { streamIds: [scope], type: 'consent/invalidate-link-cmc', content: { capabilityId: id } });
    await full(async () => {
      assertQuota(await close('no-such-link'), 'events', 1);
      const trigger = assertOk(await close(capabilityId), 201).event;
      assert.strictEqual((await settled(alice, trigger.id)).status, 'completed');
      assertQuota(await close(capabilityId), 'events', 1);
    });
  });
});
