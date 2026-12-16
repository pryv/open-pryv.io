/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * CMC plugin — namespace + write-hook integration tests.
 *
 * [CMCNS] covers: auto-provisioning of reserved parents on user creation;
 * reserved-root rejection on streams.create; plugin-managed segment
 * rejection (chats/collectors under :_cmc:apps); user-creatable region
 * allowance under :_cmc:apps:; cmc/* event content validation on
 * events.create.
 *
 * Pattern C — initCore + coreRequest + getNewFixture + cuid.
 */

/* global initTests, initCore, coreRequest, getNewFixture, assert, cuid */

const C = require('cmc');
const { getMall } = require('mall');
// A stream of a hidden region (the plugin-internal subtrees): writes there are
// answered as for a missing stream, not with the plugin's reserved-stream id.
const { isHiddenStreamId: isHiddenRegionId } = require('business/src/streams/hiddenRegions.ts');
const { getErasuresLocal } = require('business/src/auth/erasures.ts');

describe('[CMCNS] cmc namespace + write-hook integration', function () {
  let username, token, basePath, eventsPath;
  let user, fixtures;

  before(async function () {
    await initTests();
    await initCore();
    fixtures = getNewFixture();
    username = cuid();
    token = cuid();
    basePath = '/' + username + '/streams';
    eventsPath = '/' + username + '/events';

    user = await fixtures.user(username);
    await user.access({ token, type: 'personal' });
    await user.session(token);
  });

  describe('[CMCNS-AUTO] auto-provisioning on user creation', function () {
    // The reserved tree is provisioned when the user is created, before any
    // CMC operation. Lazy provisioning ([CMCNS-LAZY] below) still covers
    // accounts created before that, and a failed creation-time attempt.
    it('[CNA1] the reserved parents exist on a fresh user before any CMC operation', async function () {
      // Checked at the data layer: streams.get prunes the
      // `:_cmc:_internal*` subtree, and a streams.get on the namespace
      // would itself trigger the lazy path.
      const mall = await getMall();
      const uname = cuid();
      await fixtures.user(uname);
      for (const id of [
        C.NS,
        C.NS_INBOX,
        C.NS_APPS,
        C.NS_INTERNAL,
        C.NS_INTERNAL_RETRIES,
      ]) {
        const stream = await mall.streams.getOneWithNoChildren(uname, id, 'local');
        assert.ok(stream != null, 'expected reserved parent ' + id + ' to exist on a fresh user');
      }
    });

    it('[CNA2] a fresh user\'s streams.get lists the API-visible reserved parents', async function () {
      const res = await coreRequest
        .get(basePath)
        .set('Authorization', token);
      assert.strictEqual(res.status, 200);
      const allIds = [];
      function walk (s) {
        allIds.push(s.id);
        if (Array.isArray(s.children)) s.children.forEach(walk);
      }
      (res.body.streams || []).forEach(walk);
      for (const id of [C.NS, C.NS_INBOX, C.NS_APPS]) {
        assert.ok(allIds.includes(id), 'expected reserved parent ' + id + ' to exist; got: ' + JSON.stringify(allIds));
      }
    });
  });

  describe('[CMCNS-RR] reserved-root rejection on streams.create', function () {
    it('[CN02] rejects creating bare :_cmc: root', async function () {
      const res = await coreRequest
        .post(basePath)
        .set('Authorization', token)
        .send({ id: ':_cmc:', name: 'cmc root attempt' });
      assert.strictEqual(res.status, 400);
      assert.strictEqual(res.body?.error?.data?.id, 'cmc-reserved-stream');
    });

    it('[CN03] rejects creating reserved parents (inbox / apps / _internal / _internal:retries)', async function () {
      const blocked = [':_cmc:inbox', ':_cmc:apps', ':_cmc:_internal'];
      for (const id of blocked) {
        const res = await coreRequest
          .post(basePath)
          .set('Authorization', token)
          .send({ id, name: 'attempt', parentId: ':_cmc:' });
        assert.strictEqual(res.status, 400, 'expected 400 for ' + id);
        assert.strictEqual(res.body?.error?.data?.id, 'cmc-reserved-stream');
      }
    });

    it('[CN04] rejects creating under :_cmc:_internal:* (plugin-internal)', async function () {
      const res = await coreRequest
        .post(basePath)
        .set('Authorization', token)
        .send({
          id: ':_cmc:_internal:foo',
          parentId: ':_cmc:_internal',
          name: 'attempt',
        });
      assert.strictEqual(res.status, 400);
      assert.strictEqual(res.body?.error?.data?.id, 'cmc-reserved-stream');
    });
  });

  describe('[CMCNS-APPS] :_cmc:apps:<app-code> sub-stream creation (lazy auto-provision)', function () {
    it('[CN05] allows creating :_cmc:apps:my-app under :_cmc:apps', async function () {
      const res = await coreRequest
        .post(basePath)
        .set('Authorization', token)
        .send({
          id: ':_cmc:apps:my-app',
          parentId: ':_cmc:apps',
          name: 'My App',
        });
      assert.strictEqual(res.status, 201, JSON.stringify(res.body));
      assert.strictEqual(res.body?.stream?.id, ':_cmc:apps:my-app');
    });

    it('[CN06] allows nested user-creatable streams under an app stream', async function () {
      // self-contained: creates its own app parent so the test does not
      // depend on a sibling test having run (e.g. under --grep subsets)
      const parent = await coreRequest
        .post(basePath)
        .set('Authorization', token)
        .send({
          id: ':_cmc:apps:cn06-app',
          parentId: ':_cmc:apps',
          name: 'CN06 App',
        });
      assert.strictEqual(parent.status, 201, JSON.stringify(parent.body));
      const res = await coreRequest
        .post(basePath)
        .set('Authorization', token)
        .send({
          id: ':_cmc:apps:cn06-app:study-A',
          parentId: ':_cmc:apps:cn06-app',
          name: 'Study A',
        });
      assert.strictEqual(res.status, 201, JSON.stringify(res.body));
      assert.strictEqual(res.body?.stream?.id, ':_cmc:apps:cn06-app:study-A');
    });

    it('[CN07] rejects creating plugin-reserved segments under :_cmc:apps:my-app (chats / collectors)', async function () {
      for (const id of [
        ':_cmc:apps:my-app:chats',
        ':_cmc:apps:my-app:collectors',
        ':_cmc:apps:my-app:study-A:chats',
      ]) {
        const res = await coreRequest
          .post(basePath)
          .set('Authorization', token)
          .send({ id, parentId: ':_cmc:apps:my-app', name: 'attempt' });
        assert.strictEqual(res.status, 400, 'expected 400 for ' + id);
        assert.strictEqual(res.body?.error?.data?.id, 'cmc-reserved-stream');
      }
    });
  });

  describe('[CMCNS-EV] events.create write-hook validation', function () {
    before(async function () {
      // CN10/CN11 need `:_cmc:apps:my-app` to exist. The lazy auto-provision
      // creates the five reserved parents up to `:_cmc:apps`; user-app
      // scopes are user-creatable beneath that.
      await coreRequest
        .post(basePath)
        .set('Authorization', token)
        .send({ id: ':_cmc:apps:my-app', parentId: ':_cmc:apps', name: 'My App' })
        .catch(() => {}); // idempotent — ignore if already exists
    });

    it('[CN08] passes through unrecognised types under shared classes (post class/format rename)', async function () {
      // CMC plugin's class namespaces (consent, message, notification)
      // are shared with potentially app-defined formats. We don't claim
      // every event in those classes — only the exact set of CMC-known
      // types is intercepted for content validation. An unrecognised
      // type under a `:_cmc:apps:*` stream passes through and is
      // persisted (the app may be using its own custom format).
      const res = await coreRequest
        .post(eventsPath)
        .set('Authorization', token)
        .send({
          streamIds: [':_cmc:apps:my-app'],
          type: 'consent/something-app-defined',
          content: { hello: 'world' },
        });
      assert.strictEqual(res.status, 201);
      assert.strictEqual(res.body?.event?.type, 'consent/something-app-defined');
    });

    it('[CN09] rejects consent/request-cmc with missing required fields', async function () {
      // Since `consent/request-cmc` is published in the canonical
      // pryv/data-types directory, the api-server's upstream JSON-schema
      // validator (z-schema, fed by `service.eventTypes`) fires BEFORE
      // the CMC content validator. Errors land as
      // `invalid-parameters-format` with the JSON-schema validation
      // detail in `error.data` (an array of schema-violation entries).
      // The CMC validator (`cmc-invalid-event-content`) remains as
      // defense-in-depth for cases the upstream schema can't express.
      const res = await coreRequest
        .post(eventsPath)
        .set('Authorization', token)
        .send({
          streamIds: [':_cmc:apps:my-app'],
          type: 'consent/request-cmc',
          content: { to: null },
        });
      assert.strictEqual(res.status, 400);
      assert.strictEqual(res.body?.error?.id, 'invalid-parameters-format');
      assert.ok(Array.isArray(res.body?.error?.data),
        'expected error.data to be the array of JSON-schema violations');
      // At least one violation should mention the missing `request` field.
      const hasRequestViolation = res.body.error.data.some((e) =>
        Array.isArray(e.params) && e.params.includes('request'));
      assert.ok(hasRequestViolation,
        'expected a violation about the missing `request` field; got ' +
        JSON.stringify(res.body.error.data));
    });

    it('[CN10] accepts a fully-formed consent/request-cmc (lazy provision + mall.accesses adapter)', async function () {
      const res = await coreRequest
        .post(eventsPath)
        .set('Authorization', token)
        .send({
          streamIds: [':_cmc:apps:my-app'],
          type: 'consent/request-cmc',
          content: {
            to: null,
            capabilityRequested: true,
            request: {
              title: { en: 'Example consent' },
              description: { en: 'Share data for the study.' },
              consent: { en: 'I agree.' },
              permissions: [{ streamId: 'fertility', level: 'read' }],
            },
          },
        });
      assert.strictEqual(res.status, 201, JSON.stringify(res.body));
      assert.strictEqual(res.body?.event?.type, 'consent/request-cmc');
    });

    it('[CN11] allows app-defined event types on :_cmc:apps:* streams', async function () {
      const res = await coreRequest
        .post(eventsPath)
        .set('Authorization', token)
        .send({
          streamIds: [':_cmc:apps:my-app'],
          type: 'note/txt',
          content: 'plain note in an app scope stream',
        });
      assert.strictEqual(res.status, 201, JSON.stringify(res.body));
    });
  });

  describe('[CMCNS-H6] streams.delete reserved-root immutability', function () {
    // Even a personal token (which has implicit '*'
    // manage and bypasses per-access permission checks) must NOT be
    // able to delete one of the plugin-auto-provisioned reserved
    // parents. Without this guard, deleting `:_cmc:` would silently
    // break every active CMC relationship on the account.

    it('[CN95] rejects delete of the bare :_cmc: root by a personal token', async function () {
      // Ensure the parent exists by triggering lazy provisioning first.
      await coreRequest
        .post(eventsPath)
        .set('Authorization', token)
        .send({
          streamIds: [':_cmc:apps:my-app'],
          type: 'note/txt',
          content: 'trigger provisioning',
        });
      const res = await coreRequest
        .delete('/' + username + '/streams/' + encodeURIComponent(':_cmc:'))
        .set('Authorization', token);
      assert.strictEqual(res.status, 400, JSON.stringify(res.body));
      assert.strictEqual(res.body?.error?.data?.id, 'cmc-reserved-stream-undeletable');
    });

    it('[CN96] rejects delete of :_cmc:_internal by a personal token', async function () {
      const res = await coreRequest
        .delete('/' + username + '/streams/' + encodeURIComponent(':_cmc:_internal'))
        .set('Authorization', token);
      assert.strictEqual(res.status, 400, JSON.stringify(res.body));
      assert.strictEqual(res.body?.error?.data?.id, 'cmc-reserved-stream-undeletable');
    });

    it('[CN97] rejects delete of :_cmc:apps by a personal token', async function () {
      const res = await coreRequest
        .delete('/' + username + '/streams/' + encodeURIComponent(':_cmc:apps'))
        .set('Authorization', token);
      assert.strictEqual(res.status, 400, JSON.stringify(res.body));
      assert.strictEqual(res.body?.error?.data?.id, 'cmc-reserved-stream-undeletable');
    });
  });

  describe('[CMCNS-RP] reserved parents: nothing is created or moved under a plugin-managed region, for any token', function () {
    // The plugins read their regions by stream query (`:_cmc:_internal:retries`
    // and its descendants are the retry queue, `:_cmc:inbox` the deliveries),
    // so a user stream parented there, with a plain id the id checks never
    // see, would have its events read as the plugin's records. The owner's
    // personal token, which manages everything, is refused like any other.
    const CMC_RESERVED_PARENTS = [':_cmc:', ':_cmc:inbox', ':_cmc:_internal', ':_cmc:_internal:retries', ':_cmc:_internal:members'];
    const DELEGATION_RESERVED_PARENTS = [':_delegation:', ':_delegation:_internal'];
    let plainStreamId;

    before(async function () {
      // Lazy provisioning, so the reserved parents exist (the refusal must not
      // be a mere unknown-referenced-resource on a missing parent).
      await coreRequest.post(eventsPath).set('Authorization', token)
        .send({ streamIds: [':_cmc:apps:my-app'], type: 'note/txt', content: 'trigger provisioning' });
      const res = await coreRequest.post(basePath).set('Authorization', token)
        .send({ id: 'rp-plain-' + cuid().slice(-6), name: 'RP plain' });
      assert.strictEqual(res.status, 201, JSON.stringify(res.body));
      plainStreamId = res.body.stream.id;
    });

    it('[CNRP1] streams.create with a plain id under each reserved CMC parent is refused with cmc-reserved-stream', async function () {
      for (const parentId of CMC_RESERVED_PARENTS) {
        const res = await coreRequest.post(basePath).set('Authorization', token)
          .send({ name: 'attempt under ' + parentId, parentId });
        assert.strictEqual(res.status, 400, parentId + ': ' + JSON.stringify(res.body));
        assert.strictEqual(res.body?.error?.data?.id, 'cmc-reserved-stream', parentId);
        assert.strictEqual(res.body?.error?.data?.parentId, parentId);
      }
    });

    it('[CNRP2] streams.update moving a plain stream under each reserved CMC parent is refused, and the stream stays where it was', async function () {
      for (const parentId of CMC_RESERVED_PARENTS) {
        const res = await coreRequest.put(basePath + '/' + encodeURIComponent(plainStreamId)).set('Authorization', token)
          .send({ parentId });
        assert.strictEqual(res.status, 400, parentId + ': ' + JSON.stringify(res.body));
        if (isHiddenRegionId(parentId)) {
          // a hidden region: answered as a missing parent
          assert.strictEqual(res.body?.error?.id, 'unknown-referenced-resource', parentId);
          continue;
        }
        assert.strictEqual(res.body?.error?.data?.id, 'cmc-reserved-stream', parentId);
        assert.strictEqual(res.body?.error?.data?.parentId, parentId);
      }
      const after = await coreRequest.get(basePath).set('Authorization', token).query({ parentId: plainStreamId });
      assert.strictEqual(after.status, 200, JSON.stringify(after.body));
      const roots = await coreRequest.get(basePath).set('Authorization', token);
      const still = (roots.body?.streams || []).find((s) => s.id === plainStreamId);
      assert.ok(still != null, 'the stream is still at the root: ' + JSON.stringify(roots.body?.streams?.map((s) => s.id)));
      assert.strictEqual(still.parentId ?? null, null);
    });

    it('[CNRP3] a plugin-managed CMC stream cannot be moved, even by the owner', async function () {
      for (const id of [':_cmc:inbox', ':_cmc:_internal', ':_cmc:_internal:retries']) {
        for (const parentId of [null, plainStreamId]) {
          const res = await coreRequest.put(basePath + '/' + encodeURIComponent(id)).set('Authorization', token)
            .send({ parentId });
          if (isHiddenRegionId(id)) {
            // a hidden region: answered as a missing stream
            assert.strictEqual(res.status, 404, id + ' -> ' + parentId + ': ' + JSON.stringify(res.body));
            assert.strictEqual(res.body?.error?.id, 'unknown-resource', id);
            continue;
          }
          assert.strictEqual(res.status, 400, id + ' -> ' + parentId + ': ' + JSON.stringify(res.body));
          assert.strictEqual(res.body?.error?.data?.id, 'cmc-reserved-stream', id);
          assert.strictEqual(res.body?.error?.data?.streamId, id);
        }
      }
    });

    it('[CNRP4] the user-creatable region still takes children: a plain stream created under, and moved into, an app scope', async function () {
      await coreRequest.post(basePath).set('Authorization', token)
        .send({ id: ':_cmc:apps:rp-app', parentId: ':_cmc:apps', name: 'RP app' });
      const created = await coreRequest.post(basePath).set('Authorization', token)
        .send({ name: 'RP notes', parentId: ':_cmc:apps:rp-app' });
      assert.strictEqual(created.status, 201, JSON.stringify(created.body));
      assert.strictEqual(created.body.stream.parentId, ':_cmc:apps:rp-app');
      const moved = await coreRequest.put(basePath + '/' + encodeURIComponent(plainStreamId)).set('Authorization', token)
        .send({ parentId: ':_cmc:apps:rp-app' });
      assert.strictEqual(moved.status, 200, JSON.stringify(moved.body));
      assert.strictEqual(moved.body.stream.parentId, ':_cmc:apps:rp-app');
      const back = await coreRequest.put(basePath + '/' + encodeURIComponent(plainStreamId)).set('Authorization', token)
        .send({ parentId: null });
      assert.strictEqual(back.status, 200, JSON.stringify(back.body));
      // Under an app scope, the plugin-owned segments are still refused as parents.
      const res = await coreRequest.post(basePath).set('Authorization', token)
        .send({ name: 'attempt', parentId: ':_cmc:apps:rp-app:chats' });
      assert.strictEqual(res.status, 400, JSON.stringify(res.body));
      assert.strictEqual(res.body?.error?.data?.id, 'cmc-reserved-stream');
    });

    it('[CNRP5] an app token with manage on everything gets the same refusal, not a permission error', async function () {
      const appToken = cuid();
      const acc = await coreRequest.post('/' + username + '/accesses').set('Authorization', token)
        .send({ type: 'app', name: 'rp-app-' + cuid().slice(-6), token: appToken, permissions: [{ streamId: '*', level: 'manage' }] });
      assert.strictEqual(acc.status, 201, JSON.stringify(acc.body));
      const created = await coreRequest.post(basePath).set('Authorization', appToken)
        .send({ name: 'attempt', parentId: ':_cmc:_internal:retries' });
      assert.strictEqual(created.status, 400, JSON.stringify(created.body));
      assert.strictEqual(created.body?.error?.data?.id, 'cmc-reserved-stream');
      const moved = await coreRequest.put(basePath + '/' + encodeURIComponent(plainStreamId)).set('Authorization', appToken)
        .send({ parentId: ':_cmc:inbox' });
      assert.strictEqual(moved.status, 400, JSON.stringify(moved.body));
      assert.strictEqual(moved.body?.error?.data?.id, 'cmc-reserved-stream');
    });

    it('[CNRP6] the account-delegation namespace is a reserved parent too, on create and on move', async function () {
      for (const parentId of DELEGATION_RESERVED_PARENTS) {
        const created = await coreRequest.post(basePath).set('Authorization', token)
          .send({ name: 'attempt under ' + parentId, parentId });
        assert.strictEqual(created.status, 400, parentId + ': ' + JSON.stringify(created.body));
        assert.strictEqual(created.body?.error?.data?.id, 'delegation-reserved-stream', parentId);
        assert.strictEqual(created.body?.error?.data?.parentId, parentId);
        const moved = await coreRequest.put(basePath + '/' + encodeURIComponent(plainStreamId)).set('Authorization', token)
          .send({ parentId });
        assert.strictEqual(moved.status, 400, parentId + ': ' + JSON.stringify(moved.body));
        if (isHiddenRegionId(parentId)) {
          // a hidden region: answered as a missing parent
          assert.strictEqual(moved.body?.error?.id, 'unknown-referenced-resource', parentId);
          continue;
        }
        assert.strictEqual(moved.body?.error?.data?.id, 'delegation-reserved-stream', parentId);
      }
      // (A move OF a :_delegation:* stream is not set up here: delegation
      // streams are provisioned only on a delegation-using account, which this
      // namespace test is not. [CNRP3] covers the move-of case for CMC.)
    });
  });

  describe('[CMCNS-M2] the store-prefix alias must not reach a plugin-managed region', function () {
    // A stream id may be written in its store-prefixed form (`:local:<id>`),
    // which the mall resolves to the same local stream as `<id>`. The reserved
    // and internal guards must see the canonical id, or the alias is a bypass.
    let plainStreamId;

    before(async function () {
      await coreRequest.post(eventsPath).set('Authorization', token)
        .send({ streamIds: [':_cmc:apps:my-app'], type: 'note/txt', content: 'trigger provisioning' });
      const res = await coreRequest.post(basePath).set('Authorization', token)
        .send({ id: 'm2-plain-' + cuid().slice(-6), name: 'M2 plain' });
      assert.strictEqual(res.status, 201, JSON.stringify(res.body));
      plainStreamId = res.body.stream.id;
    });

    it('[CNRP7] streams.create / streams.update via the :local: alias cannot reach a reserved parent (M1)', async function () {
      for (const parentId of [':local::_cmc:_internal:retries', ':local::_cmc:inbox', ':local::_delegation:_internal']) {
        const reservedId = parentId.startsWith(':local::_delegation') ? 'delegation-reserved-stream' : 'cmc-reserved-stream';
        const created = await coreRequest.post(basePath).set('Authorization', token)
          .send({ name: 'attempt under ' + parentId, parentId });
        assert.strictEqual(created.status, 400, parentId + ': ' + JSON.stringify(created.body));
        assert.strictEqual(created.body?.error?.data?.id, reservedId, parentId);
        const moved = await coreRequest.put(basePath + '/' + encodeURIComponent(plainStreamId)).set('Authorization', token)
          .send({ parentId });
        assert.strictEqual(moved.status, 400, parentId + ' move: ' + JSON.stringify(moved.body));
        if (isHiddenRegionId(parentId)) {
          // a hidden region: answered as a missing parent
          assert.strictEqual(moved.body?.error?.id, 'unknown-referenced-resource', parentId + ' move');
          continue;
        }
        assert.strictEqual(moved.body?.error?.data?.id, reservedId, parentId + ' move');
      }
      // Creating a plugin-managed stream itself through the alias is refused too.
      const createId = await coreRequest.post(basePath).set('Authorization', token)
        .send({ id: ':local::_cmc:_internal:evil', name: 'alias evil', parentId: ':local::_cmc:_internal' });
      assert.strictEqual(createId.status, 400, JSON.stringify(createId.body));
      assert.strictEqual(createId.body?.error?.data?.id, 'cmc-reserved-stream');
    });

    it('[CNM2A] an app token with * contribute cannot craft a retry-queue record via the :local: alias (M2)', async function () {
      const appToken = cuid();
      const acc = await coreRequest.post('/' + username + '/accesses').set('Authorization', token)
        .send({ type: 'app', name: 'm2-app-' + cuid().slice(-6), token: appToken, permissions: [{ streamId: '*', level: 'contribute' }] });
      assert.strictEqual(acc.status, 201, JSON.stringify(acc.body));
      const crafted = {
        status: 'pending',
        nextAttemptAfter: 0,
        originalType: 'consent/accept-cmc',
        originalStreamIds: [':_cmc:apps:my-app'],
        originalContent: { capabilityUrl: 'https://attacker@evil.example/' },
        originalCreatedBy: token,
      };
      // The internal subtree is refused by the plugin's internal write guard,
      // now that it judges the canonical id behind the :local: alias.
      for (const streamId of [':local::_cmc:_internal:retries', ':local::_cmc:_internal']) {
        const res = await coreRequest.post('/' + username + '/events').set('Authorization', appToken)
          .send({ streamIds: [streamId], type: 'cmc-internal/retry-cmc', content: crafted });
        assert.notStrictEqual(res.status, 201, streamId + ' must not be admitted: ' + JSON.stringify(res.body));
        assert.strictEqual(res.body?.error?.data?.id, 'cmc-protected-event-write', streamId + ': ' + JSON.stringify(res.body));
      }
      // The inbox, likewise, admits no such write from a plain app token.
      const inboxRes = await coreRequest.post('/' + username + '/events').set('Authorization', appToken)
        .send({ streamIds: [':local::_cmc:inbox'], type: 'cmc-internal/retry-cmc', content: crafted });
      assert.notStrictEqual(inboxRes.status, 201, 'inbox must not be admitted: ' + JSON.stringify(inboxRes.body));
      // No crafted record landed in the queue.
      const mall = await getMall();
      const inQueue = await mall.events.get(username, { streams: [{ any: [C.NS_INTERNAL_RETRIES] }], limit: 50 });
      assert.ok((inQueue || []).every((e) => e.createdBy === 'system' || e.content?.originalContent?.capabilityUrl !== 'https://attacker@evil.example/'),
        'no attacker record in the retry queue: ' + JSON.stringify((inQueue || []).map((e) => ({ id: e.id, createdBy: e.createdBy }))));
    });

    it('[CNM2B] the retry loop dispatches only records the plugin wrote (createdBy system, exact stream and type) (S4)', async function () {
      const mall = await getMall();
      const u = cuid();
      await fixtures.user(u);
      const legit = {
        status: 'pending',
        nextAttemptAfter: 0,
        originalType: 'consent/revoke-cmc',
        originalStreamIds: [':_cmc:inbox'],
        originalContent: { marker: 'legit' },
      };
      const forgedAuthor = { ...legit, originalContent: { marker: 'forged-author' }, originalCreatedBy: token };
      const forgedType = { ...legit, originalContent: { marker: 'forged-type' } };
      // Written by the plugin (no createdBy supplied -> stamped 'system').
      await mall.events.create(u, { streamIds: [C.NS_INTERNAL_RETRIES], type: C.ET_RETRY, content: legit });
      // Written with a forged author (what the alias write or a crafted record leaves).
      await mall.events.create(u, { streamIds: [C.NS_INTERNAL_RETRIES], type: C.ET_RETRY, createdBy: token, content: forgedAuthor });
      // A non-retry type parked in the retries stream by the plugin's own system writes.
      await mall.events.create(u, { streamIds: [C.NS_INTERNAL_RETRIES], type: 'note/txt', content: forgedType });
      const seen = [];
      await C.retryQueue.runRetryLoop({
        userId: u,
        deps: {
          mall,
          dispatch: async ({ event }) => { seen.push(event?.content?.marker ?? event?.type); return { handled: true, status: 'completed' }; },
          dispatchDeps: {},
          now: () => Date.now() + 5000,
        },
      });
      assert.deepStrictEqual(seen, ['legit'],
        'only the plugin-authored retry record is dispatched: ' + JSON.stringify(seen));
    });

    it('[CNM2C] events.get through the :local: alias never returns an internal record', async function () {
      const mall = await getMall();
      await mall.events.create(username, { streamIds: [C.NS_INTERNAL_RETRIES], type: C.ET_RETRY, content: { status: 'pending', marker: 'read-probe' } });
      for (const q of [':local::_cmc:_internal:retries', ':local::_cmc:_internal', ':_cmc:_internal:retries']) {
        const res = await coreRequest.get('/' + username + '/events').set('Authorization', token).query({ streams: [q], limit: 50 });
        assert.strictEqual(res.status, 200, q + ': ' + JSON.stringify(res.body));
        assert.deepStrictEqual((res.body.events || []).filter((e) => e.content?.marker === 'read-probe'), [], q + ' leaked an internal record');
      }
    });
  });

  describe('[CMCNS-H7] accesses.create / accesses.update forge-prevention', function () {
    // The `clientData.cmc` namespace is plugin-owned. User
    // code attempting to forge fields under it (e.g. `role: counterparty`
    // to bypass the handshake, or a fake `capability.state` to confuse
    // the lifecycle) must be rejected up-front at the api-server route
    // level. The CMC plugin itself uses mall.accesses.create /
    // mall.accesses.update which bypass these route hooks — safe.

    const accessesPath = () => '/' + username + '/accesses';

    before(async function () {
      // Full-matrix runs have intermittently seen `404 !== 201` on the
      // accesses.create calls below — the suite-level fixture user going
      // missing/stale deep in a matrix, not forge-prevention logic. Fail
      // legibly here instead of cryptically inside the tests.
      const res = await coreRequest
        .get('/' + username + '/access-info')
        .set('Authorization', token);
      assert.strictEqual(res.status, 200,
        'fixture user/session "' + username + '" is missing or stale entering [CMCNS-H7]: ' +
        res.status + ' ' + JSON.stringify(res.body));
    });

    it('[CN98] accesses.create rejects clientData.cmc.role forge', async function () {
      const res = await coreRequest
        .post(accessesPath())
        .set('Authorization', token)
        .send({
          name: 'forged-counterparty-' + cuid(),
          type: 'shared',
          permissions: [{ streamId: '*', level: 'read' }],
          clientData: { cmc: { role: 'counterparty', appCode: 'evil' } },
        });
      assert.strictEqual(res.status, 400, JSON.stringify(res.body));
      assert.strictEqual(res.body?.error?.data?.id, 'cmc-clientdata-cmc-forbidden');
    });

    it('[CN99] accesses.create allows non-cmc clientData keys', async function () {
      const res = await coreRequest
        .post(accessesPath())
        .set('Authorization', token)
        .send({
          name: 'app-stream-id-' + cuid(),
          type: 'shared',
          permissions: [{ streamId: '*', level: 'read' }],
          clientData: { appStreamId: 'my-app-' + cuid() },
        });
      assert.strictEqual(res.status, 201, JSON.stringify(res.body));
    });

    // NOTE: accesses.update path of the forge guard is covered by
    // [CH-AU03] in components/cmc/test/hooks.test.js (unit). A full
    // round-trip integration test was tried here as `[CN14]` but the
    // create+put sequence interacts with mocha's process-wide test
    // ordering and surfaces an unrelated flake in webhooks-test.js
    // (WH12 → 404). The unit test gives the same coverage without the
    // test-isolation cost.
  });

  describe('[CMCNS-LAZY] lazy provisioning covers every entry point', function () {
    // Regression cover for open-pryv.io#111: when the reserved tree is
    // missing (an account created before creation-time provisioning, or
    // whose creation-time attempt failed), it is created on first touch.
    // It used to be created on WRITES only, so a consumer whose first CMC
    // act was a read (an inbox watcher) got `unknown-referenced-resource`
    // on every poll, forever.
    //
    // Every test here needs its own VIRGIN user: creation-time provisioning
    // is undone below so the lazy path is what gets exercised.

    async function makeVirginUser () {
      const uname = cuid();
      const utoken = cuid();
      const u = await fixtures.user(uname);
      await u.access({ token: utoken, type: 'personal' });
      await u.session(utoken);
      const mall = await getMall();
      for (const id of [C.NS_INTERNAL_RETRIES, C.NS_INTERNAL, C.NS_APPS, C.NS_INBOX, C.NS]) {
        await mall.streams.delete(uname, id);
      }
      assert.strictEqual(await mall.streams.getOneWithNoChildren(uname, C.NS, 'local'), null);
      return { username: uname, token: utoken };
    }

    it('[PRV01] read-first: events.get on :_cmc:inbox succeeds on a virgin account', async function () {
      const v = await makeVirginUser();
      const res = await coreRequest
        .get('/' + v.username + '/events')
        .set('Authorization', v.token)
        .query({ streams: [C.NS_INBOX], limit: 1 });
      assert.strictEqual(res.status, 200,
        'read-first query must not 404 the namespace: ' + JSON.stringify(res.body));
      assert.ok(Array.isArray(res.body.events));
    });

    it('[PRV02] read-first on an app scope succeeds and materialises the reserved parents', async function () {
      const v = await makeVirginUser();
      const res = await coreRequest
        .get('/' + v.username + '/events')
        .set('Authorization', v.token)
        .query({ streams: [C.NS_APPS], limit: 1 });
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));

      // The tree is now real, not merely tolerated by the query.
      const streamsRes = await coreRequest
        .get('/' + v.username + '/streams')
        .set('Authorization', v.token);
      const allIds = [];
      (function walk (list) {
        for (const s of list || []) {
          allIds.push(s.id);
          if (Array.isArray(s.children)) walk(s.children);
        }
      })(streamsRes.body.streams);
      // Only the app-visible parents are assertable here: the
      // `:_cmc:_internal*` subtree is deliberately pruned from
      // streams.get responses by the internal-guard hook, so its
      // absence from this list says nothing about whether it exists.
      for (const id of [C.NS, C.NS_INBOX, C.NS_APPS]) {
        assert.ok(allIds.includes(id),
          'expected reserved parent ' + id + ' after a read; got ' + JSON.stringify(allIds));
      }
      assert.ok(!allIds.includes(C.NS_INTERNAL),
        'the plugin-internal subtree must stay hidden from streams.get');
    });

    it('[PRV03] a non-CMC read on a virgin account does NOT provision the namespace', async function () {
      const v = await makeVirginUser();
      const res = await coreRequest
        .get('/' + v.username + '/events')
        .set('Authorization', v.token)
        .query({ limit: 1 });
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));

      const streamsRes = await coreRequest
        .get('/' + v.username + '/streams')
        .set('Authorization', v.token);
      const rootIds = (streamsRes.body.streams || []).map((s) => s.id);
      assert.ok(!rootIds.includes(C.NS),
        'a plain read must not create the CMC tree; root ids: ' + JSON.stringify(rootIds));
    });

    it('[PRV04] grant-first: accesses.create with an :_cmc:apps:<app> permission provisions parents + leaf', async function () {
      const v = await makeVirginUser();
      const appCode = 'grantfirst-' + cuid().slice(-6);
      const leafStreamId = C.NS_APPS + ':' + appCode;

      const res = await coreRequest
        .post('/' + v.username + '/accesses')
        .set('Authorization', v.token)
        .send({
          name: 'grant-first-' + cuid(),
          type: 'app',
          permissions: [{ streamId: leafStreamId, level: 'manage' }],
        });
      assert.strictEqual(res.status, 201, JSON.stringify(res.body));

      // The leaf must exist — before the fix its create failed because
      // its parent :_cmc:apps had never been provisioned.
      const verify = await coreRequest
        .post('/' + v.username + '/streams')
        .set('Authorization', v.token)
        .send({ id: leafStreamId, parentId: C.NS_APPS, name: appCode });
      assert.strictEqual(verify.body?.error?.id, 'item-already-exists',
        'app-scope leaf should already exist after the grant; got ' + JSON.stringify(verify.body));
    });

    it('[PRV05] read-first account can then run a normal CMC write', async function () {
      const v = await makeVirginUser();
      const readRes = await coreRequest
        .get('/' + v.username + '/events')
        .set('Authorization', v.token)
        .query({ streams: [C.NS_INBOX], limit: 1 });
      assert.strictEqual(readRes.status, 200, JSON.stringify(readRes.body));

      const appScope = C.NS_APPS + ':after-read-' + cuid().slice(-6);
      const createRes = await coreRequest
        .post('/' + v.username + '/streams')
        .set('Authorization', v.token)
        .send({ id: appScope, parentId: C.NS_APPS, name: 'After read' });
      assert.strictEqual(createRes.status, 201, JSON.stringify(createRes.body));
    });
  });

  describe('[CMCNS-RECR] a reserved stream removed after the tree was memoised', function () {
    // The plugin remembers per account and per process that its reserved tree
    // exists. A reserved stream an event names, removed later, is recreated by
    // the next request that finds it missing, without a restart.

    async function makeMemoisedUser () {
      const uname = cuid();
      const utoken = cuid();
      const u = await fixtures.user(uname);
      await u.access({ token: utoken, type: 'personal' });
      await u.session(utoken);
      // A first CMC read memoises the reserved tree (fixture users have id === username).
      const read = await coreRequest.get('/' + uname + '/events').set('Authorization', utoken)
        .query({ streams: [C.NS_INBOX], limit: 1 });
      assert.strictEqual(read.status, 200, JSON.stringify(read.body));
      assert.strictEqual(C.reservedParents._isEnsured(uname), true);
      return { username: uname, token: utoken };
    }

    async function removeStream (uname, id) {
      const mall = await getMall();
      await mall.streams.delete(uname, id);
      assert.strictEqual(await mall.streams.getOneWithNoChildren(uname, id, 'local'), null);
      assert.strictEqual(C.reservedParents._isEnsured(uname), true, 'the memo still says the tree exists');
    }

    async function exists (uname, id) {
      const mall = await getMall();
      return (await mall.streams.getOneWithNoChildren(uname, id, 'local')) != null;
    }

    it('[CNRE1] events.get on a removed :_cmc:inbox answers, and the inbox is back', async function () {
      const v = await makeMemoisedUser();
      await removeStream(v.username, C.NS_INBOX);
      const res = await coreRequest.get('/' + v.username + '/events').set('Authorization', v.token)
        .query({ streams: [C.NS_INBOX], limit: 1 });
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));
      assert.ok(Array.isArray(res.body.events));
      assert.ok(await exists(v.username, C.NS_INBOX), ':_cmc:inbox recreated');
    });

    it('[CNRE2] events.create on a removed reserved stream is stored there, and the stream is back', async function () {
      const v = await makeMemoisedUser();
      await removeStream(v.username, C.NS_APPS);
      const res = await coreRequest.post('/' + v.username + '/events').set('Authorization', v.token)
        .send({ streamIds: [C.NS_APPS], type: 'note/txt', content: 'after removal' });
      assert.strictEqual(res.status, 201, JSON.stringify(res.body));
      assert.deepStrictEqual(res.body.event.streamIds, [C.NS_APPS]);
      assert.ok(await exists(v.username, C.NS_APPS), ':_cmc:apps recreated');
    });

    it('[CNRE3] a missing stream that is not reserved is refused as before, and recreates nothing', async function () {
      const v = await makeMemoisedUser();
      await removeStream(v.username, C.NS_INBOX);
      const missing = C.NS_APPS + ':never-' + cuid().slice(-6);
      const read = await coreRequest.get('/' + v.username + '/events').set('Authorization', v.token)
        .query({ streams: [missing], limit: 1 });
      assert.strictEqual(read.status, 400, JSON.stringify(read.body));
      assert.strictEqual(read.body.error.id, 'unknown-referenced-resource');
      const write = await coreRequest.post('/' + v.username + '/events').set('Authorization', v.token)
        .send({ streamIds: [missing], type: 'note/txt', content: 'nowhere' });
      assert.strictEqual(write.status, 400, JSON.stringify(write.body));
      assert.strictEqual(write.body.error.id, 'unknown-referenced-resource');
      assert.strictEqual(await exists(v.username, C.NS_INBOX), false, 'no provisioning for a non-reserved miss');
    });

    it('[CNRE4] an account being erased gets nothing recreated: reads, writes and stream creates are refused', async function () {
      const v = await makeMemoisedUser();
      await removeStream(v.username, C.NS_APPS);
      await removeStream(v.username, C.NS_INBOX);
      const erasures = await getErasuresLocal();
      const now = Date.now();
      await erasures.put({ userId: v.username, username: v.username, trigger: 'inactivity', startedAt: now, updatedAt: now, doneSteps: [], seriesNamespaces: null, attempts: 1, lastError: null });
      try {
        const read = await coreRequest.get('/' + v.username + '/events').set('Authorization', v.token)
          .query({ streams: [C.NS_INBOX], limit: 1 });
        assert.strictEqual(read.status, 400, JSON.stringify(read.body));
        assert.strictEqual(read.body.error.id, 'unknown-referenced-resource');
        const write = await coreRequest.post('/' + v.username + '/events').set('Authorization', v.token)
          .send({ streamIds: [C.NS_APPS], type: 'note/txt', content: 'during erasure' });
        assert.strictEqual(write.status, 400, JSON.stringify(write.body));
        assert.strictEqual(write.body.error.id, 'unknown-referenced-resource');
        const stream = await coreRequest.post('/' + v.username + '/streams').set('Authorization', v.token)
          .send({ id: C.NS_APPS + ':during-' + cuid().slice(-6), parentId: C.NS_APPS, name: 'during erasure' });
        assert.strictEqual(stream.status, 400, JSON.stringify(stream.body));
        assert.strictEqual(stream.body.error.id, 'unknown-referenced-resource');
        assert.strictEqual(await exists(v.username, C.NS_INBOX), false, 'nothing recreated during the erasure');
        assert.strictEqual(await exists(v.username, C.NS_APPS), false, 'nothing recreated during the erasure');
      } finally {
        await erasures.delete(v.username);
      }
      // Once no erasure is in progress, the next read recreates the tree.
      const after = await coreRequest.get('/' + v.username + '/events').set('Authorization', v.token)
        .query({ streams: [C.NS_INBOX], limit: 1 });
      assert.strictEqual(after.status, 200, JSON.stringify(after.body));
      assert.ok(await exists(v.username, C.NS_INBOX));
    });

    /** A notification scope on `streams`, prepared as webhooks and socket.io scopes are, for the access of `token`. */
    async function prepareScope (uname, utoken, streams) {
      const { contextForAccess, prepareWebhookScopes } = require('api-server/src/methods/helpers/webhookScopes.ts');
      const storageLayer = await require('storage').getStorageLayer();
      const context = await contextForAccess({ name: 'test', ip: '127.0.0.1' }, uname, utoken, storageLayer);
      return await prepareWebhookScopes(context, { inbox: { kind: 'events', query: { streams } } });
    }

    it('[CNRE5] a notification scope on a removed :_cmc:inbox is prepared, and the inbox is back', async function () {
      const v = await makeMemoisedUser();
      await removeStream(v.username, C.NS_INBOX);
      const scopes = await prepareScope(v.username, v.token, [C.NS_INBOX]);
      assert.ok(scopes?.inbox?.prepared != null, JSON.stringify(scopes));
      assert.ok(JSON.stringify(scopes.inbox.prepared.streams).includes(C.NS_INBOX), JSON.stringify(scopes.inbox.prepared));
      assert.ok(await exists(v.username, C.NS_INBOX), ':_cmc:inbox recreated');
    });

    it('[CNRE6] a notification scope on a removed reserved stream of an account being erased is refused, and nothing is recreated', async function () {
      const v = await makeMemoisedUser();
      await removeStream(v.username, C.NS_INBOX);
      const erasures = await getErasuresLocal();
      const now = Date.now();
      await erasures.put({ userId: v.username, username: v.username, trigger: 'inactivity', startedAt: now, updatedAt: now, doneSteps: [], seriesNamespaces: null, attempts: 1, lastError: null });
      try {
        await assert.rejects(prepareScope(v.username, v.token, [C.NS_INBOX]), (err) => {
          assert.strictEqual(err.id, 'unknown-referenced-resource', String(err?.message));
          return true;
        });
        assert.strictEqual(await exists(v.username, C.NS_INBOX), false, 'nothing recreated during the erasure');
      } finally {
        await erasures.delete(v.username);
      }
    });
  });

  describe('[CMCNS-INTERNAL] the plugin-internal subtree is never leaked by client reads', function () {
    // Seed an internal event exactly as the plugin's retry queue does — via the
    // mall, bypassing the api-server route (user code cannot write here). Then
    // assert no client read path surfaces it. The content carries a canary plus
    // a controlApiEndpoint-shaped field to mirror the credential-leak concern.
    let iv;
    const CANARY = 'CMC-INTERNAL-LEAK-CANARY-' + cuid();

    before(async function () {
      const mall = await getMall();
      const uname = cuid();
      const utoken = cuid();
      const u = await fixtures.user(uname);
      await u.access({ token: utoken, type: 'personal' });
      await u.session(utoken);
      iv = { username: uname, token: utoken };
      // Provision the reserved parents (incl. the internal subtree) the same way
      // the plugin does, then write the internal canary event under it.
      await C.provisionUserStreams({ mall, userId: uname });
      await mall.events.create(uname, {
        streamIds: [C.NS_INTERNAL_RETRIES],
        type: C.ET_RETRY,
        content: { canary: CANARY, controlApiEndpoint: 'https://leak.invalid/control' },
      });
    });

    function leaks (events) {
      return (events || []).filter((e) =>
        JSON.stringify(e.content ?? '').includes(CANARY) ||
        (e.streamIds || []).some((s) => String(s).startsWith(C.NS_INTERNAL)));
    }

    it('[CNI01] default `*` events.get never expands into :_cmc:_internal', async function () {
      const res = await coreRequest.get('/' + iv.username + '/events')
        .set('Authorization', iv.token).query({ limit: 1000 });
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));
      assert.strictEqual(leaks(res.body.events).length, 0, 'default `*` leaked an internal event');
    });

    it('[CNI02] explicit `[*]` events.get never expands into :_cmc:_internal', async function () {
      const res = await coreRequest.get('/' + iv.username + '/events')
        .set('Authorization', iv.token).query({ streams: ['*'], limit: 1000 });
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));
      assert.strictEqual(leaks(res.body.events).length, 0, 'explicit `*` leaked an internal event');
    });

    it('[CNI03] a single-value direct-target internal read returns nothing', async function () {
      const res = await coreRequest.get('/' + iv.username + '/events')
        .set('Authorization', iv.token)
        .query({ streams: C.NS_INTERNAL_RETRIES, limit: 1000 });
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));
      assert.strictEqual(leaks(res.body.events).length, 0, 'single-value internal target leaked');
    });

    it('[CNI04] a logical-query targeting an internal id has it scrubbed', async function () {
      // Mix a legit stream so the query stays valid after the internal id is
      // scrubbed — this exercises the logical-query hardening (any/all/not).
      const res = await coreRequest.get('/' + iv.username + '/events')
        .set('Authorization', iv.token)
        .query({ streams: JSON.stringify([{ any: [C.NS_INBOX, C.NS_INTERNAL_RETRIES] }]), limit: 1000 });
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));
      assert.strictEqual(leaks(res.body.events).length, 0, 'logical-query internal target leaked');
    });

    it('[CNI05] streams.get does not expose the :_cmc:_internal subtree', async function () {
      const sg = await coreRequest.get('/' + iv.username + '/streams').set('Authorization', iv.token);
      assert.strictEqual(sg.status, 200);
      const flat = [];
      (function walk (nodes) { for (const n of (nodes || [])) { flat.push(n.id); walk(n.children); } })(sg.body.streams);
      assert.ok(!flat.some((s) => String(s).startsWith(C.NS_INTERNAL)),
        'streams.get must not expose :_cmc:_internal');
    });

    describe('[CMCNS-PARENT] naming the namespace root never reaches the internal subtree', function () {
      // `:_cmc:` is a readable stream whose subtree contains the internal area
      // (retry queue, capability offers and responses). Reading the root, or the
      // internal root with the do-not-expand marker, must return the root's own
      // events and none of the internal ones, for every token class that can
      // read `*`. The capability access, whose only read grant is its own offer
      // stream inside the internal area, must still read its offer.
      let tokens; // { personal, app, shared }
      let hiddenIds;
      let visibleId;
      let capabilityToken;
      let offerEventId;

      before(async function () {
        const mall = await getMall();
        const appScope = C.NS_APPS + ':parent-test';
        const sRes = await coreRequest.post('/' + iv.username + '/streams')
          .set('Authorization', iv.token)
          .send({ id: appScope, parentId: C.NS_APPS, name: 'Parent test app' });
        assert.strictEqual(sRes.status, 201, JSON.stringify(sRes.body));
        const reqRes = await coreRequest.post('/' + iv.username + '/events')
          .set('Authorization', iv.token)
          .send({
            streamIds: [appScope],
            type: 'consent/request-cmc',
            content: {
              to: null,
              capabilityRequested: true,
              request: {
                title: { en: 'Example consent' },
                description: { en: 'Share data for the study.' },
                consent: { en: 'I agree.' },
                permissions: [{ streamId: 'fertility', level: 'read' }],
              },
            },
          });
        assert.strictEqual(reqRes.status, 201, JSON.stringify(reqRes.body));
        const capabilityUrl = reqRes.body.event.content.capabilityUrl;
        assert.ok(typeof capabilityUrl === 'string' && capabilityUrl.length > 0, JSON.stringify(reqRes.body.event.content));
        capabilityToken = decodeURIComponent(new URL(capabilityUrl).username);
        assert.ok(capabilityToken.length > 0, 'capability token in the capability URL');

        const visible = await mall.events.create(iv.username, {
          streamIds: [C.NS], type: 'note/txt', content: 'namespace root event',
        });
        visibleId = visible.id;
        const onInternalRoot = await mall.events.create(iv.username, {
          streamIds: [C.NS_INTERNAL], type: 'note/txt', content: 'internal root event ' + CANARY,
        });
        const internalTree = await mall.streams.get(iv.username, { id: C.NS_INTERNAL, storeId: 'local', childrenDepth: -1, includeTrashed: true });
        const internalStreamIds = [];
        (function walk (nodes) { for (const n of (nodes || [])) { internalStreamIds.push(n.id); walk(n.children); } })(internalTree);
        const internalEvents = await mall.events.get(iv.username, { streams: [{ any: internalStreamIds }], limit: 1000 });
        const offer = internalEvents.find((e) => (e.streamIds || []).some((s) => String(s).startsWith(C.NS_INTERNAL + ':offer:')));
        assert.ok(offer != null, 'the capability offer event exists');
        offerEventId = offer.id;
        assert.ok(internalEvents.some((e) => JSON.stringify(e.content ?? '').includes(CANARY) && e.type === C.ET_RETRY), 'the retry row exists');
        hiddenIds = [onInternalRoot.id, ...internalEvents.map((e) => e.id)];

        tokens = { personal: iv.token };
        for (const type of ['app', 'shared']) {
          const res = await coreRequest.post('/' + iv.username + '/accesses')
            .set('Authorization', iv.token)
            .send({ type, name: 'star-read-' + type + '-' + cuid().slice(-6), permissions: [{ streamId: '*', level: 'read' }] });
          assert.strictEqual(res.status, 201, JSON.stringify(res.body));
          tokens[type] = res.body.access.token;
        }
      });

      function assertNoInternal (events, label, expectVisible) {
        const arr = events || [];
        const ids = arr.map((e) => e.id);
        for (const id of hiddenIds) assert.ok(!ids.includes(id), label + ': internal event ' + id + ' returned');
        assert.strictEqual(leaks(arr).length, 0, label + ': internal event returned');
        if (expectVisible) assert.ok(ids.includes(visibleId), label + ': the namespace root event is missing');
      }

      const SHAPES = [
        { name: 'single value', streams: C.NS, visible: true },
        { name: 'array', streams: [C.NS], visible: true },
        { name: 'JSON any', streams: JSON.stringify([{ any: [C.NS] }]), visible: true },
        { name: 'JSON any + all', streams: JSON.stringify([{ any: [C.NS], all: [C.NS] }]), visible: true },
        { name: 'do-not-expand internal root', streams: C.NS_INTERNAL + '!', visible: false },
      ];

      async function checkGet (tokenClass) {
        for (const shape of SHAPES) {
          const res = await coreRequest.get('/' + iv.username + '/events')
            .set('Authorization', tokens[tokenClass])
            .query({ streams: shape.streams, limit: 1000 });
          assert.strictEqual(res.status, 200, shape.name + ': ' + JSON.stringify(res.body));
          assertNoInternal(res.body.events, tokenClass + ' / ' + shape.name, shape.visible);
        }
      }

      async function checkBatch (tokenClass) {
        const calls = SHAPES.map((shape) => ({
          method: 'events.get',
          params: { streams: typeof shape.streams === 'string' && shape.streams.startsWith('[') ? JSON.parse(shape.streams) : shape.streams, limit: 1000 },
        }));
        const res = await coreRequest.post('/' + iv.username)
          .set('Authorization', tokens[tokenClass])
          .send(calls);
        assert.strictEqual(res.status, 200, JSON.stringify(res.body));
        assert.strictEqual(res.body.results.length, SHAPES.length);
        SHAPES.forEach((shape, i) => {
          const r = res.body.results[i];
          assert.ok(r.error == null, shape.name + ': ' + JSON.stringify(r.error));
          assertNoInternal(r.events, 'batch ' + tokenClass + ' / ' + shape.name, shape.visible);
        });
      }

      it('[CIP1] events.get by a personal token: root query shapes return no internal event', async function () {
        await checkGet('personal');
      });
      it('[CIP2] events.get by an app token with `*` read: root query shapes return no internal event', async function () {
        await checkGet('app');
      });
      it('[CIP3] events.get by a shared token with `*` read: root query shapes return no internal event', async function () {
        await checkGet('shared');
      });
      it('[CIP4] batch events.get by a personal token: root query shapes return no internal event', async function () {
        await checkBatch('personal');
      });
      it('[CIP5] batch events.get by an app token with `*` read: root query shapes return no internal event', async function () {
        await checkBatch('app');
      });
      it('[CIP6] batch events.get by a shared token with `*` read: root query shapes return no internal event', async function () {
        await checkBatch('shared');
      });

      it('[CIP7] the capability access still reads its offer event, and nothing else of the internal area', async function () {
        const res = await coreRequest.get('/' + iv.username + '/events')
          .set('Authorization', capabilityToken)
          .query({ limit: 1000 });
        assert.strictEqual(res.status, 200, JSON.stringify(res.body));
        const ids = (res.body.events || []).map((e) => e.id);
        assert.ok(ids.includes(offerEventId), 'the offer event is returned to the capability access: ' + JSON.stringify(res.body.events));
        for (const id of hiddenIds) {
          if (id !== offerEventId) assert.ok(!ids.includes(id), 'internal event ' + id + ' returned to the capability access');
        }
      });
    });
  });
});
