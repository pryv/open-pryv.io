/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * CMC relationship reach, in-process integration.
 *
 * [CMCRCH] runs two accounts on one core through the fetch shim: a
 * requesting account (a practice) and an accepting account (a patient). It
 * covers the relationship feature `reach` (explicit on both sides, recorded
 * everywhere, turned off by the accepting side), the accepting core's stamp
 * of a reach child, the roster and the reach access of the requesting
 * account, and what ends a reach child.
 */

/* global initTests, initCore, coreRequest, getNewFixture, assert, cuid */

const { injectTestConfigSnapshot } = require('test-helpers');
const { buildFetchShim } = require('./cmc-fetch-shim.cjs');

const POLL_INTERVAL_MS = 100;
const POLL_TIMEOUT_MS = 10_000;
const APP = 'clinic';
const APP_ROOT = ':_cmc:apps:' + APP;

function sleep (ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

async function ensureStream (path, token, params) {
  const res = await coreRequest.post(path).set('Authorization', token).send(params);
  if (res.status !== 201 && res.body?.error?.id !== 'item-already-exists') {
    throw new Error('ensureStream(' + params.id + ') failed: ' + res.status + ' ' + JSON.stringify(res.body));
  }
}

async function pollUntil (label, fn, timeoutMs = POLL_TIMEOUT_MS) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const v = await fn();
    if (v != null && v !== false) return v;
    await sleep(POLL_INTERVAL_MS);
  }
  throw new Error('poll timeout: ' + label);
}

describe('[CMCRCH] cmc relationship reach (in-process integration)', function () {
  this.timeout(90_000);

  let practice, patient;
  let originalFetch;
  let fixtures;
  let restoreConfig;

  before(async function () {
    await initTests();
    await initCore();
    // The shared in-process core registers a fixed method-family list: the
    // reach methods are registered here (api.register overwrites idempotently).
    await require('api-server/src/methods/cmcReach.ts').default(global.app.api);
    originalFetch = globalThis.fetch;
    globalThis.fetch = buildFetchShim(originalFetch, global.coreServer);
    restoreConfig = injectTestConfigSnapshot({ cmc: { reach: { enabled: true } } });
    fixtures = getNewFixture();
    practice = await makeActor('clinic-' + cuid().slice(-8));
    patient = await makeActor('pat-' + cuid().slice(-8));
    for (const id of ['vitals', 'notes', 'private']) {
      await ensureStream(patient.streamsPath, patient.token, { id, name: id });
    }
    await ensureStream(practice.streamsPath, practice.token, { id: APP_ROOT, parentId: ':_cmc:apps', name: APP });
    await ensureStream(patient.streamsPath, patient.token, { id: APP_ROOT, parentId: ':_cmc:apps', name: APP });
  });

  after(async function () {
    if (originalFetch != null) globalThis.fetch = originalFetch;
    if (restoreConfig != null) restoreConfig();
    if (fixtures != null) { try { await fixtures.clean(); } catch (_e) { /* best-effort */ } }
  });

  async function makeActor (username) {
    const token = cuid();
    const u = await fixtures.user(username);
    await u.access({ token, type: 'personal' });
    await u.session(token);
    return {
      username,
      token,
      fixture: u,
      streamsPath: '/' + username + '/streams',
      eventsPath: '/' + username + '/events',
      accessesPath: '/' + username + '/accesses',
      accessInfoPath: '/' + username + '/access-info',
    };
  }

  async function accessesOf (actor, token = actor.token) {
    const res = await coreRequest.get(actor.accessesPath).set('Authorization', token);
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    return res.body.accesses;
  }

  /**
   * An invite published by the practice on `scope` (under its app root) and
   * accepted by the patient. `offerReach` / `acceptReach`: what each side says
   * of reach (null: silent).
   */
  async function relate (scope, { offerReach = true, acceptReach = true, accessType = 'app', permissions, requester = practice } = {}) {
    const inviteStream = APP_ROOT + ':' + scope;
    await ensureStream(requester.streamsPath, requester.token, { id: inviteStream, parentId: APP_ROOT, name: scope });
    const reqRes = await coreRequest.post(requester.eventsPath).set('Authorization', requester.token).send({
      streamIds: [inviteStream],
      type: 'consent/request-cmc',
      content: {
        to: null,
        capabilityRequested: true,
        request: {
          title: { en: 'Share your vitals' },
          description: { en: 'clinic invite' },
          consent: { en: 'I consent.' },
          accessType,
          permissions: permissions ?? [{ streamId: 'vitals', level: 'contribute' }, { streamId: 'notes', level: 'read' }],
          features: { chat: false, ...(offerReach != null ? { reach: offerReach } : {}) },
        },
        requesterMeta: { username: requester.username, appId: APP },
      },
    });
    assert.strictEqual(reqRes.status, 201, JSON.stringify(reqRes.body));
    const capabilityUrl = reqRes.body.event.content.capabilityUrl;
    const accRes = await coreRequest.post(patient.eventsPath).set('Authorization', patient.token).send({
      streamIds: [APP_ROOT],
      type: 'consent/accept-cmc',
      content: {
        capabilityUrl,
        accessName: 'grant-' + scope + '-' + Date.now(),
        ...(acceptReach != null ? { features: { reach: acceptReach } } : {}),
      },
    });
    assert.strictEqual(accRes.status, 201, JSON.stringify(accRes.body));
    const relationship = await pollUntil('practice relationship access', async () => {
      const accesses = await accessesOf(requester);
      return accesses.find((a) => a.clientData?.cmc?.role === 'counterparty' && a.clientData.cmc.counterparty?.username === patient.username &&
        a.clientData.cmc.scopeStreamId === inviteStream && typeof a.clientData.cmc.counterparty.apiEndpoint === 'string');
    });
    const grant = await pollUntil('patient grant with the back-channel', async () => {
      const accesses = await accessesOf(patient);
      return accesses.find((a) => a.clientData?.cmc?.role === 'counterparty' && a.clientData.cmc.counterparty?.username === requester.username &&
        a.clientData.cmc.scopeStreamId === inviteStream && typeof a.clientData.cmc.counterparty.apiEndpoint === 'string');
    });
    return { inviteStream, relationship, grant, inviteEventId: reqRes.body.event.id, patientAcceptEventId: accRes.body.event.id };
  }

  async function recordOf (inviteStream, requester = practice) {
    const r = await coreRequest.get(requester.eventsPath).set('Authorization', requester.token)
      .query({ streams: [inviteStream], types: ['consent/relationship-cmc'] });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    return r.body.events.find((e) => e.content?.counterparty?.username === patient.username) ?? null;
  }

  async function accessById (actor, id) {
    return (await accessesOf(actor)).find((a) => a.id.split(':')[0] === String(id).split(':')[0]) ?? null;
  }

  /** The patient writes a scope update on the relationship's collectors stream. */
  async function scopeUpdate (rel, content) {
    const collector = rel.grant.permissions.find((x) => /:collectors:/.test(x.streamId)).streamId;
    const res = await coreRequest.post(patient.eventsPath).set('Authorization', patient.token).send({
      streamIds: [collector], type: 'consent/scope-update-cmc', content,
    });
    return res;
  }

  async function settled (actor, eventId) {
    return await pollUntil('trigger settled', async () => {
      const c = (await coreRequest.get(actor.eventsPath + '/' + eventId).set('Authorization', actor.token)).body.event?.content;
      return c?.status === 'completed' || c?.status === 'failed' ? c : null;
    });
  }

  async function tokenLivesOn (owner, token) {
    const res = await coreRequest.get(owner.accessInfoPath).set('Authorization', token);
    return res.status === 200 ? res.body : null;
  }

  /** A create through the patient's consent grant, as the practice core would make it. */
  function createThroughGrant (rel, body) {
    return coreRequest.post(patient.accessesPath).set('Authorization', rel.grant.token).send(body);
  }

  const REACH_BODY = (extra = {}) => ({
    type: 'shared',
    name: 'cmc-reach--test-' + cuid().slice(-8),
    permissions: [{ streamId: 'notes', level: 'read' }],
    expireAfter: 300,
    clientData: { cmc: { role: 'reach-child', actor: { name: 'Care App', clientId: 'care-app' } } },
    ...extra,
  });

  describe('[CMCRCH-STAMP] the accepting core', function () {
    it('[RAS2] a stamped reach child is created read-only, named after the practice and the application, and cannot write nor hand authority on', async function () {
      const rel = await relate('stamp-ok');
      const res = await createThroughGrant(rel, REACH_BODY());
      assert.strictEqual(res.status, 201, JSON.stringify(res.body));
      const child = res.body.access;
      assert.deepStrictEqual(child.clientData.cmc, {
        role: 'reach-child',
        actor: { name: 'Care App', clientId: 'care-app' },
        group: { username: practice.username, host: rel.grant.clientData.cmc.counterparty.host },
        viaAccessId: rel.grant.id,
        scopeStreamId: rel.inviteStream,
        appCode: APP,
      });
      const features = child.permissions.filter((p) => p.feature != null).map((p) => p.feature + ':' + p.setting).sort();
      assert.deepStrictEqual(features, ['accessCreation:forbidden', 'secretSharing:forbidden', 'webhooks:forbidden']);
      assert.ok(typeof child.expires === 'number' && child.expires <= Date.now() / 1000 + 301);
      const read = await coreRequest.get(patient.eventsPath).set('Authorization', child.token).query({ streams: ['notes'] });
      assert.strictEqual(read.status, 200, JSON.stringify(read.body));
      const other = await coreRequest.get(patient.eventsPath).set('Authorization', child.token).query({ streams: ['private'] });
      assert.notStrictEqual(other.status, 200);
      const write = await coreRequest.post(patient.eventsPath).set('Authorization', child.token).send({ streamIds: ['notes'], type: 'note/txt', content: 'x' });
      assert.strictEqual(write.status, 403, JSON.stringify(write.body));
      const sub = await coreRequest.post(patient.accessesPath).set('Authorization', child.token).send({ type: 'shared', name: 'x', permissions: [{ streamId: 'notes', level: 'read' }] });
      assert.strictEqual(sub.status, 403, JSON.stringify(sub.body));
      const hook = await coreRequest.post('/' + patient.username + '/webhooks').set('Authorization', child.token).send({ url: 'https://hooks.test/x' });
      assert.strictEqual(hook.status, 403, JSON.stringify(hook.body));
    });

    it('[RST5A] on a relationship with reach, an unstamped create through the grant is refused; a malformed stamp too; without reach it passes as today', async function () {
      const rel = await relate('stamp-required');
      const plain = await createThroughGrant(rel, { type: 'shared', name: 'plain-' + cuid().slice(-6), permissions: [{ streamId: 'notes', level: 'read' }] });
      assert.strictEqual(plain.status, 403, JSON.stringify(plain.body));
      assert.strictEqual(plain.body.error.data?.id ?? plain.body.error.id, 'cmc-stamp-required');
      const wide = await createThroughGrant(rel, REACH_BODY({ permissions: [{ streamId: 'notes', level: 'contribute' }] }));
      assert.strictEqual(wide.status, 400, JSON.stringify(wide.body));
      assert.strictEqual(wide.body.error.data?.id ?? wide.body.error.id, 'cmc-reach-stamp-invalid');
      const long = await createThroughGrant(rel, REACH_BODY({ expireAfter: 7201 }));
      assert.strictEqual(long.status, 400, JSON.stringify(long.body));
      const outside = await createThroughGrant(rel, REACH_BODY({ permissions: [{ streamId: 'private', level: 'read' }] }));
      assert.strictEqual(outside.status, 403, JSON.stringify(outside.body));
      const without = await relate('stamp-not-required', { offerReach: false, acceptReach: null });
      const ok = await createThroughGrant(without, { type: 'shared', name: 'plain-' + cuid().slice(-6), permissions: [{ streamId: 'notes', level: 'read' }] });
      assert.strictEqual(ok.status, 201, JSON.stringify(ok.body));
      const refusedStamp = await createThroughGrant(without, REACH_BODY());
      assert.strictEqual(refusedStamp.status, 403, JSON.stringify(refusedStamp.body));
      assert.deepStrictEqual(refusedStamp.body.error.data, { id: 'cmc-reach-stamp-refused', reason: 'reach-off' });
    });

    it('[RST7] the grant cannot raise a level, drop a forbid nor extend the expiry of a reach child; the owner still narrows; the grant still deletes', async function () {
      const rel = await relate('stamp-frozen');
      const res = await createThroughGrant(rel, REACH_BODY({ permissions: [{ streamId: 'notes', level: 'read' }, { streamId: 'vitals', level: 'read' }] }));
      assert.strictEqual(res.status, 201, JSON.stringify(res.body));
      const child = res.body.access;
      const put = async (token, update) => {
        const head = await accessById(patient, child.id);
        return coreRequest.put(patient.accessesPath + '/' + encodeURIComponent(head.id)).set('Authorization', token).send(update);
      };
      const streamsOnly = child.permissions.filter((p) => p.streamId != null);
      const forbids = child.permissions.filter((p) => p.feature != null);
      for (const update of [
        { permissions: [{ streamId: 'vitals', level: 'contribute' }, ...forbids] },
        { permissions: streamsOnly },
        { expireAfter: 7000 },
      ]) {
        const r = await put(rel.grant.token, update);
        assert.strictEqual(r.status, 403, JSON.stringify(update) + ' ' + JSON.stringify(r.body));
        assert.strictEqual(r.body.error.data?.id, 'cmc-reach-child-update-refused', JSON.stringify(r.body));
      }
      const stored = await accessById(patient, child.id);
      assert.deepStrictEqual(stored.permissions, child.permissions);
      assert.strictEqual(stored.expires, child.expires);
      const narrowed = await put(patient.token, { permissions: [{ streamId: 'notes', level: 'read' }, ...forbids] });
      assert.strictEqual(narrowed.status, 200, JSON.stringify(narrowed.body));
      const head = await accessById(patient, child.id);
      const del = await coreRequest.delete(patient.accessesPath + '/' + encodeURIComponent(head.id)).set('Authorization', rel.grant.token);
      assert.strictEqual(del.status, 200, JSON.stringify(del.body));
    });

    it('[RAS6A] the patient turns reach off: its reach children are deleted at once and a new stamp is refused', async function () {
      const rel = await relate('stamp-off');
      const res = await createThroughGrant(rel, REACH_BODY());
      assert.strictEqual(res.status, 201, JSON.stringify(res.body));
      const childToken = res.body.access.token;
      assert.ok(await tokenLivesOn(patient, childToken));
      const update = await scopeUpdate(rel, { features: { reach: false } });
      assert.strictEqual(update.status, 201, JSON.stringify(update.body));
      assert.strictEqual((await settled(patient, update.body.event.id)).status, 'completed');
      assert.strictEqual(await tokenLivesOn(patient, childToken), null, 'the child is gone');
      const again = await createThroughGrant(rel, REACH_BODY());
      assert.strictEqual(again.status, 403, JSON.stringify(again.body));
      assert.deepStrictEqual(again.body.error.data, { id: 'cmc-reach-stamp-refused', reason: 'reach-off' });
    });
  });

  describe('[CMCRCH-CAP] the accepting core: expired reach accesses, the cap, reach off during a create', function () {
    async function patientUser () {
      const users = await require('business/src/users/index.ts').getUsersRepository();
      return { id: await users.getUserIdForUsername(patient.username), username: patient.username };
    }
    async function expireOnPatient (accessId) {
      const storageLayer = await require('storage').getStorageLayer();
      const user = await patientUser();
      await new Promise((resolve, reject) => storageLayer.accesses.updateOne(user, { id: accessId }, { expires: Math.floor(Date.now() / 1000) - 60 },
        (err) => (err != null ? reject(err) : resolve())));
    }
    async function listedOnPatient () {
      const res = await coreRequest.get(patient.accessesPath).set('Authorization', patient.token).query({ includeExpired: true });
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));
      return res.body.accesses;
    }
    const reachChildrenOf = (accesses, grant) => accesses.filter((a) => a.clientData?.cmc?.role === 'reach-child' &&
      a.clientData.cmc.viaAccessId?.split(':')[0] === grant.id.split(':')[0]);

    it('[RRX6] accepting side alone: an expired reach access holding the name is deleted by the next stamped create of that name, which succeeds', async function () {
      const rel = await relate('cap-namesake');
      const name = 'cmc-reach--rrx6-' + cuid().slice(-8);
      const first = await createThroughGrant(rel, REACH_BODY({ name }));
      assert.strictEqual(first.status, 201, JSON.stringify(first.body));
      await expireOnPatient(first.body.access.id);
      const again = await createThroughGrant(rel, REACH_BODY({ name }));
      assert.strictEqual(again.status, 201, JSON.stringify(again.body));
      const ids = (await listedOnPatient()).map((a) => a.id.split(':')[0]);
      assert.ok(!ids.includes(first.body.access.id.split(':')[0]), 'the expired one is deleted');
      assert.ok(ids.includes(again.body.access.id.split(':')[0]));
    });

    it('[RCAP4] the expired reach accesses of the grant are deleted at the next stamp; those of another grant stay', async function () {
      const rel = await relate('cap-expired');
      const other = await relate('cap-expired-other');
      const expired = [];
      for (const r of [rel, rel, other]) {
        const res = await createThroughGrant(r, REACH_BODY());
        assert.strictEqual(res.status, 201, JSON.stringify(res.body));
        await expireOnPatient(res.body.access.id);
        expired.push(res.body.access.id.split(':')[0]);
      }
      const res = await createThroughGrant(rel, REACH_BODY());
      assert.strictEqual(res.status, 201, JSON.stringify(res.body));
      const ids = (await listedOnPatient()).map((a) => a.id.split(':')[0]);
      assert.ok(!ids.includes(expired[0]) && !ids.includes(expired[1]), 'this grant\'s expired ones are deleted');
      assert.ok(ids.includes(expired[2]), 'another grant\'s expired one stays');
      // Leave no expired row behind for the integrity check.
      const head = (await listedOnPatient()).find((a) => a.id.split(':')[0] === expired[2]);
      const del = await coreRequest.delete(patient.accessesPath + '/' + encodeURIComponent(head.id)).set('Authorization', other.grant.token);
      assert.strictEqual(del.status, 200, JSON.stringify(del.body));
    });

    it('[RCAP2] cap 2: two permission sets mint, a third answers 429 accepting-core-cap with Retry-After; asking a set again is a reuse; after one is deleted the third mints', async function () {
      const restore = injectTestConfigSnapshot({ cmc: { reach: { enabled: true, maxLivePerGrant: 2 } } });
      try {
        const rel = await relate('cap-two');
        const entry = await entryOf(practice.token, 'cap-two');
        const ask = (permissions) => reachAccess(practice.token, { id: entry.id, scope: entry.scope, ...(permissions != null ? { permissions } : {}) });
        const notes = await ask([{ streamId: 'notes', level: 'read' }]);
        assert.strictEqual(notes.status, 200, JSON.stringify(notes.body));
        const vitals = await ask([{ streamId: 'vitals', level: 'read' }]);
        assert.strictEqual(vitals.status, 200, JSON.stringify(vitals.body));
        const third = await ask();
        assert.strictEqual(third.status, 429, JSON.stringify(third.body));
        assert.strictEqual(third.body.error.data?.id, 'cmc-reach-rate-limited');
        assert.strictEqual(third.body.error.data?.reason, 'accepting-core-cap');
        assert.strictEqual(third.headers['retry-after'], '60');
        assert.strictEqual(reachChildrenOf(await listedOnPatient(), rel.grant).length, 2, 'no third reach access on the patient account');
        const again = await ask([{ streamId: 'notes', level: 'read' }]);
        assert.strictEqual(again.status, 200, JSON.stringify(again.body));
        assert.strictEqual(again.body.reused, true);
        const head = await accessById(patient, vitals.body.access.id);
        const del = await coreRequest.delete(patient.accessesPath + '/' + encodeURIComponent(head.id)).set('Authorization', patient.token);
        assert.strictEqual(del.status, 200, JSON.stringify(del.body));
        const thirdAgain = await ask();
        assert.strictEqual(thirdAgain.status, 200, JSON.stringify(thirdAgain.body));
      } finally {
        restore();
      }
    });

    it('[ROR3] reach turned off while a reach create is between the stamp and the insert: the create is refused reach-off and no reach access of the grant is left', async function () {
      const rel = await relate('cap-race');
      const storageLayer = await require('storage').getStorageLayer();
      const accesses = storageLayer.accesses;
      const name = 'cmc-reach--ror3-' + cuid().slice(-8);
      let reached;
      const atInsert = new Promise((resolve) => { reached = resolve; });
      let release;
      const gate = new Promise((resolve) => { release = resolve; });
      const insertOne = accesses.insertOne;
      accesses.insertOne = function (user, item, ...rest) {
        if (item?.name !== name) return insertOne.call(this, user, item, ...rest);
        reached();
        gate.then(() => insertOne.call(this, user, item, ...rest));
      };
      try {
        const pending = createThroughGrant(rel, REACH_BODY({ name })).then((r) => r);
        await atInsert;
        const update = await scopeUpdate(rel, { features: { reach: false } });
        assert.strictEqual(update.status, 201, JSON.stringify(update.body));
        assert.strictEqual((await settled(patient, update.body.event.id)).status, 'completed');
        release();
        const res = await pending;
        assert.strictEqual(res.status, 403, JSON.stringify(res.body));
        assert.deepStrictEqual(res.body.error.data, { id: 'cmc-reach-stamp-refused', reason: 'reach-off' });
        assert.deepStrictEqual(reachChildrenOf(await listedOnPatient(), rel.grant), [], 'no reach access of the grant left');
      } finally {
        accesses.insertOne = insertOne;
        release();
      }
    });

    it('[RCAP6] cmc:reach:maxLivePerGrant: default 32; a positive integer is taken; anything else falls back to the default', function () {
      const { cmcReachSettings } = require('api-server/src/methods/helpers/cmcReachSettings.ts');
      const of = (v) => cmcReachSettings({ get: (k) => (k === 'cmc:reach:maxLivePerGrant' ? v : undefined) }).maxLivePerGrant;
      assert.strictEqual(of(undefined), 32);
      assert.strictEqual(of(5), 5);
      for (const bad of [0, -3, 2.5, '8', null, Infinity]) assert.strictEqual(of(bad), 32, String(bad));
    });
  });

  function roster (token, query = {}) {
    return coreRequest.get('/' + practice.username + '/cmc/reach/roster').set('Authorization', token).query(query);
  }

  async function appAccess (permissions) {
    const res = await coreRequest.post(practice.accessesPath).set('Authorization', practice.token)
      .send({ type: 'app', name: 'reach-app-' + cuid().slice(-8), permissions });
    assert.strictEqual(res.status, 201, JSON.stringify(res.body));
    return res.body.access;
  }

  describe('[CMCRCH-ROSTER] the roster', function () {
    let relA, relB;
    before(async function () {
      relA = await relate('roster-a');
      relB = await relate('roster-b', { acceptReach: null });
    });

    it('[RAS12] a personal token lists every relationship; an app access without the feature is refused 403', async function () {
      const res = await roster(practice.token);
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));
      const scopes = new Set(res.body.entries.map((e) => e.scope));
      assert.ok(res.body.entries.length >= 2, JSON.stringify(res.body));
      assert.ok(scopes.size >= 2);
      const text = JSON.stringify(res.body);
      assert.ok(!text.includes(patient.username) && !text.includes(relA.inviteStream), 'no identity nor stream id');
      const entryA = res.body.entries.find((e) => e.reach === true && e.state === 'active');
      assert.ok(entryA != null, text);
      assert.match(entryA.id, /^p[a-z2-7]{26}$/);
      assert.strictEqual(entryA.delegable, true);
      assert.strictEqual(entryA.sameCore, true);
      const noFeature = await appAccess([{ streamId: relA.inviteStream, level: 'read' }]);
      const refused = await roster(noFeature.token);
      assert.strictEqual(refused.status, 403, JSON.stringify(refused.body));
      assert.strictEqual(refused.body.error.data?.id, 'cmc-reach-forbidden');
    });

    it('[RRO1A] an app access with the feature sees the scopes it anchors only; a scope it does not anchor answers an empty page', async function () {
      const app = await appAccess([{ streamId: relA.inviteStream, level: 'read' }, { feature: 'relationshipReach', setting: 'allowed' }]);
      const res = await roster(app.token);
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));
      assert.strictEqual(res.body.entries.length, 1, JSON.stringify(res.body));
      assert.strictEqual(res.body.entries[0].reach, true);
      const all = (await roster(practice.token)).body;
      const otherScope = all.entries.find((e) => e.scope !== res.body.entries[0].scope).scope;
      const empty = await roster(app.token, { scope: otherScope });
      assert.deepStrictEqual(empty.body.entries, []);
      assert.ok(relB != null);
    });

    it('[RAS11] the roster in a batch call', async function () {
      const res = await coreRequest.post('/' + practice.username).set('Authorization', practice.token)
        .send([{ method: 'cmc.reachRoster', params: { limit: 1 } }]);
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));
      assert.strictEqual(res.body.results[0].entries.length, 1, JSON.stringify(res.body));
      assert.ok(typeof res.body.results[0].next === 'string');
    });

    it('[RRO8A] the roster takes one ask token of the principal: past the budget 429 with Retry-After', async function () {
      const app = await appAccess([{ streamId: relA.inviteStream, level: 'read' }, { feature: 'relationshipReach', setting: 'allowed' }]);
      const restore = injectTestConfigSnapshot({ cmc: { reach: { enabled: true, askBurst: 2, askRatePerMinute: 1 } } });
      try {
        for (let i = 0; i < 2; i++) {
          const ok = await roster(app.token);
          assert.strictEqual(ok.status, 200, i + ' ' + JSON.stringify(ok.body));
        }
        const refused = await roster(app.token);
        assert.strictEqual(refused.status, 429, JSON.stringify(refused.body));
        assert.strictEqual(refused.body.error.data?.id, 'cmc-reach-rate-limited');
        assert.ok(Number(refused.headers['retry-after']) >= 1, JSON.stringify(refused.headers));
      } finally {
        restore();
      }
    });

    it('[RAS8A] cmc:reach:enabled false: the roster is refused 400', async function () {
      const restore = injectTestConfigSnapshot({ cmc: { reach: { enabled: false } } });
      try {
        const res = await roster(practice.token);
        assert.strictEqual(res.status, 400, JSON.stringify(res.body));
        assert.strictEqual(res.body.error.data?.id ?? res.body.error.id, 'cmc-reach-disabled');
      } finally {
        restore();
      }
    });

    it('[RRO9] an app access creates a shared access with the feature only on scopes it anchors itself', async function () {
      const reachPerm = { feature: 'relationshipReach', setting: 'allowed' };
      const createChild = (token, permissions) => coreRequest.post(practice.accessesPath).set('Authorization', token)
        .send({ type: 'shared', name: 'reach-child-' + cuid().slice(-8), permissions });
      // Reads the scope through `*` only: it anchors no scope.
      const star = await appAccess([{ streamId: '*', level: 'read' }, reachPerm]);
      const starRoster = await roster(star.token);
      assert.strictEqual(starRoster.status, 200, JSON.stringify(starRoster.body));
      assert.deepStrictEqual(starRoster.body.entries, [], 'fixture: the app reaches no relationship');
      const refused = await createChild(star.token, [{ streamId: relA.inviteStream, level: 'read' }, reachPerm]);
      assert.strictEqual(refused.status, 403, JSON.stringify(refused.body));
      assert.strictEqual(refused.body.error.id, 'forbidden', JSON.stringify(refused.body));
      // The same child without the feature: the level rule alone, accepted.
      const plain = await createChild(star.token, [{ streamId: relA.inviteStream, level: 'read' }]);
      assert.strictEqual(plain.status, 201, JSON.stringify(plain.body));
      // Anchored on another scope: refused too.
      const other = await appAccess([{ streamId: '*', level: 'read' }, { streamId: relB.inviteStream, level: 'read' }, reachPerm]);
      const otherRes = await createChild(other.token, [{ streamId: relA.inviteStream, level: 'read' }, reachPerm]);
      assert.strictEqual(otherRes.status, 403, JSON.stringify(otherRes.body));
      // The app anchors the scope itself: the child is created and reaches it.
      const anchored = await appAccess([{ streamId: relA.inviteStream, level: 'read' }, reachPerm]);
      const created = await createChild(anchored.token, [{ streamId: relA.inviteStream, level: 'read' }, reachPerm]);
      assert.strictEqual(created.status, 201, JSON.stringify(created.body));
      const childRoster = await roster(created.body.access.token);
      assert.strictEqual(childRoster.status, 200, JSON.stringify(childRoster.body));
      assert.strictEqual(childRoster.body.entries.length, 1, JSON.stringify(childRoster.body));
      assert.strictEqual(childRoster.body.entries[0].reach, true);
    });

    it('[RRO10] accesses.update of a shared access holding the feature: its scopes must be its managing app\'s anchors or below one, whoever updates it', async function () {
      const reachPerm = { feature: 'relationshipReach', setting: 'allowed' };
      const diary = 'rro10-' + cuid().slice(-8);
      await ensureStream(practice.streamsPath, practice.token, { id: diary, name: diary });
      await ensureStream(practice.streamsPath, practice.token, { id: relA.inviteStream + ':sub', parentId: relA.inviteStream, name: 'sub' });
      const update = (token, id, body) => coreRequest.put(practice.accessesPath + '/' + id).set('Authorization', token).send(body);
      const refusedAsExceeding = (res, label) => {
        assert.strictEqual(res.status, 400, label + ': ' + JSON.stringify(res.body));
        assert.strictEqual(res.body.error.id, 'invalid-operation', label + ': ' + JSON.stringify(res.body));
      };
      const accepted = (res, label) => {
        assert.strictEqual(res.status, 200, label + ': ' + JSON.stringify(res.body));
        return res.body.access.id;
      };
      // Anchors scope A, reads the rest through `*`.
      const app = await appAccess([{ streamId: '*', level: 'read' }, { streamId: relA.inviteStream, level: 'read' }, reachPerm]);
      const created = await coreRequest.post(practice.accessesPath).set('Authorization', app.token)
        .send({ type: 'shared', name: 'rro10-child-' + cuid().slice(-8), permissions: [{ streamId: relA.inviteStream, level: 'read' }, reachPerm] });
      assert.strictEqual(created.status, 201, JSON.stringify(created.body));
      let childId = created.body.access.id;
      const widened = { permissions: [{ streamId: relA.inviteStream, level: 'read' }, { streamId: relB.inviteStream, level: 'read' }, reachPerm] };
      refusedAsExceeding(await update(app.token, childId, widened), 'the app adds a scope it does not anchor');
      refusedAsExceeding(await update(practice.token, childId, widened), 'the owner does the same: judged against the managing app');
      childId = accepted(await update(app.token, childId, { permissions: [{ streamId: relA.inviteStream, level: 'read' }, { streamId: diary, level: 'read' }, reachPerm] }),
        'another stream added, its scopes still anchored by the app');
      accepted(await update(practice.token, childId, { permissions: [{ streamId: relA.inviteStream + ':sub', level: 'read' }, reachPerm] }),
        'the owner moves it below the app\'s anchor');
      // A shared access the owner created: no managing app, the owner decides.
      const own = await coreRequest.post(practice.accessesPath).set('Authorization', practice.token)
        .send({ type: 'shared', name: 'rro10-own-' + cuid().slice(-8), permissions: [{ streamId: relB.inviteStream, level: 'read' }, reachPerm] });
      assert.strictEqual(own.status, 201, JSON.stringify(own.body));
      accepted(await update(practice.token, own.body.access.id, widened), 'the owner\'s own shared access');
      // Stored before the rule: anchored on scope B, which its managing app does not anchor.
      const legacy = { id: cuid(), token: cuid() };
      await practice.fixture.access({
        ...legacy,
        name: 'rro10-legacy-' + legacy.id,
        type: 'shared',
        permissions: [{ streamId: relB.inviteStream, level: 'read' }, reachPerm],
        createdBy: app.id,
        modifiedBy: app.id,
      });
      const keepsScopeB = { permissions: [{ streamId: relB.inviteStream, level: 'read' }, { streamId: diary, level: 'read' }, reachPerm] };
      refusedAsExceeding(await update(app.token, legacy.id, keepsScopeB), 'legacy child, permission update by its app');
      refusedAsExceeding(await update(practice.token, legacy.id, keepsScopeB), 'legacy child, permission update by the owner');
      const legacyId = accepted(await update(practice.token, legacy.id, { expireAfter: 3600 }), 'legacy child, its expiry only');
      accepted(await update(app.token, legacyId, { permissions: [{ streamId: relB.inviteStream, level: 'read' }, { streamId: diary, level: 'read' }] }),
        'legacy child, the feature dropped');
    });

    it('[CCU18] accesses.childClip enforce: a shared access created with the feature loses its anchors and the feature with its managing access', async function () {
      const accessStorage = (await require('storage').getStorageLayer()).accesses;
      const cache = require('cache').default;
      const { fromCallback } = require('utils');
      const timestamp = require('unix-timestamp');
      // A fixture account's id is its username.
      const user = { id: practice.username, username: practice.username };
      const reachPerm = { feature: 'relationshipReach', setting: 'allowed' };
      const app = await appAccess([{ streamId: relA.inviteStream, level: 'read' }, reachPerm]);
      // Created before: planted storage-direct, as the app would have created it.
      const child = { id: cuid(), token: cuid() };
      await practice.fixture.access({
        ...child,
        name: 'legacy-' + child.id,
        type: 'shared',
        permissions: [{ streamId: relA.inviteStream, level: 'read' }, reachPerm],
        createdBy: app.id,
        modifiedBy: app.id,
      });
      const narrowApp = async (permissions) => {
        await fromCallback((cb) => accessStorage.updateOne(user, { id: app.id }, { permissions, modified: timestamp.now() }, cb));
        cache.unsetAccessLogic(user.id, app);
      };
      const restore = injectTestConfigSnapshot({ accesses: { childClip: 'enforce' } });
      try {
        const before = await roster(child.token);
        assert.strictEqual(before.status, 200, JSON.stringify(before.body));
        assert.strictEqual(before.body.entries.length, 1, 'fixture: the anchored relationship ' + JSON.stringify(before.body));
        // The managing access keeps the feature, loses the anchor.
        await narrowApp([{ streamId: relB.inviteStream, level: 'read' }, reachPerm]);
        const noAnchor = await roster(child.token);
        assert.strictEqual(noAnchor.status, 200, JSON.stringify(noAnchor.body));
        assert.deepStrictEqual(noAnchor.body.entries, [], 'an anchor its managing access no longer reaches');
        // The managing access reads everything but anchors no scope itself.
        await narrowApp([{ streamId: '*', level: 'read' }, reachPerm]);
        const starOnly = await roster(child.token);
        assert.strictEqual(starOnly.status, 200, JSON.stringify(starOnly.body));
        assert.deepStrictEqual(starOnly.body.entries, [], 'an anchor its managing access reads through `*` but does not anchor');
        // The managing access loses the feature.
        await narrowApp([{ streamId: relA.inviteStream, level: 'read' }]);
        const refused = await roster(child.token);
        assert.strictEqual(refused.status, 403, JSON.stringify(refused.body));
        assert.strictEqual(refused.body.error.data?.id, 'cmc-reach-forbidden');
      } finally {
        restore();
      }
      // The setting off: its own permissions, as before.
      const off = await roster(child.token);
      assert.strictEqual(off.status, 200, JSON.stringify(off.body));
      assert.strictEqual(off.body.entries.length, 1, JSON.stringify(off.body));
    });
  });

  function reachId (token, relationshipEventId, requester = practice) {
    return coreRequest.get('/' + requester.username + '/cmc/reach/id').set('Authorization', token)
      .query(relationshipEventId == null ? {} : { relationshipEventId });
  }

  describe('[CMCRCH-ID] the roster id of one relationship', function () {
    const reachPerm = { feature: 'relationshipReach', setting: 'allowed' };
    const UNKNOWN_ID = 'cmcrl_' + '0'.repeat(32);
    let ridA, ridB, recA, recB;
    before(async function () {
      ridA = await relate('rid-a');
      ridB = await relate('rid-b', { acceptReach: null });
      recA = await recordOf(ridA.inviteStream);
      recB = await recordOf(ridB.inviteStream);
      assert.ok(recA != null && recB != null, 'fixture: the records');
    });

    /** A refusal, the id asked taken out: every refusal must give the same. */
    function refusalShape (res, id) {
      return JSON.stringify({ status: res.status, keys: Object.keys(res.body).sort(), error: res.body.error }).split(id).join('<id>');
    }

    /** An event planted storage-direct on the practice account, under a record-shaped id. */
    async function plant (event) {
      const mall = await require('mall').getMall();
      const now = Date.now() / 1000;
      const id = 'cmcrl_' + require('node:crypto').randomBytes(16).toString('hex');
      await mall.events.create(practice.username, { id, time: now, created: now, createdBy: 'test', modified: now, modifiedBy: 'test', ...event });
      return id;
    }

    /** An access row planted storage-direct (server-owned fields no API call writes). */
    async function plantAccess (attrs) {
      const row = { id: cuid(), token: cuid(), name: 'rid-planted-' + cuid().slice(-8), type: 'app', ...attrs };
      await practice.fixture.access(row);
      return row;
    }

    it('[CRID1] the personal token: the ids of the roster entry of that relationship; no username, host nor stream id in the answer', async function () {
      const res = await reachId(practice.token, recA.id);
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));
      const entry = await entryOf(practice.token, 'rid-a');
      assert.strictEqual(entry.state, 'active', 'fixture: ' + JSON.stringify(entry));
      assert.deepStrictEqual(res.body.entry, { id: entry.id, scope: entry.scope, state: 'active', delegable: entry.delegable, reach: true, sameCore: true });
      const text = JSON.stringify(res.body);
      for (const s of [patient.username, recA.content.counterparty.host, ridA.inviteStream, APP_ROOT]) {
        assert.ok(!text.includes(s), s + ' in ' + text);
      }
    });

    it('[CRID2] an app access with read on the scope stream and no relationshipReach: the same ids; the roster still refuses it', async function () {
      const app = await appAccess([{ streamId: ridA.inviteStream, level: 'read' }]);
      const res = await reachId(app.token, recA.id);
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));
      const entry = await entryOf(practice.token, 'rid-a');
      assert.deepStrictEqual(res.body.entry, { id: entry.id, scope: entry.scope, state: entry.state, delegable: entry.delegable, reach: true, sameCore: true });
      const refused = await roster(app.token);
      assert.strictEqual(refused.status, 403, JSON.stringify(refused.body));
    });

    it('[CRID3] one 404 for an unknown id, a record the caller does not read, no reach, a membership, another type; a malformed id is 400', async function () {
      const appOnB = await appAccess([{ streamId: ridB.inviteStream, level: 'read' }]);
      const membershipId = await plant({
        streamIds: [ridA.inviteStream],
        type: 'consent/relationship-cmc',
        content: { ...recA.content, membership: true },
      });
      const otherTypeId = await plant({ streamIds: [ridA.inviteStream], type: 'note/txt', content: 'not a record' });
      // A personal token reads the planted ones: only the shape refuses them.
      const read = await coreRequest.get(practice.eventsPath + '/' + membershipId).set('Authorization', practice.token);
      assert.strictEqual(read.status, 200, 'fixture: ' + JSON.stringify(read.body));
      const cases = [
        ['unknown', practice.token, UNKNOWN_ID],
        ['not read by the caller', appOnB.token, recA.id],
        ['no reach', practice.token, recB.id],
        ['no reach, read by the caller', appOnB.token, recB.id],
        ['a membership', practice.token, membershipId],
        ['another type', practice.token, otherTypeId],
      ];
      const shapes = new Set();
      for (const [label, token, id] of cases) {
        const res = await reachId(token, id);
        assert.strictEqual(res.status, 404, label + ': ' + JSON.stringify(res.body));
        assert.strictEqual(res.body.error.id, 'unknown-resource', label);
        assert.strictEqual(res.body.error.data, undefined, label);
        shapes.add(refusalShape(res, id));
      }
      assert.strictEqual(shapes.size, 1, [...shapes].join('\n'));
      for (const bad of ['cmcrl_xyz', 'cmcrl_' + '0'.repeat(32) + '_9', 'cmcrl_' + 'A'.repeat(32), recA.id + 'x', null]) {
        const res = await reachId(practice.token, bad);
        assert.strictEqual(res.status, 400, bad + ': ' + JSON.stringify(res.body));
        assert.strictEqual(res.body.error.id, 'invalid-parameters-format', bad + ': ' + JSON.stringify(res.body));
      }
    });

    it('[CRID4] an access in the anchor region (an OAuth session holding relationshipReach): 404, while its roster lists the entry', async function () {
      const grant = await appAccess([{ streamId: ridA.inviteStream, level: 'read' }, reachPerm]);
      const session = await plantAccess({
        permissions: [{ streamId: ridA.inviteStream, level: 'read' }, reachPerm],
        clientData: { oauth: { dataGrantId: grant.id } },
      });
      const list = await roster(session.token);
      assert.strictEqual(list.status, 200, JSON.stringify(list.body));
      const entry = await entryOf(practice.token, 'rid-a');
      assert.ok(list.body.entries.some((e) => e.id === entry.id && e.scope === entry.scope), 'fixture: the roster lists it ' + JSON.stringify(list.body));
      const res = await reachId(session.token, recA.id);
      assert.strictEqual(res.status, 404, JSON.stringify(res.body));
      assert.strictEqual(refusalShape(res, recA.id), refusalShape(await reachId(practice.token, UNKNOWN_ID), UNKNOWN_ID));
    });

    it('[CRID5] a caller restricted by a launch: another id 404, its own id 200, a malformed launch 404', async function () {
      const entry = await entryOf(practice.token, 'rid-a');
      const grant = await appAccess([{ streamId: ridA.inviteStream, level: 'read' }]);
      const launched = async (launch) => {
        const row = await plantAccess({
          permissions: [{ streamId: ridA.inviteStream, level: 'read' }],
          clientData: { oauth: { dataGrantId: grant.id, lineage: 'cmc', launch } },
        });
        return reachId(row.token, recA.id);
      };
      const none = await launched(null);
      assert.strictEqual(none.status, 200, 'fixture: the planted session reads the record ' + JSON.stringify(none.body));
      assert.strictEqual((await launched({ reach: { id: 'p' + 'a'.repeat(26) } })).status, 404);
      const own = await launched({ reach: { id: entry.id } });
      assert.strictEqual(own.status, 200, JSON.stringify(own.body));
      assert.strictEqual(own.body.entry.id, entry.id);
      for (const reach of [{}, { id: 'not-a-reach-id' }]) {
        const res = await launched({ reach });
        assert.strictEqual(res.status, 404, JSON.stringify(reach) + ' ' + JSON.stringify(res.body));
      }
    });

    it('[CRID6] accesses.childClip enforce: a shared child reads the record while its managing app does; the app narrowed off the scope: 404; setting off: 200 again', async function () {
      const accessStorage = (await require('storage').getStorageLayer()).accesses;
      const cache = require('cache').default;
      const { fromCallback } = require('utils');
      const timestamp = require('unix-timestamp');
      const user = { id: practice.username, username: practice.username };
      const app = await appAccess([{ streamId: ridA.inviteStream, level: 'read' }]);
      const child = await plantAccess({
        type: 'shared',
        permissions: [{ streamId: ridA.inviteStream, level: 'read' }],
        createdBy: app.id,
        modifiedBy: app.id,
      });
      const restore = injectTestConfigSnapshot({ accesses: { childClip: 'enforce' } });
      try {
        const before = await reachId(child.token, recA.id);
        assert.strictEqual(before.status, 200, JSON.stringify(before.body));
        await fromCallback((cb) => accessStorage.updateOne(user, { id: app.id }, { permissions: [{ streamId: ridB.inviteStream, level: 'read' }], modified: timestamp.now() }, cb));
        cache.unsetAccessLogic(user.id, app);
        const clipped = await reachId(child.token, recA.id);
        assert.strictEqual(clipped.status, 404, JSON.stringify(clipped.body));
      } finally {
        restore();
      }
      const off = await reachId(child.token, recA.id);
      assert.strictEqual(off.status, 200, JSON.stringify(off.body));
    });

    it('[CRID7] cmc:reach:enabled false: 400 cmc-reach-disabled', async function () {
      const restore = injectTestConfigSnapshot({ cmc: { reach: { enabled: false } } });
      try {
        const res = await reachId(practice.token, recA.id);
        assert.strictEqual(res.status, 400, JSON.stringify(res.body));
        assert.strictEqual(res.body.error.data?.id ?? res.body.error.id, 'cmc-reach-disabled');
      } finally {
        restore();
      }
    });

    it('[CRID8] one ask token of the principal per call, a 404 included: past the budget 429 with Retry-After', async function () {
      const app = await appAccess([{ streamId: ridA.inviteStream, level: 'read' }]);
      const restore = injectTestConfigSnapshot({ cmc: { reach: { enabled: true, askBurst: 2, askRatePerMinute: 1 } } });
      try {
        assert.strictEqual((await reachId(app.token, recA.id)).status, 200);
        assert.strictEqual((await reachId(app.token, UNKNOWN_ID)).status, 404);
        const refused = await reachId(app.token, recA.id);
        assert.strictEqual(refused.status, 429, JSON.stringify(refused.body));
        assert.strictEqual(refused.body.error.data?.id, 'cmc-reach-rate-limited');
        assert.ok(Number(refused.headers['retry-after']) >= 1, JSON.stringify(refused.headers));
      } finally {
        restore();
      }
    });

    it('[CRID9] first use of the key: a refused lookup creates none, an accepted one does and the roster then answers the same id; the batch form; the audit row names no one', async function () {
      const practice2 = await makeActor('clinic2-' + cuid().slice(-8));
      await ensureStream(practice2.streamsPath, practice2.token, { id: APP_ROOT, parentId: ':_cmc:apps', name: APP });
      const withReach = await relate('rid-k1', { requester: practice2 });
      const without = await relate('rid-k2', { requester: practice2, acceptReach: null });
      const recWith = await recordOf(withReach.inviteStream, practice2);
      const recWithout = await recordOf(without.inviteStream, practice2);
      const mall = await require('mall').getMall();
      const key = async () => mall.events.getOne(practice2.username, 'cmcrk_v1');
      assert.strictEqual(await key(), null, 'fixture: no key yet');
      for (const id of [UNKNOWN_ID, recWithout.id]) {
        const res = await reachId(practice2.token, id, practice2);
        assert.strictEqual(res.status, 404, JSON.stringify(res.body));
      }
      assert.strictEqual(await key(), null, 'a refused lookup creates no key');
      const batch = await coreRequest.post('/' + practice2.username).set('Authorization', practice2.token)
        .send([{ method: 'cmc.reachId', params: { relationshipEventId: recWith.id } }]);
      assert.strictEqual(batch.status, 200, JSON.stringify(batch.body));
      const entry = batch.body.results[0].entry;
      assert.ok(entry != null, JSON.stringify(batch.body));
      assert.ok(await key() != null, 'the key, once a lookup is answered');
      const list = await coreRequest.get('/' + practice2.username + '/cmc/reach/roster').set('Authorization', practice2.token);
      assert.strictEqual(list.status, 200, JSON.stringify(list.body));
      const listed = list.body.entries.find((e) => e.id === entry.id && e.scope === entry.scope);
      assert.ok(listed != null && listed.reach === true, JSON.stringify(list.body));
      const direct = await reachId(practice2.token, recWith.id, practice2);
      assert.deepStrictEqual(direct.body.entry, entry);
      // The method-call rows: the record event id, never the counterparty.
      const rows = await pollUntil('reachId audit rows', async () => {
        const res = await coreRequest.get(practice2.eventsPath).set('Authorization', practice2.token).query({ streams: [':_audit:'], limit: 1000 });
        const found = (res.body.events ?? []).filter((e) => e.content?.action === 'cmc.reachId');
        return found.some((e) => e.content.query?.relationshipEventId === recWith.id) ? found : null;
      });
      const text = JSON.stringify(rows);
      for (const s of [patient.username, recWith.content.counterparty.host]) assert.ok(!text.includes(s), s + ' in ' + text);
    });

    it('[CRIDB] the token in the query string (`auth`) instead of the Authorization header: both reach GET routes answer', async function () {
      const byQuery = await coreRequest.get('/' + practice.username + '/cmc/reach/id').query({ relationshipEventId: recA.id, auth: practice.token });
      assert.strictEqual(byQuery.status, 200, JSON.stringify(byQuery.body));
      assert.deepStrictEqual(byQuery.body.entry, (await reachId(practice.token, recA.id)).body.entry);
      const rosterByQuery = await coreRequest.get('/' + practice.username + '/cmc/reach/roster').query({ auth: practice.token, limit: 1 });
      assert.strictEqual(rosterByQuery.status, 200, JSON.stringify(rosterByQuery.body));
      assert.strictEqual(rosterByQuery.body.entries.length, 1, JSON.stringify(rosterByQuery.body));
    });

    it('[CRIDC] an access of OAuth lineage that names no grant (no principal) and reads the scope: the same 404, and no budget token', async function () {
      const row = await plantAccess({
        permissions: [{ streamId: ridA.inviteStream, level: 'read' }],
        clientData: { oauth: {} },
      });
      const read = await coreRequest.get(practice.eventsPath + '/' + recA.id).set('Authorization', row.token);
      assert.strictEqual(read.status, 200, 'fixture: the row reads the record ' + JSON.stringify(read.body));
      const expected = refusalShape(await reachId(practice.token, UNKNOWN_ID), UNKNOWN_ID);
      const restore = injectTestConfigSnapshot({ cmc: { reach: { enabled: true, askBurst: 1, askRatePerMinute: 1 } } });
      try {
        for (let i = 0; i < 3; i++) {
          const res = await reachId(row.token, recA.id);
          assert.strictEqual(res.status, 404, i + ' ' + JSON.stringify(res.body));
          assert.strictEqual(refusalShape(res, recA.id), expected, 'call ' + i);
        }
      } finally {
        restore();
      }
    });

    it('[CRIDD] `create-only` on the scope stream: 404; a record off its scope stream: 404 though events.getOne returns it; a trashed record: 200; a plain shared access: 200', async function () {
      const createOnly = await appAccess([{ streamId: '*', level: 'read' }, { streamId: ridA.inviteStream, level: 'create-only' }]);
      const refused = await reachId(createOnly.token, recA.id);
      assert.strictEqual(refused.status, 404, JSON.stringify(refused.body));
      // Moved off its scope stream (onto a plain stream an app reads).
      const elsewhere = 'rid-elsewhere-' + cuid().slice(-6);
      await ensureStream(practice.streamsPath, practice.token, { id: elsewhere, name: elsewhere });
      const movedId = await plant({ streamIds: [elsewhere], type: 'consent/relationship-cmc', content: { ...recA.content } });
      const onElsewhere = await appAccess([{ streamId: elsewhere, level: 'read' }]);
      const got = await coreRequest.get(practice.eventsPath + '/' + movedId).set('Authorization', onElsewhere.token);
      assert.strictEqual(got.status, 200, 'fixture: events.getOne gives it ' + JSON.stringify(got.body));
      const moved = await reachId(onElsewhere.token, movedId);
      assert.strictEqual(moved.status, 404, JSON.stringify(moved.body));
      assert.strictEqual(refusalShape(moved, movedId), refusalShape(await reachId(practice.token, UNKNOWN_ID), UNKNOWN_ID));
      // Trashed, still readable: answered as any record.
      const trashedId = await plant({ streamIds: [ridA.inviteStream], type: 'consent/relationship-cmc', content: { ...recA.content }, trashed: true });
      const trashed = await reachId(practice.token, trashedId);
      assert.strictEqual(trashed.status, 200, JSON.stringify(trashed.body));
      const entry = await entryOf(practice.token, 'rid-a');
      assert.strictEqual(trashed.body.entry.id, entry.id);
      // A shared access the owner created, read on the scope, no managing app.
      const shared = await coreRequest.post(practice.accessesPath).set('Authorization', practice.token)
        .send({ type: 'shared', name: 'rid-shared-' + cuid().slice(-8), permissions: [{ streamId: ridA.inviteStream, level: 'read' }] });
      assert.strictEqual(shared.status, 201, JSON.stringify(shared.body));
      const viaShared = await reachId(shared.body.access.token, recA.id);
      assert.strictEqual(viaShared.status, 200, JSON.stringify(viaShared.body));
      assert.deepStrictEqual(viaShared.body.entry, { id: entry.id, scope: entry.scope, state: entry.state, delegable: entry.delegable, reach: true, sameCore: true });
    });

    it('[CRIDS] state and delegable as the roster computes them: an ended record whose reach is still true is answered `ended`; a record not delegable answers `delegable: false`', async function () {
      const active = await reachId(practice.token, recA.id);
      assert.strictEqual(active.status, 200, JSON.stringify(active.body));
      const entry = await entryOf(practice.token, 'rid-a');
      assert.strictEqual(active.body.entry.state, entry.state);
      assert.strictEqual(active.body.entry.delegable, entry.delegable);
      assert.strictEqual(active.body.entry.state, 'active');
      assert.strictEqual(active.body.entry.delegable, true, 'fixture: a delegable invite');
      // The same relationship, its record ended (the live access keeps reach on).
      const endedId = await plant({ streamIds: [ridA.inviteStream], type: 'consent/relationship-cmc', content: { ...recA.content, state: 'ended', endedAt: Date.now() / 1000, endedBy: 'requester' } });
      const ended = await reachId(practice.token, endedId);
      assert.strictEqual(ended.status, 200, JSON.stringify(ended.body));
      assert.deepStrictEqual(ended.body.entry, { ...active.body.entry, state: 'ended' });
      const notDelegable = await plant({ streamIds: [ridA.inviteStream], type: 'consent/relationship-cmc', content: { ...recA.content, delegable: false } });
      const nd = await reachId(practice.token, notDelegable);
      assert.strictEqual(nd.status, 200, JSON.stringify(nd.body));
      assert.deepStrictEqual(nd.body.entry, { ...active.body.entry, delegable: false });
    });

    it('[CRIDA] reach turned off by the patient: the lookup turns 404; an app reading `*` with `none` on the scope stream: 404', async function () {
      const rel = await relate('rid-off');
      const rec = await recordOf(rel.inviteStream);
      assert.strictEqual((await reachId(practice.token, rec.id)).status, 200, 'fixture: reach on');
      const update = await scopeUpdate(rel, { features: { reach: false } });
      assert.strictEqual((await settled(patient, update.body.event.id)).status, 'completed');
      await pollUntil('lookup follows', async () => (await reachId(practice.token, rec.id)).status === 404);
      const star = await appAccess([{ streamId: '*', level: 'read' }]);
      assert.strictEqual((await reachId(star.token, recA.id)).status, 200, 'fixture: `*` reads the record');
      const carved = await appAccess([{ streamId: '*', level: 'read' }, { streamId: ridA.inviteStream, level: 'none' }]);
      const res = await reachId(carved.token, recA.id);
      assert.strictEqual(res.status, 404, JSON.stringify(res.body));
    });
  });

  function reachAccess (token, body) {
    return coreRequest.post('/' + practice.username + '/cmc/reach/access').set('Authorization', token).send(body);
  }

  async function entryOf (token, scopeStreamName) {
    const res = await roster(token);
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    const scope = res.body.scopes.find((s) => s.name === scopeStreamName);
    assert.ok(scope != null, 'scope ' + scopeStreamName + ' in ' + JSON.stringify(res.body.scopes));
    return res.body.entries.find((e) => e.scope === scope.id);
  }

  describe('[CMCRCH-MINT] the reach access', function () {
    it('[RAS1] the roster then the mint: the token reads the granted streams on the patient account and nothing else; a second call reuses it', async function () {
      const rel = await relate('mint-ok');
      const app = await appAccess([{ streamId: rel.inviteStream, level: 'read' }, { feature: 'relationshipReach', setting: 'allowed' }]);
      const entry = await entryOf(app.token, 'mint-ok');
      const res = await reachAccess(app.token, { id: entry.id, permissions: [{ streamId: 'notes', level: 'read' }] });
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));
      assert.strictEqual(res.body.reused, false);
      const token = new URL(res.body.access.apiEndpoint).username;
      const info = await tokenLivesOn(patient, token);
      assert.strictEqual(info.clientData.cmc.role, 'reach-child');
      assert.deepStrictEqual(info.clientData.cmc.actor, { name: app.name });
      assert.strictEqual(info.clientData.cmc.group.username, practice.username);
      assert.ok(res.body.access.expires <= Date.now() / 1000 + 301, 'the default lifetime');
      assert.strictEqual((await coreRequest.get(patient.eventsPath).set('Authorization', token).query({ streams: ['notes'] })).status, 200);
      assert.notStrictEqual((await coreRequest.get(patient.eventsPath).set('Authorization', token).query({ streams: ['vitals'] })).status, 200);
      const again = await reachAccess(app.token, { id: entry.id, permissions: [{ streamId: 'notes', level: 'read' }] });
      assert.strictEqual(again.status, 200, JSON.stringify(again.body));
      assert.strictEqual(again.body.reused, true);
      assert.strictEqual(again.body.access.id, res.body.access.id);
      // the defaults: every stream the grant reads (vitals: contribute reads too)
      const def = await reachAccess(app.token, { id: entry.id });
      assert.strictEqual(def.status, 200, JSON.stringify(def.body));
      assert.notStrictEqual(def.body.access.id, res.body.access.id, 'another permission set, another child');
      const defToken = new URL(def.body.access.apiEndpoint).username;
      assert.strictEqual((await coreRequest.get(patient.eventsPath).set('Authorization', defToken).query({ streams: ['vitals'] })).status, 200);
      assert.ok(await tokenLivesOn(patient, token), 'the first child stays');
      // the ledger record holds no token
      const ledger = await coreRequest.get(practice.eventsPath).set('Authorization', practice.token).query({ streams: [':_cmc:_internal:members'] });
      assert.ok(!JSON.stringify(ledger.body).includes(token));
    });

    it('[RRU4] a grant with a carve-out and a readable stream below it: asking the parent twice answers the same access, which does not read the carve-out', async function () {
      for (const [id, parentId] of [['rru-a', null], ['rru-a-b', 'rru-a'], ['rru-a-b-c', 'rru-a-b']]) {
        await ensureStream(patient.streamsPath, patient.token, { id, name: id, ...(parentId != null ? { parentId } : {}) });
      }
      // The patient carves `rru-a-b` out of its grant and keeps `rru-a-b-c` readable.
      const rel = await relate('mint-carved', { permissions: [{ streamId: 'rru-a', level: 'read' }] });
      const carve = await scopeUpdate(rel, {
        accessId: rel.grant.id,
        newPermissions: [{ streamId: 'rru-a', level: 'read' }, { streamId: 'rru-a-b', level: 'none' }, { streamId: 'rru-a-b-c', level: 'read' }],
      });
      assert.strictEqual(carve.status, 201, JSON.stringify(carve.body));
      assert.strictEqual((await settled(patient, carve.body.event.id)).status, 'completed');
      const entry = await entryOf(practice.token, 'mint-carved');
      const ask = () => reachAccess(practice.token, { id: entry.id, scope: entry.scope, permissions: [{ streamId: 'rru-a', level: 'read' }] });
      const first = await ask();
      assert.strictEqual(first.status, 200, JSON.stringify(first.body));
      assert.strictEqual(first.body.reused, false);
      const stored = await accessById(patient, first.body.access.id);
      const streams = stored.permissions.filter((p) => p.streamId != null).map((p) => p.streamId + ':' + p.level).sort();
      assert.deepStrictEqual(streams, ['rru-a-b-c:read', 'rru-a-b:none', 'rru-a:read'], 'the accepting core restated the entry below the carve-out');
      const again = await ask();
      assert.strictEqual(again.status, 200, JSON.stringify(again.body));
      assert.strictEqual(again.body.reused, true);
      assert.strictEqual(again.body.access.id, first.body.access.id);
      const token = new URL(again.body.access.apiEndpoint).username;
      assert.strictEqual((await coreRequest.get(patient.eventsPath).set('Authorization', token).query({ streams: ['rru-a'] })).status, 200);
      assert.notStrictEqual((await coreRequest.get(patient.eventsPath).set('Authorization', token).query({ streams: ['rru-a-b'] })).status, 200);
    });

    it('[RAS2B] an access name with a tab or a run of spaces is stamped with single spaces and mints', async function () {
      await relate('mint-name');
      const created = await coreRequest.post(practice.accessesPath).set('Authorization', practice.token).send({
        type: 'app',
        name: 'Care\tApp  ' + cuid().slice(-6),
        permissions: [{ streamId: APP_ROOT + ':mint-name', level: 'read' }, { feature: 'relationshipReach', setting: 'allowed' }],
      });
      assert.strictEqual(created.status, 201, JSON.stringify(created.body));
      const app = created.body.access;
      const entry = await entryOf(app.token, 'mint-name');
      const res = await reachAccess(app.token, { id: entry.id });
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));
      const child = await accessById(patient, res.body.access.id);
      assert.strictEqual(child.clientData.cmc.actor.name, app.name.replace(/\s+/g, ' '));
    });

    it('[RAS10] audit: minted and reused rows on the requesting account; the create on the accepting account names the practice and the application; no token anywhere', async function () {
      await relate('mint-audit');
      const app = await appAccess([{ streamId: APP_ROOT + ':mint-audit', level: 'read' }, { feature: 'relationshipReach', setting: 'allowed' }]);
      const entry = await entryOf(app.token, 'mint-audit');
      const first = await reachAccess(app.token, { id: entry.id });
      assert.strictEqual(first.status, 200, JSON.stringify(first.body));
      const again = await reachAccess(app.token, { id: entry.id });
      assert.strictEqual(again.body.reused, true, JSON.stringify(again.body));
      const refused = await reachAccess(app.token, { id: 'p' + 'z'.repeat(26) });
      assert.strictEqual(refused.status, 400, JSON.stringify(refused.body));
      const token = new URL(first.body.access.apiEndpoint).username;
      const auditOf = async (actor) => {
        const res = await coreRequest.get(actor.eventsPath).set('Authorization', actor.token).query({ streams: [':_audit:'], limit: 1000 });
        assert.strictEqual(res.status, 200, JSON.stringify(res.body));
        return res.body.events;
      };
      const rows = await pollUntil('reach audit rows', async () => {
        const events = (await auditOf(practice)).filter((e) => typeof e.content?.action === 'string' && e.content.action.startsWith('cmc.reach.'));
        const actions = new Set(events.map((e) => e.content.action));
        return actions.has('cmc.reach.minted') && actions.has('cmc.reach.reused') ? events : null;
      });
      const minted = rows.find((e) => e.content.action === 'cmc.reach.minted' && e.content.record?.childAccessId === first.body.access.id);
      assert.ok(minted != null, JSON.stringify(rows.map((e) => e.content)));
      assert.strictEqual(minted.content.record.callerAccessId, app.id);
      assert.strictEqual(minted.content.record.principal, 'access:' + app.id);
      for (const actor of [practice, patient]) {
        const text = JSON.stringify(await auditOf(actor));
        assert.ok(!text.includes(token), 'no child token in the audit of ' + actor.username);
      }
      const child = await accessById(patient, first.body.access.id);
      assert.strictEqual(child.clientData.cmc.group.username, practice.username);
      assert.deepStrictEqual(child.clientData.cmc.actor, { name: app.name });
    });

    it('[RRM2A] one answer for an unknown id, a relationship without reach, a non-delegable one; refusals of the request itself', async function () {
      const off = await relate('mint-no-reach', { acceptReach: null });
      const shared = await relate('mint-shared', { accessType: 'shared' });
      const unknown = await reachAccess(practice.token, { id: 'p' + 'a'.repeat(26) });
      assert.strictEqual(unknown.status, 400, JSON.stringify(unknown.body));
      assert.deepStrictEqual(unknown.body.error.data, { id: 'cmc-reach-unavailable' });
      for (const name of ['mint-no-reach', 'mint-shared']) {
        const entry = await entryOf(practice.token, name);
        const r = await reachAccess(practice.token, { id: entry.id, scope: entry.scope });
        assert.strictEqual(r.status, 400, name + ' ' + JSON.stringify(r.body));
        assert.deepStrictEqual(r.body.error.data, { id: 'cmc-reach-unavailable' }, name);
      }
      const ok = await relate('mint-shape');
      const entry = await entryOf(practice.token, 'mint-shape');
      const write = await reachAccess(practice.token, { id: entry.id, scope: entry.scope, permissions: [{ streamId: 'notes', level: 'contribute' }] });
      assert.strictEqual(write.body.error?.data?.id, 'cmc-reach-permissions-not-subset', JSON.stringify(write.body));
      const outside = await reachAccess(practice.token, { id: entry.id, scope: entry.scope, permissions: [{ streamId: 'private', level: 'read' }] });
      assert.strictEqual(outside.body.error?.data?.id, 'cmc-reach-permissions-not-subset', JSON.stringify(outside.body));
      const long = await reachAccess(practice.token, { id: entry.id, scope: entry.scope, expireAfter: 7201 });
      assert.strictEqual(long.body.error?.data?.id, 'cmc-reach-expiry-out-of-range', JSON.stringify(long.body));
      assert.ok(off != null && shared != null && ok != null);
    });

    it('[RAS3] the patient widens the grant: the added stream can be asked; [RAS4] the patient narrows it: the withdrawn stream is refused', async function () {
      const rel = await relate('mint-widen');
      const entry = await entryOf(practice.token, 'mint-widen');
      const ask = () => reachAccess(practice.token, { id: entry.id, scope: entry.scope, permissions: [{ streamId: 'private', level: 'read' }] });
      const before = await ask();
      assert.strictEqual(before.body.error?.data?.id, 'cmc-reach-permissions-not-subset', JSON.stringify(before.body));
      const base = [{ streamId: 'vitals', level: 'contribute' }, { streamId: 'notes', level: 'read' }];
      const widen = await scopeUpdate(rel, { accessId: rel.grant.id, newPermissions: base.concat([{ streamId: 'private', level: 'read' }]) });
      assert.strictEqual(widen.status, 201, JSON.stringify(widen.body));
      assert.strictEqual((await settled(patient, widen.body.event.id)).status, 'completed');
      const widened = await ask();
      assert.strictEqual(widened.status, 200, JSON.stringify(widened.body));
      const narrow = await scopeUpdate(rel, { accessId: rel.grant.id, newPermissions: base });
      assert.strictEqual(narrow.status, 201, JSON.stringify(narrow.body));
      assert.strictEqual((await settled(patient, narrow.body.event.id)).status, 'completed');
      const after = await ask();
      assert.strictEqual(after.body.error?.data?.id, 'cmc-reach-permissions-not-subset', JSON.stringify(after.body));
    });

    it('[RAS6B] the patient turns reach off: the practice copy follows, the roster says so and the mint is unavailable', async function () {
      const rel = await relate('mint-off');
      const entry = await entryOf(practice.token, 'mint-off');
      const first = await reachAccess(practice.token, { id: entry.id, scope: entry.scope });
      assert.strictEqual(first.status, 200, JSON.stringify(first.body));
      const firstToken = new URL(first.body.access.apiEndpoint).username;
      const update = await scopeUpdate(rel, { features: { reach: false } });
      assert.strictEqual((await settled(patient, update.body.event.id)).status, 'completed');
      assert.strictEqual(await tokenLivesOn(patient, firstToken), null, 'the child is gone');
      await pollUntil('roster follows', async () => (await entryOf(practice.token, 'mint-off'))?.reach === false);
      const after = await reachAccess(practice.token, { id: entry.id, scope: entry.scope });
      assert.deepStrictEqual(after.body.error?.data, { id: 'cmc-reach-unavailable' }, JSON.stringify(after.body));
    });

    it('[RAS11B] the mint in a batch call; [RAS12B] an app access without the feature is refused 403', async function () {
      await relate('mint-batch');
      const entry = await entryOf(practice.token, 'mint-batch');
      const res = await coreRequest.post('/' + practice.username).set('Authorization', practice.token)
        .send([{ method: 'cmc.reachAccess', params: { id: entry.id, scope: entry.scope } }]);
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));
      assert.ok(typeof res.body.results[0].access?.apiEndpoint === 'string', JSON.stringify(res.body));
      const noFeature = await appAccess([{ streamId: APP_ROOT + ':mint-batch', level: 'read' }]);
      const refused = await reachAccess(noFeature.token, { id: entry.id });
      assert.strictEqual(refused.status, 403, JSON.stringify(refused.body));
      assert.strictEqual(refused.body.error.data?.id, 'cmc-reach-forbidden');
    });
  });

  describe('[CMCRCH-SWEEP] what ends a reach child', function () {
    it('[RSW4A] the principal ends (the app access that reached is deleted): its children are deleted through the grant', async function () {
      const rel = await relate('sweep-principal');
      const app = await appAccess([{ streamId: rel.inviteStream, level: 'read' }, { feature: 'relationshipReach', setting: 'allowed' }]);
      const entry = await entryOf(app.token, 'sweep-principal');
      const res = await reachAccess(app.token, { id: entry.id });
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));
      const childToken = new URL(res.body.access.apiEndpoint).username;
      const del = await coreRequest.delete(practice.accessesPath + '/' + app.id).set('Authorization', practice.token);
      assert.strictEqual(del.status, 200, JSON.stringify(del.body));
      await pollUntil('child deleted', async () => (await tokenLivesOn(patient, childToken)) == null);
    });

    it('[RSW5A] the practice ends the relationship (deletes its relationship access): the children are swept through the grant first', async function () {
      const rel = await relate('sweep-relationship');
      const entry = await entryOf(practice.token, 'sweep-relationship');
      const res = await reachAccess(practice.token, { id: entry.id, scope: entry.scope });
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));
      const childToken = new URL(res.body.access.apiEndpoint).username;
      const del = await coreRequest.delete(practice.accessesPath + '/' + rel.relationship.id).set('Authorization', practice.token);
      assert.strictEqual(del.status, 200, JSON.stringify(del.body));
      await pollUntil('child deleted', async () => (await tokenLivesOn(patient, childToken)) == null);
    });

    it('[RSW1A] the patient deletes the grant: the child is gone with it', async function () {
      const rel = await relate('sweep-grant');
      const entry = await entryOf(practice.token, 'sweep-grant');
      const res = await reachAccess(practice.token, { id: entry.id, scope: entry.scope });
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));
      const childToken = new URL(res.body.access.apiEndpoint).username;
      const del = await coreRequest.delete(patient.accessesPath + '/' + rel.grant.id).set('Authorization', patient.token);
      assert.strictEqual(del.status, 200, JSON.stringify(del.body));
      await pollUntil('child deleted', async () => (await tokenLivesOn(patient, childToken)) == null);
    });

    it('[RSW4B] the principal loses the feature (accesses.update): its children are deleted through the grant', async function () {
      const rel = await relate('sweep-lost-feature');
      const app = await appAccess([{ streamId: rel.inviteStream, level: 'read' }, { feature: 'relationshipReach', setting: 'allowed' }]);
      const entry = await entryOf(app.token, 'sweep-lost-feature');
      const res = await reachAccess(app.token, { id: entry.id });
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));
      const childToken = new URL(res.body.access.apiEndpoint).username;
      const upd = await coreRequest.put(practice.accessesPath + '/' + app.id).set('Authorization', practice.token)
        .send({ permissions: [{ streamId: rel.inviteStream, level: 'read' }] });
      assert.strictEqual(upd.status, 200, JSON.stringify(upd.body));
      await pollUntil('child deleted', async () => (await tokenLivesOn(patient, childToken)) == null);
    });

    it('[RSW4E] an app access loses the feature: a shared access it created with the feature loses it too, no longer reaches, and its children are deleted', async function () {
      const rel = await relate('sweep-managed');
      const reachPerm = { feature: 'relationshipReach', setting: 'allowed' };
      const app = await appAccess([{ streamId: rel.inviteStream, level: 'read' }, reachPerm]);
      const created = await coreRequest.post(practice.accessesPath).set('Authorization', app.token)
        .send({ type: 'shared', name: 'reach-shared-' + cuid().slice(-8), permissions: [{ streamId: rel.inviteStream, level: 'read' }, reachPerm] });
      assert.strictEqual(created.status, 201, JSON.stringify(created.body));
      const shared = created.body.access;
      const entry = await entryOf(shared.token, 'sweep-managed');
      const res = await reachAccess(shared.token, { id: entry.id });
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));
      const childToken = new URL(res.body.access.apiEndpoint).username;
      const upd = await coreRequest.put(practice.accessesPath + '/' + app.id).set('Authorization', practice.token)
        .send({ permissions: [{ streamId: rel.inviteStream, level: 'read' }] });
      assert.strictEqual(upd.status, 200, JSON.stringify(upd.body));
      const after = await accessById(practice, shared.id);
      assert.ok(!after.permissions.some((p) => p.feature === 'relationshipReach' && p.setting === 'allowed'), JSON.stringify(after.permissions));
      const refused = await roster(shared.token);
      assert.strictEqual(refused.status, 403, JSON.stringify(refused.body));
      await pollUntil('child deleted', async () => (await tokenLivesOn(patient, childToken)) == null);
    });

    it('[RSW4C] the principal loses an anchor: the children under it are deleted, those under a kept anchor stay', async function () {
      const relA = await relate('sweep-anchor-a');
      const relB = await relate('sweep-anchor-b');
      const reachPerm = { feature: 'relationshipReach', setting: 'allowed' };
      const app = await appAccess([{ streamId: relA.inviteStream, level: 'read' }, { streamId: relB.inviteStream, level: 'read' }, reachPerm]);
      const tokens = {};
      for (const name of ['sweep-anchor-a', 'sweep-anchor-b']) {
        const entry = await entryOf(app.token, name);
        const res = await reachAccess(app.token, { id: entry.id, scope: entry.scope });
        assert.strictEqual(res.status, 200, name + ' ' + JSON.stringify(res.body));
        tokens[name] = new URL(res.body.access.apiEndpoint).username;
      }
      const upd = await coreRequest.put(practice.accessesPath + '/' + app.id).set('Authorization', practice.token)
        .send({ permissions: [{ streamId: relB.inviteStream, level: 'read' }, reachPerm] });
      assert.strictEqual(upd.status, 200, JSON.stringify(upd.body));
      await pollUntil('child under the lost anchor deleted', async () => (await tokenLivesOn(patient, tokens['sweep-anchor-a'])) == null);
      assert.ok(await tokenLivesOn(patient, tokens['sweep-anchor-b']) != null, 'the child under the kept anchor stays');
    });

    it('[RRX5] a reach child expired while the application was idle: after the ledger pass the next call mints a new one, and the expired one is deleted; a record already settled with the expired child in place heals the same way', async function () {
      await relate('sweep-expired');
      const entry = await entryOf(practice.token, 'sweep-expired');
      const ask = () => reachAccess(practice.token, { id: entry.id, scope: entry.scope });
      const users = await require('business/src/users/index.ts').getUsersRepository();
      const patientUser = { id: await users.getUserIdForUsername(patient.username), username: patient.username };
      const practiceUserId = await users.getUserIdForUsername(practice.username);
      const storageLayer = await require('storage').getStorageLayer();
      const mall = await require('mall').getMall();
      const reachLedger = require('cmc/src/reachLedger.ts');
      const past = () => Math.floor(Date.now() / 1000) - 60;
      // The child expires on the patient account, its record on the practice account.
      const expire = async (childId) => {
        await new Promise((resolve, reject) => storageLayer.accesses.updateOne(patientUser, { id: childId }, { expires: past() },
          (err) => (err != null ? reject(err) : resolve())));
        const record = (await reachLedger.listRecords({ mall }, practiceUserId)).find((r) => r.childAccessId === childId);
        assert.ok(record != null, 'the record of ' + childId);
        await mall.events.updateWithMerge(practiceUserId, record.eventId, (stored) => ({ ...stored, content: { ...stored.content, expires: past() } }));
        return record;
      };
      const listedOnPatient = async () => {
        const res = await coreRequest.get(patient.accessesPath).set('Authorization', patient.token).query({ includeExpired: true });
        assert.strictEqual(res.status, 200, JSON.stringify(res.body));
        return res.body.accesses.map((a) => a.id.split(':')[0]);
      };

      const first = await ask();
      assert.strictEqual(first.status, 200, JSON.stringify(first.body));
      await expire(first.body.access.id);
      const sweeper = await require('api-server/src/methods/helpers/cmcMemberSweep.ts').buildMemberSweep();
      await sweeper.runLedgerPass(practiceUserId);
      const second = await ask();
      assert.strictEqual(second.status, 200, JSON.stringify(second.body));
      assert.strictEqual(second.body.reused, false);
      assert.notStrictEqual(second.body.access.id, first.body.access.id);
      assert.ok(!(await listedOnPatient()).includes(first.body.access.id.split(':')[0]), 'the expired child is deleted');
      assert.ok(await tokenLivesOn(patient, new URL(second.body.access.apiEndpoint).username), 'the new child opens the patient account');

      // The state an earlier release left: the record settled absent, the expired child kept under its name.
      const record = await expire(second.body.access.id);
      assert.ok(await reachLedger.setState({ mall }, practiceUserId, record.eventId, second.body.access.id, 'absent'));
      const third = await ask();
      assert.strictEqual(third.status, 200, JSON.stringify(third.body));
      assert.strictEqual(third.body.reused, false);
      assert.ok(!(await listedOnPatient()).includes(second.body.access.id.split(':')[0]), 'the expired namesake is deleted');
      assert.ok(await tokenLivesOn(patient, new URL(third.body.access.apiEndpoint).username));
    });

    it('[RSW3A] the patient narrows the grant: the reach child is narrowed with it', async function () {
      const rel = await relate('sweep-narrow');
      const entry = await entryOf(practice.token, 'sweep-narrow');
      const res = await reachAccess(practice.token, { id: entry.id, scope: entry.scope });
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));
      const childToken = new URL(res.body.access.apiEndpoint).username;
      const streamsOf = (info) => (info?.permissions ?? []).filter((p) => p.streamId != null).map((p) => p.streamId);
      const before = streamsOf(await tokenLivesOn(patient, childToken));
      assert.ok(before.includes('notes') && before.includes('vitals'), JSON.stringify(before));
      const update = await scopeUpdate(rel, { accessId: rel.grant.id, newPermissions: [{ streamId: 'vitals', level: 'contribute' }] });
      assert.strictEqual(update.status, 201, JSON.stringify(update.body));
      assert.strictEqual((await settled(patient, update.body.event.id)).status, 'completed');
      const after = await tokenLivesOn(patient, childToken);
      assert.ok(after != null, 'the child keeps what the grant still holds');
      assert.ok(!streamsOf(after).includes('notes') && streamsOf(after).includes('vitals'), JSON.stringify(after.permissions));
    });
  });

  describe('[CMCRCH-FEAT] the relationship feature', function () {
    it('[RCH3C] both sides said true on a non-delegable invite (accessType shared): reach is false on both sides and on the record', async function () {
      const rel = await relate('feat-shared', { accessType: 'shared' });
      assert.strictEqual(rel.grant.clientData.cmc.features.reach, false, JSON.stringify(rel.grant.clientData.cmc.features));
      assert.strictEqual(rel.relationship.clientData.cmc.features.reach, false, JSON.stringify(rel.relationship.clientData.cmc.features));
      const record = await recordOf(rel.inviteStream);
      assert.strictEqual(record.content.features.reach, false);
      assert.strictEqual(record.content.delegable, false);
    });

    it('[RCH3] both sides said true: the delivered accept, both relationship accesses and the record carry reach true; delegable on the record', async function () {
      const rel = await relate('feat-on');
      assert.strictEqual(rel.relationship.clientData.cmc.features.reach, true, JSON.stringify(rel.relationship.clientData.cmc.features));
      assert.strictEqual(rel.grant.clientData.cmc.features.reach, true, JSON.stringify(rel.grant.clientData.cmc.features));
      const accept = await settled(patient, rel.patientAcceptEventId);
      assert.strictEqual(accept.features?.reach, true, JSON.stringify(accept.features));
      const record = await recordOf(rel.inviteStream);
      assert.strictEqual(record.content.features.reach, true);
      assert.strictEqual(record.content.delegable, true);
      // the mirror in the practice inbox
      const mirror = await pollUntil('accept mirror', async () => {
        const r = await coreRequest.get(practice.eventsPath).set('Authorization', practice.token)
          .query({ streams: [':_cmc:inbox'], types: ['consent/accept-cmc'], limit: 100 });
        return (r.body?.events ?? []).find((e) => e.content?.inviteEventId === rel.inviteEventId);
      });
      assert.strictEqual(mirror.content.features?.reach, true, JSON.stringify(mirror.content.features));
    });

    it('[RCH3B] the offer said true, the accept was silent: reach is false on both sides and on the record', async function () {
      const rel = await relate('feat-silent', { acceptReach: null });
      const dbg = JSON.stringify({ practice: rel.relationship.clientData.cmc.features, patient: rel.grant.clientData.cmc.features });
      assert.strictEqual(rel.relationship.clientData.cmc.features.reach, false, dbg);
      assert.strictEqual(rel.grant.clientData.cmc.features.reach, false, dbg);
      assert.strictEqual((await recordOf(rel.inviteStream)).content.features.reach, false);
    });

    it('[RCH4] the patient turns reach off by a scope update: its grant, then the practice copy and the record follow; on again or another feature is refused at write', async function () {
      const rel = await relate('feat-off');
      for (const features of [{ reach: true }, { chat: false }]) {
        const refused = await scopeUpdate(rel, { features });
        assert.strictEqual(refused.status, 400, JSON.stringify(refused.body));
        assert.strictEqual(refused.body.error.data?.id ?? refused.body.error.id, 'cmc-scope-update-feature-refused', JSON.stringify(refused.body));
      }
      const res = await scopeUpdate(rel, { features: { reach: false } });
      assert.strictEqual(res.status, 201, JSON.stringify(res.body));
      const outcome = await settled(patient, res.body.event.id);
      assert.strictEqual(outcome.status, 'completed', JSON.stringify(outcome));
      assert.strictEqual((await accessById(patient, rel.grant.id)).clientData.cmc.features.reach, false);
      // the grant's permissions are unchanged
      const grant = await accessById(patient, rel.grant.id);
      assert.deepStrictEqual(grant.permissions.map((p) => p.streamId).sort(), rel.grant.permissions.map((p) => p.streamId).sort());
      await pollUntil('practice copy turned off', async () => (await accessById(practice, rel.relationship.id))?.clientData?.cmc?.features?.reach === false);
      await pollUntil('record turned off', async () => (await recordOf(rel.inviteStream))?.content?.features?.reach === false);
      // the practice side cannot turn it off on the patient's grant
      const fromPractice = await coreRequest.post(practice.eventsPath).set('Authorization', practice.token).send({
        streamIds: [rel.relationship.permissions.find((x) => /:collectors:/.test(x.streamId))?.streamId ?? rel.inviteStream],
        type: 'consent/scope-update-cmc',
        content: { features: { reach: false } },
      });
      if (fromPractice.status === 201) {
        const c = await settled(practice, fromPractice.body.event.id);
        assert.strictEqual(c.status, 'failed', JSON.stringify(c));
      }
    });
  });
});
