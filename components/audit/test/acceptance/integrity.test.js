/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
/* global assert, cuid, initTests, initCore, coreRequest, getNewFixture, charlatan */

const { integrity } = require('business');
const timestamp = require('unix-timestamp');
const { pollUntil } = require('test-helpers');

describe('[AINT] Audit events integrity', function () {
  let user, username, password, access, appAccess;
  let personalToken;
  let fixtures;
  let eventsPath, accessesPath;
  let auditedEvent;

  const streamId = 'yo';
  const now = timestamp.now();

  before(async function () {
    await initTests();
    await initCore();
    password = cuid();
    fixtures = getNewFixture();
    user = await fixtures.user(charlatan.Lorem.characters(7), {
      password
    });

    username = user.attrs.username;
    await user.stream({ id: streamId, name: 'YO' });
    access = await user.access({
      type: 'personal',
      token: cuid()
    });
    personalToken = access.attrs.token;
    await user.session(personalToken);
    user = user.attrs;
    accessesPath = '/' + username + '/accesses/';
    eventsPath = '/' + username + '/events/';

    const res = await coreRequest.post(accessesPath)
      .set('Authorization', personalToken)
      .send({ type: 'app', name: 'app access', token: 'app-access-token', permissions: [{ streamId, level: 'manage' }] });
    appAccess = res.body.access;
  });

  after(async function () {
    await fixtures.clean();
  });

  function validPost (path) { return coreRequest.post(path).set('Authorization', appAccess.token); }

  // The audit row of a call is written after its response is sent: re-read
  // until the row of `action` has landed. The reads are audited too, so only
  // that action's rows are kept.
  async function getAuditRows (token, streams, action) {
    const res = await pollUntil(
      () => coreRequest.get(eventsPath).set('Authorization', token).query({ fromTime: now, streams }),
      (res) => (res.body?.events ?? []).some((e) => e.content?.action === action)
    );
    return (res.body?.events ?? []).filter((e) => e.content?.action === action);
  }

  before(async () => {
    auditedEvent = (await validPost(eventsPath).send({ streamIds: [streamId], type: 'count/generic', content: 2 })).body.event;
  });

  it('[XLEL] created access has integrity', async () => {
    assert.ok(appAccess.integrity);
  });

  it('[ZKVC] created event has integrity', async () => {
    assert.ok(auditedEvent.integrity);
  });

  it('[WNWM] must find event integrity key and record value in the audit log ', async () => {
    const rows = await getAuditRows(appAccess.token, ':_audit:', 'events.create');
    assert.strictEqual(1, rows.length);

    const auditEvent = rows[0];
    assert.ok(auditEvent.content.record);
    assert.strictEqual(auditedEvent.integrity, auditEvent.content.record.integrity);

    const computedIntegrity = integrity.events.compute(auditedEvent);
    assert.strictEqual(computedIntegrity.integrity, auditEvent.content.record.integrity);
    assert.strictEqual(computedIntegrity.key, auditEvent.content.record.key);
  });

  it('[TKIA1] the audit record of accesses.create names the access by its key, without the hash (it covers the token)', async () => {
    const rows = await getAuditRows(personalToken, ':_audit:action-accesses.create', 'accesses.create');
    assert.strictEqual(1, rows.length);

    const auditEvent = rows[0];
    assert.ok(auditEvent.content.record);
    assert.deepStrictEqual(Object.keys(auditEvent.content.record), ['key']);
    assert.strictEqual(auditEvent.content.record.key, integrity.accesses.key(appAccess));
    assert.ok(!JSON.stringify(auditEvent).includes(appAccess.integrity.split(':').pop()), 'the hash is nowhere in the record');
  });

  it('[TKIA2] with the audit chain on, every record of the trail is chained and none is a record the access-integrity scrub would edit', async function () {
    const { hasAuditChainReads } = require('storages/interfaces/auditStorage/AuditStorage.ts');
    const auditStorage = require('storages').auditStorage;
    const trail = await auditStorage.forUser(user.id);
    if (!hasAuditChainReads(trail)) return this.skip();
    // Access writes of every kind the API offers, then an event write.
    const created = (await coreRequest.post(accessesPath).set('Authorization', personalToken)
      .send({ type: 'shared', name: 'shared ' + cuid(), permissions: [{ streamId, level: 'read' }] })).body.access;
    assert.ok(created?.id);
    const updated = await coreRequest.put(accessesPath + created.id).set('Authorization', personalToken).send({ name: 'renamed ' + cuid() });
    assert.strictEqual(updated.status, 200, JSON.stringify(updated.body));
    await coreRequest.delete(accessesPath + created.id).set('Authorization', personalToken);
    await validPost(eventsPath).send({ streamIds: [streamId], type: 'count/generic', content: 3 });
    const rows = await pollUntil(
      () => trail.auditChainRows(0, 100_000),
      (rows) => rows.some((r) => r.event?.content?.action === 'accesses.delete') &&
        rows.some((r) => r.event?.content?.action === 'accesses.update') &&
        rows.filter((r) => r.event?.content?.action === 'events.create').length >= 2
    );
    assert.deepStrictEqual(await trail.auditUnchainedRows(null, 10), [], 'no record outside the chain');
    const head = await trail.auditChainHead();
    assert.ok(head.seq >= rows.length);
    // The scrub's predicate (both engines): `record.key` LIKE 'ACCESS:%' with `record.integrity` present.
    const matching = rows.filter((r) => {
      const record = r.event?.content?.record;
      return typeof record?.key === 'string' && record.key.startsWith('ACCESS:') && record.integrity != null;
    });
    assert.deepStrictEqual(matching.map((r) => r.event.content.action), [], 'no chained record matches the scrub');
    assert.ok(rows.some((r) => typeof r.event?.content?.record?.key === 'string' && r.event.content.record.key.startsWith('ACCESS:')), 'access records were checked');
  });
});
