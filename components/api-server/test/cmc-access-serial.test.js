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
 * [CSER6] to [CSER9] a scope update versions the grant as `accesses.update`
 * does; the plugin's own marks do not.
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
    // Its own id is outdated now: the scope update raised the serial.
    for (const stale of [twice.id, once.id, h.grant.id + ':99']) {
      const refused = await scopeUpdate(stale, ['vitals', 'notes', 'extra']);
      assert.strictEqual(refused.status, 'failed', JSON.stringify(refused));
      assert.strictEqual(refused.failure.reason, 'stale-access-id', JSON.stringify(refused));
      assert.deepStrictEqual(refused.failure.detail, { accessId: stale, currentSerial: 3 });
      assert.deepStrictEqual(await dataOf(), ['notes', 'vitals'], 'nothing changed');
    }
    const bare = await scopeUpdate(h.grant.id, ['vitals']);
    assert.strictEqual(bare.status, 'completed', JSON.stringify(bare));
    assert.deepStrictEqual(await dataOf(), ['vitals']);
  });

  const scopeUpdate = async (h, accessId, streamIds) => await settled(bob, (await post(bob, h.collector, 'consent/scope-update-cmc', {
    accessId, newPermissions: streamIds.map((streamId) => ({ streamId, level: 'read' })),
  })).id);
  const grantOf = async (h) => (await relationships(bob, alice, h.scope))[0];
  const withHistory = async (id) => (await coreRequest.get(bob.accessesPath + '/' + id).set('Authorization', bob.token).query({ includeHistory: true })).body;

  it('[CSER6] a scope update versions the grant: serial, history row, modification stamps, notifications; the peer\'s token follows at once', async function () {
    const { pubsub } = require('messages');
    const h = await relate('cser6');
    assert.strictEqual((await grantOf(h)).id, h.grant.id, 'premise: never updated');
    const token = new URL(h.grant.apiEndpoint).username;
    const readable = async (streamId) => (await coreRequest.get(bob.eventsPath).set('Authorization', token).query({ streams: [streamId] })).status === 200;
    assert.ok(await readable('vitals') && !(await readable('notes')), 'premise');
    const received = [];
    const stop = pubsub.notifications.onAndGetRemovable(bob.username, (p) => received.push(p));
    const before = Date.now() / 1000;
    const done = await scopeUpdate(h, h.grant.id, ['notes']);
    stop();
    assert.strictEqual(done.status, 'completed', JSON.stringify(done));
    assert.strictEqual(done.accessId, h.grant.id, 'the outcome names the grant by its base id');
    assert.strictEqual(done.accessRef, h.grant.id + ':1', 'and by its current one');
    const grant = await grantOf(h);
    assert.strictEqual(grant.id, h.grant.id + ':1');
    const me = (await coreRequest.get('/' + bob.username + '/access-info').set('Authorization', bob.token)).body;
    assert.strictEqual(grant.modifiedBy, me.id, 'modified by the access that wrote the trigger');
    assert.ok(grant.modified >= before - 1);
    assert.strictEqual(grant.createdBy, h.grant.createdBy);
    assert.ok(await readable('notes') && !(await readable('vitals')), 'the same token, the new permissions');
    const { access, history } = await withHistory(grant.id);
    assert.strictEqual(access.id, grant.id);
    assert.deepStrictEqual(history.map((r) => r.id), [h.grant.id]);
    assert.deepStrictEqual(history[0].permissions, h.grant.permissions);
    assert.strictEqual(history[0].integrity, h.grant.integrity, 'the history row verifies as the version it keeps');
    assert.ok(received.includes(pubsub.USERNAME_BASED_ACCESSES_CHANGED), JSON.stringify(received));
    assert.ok(received.some((p) => p?.type === pubsub.ACCESS_UPDATED && p.accessId === grant.id && p.serial === 1), JSON.stringify(received));
    // As after any update: the id read before is refused by accesses.update.
    const stale = await coreRequest.put(bob.accessesPath + '/' + h.grant.id).set('Authorization', bob.token).send({ name: 'x ' + cuid() });
    assert.strictEqual(stale.status, 409, JSON.stringify(stale.body));
    assert.strictEqual(stale.body.error.data.currentSerial, 1);
    // And the relationship still ends by it.
    const ended = await settled(bob, (await post(bob, h.collector, 'consent/revoke-cmc', { accessId: h.grant.id })).id);
    assert.strictEqual(ended.status, 'completed', JSON.stringify(ended));
  });

  it('[CSER7] an accepted scope request versions the grant; the same set asked again does not; the plugin\'s own marks do not', async function () {
    const h = await relate('cser7');
    // The handshake itself wrote the back-channel on the grant, and the access of the requester.
    assert.ok(!h.grant.id.includes(':') && !h.backChannel.id.includes(':'), JSON.stringify([h.grant.id, h.backChannel.id]));
    const request = await post(alice, h.backChannel.permissions.find((p) => /:collectors:/.test(p.streamId)).streamId, 'consent/scope-request-cmc', {
      newPermissions: [{ streamId: 'vitals', level: 'read' }, { streamId: 'notes', level: 'read' }],
    });
    const sent = await settled(alice, request.id);
    assert.strictEqual(sent.status, 'completed', JSON.stringify(sent));
    const accepted = await settled(bob, (await post(bob, h.collector, 'consent/scope-update-cmc', { scopeRequestEventId: sent.remoteEventId, accept: true })).id);
    assert.strictEqual(accepted.status, 'completed', JSON.stringify(accepted));
    assert.strictEqual((await grantOf(h)).id, h.grant.id + ':1');
    const again = await scopeUpdate(h, h.grant.id, ['notes', 'vitals']);
    assert.strictEqual(again.status, 'completed', JSON.stringify(again));
    assert.strictEqual((await grantOf(h)).id, h.grant.id + ':1', 'nothing changed: no new version');
    assert.strictEqual((await withHistory(h.grant.id + ':1')).history.length, 1);
    // An outdated id asking for what the grant holds changes nothing, and completes (a trigger processed twice).
    const held = await scopeUpdate(h, h.grant.id + ':9', ['vitals', 'notes']);
    assert.strictEqual(held.status, 'completed', JSON.stringify(held));
    assert.strictEqual((await grantOf(h)).id, h.grant.id + ':1');
  });

  it('[CSER8] scope updates naming one serial at the same time: one applies, the others are outdated; serials are never reused', async function () {
    const h = await relate('cser8');
    const listed = await update(bob, h.grant, widened(h.grant));
    const asked = [['notes'], ['vitals'], ['extra'], ['notes', 'vitals']];
    const triggers = await Promise.all(asked.map((streamIds) => post(bob, h.collector, 'consent/scope-update-cmc', {
      accessId: listed.id, newPermissions: streamIds.map((streamId) => ({ streamId, level: 'read' })),
    })));
    const outcomes = await Promise.all(triggers.map((t) => settled(bob, t.id)));
    assert.deepStrictEqual(outcomes.map((o) => o.status).sort(), ['completed', 'failed', 'failed', 'failed'], JSON.stringify(outcomes));
    assert.ok(outcomes.filter((o) => o.status === 'failed').every((o) => o.failure.reason === 'stale-access-id'), JSON.stringify(outcomes));
    const grant = await grantOf(h);
    assert.strictEqual(grant.id, h.grant.id + ':2');
    const won = asked[outcomes.findIndex((o) => o.status === 'completed')];
    assert.deepStrictEqual(grant.permissions.filter((p) => !p.streamId.startsWith(':_cmc:')).map((p) => p.streamId).sort(), won.sort());
    // Without a serial each applies, one after the other, each its own version.
    const bare = await Promise.all(asked.map((streamIds) => scopeUpdate(h, h.grant.id, streamIds)));
    assert.ok(bare.every((o) => o.status === 'completed'), JSON.stringify(bare));
    const { history } = await withHistory((await grantOf(h)).id);
    const ids = history.map((r) => r.id);
    assert.strictEqual(new Set(ids).size, ids.length, JSON.stringify(ids));
  });

  it('[CSER9] the webhooks made with the grant are re-scoped, and the breach index follows, as after accesses.update', async function () {
    const h = await relate('cser9');
    const token = new URL(h.grant.apiEndpoint).username;
    const hook = await coreRequest.post('/' + bob.username + '/webhooks').set('Authorization', token)
      .send({ url: 'https://cser9.example/hook', scopes: { v: { kind: 'events', query: { streams: ['vitals'] } } } });
    assert.strictEqual(hook.status, 201, JSON.stringify(hook.body));
    const accessIndex = require('platform/src/accessIndex.ts');
    const platform = await require('platform').getPlatform();
    const done = await scopeUpdate(h, h.grant.id, ['notes']);
    assert.strictEqual(done.status, 'completed', JSON.stringify(done));
    const indexed = await accessIndex.getAccessIndex(platform, h.grant.id);
    assert.ok(indexed?.lastModified >= (await grantOf(h)).modified - 0.001, JSON.stringify(indexed));
    const after = (await coreRequest.get('/' + bob.username + '/webhooks/' + hook.body.webhook.id).set('Authorization', token)).body.webhook;
    assert.strictEqual(after.state, 'inactive', JSON.stringify(after));
  });

  it('[CSER10] two workers changing one access at the same time: the storage lets one through per serial', async function () {
    const h = await relate('cser10');
    const { createMallAccessesAdapter } = require('cmc');
    const storage = await require('storage').getStorageLayer();
    const userId = await (await require('business/src/users/index.ts').getUsersRepository()).getUserIdForUsername(bob.username);
    // One adapter per worker: nothing shared but the storage.
    const worker = () => createMallAccessesAdapter({ storageAccesses: storage.accesses, apiEndpointBuild: (u, t) => t, resolveUsername: () => bob.username });
    const set = (streamId) => h.grant.permissions.filter((p) => p.streamId.startsWith(':_cmc:')).concat([{ streamId, level: 'read' }]);
    const named = await Promise.allSettled(['notes', 'extra'].map((s) => worker().update(userId, { id: h.grant.id, update: { permissions: set(s) }, expectedSerial: null })));
    assert.deepStrictEqual(named.map((r) => r.status).sort(), ['fulfilled', 'rejected'], JSON.stringify(named));
    const { reason } = named.find((r) => r.status === 'rejected');
    assert.deepStrictEqual([reason.id, reason.currentSerial], ['stale-resource', 1], String(reason));
    const all = await Promise.all(['vitals', 'notes', 'extra'].map((s) => worker().update(userId, { id: h.grant.id, update: { permissions: set(s) } })));
    assert.strictEqual(all.length, 3);
    const grant = await grantOf(h);
    const serial = Number(grant.id.split(':')[1]);
    // Two at least of the three differ from what was there.
    assert.ok([2, 3, 4].includes(serial), grant.id);
    // One history row per version, none for a lost race.
    const versions = [h.grant.id].concat(Array.from({ length: serial - 1 }, (_, i) => h.grant.id + ':' + (i + 1)));
    const { history } = await withHistory(grant.id);
    assert.deepStrictEqual(history.map((r) => r.id).sort(), versions.sort());
  });

  it('[CSER11] a versioned update is whole or not at all: another serial, a deleted access or a refused write leave no history row', async function () {
    const h = await relate('cser11');
    const storage = await require('storage').getStorageLayer();
    const user = { id: await (await require('business/src/users/index.ts').getUsersRepository()).getUserIdForUsername(bob.username) };
    const versioned = (serial, update) => new Promise((resolve, reject) => storage.accesses.updateVersioned(user, { id: h.grant.id, serial }, update, (err, row) => (err != null ? reject(err) : resolve(row))));
    const count = async () => (await storage.accesses.findHistory(user, h.grant.id)).length;
    const change = (extra) => ({ modified: Date.now() / 1000, modifiedBy: 'system', modifiedBySerial: null, serial: 1, ...extra });
    assert.strictEqual(await versioned(1, change({ name: 'lost' })), null);
    assert.strictEqual(await count(), 0);
    // The head's own write fails, once the history row is in.
    const before = await grantOf(h);
    const integrity = storage.accesses.integrityAccesses;
    const set = integrity.set;
    integrity.set = function (item, ...rest) {
      if (item.id === h.grant.id) throw new Error('head write failed');
      return set.call(this, item, ...rest);
    };
    try {
      await assert.rejects(versioned(null, change({ name: 'refused' })), /head write failed/);
    } finally {
      integrity.set = set;
    }
    assert.strictEqual(await count(), 0, 'the history row went with the refused write');
    assert.deepStrictEqual(await grantOf(h), before);
    const written = await versioned(null, change({ name: 'won ' + cuid() }));
    assert.strictEqual(written.serial, 1);
    assert.strictEqual(await count(), 1);
    assert.strictEqual((await coreRequest.delete(bob.accessesPath + '/' + h.grant.id + ':1').set('Authorization', bob.token)).status, 200);
    assert.strictEqual(await versioned(1, change({ serial: 2 })), null);
    assert.strictEqual(await count(), 1);
  });

  it('[CSER12] the outcome of a scope update is the server\'s: what the client writes of it is dropped, at create and at update', async function () {
    const h = await relate('cser12');
    const forged = { applied: true, accessRef: h.grant.id + ':9' };
    const trigger = await post(bob, h.collector, 'consent/scope-update-cmc', { accessId: 'nosuchaccess', newPermissions: [{ streamId: 'notes', level: 'read' }], ...forged });
    let content = await settled(bob, trigger.id);
    assert.strictEqual(content.status, 'failed', JSON.stringify(content));
    assert.deepStrictEqual([content.applied, content.accessRef], [undefined, undefined], JSON.stringify(content));
    const upd = await coreRequest.put(bob.eventsPath + '/' + trigger.id).set('Authorization', bob.token).send({ content: { ...content, ...forged } });
    assert.strictEqual(upd.status, 200, JSON.stringify(upd.body));
    content = await settled(bob, trigger.id);
    assert.deepStrictEqual([content.applied, content.accessRef], [undefined, undefined], JSON.stringify(content));
    // What the peer's core delivers is kept.
    const done = await scopeUpdate(h, h.grant.id, ['notes']);
    const onAlice = h.backChannel.permissions.find((p) => /:collectors:/.test(p.streamId)).streamId;
    const notice = await pollUntil('the notice', async () => (await coreRequest.get(alice.eventsPath).set('Authorization', alice.token)
      .query({ streams: [onAlice], types: ['consent/scope-update-cmc'], limit: 20 })).body.events.find((e) => e.content.applied === true));
    assert.strictEqual(notice.content.accessRef, done.accessRef);
  });

  it('[CSER13] a personal access manages nothing through this pass: what its token created is left alone, unread', async function () {
    const { reconcileSessionsOfGrant } = require('api-server/src/methods/helpers/oauthSessionReconcile.ts');
    const AccessLogic = require('business/src/accesses/AccessLogic.ts').default;
    const me = (await coreRequest.get('/' + bob.username + '/access-info').set('Authorization', bob.token)).body;
    const created = await coreRequest.post(bob.accessesPath).set('Authorization', bob.token).send({ type: 'shared', name: 'cser13-' + cuid(), permissions: [{ streamId: 'notes', level: 'read' }] });
    assert.strictEqual(created.status, 201, JSON.stringify(created.body));
    const user = { id: await (await require('business/src/users/index.ts').getUsersRepository()).getUserIdForUsername(bob.username), username: bob.username };
    const load = AccessLogic.prototype.loadPermissions;
    let loaded = 0;
    AccessLogic.prototype.loadPermissions = function (...args) { loaded++; return load.apply(this, args); };
    try {
      assert.deepStrictEqual(await reconcileSessionsOfGrant(user, me.id, { managed: true }), { updated: 0, deleted: 0, failed: [] });
    } finally {
      AccessLogic.prototype.loadPermissions = load;
    }
    assert.strictEqual(loaded, 0, 'nothing judged against the personal access');
    assert.deepStrictEqual((await coreRequest.get(bob.accessesPath + '/' + created.body.access.id).set('Authorization', bob.token)).body.access.permissions, [{ streamId: 'notes', level: 'read' }]);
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
