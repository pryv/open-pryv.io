/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';
const require = createRequire(import.meta.url);
const __dirname = dirname(fileURLToPath(import.meta.url));
/* global initTests, initCore, coreRequest, getNewFixture, assert, cuid, charlatan */

const path = require('path');

// Test attachment for upload tests
const attachmentPath = path.resolve(__dirname, '../../test-helpers/src/data/attachments/document.pdf');
const attachmentFilename = 'document.pdf';

const { getConfig } = require('@pryv/boiler');
let isAuditActive = true;

describe('[PCRO] permissions create-only level', () => {
  let fixtures;
  before(async function () {
    await initTests();
    await initCore();
    fixtures = getNewFixture();
    const config = await getConfig();
    isAuditActive = config.get('audit:active');
  });
  after(async () => {
    await fixtures.clean();
  });

  let user,
    username,
    streamParentId,
    streamCreateOnlyId,
    streamOutId,
    readAccessId,
    readAccessToken,
    createOnlyToken,
    coWithReadParentToken,
    coWithContributeParentToken,
    masterToken,
    manageAccessToken,
    contributeAccessToken,
    createOnlyEventId,
    streamParentIdAndCreateOnlyEventId,
    eventOutId;

  before(() => {
    username = cuid();
    readAccessId = cuid();
    readAccessToken = cuid();
    createOnlyToken = cuid();
    coWithReadParentToken = cuid();
    coWithContributeParentToken = cuid();
    masterToken = cuid();
    manageAccessToken = cuid();
    contributeAccessToken = cuid();
    streamParentId = cuid();
    streamCreateOnlyId = cuid();
    streamOutId = cuid();
    createOnlyEventId = cuid();
    streamParentIdAndCreateOnlyEventId = cuid();
    eventOutId = cuid();
  });

  before(async () => {
    user = await fixtures.user(username, {});
    const streamParent = await user.stream({
      id: streamParentId,
      name: 'Does not matter at all'
    });
    const streamCreateOnly = await user.stream({
      parentId: streamParentId,
      id: streamCreateOnlyId,
      name: 'Does not matter',
      singleActivity: true
    });
    const streamOut = await user.stream({
      id: streamOutId,
      name: 'Does not matter either'
    });
    await user.access({
      type: 'app',
      id: readAccessId,
      token: readAccessToken,
      permissions: [
        {
          streamId: streamCreateOnlyId,
          level: 'read'
        }
      ]
    });
    await user.access({
      type: 'app',
      token: createOnlyToken,
      permissions: [
        {
          streamId: streamCreateOnlyId,
          level: 'create-only'
        }
      ]
    });
    await user.access({
      type: 'app',
      token: coWithReadParentToken,
      permissions: [
        {
          streamId: streamCreateOnlyId,
          level: 'create-only'
        },
        {
          streamId: streamParentId,
          level: 'read'
        }
      ]
    });
    await user.access({
      type: 'app',
      token: coWithContributeParentToken,
      permissions: [
        {
          streamId: streamCreateOnlyId,
          level: 'create-only'
        },
        {
          streamId: streamParentId,
          level: 'contribute'
        }
      ]
    });
    await user.access({
      type: 'app',
      token: masterToken,
      permissions: [
        {
          streamId: '*',
          level: 'manage'
        }
      ]
    });
    await user.access({
      type: 'app',
      token: manageAccessToken,
      permissions: [
        {
          streamId: streamCreateOnlyId,
          level: 'manage'
        }
      ]
    });
    await user.access({
      type: 'app',
      token: contributeAccessToken,
      permissions: [
        {
          streamId: streamCreateOnlyId,
          level: 'contribute'
        }
      ]
    });
    await streamParent.event();
    await user.event({
      id: streamParentIdAndCreateOnlyEventId,
      streamIds: [streamParentId, streamCreateOnlyId]
    });
    await streamCreateOnly.event({
      id: createOnlyEventId,
      duration: null
    });
    await streamOut.event({
      id: eventOutId
    });
  });

  describe('[PCO01] Permissions - create-only level', function () {
    let basePath;
    before(() => {
      basePath = `/${username}/accesses`;
    });

    function reqPath (id) {
      return `${basePath}/${id}`;
    }

    describe('[PCO02] Accesses', function () {
      describe('[PCO07] GET /', function () {
        describe('[PCO08] when using an access with a "create-only" permissions', function () {
          let accesses;
          before(async function () {
            const res = await coreRequest
              .get(basePath)
              .set('Authorization', createOnlyToken);
            accesses = res.body.accesses;
          });
          it('[HOTO] should return an empty list', async function () {
            assert.ok(accesses);
            assert.strictEqual(accesses.length, 0);
          });
        });
      });

      describe('[PCO09] POST /', function () {
        describe('[PCO10] when using an access with a "create-only" permission', function () {
          it('[X4Z1] a masterToken should allow to create an access with a "create-only" permissions', async function () {
            const res = await coreRequest
              .post(basePath)
              .set('Authorization', masterToken)
              .send({
                type: 'shared',
                name: 'whatever',
                permissions: [{
                  streamId: streamCreateOnlyId,
                  level: 'create-only'
                }]
              });
            assert.strictEqual(res.status, 201);
            const access = res.body.access;
            assert.ok(access);
          });

          it('[ATCO] an appToken with managed rights should allow to create an access with a "create-only" permissions', async function () {
            const res = await coreRequest
              .post(basePath)
              .set('Authorization', manageAccessToken)
              .send({
                type: 'shared',
                name: 'whatever2nd',
                permissions: [{
                  streamId: streamCreateOnlyId,
                  level: 'create-only'
                }]
              });
            assert.strictEqual(res.status, 201);
            const access = res.body.access;
            assert.ok(access);
          });

          it('[ATCY] an appToken with managed rights should allow to create an access with a "create-only" permissions and selfRevoke forbidden', async function () {
            const res = await coreRequest
              .post(basePath)
              .set('Authorization', manageAccessToken)
              .send({
                type: 'shared',
                name: 'whatever2nd2nd',
                permissions: [{
                  streamId: streamCreateOnlyId,
                  level: 'create-only'
                }, {
                  feature: 'selfRevoke',
                  setting: 'forbidden'
                }]
              });
            assert.strictEqual(res.status, 201);
            const access = res.body.access;
            assert.ok(access);
          });

          it('[ATCR] an appToken with read rights should be forbidden to create an access with a "create-only" permissions', async function () {
            const res = await coreRequest
              .post(basePath)
              .set('Authorization', readAccessToken)
              .send({
                type: 'shared',
                name: 'whatever3rd',
                permissions: [{
                  streamId: streamCreateOnlyId,
                  level: 'create-only'
                }]
              });
            assert.strictEqual(res.status, 403);
            const error = res.body.error;
            assert.ok(error);
          });

          it('[ATCC] an appToken with contribute rights should be allowed to create an access with a "create-only" permissions', async function () {
            const res = await coreRequest
              .post(basePath)
              .set('Authorization', contributeAccessToken)
              .send({
                type: 'shared',
                name: 'whatever4th',
                permissions: [{
                  streamId: streamCreateOnlyId,
                  level: 'create-only'
                }]
              });
            assert.strictEqual(res.status, 201);
            const access = res.body.access;
            assert.ok(access);
          });

          it('[FEGI] a createOnlyToken should forbid to create an access with a "read" level permission permission', async function () {
            const res = await coreRequest
              .post(basePath)
              .set('Authorization', coWithContributeParentToken)
              .send({
                name: charlatan.App.name(),
                permissions: [
                  {
                    streamId: streamCreateOnlyId,
                    level: 'read'
                  }
                ]
              });
            const error = res.body.error;
            assert.ok(error);
            assert.strictEqual(res.status, 403);
            assert.ok(res.body.access == null);
          });
          it('[SL4P] should forbid to create an access with a "contribute" level permission', async function () {
            const res = await coreRequest
              .post(basePath)
              .set('Authorization', coWithContributeParentToken)
              .send({
                name: charlatan.App.name(),
                permissions: [
                  {
                    streamId: streamCreateOnlyId,
                    level: 'contribute'
                  }
                ]
              });
            const error = res.body.error;
            assert.ok(error);
            assert.strictEqual(res.status, 403);
            assert.ok(res.body.access == null);
          });
          it('[ZX1M] should forbid to create an access with a "manage" level permission', async function () {
            const res = await coreRequest
              .post(basePath)
              .set('Authorization', coWithContributeParentToken)
              .send({
                name: charlatan.App.name(),
                permissions: [
                  {
                    streamId: streamCreateOnlyId,
                    level: 'manage'
                  }
                ]
              });
            const error = res.body.error;
            assert.ok(error);
            assert.strictEqual(res.status, 403);
            assert.ok(res.body.access == null);
          });

          it('[ATCX] an appToken with "create-only" rights may create a "create-only" shared child there: it writes, it cannot read', async function () {
            const res = await coreRequest
              .post(basePath)
              .set('Authorization', createOnlyToken)
              .send({
                type: 'shared',
                name: 'co-child-' + cuid().slice(-8),
                permissions: [{ streamId: streamCreateOnlyId, level: 'create-only' }]
              });
            assert.strictEqual(res.status, 201, JSON.stringify(res.body));
            const child = res.body.access;
            assert.deepStrictEqual(
              child.permissions.filter((p) => p.streamId === streamCreateOnlyId),
              [{ streamId: streamCreateOnlyId, level: 'create-only' }]);
            const write = await coreRequest
              .post(`/${username}/events`)
              .set('Authorization', child.token)
              .send({ type: 'note/txt', content: 'from the child', streamIds: [streamCreateOnlyId] });
            assert.strictEqual(write.status, 201, JSON.stringify(write.body));
            const read = await coreRequest
              .get(`/${username}/events`)
              .set('Authorization', child.token)
              .query({ streams: [streamCreateOnlyId] });
            assert.strictEqual(read.status, 403);
            const readOne = await coreRequest
              .get(`/${username}/events/${write.body.event.id}`)
              .set('Authorization', child.token);
            assert.strictEqual(readOne.status, 403);
          });

          it('[ATCZ] an appToken with "create-only" rights may not create a "read", "contribute" or "manage" child there', async function () {
            for (const level of ['read', 'contribute', 'manage']) {
              const res = await coreRequest
                .post(basePath)
                .set('Authorization', createOnlyToken)
                .send({
                  type: 'shared',
                  name: 'co-child-' + level + '-' + cuid().slice(-8),
                  permissions: [{ streamId: streamCreateOnlyId, level }]
                });
              assert.strictEqual(res.status, 403, level + ': ' + JSON.stringify(res.body));
              assert.ok(res.body.access == null, level);
            }
            // Nor a child reaching a stream it has no permission on.
            const out = await coreRequest
              .post(basePath)
              .set('Authorization', createOnlyToken)
              .send({
                type: 'shared',
                name: 'co-child-out-' + cuid().slice(-8),
                permissions: [{ streamId: streamOutId, level: 'create-only' }]
              });
            assert.strictEqual(out.status, 403, JSON.stringify(out.body));
          });

          it('[ATCN] a "create-only" child of a "create-only" parent carries the parent\'s narrower sub-stream entry', async function () {
            // Parent: create-only on the parent stream, read on its child stream.
            // A create-only child there may not reach the child stream (read and
            // create-only together leave nothing): it gets that stream at none.
            const parentToken = cuid();
            await user.access({
              type: 'app',
              token: parentToken,
              permissions: [
                { streamId: streamParentId, level: 'create-only' },
                { streamId: streamCreateOnlyId, level: 'read' }
              ]
            });
            const res = await coreRequest
              .post(basePath)
              .set('Authorization', parentToken)
              .send({
                type: 'shared',
                name: 'co-carve-' + cuid().slice(-8),
                permissions: [{ streamId: streamParentId, level: 'create-only' }]
              });
            assert.strictEqual(res.status, 201, JSON.stringify(res.body));
            const perms = res.body.access.permissions;
            assert.ok(perms.some((p) => p.streamId === streamParentId && p.level === 'create-only'), JSON.stringify(perms));
            assert.ok(perms.some((p) => p.streamId === streamCreateOnlyId && p.level === 'none'), JSON.stringify(perms));
          });
        });
      });

      describe('[PCO11] PUT /', function () {
        it('[1WXJ] should forbid updating accesses', async function () {
          // Shared accesses (incl. create-only) cannot update anything
          // — canUpdateAccess returns false → 403 forbidden.
          const res = await coreRequest
            .put(reqPath(readAccessId))
            .set('Authorization', createOnlyToken)
            .send({
              clientData: {
                a: 'b'
              }
            });
          assert.strictEqual(res.status, 403);
        });
      });

      describe('[PCO12] DELETE /', function () {
        it('[G6IP] should forbid deleting accesses', async function () {
          const res = await coreRequest
            .del(reqPath(readAccessId))
            .set('Authorization', createOnlyToken);
          assert.strictEqual(res.status, 403);
        });
      });
    });
  });

  describe('[PCO03] Events', function () {
    let basePath;
    before(() => {
      basePath = `/${username}/events`;
    });

    function reqPath (id) {
      return `${basePath}/${id}`;
    }

    describe('[PC13] GET /', function () {
      it('[CKF3] should return an error list when fetching explicitly "create-only" streams', async function () {
        const query = {
          streams: [streamCreateOnlyId]
        };

        const res = await coreRequest
          .get(basePath)
          .set('Authorization', createOnlyToken)
          .query(query);
        assert.strictEqual(res.status, 403);
        assert.strictEqual(res.body.error.id, 'forbidden');
      });

      it('[V4KJ] should not return events when fetching "create-only" streams that are children of "read" streams', async function () {
        const res = await coreRequest
          .get(basePath)
          .set('Authorization', coWithReadParentToken);
        const events = res.body.events;
        assert.strictEqual(events.length, 1);
        for (const event of events) {
          assert.ok(event.streamIds.includes(streamParentId), 'Should only include "readable" streamId');
        }
      });

      it('[SYRW] should not return events when fetching "create-only" streams that are children of "contribute" streams', async function () {
        const res = await coreRequest
          .get(basePath)
          .set('Authorization', coWithContributeParentToken);
        const events = res.body.events;
        assert.strictEqual(events.length, 1);
        for (const event of events) {
          assert.ok(event.streamIds.includes(streamParentId), 'Should only include "readable" streamId');
        }
      });
    });

    describe('[PC14] GET /:id', function () {
      it('[N61I] should forbid fetching an event when using a "create-only" permission', async function () {
        const res = await coreRequest
          .get(reqPath(createOnlyEventId))
          .set('Authorization', createOnlyToken);
        assert.strictEqual(res.status, 403); // recieve unexistant to avoid discovery
      });
    });

    describe('[PC15] POST /', function () {
      it('[0G8I] should forbid creating events for out of scope streams', async function () {
        const params = {
          type: 'test/test',
          streamIds: [streamOutId]
        };

        const res = await coreRequest
          .post(basePath)
          .set('Authorization', createOnlyToken)
          .send(params);
        assert.strictEqual(res.status, 403);
      });

      it('[F406] should allow creating events for "create-only" streams', async function () {
        const params = {
          type: 'test/test',
          streamIds: [streamCreateOnlyId]
        };
        const res = await coreRequest
          .post(basePath)
          .set('Authorization', createOnlyToken)
          .send(params);
        assert.strictEqual(res.status, 201);
      });
    });

    describe('[PC16] PUT /', function () {
      it('[V0UO] should forbid updating events for "create-only" streams', async function () {
        const params = {
          content: 12
        };
        const res = await coreRequest
          .put(reqPath(createOnlyEventId))
          .set('Authorization', createOnlyToken)
          .send(params);
        assert.strictEqual(res.status, 403);
      });
      // skipping cases "... streams that are children of "read" streams" & "... streams that are children of "contribute" streams"
      // because they are covered by the GET above
    });

    describe('[PC17] DELETE /', function () {
      it('[5OUT] should forbid deleting events for "create-only" streams', async function () {
        const res = await coreRequest
          .del(reqPath(createOnlyEventId))
          .set('Authorization', createOnlyToken);
        assert.strictEqual(res.status, 403);
      });
      // skipping cases "... streams that are children of "read" streams" & "... streams that are children of "contribute" streams"
      // because they are covered by the GET above
    });

    describe('[PCO04] attachments', function () {
      let eventId, fileId;
      before(async function () {
        const res = await coreRequest
          .post(basePath)
          .set('Authorization', createOnlyToken)
          .field('event', JSON.stringify({
            streamIds: [streamCreateOnlyId],
            type: 'picture/attached'
          }))
          .attach('document', attachmentPath, attachmentFilename);
        assert.strictEqual(res.status, 201);
        eventId = res.body.event.id;
        fileId = res.body.event.fileId;
      });

      // cleaning up explicitly as we are not using fixtures
      after(async function () {
        await coreRequest
          .delete(reqPath(eventId))
          .set('Authorization', masterToken);
        await coreRequest
          .delete(reqPath(eventId))
          .set('Authorization', masterToken);
      });
      // not covering addAttachment as it calls events.update

      describe('[PC18] GET /events/{id}/{fileId}[/{fileName}]', function () {
        it('[VTU4] should be forbidden', async function () {
          const res = await coreRequest
            .get(reqPath(eventId) + `/${fileId}`)
            .set('Authorization', createOnlyToken);
          assert.strictEqual(res.status, 403);
        });
      });

      describe('[PC19] POST /events/{id}', function () {
        it('[8J8O] should be forbidden', async function () {
          const res = await coreRequest
            .post(reqPath(eventId))
            .set('Authorization', createOnlyToken)
            .attach('document', attachmentPath, attachmentFilename + '-2');
          assert.strictEqual(res.status, 403);
        });
      });

      describe('[PCO20] DELETE /events/{id}/{fileId}', function () {
        it('[GY6M] should be forbidden', async function () {
          const res = await coreRequest
            .delete(reqPath(eventId) + `/${fileId}`)
            .set('Authorization', createOnlyToken);
          assert.strictEqual(res.status, 403);
        });
      });
    });
  });

  describe('[PCO05] Streams', function () {
    let basePath;
    before(() => {
      basePath = `/${username}/streams`;
    });

    function reqPath (id) {
      return `${basePath}/${id}`;
    }

    describe('[PCO21] GET /', function () {
      it('[J12F] should only return streams for which permissions are defined', async function () {
        const res = await coreRequest
          .get(basePath)
          .set('Authorization', createOnlyToken)
          .query({ state: 'all' });
        const streams = res.body.streams;
        assert.strictEqual(streams.length, isAuditActive ? 2 : 1);
        const stream = streams[0];
        assert.strictEqual(stream.id, streamCreateOnlyId);
      });
    });

    describe('[PCO22] POST /', function () {
      it('[TFWF] should forbid creating child streams in "create-only" streams', async function () {
        const data = {
          name: charlatan.Lorem.word(),
          parentId: streamCreateOnlyId
        };
        const res = await coreRequest
          .post(basePath)
          .set('Authorization', createOnlyToken)
          .send(data);
        assert.strictEqual(res.status, 403);
      });
    });

    describe('[PCO23] PUT /', function () {
      it('[PCO8] should forbid updating "create-only" streams', async function () {
        const res = await coreRequest
          .put(reqPath(streamCreateOnlyId))
          .set('Authorization', createOnlyToken)
          .send({ name: charlatan.Lorem.word() });
        assert.strictEqual(res.status, 403);
      });
    });

    describe('[PCO24] DELETE /', function () {
      it('[PCO9] should forbid deleting "create-only" streams', async function () {
        const res = await coreRequest
          .del(reqPath(streamCreateOnlyId))
          .set('Authorization', createOnlyToken);
        assert.strictEqual(res.status, 403);
      });
    });
  });

  describe('[PCO06] Webhooks', function () {
    let basePath;
    before(function () {
      basePath = `/${username}/webhooks`;
    });

    describe('[PCO25] CREATE /', function () {
      it('[3AE9] should allow creating webhooks', async function () {
        const res = await coreRequest
          .post(basePath)
          .set('Authorization', createOnlyToken)
          .send({
            url: charlatan.Internet.url()
          });
        assert.strictEqual(res.status, 201);
      });
    });

    // skipping GET, UPDATE & DELETE as they use the same code check.
  });
});
