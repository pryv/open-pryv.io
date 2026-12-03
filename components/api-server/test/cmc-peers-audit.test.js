/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * `bin/admin.js cmc audit-peers` (methods/helpers/cmcPeersAudit.ts): the
 * consent relationships whose counterparty does not verify against the host it
 * names, and those outside `cmc.allowedPeerHosts`.
 *
 * On relationship accesses made by a handshake (local accounts) and seeded as
 * earlier releases left them, read from the storage in use; every remote host
 * is answered by the peer transport seam, its calls counted.
 */

/* global initTests, initCore, coreRequest, getNewFixture, assert, cuid */

const { buildFetchShim } = require('./cmc-fetch-shim.cjs');
const { setPeerTransportForTests, getPeerTransportForTests } = require('business/src/outbound/peerFetch.ts');
const { resetPeerIdentityCacheForTests } = require('business/src/outbound/peerIdentity.ts');

const APP = 'practice';
const APP_ROOT = ':_cmc:apps:' + APP;
const REMOTE = 'cmap-remote.example.com';
const DOWN = 'cmap-down.example.com';

function sleep (ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

async function pollUntil (label, fn, timeoutMs = 20_000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const v = await fn();
    if (v != null && v !== false) return v;
    await sleep(100);
  }
  throw new Error('poll timeout: ' + label);
}

describe('[CMAP] cmc audit-peers', function () {
  this.timeout(120_000);

  let fixtures, originalFetch, previousTransport, platformHost, localApi;
  let mall, storageLayer;
  let audit, verifierModule, createPeerHostPolicy;
  const calls = [];

  before(async function () {
    await initTests();
    await initCore();
    const config = await require('@pryv/boiler').getConfig();
    audit = require('api-server/src/methods/helpers/cmcPeersAudit.ts');
    verifierModule = require('api-server/src/methods/helpers/cmcCounterpartyVerifier.ts');
    ({ createPeerHostPolicy } = require('business/src/outbound/peerAllowList.ts'));
    platformHost = require('api-server/src/methods/helpers/selfIdentityHost.ts').selfIdentityHost(config);
    localApi = config.get('service:api');
    resetPeerIdentityCacheForTests();
    originalFetch = globalThis.fetch;
    const shim = buildFetchShim(originalFetch, global.coreServer);
    globalThis.fetch = shim;
    previousTransport = getPeerTransportForTests();
    setPeerTransportForTests(async (rawUrl, init) => {
      const u = new URL(rawUrl);
      if (!u.hostname.endsWith('.example.com')) return await shim(rawUrl, init);
      calls.push({ host: u.host, method: (init?.method ?? 'GET').toUpperCase(), path: u.pathname, authorization: init?.headers?.authorization });
      if (u.host === REMOTE && u.pathname === '/reg/service/info') {
        return new Response(JSON.stringify({ api: 'https://' + REMOTE + '/{username}/' }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (u.host === DOWN || u.host === 'reg.' + DOWN) throw new Error('ECONNREFUSED (simulated)');
      return new Response('{}', { status: 404 });
    });
    mall = await require('api-server/src/methods/helpers/cmcMall.ts').buildMallForCmc();
    storageLayer = await require('storage').getStorageLayer();
    fixtures = getNewFixture();
  });

  after(async function () {
    setPeerTransportForTests(previousTransport);
    resetPeerIdentityCacheForTests();
    if (originalFetch != null) globalThis.fetch = originalFetch;
    if (fixtures != null) { try { await fixtures.clean(); } catch (_e) { /* best-effort */ } }
  });

  beforeEach(function () {
    calls.length = 0;
    resetPeerIdentityCacheForTests();
  });

  async function makeActor (prefix) {
    const username = prefix + cuid().slice(-8).toLowerCase();
    const token = cuid();
    const u = await fixtures.user(username);
    await u.access({ token, type: 'personal' });
    await u.session(token);
    return { id: u.attrs.id, username, token, streamsPath: '/' + username + '/streams', eventsPath: '/' + username + '/events', accessesPath: '/' + username + '/accesses' };
  }

  /** A relationship access as `counterparty` was recorded. */
  async function seed (actor, counterparty, { role = 'counterparty', peerEndpoints } = {}) {
    return await mall.accesses.create(actor.id, {
      type: 'shared',
      name: 'cmap-' + cuid().slice(-10),
      permissions: [{ streamId: ':_cmc:inbox', level: 'create-only' }],
      clientData: { cmc: { role, appCode: APP, scopeStreamId: APP_ROOT + ':cmap', counterparty } },
      ...(peerEndpoints != null ? { peerEndpoints } : {}),
    });
  }

  function policyOf (allowedPeerHosts) {
    return createPeerHostPolicy({ settings: () => ({ allowedPeerHosts, localHost: platformHost, trustedPeers: [], allowInsecure: false, isPlatformHost: () => false }) });
  }

  async function run (actors, { list = null, ...options } = {}) {
    const users = Object.fromEntries(actors.map((a) => [a.username, a.id]));
    return await audit.auditPeers({
      accounts: audit.storedAccounts(storageLayer.accesses, users),
      verify: verifierModule.cmcCounterpartyVerifier(),
      policy: policyOf(list),
      settings: verifierModule.cmcVerifierSettings(),
      ...options,
    });
  }

  const localEndpoint = (username) => localApi.replace('{username}', username);

  it('[CMAP1] accounts of this platform related to one another: verified, no call, no finding', async function () {
    const bob = await makeActor('cmapbob');
    const patient = await makeActor('cmappat');
    const post = async (actor, path, body) => {
      const res = await coreRequest.post(path).set('Authorization', actor.token).send(body);
      assert.strictEqual(res.status, 201, JSON.stringify(res.body));
      return res.body;
    };
    for (const a of [bob, patient]) await post(a, a.streamsPath, { id: APP_ROOT, parentId: ':_cmc:apps', name: APP });
    await post(patient, patient.streamsPath, { id: 'vitals', name: 'Vitals' });
    await post(bob, bob.streamsPath, { id: APP_ROOT + ':cmap1', parentId: APP_ROOT, name: 'cmap1' });
    const req = await post(bob, bob.eventsPath, {
      streamIds: [APP_ROOT + ':cmap1'],
      type: 'consent/request-cmc',
      content: {
        to: null,
        capabilityRequested: true,
        request: { title: { en: 't' }, description: { en: 'd' }, consent: { en: 'c' }, permissions: [{ streamId: 'vitals', level: 'read' }], features: { chat: false } },
        requesterMeta: { username: bob.username, appId: APP },
      },
    });
    await post(patient, patient.eventsPath, { streamIds: [APP_ROOT], type: 'consent/accept-cmc', content: { capabilityUrl: req.event.content.capabilityUrl, accessName: 'cmap-grant' } });
    await pollUntil('paired', async () => (await mall.accesses.get(patient.id, {})).some((a) => typeof a.clientData?.cmc?.counterparty?.apiEndpoint === 'string'));
    calls.length = 0;
    const { rows, summary } = await run([bob, patient]);
    assert.strictEqual(summary.accounts, 2);
    assert.strictEqual(summary.relationships, 2, JSON.stringify(rows));
    for (const row of rows) {
      assert.deepStrictEqual([row.verdict, row.via, row.recorded, row.role], ['verified', 'local', 'checked', 'counterparty'], JSON.stringify(row));
      assert.strictEqual(row.counterparty.host, platformHost);
    }
    assert.deepStrictEqual(rows.filter(audit.isFinding), []);
    assert.strictEqual(audit.exitCodeOf(summary), 0);
    assert.deepStrictEqual(calls, [], 'no call to any other platform');
    assert.deepStrictEqual(summary.hosts, [{ host: platformHost, relationships: 2, verdicts: { verified: 2 } }]);
  });

  it('[CMAP2] a relationship as a spoofed handshake left it (an account of this platform on another host\'s endpoint): unverified, recorded before the check; a remote account on another\'s endpoint too', async function () {
    const eve = await makeActor('cmapeve');
    await seed(eve, { username: 'cmapbobby', host: platformHost, apiEndpoint: 'https://cmap-evil.example.com/bobby/' });
    await seed(eve, { username: 'cmapcarol', host: REMOTE, apiEndpoint: 'https://' + REMOTE + '/cmapother/' });
    await seed(eve, { username: 'cmapdave1', host: REMOTE, apiEndpoint: 'https://' + REMOTE + '/cmapdave1/' }, { role: 'member' });
    await seed(eve, { username: 'cmapbadhost', host: 'not a host', apiEndpoint: 'https://' + REMOTE + '/x/' });
    await seed(eve, { username: 'cmapquery', host: REMOTE, apiEndpoint: 'https://' + REMOTE + '/cmapquery/?auth=cmapsecret' });
    const { rows, summary } = await run([eve]);
    const of = (name) => rows.find((r) => r.counterparty.username === name);
    assert.deepStrictEqual([of('cmapbobby').verdict, of('cmapbobby').cause, of('cmapbobby').recorded], ['unverified', 'endpoint-mismatch', 'before-check']);
    assert.strictEqual(of('cmapbobby').endpoint, 'https://cmap-evil.example.com/bobby');
    assert.deepStrictEqual([of('cmapcarol').verdict, of('cmapcarol').cause], ['unverified', 'endpoint-mismatch']);
    assert.deepStrictEqual([of('cmapdave1').verdict, of('cmapdave1').via, of('cmapdave1').role], ['verified', 'service-info', 'member']);
    assert.deepStrictEqual([of('cmapbadhost').verdict, of('cmapbadhost').cause, of('cmapbadhost').counterparty.host], ['unverified', 'invalid-claim', 'not?a?host']);
    assert.deepStrictEqual([of('cmapquery').verdict, of('cmapquery').cause, of('cmapquery').endpoint], ['unverified', 'invalid-claim', '(unusable)']);
    assert.strictEqual(summary.unverified, 4);
    assert.strictEqual(audit.exitCodeOf(summary), 3);
    // Service information only, without credentials, once per host.
    assert.deepStrictEqual(calls, [{ host: REMOTE, method: 'GET', path: '/reg/service/info', authorization: undefined }]);
  });

  it('[CMAP3] no token in the output: neither the sealed endpoints nor userinfo left in an earlier record; peer strings are cut and made printable', async function () {
    const ann = await makeActor('cmapann');
    const secret = 'cmaptok' + cuid();
    const sealed = 'cmapsealed' + cuid();
    const seeded = await seed(ann, { username: 'cmapfay', host: REMOTE, apiEndpoint: 'https://' + secret + '@' + REMOTE + '/cmapfay/' }, { peerEndpoints: { counterparty: 'https://' + sealed + '@' + REMOTE + '/cmapfay/' } });
    await seed(ann, { username: 'cmap\u001b[31m\u202e' + 'x'.repeat(400), host: 'h\nost.example.com', apiEndpoint: 'https://' + secret + '@evil.example.com/' });
    const { rows, summary } = await run([ann]);
    assert.strictEqual(rows.length, 2);
    const printed = JSON.stringify(rows) + JSON.stringify(summary) + rows.map(audit.rowLine).join('\n') + JSON.stringify(audit.trailResultOf(summary));
    for (const token of [secret, sealed, seeded.token]) assert.strictEqual(printed.includes(token), false, 'a token is in the output');
    const odd = rows.find((r) => r.counterparty.username !== 'cmapfay');
    assert.strictEqual(odd.counterparty.username.length, 256);
    assert.match(odd.counterparty.username, /^cmap\?\[31m\?x+$/);
    assert.strictEqual(odd.counterparty.host, 'h?ost.example.com');
    assert.strictEqual(/[\s\p{C}]/u.test(audit.rowLine(odd).replace(/ {2}| \(/g, '')), false, audit.rowLine(odd));
    const fay = rows.find((r) => r.counterparty.username === 'cmapfay');
    assert.deepStrictEqual([fay.verdict, fay.endpoint], ['verified', 'https://' + REMOTE + '/cmapfay']);
    // What the trail keeps: numbers.
    for (const v of Object.values(audit.trailResultOf(summary))) assert.strictEqual(typeof v, 'number');
  });

  it('[CMAP4] outside the list: not-allowed, its host is not called', async function () {
    const kim = await makeActor('cmapkim');
    await seed(kim, { username: 'cmapgus11', host: REMOTE, apiEndpoint: 'https://' + REMOTE + '/cmapgus11/' });
    await seed(kim, { username: 'cmaphal11', host: platformHost, apiEndpoint: localEndpoint('cmaphal11') });
    const closed = await run([kim], { list: ['other.example.com'] });
    assert.deepStrictEqual(closed.rows.map((r) => [r.counterparty.username, r.verdict]).sort(), [['cmapgus11', 'not-allowed'], ['cmaphal11', 'verified']]);
    assert.strictEqual(audit.exitCodeOf(closed.summary), 3);
    assert.deepStrictEqual(calls, []);
    const listed = await run([kim], { list: [REMOTE] });
    assert.deepStrictEqual(listed.rows.map((r) => r.verdict), ['verified', 'verified']);
  });

  it('[CMAP5] an unreachable host is called once; offline and past the host budget nothing is', async function () {
    const lou = await makeActor('cmaplou');
    for (const name of ['cmapida11', 'cmapjan11']) await seed(lou, { username: name, host: DOWN, apiEndpoint: 'https://' + DOWN + '/' + name + '/' });
    const down = await run([lou]);
    assert.deepStrictEqual(down.rows.map((r) => r.verdict), ['unreachable', 'unreachable']);
    assert.deepStrictEqual(calls.map((c) => c.host), [DOWN, 'reg.' + DOWN], 'one lookup (its two well-known URLs)');
    assert.strictEqual(down.summary.hostsLookedUp, 1);
    assert.strictEqual(audit.exitCodeOf(down.summary), 4);

    await seed(lou, { username: 'cmapken11', host: REMOTE, apiEndpoint: 'https://' + REMOTE + '/cmapken11/' });
    await seed(lou, { username: 'cmaplea11', host: platformHost, apiEndpoint: 'https://cmap-evil.example.com/' });
    calls.length = 0;
    resetPeerIdentityCacheForTests();
    const offline = await run([lou], { offline: true });
    assert.deepStrictEqual(offline.rows.map((r) => [r.counterparty.username, r.verdict]).sort(), [
      ['cmapida11', 'not-checked'], ['cmapjan11', 'not-checked'], ['cmapken11', 'not-checked'], ['cmaplea11', 'unverified'],
    ]);
    assert.deepStrictEqual(calls, []);
    const budget = await run([lou], { maxHosts: 1 });
    assert.strictEqual(budget.summary.hostsLookedUp, 1);
    assert.strictEqual(new Set(calls.map((c) => c.host.replace('reg.', ''))).size, 1, 'one host called');
    assert.ok(budget.summary.notChecked > 0);
  });

  it('[CMAP6] a grant without any recorded endpoint: unpaired, not a finding; what is no relationship is not listed; an account that cannot be read is counted', async function () {
    const mia = await makeActor('cmapmia');
    await seed(mia, { username: 'cmapned11', host: REMOTE });
    await mall.accesses.create(mia.id, { type: 'shared', name: 'cmap-cap', permissions: [{ streamId: ':_cmc:inbox', level: 'create-only' }], clientData: { cmc: { kind: 'capability', counterparty: { username: 'cmapbobby', host: REMOTE, apiEndpoint: 'https://evil.example.com/' } } } });
    const { rows, summary } = await run([mia]);
    assert.deepStrictEqual(rows.map((r) => [r.verdict, r.endpoint, r.recorded]), [['unpaired', null, 'before-check']]);
    assert.deepStrictEqual(rows.map((r) => [audit.isFinding(r), audit.isNeverVerified(r)]), [[false, true]]);
    assert.strictEqual(audit.isNeverVerified({ ...rows[0], recorded: 'checked' }), false);
    assert.strictEqual(audit.isNeverVerified({ ...rows[0], verdict: 'unverified' }), false);
    assert.strictEqual(audit.exitCodeOf(summary), 0);
    assert.deepStrictEqual(calls, []);

    const failing = await audit.auditPeers({
      accounts: audit.storedAccounts({ find: (_u, _q, _o, cb) => cb(new Error('storage down')) }, { [mia.username]: mia.id }),
      verify: async () => { throw new Error('not called'); },
      policy: policyOf(null),
      settings: verifierModule.cmcVerifierSettings(),
    });
    assert.deepStrictEqual(failing.failures, [{ username: mia.username, error: 'storage down' }]);
    assert.strictEqual(audit.exitCodeOf(failing.summary), 1);
  });
});
