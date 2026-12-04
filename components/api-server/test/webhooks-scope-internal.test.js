/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
/* global initTests, initCore, coreRequest, getNewFixture, assert, cuid */

/**
 * [WHSI] A notification scope naming a plugin-internal stream (CMC or account
 * delegation) is refused, as events.get never returns those records; a stored
 * one is dropped at the webhook's next rescope.
 */
describe('[WHSI] webhook scopes on plugin-internal streams', function () {
  let fixtures, username, personalToken, appToken, userId;
  const INTERNAL = [':_cmc:_internal', ':_cmc:_internal:retries', ':_delegation:_internal', ':_delegation:_internal:x',
    // with the do-not-expand marker (the root stream alone)
    ':_cmc:_internal#', ':_delegation:_internal#'];

  before(async function () {
    await initTests();
    await initCore();
    fixtures = getNewFixture();
    username = cuid();
    personalToken = cuid();
    const user = await fixtures.user(username);
    await user.stream({ id: 'whsi-s', name: 'S' });
    await user.access({ type: 'personal', token: personalToken });
    await user.session(personalToken);
    // Webhooks are created by app accesses; this one reads every stream, so a
    // refusal below is the scope's, not the access's reach.
    appToken = cuid();
    await user.access({ type: 'app', token: appToken, name: 'whsi-app', permissions: [{ streamId: '*', level: 'read' }] });
    userId = await (await require('business/src/users/index.ts').getUsersRepository()).getUserIdForUsername(username);
  });

  after(async function () {
    await fixtures.clean();
  });

  function create (scopes) {
    return coreRequest.post(`/${username}/webhooks`).set('Authorization', appToken).send({ url: 'https://whsi.example/hook-' + cuid(), scopes });
  }

  async function repo () {
    const storage = await require('storage').getStorageLayer();
    return new (require('business').webhooks.Repository)(storage.webhooks, storage.events, storage.accesses);
  }

  it('[WHSI1] create and update: a scope naming an internal stream (bare id, any, all) is refused 400', async function () {
    for (const id of INTERNAL) {
      for (const streams of [[id], [{ any: [id] }], [{ any: ['whsi-s'], all: [id] }]]) {
        const res = await create({ a: { kind: 'events', query: { streams } } });
        assert.strictEqual(res.status, 400, id + ' ' + JSON.stringify(streams) + ': ' + JSON.stringify(res.body));
        assert.strictEqual(res.body.error?.id, 'invalid-parameters-format');
      }
    }
    const ok = await create({ a: { kind: 'events', query: { streams: [{ any: ['whsi-s'], not: [':_cmc:_internal'] }] } } });
    assert.strictEqual(ok.status, 201, 'a `not` on an internal stream is accepted: ' + JSON.stringify(ok.body));
    const upd = await coreRequest.put(`/${username}/webhooks/${ok.body.webhook.id}`).set('Authorization', appToken)
      .send({ scopes: { b: { kind: 'events', query: { streams: [':_delegation:_internal'] } } } });
    assert.strictEqual(upd.status, 400, JSON.stringify(upd.body));
  });

  it('[WHSI2] a stored scope naming an internal stream is dropped at the next rescope (a stream change); the webhook keeps its other scopes', async function () {
    const created = await create({ keep: { kind: 'events', query: { streams: ['whsi-s'] } } });
    assert.strictEqual(created.status, 201, JSON.stringify(created.body));
    const hookId = created.body.webhook.id;
    const r = await repo();
    const hook = await r.getById({ id: userId, username }, hookId);
    // As stored by an earlier release, before scopes on internal streams were refused.
    const scopes = { ...hook.scopes, internal: { kind: 'events', query: { streams: [':_cmc:_internal'] }, prepared: { streams: [[{ any: [':_cmc:_internal'] }]] } } };
    await hook.update({ scopes });
    const child = await coreRequest.post(`/${username}/streams`).set('Authorization', personalToken).send({ id: 'whsi-c-' + cuid(), name: 'C', parentId: 'whsi-s' });
    assert.strictEqual(child.status, 201, JSON.stringify(child.body));
    const after = await r.getById({ id: userId, username }, hookId);
    assert.deepStrictEqual(Object.keys(after.scopes), ['keep']);
    assert.strictEqual(after.state, 'active');
  });
});
