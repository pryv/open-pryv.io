/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * [DUCX] an account created on another core that its delegate could not
 * record is undone through the control access the creation answered.
 *
 * One process plays both cores. This core sends as core A (multi-core,
 * `core.id` A); the creation call to core B's URL is captured and delivered to
 * this same process's real routes acting as core B, and so is the undo call,
 * which goes through the peer transport (its URL is the control endpoint of
 * the created account). The delegate's record of the account cannot be
 * written (its mirror writes fail), as on a core whose storage fails.
 *
 * Sequential: it moves core identity, shared state.
 */

/* global initTests, initCore, coreRequest, getNewFixture, assert, cuid */

const { getConfig, getLogger } = require('@pryv/boiler');
const { injectTestConfigSnapshot, withInjectedConfig } = require('test-helpers');
const { platform } = require('platform');
const { setPeerTransportForTests, getPeerTransportForTests } = require('business/src/outbound/peerFetch.ts');

const DOMAIN = 'test-undo-creation-2core.pryv.li';
const CORE_A = 'ducx-core-a';
const CORE_B = 'ducx-core-b';
const CORE_B_URL = 'https://' + CORE_B + '.' + DOMAIN + '/';
const UNDO_PATH = '/delegations/controlled-side/undo-creation';

describe('[DUCX] undo of an account created on another core', function () {
  this.timeout(60_000);

  let config, fixtures, usersRepository, events, originalCreate;
  let savedCore, restoreDomain, realFetch, savedTransport, savedPlatformData;
  let peerCalls; // every call through the peer transport: { url, path, authorization, body, status }
  let peerMode; // 'deliver' | 'refuse' | 'lose-first-answer' | 'down'
  const created = [];

  function platformDB () { return require('storages').platformDB; }

  async function resetPlatformRegistry () {
    const all = await platformDB().exportAll();
    savedPlatformData = all.filter(e => e.username != null);
    await platformDB().clearAll();
    if (savedPlatformData.length > 0) await platformDB().importAll(savedPlatformData);
  }

  /** A captured call delivered to this process's routes, acting as core B. */
  async function asCoreB (path, headers, body) {
    const savedUrl = config.get('core:url');
    config.set('core:url', CORE_B_URL);
    try {
      let req = coreRequest.post(path);
      for (const [k, v] of Object.entries(headers ?? {})) req = req.set(k, v);
      return await req.send(body);
    } finally {
      config.set('core:url', savedUrl);
    }
  }

  /** The path of a peer call on this process: `/<username>/…` whatever form the endpoint has. */
  function routePath (url) {
    const u = new URL(url);
    const first = u.pathname.split('/')[1];
    return first === 'delegations' ? '/' + u.hostname.split('.')[0] + u.pathname : u.pathname;
  }

  async function peerTransport (url, init) {
    const path = routePath(url);
    const call = { url: String(url), path, authorization: init?.headers?.authorization, body: init?.body != null ? JSON.parse(init.body) : null, status: null };
    peerCalls.push(call);
    if (peerMode === 'down') throw Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
    if (peerMode === 'refuse') {
      call.status = 403;
      return { ok: false, status: 403, headers: { get: () => null }, json: async () => ({ error: { id: 'forbidden', message: 'refused' } }) };
    }
    const res = await asCoreB(path, { authorization: call.authorization, 'content-type': 'application/json' }, call.body);
    call.status = res.status;
    if (peerMode === 'lose-first-answer' && peerCalls.length === 1) {
      throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
    }
    return { ok: res.status >= 200 && res.status < 300, status: res.status, headers: { get: () => null }, json: async () => res.body };
  }

  before(async function () {
    await initTests();
    await initCore();
    config = await getConfig();
    usersRepository = await require('business/src/users/index.ts').getUsersRepository();

    savedCore = { isSingleCore: config.get('core:isSingleCore'), url: config.get('core:url'), id: config.get('core:id') };
    await resetPlatformRegistry();
    config.set('core:isSingleCore', false);
    config.set('core:id', CORE_A);
    config.set('core:url', null);
    restoreDomain = injectTestConfigSnapshot({ dns: { domain: DOMAIN }, cluster: { peerKey: '', peerAuth: 'adminKey' } });
    await platform.registerSelf();
    await platformDB().setCoreInfo(CORE_B, { id: CORE_B, ip: null, ipv6: null, cname: null, hosting: 'ducx-hosting-b', available: true });
    await platform._refreshCoreUrlCache();
    // Registered after the identity change: the methods read core.id once.
    await require('api-server/src/methods/delegations.ts').default(global.app.api);
    fixtures = getNewFixture();

    realFetch = global.fetch;
    global.fetch = async function (url, options) {
      if (String(url).startsWith(CORE_B_URL)) {
        const res = await asCoreB(new URL(String(url)).pathname, options.headers, options.body);
        return { ok: res.status >= 200 && res.status < 300, status: res.status, json: async () => res.body };
      }
      return realFetch(url, options);
    };
    savedTransport = getPeerTransportForTests();
    setPeerTransportForTests(peerTransport);
    events = (await require('mall').getMall()).events;
    originalCreate = events.create;
  });

  after(async function () {
    events.create = originalCreate;
    setPeerTransportForTests(savedTransport);
    if (realFetch != null) global.fetch = realFetch;
    for (const username of created) {
      try {
        const id = await usersRepository.getUserIdForUsername(username);
        if (id != null) await usersRepository.deleteOne(id, username);
      } catch (_e) { /* best-effort */ }
    }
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

  afterEach(function () {
    events.create = originalCreate;
  });

  async function makeParent () {
    const username = 'ducxp-' + cuid().slice(-8);
    const token = cuid();
    const u = await fixtures.user(username);
    await u.access({ token, type: 'personal' });
    await u.session(token);
    return { username, token, id: await usersRepository.getUserIdForUsername(username), delegationsPath: '/' + username + '/delegations' };
  }

  /** Every write of `userId`'s record of a controlled account fails. */
  function failMirrorWrites (userId) {
    events.create = async function (uid, params, ...rest) {
      if (uid === userId && params?.type === require('delegation').ET_MIRROR) throw new Error('storage write failed');
      return originalCreate.call(this, uid, params, ...rest);
    };
  }

  async function createOnCoreB (parent) {
    const username = 'ducxk-' + cuid().slice(-8);
    created.push(username);
    failMirrorWrites(parent.id);
    const res = await coreRequest.post(parent.delegationsPath + '/controlled').set('Authorization', parent.token).send({ username, core: CORE_B });
    events.create = originalCreate;
    return { username, res };
  }

  async function notifyAccessesOf (parent) {
    const accesses = await coreRequest.get('/' + parent.username + '/accesses').set('Authorization', parent.token);
    assert.strictEqual(accesses.status, 200, JSON.stringify(accesses.body));
    return (accesses.body.accesses || []).filter((a) => a.clientData?.delegation?.kind === 'notify');
  }

  const undoCalls = () => peerCalls.filter((c) => c.path.endsWith(UNDO_PATH));

  it('[DUCX1] core A posts controlled-side/undo-creation with the control access: the account and its platform row are gone, no notify access left, 502 "not kept", the creation not counted', async function () {
    const parent = await makeParent();
    await withInjectedConfig({ delegation: { accountCreation: { maxPerDay: 1 } } }, async () => {
      const { username, res } = await createOnCoreB(parent);
      await assertUndone(parent, username, res);
      // The account is gone: its creation gives its count back.
      const nextName = 'ducxk-' + cuid().slice(-8);
      created.push(nextName);
      const next = await coreRequest.post(parent.delegationsPath + '/controlled').set('Authorization', parent.token).send({ username: nextName, core: CORE_B });
      assert.strictEqual(next.status, 201, JSON.stringify(next.body));
    });
  });

  async function assertUndone (parent, username, res) {
    assert.strictEqual(res.status, 502, JSON.stringify(res.body));
    assert.strictEqual(res.body.error?.id, 'delegation-creation-failed');
    assert.match(res.body.error.message, /not kept/);
    const calls = undoCalls();
    assert.strictEqual(calls.length, 1);
    assert.strictEqual(calls[0].status, 200);
    assert.ok(calls[0].path.startsWith('/' + username + '/'), calls[0].path);
    assert.strictEqual(calls[0].body.relId != null, true);
    assert.notStrictEqual(calls[0].authorization, config.get('auth:adminAccessKey'), 'the control access, not a core credential');
    assert.ok(await usersRepository.getUserIdForUsername(username) == null, 'the account is gone');
    assert.strictEqual(await platform.getUserCore(username), null, 'its platform row too');
    assert.deepStrictEqual(await notifyAccessesOf(parent), [], 'no notify access left');
    // Written by the account's core (core B, played by this process).
    const ledger = require('business/src/erasureLedger/index.ts');
    const rows = await ledger.lookupErasureRecords(platform, ledger.ledgerKey(config), { username });
    assert.deepStrictEqual(rows.map((r) => r.trigger), ['creation-undone'], 'the erasure ledger records the undo');
  }

  it('[DUCX2] core B refuses (403): no retry, the account and the notify access kept, 502 "could not record it", the creation counted', async function () {
    const parent = await makeParent();
    await withInjectedConfig({ delegation: { accountCreation: { maxPerDay: 1 } } }, async () => {
      peerMode = 'refuse';
      const { username, res } = await createOnCoreB(parent);
      assert.strictEqual(res.status, 502, JSON.stringify(res.body));
      assert.match(res.body.error.message, /could not record it/);
      assert.strictEqual(undoCalls().length, 1, 'a refusal is final');
      assert.ok(await usersRepository.getUserIdForUsername(username) != null, 'the account is kept');
      assert.strictEqual((await notifyAccessesOf(parent)).length, 1, 'the notify access its relationship names is kept');
      // The account exists: its creation keeps its count against the daily limit.
      peerMode = 'deliver';
      const next = await coreRequest.post(parent.delegationsPath + '/controlled').set('Authorization', parent.token).send({ username: 'ducxk-' + cuid().slice(-8), core: CORE_B });
      assert.strictEqual(next.status, 429, JSON.stringify(next.body));
      assert.strictEqual(next.body.error?.id, 'delegation-too-many-accounts-created');
    });
  });

  it('[DUCX3] the first answer lost: the retry is refused, the name read free, "not kept"; core B down for every attempt: kept, one warning without the endpoint nor a token', async function () {
    const parent = await makeParent();
    peerMode = 'lose-first-answer';
    const lost = await createOnCoreB(parent);
    assert.strictEqual(lost.res.status, 502, JSON.stringify(lost.res.body));
    assert.match(lost.res.body.error.message, /not kept/);
    const calls = undoCalls();
    assert.strictEqual(calls.length, 2, 'retried once');
    assert.strictEqual(calls[0].status, 200, 'the first call did it');
    assert.notStrictEqual(calls[1].status, 200);
    assert.ok(await usersRepository.getUserIdForUsername(lost.username) == null);

    peerCalls = [];
    peerMode = 'down';
    const loggerProto = Object.getPrototypeOf(getLogger('methods:delegations'));
    const warn = loggerProto.warn;
    const warned = [];
    loggerProto.warn = function (message, ...rest) { warned.push(JSON.stringify([message, ...rest])); return warn.call(this, message, ...rest); };
    let down;
    try {
      down = await createOnCoreB(parent);
    } finally {
      loggerProto.warn = warn;
    }
    assert.strictEqual(down.res.status, 502, JSON.stringify(down.res.body));
    assert.match(down.res.body.error.message, /could not record it/);
    assert.strictEqual(undoCalls().length, 3, 'three attempts');
    assert.ok(await usersRepository.getUserIdForUsername(down.username) != null, 'the account is kept');
    const stays = warned.filter((w) => w.includes('not confirmed removed'));
    assert.strictEqual(stays.length, 1, warned.join('\n'));
    const controlToken = undoCalls()[0].authorization;
    assert.ok(controlToken.length > 0);
    assert.ok(!stays[0].includes(controlToken), 'no token in the warning');
    assert.ok(!stays[0].includes(new URL(undoCalls()[0].url).pathname), 'no endpoint in the warning');
    assert.ok(stays[0].includes(down.username), 'it names the account');
  });

  it('[DUCX4] the first answer lost and the name lookup failing: not read as gone, "could not record it", the creation counted', async function () {
    const parent = await makeParent();
    const getUserCore = platform.getUserCore;
    let lookups = 0;
    platform.getUserCore = async function (name, ...rest) {
      // Only the lookup that follows the undo calls (none in flight: core B's own reads pass).
      if (undoCalls().length > 0 && undoCalls().every((c) => c.status != null) && String(name).startsWith('ducxk-')) {
        lookups++;
        throw new Error('platform read failed');
      }
      return getUserCore.call(this, name, ...rest);
    };
    await withInjectedConfig({ delegation: { accountCreation: { maxPerDay: 1 } } }, async () => {
      let lost;
      try {
        peerMode = 'lose-first-answer';
        lost = await createOnCoreB(parent);
      } finally {
        platform.getUserCore = getUserCore;
      }
      assert.ok(lookups > 0, 'premise: the name lookup was asked and failed');
      assert.strictEqual(lost.res.status, 502, JSON.stringify(lost.res.body));
      assert.match(lost.res.body.error.message, /could not record it/);
      assert.strictEqual(undoCalls()[0].status, 200, 'premise: the first call did it');
      peerMode = 'deliver';
      const next = await coreRequest.post(parent.delegationsPath + '/controlled').set('Authorization', parent.token).send({ username: 'ducxk-' + cuid().slice(-8), core: CORE_B });
      assert.strictEqual(next.status, 429, JSON.stringify(next.body));
    });
  });
});
