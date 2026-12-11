/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * [DV2C] a delegation relationship across cores: bound to the delegate
 * account, and torn down for real when an account is deleted.
 *
 * One process plays both cores. Its accounts are routed by the platform to
 * this core (HERE) or, for the account playing the other side, to another
 * core (THERE): this core then reaches it through the peer transport, which
 * delivers the call to this same process's routes (the account routed back
 * here for the time of the call), refuses it, or fails it, as a test asks.
 *
 *   [DV2C] the delegate on the other core is verified through the
 *          relationship's notify credential (`delegate-side/status`);
 *   [DVF06] an answer that settles nothing leaves the relationship as it is;
 *   [DRO]  a teardown delivery that does not get through is queued in the
 *          core's deletion outbox and delivered by its retry pass.
 *
 * Sequential: it moves core identity and the platform routing, shared state.
 */

/* global initTests, initCore, coreRequest, getNewFixture, assert, cuid */

const { getConfig } = require('@pryv/boiler');
const { injectTestConfigSnapshot } = require('test-helpers');
const { platform } = require('platform');
const { setPeerTransportForTests, getPeerTransportForTests, peerFetch } = require('business/src/outbound/peerFetch.ts');

const DOMAIN = 'test-dv2c.pryv.li';
const HERE = 'dv2c-here';
const THERE = 'dv2c-there';

describe('[DV2C] delegation across cores: the delegate account is verified, teardown deliveries are retried', function () {
  this.timeout(60_000);

  let config, fixtures, usersRepository, mall, delegation, cmc, adminKey;
  let savedCore, restoreDomain, savedTransport, savedPlatformData;
  let peerCalls; // { path, status }
  let peerMode; // 'deliver' | 'down' | 'timeout' | { status, body }
  const remote = new Set(); // usernames routed to THERE

  function platformDB () { return require('storages').platformDB; }

  async function resetPlatformRegistry () {
    const all = await platformDB().exportAll();
    savedPlatformData = all.filter(e => e.username != null);
    await platformDB().clearAll();
    if (savedPlatformData.length > 0) await platformDB().importAll(savedPlatformData);
  }

  /** `/<username>/…` whatever form the endpoint has. */
  function routePath (url) {
    const u = new URL(url);
    const first = u.pathname.split('/')[1];
    return first === 'delegations' ? '/' + u.hostname.split('.')[0] + u.pathname : u.pathname;
  }

  async function peerTransport (url, init) {
    const path = routePath(url);
    const call = { path, status: null };
    peerCalls.push(call);
    if (peerMode === 'down') throw Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
    if (peerMode === 'timeout') throw Object.assign(new Error('aborted'), { name: 'AbortError' });
    if (typeof peerMode === 'object') {
      call.status = peerMode.status;
      return { ok: false, status: peerMode.status, headers: { get: () => null }, json: async () => peerMode.body };
    }
    const username = path.split('/')[1];
    const moved = remote.has(username);
    if (moved) await platform.setUserCore(username, HERE);
    try {
      let req = coreRequest.post(path);
      for (const [k, v] of Object.entries(init?.headers ?? {})) req = req.set(k, v);
      const res = await req.send(init?.body != null ? JSON.parse(init.body) : {});
      call.status = res.status;
      return { ok: res.status >= 200 && res.status < 300, status: res.status, headers: { get: () => null }, json: async () => res.body };
    } finally {
      if (moved) await platform.setUserCore(username, THERE);
    }
  }

  before(async function () {
    await initTests();
    await initCore();
    config = await getConfig();
    adminKey = config.get('auth:adminAccessKey');
    usersRepository = await require('business/src/users/index.ts').getUsersRepository();

    savedCore = { isSingleCore: config.get('core:isSingleCore'), url: config.get('core:url'), id: config.get('core:id') };
    await resetPlatformRegistry();
    config.set('core:isSingleCore', false);
    config.set('core:id', HERE);
    config.set('core:url', null);
    restoreDomain = injectTestConfigSnapshot({ dns: { domain: DOMAIN }, cluster: { peerKey: '', peerAuth: 'adminKey' } });
    await platform.registerSelf();
    await platformDB().setCoreInfo(THERE, { id: THERE, ip: null, ipv6: null, cname: null, hosting: 'dv2c-hosting', available: true });
    await platform._refreshCoreUrlCache();
    // Registered after the identity change: the methods read core.id once.
    await require('api-server/src/methods/delegations.ts').default(global.app.api);
    await require('api-server/src/methods/auth/delete.ts').default(global.app.api);
    savedTransport = getPeerTransportForTests();
    setPeerTransportForTests(peerTransport);
    fixtures = getNewFixture();
    mall = await require('api-server/src/methods/helpers/cmcMall.ts').buildMallForCmc();
    delegation = require('delegation');
    cmc = require('cmc');
  });

  after(async function () {
    setPeerTransportForTests(savedTransport);
    for (const username of remote) { try { await platform.setUserCore(username, HERE); } catch (_e) { /* best-effort */ } }
    if (fixtures != null) { try { await fixtures.clean(); } catch (_e) { /* best-effort */ } }
    config.set('core:isSingleCore', savedCore.isSingleCore);
    config.set('core:id', savedCore.id);
    config.set('core:url', savedCore.url);
    if (restoreDomain != null) restoreDomain();
    try { await resetPlatformRegistry(); } catch (_e) { /* best-effort */ }
    try { await platform.registerSelf(); } catch (_e) { /* best-effort */ }
    try { await platform._refreshCoreUrlCache(); } catch (_e) { /* best-effort */ }
  });

  beforeEach(function () {
    peerCalls = [];
    peerMode = 'deliver';
  });

  async function makeActor (prefix, username) {
    const name = username ?? (prefix + '-' + cuid().slice(-8));
    const token = cuid();
    const u = await fixtures.user(name);
    await u.access({ token, type: 'personal' });
    await u.session(token);
    await platform.setUserCore(name, HERE);
    return { username: name, token, id: await usersRepository.getUserIdForUsername(name), path: '/' + name, delegationsPath: '/' + name + '/delegations' };
  }

  /** From now on the account is on the other core, as this core sees it. */
  async function moveThere (actor) {
    remote.add(actor.username);
    await platform.setUserCore(actor.username, THERE);
  }

  async function attachActive (controlled, delegate) {
    const inv = await coreRequest.post(controlled.delegationsPath + '/attach-request').set('Authorization', controlled.token).send({ delegateUsername: delegate.username });
    assert.strictEqual(inv.status, 201, JSON.stringify(inv.body));
    const acc = await coreRequest.post(delegate.delegationsPath + '/controlled/' + controlled.username + '/accept').set('Authorization', delegate.token).send({});
    assert.strictEqual(acc.status, 200, JSON.stringify(acc.body));
    return acc.body.delegation.relId;
  }

  async function storedAccesses (actor) {
    const accessesStorage = (await require('storage').getStorageLayer()).accesses;
    return await new Promise((resolve, reject) => accessesStorage.find({ id: actor.id, username: actor.username }, {}, null,
      (err, list) => (err != null ? reject(err) : resolve(list))));
  }
  async function markerToken (actor, kind) {
    return (await storedAccesses(actor)).find((a) => a.clientData?.delegation?.kind === kind)?.token;
  }
  async function markers (actor) {
    return (await storedAccesses(actor)).filter((a) => a.clientData?.delegation != null).map((a) => a.clientData.delegation.kind).sort();
  }
  async function anchorOf (controlled, relId) {
    return await delegation.store.findAnchorByRelId(mall, controlled.id, relId);
  }
  async function ageAnchor (controlled, relId, { stripId = false } = {}) {
    const anchor = await anchorOf(controlled, relId);
    const patch = { activatedAt: anchor.content.activatedAt - 3600 };
    if (stripId) patch.delegate = { username: anchor.content.delegate.username, hostSlug: anchor.content.delegate.hostSlug };
    await delegation.store.updateAnchorContent(mall, controlled.id, anchor, patch);
  }
  async function issueWithControl (controlled, controlToken) {
    return await coreRequest.post(controlled.delegationsPath + '/controlled-side/token').set('Authorization', controlToken).send({});
  }
  async function patOf (controlled, controlToken) {
    const res = await issueWithControl(controlled, controlToken);
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    return res.body.token;
  }
  /** A direct call to an account routed to the other core: routed back here for its time. */
  async function local (actor, call) {
    const moved = remote.has(actor.username);
    if (moved) await platform.setUserCore(actor.username, HERE);
    try { return await call(); } finally { if (moved) await platform.setUserCore(actor.username, THERE); }
  }
  async function listDelegates (actor) {
    const res = await local(actor, () => coreRequest.get(actor.delegationsPath + '/delegates').set('Authorization', actor.token));
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    return res.body.delegates;
  }
  async function eventsWith (actor, token) {
    return await local(actor, () => coreRequest.get(actor.path + '/events').set('Authorization', token));
  }
  const statusCalls = () => peerCalls.filter((c) => c.path.endsWith('/delegations/delegate-side/status'));

  // ------------------------------------------------------------ verification

  it('[DV2C1] delegate on the other core erased, the release lost, its name registered again there: the control token mints nothing, the delegate token is refused, the relationship is stale', async function () {
    const bob = await makeActor('dv2b');
    const alice = await makeActor('dv2a');
    const relId = await attachActive(bob, alice);
    const control = await markerToken(bob, 'control');
    await moveThere(alice);
    const pat = await patOf(bob, control);
    assert.strictEqual(statusCalls().length, 1, 'the delegate\'s core is asked');
    await ageAnchor(bob, relId);

    // Erased on its core, nothing reaching this one (the outbox row retired).
    await usersRepository.deleteOne(alice.id, alice.username);
    await makeActor(null, alice.username);
    await moveThere(alice);

    peerCalls = [];
    const res = await issueWithControl(bob, control);
    assert.strictEqual(res.status, 410, JSON.stringify(res.body));
    assert.strictEqual(res.body.error?.id, 'delegation-not-active');
    assert.deepStrictEqual(statusCalls().map((c) => c.status), [403], 'the new account refuses the notify credential');
    const used = await eventsWith(bob, pat);
    assert.strictEqual(used.body.error?.id, 'invalid-access-token', JSON.stringify(used.body));
    assert.deepStrictEqual(await markers(bob), []);
    assert.deepStrictEqual((await listDelegates(bob)).map((d) => d.status), ['stale']);
  });

  it('[DV2C2] the same, its name registered again on the controlled account\'s core: the same outcome through the local check', async function () {
    const bob = await makeActor('dv2b');
    const alice = await makeActor('dv2a');
    const relId = await attachActive(bob, alice);
    const control = await markerToken(bob, 'control');
    await moveThere(alice);
    const pat = await patOf(bob, control);
    await ageAnchor(bob, relId);

    await usersRepository.deleteOne(alice.id, alice.username);
    remote.delete(alice.username);
    await makeActor(null, alice.username);

    peerCalls = [];
    const res = await issueWithControl(bob, control);
    assert.strictEqual(res.status, 410, JSON.stringify(res.body));
    assert.strictEqual(statusCalls().length, 0, 'checked here, no peer call');
    const used = await eventsWith(bob, pat);
    assert.strictEqual(used.body.error?.id, 'invalid-access-token', JSON.stringify(used.body));
    assert.deepStrictEqual((await listDelegates(bob)).map((d) => d.status), ['stale']);
  });

  it('[DV2C3] a live relationship across cores with an anchor without the delegate\'s id: the token is issued, the id backfilled from the answer', async function () {
    const bob = await makeActor('dv2b');
    const alice = await makeActor('dv2a');
    const relId = await attachActive(bob, alice);
    const control = await markerToken(bob, 'control');
    await ageAnchor(bob, relId, { stripId: true });
    await moveThere(alice);
    await patOf(bob, control);
    assert.deepStrictEqual(statusCalls().map((c) => c.status), [200]);
    const anchor = await anchorOf(bob, relId);
    assert.strictEqual(anchor.content.delegate.userId, alice.id);
    assert.ok(typeof anchor.content.delegateVerifiedAt === 'number');
  });

  it('[DV2C4] what a core answers to the notify call for a name it does not host, and for a free name: never invalid-access-token', async function () {
    const bob = await makeActor('dv2b');
    const alice = await makeActor('dv2a');
    await attachActive(bob, alice);
    const notify = await markerToken(alice, 'notify');
    await platform.setUserCore(alice.username, THERE);
    const elsewhere = await coreRequest.post(alice.delegationsPath + '/delegate-side/status').set('Authorization', notify).send({});
    await platform.setUserCore(alice.username, HERE);
    assert.strictEqual(elsewhere.status, 421, JSON.stringify(elsewhere.body));
    assert.strictEqual(elsewhere.body.error?.id, 'wrong-core');
    const free = 'dv2f-' + cuid().slice(-8);
    const unknown = await coreRequest.post('/' + free + '/delegations/delegate-side/status').set('Authorization', notify).send({});
    // A free name never reaches the call (the platform says it is free
    // first); were it asked, the answer reads "unknown", never "gone".
    assert.strictEqual(unknown.status, 404, JSON.stringify(unknown.body));
    assert.strictEqual(unknown.body.error?.id, 'unknown-resource');
  });

  it('[DVF06] an answer that settles nothing (404, 421, 500, timeout, unreachable, 403 forbidden): the token is issued, the relationship stays active', async function () {
    const bob = await makeActor('dv2b');
    const alice = await makeActor('dv2a');
    const relId = await attachActive(bob, alice);
    const control = await markerToken(bob, 'control');
    await ageAnchor(bob, relId);
    await moveThere(alice);
    const modes = [
      { status: 404, body: { error: { id: 'unknown-resource' } } },
      { status: 421, body: { error: { id: 'wrong-core' } } },
      { status: 500, body: null },
      { status: 403, body: { error: { id: 'forbidden' } } },
      'timeout',
      'down',
    ];
    for (const mode of modes) {
      peerMode = mode;
      const res = await issueWithControl(bob, control);
      assert.strictEqual(res.status, 200, JSON.stringify(mode) + ' ' + JSON.stringify(res.body));
      const anchor = await anchorOf(bob, relId);
      assert.strictEqual(anchor.content.status, 'active', JSON.stringify(mode));
    }
    assert.strictEqual(statusCalls().length, modes.length);
  });

  it('[DV2C5] the controlled account on the other core is suspended (auto-deletion grace): the delegate\'s token request is refused there, its record stays active, nothing is retired', async function () {
    const bob = await makeActor('dv2b');
    const alice = await makeActor('dv2a');
    const relId = await attachActive(bob, alice);
    await ageAnchor(bob, relId);
    await moveThere(bob);
    const { createAutoDeletionState } = require('business/src/autoDeletion/state.ts');
    const cache = require('cache').default;
    const { withInjectedConfig } = require('test-helpers');
    const state = createAutoDeletionState(require('storages').userAccountStorage);
    const t0 = Math.floor(Date.now() / 1000);
    const DAY = 24 * 3600;
    await state.setSetting(bob.id, { mode: 'inactivity', inactivityDays: 100, action: 'delete', updatedAt: t0 }, 'test');
    await state.saveBookkeeping(bob.id, null, {
      appliedPolicy: { source: 'user', mode: 'inactivity', inactivityDays: 100 },
      policyAppliedAt: t0 - 200 * DAY,
      lastActivity: { personal: null, app: null, delegate: null, max: null, by: null },
      deadline: t0 - DAY,
      deleteAt: t0 - DAY,
      deadlineReason: 'inactivity',
      firstNoticeAt: t0 - 60 * DAY,
      reminders: { deadlineDay: Math.floor((t0 - DAY) / DAY), sent: [] },
      suspended: { at: t0 - DAY, eraseAt: t0 + 29 * DAY, notifiedAt: t0 - DAY },
    });
    cache.unsetUserData(bob.id);
    await withInjectedConfig({ account: { autoDeletion: { suspension: { graceDays: 30 } } } }, async () => {
      const res = await coreRequest.post(alice.delegationsPath + '/controlled/' + bob.username + '/token').set('Authorization', alice.token).send({});
      assert.strictEqual(res.status, 503, JSON.stringify(res.body));
      assert.deepStrictEqual(peerCalls.filter((c) => c.path.endsWith('/controlled-side/token')).map((c) => c.status), [403]);
    });
    assert.strictEqual((await delegation.store.findMirrorByRelId(mall, alice.id, relId)).content.status, 'active');
    // The lock lifted: the owner's list checks the relationship and keeps it.
    cache.unsetUserData(bob.id);
    await delegation.store.updateAnchorContent(mall, bob.id, await anchorOf(bob, relId), { delegateVerifiedAt: 1 });
    await listDelegates(bob);
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.strictEqual((await anchorOf(bob, relId)).content.status, 'active');
    assert.deepStrictEqual(await markers(bob), ['control']);
  });

  // ------------------------------------------------------------ outbox

  async function outboxRows (deletedUserId) {
    const outbox = await require('business/src/auth/deletionNotices.ts').getDeletionNoticesLocal();
    return (await outbox.listDue(Date.now() + 365 * 24 * 3600 * 1000, 1000)).filter((r) => r.deletedUserId === deletedUserId);
  }
  async function runOutboxPass () {
    const outbox = await require('business/src/auth/deletionNotices.ts').getDeletionNoticesLocal();
    const at = Date.now() + 2 * 3600 * 1000;
    return await cmc.retryQueue.runDeletionOutboxPass({ outbox, deps: { dispatchDeps: { fetch: peerFetch }, now: () => at } });
  }
  async function deleteAccount (actor) {
    const res = await coreRequest.delete('/users/' + actor.username).set('Authorization', adminKey);
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
  }

  it('[DRO01] a deleted delegate\'s release that cannot reach the other core is queued, then delivered by the outbox pass: the relationship is gone there, the row deleted', async function () {
    const bob = await makeActor('dv2b');
    const alice = await makeActor('dv2a');
    const relId = await attachActive(bob, alice);
    const control = await markerToken(bob, 'control');
    const pat = await patOf(bob, control);
    await moveThere(bob);

    peerMode = 'down';
    await deleteAccount(alice);
    const rows = await outboxRows(alice.id);
    assert.deepStrictEqual(rows.map((r) => r.path), ['delegations/controlled-side/release']);
    assert.ok(rows[0].apiEndpoint.includes(control), 'the row holds the control endpoint (sealed at rest by the store)');
    assert.ok(await anchorOf(bob, relId), 'nothing reached the controlled account yet');

    peerMode = 'deliver';
    peerCalls = [];
    const pass = await runOutboxPass();
    assert.ok(pass.succeeded >= 1, JSON.stringify(pass));
    assert.ok(peerCalls.some((c) => c.path === bob.path + '/delegations/controlled-side/release' && c.status === 200), JSON.stringify(peerCalls));
    assert.deepStrictEqual(await outboxRows(alice.id), []);
    assert.strictEqual(await anchorOf(bob, relId), null);
    assert.deepStrictEqual(await markers(bob), []);
    const used = await eventsWith(bob, pat);
    assert.strictEqual(used.body.error?.id, 'invalid-access-token');
  });

  it('[DRO02] an answer that the credential is already gone (403 invalid-access-token) or another 4xx (410): nothing queued', async function () {
    for (const mode of [{ status: 403, body: { error: { id: 'invalid-access-token' } } }, { status: 410, body: { error: { id: 'delegation-not-active' } } }]) {
      const bob = await makeActor('dv2b');
      const alice = await makeActor('dv2a');
      await attachActive(bob, alice);
      await moveThere(bob);
      peerMode = mode;
      await deleteAccount(alice);
      assert.ok(peerCalls.some((c) => c.path.endsWith('/controlled-side/release')), JSON.stringify(peerCalls));
      assert.deepStrictEqual(await outboxRows(alice.id), [], JSON.stringify(mode));
    }
  });

  it('[DRO05] the retry loop disabled (cmc.retryLoop.enabled false): a delivery that does not get through is not queued', async function () {
    const bob = await makeActor('dv2b');
    const alice = await makeActor('dv2a');
    await attachActive(bob, alice);
    await moveThere(bob);
    peerMode = 'down';
    const restore = injectTestConfigSnapshot({ cmc: { retryLoop: { enabled: false } } });
    try {
      await deleteAccount(alice);
    } finally {
      restore();
    }
    assert.ok(peerCalls.some((c) => c.path.endsWith('/controlled-side/release')), JSON.stringify(peerCalls));
    assert.deepStrictEqual(await outboxRows(alice.id), []);
  });

  it('[DRO03] a deleted controlled account whose delegate\'s core is unreachable: the detach notice is queued, then delivered: the delegate no longer holds the relationship', async function () {
    const carol = await makeActor('dv2c');
    const erin = await makeActor('dv2e');
    const relId = await attachActive(carol, erin);
    await moveThere(erin);
    peerMode = 'down';
    await deleteAccount(carol);
    const rows = await outboxRows(carol.id);
    assert.deepStrictEqual(rows.map((r) => r.path), ['delegations/controlled-side/detach-notify']);
    assert.ok(await delegation.store.findMirrorByRelId(mall, erin.id, relId), 'the delegate still holds it');

    peerMode = 'deliver';
    await runOutboxPass();
    assert.deepStrictEqual(await outboxRows(carol.id), []);
    assert.strictEqual(await delegation.store.findMirrorByRelId(mall, erin.id, relId), null);
    assert.deepStrictEqual(await markers(erin), [], 'its notify access is gone too');
  });

  it('[DRO04] a deleted delegate\'s pending invite on an unreachable core: the refusal is queued, then delivered: the request is withdrawn there', async function () {
    const bob = await makeActor('dv2b');
    const frank = await makeActor('dv2f');
    const inv = await coreRequest.post(bob.delegationsPath + '/attach-request').set('Authorization', bob.token).send({ delegateUsername: frank.username });
    assert.strictEqual(inv.status, 201, JSON.stringify(inv.body));
    await moveThere(bob);
    peerMode = 'down';
    await deleteAccount(frank);
    const rows = await outboxRows(frank.id);
    assert.deepStrictEqual(rows.map((r) => r.path), ['delegations/controlled-side/refuse-response']);
    assert.strictEqual((await listDelegates(bob)).length, 1);

    peerMode = 'deliver';
    await runOutboxPass();
    assert.deepStrictEqual(await outboxRows(frank.id), []);
    assert.deepStrictEqual(await listDelegates(bob), []);
    assert.deepStrictEqual(await markers(bob), [], 'the invite capability is gone');
  });
});
