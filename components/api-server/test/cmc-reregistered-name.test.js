/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * [CRN] a consent relationship and a name registered again (pinning tests).
 *
 * An account of a relationship erased without its revoke notice reaching the
 * counterparty, its name then registered by a new account: what the
 * counterparty still holds (its relationship token on the erased account)
 * reaches nothing on the new one, over HTTP and over the in-process delivery;
 * and the new account holds nothing that reaches the counterparty. Every
 * relationship delivery carries the relationship's own token, which only the
 * account it was made with held.
 */

/* global initTests, initCore, coreRequest, getNewFixture, assert, cuid */

describe('[CRN] consent relationship: a name registered again reaches nothing of the old relationship', function () {
  this.timeout(60_000);

  let fixtures, usersRepository, mall, config;

  before(async function () {
    await initTests();
    await initCore();
    config = await require('@pryv/boiler').getConfig();
    fixtures = getNewFixture();
    usersRepository = await require('business/src/users/index.ts').getUsersRepository();
    mall = await require('api-server/src/methods/helpers/cmcMall.ts').buildMallForCmc();
  });

  after(async function () {
    if (fixtures != null) { try { await fixtures.clean(); } catch (_e) { /* best-effort */ } }
  });

  async function makeActor (prefix, username) {
    const name = username ?? (prefix + '-' + cuid().slice(-8).toLowerCase());
    const token = cuid();
    const u = await fixtures.user(name);
    await u.access({ token, type: 'personal' });
    await u.session(token);
    return { username: name, token, id: await usersRepository.getUserIdForUsername(name) };
  }

  /** The relationship access the counterparty holds on `account` (write into its inbox), as a handshake leaves it. */
  async function counterpartyAccess (account, counterparty) {
    const access = await mall.accesses.create(account.id, {
      type: 'shared',
      name: 'crn-' + cuid().slice(-6),
      permissions: [{ streamId: ':_cmc:inbox', level: 'create-only' }],
      clientData: { cmc: { role: 'counterparty', appCode: 'crn', scopeStreamId: ':_cmc:apps:crn:x', counterparty: { username: counterparty.username, host: 'local' } } },
    });
    return access.token;
  }

  const notice = { streamIds: [':_cmc:inbox'], type: 'consent/back-channel-cmc', content: { message: 'crn' } };

  async function inboxEvents (account) {
    try {
      return await mall.events.get(account.id, { streams: [{ any: [':_cmc:inbox'] }] }) || [];
    } catch (_e) {
      return [];
    }
  }

  it('[CRN01] the counterparty\'s token on the erased account answers 403 invalid-access-token on the new account and writes nothing, over HTTP and in-process', async function () {
    const doctor = await makeActor('crnd');
    const patient = await makeActor('crnp');
    const token = await counterpartyAccess(patient, doctor);
    const before = await coreRequest.post('/' + patient.username + '/events').set('Authorization', token).send(notice);
    assert.notStrictEqual(before.body.error?.id, 'invalid-access-token', 'the token works before: ' + JSON.stringify(before.body));

    await usersRepository.deleteOne(patient.id, patient.username);
    const again = await makeActor(null, patient.username);
    const inboxBefore = (await inboxEvents(again)).length;

    const overHttp = await coreRequest.post('/' + patient.username + '/events').set('Authorization', token).send(notice);
    assert.strictEqual(overHttp.status, 403, JSON.stringify(overHttp.body));
    assert.strictEqual(overHttp.body.error?.id, 'invalid-access-token');

    const { localFirstFetch } = require('api-server/src/methods/helpers/localDelivery.ts');
    const fetch = localFirstFetch(global.app.api, await require('storage').getStorageLayer(), async () => { throw new Error('no network call expected'); });
    const url = config.get('service:api').replace('{username}', patient.username) + 'events';
    const inProcess = await fetch(url, { method: 'POST', headers: { authorization: token, 'content-type': 'application/json' }, body: JSON.stringify(notice) });
    assert.strictEqual(inProcess.status, 403, JSON.stringify(await inProcess.clone().json()));
    assert.strictEqual((await inProcess.json()).error?.id, 'invalid-access-token');

    assert.strictEqual((await inboxEvents(again)).length, inboxBefore, 'nothing written on the new account');
  });

  it('[CRN02] the new holder of the name holds nothing that reaches the counterparty: its tokens are refused there', async function () {
    const doctor = await makeActor('crnd');
    const patient = await makeActor('crnp');
    await counterpartyAccess(doctor, patient);
    await usersRepository.deleteOne(patient.id, patient.username);
    const again = await makeActor(null, patient.username);
    const relationshipAccesses = (await mall.accesses.get(again.id, {})).filter((a) => a.clientData?.cmc != null);
    assert.deepStrictEqual(relationshipAccesses, [], 'no relationship access on the new account');
    const res = await coreRequest.post('/' + doctor.username + '/events').set('Authorization', again.token).send(notice);
    assert.strictEqual(res.status, 403, JSON.stringify(res.body));
    assert.strictEqual(res.body.error?.id, 'invalid-access-token');
  });
});
