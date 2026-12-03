/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * CMC: the relationship access a client names, as the API returns its id.
 *
 * After an `accesses.update` the API returns an access's id as
 * `<base>:<serial>`. The base names the access:
 * [CSER1], [CSER2] a revoke ends the relationship whatever the serial (the
 * current one, an older one, none, one it never had), on either side.
 * [CSER3] the write gate judges that same access: no authority is gained.
 * [CSER4] a scope update takes the current serial or none; an older one is
 * refused as by `accesses.update`, nothing changed.
 * [CSER5] an id that is no reference, or names no relationship: as before.
 *
 * Pattern C, one core, the fetch shim of cmc-handshake.
 */

/* global initTests, initCore, coreRequest, getNewFixture, assert, cuid */

const { buildFetchShim } = require('./cmc-fetch-shim.cjs');

const POLL_INTERVAL_MS = 100;
const POLL_TIMEOUT_MS = 30_000;
const APP = 'cser-app';
const APP_ROOT = ':_cmc:apps:' + APP;

function sleep (ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

async function pollUntil (label, fn, timeoutMs = POLL_TIMEOUT_MS) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const v = await fn();
    if (v != null && v !== false) return v;
    await sleep(POLL_INTERVAL_MS);
  }
  throw new Error('poll timeout: ' + label);
}

const baseOf = (id) => id.split(':')[0];

describe('[CSER] cmc relationship access named by its versioned id', function () {
  this.timeout(120_000);

  let fixtures, originalFetch;
  let alice, bob; // requester, accepter

  before(async function () {
    await initTests();
    await initCore();
    originalFetch = globalThis.fetch;
    globalThis.fetch = buildFetchShim(originalFetch, global.coreServer);
    fixtures = getNewFixture();
    alice = await makeActor('cseralice' + cuid().slice(-8).toLowerCase());
    bob = await makeActor('cserbob' + cuid().slice(-8).toLowerCase());
  });

  after(async function () {
    if (originalFetch != null) globalThis.fetch = originalFetch;
    if (fixtures != null) { try { await fixtures.clean(); } catch (_e) { /* best-effort */ } }
  });

  async function ensureStream (actor, params) {
    const res = await coreRequest.post(actor.streamsPath).set('Authorization', actor.token).send(params);
    if (res.status !== 201 && res.body?.error?.id !== 'item-already-exists') {
      throw new Error('ensureStream(' + params.id + ') failed: ' + res.status + ' ' + JSON.stringify(res.body));
    }
  }

  async function makeActor (username) {
    const token = cuid();
    const u = await fixtures.user(username);
    await u.access({ token, type: 'personal' });
    await u.session(token);
    const actor = { username, token, fixture: u, streamsPath: '/' + username + '/streams', eventsPath: '/' + username + '/events', accessesPath: '/' + username + '/accesses' };
    for (const id of ['vitals', 'notes', 'extra']) await ensureStream(actor, { id, name: id });
    await ensureStream(actor, { id: APP_ROOT, parentId: ':_cmc:apps', name: APP });
    return actor;
  }

  async function write (actor, streamId, type, content, token = actor.token) {
    return await coreRequest.post(actor.eventsPath).set('Authorization', token).send({ streamIds: [streamId], type, content });
  }

  async function post (actor, streamId, type, content, token) {
    const res = await write(actor, streamId, type, content, token);
    assert.strictEqual(res.status, 201, JSON.stringify(res.body));
    return res.body.event;
  }

  async function settled (actor, id) {
    return (await pollUntil('trigger ' + id + ' settled', async () => {
      const e = (await coreRequest.get(actor.eventsPath + '/' + id).set('Authorization', actor.token)).body?.event;
      return (e?.content?.status === 'completed' || e?.content?.status === 'failed') ? e : null;
    })).content;
  }

  async function accessesOf (actor) {
    const res = await coreRequest.get(actor.accessesPath).set('Authorization', actor.token);
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    return res.body.accesses;
  }

  /** The relationship accesses of `actor` with `peer` on `scope`, as accesses.get returns them. */
  async function relationships (actor, peer, scope) {
    return (await accessesOf(actor)).filter((a) => a.clientData?.cmc?.role === 'counterparty' &&
      a.clientData.cmc.counterparty?.username === peer.username && a.clientData.cmc.scopeStreamId === scope);
  }

  /** alice invites, bob accepts; both accesses, paired. */
  async function relate (name) {
    const scope = APP_ROOT + ':' + name;
    await ensureStream(alice, { id: scope, parentId: APP_ROOT, name });
    const invite = await post(alice, scope, 'consent/request-cmc', {
      to: null,
      capabilityRequested: true,
      request: { title: { en: 't' }, description: { en: 'd' }, consent: { en: 'c' }, permissions: [{ streamId: 'vitals', level: 'read' }], features: { chat: false } },
      requesterMeta: { username: alice.username, appId: APP },
    });
    const accept = await post(bob, APP_ROOT, 'consent/accept-cmc', { capabilityUrl: invite.content.capabilityUrl, accessName: 'cser-' + name + '-' + cuid().slice(-6) });
    const done = await settled(bob, accept.id);
    assert.strictEqual(done.status, 'completed', JSON.stringify(done));
    const grant = await pollUntil('grant paired', async () => (await relationships(bob, alice, scope)).find((a) => typeof a.clientData.cmc.counterparty.remoteCollectorStreamId === 'string'));
    const backChannel = (await relationships(alice, bob, scope))[0];
    const collector = grant.permissions.find((p) => /:collectors:/.test(p.streamId)).streamId;
    return { scope, grant, backChannel, collector };
  }

  /** One accesses.update; the id as the API now returns it. */
  async function update (actor, access, change) {
    const res = await coreRequest.put(actor.accessesPath + '/' + access.id).set('Authorization', actor.token).send(change);
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    const listed = (await accessesOf(actor)).find((a) => baseOf(a.id) === baseOf(access.id));
    assert.strictEqual(listed.id, res.body.access.id);
    return listed;
  }

  const widened = (grant) => ({ permissions: grant.permissions.concat([{ streamId: 'extra', level: 'read' }]) });

  for (const [label, idOf] of [
    ['the current serial, as accesses.get returns it', (ids) => ids[2]],
    ['an older serial', (ids) => ids[1]],
    ['no serial', (ids) => ids[0]],
    ['a serial it never had', (ids) => ids[0] + ':99'],
  ]) {
    it('[CSER1] the accepter withdraws an updated grant, named by ' + label, async function () {
      const h = await relate('cser1-' + cuid().slice(-6));
      const sibling = await relate('cser1b-' + cuid().slice(-6)); // same two accounts, another scope
      const once = await update(bob, h.grant, widened(h.grant));
      const twice = await update(bob, once, { permissions: h.grant.permissions });
      const ids = [h.grant.id, once.id, twice.id];
      assert.deepStrictEqual(ids, [h.grant.id, h.grant.id + ':1', h.grant.id + ':2'], 'premise: versioned ids');
      const trigger = await post(bob, h.collector, 'consent/revoke-cmc', { accessId: idOf(ids), reason: { en: 'stop' } });
      const content = await settled(bob, trigger.id);
      assert.strictEqual(content.status, 'completed', JSON.stringify(content));
      assert.strictEqual(content.peerNotified, true, JSON.stringify(content));
      assert.deepStrictEqual(await relationships(bob, alice, h.scope), [], 'the grant is gone');
      await pollUntil('the requester side is gone', async () => (await relationships(alice, bob, h.scope)).length === 0);
      // The notice names the access by its base id, the withdrawal is on the accept.
      const notice = (await coreRequest.get(alice.eventsPath).set('Authorization', alice.token).query({ streams: [':_cmc:inbox'], types: ['consent/revoke-cmc'], limit: 50 }))
        .body.events.find((e) => e.content?.accessId === h.grant.id);
      assert.ok(notice != null, 'the notice arrived');
      const accept = (await coreRequest.get(bob.eventsPath + '/' + h.grant.clientData.cmc.acceptEventId).set('Authorization', bob.token)).body.event;
      assert.strictEqual(accept.content.withdrawal?.accessId, h.grant.id, JSON.stringify(accept.content));
      // The other relationship of the same two accounts stands, on both sides.
      assert.deepStrictEqual((await relationships(bob, alice, sibling.scope)).map((a) => a.id), [sibling.grant.id]);
      assert.deepStrictEqual((await relationships(alice, bob, sibling.scope)).map((a) => a.id), [sibling.backChannel.id]);
    });
  }

  it('[CSER2] the requester ends the relationship, naming its updated access as accesses.get returns it', async function () {
    const h = await relate('cser2');
    const listed = await update(alice, h.backChannel, { name: 'renamed ' + cuid() });
    assert.strictEqual(listed.id, h.backChannel.id + ':1');
    const content = await settled(alice, (await post(alice, h.scope, 'consent/revoke-cmc', { accessId: listed.id, reason: { en: 'stop' } })).id);
    assert.strictEqual(content.status, 'completed', JSON.stringify(content));
    assert.deepStrictEqual(await relationships(alice, bob, h.scope), []);
    await pollUntil('the accepter side is gone', async () => (await relationships(bob, alice, h.scope)).length === 0);
  });

  it('[CSER3] the write gate judges the access the id names: an app without the scope is refused with every form of it, an app holding the scope is not', async function () {
    const h = await relate('cser3');
    const listed = await update(bob, h.grant, widened(h.grant));
    // May write on the relationship's stream, not end it.
    const other = cuid();
    await bob.fixture.access({ token: other, type: 'shared', name: 'cser3-shared-' + cuid().slice(-6), permissions: [{ streamId: h.collector, level: 'contribute' }, { streamId: APP_ROOT, level: 'contribute' }] });
    for (const accessId of [h.grant.id, listed.id, h.grant.id + ':7']) {
      const res = await write(bob, h.collector, 'consent/revoke-cmc', { accessId, reason: { en: 'x' } }, other);
      assert.strictEqual(res.status, 403, accessId + ': ' + JSON.stringify(res.body));
      assert.strictEqual(res.body.error?.data?.id, 'cmc-revoke-forbidden', JSON.stringify(res.body));
    }
    assert.strictEqual((await relationships(bob, alice, h.scope)).length, 1, 'the relationship stands');
    const app = cuid();
    await bob.fixture.access({ token: app, type: 'app', name: 'cser3-app-' + cuid().slice(-6), permissions: [{ streamId: APP_ROOT, level: 'contribute' }] });
    const content = await settled(bob, (await post(bob, APP_ROOT, 'consent/revoke-cmc', { accessId: listed.id, reason: { en: 'x' } }, app)).id);
    assert.strictEqual(content.status, 'completed', JSON.stringify(content));
    assert.deepStrictEqual(await relationships(bob, alice, h.scope), []);
  });

  it('[CSER4] a scope update names the grant by its current id or its base id; an older serial is refused and changes nothing', async function () {
    const h = await relate('cser4');
    const dataOf = async () => (await relationships(bob, alice, h.scope))[0].permissions.filter((p) => !p.streamId.startsWith(':_cmc:')).map((p) => p.streamId).sort();
    const once = await update(bob, h.grant, widened(h.grant));
    const twice = await update(bob, once, { permissions: h.grant.permissions });
    const scopeUpdate = async (accessId, streamIds) => await settled(bob, (await post(bob, h.collector, 'consent/scope-update-cmc', {
      accessId, newPermissions: streamIds.map((streamId) => ({ streamId, level: 'read' })),
    })).id);
    const current = await scopeUpdate(twice.id, ['vitals', 'notes']);
    assert.strictEqual(current.status, 'completed', JSON.stringify(current));
    assert.strictEqual(current.accessId, h.grant.id);
    assert.deepStrictEqual(await dataOf(), ['notes', 'vitals']);
    for (const stale of [once.id, h.grant.id + ':99']) {
      const refused = await scopeUpdate(stale, ['vitals', 'notes', 'extra']);
      assert.strictEqual(refused.status, 'failed', JSON.stringify(refused));
      assert.strictEqual(refused.failure.reason, 'stale-access-id', JSON.stringify(refused));
      assert.deepStrictEqual(refused.failure.detail, { accessId: stale, currentSerial: 2 });
      assert.deepStrictEqual(await dataOf(), ['notes', 'vitals'], 'nothing changed');
    }
    const bare = await scopeUpdate(h.grant.id, ['vitals']);
    assert.strictEqual(bare.status, 'completed', JSON.stringify(bare));
    assert.deepStrictEqual(await dataOf(), ['vitals']);
  });

  it('[CSER5] an id that is no access reference, or names no relationship access, is answered as before', async function () {
    const h = await relate('cser5');
    const plain = (await accessesOf(bob)).find((a) => a.clientData?.cmc == null && a.type === 'personal');
    for (const accessId of ['nosuchaccess', 'nosuchaccess:1', h.grant.id + ':x', h.grant.id + ':0', h.grant.id + ':1:2', h.grant.id + ': 1', h.grant.id + ':1e0', h.grant.id + ':01', ':1', plain.id]) {
      const content = await settled(bob, (await post(bob, h.collector, 'consent/revoke-cmc', { accessId, reason: { en: 'x' } })).id);
      assert.strictEqual(content.failure?.reason, 'cmc-revoke-counterparty-access-not-found', accessId + ': ' + JSON.stringify(content));
    }
    assert.strictEqual((await relationships(bob, alice, h.scope)).length, 1, 'the relationship stands');
  });
});
