/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
/* global initTests, initCore, coreRequest, getNewFixture, assert, cuid */

const { MethodContext } = require('business/src/MethodContext.ts');

/**
 * [WHRF] Webhook scopes resolved again (after an access update, after a stream
 * change) when one scope fails for a reason that is not a refusal: that
 * webhook keeps its stored scopes and stays active, the other webhooks are
 * handled all the same.
 */
describe('[WHRF] webhook scopes: a failure that is not a refusal', function () {
  let fixtures, username, personalToken, userId;
  const BAD = 'whrf-bad';
  const GOOD = 'whrf-good';
  const OTHER = 'whrf-other';
  let originalStreamForStreamId;

  before(async function () {
    await initTests();
    await initCore();
    fixtures = getNewFixture();
    username = cuid();
    personalToken = cuid();
    const user = await fixtures.user(username);
    for (const id of [BAD, GOOD, OTHER]) await user.stream({ id, name: id });
    await user.access({ type: 'personal', token: personalToken });
    await user.session(personalToken);
    userId = await (await require('business/src/users/index.ts').getUsersRepository()).getUserIdForUsername(username);
    originalStreamForStreamId = MethodContext.prototype.streamForStreamId;
  });

  afterEach(function () {
    MethodContext.prototype.streamForStreamId = originalStreamForStreamId;
  });

  after(async function () {
    await fixtures.clean();
  });

  /** Make the server-side preparation of a scope on `BAD` fail (a storage error, not an API refusal). */
  function failBadScopePreparation () {
    MethodContext.prototype.streamForStreamId = async function (streamId, storeId) {
      // Only the contexts the server builds for a webhook's access (no request addressed the account).
      if (this.skipAddressBinding === true && streamId === BAD) throw new Error('storage unreachable');
      return await originalStreamForStreamId.call(this, streamId, storeId);
    };
  }

  async function appWithHooks () {
    const created = await coreRequest.post(`/${username}/accesses`).set('Authorization', personalToken)
      .send({ name: 'whrf-' + cuid(), type: 'app', permissions: [BAD, GOOD, OTHER].map((streamId) => ({ streamId, level: 'read' })) });
    assert.strictEqual(created.status, 201, JSON.stringify(created.body));
    const access = created.body.access;
    const hook = async (scopes) => {
      const res = await coreRequest.post(`/${username}/webhooks`).set('Authorization', access.token).send({ url: 'https://whrf.example/hook-' + cuid(), scopes });
      assert.strictEqual(res.status, 201, JSON.stringify(res.body));
      return res.body.webhook.id;
    };
    const failingId = await hook({ bad: { kind: 'events', query: { streams: [BAD] } } });
    const otherId = await hook({ good: { kind: 'events', query: { streams: [GOOD] } }, other: { kind: 'events', query: { streams: [OTHER] } } });
    return { access, failingId, otherId };
  }

  async function stored (hookId) {
    const storage = await require('storage').getStorageLayer();
    const repo = new (require('business').webhooks.Repository)(storage.webhooks, storage.events, storage.accesses);
    return await repo.getById({ id: userId, username }, hookId);
  }

  it('[WHRF1] an access update: the failing webhook keeps its scope and stays active; the other one is narrowed', async function () {
    const { access, failingId, otherId } = await appWithHooks();
    failBadScopePreparation();
    const res = await coreRequest.put(`/${username}/accesses/${access.id}`).set('Authorization', personalToken)
      .send({ permissions: [BAD, GOOD].map((streamId) => ({ streamId, level: 'read' })) });
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    const failing = await stored(failingId);
    assert.deepStrictEqual(Object.keys(failing.scopes), ['bad'], 'the stored scope is kept');
    assert.strictEqual(failing.state, 'active');
    const other = await stored(otherId);
    assert.deepStrictEqual(Object.keys(other.scopes), ['good'], 'the other webhook was handled');
  });

  it('[WHRF2] a stream change: the failing webhook keeps its scope; the other one covers the new child', async function () {
    const { failingId, otherId } = await appWithHooks();
    failBadScopePreparation();
    const childId = 'whrf-good-child-' + cuid();
    const created = await coreRequest.post(`/${username}/streams`).set('Authorization', personalToken)
      .send({ id: childId, name: childId, parentId: GOOD });
    assert.strictEqual(created.status, 201, JSON.stringify(created.body));
    const failing = await stored(failingId);
    assert.deepStrictEqual(Object.keys(failing.scopes), ['bad']);
    assert.strictEqual(failing.state, 'active');
    const other = await stored(otherId);
    assert.ok(JSON.stringify(other.scopes.good.prepared).includes(childId), 'prepared covers the child: ' + JSON.stringify(other.scopes.good.prepared));
  });

  it('[WHRF3] an invalid content condition in a scope is refused 400, not 500', async function () {
    const { access } = await appWithHooks();
    const res = await coreRequest.post(`/${username}/webhooks`).set('Authorization', access.token)
      .send({ url: 'https://whrf.example/hook-' + cuid(), scopes: { a: { kind: 'events', query: { streams: [GOOD], content: 'x' } } } });
    assert.strictEqual(res.status, 400, JSON.stringify(res.body));
    assert.strictEqual(res.body.error?.id, 'invalid-parameters-format', JSON.stringify(res.body));
  });
});
