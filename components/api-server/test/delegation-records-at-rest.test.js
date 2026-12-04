/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * The credentials the delegation records keep are stored sealed, against the
 * engine the run selects (STORAGE_ENGINE), through the real flows (same-core
 * invite, accept, token, account creation, detach): the stored content holds
 * `sealed:` strings and no URL with a user part, the API returns neither, a
 * record of an earlier release is sealed at its first read, a value that does
 * not open makes the relationship unusable without failing anything.
 */

/* global initTests, initCore, coreRequest, getNewFixture, assert, cuid */

const FIELDS = ['notifyApiEndpoint', 'controlApiEndpoint', 'capabilityUrl'];
const CREDENTIAL_URL = /:\/\/[^/@"]+@/;

describe('[PCDR] delegation records: credentials sealed at rest (in-process integration)', function () {
  this.timeout(60_000);

  let alice, bob; // alice: the delegate (A), bob: the controlled account (B)
  let fixtures, mall, delegation, integrity, usersRepository;
  const kidUsername = 'pcdrkid-' + cuid().slice(-8);
  let inviteMirror; // alice's mirror as stored during the invite

  before(async function () {
    await initTests();
    await initCore();
    await require('api-server/src/methods/delegations.ts').default(global.app.api);
    mall = await require('mall').getMall();
    delegation = require('delegation');
    integrity = require('business/src/integrity/index.ts').default;
    usersRepository = await require('business/src/users/index.ts').getUsersRepository();
    fixtures = getNewFixture();
    bob = await makeActor('pcdrbob-' + cuid().slice(-8));
    alice = await makeActor('pcdralice-' + cuid().slice(-8));
    const req = await coreRequest.post(bob.delegationsPath + '/attach-request').set('Authorization', bob.token).send({ delegateUsername: alice.username });
    assert.strictEqual(req.status, 201, JSON.stringify(req.body));
    inviteMirror = (await stored(alice.id, delegation.ET_MIRROR))[0];
    const acc = await coreRequest.post(alice.delegationsPath + '/controlled/' + bob.username + '/accept').set('Authorization', alice.token).send({});
    assert.strictEqual(acc.status, 200, JSON.stringify(acc.body));
  });

  after(async function () {
    try {
      const kidId = await usersRepository.getUserIdForUsername(kidUsername);
      if (kidId != null) await usersRepository.deleteOne(kidId, kidUsername);
    } catch (_e) { /* best-effort */ }
    if (fixtures != null) { try { await fixtures.clean(); } catch (_e) { /* best-effort */ } }
  });

  async function makeActor (username) {
    const token = cuid();
    const u = await fixtures.user(username);
    await u.access({ token, type: 'personal' });
    await u.session(token);
    return {
      id: u.attrs.id,
      username,
      token,
      eventsPath: '/' + username + '/events',
      streamsPath: '/' + username + '/streams',
      delegationsPath: '/' + username + '/delegations',
    };
  }

  /** The records of `type` of an account, as stored (not opened). */
  async function stored (userId, type) {
    const streamId = type === delegation.ET_ANCHOR ? delegation.store.listAnchorsStored : delegation.store.listMirrorsStored;
    return await streamId(mall, userId);
  }
  /** Overwrite one stored field (as a write to the database would), no version. */
  async function rawSet (userId, eventId, field, value) {
    await mall.events.updateWithMerge(userId, eventId, (s) => ({ ...s, content: { ...s.content, [field]: value } }), undefined, { skipVersioning: true });
  }
  const sealed = (v) => typeof v === 'string' && v.startsWith('sealed:');
  function holdsNoCredential (what, value) {
    assert.ok(!CREDENTIAL_URL.test(JSON.stringify(value)), what + ': ' + JSON.stringify(value));
  }
  function noField (what, body) {
    const text = JSON.stringify(body);
    for (const f of FIELDS) assert.ok(!text.includes(f), what + ' returns ' + f + ': ' + text);
    assert.ok(!text.includes('sealed:'), what + ' returns a sealed value: ' + text);
  }

  it('[PCDR1] [PCDR8] invite then accept: the stored records hold sealed credentials only, the invite capability gone from the head; a token is obtained', async function () {
    assert.ok(sealed(inviteMirror.content.capabilityUrl), 'invite: ' + JSON.stringify(inviteMirror.content));
    holdsNoCredential('invite mirror', inviteMirror);
    const [anchor] = await stored(bob.id, delegation.ET_ANCHOR);
    const [mirror] = await stored(alice.id, delegation.ET_MIRROR);
    assert.ok(sealed(anchor.content.notifyApiEndpoint), JSON.stringify(anchor.content));
    assert.ok(sealed(mirror.content.controlApiEndpoint), JSON.stringify(mirror.content));
    assert.ok(!('capabilityUrl' in mirror.content), '[PCDR8] the accept removed it: ' + JSON.stringify(mirror.content));
    holdsNoCredential('anchor', anchor);
    holdsNoCredential('mirror', mirror);
    if (integrity.events.isActive) assert.strictEqual(mirror.integrity, integrity.events.hash(mirror), 'the integrity covers the stored form');
    const tok = await coreRequest.post(alice.delegationsPath + '/controlled/' + bob.username + '/token').set('Authorization', alice.token).send({});
    assert.strictEqual(tok.status, 200, JSON.stringify(tok.body));
  });

  it('[PCDR1] account creation by a delegate: the anchor and the mirror hold sealed credentials only', async function () {
    const res = await coreRequest.post(alice.delegationsPath + '/controlled').set('Authorization', alice.token).send({ username: kidUsername });
    assert.strictEqual(res.status, 201, JSON.stringify(res.body));
    const kidId = await usersRepository.getUserIdForUsername(kidUsername);
    const [anchor] = await stored(kidId, delegation.ET_ANCHOR);
    const mirror = (await stored(alice.id, delegation.ET_MIRROR)).find((m) => m.content.controlled?.username === kidUsername);
    assert.ok(sealed(anchor.content.notifyApiEndpoint), JSON.stringify(anchor.content));
    assert.ok(sealed(mirror.content.controlApiEndpoint), JSON.stringify(mirror.content));
    holdsNoCredential('anchor', anchor);
    holdsNoCredential('mirror', mirror);
  });

  it('[PCDR5] no API result holds one of the fields or a sealed value', async function () {
    const [mirror] = await stored(alice.id, delegation.ET_MIRROR);
    noField('delegations delegates', (await coreRequest.get(bob.delegationsPath + '/delegates').set('Authorization', bob.token)).body);
    noField('delegations controlled', (await coreRequest.get(alice.delegationsPath + '/controlled').set('Authorization', alice.token)).body);
    noField('events.get internal', (await coreRequest.get(alice.eventsPath).set('Authorization', alice.token)
      .query({ streams: [delegation.NS_INTERNAL], state: 'all' })).body);
    noField('events.get', (await coreRequest.get(alice.eventsPath).set('Authorization', alice.token).query({ state: 'all', limit: 1000 })).body);
    noField('events.getOne with history', (await coreRequest.get(alice.eventsPath + '/' + mirror.id).set('Authorization', alice.token)
      .query({ includeHistory: true })).body);
    noField('streams.get', (await coreRequest.get(alice.streamsPath).set('Authorization', alice.token).query({ state: 'all' })).body);
  });

  it('[PCDR2] a record of an earlier release (clear): its first read seals it in place, modified unchanged, integrity verifies; a second read writes nothing', async function () {
    const [mirror] = await stored(alice.id, delegation.ET_MIRROR).then((l) => l.filter((m) => m.content.controlled?.username === bob.username));
    const clear = (await delegation.store.findMirrorByRelId(mall, alice.id, mirror.content.relId)).content.controlApiEndpoint;
    assert.ok(CREDENTIAL_URL.test(clear), 'premise: the opened value');
    await rawSet(alice.id, mirror.id, 'controlApiEndpoint', clear);
    const before = (await stored(alice.id, delegation.ET_MIRROR)).find((m) => m.id === mirror.id);
    assert.strictEqual(before.content.controlApiEndpoint, clear, 'premise: seeded in clear');
    const historyBefore = mall.events.getHistory != null ? (await mall.events.getHistory(alice.id, mirror.id)).length : 0;
    const tok = await coreRequest.post(alice.delegationsPath + '/controlled/' + bob.username + '/token').set('Authorization', alice.token).send({});
    assert.strictEqual(tok.status, 200, 'the clear value is used: ' + JSON.stringify(tok.body));
    const after = (await stored(alice.id, delegation.ET_MIRROR)).find((m) => m.id === mirror.id);
    assert.ok(sealed(after.content.controlApiEndpoint), JSON.stringify(after.content));
    assert.strictEqual(after.modified, before.modified, 'modified unchanged');
    if (integrity.events.isActive) assert.strictEqual(after.integrity, integrity.events.hash(after));
    // Holds only with versioning.forceKeepHistory on (not in the test config): the unit test [PCDR2] asserts the option.
    if (mall.events.getHistory != null) assert.strictEqual((await mall.events.getHistory(alice.id, mirror.id)).length, historyBefore, 'no version added');
    await delegation.store.findMirrorByRelId(mall, alice.id, mirror.content.relId);
    const again = (await stored(alice.id, delegation.ET_MIRROR)).find((m) => m.id === mirror.id);
    assert.strictEqual(again.content.controlApiEndpoint, after.content.controlApiEndpoint, 'a second read writes nothing');
  });

  it('[PCDR14] the operator passes on this engine: unprotect writes the values back (read without a seal), seal-records under a previous key then rekey', async function () {
    const config = await require('@pryv/boiler').getConfig();
    const current = require('business/src/accesses/tokenProtection.ts').resolveTokenProtection(config);
    const sealWith = (tp) => delegation.configureRecordSeal(tp == null ? null : { seal: (c, v) => tp.sealSecret(c, v), open: (c, s) => tp.openSecret(c, s) });
    const walk = delegation.recordWalk;
    const users = [alice.id, bob.id];
    const mirrorOfBob = async () => (await stored(alice.id, delegation.ET_MIRROR)).find((m) => m.content.controlled?.username === bob.username);
    try {
      // rollback aid: clear values written back, integrity recomputed
      const opened = await walk.openRecords(mall, users);
      assert.deepStrictEqual(opened.failed, []);
      assert.deepStrictEqual(opened.unreadable, []);
      assert.ok(opened.records >= 2, JSON.stringify(opened));
      const clearMirror = await mirrorOfBob();
      assert.ok(CREDENTIAL_URL.test(clearMirror.content.controlApiEndpoint), JSON.stringify(clearMirror.content));
      if (integrity.events.isActive) assert.strictEqual(clearMirror.integrity, integrity.events.hash(clearMirror));
      const [clearAnchor] = await stored(bob.id, delegation.ET_ANCHOR);
      assert.ok(CREDENTIAL_URL.test(clearAnchor.content.notifyApiEndpoint));
      // a process without seal (the previous image) reads them
      sealWith(null);
      const read = await delegation.store.findMirrorByRelId(mall, alice.id, clearMirror.content.relId);
      assert.strictEqual(read.content.controlApiEndpoint, clearMirror.content.controlApiEndpoint);
      // seal-records under a previous key, then rekey to the configured one
      const previous = require('business/src/accesses/tokenProtection.ts').createTokenProtection('pcdr14-previous-' + cuid());
      sealWith(previous);
      assert.ok((await walk.sealRecords(mall, users)).records >= 2);
      let counts = await walk.countRecords(mall, users, current.kid);
      assert.deepStrictEqual([counts.clear, counts.failedAccounts], [0, []], JSON.stringify(counts));
      assert.ok(counts.sealedOtherKeys[previous.kid] >= 2, JSON.stringify(counts));
      sealWith(current);
      const rk = await walk.rekeyRecords(mall, users, [previous], current);
      assert.deepStrictEqual([rk.skipped, rk.unreadable, rk.failed], [0, [], []], JSON.stringify(rk));
      counts = await walk.countRecords(mall, users, current.kid);
      assert.deepStrictEqual([counts.clear, counts.sealedOtherKeys], [0, {}], JSON.stringify(counts));
      const mirror = await mirrorOfBob();
      if (integrity.events.isActive) assert.strictEqual(mirror.integrity, integrity.events.hash(mirror));
      const tok = await coreRequest.post(alice.delegationsPath + '/controlled/' + bob.username + '/token').set('Authorization', alice.token).send({});
      assert.strictEqual(tok.status, 200, 'the relationship works after the passes: ' + JSON.stringify(tok.body));
    } finally {
      sealWith(current);
    }
  });

  it('[PCDR15] backup and restore of the account\'s events: the export holds the records sealed, a restore writes them back as exported and the relationship works', async function () {
    const storageLayer = await require('storage').getStorageLayer();
    const cb = (resolve, reject) => (err, res) => (err != null ? reject(err) : resolve(res));
    const exported = await new Promise((resolve, reject) => storageLayer.events.exportAll({ id: alice.id }, cb(resolve, reject)));
    const records = exported.filter((e) => e?.type === delegation.ET_MIRROR);
    assert.ok(records.length >= 1, 'premise: the export holds the mirrors: ' + exported.map((e) => e?.type));
    for (const r of records) holdsNoCredential('exported record', r);
    const exportedMirror = records.find((m) => m.content?.controlled?.username === bob.username && m.headId == null);
    assert.ok(sealed(exportedMirror?.content?.controlApiEndpoint), JSON.stringify(exportedMirror?.content));
    await new Promise((resolve, reject) => storageLayer.events.clearAll({ id: alice.id }, cb(resolve, reject)));
    assert.strictEqual((await stored(alice.id, delegation.ET_MIRROR)).length, 0, 'premise: the events are gone');
    await new Promise((resolve, reject) => storageLayer.events.importAll({ id: alice.id }, exported, cb(resolve, reject)));
    const restored = (await stored(alice.id, delegation.ET_MIRROR)).find((m) => m.id === exportedMirror.id);
    assert.strictEqual(restored?.content?.controlApiEndpoint, exportedMirror.content.controlApiEndpoint, 'written back as exported');
    const tok = await coreRequest.post(alice.delegationsPath + '/controlled/' + bob.username + '/token').set('Authorization', alice.token).send({});
    assert.strictEqual(tok.status, 200, 'the restored record opens: ' + JSON.stringify(tok.body));
  });

  it('[PCDR3] a tampered credential: getToken answers "not active", a detach completes without notice, nothing throws', async function () {
    const mirror = (await stored(alice.id, delegation.ET_MIRROR)).find((m) => m.content.controlled?.username === bob.username);
    const tamper = (v) => v.slice(0, -6) + (v.slice(-6, -5) === 'A' ? 'B' : 'A') + v.slice(-5);
    const goodControl = mirror.content.controlApiEndpoint;
    await rawSet(alice.id, mirror.id, 'controlApiEndpoint', tamper(goodControl));
    const tok = await coreRequest.post(alice.delegationsPath + '/controlled/' + bob.username + '/token').set('Authorization', alice.token).send({});
    assert.strictEqual(tok.status, 410, JSON.stringify(tok.body));
    assert.strictEqual(tok.body.error.id, 'delegation-not-active');
    await rawSet(alice.id, mirror.id, 'controlApiEndpoint', goodControl);

    const [anchor] = await stored(bob.id, delegation.ET_ANCHOR);
    await rawSet(bob.id, anchor.id, 'notifyApiEndpoint', tamper(anchor.content.notifyApiEndpoint));
    const det = await coreRequest.delete(bob.delegationsPath + '/delegates/' + alice.username).set('Authorization', bob.token);
    assert.strictEqual(det.status, 200, JSON.stringify(det.body));
    assert.strictEqual((await stored(bob.id, delegation.ET_ANCHOR)).length, 0, 'the anchor is gone');
    assert.ok((await stored(alice.id, delegation.ET_MIRROR)).some((m) => m.id === mirror.id),
      'no notice reached the delegate: its mirror is left to the lazy reconciliation');
  });
});
