/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * Event ids a caller can compute (the CMC relationship record: `cmcrl_` + a
 * digest of the scope stream and the counterparty). A call naming such an id
 * by an access that cannot read the stored event answers exactly as for an id
 * that holds nothing (404 `unknown-resource`), so it cannot tell whether the
 * account has a relationship with a given person on a given scope. An access
 * that reads the event gets the usual answers; an event with a random id the
 * access cannot read is still refused with 403 `forbidden`.
 */

/* global initTests, initCore, coreRequest, getNewFixture, assert, cuid */

const fs = require('fs');
const os = require('os');
const nodePath = require('path');
const { getMall } = require('mall');
const { getUsersRepository } = require('business/src/users/index.ts');
const { isComputableEventId } = require('business/src/accesses/computableEventIds.ts');

describe('[CPID] events with a computable id: no existence answer to an access that cannot read them', function () {
  this.timeout(120_000);

  const C = require('cmc');
  const { recordIdOf } = require('cmc/src/relationshipRecord.ts');
  const APP_SCOPE = C.NS_APPS + ':cpidapp';
  const PLAIN = 'cpid-plain';
  const RELATIONSHIP = 'consent/relationship-cmc';

  let fixtures, fixturesUser, mall, username, userId;
  const tokens = {};
  const ids = {};
  const files = {};

  function eventPath (id) { return '/' + username + '/events/' + id; }
  function counterparty (name) { return { username: name, host: 'cpid.example.com' }; }
  // The answer with what legitimately differs taken out: the id named (in the
  // message) and the server's meta.
  function shapeOf (res, id) {
    const body = structuredClone(res.body ?? {});
    delete body.meta;
    if (typeof body.error?.message === 'string') body.error.message = body.error.message.split(id).join('<id>');
    return { status: res.status, body };
  }
  function recordContent (name) {
    return {
      counterparty: counterparty(name),
      scopeStreamId: APP_SCOPE,
      appCode: 'cpidapp',
      inviteEventId: null,
      mode: 'single-use',
      membership: false,
      features: { chat: false, systemMessaging: false, reach: false },
      state: 'live',
      acceptedAt: Date.now() / 1000
    };
  }
  async function createWithFile (event) {
    const tmp = nodePath.join(os.tmpdir(), 'cpid-' + process.pid + '-' + cuid() + '.txt');
    fs.writeFileSync(tmp, 'a file');
    try {
      return await mall.events.createWithAttachments(userId, event,
        [{ fileName: 'file.txt', type: 'text/plain', size: 6, attachmentData: fs.createReadStream(tmp) }]);
    } finally {
      fs.unlinkSync(tmp);
    }
  }
  // Every by-id call, on `id` (and `fileId` for the attachment calls).
  function byIdCalls (token, id, fileId) {
    return [
      { name: 'events.getOne', run: () => coreRequest.get(eventPath(id)).set('Authorization', token) },
      { name: 'events.getOne with history', run: () => coreRequest.get(eventPath(id)).query({ includeHistory: true }).set('Authorization', token) },
      { name: 'events.update', run: () => coreRequest.put(eventPath(id)).set('Authorization', token).send({ description: 'changed' }) },
      { name: 'events.delete', run: () => coreRequest.delete(eventPath(id)).set('Authorization', token) },
      { name: 'attachment read', run: () => coreRequest.get(eventPath(id) + '/' + fileId).set('Authorization', token) },
      { name: 'events.deleteAttachment', run: () => coreRequest.delete(eventPath(id) + '/' + fileId).set('Authorization', token) }
    ];
  }

  before(async function () {
    await initTests();
    await initCore();
    fixtures = getNewFixture();
    mall = await getMall();
    username = 'cpid' + cuid().toLowerCase().slice(-10);
    tokens.personal = cuid();
    fixturesUser = await fixtures.user(username);
    await fixturesUser.access({ token: tokens.personal, type: 'personal' });
    await fixturesUser.session(tokens.personal);
    await fixturesUser.stream({ id: PLAIN, name: 'plain' });
    userId = await (await getUsersRepository()).getUserIdForUsername(username);
    await C.provisionUserStreams({ mall, userId, logger: { info () {}, warn () {}, debug () {}, error () {} } });
    const scope = await coreRequest.post('/' + username + '/streams').set('Authorization', tokens.personal)
      .send({ id: APP_SCOPE, parentId: C.NS_APPS, name: 'cpid app' });
    assert.strictEqual(scope.status, 201, JSON.stringify(scope.body));

    // Relationship records at their computed ids: one live, one with a file,
    // one trashed. The absent id is computed the same way for a person the
    // account has no relationship with.
    ids.record = recordIdOf(APP_SCOPE, counterparty('alice'));
    await mall.events.create(userId, { id: ids.record, streamIds: [APP_SCOPE], type: RELATIONSHIP, content: recordContent('alice') });
    ids.recordWithFile = recordIdOf(APP_SCOPE, counterparty('bob'));
    const withFile = await createWithFile({ id: ids.recordWithFile, streamIds: [APP_SCOPE], type: RELATIONSHIP, content: recordContent('bob') });
    files.recordWithFile = withFile.attachments[0].id;
    ids.trashedRecord = recordIdOf(APP_SCOPE, counterparty('carol'));
    await mall.events.create(userId, { id: ids.trashedRecord, streamIds: [APP_SCOPE], type: RELATIONSHIP, content: recordContent('carol'), trashed: true });
    ids.absent = recordIdOf(APP_SCOPE, counterparty('nobody'));
    // A random id on the same stream, with a file.
    const random = await createWithFile({ streamIds: [APP_SCOPE], type: 'note/txt', content: 'random id' });
    ids.random = random.id;
    files.random = random.attachments[0].id;

    // `outsider` manages another stream and cannot read the scope; `scopeReader`
    // reads it (and contributes to it).
    tokens.outsider = cuid();
    await fixturesUser.access({ token: tokens.outsider, type: 'app', permissions: [{ streamId: PLAIN, level: 'manage' }] });
    tokens.scopeReader = cuid();
    await fixturesUser.access({ token: tokens.scopeReader, type: 'app', permissions: [{ streamId: APP_SCOPE, level: 'contribute' }] });
  });

  after(async function () {
    if (fixtures != null) {
      try { await fixtures.clean(); } catch (_e) { /* best-effort */ }
    }
  });

  it('[CPI1] the CMC derived ids are computable, a random id is not', function () {
    assert.ok(isComputableEventId(ids.record));
    assert.ok(isComputableEventId(recordIdOf(APP_SCOPE, counterparty('alice'), 2)));
    assert.ok(isComputableEventId(require('cmc/src/reachLedger.ts').recordIdOf('p', 'a', 'd')));
    assert.ok(isComputableEventId(require('cmc/src/memberLedger.ts').pairEventIdOf('m', 'r')));
    assert.ok(isComputableEventId(require('cmc/src/memberPseudonym.ts').PSEUDONYM_KEY_EVENT_ID));
    assert.ok(isComputableEventId(require('cmc/src/reachIds.ts').REACH_KEY_EVENT_ID));
    assert.ok(!isComputableEventId(cuid()));
    assert.ok(!isComputableEventId(ids.random));
    assert.ok(!isComputableEventId(null));
  });

  it('[CPI2] an existing record the access cannot read answers each by-id call exactly as an absent record id (404)', async function () {
    const cases = [
      { id: ids.record, fileId: files.recordWithFile },
      { id: ids.recordWithFile, fileId: files.recordWithFile },
      { id: ids.trashedRecord, fileId: files.recordWithFile }
    ];
    for (const { id, fileId } of cases) {
      const existing = byIdCalls(tokens.outsider, id, fileId);
      const absent = byIdCalls(tokens.outsider, ids.absent, fileId);
      for (let i = 0; i < existing.length; i++) {
        const label = existing[i].name + ' / ' + id;
        const got = await existing[i].run();
        const missing = await absent[i].run();
        assert.strictEqual(missing.status, 404, 'control, absent id: ' + label + ': ' + JSON.stringify(missing.body));
        assert.strictEqual(missing.body.error?.id, 'unknown-resource', 'control, absent id: ' + label);
        assert.deepStrictEqual(shapeOf(got, id), shapeOf(missing, ids.absent), label);
      }
    }
    // Nothing was changed through those calls.
    const stored = await mall.events.getOne(userId, ids.recordWithFile);
    assert.strictEqual(stored.description, undefined);
    assert.ok(!stored.trashed);
    assert.strictEqual(stored.attachments?.length, 1);
  });

  it('[CPI3] an access that reads the record gets the usual answers', async function () {
    const personal = await coreRequest.get(eventPath(ids.record)).set('Authorization', tokens.personal);
    assert.strictEqual(personal.status, 200, JSON.stringify(personal.body));
    assert.strictEqual(personal.body.event?.id, ids.record);
    const read = await coreRequest.get(eventPath(ids.recordWithFile)).set('Authorization', tokens.scopeReader);
    assert.strictEqual(read.status, 200, JSON.stringify(read.body));
    assert.strictEqual(read.body.event?.id, ids.recordWithFile);
    const file = await coreRequest.get(eventPath(ids.recordWithFile) + '/' + files.recordWithFile).set('Authorization', tokens.scopeReader);
    assert.strictEqual(file.status, 200, JSON.stringify(file.body));
    const trashed = await coreRequest.get(eventPath(ids.trashedRecord)).set('Authorization', tokens.scopeReader);
    assert.strictEqual(trashed.status, 200, JSON.stringify(trashed.body));
    // The server writes the record: an app access that reads it is refused
    // its writes with the plugin's own answer, not as for a missing event.
    const writes = [
      coreRequest.put(eventPath(ids.record)).set('Authorization', tokens.scopeReader).send({ description: 'changed' }),
      coreRequest.delete(eventPath(ids.record)).set('Authorization', tokens.scopeReader),
      coreRequest.delete(eventPath(ids.recordWithFile) + '/' + files.recordWithFile).set('Authorization', tokens.scopeReader)
    ];
    for (const res of await Promise.all(writes)) {
      assert.strictEqual(res.status, 403, JSON.stringify(res.body));
      assert.strictEqual(res.body.error?.id, 'forbidden', JSON.stringify(res.body));
      assert.strictEqual(res.body.error?.data?.id, 'cmc-protected-event-write', JSON.stringify(res.body));
    }
  });

  it('[CPI4] an event with a random id the access cannot read is still refused with 403 forbidden', async function () {
    for (const call of byIdCalls(tokens.outsider, ids.random, files.random)) {
      const res = await call.run();
      assert.strictEqual(res.status, 403, call.name + ': ' + JSON.stringify(res.body));
      assert.strictEqual(res.body.error?.id, 'forbidden', call.name + ': ' + JSON.stringify(res.body));
    }
    const missing = await coreRequest.get(eventPath(cuid())).set('Authorization', tokens.outsider);
    assert.strictEqual(missing.status, 404, 'control, absent random id: ' + JSON.stringify(missing.body));
  });
});
