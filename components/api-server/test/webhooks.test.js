/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
/* global initTests, initCore, coreRequest, getNewFixture, assert, cuid, charlatan */

const { promisify } = require('util');
const timestamp = require('unix-timestamp');

const helpers = require('./helpers');
const validation = helpers.validation;
const methodsSchema = require('../src/schema/webhooksMethods.ts');
const HttpServer = require('business/test/acceptance/webhooks/support/httpServer').default;

const { ErrorIds } = require('errors/src/index.ts');
const dependencies = require('test-helpers').dependencies;
const { withInjectedConfig, injectTestConfigSnapshot } = require('test-helpers');
// Use a getter to access webhooks storage after dependencies.init() runs
const getWebhooksStorage = () => dependencies.storage.user.webhooks;
const { Webhook } = require('business').webhooks;

// The stored form of an API webhook: `signed` is derived, not stored.
function asStored (apiWebhook) {
  const copy = Object.assign({}, apiWebhook);
  delete copy.signed;
  return validation.removeTrackingPropertiesForOne(copy);
}

describe('[WH01] webhooks', () => {
  let fixtures;
  before(async function () {
    await initTests();
    await initCore();
    fixtures = getNewFixture();
  });
  after(async () => {
    await fixtures.clean();
  });

  let username, personalAccessToken,
    appAccessToken1, appAccessToken2,
    appAccessId1, appAccessId2,
    sharedAccessToken,
    sharedAccessId,
    webhookId1, webhookId2, webhookId3, webhookId4;
  before(() => {
    username = cuid();
    personalAccessToken = cuid();
    appAccessToken1 = cuid();
    appAccessToken2 = cuid();
    appAccessId1 = cuid();
    appAccessId2 = cuid();
    sharedAccessToken = cuid();
  });

  describe('[WH02] GET /', () => {
    before(() => {
      username = cuid();
      return fixtures.user(username, {}, (user) => {
        user.access({
          type: 'personal', token: personalAccessToken
        });
        user.access({
          id: appAccessId1,
          type: 'app',
          token: appAccessToken1
        });
        user.access({
          id: appAccessId2,
          type: 'app',
          token: appAccessToken2
        });
        sharedAccessId = cuid();
        user.access({
          id: sharedAccessId, type: 'shared', token: sharedAccessToken
        });

        user.session(personalAccessToken);
        user.webhook({}, appAccessId1);
        user.webhook({}, appAccessId2);
        user.webhook({}, sharedAccessId);
      });
    });

    after(async () => {
      await fixtures.clean();
    });

    describe('[WH08] when using an app token', () => {
      let webhooks, response;
      before(async () => {
        const res = await coreRequest
          .get(`/${username}/webhooks`)
          .set('Authorization', appAccessToken1);
        response = res;
        webhooks = res.body.webhooks;
      });

      it('[R5KD] should return a status 200 with a webhooks object which is an array', () => {
        validation.check(response, {
          schema: methodsSchema.get.result,
          status: 200
        });
      });
      it('[67CX] should fetch all webhooks reachable by an app token', () => {
        webhooks.forEach(w => {
          assert.strictEqual(w.accessId, appAccessId1);
        });
      });
      it('[WSJG] should not fetch any Webhook outside its scope', () => {
        webhooks.forEach(w => {
          assert.notStrictEqual(w.accessId, appAccessId2);
        });
      });
    });

    describe('[WH09] when using a personal token', () => {
      let webhooks, response;
      before(async () => {
        const res = await coreRequest
          .get(`/${username}/webhooks`)
          .set('Authorization', personalAccessToken);
        response = res;
        webhooks = res.body.webhooks;
      });

      it('[6MNC] should return a status 200 with a webhooks object which is an array', () => {
        validation.check(response, {
          schema: methodsSchema.get.result,
          status: 200
        });
      });

      it('[4YFQ] should fetch all webhooks for the user', () => {
        let found1 = false;
        let found2 = false;
        webhooks.forEach(w => {
          if (w.accessId === appAccessId1) {
            found1 = true;
          }
          if (w.accessId === appAccessId2) {
            found2 = true;
          }
        });
        assert.strictEqual(found1, true, 'did not find webhook1');
        assert.strictEqual(found2, true, 'did not find webhook2');
      });
    });

    describe('[WH10] when using a shared token', () => {
      let response;
      before(async () => {
        const res = await coreRequest
          .get(`/${username}/webhooks`)
          .set('Authorization', sharedAccessToken);
        response = res;
      });

      it('[RIZV] should return a status 200 with a webhooks object which is an array', () => {
        validation.check(response, {
          schema: methodsSchema.get.result,
          status: 200
        });
      });
      it('[WHSL1] should list only the webhooks created by the shared access', () => {
        const accessIds = response.body.webhooks.map((w) => w.accessId);
        assert.deepStrictEqual(accessIds, [sharedAccessId]);
      });
    });
  });

  describe('[WH03] GET /:webhookId', () => {
    const url = 'yololo';
    const minIntervalMs = 10000;
    const maxRetries = 5;

    before(() => {
      personalAccessToken = cuid();
      appAccessId1 = cuid();
      appAccessToken1 = cuid();
      appAccessId2 = cuid();
      appAccessToken2 = cuid();
      sharedAccessToken = cuid();
      sharedAccessId = cuid();
      webhookId1 = cuid();
      webhookId2 = cuid();
      webhookId3 = cuid();
    });

    before(() => {
      username = cuid();
      return fixtures.user(username, {}, async (user) => {
        user.access({
          type: 'personal', token: personalAccessToken
        });
        user.access({
          id: appAccessId1,
          type: 'app',
          token: appAccessToken1
        });
        // The second app access is what makes [WH13] meaningful: without it,
        // webhook2 below hangs off an id left over from an earlier block —
        // an access this user never had — so [WH13]'s 403 proved only that
        // the access did not exist, not that the scope check rejects a
        // sibling app access.
        user.access({
          id: appAccessId2,
          type: 'app',
          token: appAccessToken2
        });
        user.access({
          id: sharedAccessId,
          type: 'shared',
          token: sharedAccessToken
        });
        user.session(personalAccessToken);
        user.webhook({
          id: webhookId1,
          url,
          minIntervalMs,
          maxRetries
        }, appAccessId1);
        user.webhook({
          id: webhookId2
        }, appAccessId2);
        user.webhook({
          id: webhookId3
        }, sharedAccessId);
      });
    });

    after(async () => {
      await fixtures.clean();
    });

    describe('[WH11] when using an app token', () => {
      describe('[WH12] when fetching an existing webhook inside its scope', () => {
        let response;
        before(async () => {
          const res = await coreRequest
            .get(`/${username}/webhooks/${webhookId1}`)
            .set('Authorization', appAccessToken1);
          response = res;
        });

        it('[XMB7] should return a status 200 with a webhook object', () => {
          validation.check(response, {
            schema: methodsSchema.getOne.result,
            status: 200
          });
        });
      });

      describe('[WH13] when fetching an existing webhook outside of its scope', () => {
        let response;
        before(async () => {
          const res = await coreRequest
            .get(`/${username}/webhooks/${webhookId2}`)
            .set('Authorization', appAccessToken1);
          response = res;
        });

        it('[BDC2] should return a status 403 with a forbidden error', () => {
          validation.checkErrorForbidden(response);
        });

        // Positive control for [BDC2]: the access that owns webhook2 must be
        // able to read it. Without this, a 403 above could equally mean the
        // webhook is unreachable by anyone, and the scope check would look
        // correct even if it rejected every app access.
        it('[W2SC] the owning app access can read the same webhook', async () => {
          const res = await coreRequest
            .get(`/${username}/webhooks/${webhookId2}`)
            .set('Authorization', appAccessToken2);
          validation.check(res, {
            schema: methodsSchema.getOne.result,
            status: 200
          });
        });
      });

      describe('[WH14] when fetching an unexistant webhook', () => {
        let response;
        before(async () => {
          const res = await coreRequest
            .get(`/${username}/webhooks/doesnotexist`)
            .set('Authorization', appAccessToken1);
          response = res;
        });

        it('[O6MM] should return a status 404 with a unknown resource error', () => {
          validation.checkErrorUnknown(response);
        });
      });
    });

    describe('[WH15] when using a personal token', () => {
      let response;
      before(async () => {
        const res = await coreRequest
          .get(`/${username}/webhooks/${webhookId2}`)
          .set('Authorization', personalAccessToken);
        response = res;
      });

      it('[D8YQ] should return a status 200 with a webhook object', () => {
        validation.check(response, {
          schema: methodsSchema.getOne.result,
          status: 200
        });
      });
    });

    describe('[WH16] when using a shared token', () => {
      let response;
      before(async () => {
        const res = await coreRequest
          .get(`/${username}/webhooks/${webhookId3}`)
          .set('Authorization', sharedAccessToken);
        response = res;
      });

      it('[604H] should return a status 200 with a webhook object', () => {
        validation.check(response, {
          schema: methodsSchema.getOne.result,
          status: 200
        });
      });
    });
  });

  describe('[WH04] POST /', () => {
    const usedUrl = 'https://existing.com/notifications';

    before(async () => {
      await fixtures.clean();
      username = cuid();
      personalAccessToken = cuid();
      appAccessId1 = cuid();
      appAccessToken1 = cuid();
      sharedAccessId = cuid();
      sharedAccessToken = cuid();
    });

    before(() => {
      return fixtures.user(username, {}, async (user) => {
        user.access({
          type: 'personal', token: personalAccessToken
        });
        user.session(personalAccessToken);
        user.access({
          id: appAccessId1,
          type: 'app',
          token: appAccessToken1,
          permissions: [{ streamId: charlatan.Lorem.word(), level: 'read' }]
        });
        user.access({
          id: sharedAccessId,
          type: 'shared',
          token: sharedAccessToken
        });
        user.webhook({
          url: usedUrl
        }, appAccessId1);
      });
    });

    describe('[WH17] when using an app token', () => {
      describe('[WH18] when providing a valid webhook', () => {
        const url = 'https://somecompany.com/notifications';
        let webhook, response;
        before(async () => {
          const res = await coreRequest
            .post(`/${username}/webhooks`)
            .set('Authorization', appAccessToken1)
            .send({ url });
          response = res;
          webhook = new Webhook({
            accessId: appAccessId1,
            url,
            id: res.body.webhook.id,
            secret: res.body.webhook.secret
          }).forApiWithSecret();
        });

        it('[Z1XD] should return a status 201 with the created webhook', () => {
          validation.check(response, {
            status: 201,
            schema: methodsSchema.create.result,
            data: webhook,
            sanitizeFn: validation.removeTrackingPropertiesForOne,
            sanitizeTarget: 'webhook'
          });
        });
        it('[XKLU] should save it to the storage', async () => {
          const findOneAsync = promisify((u, q, o, cb) => getWebhooksStorage().findOne(u, q, o, cb));
          const storedWebhook = await findOneAsync({ id: username }, { id: { $eq: webhook.id } }, {});
          assert.deepEqual(validation.removeTrackingPropertiesForOne(storedWebhook), asStored(webhook));
        });
      });

      describe('[WH19] when providing an existing url', () => {
        let response;
        before(async () => {
          const res = await coreRequest
            .post(`/${username}/webhooks`)
            .set('Authorization', appAccessToken1)
            .send({ url: usedUrl });
          response = res;
        });

        it('[60OQ] should return a status 409 with a collision error', () => {
          validation.checkError(response, {
            status: 409,
            id: ErrorIds.ItemAlreadyExists
          });
        });
      });

      describe('[WH20] when providing invalid parameters', () => {
        describe('[WH21] when url is not a string', () => {
          const url = 123;

          let response;
          before(async () => {
            const res = await coreRequest
              .post(`/${username}/webhooks`)
              .set('Authorization', appAccessToken1)
              .send({ url });
            response = res;
          });

          it('[3VIU] should return a status 400 with a invalid parameters error', () => {
            validation.checkErrorInvalidParams(response);
          });
        });
      });
    });

    describe('[WH22] when using a shared token', () => {
      describe('[WH23] when providing a valid webhook', () => {
        const url = `https://${charlatan.Internet.domainName()}/something`;
        let webhook, response;
        before(async () => {
          response = await coreRequest
            .post(`/${username}/webhooks`)
            .set('Authorization', sharedAccessToken)
            .send({ url });
          webhook = new Webhook({
            accessId: sharedAccessId,
            url,
            id: response.body.webhook.id,
            secret: response.body.webhook.secret
          }).forApiWithSecret();
        });

        it('[YTLW] should return a status 201 with the created webhook', () => {
          validation.check(response, {
            status: 201,
            schema: methodsSchema.create.result,
            data: webhook,
            sanitizeFn: validation.removeTrackingPropertiesForOne,
            sanitizeTarget: 'webhook'
          });
        });
        it('[UC6J] should save it to the storage', async () => {
          const findOneAsync = promisify((u, q, o, cb) => getWebhooksStorage().findOne(u, q, o, cb));
          const storedWebhook = await findOneAsync({ id: username }, { id: { $eq: webhook.id } }, {});
          assert.deepEqual(validation.removeTrackingPropertiesForOne(storedWebhook), asStored(webhook));
        });
      });
    });

    describe('[WH24] when using a personal token', () => {
      describe('[WH25] when providing a valid webhook', () => {
        let response;
        before(async () => {
          const res = await coreRequest
            .post(`/${username}/webhooks`)
            .set('Authorization', personalAccessToken)
            .send({ url: 'doesntmatter' });
          response = res;
        });

        it('[3AZO] should return a status 403 with a forbidden error', () => {
          validation.checkErrorForbidden(response);
        });
      });
    });
  });

  describe('[WH05] PUT /:webhookId', () => {
    const url = 'yololo';
    const minIntervalMs = 10000;
    const maxRetries = 5;

    before(() => {
      personalAccessToken = cuid();
      appAccessId1 = cuid();
      appAccessToken1 = cuid();
      appAccessId2 = cuid();
      appAccessToken2 = cuid();
      sharedAccessId = cuid();
      sharedAccessToken = cuid();
      webhookId1 = cuid();
      webhookId2 = cuid();
      webhookId3 = cuid();
    });

    before(() => {
      username = cuid();
      return fixtures.user(username, {}, async (user) => {
        user.access({
          type: 'personal', token: personalAccessToken
        });
        user.session(personalAccessToken);
        user.access({
          id: appAccessId1,
          type: 'app',
          token: appAccessToken1
        });
        user.access({
          id: appAccessId2,
          type: 'app',
          token: appAccessToken2
        });
        user.access({
          id: sharedAccessId,
          type: 'shared',
          token: sharedAccessToken
        });
        user.webhook({
          id: webhookId1,
          url,
          minIntervalMs,
          maxRetries,
          currentRetries: 5,
          state: 'inactive'
        }, appAccessId1);
        user.webhook({
          id: webhookId2
        }, appAccessId2);
        user.webhook({
          id: webhookId3
        }, sharedAccessId);
      });
    });

    after(async () => {
      await fixtures.clean();
    });

    describe('[WH26] when using an app token', () => {
      describe('[WH27] when updating an existing webhook', () => {
        describe('[WH28] when changing a valid parameter', () => {
          let response, webhook;
          before(async () => {
            const res = await coreRequest
              .put(`/${username}/webhooks/${webhookId1}`)
              .set('Authorization', appAccessToken1)
              .send({
                state: 'active'
              });
            response = res;
            webhook = new Webhook({
              accessId: appAccessId1,
              url,
              id: webhookId1,
              minIntervalMs,
              maxRetries,
              state: 'active',
              currentRetries: 0
            }).forApi();
          });

          it('[C9FU] should return a status 200 with the updated webhook', () => {
            validation.check(response, {
              status: 200,
              schema: methodsSchema.update.result,
              data: webhook,
              sanitizeFn: validation.removeTrackingPropertiesForOne,
              sanitizeTarget: 'webhook'
            });
          });
          it('[JSOH] should apply the changes to the storage', async () => {
            const findOneAsync = promisify((u, q, o, cb) => getWebhooksStorage().findOne(u, q, o, cb));
            const storedWebhook = await findOneAsync({ id: username }, { id: { $eq: webhookId1 } }, {});
            assert.deepEqual(validation.removeTrackingPropertiesForOne(storedWebhook), asStored(webhook));
          });
        });

        describe('[WH29] when changing a readonly parameter', () => {
          let response;
          before(async () => {
            const res = await coreRequest
              .put(`/${username}/webhooks/${webhookId1}`)
              .set('Authorization', appAccessToken1)
              .send({
                lastRun: {
                  status: 201,
                  timestamp: timestamp.now()
                }
              });
            response = res;
          });

          it('[PW4I] should return a status 403 with an invalid parameter error', () => {
            validation.checkErrorForbidden(response);
          });
        });
      });

      describe('[WH30] when updating a webhook outside its scope', () => {
        let response;
        before(async () => {
          const res = await coreRequest
            .put(`/${username}/webhooks/${webhookId2}`)
            .set('Authorization', appAccessToken1)
            .send({
              state: 'inactive'
            });
          response = res;
        });

        it('[8T2G] should return a status 403 with a forbidden error', () => {
          validation.checkErrorForbidden(response);
        });
      });

      describe('[WH31] when updating an unexistant webhook', () => {
        let response;
        before(async () => {
          const res = await coreRequest
            .put(`/${username}/webhooks/doesnotexist`)
            .set('Authorization', appAccessToken1)
            .send({
              state: 'active'
            });
          response = res;
        });

        it('[AR5R] should return a status 404 with an unknown resource error', () => {
          validation.checkErrorUnknown(response);
        });
      });
    });

    describe('[WH32] when using a personal token', () => {
      describe('[WH33] when providing valid parameters', () => {
        let response;
        before(async () => {
          const res = await coreRequest
            .put(`/${username}/webhooks/${webhookId1}`)
            .set('Authorization', personalAccessToken)
            .send({
              state: 'inactive'
            });
          response = res;
        });

        it('[LCKN] should return a status 200 with the updated webhook', () => {
          validation.check(response, {
            status: 200,
            schema: methodsSchema.update.result
          });
        });
      });
    });

    describe('[WH34] when using a shared token', () => {
      describe('[WH35] when providing valid parameters', () => {
        let response;
        before(async () => {
          const res = await coreRequest
            .put(`/${username}/webhooks/${webhookId3}`)
            .set('Authorization', sharedAccessToken)
            .send({
              state: 'inactive'
            });
          response = res;
        });

        it('[TMIZ] should return a status 200 with the updated webhook', () => {
          validation.check(response, {
            status: 200,
            schema: methodsSchema.update.result
          });
        });
      });
    });
  });

  describe('[WH06] DELETE /:webhookId', () => {
    before(() => {
      personalAccessToken = cuid();
      appAccessId1 = cuid();
      appAccessToken1 = cuid();
      appAccessId2 = cuid();
      appAccessToken2 = cuid();
      sharedAccessToken = cuid();
      sharedAccessId = cuid();
      webhookId1 = cuid();
      webhookId2 = cuid();
      webhookId3 = cuid();
      webhookId4 = cuid();
    });

    before(() => {
      username = cuid();
      return fixtures.user(username, {}, async (user) => {
        user.access({
          type: 'personal', token: personalAccessToken
        });
        user.session(personalAccessToken);
        user.access({
          id: appAccessId1,
          type: 'app',
          token: appAccessToken1
        });
        user.access({
          id: appAccessId2,
          type: 'app',
          token: appAccessToken2
        });
        user.access({
          id: sharedAccessId,
          type: 'shared',
          token: sharedAccessToken
        });
        user.webhook({
          id: webhookId1
        }, appAccessId1);
        user.webhook({
          id: webhookId2
        }, appAccessId2);
        user.webhook({
          id: webhookId3
        }, appAccessId1);
        user.webhook({
          id: webhookId4
        }, sharedAccessId);
      });
    });

    after(async () => {
      await fixtures.clean();
    });

    describe('[WH36] when using an app token', () => {
      describe('[WH37] when deleting an existing webhook', () => {
        let response, deletion;
        before(async () => {
          const res = await coreRequest
            .delete(`/${username}/webhooks/${webhookId1}`)
            .set('Authorization', appAccessToken1);
          response = res;
          deletion = {
            id: response.body.id,
            timestamp: response.body.timestamp
          };
        });

        it('[A0CG] should return a status 200 with the webhook deletion', () => {
          validation.check(response, {
            status: 200,
            schema: methodsSchema.del.result,
            data: deletion
          });
        });

        it('[KA98] should delete it in the storage', async () => {
          const findOneAsync = promisify((u, q, o, cb) => getWebhooksStorage().findOne(u, q, o, cb));
          const deletedWebhook = await findOneAsync({ id: username }, { id: { $eq: webhookId1 } }, {});
          assert.ok(deletedWebhook == null);
        });
      });

      describe('[WH38] when deleting an unexistant webhook', () => {
        let response;
        before(async () => {
          const res = await coreRequest
            .delete(`/${username}/webhooks/doesnotexist`)
            .set('Authorization', appAccessToken1);
          response = res;
        });

        it('[ZPRT] should return a status 404 with an unknown resource error', () => {
          validation.checkErrorUnknown(response);
        });
      });

      describe('[WH39] when deleting an already deleted webhook', () => {
        let response;
        before(async () => {
          const res = await coreRequest
            .delete(`/${username}/webhooks/${webhookId1}`)
            .set('Authorization', appAccessToken1);
          response = res;
        });

        it('[5UX7] should return a status 404 with an unknown resource error', () => {
          validation.checkErrorUnknown(response);
        });
      });

      describe('[WH40] when deleting a webhook outside of its scope', () => {
        let response;
        before(async () => {
          const res = await coreRequest
            .delete(`/${username}/webhooks/${webhookId2}`)
            .set('Authorization', appAccessToken1);
          response = res;
        });

        it('[7O0F] should return a status 403 with a forbidden error', () => {
          validation.checkErrorForbidden(response);
        });
      });
    });

    describe('[WH41] when using a personal token', () => {
      describe('[WH42] when deleting an existing webhook', () => {
        let response, deletion;
        before(async () => {
          const res = await coreRequest
            .delete(`/${username}/webhooks/${webhookId3}`)
            .set('Authorization', personalAccessToken);
          response = res;
          deletion = {
            id: response.body.id,
            timestamp: response.body.timestamp
          };
        });

        it('[P6X4] should return a status 200 with the webhook deletion', () => {
          validation.check(response, {
            status: 200,
            schema: methodsSchema.del.result,
            data: deletion
          });
        });
      });
    });

    describe('[WH43] when using a shared token', () => {
      describe('[WH44] when deleting an existing webhook', () => {
        let response, deletion;
        before(async () => {
          const res = await coreRequest
            .delete(`/${username}/webhooks/${webhookId4}`)
            .set('Authorization', sharedAccessToken);
          response = res;
          deletion = {
            id: response.body.id,
            timestamp: response.body.timestamp
          };
        });

        it('[OZZB] should return a status 200 with the webhook deletion', () => {
          validation.check(response, {
            status: 200,
            schema: methodsSchema.del.result,
            data: deletion
          });
        });
      });
    });
  });

  describe('[SNWA] scoped webhooks', () => {
    let scUsername, appToken;
    const streamId = 'snwa-stream';
    const scopes = { s: { kind: 'events', query: { streams: [streamId] } } };
    before(async () => {
      await fixtures.clean();
      scUsername = cuid();
      appToken = cuid();
      await fixtures.user(scUsername, {}, async (user) => {
        user.stream({ id: streamId, name: 'SNWA' });
        user.access({ id: cuid(), type: 'app', token: appToken, permissions: [{ streamId, level: 'read' }] });
      });
    });
    after(async () => { await fixtures.clean(); });

    it('[SNWA1] creates a webhook with scopes and echoes them without the internal prepared form', async () => {
      const res = await coreRequest
        .post(`/${scUsername}/webhooks`)
        .set('Authorization', appToken)
        .send({ url: 'https://sc1.example/hook', scopes });
      assert.strictEqual(res.status, 201);
      assert.deepStrictEqual(res.body.webhook.scopes, scopes);
      assert.strictEqual(res.body.webhook.scopes.s.prepared, undefined, 'prepared must not be exposed via the API');
    });

    it('[SNWA2] getOne returns the scopes', async () => {
      const createRes = await coreRequest
        .post(`/${scUsername}/webhooks`)
        .set('Authorization', appToken)
        .send({ url: 'https://sc2.example/hook', scopes });
      const id = createRes.body.webhook.id;
      const res = await coreRequest
        .get(`/${scUsername}/webhooks/${id}`)
        .set('Authorization', appToken);
      assert.strictEqual(res.status, 200);
      assert.deepStrictEqual(res.body.webhook.scopes, scopes);
    });
  });

  describe('[SNWN] scoped webhooks of a narrowed access', () => {
    let username, personalToken;
    const scopesAB = {
      a: { kind: 'events', query: { streams: ['snwn-a'] } },
      b: { kind: 'events', query: { streams: ['snwn-b'] } }
    };
    before(async () => {
      await fixtures.clean();
      username = cuid();
      personalToken = cuid();
      await fixtures.user(username, {}, async (user) => {
        user.stream({ id: 'snwn-a', name: 'A' });
        user.stream({ id: 'snwn-b', name: 'B' });
        user.stream({ id: 'snwn-c', name: 'C' });
        user.access({ type: 'personal', token: personalToken });
        user.session(personalToken);
      });
    });
    after(async () => { await fixtures.clean(); });

    async function appWithWebhook (scopesToSet) {
      const created = await coreRequest.post(`/${username}/accesses`).set('Authorization', personalToken)
        .send({ name: 'snwn-' + cuid(), type: 'app', permissions: [{ streamId: 'snwn-a', level: 'read' }, { streamId: 'snwn-b', level: 'read' }] });
      assert.strictEqual(created.status, 201, JSON.stringify(created.body));
      const access = created.body.access;
      const hook = await coreRequest.post(`/${username}/webhooks`).set('Authorization', access.token)
        .send({ url: 'https://snwn.example/hook', scopes: scopesToSet });
      assert.strictEqual(hook.status, 201, JSON.stringify(hook.body));
      return { access, hookId: hook.body.webhook.id };
    }

    function narrow (access, permissions) {
      return coreRequest.put(`/${username}/accesses/${access.id}`).set('Authorization', personalToken).send({ permissions });
    }

    it('[SNWA3] narrowing the access drops the scopes it no longer reaches', async () => {
      const { access, hookId } = await appWithWebhook(scopesAB);
      const res = await narrow(access, [{ streamId: 'snwn-a', level: 'read' }]);
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));
      const hook = await coreRequest.get(`/${username}/webhooks/${hookId}`).set('Authorization', personalToken);
      assert.deepStrictEqual(hook.body.webhook.scopes, { a: scopesAB.a });
      assert.strictEqual(hook.body.webhook.state, 'active');
    });

    it('[SNWA4] a webhook left without any scope is deactivated', async () => {
      const { access, hookId } = await appWithWebhook(scopesAB);
      const res = await narrow(access, [{ streamId: 'snwn-c', level: 'read' }]);
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));
      const hook = await coreRequest.get(`/${username}/webhooks/${hookId}`).set('Authorization', personalToken);
      assert.deepStrictEqual(hook.body.webhook.scopes, {});
      assert.strictEqual(hook.body.webhook.state, 'inactive');
    });

    it('[SNWA7] a scope on a stream covers a child stream created later', async () => {
      const { access, hookId } = await appWithWebhook({ a: scopesAB.a });
      const childId = 'snwn-a-child-' + cuid();
      const created = await coreRequest.post(`/${username}/streams`).set('Authorization', personalToken)
        .send({ id: childId, name: childId, parentId: 'snwn-a' });
      assert.strictEqual(created.status, 201, JSON.stringify(created.body));
      const storage = await require('storage').getStorageLayer();
      const repo = new (require('business').webhooks.Repository)(storage.webhooks, storage.events, storage.accesses);
      const userId = await (await require('business/src/users/index.ts').getUsersRepository()).getUserIdForUsername(username);
      const stored = await repo.getById({ id: userId, username }, hookId);
      assert.ok(JSON.stringify(stored.scopes.a.prepared).includes(childId), 'prepared covers the child: ' + JSON.stringify(stored.scopes.a.prepared));
      assert.ok(access != null);
    });

    it('[SNWA8] a scope written as a stream query object is stored as written and survives a stream change, the webhook staying active', async () => {
      const objectScope = { o: { kind: 'events', query: { streams: [{ any: ['snwn-a'], not: ['snwn-b'] }] } } };
      const { hookId } = await appWithWebhook(objectScope);
      const created = await coreRequest.get(`/${username}/webhooks/${hookId}`).set('Authorization', personalToken);
      assert.deepStrictEqual(created.body.webhook.scopes, objectScope, 'stored as written');
      const childId = 'snwn-a-obj-' + cuid();
      const stream = await coreRequest.post(`/${username}/streams`).set('Authorization', personalToken)
        .send({ id: childId, name: childId, parentId: 'snwn-a' });
      assert.strictEqual(stream.status, 201, JSON.stringify(stream.body));
      const after = await coreRequest.get(`/${username}/webhooks/${hookId}`).set('Authorization', personalToken);
      assert.deepStrictEqual(after.body.webhook.scopes, objectScope, 'still held after the stream change');
      assert.strictEqual(after.body.webhook.state, 'active');
    });

    it('[SNWA9] a scope stored resolved by an earlier version to its `all` part alone is resolved anew when the webhooks service starts: it no longer fires for a stream the access cannot read', async () => {
      const allOnlyQuery = { streams: [{ any: ['snwn-a'], all: ['snwn-c'], not: ['snwn-a'] }] };
      const { hookId } = await appWithWebhook({ f: { kind: 'events', query: allOnlyQuery }, a: scopesAB.a });
      const storage = await require('storage').getStorageLayer();
      const repo = new (require('business').webhooks.Repository)(storage.webhooks, storage.events, storage.accesses);
      const userId = await (await require('business/src/users/index.ts').getUsersRepository()).getUserIdForUsername(username);
      const user = { id: userId, username };
      const notificationEngine = require('business/src/notifications/NotificationEngine.ts').default;
      const onC = { kind: 'events', event: { streamIds: ['snwn-c'], type: 'note/txt' } };
      const onA = { kind: 'events', event: { streamIds: ['snwn-a'], type: 'note/txt' } };
      // The scope keys the running webhook is sent for each change.
      async function firedKeys (signals) {
        const hook = await repo.getById(user, hookId);
        const keys = [];
        hook.send = (key) => keys.push(key);
        hook.startListenting(username);
        try {
          for (const signal of signals) notificationEngine.onSignal(username, signal);
        } finally {
          hook.stop();
        }
        return keys;
      }
      const { scopes: prepared, accessId } = await repo.getById(user, hookId);
      assert.deepStrictEqual(await firedKeys([onC]), [], 'as prepared by this version');
      // As an earlier version stored it: the `all` part alone.
      await repo.updateOne(user, { scopes: { ...prepared, f: { ...prepared.f, prepared: { streams: [[{ any: ['snwn-c'] }, { not: ['snwn-a'] }]] } } } }, hookId);
      assert.deepStrictEqual(await firedKeys([onC]), ['f'], 'the earlier form fires for snwn-c');

      const { reprepareStoredWebhookScopes } = require('../src/methods/helpers/webhookScopes.ts');
      const logged = [];
      const changed = await reprepareStoredWebhookScopes(repo, storage, { info () {}, warn: (m) => logged.push(m), error: (m) => logged.push('error: ' + m) });
      assert.ok(changed >= 1, 'changed: ' + changed);
      assert.deepStrictEqual(logged.filter((m) => m.includes(hookId)), ['webhook ' + hookId + ' (access ' + accessId + '): scope(s) ["f"] resolved anew at start']);
      const after = await repo.getById(user, hookId);
      assert.deepStrictEqual(after.scopes, prepared, 'resolved as this version does, the written query kept');
      assert.strictEqual(after.state, 'active');
      assert.deepStrictEqual(await firedKeys([onC, onA]), ['a'], 'no longer fires for snwn-c; the other scope still fires');
      // A second start changes nothing.
      const logged2 = [];
      await reprepareStoredWebhookScopes(repo, storage, { info () {}, warn: (m) => logged2.push(m), error: (m) => logged2.push('error: ' + m) });
      assert.deepStrictEqual(logged2.filter((m) => m.includes(hookId)), []);
    });

    it('[SNWA5] scopes set by the personal token are bound to the webhook\'s access', async () => {
      const { hookId } = await appWithWebhook({ a: scopesAB.a });
      const res = await coreRequest.put(`/${username}/webhooks/${hookId}`).set('Authorization', personalToken)
        .send({ scopes: { c: { kind: 'events', query: { streams: ['snwn-c'] } } } });
      assert.ok(res.status >= 400, 'stream C is out of the app access: ' + JSON.stringify(res.body));
      const ok = await coreRequest.put(`/${username}/webhooks/${hookId}`).set('Authorization', personalToken)
        .send({ scopes: { b: scopesAB.b } });
      assert.strictEqual(ok.status, 200, JSON.stringify(ok.body));
      assert.deepStrictEqual(ok.body.webhook.scopes, { b: scopesAB.b });
      // stored: the map was replaced, not merged into the previous one (checked below)
      const stored = await coreRequest.get(`/${username}/webhooks/${hookId}`).set('Authorization', personalToken);
      assert.deepStrictEqual(stored.body.webhook.scopes, { b: scopesAB.b });
    });
  });

  describe('[WHRS] scopes whose `any` part resolves to no stream; stored forms resolved anew at start', () => {
    const MATCHES_NOTHING = { streams: [[{ any: [] }]] };
    let username, personalToken, appToken, user, repo, storageLayer;
    const scopes = {
      // `any` named in `not`: nothing left but the `all` stream the access cannot read
      leakNot: { kind: 'events', query: { streams: [{ any: ['whrs-u'], all: ['whrs-s'], not: ['whrs-u'] }] } },
      // `any` trashed (default state)
      leakTrashed: { kind: 'events', query: { streams: [{ any: ['whrs-t'], all: ['whrs-s'] }] } },
      ok: { kind: 'events', query: { streams: ['whrs-u'] } }
    };
    before(async () => {
      await fixtures.clean();
      username = cuid();
      personalToken = cuid();
      await fixtures.user(username, {}, async (u) => {
        u.stream({ id: 'whrs-u', name: 'U' });
        u.stream({ id: 'whrs-t', name: 'T' });
        u.stream({ id: 'whrs-s', name: 'S' });
        u.access({ type: 'personal', token: personalToken });
        u.session(personalToken);
      });
      const created = await coreRequest.post(`/${username}/accesses`).set('Authorization', personalToken)
        .send({ name: 'whrs-app', type: 'app', permissions: [{ streamId: 'whrs-u', level: 'read' }, { streamId: 'whrs-t', level: 'read' }] });
      assert.strictEqual(created.status, 201, JSON.stringify(created.body));
      appToken = created.body.access.token;
      const trash = await coreRequest.delete(`/${username}/streams/whrs-t`).set('Authorization', personalToken);
      assert.strictEqual(trash.status, 200, JSON.stringify(trash.body));
      storageLayer = await require('storage').getStorageLayer();
      repo = new (require('business').webhooks.Repository)(storageLayer.webhooks, storageLayer.events, storageLayer.accesses);
      user = { id: await (await require('business/src/users/index.ts').getUsersRepository()).getUserIdForUsername(username), username };
    });
    after(async () => { await fixtures.clean(); });

    // The stored webhook, listening as the webhooks service runs it; the scope
    // keys it would send are recorded instead of called.
    async function listen (hookId) {
      const running = await repo.getById(user, hookId);
      const keys = [];
      running.send = async (key) => { keys.push(key); };
      running.startListenting(username);
      return { keys, stop: () => running.stop() };
    }

    async function post (streamIds) {
      const res = await coreRequest.post(`/${username}/events`).set('Authorization', personalToken)
        .send({ streamIds, type: 'note/txt', content: 'whrs' });
      assert.strictEqual(res.status, 201, JSON.stringify(res.body));
    }

    async function waitFor (keys, key) {
      const until = Date.now() + 10_000;
      while (!keys.includes(key) && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 50));
      assert.ok(keys.includes(key), key + ' not delivered: ' + JSON.stringify(keys));
    }

    it('[WHRS1] such a scope is stored matching nothing at creation: no event of the stream the access cannot read', async () => {
      const res = await coreRequest.post(`/${username}/webhooks`).set('Authorization', appToken)
        .send({ url: 'https://whrs.example/hook-' + cuid(), scopes });
      assert.strictEqual(res.status, 201, JSON.stringify(res.body));
      const hookId = res.body.webhook.id;
      const stored = await repo.getById(user, hookId);
      assert.deepStrictEqual(stored.scopes.leakNot.prepared, MATCHES_NOTHING);
      assert.deepStrictEqual(stored.scopes.leakTrashed.prepared, MATCHES_NOTHING);
      const running = await listen(hookId);
      try {
        await post(['whrs-s']);
        await post(['whrs-u']);
        await waitFor(running.keys, 'ok');
        await new Promise((resolve) => setTimeout(resolve, 300));
      } finally {
        running.stop();
      }
      assert.deepStrictEqual(running.keys, ['ok']);
    });

    it('[WHRS3] the api-server (bin/server) resolves the stored scopes again when it starts', async function () {
      this.timeout(90_000);
      const { DynamicInstanceManager } = require('test-helpers');
      const { fileURLToPath } = require('node:url');
      const res = await coreRequest.post(`/${username}/webhooks`).set('Authorization', appToken)
        .send({ url: 'https://whrs.example/hook-' + cuid(), scopes: { leakNot: scopes.leakNot } });
      assert.strictEqual(res.status, 201, JSON.stringify(res.body));
      const hookId = res.body.webhook.id;
      const hook = await repo.getById(user, hookId);
      await hook.update({ scopes: { leakNot: { ...hook.scopes.leakNot, prepared: { streams: [[{ any: ['whrs-s'] }]] } } } });
      const manager = new DynamicInstanceManager({ serverFilePath: fileURLToPath(new URL('../bin/server', import.meta.url)) });
      let prepared;
      try {
        await manager.ensureStartedAsync(structuredClone(helpers.dependencies.settings));
        const until = Date.now() + 30_000;
        do {
          prepared = (await repo.getById(user, hookId)).scopes.leakNot.prepared;
          if (JSON.stringify(prepared) === JSON.stringify(MATCHES_NOTHING)) break;
          await new Promise((resolve) => setTimeout(resolve, 200));
        } while (Date.now() < until);
      } finally {
        await manager.stopAsync();
      }
      assert.deepStrictEqual(prepared, MATCHES_NOTHING);
    });

    it('[WHRS4] with the webhooks service run on its own (`webhooks.inProcess: false`), the api-server still resolves the stored scopes again when it starts', async function () {
      this.timeout(90_000);
      const { DynamicInstanceManager } = require('test-helpers');
      const { fileURLToPath } = require('node:url');
      const res = await coreRequest.post(`/${username}/webhooks`).set('Authorization', appToken)
        .send({ url: 'https://whrs.example/hook-' + cuid(), scopes: { leakNot: scopes.leakNot } });
      assert.strictEqual(res.status, 201, JSON.stringify(res.body));
      const hookId = res.body.webhook.id;
      const hook = await repo.getById(user, hookId);
      await hook.update({ scopes: { leakNot: { ...hook.scopes.leakNot, prepared: { streams: [[{ any: ['whrs-s'] }]] } } } });
      const manager = new DynamicInstanceManager({ serverFilePath: fileURLToPath(new URL('../bin/server', import.meta.url)) });
      const settings = structuredClone(helpers.dependencies.settings);
      settings.webhooks = { ...(settings.webhooks || {}), inProcess: false };
      let prepared;
      try {
        await manager.ensureStartedAsync(settings);
        const until = Date.now() + 30_000;
        do {
          prepared = (await repo.getById(user, hookId)).scopes.leakNot.prepared;
          if (JSON.stringify(prepared) === JSON.stringify(MATCHES_NOTHING)) break;
          await new Promise((resolve) => setTimeout(resolve, 200));
        } while (Date.now() < until);
      } finally {
        await manager.stopAsync();
      }
      assert.deepStrictEqual(prepared, MATCHES_NOTHING);
    });
  });

  describe('[SNWD] scoped webhooks of a DPoP-bound access', () => {
    let username, personalToken, accessId, hookId;
    const scopes = { a: { kind: 'events', query: { streams: ['snwd-a'] } } };
    before(async () => {
      await fixtures.clean();
      username = cuid();
      personalToken = cuid();
      accessId = cuid();
      hookId = cuid();
      await fixtures.user(username, {}, async (user) => {
        user.stream({ id: 'snwd-a', name: 'A' });
        user.access({ type: 'personal', token: personalToken });
        user.session(personalToken);
        user.access({ id: accessId, type: 'app', token: cuid(), name: 'snwd-app', permissions: [{ streamId: 'snwd-a', level: 'read' }], clientData: { dpop: { jkt: 'snwd-thumbprint' } } });
        user.webhook({ id: hookId, url: 'https://snwd.example/hook' }, accessId);
      });
    });
    after(async () => { await fixtures.clean(); });

    it('[SNWA6] the owner sets scopes on, and renames, a DPoP-bound access: the scopes stay, the webhook stays active', async () => {
      const set = await coreRequest.put(`/${username}/webhooks/${hookId}`).set('Authorization', personalToken).send({ scopes });
      assert.strictEqual(set.status, 200, JSON.stringify(set.body));
      const renamed = await coreRequest.put(`/${username}/accesses/${accessId}`).set('Authorization', personalToken).send({ name: 'snwd-app-renamed' });
      assert.strictEqual(renamed.status, 200, JSON.stringify(renamed.body));
      const after = await coreRequest.get(`/${username}/webhooks/${hookId}`).set('Authorization', personalToken);
      assert.deepStrictEqual(after.body.webhook.scopes, scopes);
      assert.strictEqual(after.body.webhook.state, 'active');
    });
  });

  describe('[WH07] POST /:webhookId/test', () => {
    const postPath = '/notifications';

    let notificationsServer, port;
    before(async () => {
      notificationsServer = new HttpServer(postPath, 200);
      await notificationsServer.listen();
      port = notificationsServer.port;
    });

    before(() => {
      personalAccessToken = cuid();
      appAccessId1 = cuid();
      appAccessToken1 = cuid();
      appAccessId2 = cuid();
      appAccessToken2 = cuid();
      sharedAccessId = cuid();
      sharedAccessToken = cuid();
      webhookId1 = cuid();
      webhookId2 = cuid();
      webhookId3 = cuid();
    });

    before(() => {
      username = cuid();
      return fixtures.user(username, {}, async (user) => {
        user.access({
          type: 'personal', token: personalAccessToken
        });
        user.session(personalAccessToken);
        user.access({
          id: appAccessId1,
          type: 'app',
          token: appAccessToken1
        });
        user.access({
          id: appAccessId2,
          type: 'app',
          token: appAccessToken2
        });
        user.access({
          id: sharedAccessId,
          type: 'shared',
          token: sharedAccessToken
        });
        user.webhook({
          url: 'http://127.0.0.1:' + port + postPath,
          id: webhookId1,
          // tested three times in a row below; test calls follow the interval
          minIntervalMs: 1
        }, appAccessId1);
        user.webhook({
          id: webhookId2
        }, appAccessId2);
        user.webhook({
          url: 'http://127.0.0.1:' + port + postPath,
          id: webhookId3
        }, sharedAccessId);
      });
    });

    after(async () => {
      await fixtures.clean();
      await notificationsServer.close();
    });

    describe('[WH45] when using an app token', () => {
      describe('[WH46] when the webhook exists', () => {
        describe('[WH47] when the URL is valid', () => {
          let response;
          before(async () => {
            response = await coreRequest
              .post(`/${username}/webhooks/${webhookId1}/test`)
              .set('Authorization', appAccessToken1);
          });

          it('[ZM2B] should return a status 200 with a webhook object', () => {
            validation.check(response, {
              schema: methodsSchema.test.result,
              status: 200
            });
          });

          it('[Q7KL] should send a POST request to the URL', async () => {
            assert.strictEqual(notificationsServer.isMessageReceived(), true);
          }).timeout(1000);
        });

        describe('[WH48] when the URL is invalid', () => {
          let response;
          before(async () => {
            notificationsServer.setResponseStatus(404);
            response = await coreRequest
              .post(`/${username}/webhooks/${webhookId1}/test`)
              .set('Authorization', appAccessToken1);
          });

          it('[KLRO] should return a status 400 with an error object', () => {
            validation.check(response, {
              status: 400,
              id: ErrorIds.UnknownReferencedResource
            });
          });
        });
      });

      describe('[WH49] when the webhook does not exist', () => {
        let response;
        before(async () => {
          const res = await coreRequest
            .post(`/${username}/webhooks/doesnotexist/test`)
            .set('Authorization', appAccessToken1);
          response = res;
        });

        it('[KXA8] should return a status 404 with a unknown resource error', () => {
          validation.checkErrorUnknown(response);
        });
      });

      describe('[WH50] when the webhook is outside of its scope', () => {
        let response;
        before(async () => {
          const res = await coreRequest
            .post(`/${username}/webhooks/${webhookId2}/test`)
            .set('Authorization', appAccessToken1);
          response = res;
        });

        it('[KZJD] should return a status 403 with a forbidden error', () => {
          validation.checkErrorForbidden(response);
        });
      });
    });

    describe('[WH51] when using a personal token', () => {
      describe('[WH52] when the webhook exists', () => {
        let response;
        before(async () => {
          notificationsServer.resetMessageReceived();
          notificationsServer.setResponseStatus(200);
          const res = await coreRequest
            .post(`/${username}/webhooks/${webhookId1}/test`)
            .set('Authorization', personalAccessToken);
          response = res;
        });

        it('[HYZZ] should return a status 200 with a webhook object', () => {
          validation.check(response, {
            schema: methodsSchema.test.result,
            status: 200
          });
        });

        it('[SBI7] should send a POST request to the URL', async () => {
          assert.strictEqual(notificationsServer.isMessageReceived(), true);
        }).timeout(1000);
      });
    });

    describe('[WH53] when using a shared token', () => {
      describe('[WH54] when the webhook exists', () => {
        let response;
        before(async () => {
          notificationsServer.resetMessageReceived();
          notificationsServer.setResponseStatus(200);
          const res = await coreRequest
            .post(`/${username}/webhooks/${webhookId3}/test`)
            .set('Authorization', sharedAccessToken);
          response = res;
        });

        it('[O8PB] should return a status 200 with a webhook object', () => {
          validation.check(response, {
            schema: methodsSchema.test.result,
            status: 200
          });
        });

        it('[C62I] should send a POST request to the URL', async () => {
          assert.strictEqual(notificationsServer.isMessageReceived(), true);
        }).timeout(1000);
      });
    });
  });

  describe('[WV00] create input and destination rules', () => {
    const http = require('node:http');
    let vUsername, vAppToken, vAppId, vOtherAppId, restoreAllowList;
    let receiver, receivedCount, receiverStatus;

    // Through the test config scope: a config.set() value, even a restored
    // one, would outrank every later injection for the rest of the run.
    function setAllowList (list) {
      resetAllowList();
      restoreAllowList = injectTestConfigSnapshot({ webhooks: { allowedPrivateHosts: list } });
    }
    function resetAllowList () {
      if (restoreAllowList != null) restoreAllowList();
      restoreAllowList = null;
    }
    function create (body) {
      return coreRequest
        .post(`/${vUsername}/webhooks`)
        .set('Authorization', vAppToken)
        .send(body);
    }
    async function storedWebhooksCount () {
      const findAsync = promisify((u, q, o, cb) => getWebhooksStorage().find(u, q, o, cb));
      return (await findAsync({ id: vUsername }, {}, {})).length;
    }

    before(async () => {
      await fixtures.clean();
      vUsername = cuid();
      vAppToken = cuid();
      vAppId = cuid();
      vOtherAppId = cuid();
      await fixtures.user(vUsername, {}, async (user) => {
        user.access({ id: vAppId, type: 'app', token: vAppToken });
        user.access({ id: vOtherAppId, type: 'app', token: cuid() });
      });
      receivedCount = 0;
      receiverStatus = 200;
      receiver = http.createServer((req, res) => {
        receivedCount++;
        req.resume();
        res.statusCode = receiverStatus;
        res.end();
      });
      // default host: listens on both loopback families, as `localhost` may resolve to either
      await new Promise((resolve) => receiver.listen(0, resolve));
    });
    after(async () => {
      resetAllowList();
      receiver.closeAllConnections();
      await new Promise((resolve) => receiver.close(resolve));
      await fixtures.clean();
    });

    describe('[WV01] without allowed private hosts', () => {
      before(() => setAllowList([]));
      after(() => resetAllowList());

      it('[WVA1] refuses a URL with a loopback, private, link-local or metadata IP address', async () => {
        for (const url of [
          'http://127.0.0.1:5553/notifications', 'http://2130706433/', 'http://10.0.0.1/hook', 'http://172.16.5.4/hook',
          'http://192.168.1.10/hook', 'http://169.254.169.254/latest/meta-data/', 'http://100.64.0.1/hook',
          'http://[::1]/hook', 'http://[::ffff:127.0.0.1]/hook', 'http://[fd00::1]/hook', 'http://[fe80::1]/hook', 'http://0.0.0.0/hook'
        ]) {
          const res = await create({ url });
          assert.strictEqual(res.status, 400, url);
          assert.strictEqual(res.body.error.id, ErrorIds.InvalidParametersFormat, url);
        }
        assert.strictEqual(await storedWebhooksCount(), 0);
      });

      it('[WVA2] refuses other schemes, credentials and over-long URLs', async () => {
        for (const url of [
          'ftp://hooks.example.com/', 'file:///etc/passwd', 'https://user:secret@hooks.example.com/',
          'hooks.example.com/no-scheme', 'https://hooks.example.com/' + 'a'.repeat(2048)
        ]) {
          const res = await create({ url });
          assert.strictEqual(res.status, 400, url.slice(0, 60));
        }
        assert.strictEqual(await storedWebhooksCount(), 0);
      });

      it('[WVA3] webhooks.test of a host name resolving to loopback: same error as a failed call, nothing reaches the receiver', async () => {
        const port = receiver.address().port;
        // tested twice in a row; test calls follow the webhook's interval
        const created = await withInjectedConfig({ webhooks: { minIntervalMs: 1 } },
          () => create({ url: `http://localhost:${port}/wva3?k=v` }));
        assert.strictEqual(created.status, 201);
        const id = created.body.webhook.id;

        // reference: an allowed receiver answering 404
        setAllowList(['localhost']);
        receiverStatus = 404;
        const reference = await coreRequest.post(`/${vUsername}/webhooks/${id}/test`).set('Authorization', vAppToken);
        assert.strictEqual(reference.status, 400);
        assert.strictEqual(receivedCount, 1);

        setAllowList([]);
        receiverStatus = 200;
        const refused = await coreRequest.post(`/${vUsername}/webhooks/${id}/test`).set('Authorization', vAppToken);
        assert.strictEqual(refused.status, 400);
        assert.strictEqual(refused.body.error.id, ErrorIds.UnknownReferencedResource);
        assert.deepStrictEqual(refused.body.error, reference.body.error);
        assert.strictEqual(receivedCount, 1, 'the refused call must not reach the receiver');
      });
    });

    describe('[WV02] with allowed private hosts', () => {
      it('[WVA4] lets an allowed private host through', async () => {
        setAllowList(['localhost']);
        receiverStatus = 200;
        const before = receivedCount;
        const created = await create({ url: `http://localhost:${receiver.address().port}/wva4` });
        assert.strictEqual(created.status, 201);
        const res = await coreRequest.post(`/${vUsername}/webhooks/${created.body.webhook.id}/test`).set('Authorization', vAppToken);
        assert.strictEqual(res.status, 200);
        assert.strictEqual(receivedCount, before + 1);
        resetAllowList();
      });

      it('[WHTT1] webhooks.test follows the webhook\'s minimum interval: a second test right away is refused, the receiver is not called', async () => {
        setAllowList(['localhost']);
        receiverStatus = 200;
        try {
          const created = await create({ url: `http://localhost:${receiver.address().port}/whtt1` });
          assert.strictEqual(created.status, 201);
          const id = created.body.webhook.id;
          const before = receivedCount;
          const first = await coreRequest.post(`/${vUsername}/webhooks/${id}/test`).set('Authorization', vAppToken);
          assert.strictEqual(first.status, 200, JSON.stringify(first.body));
          const second = await coreRequest.post(`/${vUsername}/webhooks/${id}/test`).set('Authorization', vAppToken);
          assert.strictEqual(second.status, 429, JSON.stringify(second.body));
          assert.strictEqual(second.body.error.id, ErrorIds.TooManyAttempts);
          assert.ok(Number(second.headers['retry-after']) >= 1, JSON.stringify(second.headers));
          assert.strictEqual(receivedCount, before + 1, 'the refused test never reaches the receiver');
        } finally {
          resetAllowList();
        }
      });

      it('[WVA5] accepts an allowed private IP literal at creation', async () => {
        setAllowList(['10.20.0.0/16']);
        const res = await create({ url: 'http://10.20.1.2/wva5' });
        assert.strictEqual(res.status, 201);
        const other = await create({ url: 'http://10.21.1.2/wva5' });
        assert.strictEqual(other.status, 400);
        resetAllowList();
      });
    });

    describe('[WV03] server-managed fields', () => {
      it('[WVB1] refuses an accessId, even of another access of the user', async () => {
        const res = await create({ url: 'https://wvb1.example.com/hook', accessId: vOtherAppId });
        assert.strictEqual(res.status, 400);
        assert.strictEqual(res.body.error.id, ErrorIds.InvalidParametersFormat);
      });

      it('[WVB2] refuses id, maxRetries, minIntervalMs, state, counters and tracking properties', async () => {
        for (const extra of [
          { id: cuid() }, { maxRetries: 1000 }, { minIntervalMs: 1 }, { state: 'inactive' }, { runCount: 3 },
          { failCount: 2 }, { currentRetries: 1 }, { runs: [] }, { lastRun: { status: 200, timestamp: 1 } },
          { created: 1 }, { createdBy: 'someone' }, { unknownField: true }
        ]) {
          const res = await create(Object.assign({ url: `https://wvb2-${cuid()}.example.com/hook` }, extra));
          assert.strictEqual(res.status, 400, JSON.stringify(extra));
          assert.strictEqual(res.body.error.id, ErrorIds.InvalidParametersFormat, JSON.stringify(extra));
        }
      });

      it('[WVB3] creates from url (and scopes) with server-assigned values', async () => {
        const res = await create({ url: 'https://wvb3.example.com/hook' });
        assert.strictEqual(res.status, 201);
        const w = res.body.webhook;
        const config = require('@pryv/boiler').getConfigSync();
        assert.strictEqual(w.accessId, vAppId);
        assert.strictEqual(w.state, 'active');
        assert.strictEqual(w.maxRetries, config.get('webhooks:maxRetries'));
        assert.strictEqual(w.minIntervalMs, config.get('webhooks:minIntervalMs'));
        assert.strictEqual(w.runCount, 0);
        assert.strictEqual(w.failCount, 0);
        assert.strictEqual(w.currentRetries, 0);
        assert.deepStrictEqual(w.runs, []);
        assert.strictEqual(w.createdBy, vAppId);
      });

      it('[WVB4] update refuses accessId and an unknown state', async () => {
        const created = await create({ url: 'https://wvb4.example.com/hook' });
        const id = created.body.webhook.id;
        const res = await coreRequest.put(`/${vUsername}/webhooks/${id}`).set('Authorization', vAppToken).send({ accessId: vOtherAppId });
        assert.strictEqual(res.status, 403);
        const bad = await coreRequest.put(`/${vUsername}/webhooks/${id}`).set('Authorization', vAppToken).send({ state: 'paused' });
        assert.strictEqual(bad.status, 400);
        const after = await coreRequest.get(`/${vUsername}/webhooks/${id}`).set('Authorization', vAppToken);
        assert.strictEqual(after.body.webhook.accessId, vAppId);
        assert.strictEqual(after.body.webhook.state, 'active');
      });
    });
  });

  describe('[WHSC] signed webhook calls', () => {
    const http = require('node:http');
    const { createHmac } = require('node:crypto');
    const { pubsub } = require('messages');
    const { sanitize } = require('storages/interfaces/backup/sanitize.ts');
    const SECRET_RE = /^whsec_[A-Za-z0-9_-]{43}$/;
    let sUsername, appToken, appId, otherAppToken, personalToken, legacyId;
    let receiver, receiverUrl;
    const requests = [];

    function create (url) {
      // tested several times in a row: test calls follow the webhook's interval
      return withInjectedConfig({ webhooks: { minIntervalMs: 1 } }, () => coreRequest
        .post(`/${sUsername}/webhooks`)
        .set('Authorization', appToken)
        .send({ url }));
    }
    function call (id, token = appToken) {
      return coreRequest.post(`/${sUsername}/webhooks/${id}/test`).set('Authorization', token);
    }
    function rotate (id, token = appToken) {
      return coreRequest.post(`/${sUsername}/webhooks/${id}/rotate-secret`).set('Authorization', token);
    }
    // What a receiver does: recompute the HMAC over "<t>." and the raw body.
    function verifies (header, secret, raw) {
      const m = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(header ?? '');
      if (m == null) return false;
      return m[2] === createHmac('sha256', secret).update(m[1] + '.').update(raw).digest('hex');
    }
    const findOneAsync = promisify((u, q, o, cb) => getWebhooksStorage().findOne(u, q, o, cb));

    before(async () => {
      await fixtures.clean();
      receiver = http.createServer((req, res) => {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
          requests.push({ url: req.url, header: req.headers['pryv-signature'], raw: Buffer.concat(chunks) });
          res.end();
        });
      });
      await new Promise((resolve) => receiver.listen(0, '127.0.0.1', resolve));
      receiverUrl = (path) => `http://127.0.0.1:${receiver.address().port}/${path}`;
      sUsername = cuid();
      appToken = cuid();
      appId = cuid();
      otherAppToken = cuid();
      personalToken = cuid();
      legacyId = cuid();
      await fixtures.user(sUsername, {}, async (user) => {
        user.access({ type: 'personal', token: personalToken });
        user.session(personalToken);
        user.stream({ id: 'whsi-stream', name: 'WHSI' });
        user.access({ id: appId, type: 'app', token: appToken, permissions: [{ streamId: 'whsi-stream', level: 'read' }] });
        user.access({ id: cuid(), type: 'app', token: otherAppToken });
        // a webhook stored before calls were signed: no secret
        user.webhook({ id: legacyId, url: receiverUrl('legacy'), minIntervalMs: 1 }, appId);
      });
    });
    after(async () => {
      receiver.closeAllConnections();
      await new Promise((resolve) => receiver.close(resolve));
      await fixtures.clean();
    });

    it('[WHSG5] create returns the secret once; get, getOne, update and test show signed only', async () => {
      const created = await create(receiverUrl('whsg5'));
      assert.strictEqual(created.status, 201, JSON.stringify(created.body));
      validation.check(created, { status: 201, schema: methodsSchema.create.result });
      const { id, secret } = created.body.webhook;
      assert.match(secret, SECRET_RE);
      assert.strictEqual(created.body.webhook.signed, true);

      const one = await coreRequest.get(`/${sUsername}/webhooks/${id}`).set('Authorization', appToken);
      validation.check(one, { status: 200, schema: methodsSchema.getOne.result });
      const list = await coreRequest.get(`/${sUsername}/webhooks`).set('Authorization', personalToken);
      validation.check(list, { status: 200, schema: methodsSchema.get.result });
      const updated = await coreRequest.put(`/${sUsername}/webhooks/${id}`).set('Authorization', appToken).send({ state: 'active' });
      validation.check(updated, { status: 200, schema: methodsSchema.update.result });
      const tested = await call(id);
      validation.check(tested, { status: 200, schema: methodsSchema.test.result });
      for (const [name, webhook] of [['getOne', one.body.webhook], ['get', list.body.webhooks.find((w) => w.id === id)],
        ['update', updated.body.webhook], ['test', tested.body.webhook]]) {
        assert.strictEqual(webhook.secret, undefined, name);
        assert.strictEqual(webhook.signed, true, name);
      }
      for (const [name, res] of [['getOne', one], ['get', list], ['update', updated], ['test', tested]]) {
        assert.ok(!JSON.stringify(res.body).includes(secret), 'no secret in the ' + name + ' result');
      }
      // stored as minted
      assert.strictEqual((await findOneAsync({ id: sUsername }, { id: { $eq: id } }, {})).secret, secret);
    });

    it('[WHSG4] webhooks.test calls are signed with the secret, over the exact bytes received', async () => {
      const created = await create(receiverUrl('whsg4'));
      const { id, secret } = created.body.webhook;
      const res = await call(id);
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));
      const received = requests.at(-1);
      assert.strictEqual(received.url, '/whsg4');
      assert.ok(verifies(received.header, secret, received.raw), 'signature verifies: ' + received.header);
      const t = Number(/^t=(\d+),/.exec(received.header)[1]);
      assert.ok(Math.abs(t - Date.now() / 1000) < 60, 't is the time of the call');
      assert.deepStrictEqual(JSON.parse(received.raw.toString()).messages, ['test']);
    });

    it('[WHSG6] a webhook stored without a secret sends no signature and reads signed: false', async () => {
      const one = await coreRequest.get(`/${sUsername}/webhooks/${legacyId}`).set('Authorization', appToken);
      assert.strictEqual(one.status, 200, JSON.stringify(one.body));
      assert.strictEqual(one.body.webhook.signed, false);
      assert.strictEqual(one.body.webhook.secret, undefined);
      const res = await call(legacyId);
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));
      assert.strictEqual(res.body.webhook.signed, false);
      const received = requests.at(-1);
      assert.strictEqual(received.url, '/legacy');
      assert.strictEqual(received.header, undefined);
    });

    it('[WHSG7] the pubsub messages of create and rotateSecret carry the webhook id only', async () => {
      const messages = [];
      const onCreate = (msg) => messages.push(msg);
      const onDelete = (msg) => messages.push(msg);
      pubsub.webhooks.on(pubsub.WEBHOOKS_CREATE, onCreate);
      pubsub.webhooks.on(pubsub.WEBHOOKS_DELETE, onDelete);
      let created, rotated;
      try {
        created = await create(receiverUrl('whsg7'));
        rotated = await rotate(created.body.webhook.id);
      } finally {
        pubsub.webhooks.off(pubsub.WEBHOOKS_CREATE, onCreate);
        pubsub.webhooks.off(pubsub.WEBHOOKS_DELETE, onDelete);
      }
      assert.strictEqual(created.status, 201, JSON.stringify(created.body));
      assert.strictEqual(rotated.status, 200, JSON.stringify(rotated.body));
      const own = messages.filter((m) => m.username === sUsername);
      // create: load; rotate: stop + load
      assert.strictEqual(own.length, 3, JSON.stringify(own));
      for (const m of own) {
        assert.deepStrictEqual(Object.keys(m.webhook), ['id']);
        assert.strictEqual(m.webhook.id, created.body.webhook.id);
        const text = JSON.stringify(m);
        assert.ok(!text.includes(created.body.webhook.secret) && !text.includes(rotated.body.webhook.secret) && !text.includes('whsec_'), text);
      }
    });

    it('[WHSR1] rotateSecret returns a new secret; the next call verifies with it, not with the old one', async () => {
      const created = await create(receiverUrl('whsr1'));
      const { id, secret: oldSecret } = created.body.webhook;
      const rotated = await rotate(id);
      validation.check(rotated, { status: 200, schema: methodsSchema.rotateSecret.result });
      const newSecret = rotated.body.webhook.secret;
      assert.match(newSecret, SECRET_RE);
      assert.notStrictEqual(newSecret, oldSecret);
      assert.strictEqual(rotated.body.webhook.signed, true);
      assert.strictEqual(rotated.body.webhook.id, id);
      assert.ok(rotated.body.webhook.modified >= created.body.webhook.modified);
      const one = await coreRequest.get(`/${sUsername}/webhooks/${id}`).set('Authorization', appToken);
      assert.strictEqual(one.body.webhook.secret, undefined);
      const res = await call(id);
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));
      const received = requests.at(-1);
      assert.strictEqual(received.url, '/whsr1');
      assert.ok(verifies(received.header, newSecret, received.raw), 'verifies with the new secret');
      assert.ok(!verifies(received.header, oldSecret, received.raw), 'not with the old one');
    });

    it('[WHSR6] rotateSecret gives a webhook stored without a secret its first one', async () => {
      const rotated = await rotate(legacyId, personalToken);
      assert.strictEqual(rotated.status, 200, JSON.stringify(rotated.body));
      assert.match(rotated.body.webhook.secret, SECRET_RE);
      assert.strictEqual(rotated.body.webhook.signed, true);
      const res = await call(legacyId);
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));
      const received = requests.at(-1);
      assert.strictEqual(received.url, '/legacy');
      assert.ok(verifies(received.header, rotated.body.webhook.secret, received.raw));
    });

    it('[WHSR2] rotateSecret by another app access is forbidden and leaves the secret unchanged', async () => {
      const created = await create(receiverUrl('whsr2'));
      const { id, secret } = created.body.webhook;
      const res = await rotate(id, otherAppToken);
      validation.checkErrorForbidden(res);
      assert.ok(!JSON.stringify(res.body).includes('whsec_'));
      assert.strictEqual((await findOneAsync({ id: sUsername }, { id: { $eq: id } }, {})).secret, secret);
      const unknown = await rotate('doesnotexist');
      validation.checkErrorUnknown(unknown);
    });

    it('[WHSR4] a deleted webhook row holds no secret and no scopes', async () => {
      // with scopes: the tombstone must drop them too (on SQLite as on PostgreSQL)
      const created = await coreRequest
        .post(`/${sUsername}/webhooks`)
        .set('Authorization', appToken)
        .send({ url: receiverUrl('whsr4'), scopes: { s: { kind: 'events', query: { streams: ['whsi-stream'] } } } });
      assert.strictEqual(created.status, 201, JSON.stringify(created.body));
      const { id } = created.body.webhook;
      assert.ok((await findOneAsync({ id: sUsername }, { id: { $eq: id } }, {})).scopes != null, 'stored with its scopes');
      const del = await coreRequest.delete(`/${sUsername}/webhooks/${id}`).set('Authorization', appToken);
      assert.strictEqual(del.status, 200, JSON.stringify(del.body));
      const findDeletionsAsync = promisify((u, s, o, cb) => getWebhooksStorage().findDeletions(u, s, o, cb));
      const tombstone = (await findDeletionsAsync({ id: sUsername }, 0, {})).find((w) => w?.id === id);
      assert.ok(tombstone != null, 'the tombstone is kept');
      assert.ok(tombstone.secret == null, JSON.stringify(tombstone));
      assert.ok(tombstone.url == null && tombstone.scopes == null, JSON.stringify(tombstone));
      // a rotation racing the delete writes nothing on the tombstone
      const repository = new (require('business').webhooks.Repository)(getWebhooksStorage());
      await repository.updateOne({ id: sUsername, username: sUsername }, { secret: 'whsec_late' }, id);
      const after = (await findDeletionsAsync({ id: sUsername }, 0, {})).find((w) => w?.id === id);
      assert.ok(after.secret == null, JSON.stringify(after));
    });

    it('[WHSR5] a backup export and restore keeps the secret', async () => {
      const created = await create(receiverUrl('whsr5'));
      const { id, secret } = created.body.webhook;
      const user = { id: sUsername, username: sUsername };
      const storage = getWebhooksStorage();
      const exported = await promisify((u, cb) => storage.exportAll(u, cb))(user);
      // as the backup writes and reads it: sanitized, one JSON line per item
      const lines = exported.filter((w) => w != null).map((w) => JSON.stringify(sanitize(w)));
      const item = JSON.parse(lines.find((l) => JSON.parse(l).id === id));
      assert.strictEqual(item.secret, secret, 'the export carries the secret');
      await promisify((u, cb) => storage.removeAll(u, cb))(user);
      await promisify((u, d, cb) => storage.importAll(u, d, cb))(user, lines.map((l) => JSON.parse(l)));
      assert.strictEqual((await findOneAsync(user, { id: { $eq: id } }, {})).secret, secret);
      const res = await call(id);
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));
      assert.ok(verifies(requests.at(-1).header, secret, requests.at(-1).raw), 'the restored webhook signs with the same secret');
    });

    /** Overwrite a stored secret with another account's sealed value (same key): it does not open here. */
    async function damageStoredSecret (id) {
      const sl = await require('storage').getStorageLayer();
      const sealed = sl.accesses.tokenProtection.sealSecret('webhook-secret:another-user', 'whsec_x');
      if (sl.engine === 'postgresql') {
        await require('storages').databasePG.query('UPDATE webhooks SET secret = $1 WHERE id = $2', [sealed, id]);
        return;
      }
      const { UserBaseStorageDb } = require('storages/engines/sqlite/src/userBaseStorage/UserBaseStorageDb.ts');
      const udb = await UserBaseStorageDb.forUser(sUsername);
      const d = JSON.parse(udb.db.prepare('SELECT data FROM webhooks WHERE id = ?').get(id).data);
      d.secret = sealed;
      udb.db.prepare('UPDATE webhooks SET data = ? WHERE id = ?').run(JSON.stringify(d), id);
    }

    it('[PCWH8] a webhook whose stored secret does not open: activating it is refused (rotate it), its test call calls nobody; after a rotation it activates', async () => {
      const created = await create(receiverUrl('pcwh8'));
      const { id } = created.body.webhook;
      await damageStoredSecret(id);
      const one = await coreRequest.get(`/${sUsername}/webhooks/${id}`).set('Authorization', appToken);
      assert.strictEqual(one.body.webhook.state, 'inactive');
      assert.strictEqual(one.body.webhook.signed, false);
      const activate = () => coreRequest.put(`/${sUsername}/webhooks/${id}`).set('Authorization', appToken).send({ state: 'active' });
      const refused = await activate();
      assert.strictEqual(refused.status, 400, JSON.stringify(refused.body));
      assert.strictEqual(refused.body.error.id, ErrorIds.InvalidOperation);
      assert.match(refused.body.error.message, /rotate/);
      const before = requests.length;
      const tested = await call(id);
      assert.notStrictEqual(tested.status, 200, JSON.stringify(tested.body));
      assert.strictEqual(requests.length, before, 'no call');
      const rotated = await rotate(id);
      assert.strictEqual(rotated.status, 200, JSON.stringify(rotated.body));
      const ok = await activate();
      assert.strictEqual(ok.status, 200, JSON.stringify(ok.body));
      assert.strictEqual(ok.body.webhook.state, 'active');
    });

    it('[PCWH9] only an activation tells the webhooks service to reload the running copy', async () => {
      const created = await create(receiverUrl('pcwh9'));
      const { id } = created.body.webhook;
      const activations = [];
      const onActivate = (msg) => { if (msg.username === sUsername) activations.push(msg); };
      pubsub.webhooks.on(pubsub.WEBHOOKS_ACTIVATE, onActivate);
      try {
        const put = (update) => coreRequest.put(`/${sUsername}/webhooks/${id}`).set('Authorization', appToken).send(update);
        assert.strictEqual((await put({ state: 'inactive' })).status, 200);
        assert.strictEqual(activations.length, 0, 'not for a deactivation');
        assert.strictEqual((await put({ state: 'active' })).status, 200);
        await new Promise((resolve) => setTimeout(resolve, 50));
        assert.deepStrictEqual(activations.map((m) => m.webhook), [{ id }]);
      } finally {
        pubsub.webhooks.off(pubsub.WEBHOOKS_ACTIVATE, onActivate);
      }
    });
  });
});
