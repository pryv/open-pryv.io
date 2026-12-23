/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * CMC plugin — middleware factory tests.
 *
 * [CMCHOOK] suite covers the two write-hooks the CMC plugin contributes:
 * - createCmcContentValidationHook   → events.create chain
 * - createStreamCreateReservedRootHook → streams.create chain
 *
 * The factories are pure (no api-server deps), so tests inject fake
 * errors factory + minimal context.
 */

const assert = require('node:assert/strict');
const {
  createCmcContentValidationHook,
  createStreamCreateReservedRootHook,
  createStreamUpdateReservedRootHook,
  isReservedParentId,
  createStreamDeleteReservedRootHook,
  createEnsureReservedParentsHook,
  createEnsureAcceptScopeHook,
  createCounterpartyFromStampingHook,
  createCounterpartyFeatureGateHook,
  createEventUpdateGuardHook,
  createEventDeleteGuardHook,
  createInternalWriteGuardHook,
  createAccessCreateForgePreventionHook,
  createReachChildCreatedHook,
  createAccessUpdateForgePreventionHook,
  streamsParamReferencesCmc,
  _resetEnsuredUsersMemo,
} = require('../src/hooks.ts');

function fakeErrors () {
  const captured = [];
  return {
    captured,
    factory: {
      invalidOperation (message, details) {
        const e = new Error(message);
        e.details = details;
        e.cmcKind = 'invalidOperation';
        captured.push({ message, details });
        return e;
      },
      forbidden (message, details) {
        const e = new Error(message);
        e.details = details;
        e.cmcKind = 'forbidden';
        captured.push({ message, details, kind: 'forbidden' });
        return e;
      },
    },
  };
}

function runMiddleware (mw, context, params, result) {
  return new Promise((resolve) => {
    mw(context, params, result, (err) => resolve(err));
  });
}

describe('[CMCHOOK] cmc/hooks', () => {
  describe('[CMCHOOK-EV] createCmcContentValidationHook', () => {
    it('[CH01] passes through non-:_cmc: events unchanged', async () => {
      const { factory, captured } = fakeErrors();
      const mw = createCmcContentValidationHook({ errors: factory });
      const ctx = { newEvent: { streamIds: ['fertility'], type: 'note/txt', content: 'x' } };
      const err = await runMiddleware(mw, ctx, {}, {});
      assert.equal(err, undefined);
      assert.equal(captured.length, 0);
      assert.equal(ctx.cmc, undefined);
    });

    it('[CH02] marks context for any :_cmc:* stream regardless of event type', async () => {
      const { factory } = fakeErrors();
      const mw = createCmcContentValidationHook({ errors: factory });
      const ctx = {
        newEvent: {
          streamIds: [':_cmc:apps:my-app:study-A'],
          type: 'note/txt',
          content: 'just a note app-side metadata',
        },
      };
      const err = await runMiddleware(mw, ctx, {}, {});
      assert.equal(err, undefined);
      assert.deepEqual(ctx.cmc, {
        isCmcEvent: true,
        streamIds: [':_cmc:apps:my-app:study-A'],
      });
    });

    it('[CH03] validates a well-formed consent/request-cmc and records eventType', async () => {
      const { factory, captured } = fakeErrors();
      const mw = createCmcContentValidationHook({ errors: factory });
      const ctx = {
        newEvent: {
          streamIds: [':_cmc:apps:my-app:study-A'],
          type: 'consent/request-cmc',
          content: {
            to: null,
            capabilityRequested: true,
            request: {
              title: { en: 'Example' },
              description: { en: 'symptom tracking' },
              consent: { en: 'I agree' },
              permissions: [{ streamId: 'fertility', level: 'read' }],
            },
          },
        },
      };
      const err = await runMiddleware(mw, ctx, {}, {});
      assert.equal(err, undefined);
      assert.equal(captured.length, 0);
      assert.equal(ctx.cmc.isCmcEvent, true);
      assert.equal(ctx.cmc.eventType, 'consent/request-cmc');
    });

    it('[CH04] passes through unrecognised types under shared classes (no longer rejects)', async () => {
      // After the rename to class/format-style names, the CMC plugin
      // shares its class namespaces (consent, message, notification)
      // with potentially app-defined formats. We can't claim every
      // event in those classes — only the exact set of CMC-known
      // types triggers content validation. Other types pass through.
      const { factory, captured } = fakeErrors();
      const mw = createCmcContentValidationHook({ errors: factory });
      const ctx = {
        newEvent: {
          streamIds: [':_cmc:apps:foo'],
          type: 'consent/something-app-defined',
          content: {},
        },
      };
      const err = await runMiddleware(mw, ctx, {}, {});
      assert.equal(err, undefined);
      assert.equal(captured.length, 0);
    });

    it('[CH05] rejects malformed message/chat-cmc with cmc-invalid-event-content + errors list', async () => {
      const { factory } = fakeErrors();
      const mw = createCmcContentValidationHook({ errors: factory });
      const ctx = {
        newEvent: {
          streamIds: [':_cmc:apps:my-app:chats:alice--example-com'],
          type: 'message/chat-cmc',
          content: { content: '' }, // empty content — invalid
        },
      };
      const err = await runMiddleware(mw, ctx, {}, {});
      assert.ok(err instanceof Error);
      assert.equal(err.details.id, 'cmc-invalid-event-content');
      assert.equal(err.details.eventType, 'message/chat-cmc');
      assert.ok(Array.isArray(err.details.errors));
      assert.ok(err.details.errors[0].includes('content.content'));
    });

    it('[CH06] passes through events without context.newEvent', async () => {
      const { factory } = fakeErrors();
      const mw = createCmcContentValidationHook({ errors: factory });
      const ctx = {};
      const err = await runMiddleware(mw, ctx, {}, {});
      assert.equal(err, undefined);
    });

    it('[FPNI] an unknown feature permission name is refused on the requester\'s own offer, not on an offer a peer delivers to the inbox', async () => {
      const content = {
        to: 'bob',
        request: {
          title: { en: 'Example' },
          description: { en: 'symptom tracking' },
          consent: { en: 'I agree' },
          permissions: [{ streamId: 'fertility', level: 'read' }, { feature: 'webhook', setting: 'forbidden' }],
        },
      };
      const { factory } = fakeErrors();
      const mw = createCmcContentValidationHook({ errors: factory });
      const own = await runMiddleware(mw, { newEvent: { streamIds: [':_cmc:apps:my-app'], type: 'consent/request-cmc', content } }, {}, {});
      assert.ok(own instanceof Error, 'own write refused');
      assert.equal(own.details.id, 'cmc-invalid-event-content');
      assert.ok(own.details.errors.some((e) => e.includes('unknown feature \'webhook\'')), own.details.errors.join('; '));
      const delivered = await runMiddleware(mw, { newEvent: { streamIds: [':_cmc:inbox'], type: 'consent/request-cmc', content } }, {}, {});
      assert.equal(delivered, undefined, 'peer delivery accepted');
      // Any write naming the inbox is judged tolerantly here: the inbox write
      // hook, with the same `streamIds.includes(:_cmc:inbox)` test, then refuses
      // it unless the access is a relationship access (cmc-not-counterparty).
      const both = await runMiddleware(mw, { newEvent: { streamIds: [':_cmc:apps:my-app', ':_cmc:inbox'], type: 'consent/request-cmc', content } }, {}, {});
      assert.equal(both, undefined, 'an apps + inbox write is left to the inbox write hook');
    });

    it('[FPNJ] a scope request or update naming an unknown feature permission is refused on the person\'s own write, not from a peer\'s relationship access', async () => {
      const permissions = [{ streamId: 'fertility', level: 'read' }, { feature: 'webhook', setting: 'forbidden' }];
      const events = [
        { type: 'consent/scope-update-cmc', content: { newPermissions: permissions } },
        { type: 'consent/scope-request-cmc', content: { newPermissions: permissions } },
      ];
      for (const { type, content } of events) {
        const { factory } = fakeErrors();
        const mw = createCmcContentValidationHook({ errors: factory });
        const streamIds = [':_cmc:apps:my-app:collectors:bob--example-com'];
        const own = await runMiddleware(mw, { access: { type: 'personal' }, newEvent: { streamIds, type, content } }, {}, {});
        assert.ok(own instanceof Error, type + ': own write refused');
        assert.ok(own.details.errors.some((e) => e.startsWith('content.newPermissions: invalid permission at index 1: unknown feature \'webhook\'')),
          own.details.errors.join('; '));
        for (const role of ['counterparty', 'member']) {
          const peer = await runMiddleware(mw, {
            access: { type: 'shared', clientData: { cmc: { role } } },
            newEvent: { streamIds, type, content },
          }, {}, {});
          assert.equal(peer, undefined, type + ': written by a ' + role + ' access');
        }
      }
    });
  });

  describe('[CMCHOOK-ST] createStreamCreateReservedRootHook', () => {
    it('[CS01] passes through creates outside :_cmc:', async () => {
      const { factory, captured } = fakeErrors();
      const mw = createStreamCreateReservedRootHook({ errors: factory });
      const err = await runMiddleware(mw, {}, { id: 'fertility' }, {});
      assert.equal(err, undefined);
      assert.equal(captured.length, 0);
    });

    it('[CS02] rejects creating the bare reserved root :_cmc:', async () => {
      const { factory } = fakeErrors();
      const mw = createStreamCreateReservedRootHook({ errors: factory });
      const err = await runMiddleware(mw, {}, { id: ':_cmc:' }, {});
      assert.ok(err instanceof Error);
      assert.equal(err.details.id, 'cmc-reserved-stream');
      assert.equal(err.details.streamId, ':_cmc:');
    });

    it('[CS03] rejects creating reserved parents (:_cmc:inbox, :_cmc:apps, :_cmc:_internal, :_cmc:_internal:retries)', async () => {
      const { factory } = fakeErrors();
      const mw = createStreamCreateReservedRootHook({ errors: factory });
      const reservedIds = [
        ':_cmc:inbox',
        ':_cmc:apps',
        ':_cmc:_internal',
        ':_cmc:_internal:retries',
      ];
      for (const id of reservedIds) {
        const err = await runMiddleware(mw, {}, { id }, {});
        assert.ok(err instanceof Error, 'expected reject for ' + id);
        assert.equal(err.details.id, 'cmc-reserved-stream');
        assert.equal(err.details.streamId, id);
      }
    });

    it('[CS04] allows creates under :_cmc:apps:<app-code> outside plugin-reserved segments', async () => {
      const { factory } = fakeErrors();
      const mw = createStreamCreateReservedRootHook({ errors: factory });
      for (const id of [
        ':_cmc:apps:my-app',
        ':_cmc:apps:my-app:study-A',
        ':_cmc:apps:my-app:study-A:notes',
        ':_cmc:apps:patient:incoming',
      ]) {
        const err = await runMiddleware(mw, {}, { id }, {});
        assert.equal(err, undefined, 'expected passthrough for ' + id);
      }
    });

    it('[CS05] rejects creates of plugin-reserved sub-segments (chats / collectors) under :_cmc:apps:', async () => {
      const { factory } = fakeErrors();
      const mw = createStreamCreateReservedRootHook({ errors: factory });
      const blocked = [
        // The parents themselves (plugin auto-creates)
        ':_cmc:apps:my-app:chats',
        ':_cmc:apps:my-app:collectors',
        ':_cmc:apps:my-app:study-A:chats',
        ':_cmc:apps:my-app:study-A:collectors',
        // And children of those parents
        ':_cmc:apps:my-app:chats:alice--example-com',
        ':_cmc:apps:my-app:study-A:chats:alice--example-com',
        ':_cmc:apps:my-app:study-A:collectors:bob--other-org',
      ];
      for (const id of blocked) {
        const err = await runMiddleware(mw, {}, { id }, {});
        assert.ok(err instanceof Error, 'expected reject for ' + id);
        assert.equal(err.details.id, 'cmc-reserved-stream');
      }
    });

    it('[CS06] rejects creates inside :_cmc:_internal:* (plugin-internal region)', async () => {
      const { factory } = fakeErrors();
      const mw = createStreamCreateReservedRootHook({ errors: factory });
      for (const id of [
        ':_cmc:_internal:offer:abc',
        ':_cmc:_internal:responses:abc',
        ':_cmc:_internal:foo',
      ]) {
        const err = await runMiddleware(mw, {}, { id }, {});
        assert.ok(err instanceof Error, 'expected reject for ' + id);
        assert.equal(err.details.id, 'cmc-reserved-stream');
      }
    });

    it('[CS07] handles { update: {...} } wrapper used by streams.update flows', async () => {
      const { factory } = fakeErrors();
      const mw = createStreamCreateReservedRootHook({ errors: factory });
      const err = await runMiddleware(mw, {}, { update: { id: ':_cmc:inbox' } }, {});
      assert.ok(err instanceof Error);
      assert.equal(err.details.id, 'cmc-reserved-stream');
    });

    it('[CS08] passes through when no id is given (defensive)', async () => {
      const { factory } = fakeErrors();
      const mw = createStreamCreateReservedRootHook({ errors: factory });
      const err = await runMiddleware(mw, {}, {}, {});
      assert.equal(err, undefined);
    });

    it('[CRPP1] rejects a parentId inside a plugin-managed region, whatever the new id', async () => {
      const { factory } = fakeErrors();
      const mw = createStreamCreateReservedRootHook({ errors: factory });
      for (const parentId of [
        ':_cmc:',
        ':_cmc:inbox',
        ':_cmc:_internal',
        ':_cmc:_internal:retries',
        ':_cmc:_internal:members',
        ':_cmc:_internal:offer:abc',
        ':_cmc:apps:my-app:chats',
        ':_cmc:apps:my-app:study-A:collectors:bob--other-org',
      ]) {
        for (const params of [{ id: 'plain', parentId }, { parentId }, { update: { id: 'plain', parentId } }]) {
          const err = await runMiddleware(mw, {}, params, {});
          assert.ok(err instanceof Error, 'expected reject under ' + parentId + ' for ' + JSON.stringify(params));
          assert.equal(err.details.id, 'cmc-reserved-stream');
          assert.equal(err.details.parentId, parentId);
        }
      }
      assert.ok(isReservedParentId(':_cmc:inbox'));
      assert.equal(isReservedParentId(':_cmc:apps'), false);
      assert.equal(isReservedParentId(':_cmc:apps:my-app'), false);
      assert.equal(isReservedParentId('fertility'), false);
      assert.equal(isReservedParentId(null), false);
      // The :local: store-prefix alias resolves to the same stream, so it is
      // judged the same way.
      assert.ok(isReservedParentId(':local::_cmc:inbox'));
      assert.ok(isReservedParentId(':local::_cmc:_internal:retries'));
      assert.equal(isReservedParentId(':local::_cmc:apps'), false);
      assert.equal(isReservedParentId(':local::_cmc:apps:my-app'), false);
      const aliasErr = await runMiddleware(mw, {}, { name: 'x', parentId: ':local::_cmc:_internal:retries' }, {});
      assert.ok(aliasErr instanceof Error, 'the alias parent is refused');
      assert.equal(aliasErr.details.id, 'cmc-reserved-stream');
    });

    it('[CRPP2] allows a parentId of :_cmc:apps or a user-created stream under it, for a plain or a :_cmc:apps:* id', async () => {
      const { factory, captured } = fakeErrors();
      const mw = createStreamCreateReservedRootHook({ errors: factory });
      for (const params of [
        { id: ':_cmc:apps:my-app', parentId: ':_cmc:apps' },
        { id: 'plain', parentId: ':_cmc:apps' },
        { id: ':_cmc:apps:my-app:study-A', parentId: ':_cmc:apps:my-app' },
        { id: 'notes', parentId: ':_cmc:apps:my-app:study-A' },
        { id: 'plain', parentId: null },
        { id: 'plain', parentId: 'fertility' },
      ]) {
        assert.equal(await runMiddleware(mw, {}, params, {}), undefined, 'expected passthrough for ' + JSON.stringify(params));
      }
      assert.equal(captured.length, 0);
    });
  });

  describe('[CMCHOOK-SU] createStreamUpdateReservedRootHook (trashed guard)', () => {
    // The move checks moved to the streams.update prerequisites (where the
    // stored parent is known, so a rename repeating the current parentId is
    // not a move). This hook now refuses only trashing a plugin-managed stream.
    it('[CSU01] passes through updates that do not trash, and trashing a user stream', async () => {
      const { factory, captured } = fakeErrors();
      const mw = createStreamUpdateReservedRootHook({ errors: factory });
      for (const params of [
        { id: ':_cmc:inbox', update: { name: 'renamed inbox' } },
        { id: ':_cmc:inbox', update: { parentId: ':_cmc:' } },
        { id: 'fertility', update: { trashed: true } },
        { id: ':_cmc:apps:my-app', update: { trashed: true } },
        { id: ':_cmc:apps:my-app:study-A', update: { trashed: true } },
        { id: ':_cmc:inbox', update: { trashed: false } },
        { id: 'fertility' },
        {},
        null,
      ]) {
        assert.equal(await runMiddleware(mw, {}, params, {}), undefined, 'expected passthrough for ' + JSON.stringify(params));
      }
      assert.equal(captured.length, 0);
    });

    it('[CSU02] refuses trashing a plugin-managed stream, through the :local: alias too', async () => {
      const { factory } = fakeErrors();
      const mw = createStreamUpdateReservedRootHook({ errors: factory });
      for (const id of [':_cmc:inbox', ':_cmc:_internal', ':_cmc:_internal:retries', ':_cmc:apps:my-app:chats', ':_cmc:apps:my-app:study-A:collectors:bob--org', ':local::_cmc:inbox']) {
        const err = await runMiddleware(mw, {}, { id, update: { trashed: true } }, {});
        assert.ok(err instanceof Error, 'expected reject trashing ' + id);
        assert.equal(err.details.id, 'cmc-reserved-stream');
      }
    });
  });

  describe('[CMCHOOK-SD] createStreamDeleteReservedRootHook (H6)', () => {
    it('[CSD01] passes through deletes outside :_cmc:', async () => {
      const { factory } = fakeErrors();
      const mw = createStreamDeleteReservedRootHook({ errors: factory });
      const err = await runMiddleware(mw, {}, { id: 'fertility' }, {});
      assert.equal(err, undefined);
    });

    it('[CSD02] rejects delete of bare :_cmc: root', async () => {
      const { factory } = fakeErrors();
      const mw = createStreamDeleteReservedRootHook({ errors: factory });
      const err = await runMiddleware(mw, {}, { id: ':_cmc:' }, {});
      assert.ok(err instanceof Error);
      assert.equal(err.details.id, 'cmc-reserved-stream-undeletable');
    });

    it('[CSD03] rejects delete of any reserved parent', async () => {
      const { factory } = fakeErrors();
      const mw = createStreamDeleteReservedRootHook({ errors: factory });
      for (const id of [':_cmc:inbox', ':_cmc:apps', ':_cmc:_internal', ':_cmc:_internal:retries']) {
        const err = await runMiddleware(mw, {}, { id }, {});
        assert.ok(err instanceof Error, 'expected reject for ' + id);
        assert.equal(err.details.id, 'cmc-reserved-stream-undeletable');
      }
    });

    it('[CSD04] rejects delete inside :_cmc:_internal:* (plugin-internal)', async () => {
      const { factory } = fakeErrors();
      const mw = createStreamDeleteReservedRootHook({ errors: factory });
      const err = await runMiddleware(mw, {}, { id: ':_cmc:_internal:offer:abc' }, {});
      assert.ok(err instanceof Error);
      assert.equal(err.details.id, 'cmc-reserved-stream-undeletable');
    });

    it('[CSD05] rejects delete of chats/collectors parents + children under :_cmc:apps:', async () => {
      const { factory } = fakeErrors();
      const mw = createStreamDeleteReservedRootHook({ errors: factory });
      const blocked = [
        ':_cmc:apps:my-app:chats',
        ':_cmc:apps:my-app:collectors',
        ':_cmc:apps:my-app:study-A:chats',
        ':_cmc:apps:my-app:chats:alice--example-com',
        ':_cmc:apps:my-app:study-A:collectors:bob--example-com',
      ];
      for (const id of blocked) {
        const err = await runMiddleware(mw, {}, { id }, {});
        assert.ok(err instanceof Error, 'expected reject for ' + id);
        assert.equal(err.details.id, 'cmc-reserved-stream-undeletable');
      }
    });

    it('[CSD06] ALLOWS delete of user-creatable :_cmc:apps:<app>:<sub>', async () => {
      const { factory } = fakeErrors();
      const mw = createStreamDeleteReservedRootHook({ errors: factory });
      for (const id of [
        ':_cmc:apps:my-app',
        ':_cmc:apps:my-app:study-A',
        ':_cmc:apps:my-app:study-A:notes',
      ]) {
        const err = await runMiddleware(mw, {}, { id }, {});
        assert.equal(err, undefined, 'expected passthrough for ' + id);
      }
    });

    it('[CSD07] passes through when no id', async () => {
      const { factory } = fakeErrors();
      const mw = createStreamDeleteReservedRootHook({ errors: factory });
      const err = await runMiddleware(mw, {}, {}, {});
      assert.equal(err, undefined);
    });

    // The relationship access serving `:_cmc:apps:my-app:study-A` with alice@example.com.
    const liveAccess = {
      id: 'acc-1',
      clientData: { cmc: { role: 'counterparty', appCode: 'my-app', scopeStreamId: ':_cmc:apps:my-app:study-A', counterparty: { username: 'alice', host: 'example.com' } } },
    };
    const chatOfAlice = ':_cmc:apps:my-app:study-A:chats:alice--example-com';
    function mallWith (accesses) {
      return { accesses: { get: async () => accesses } };
    }
    const context = { user: { id: 'u1' }, access: { isPersonal: () => true } };

    it('[CSD08] a chat / collector stream whose relationship has ended may be deleted, not one still in use', async () => {
      const { factory } = fakeErrors();
      const ended = createStreamDeleteReservedRootHook({ errors: factory, mall: mallWith([]) });
      for (const id of [chatOfAlice, ':_cmc:apps:my-app:study-A:collectors:alice--example-com']) {
        assert.equal(await runMiddleware(ended, context, { id }, {}), undefined, 'expected passthrough for ' + id);
      }
      const live = createStreamDeleteReservedRootHook({ errors: factory, mall: mallWith([liveAccess]) });
      const err = await runMiddleware(live, context, { id: chatOfAlice }, {});
      assert.equal(err?.details?.id, 'cmc-reserved-stream-undeletable');
      // Another relationship with the same peer (other scope) does not keep it.
      const other = { ...liveAccess, clientData: { cmc: { ...liveAccess.clientData.cmc, scopeStreamId: ':_cmc:apps:my-app:study-B' } } };
      const otherScope = createStreamDeleteReservedRootHook({ errors: factory, mall: mallWith([other]) });
      assert.equal(await runMiddleware(otherScope, context, { id: chatOfAlice }, {}), undefined);
    });

    it('[CSD09] an ended relationship\'s chat stream refuses mergeEventsWithParent: true; the chats parent stays protected', async () => {
      const { factory } = fakeErrors();
      const mw = createStreamDeleteReservedRootHook({ errors: factory, mall: mallWith([]) });
      const merge = await runMiddleware(mw, context, { id: chatOfAlice, mergeEventsWithParent: true }, {});
      assert.equal(merge?.details?.id, 'cmc-reserved-stream-undeletable');
      const parent = await runMiddleware(mw, context, { id: ':_cmc:apps:my-app:study-A:chats' }, {});
      assert.equal(parent?.details?.id, 'cmc-reserved-stream-undeletable');
    });

    it('[CSD10] the chat stream stays protected when the accesses cannot be read or no user is known', async () => {
      const { factory } = fakeErrors();
      const failing = createStreamDeleteReservedRootHook({
        errors: factory, mall: { accesses: { get: async () => { throw new Error('db down'); } } },
      });
      assert.equal((await runMiddleware(failing, context, { id: chatOfAlice }, {}))?.details?.id, 'cmc-reserved-stream-undeletable');
      const noUser = createStreamDeleteReservedRootHook({ errors: factory, mall: mallWith([]) });
      assert.equal((await runMiddleware(noUser, { access: context.access }, { id: chatOfAlice }, {}))?.details?.id, 'cmc-reserved-stream-undeletable');
    });

    it('[CSD11] a token that may not manage the stream gets the same refusal, live or ended, without the accesses being read', async () => {
      const { factory } = fakeErrors();
      let reads = 0;
      const mw = createStreamDeleteReservedRootHook({ errors: factory, mall: { accesses: { get: async () => { reads++; return []; } } } });
      const asked = [];
      const appToken = { isPersonal: () => false, canDeleteStream: async (id) => { asked.push(id); return false; } };
      const err = await runMiddleware(mw, { user: { id: 'u1' }, access: appToken }, { id: chatOfAlice }, {});
      assert.equal(err?.details?.id, 'cmc-reserved-stream-undeletable');
      assert.deepEqual(asked, [chatOfAlice]);
      assert.equal(reads, 0);
      assert.equal((await runMiddleware(mw, { user: { id: 'u1' } }, { id: chatOfAlice }, {}))?.details?.id, 'cmc-reserved-stream-undeletable', 'no access: refused');
      // A manage token is let through like a personal one.
      const manage = { isPersonal: () => false, canDeleteStream: async () => true };
      assert.equal(await runMiddleware(mw, { user: { id: 'u1' }, access: manage }, { id: chatOfAlice }, {}), undefined);
    });

    it('[CSD12] a member access keeps its collector stream; an access outside the relationship roles does not', async () => {
      const { factory } = fakeErrors();
      const collectorOfAlice = ':_cmc:apps:my-app:study-A:collectors:alice--example-com';
      const withRole = (role) => ({ ...liveAccess, clientData: { cmc: { ...liveAccess.clientData.cmc, role } } });
      const member = createStreamDeleteReservedRootHook({ errors: factory, mall: mallWith([withRole('member')]) });
      assert.equal((await runMiddleware(member, context, { id: collectorOfAlice }, {}))?.details?.id, 'cmc-reserved-stream-undeletable');
      const dataGrant = createStreamDeleteReservedRootHook({ errors: factory, mall: mallWith([withRole('data-grant')]) });
      assert.equal(await runMiddleware(dataGrant, context, { id: collectorOfAlice }, {}), undefined);
    });

    it('[CSD13] streams.update may trash the chat stream of an ended relationship, as streams.delete may', async () => {
      const { factory } = fakeErrors();
      const trash = { id: chatOfAlice, update: { trashed: true } };
      const ended = createStreamUpdateReservedRootHook({ errors: factory, mall: mallWith([]) });
      assert.equal(await runMiddleware(ended, context, trash, {}), undefined);
      const live = createStreamUpdateReservedRootHook({ errors: factory, mall: mallWith([liveAccess]) });
      assert.equal((await runMiddleware(live, context, trash, {}))?.details?.id, 'cmc-reserved-stream');
      const noManage = { user: { id: 'u1' }, access: { isPersonal: () => false, canUpdateStream: async () => false } };
      assert.equal((await runMiddleware(ended, noManage, trash, {}))?.details?.id, 'cmc-reserved-stream');
      // The plugin's own parents stay refused.
      assert.equal((await runMiddleware(ended, context, { id: ':_cmc:apps:my-app:study-A:chats', update: { trashed: true } }, {}))?.details?.id, 'cmc-reserved-stream');
    });
  });

  describe('[CMCHOOK-PR] createEnsureReservedParentsHook', () => {
    // The hook memoises already-provisioned user-ids process-wide (it
    // sits on a polling read path, so repeat work must be cheap). Reset
    // between tests, otherwise the first test to provision "u1" makes
    // every later one a no-op.
    beforeEach(() => { _resetEnsuredUsersMemo(); });

    function fakeMall (opts = {}) {
      const calls = { streamsCreated: [], probes: [] };
      const streams = {
        async create (_userId, params) {
          calls.streamsCreated.push(params);
          if (opts.alreadyExistAll) {
            const e = new Error('item-already-exists');
            e.id = 'item-already-exists';
            throw e;
          }
          if (opts.throwOn === params.id) {
            throw new Error('boom-' + params.id);
          }
          return { id: params.id };
        },
      };
      // Opt-in existence probe: `opts.probe` is 'exists' | 'absent' |
      // 'throws'. Omitted → no probe on the fake at all (the hook then
      // falls back to the idempotent create path).
      if (opts.probe != null) {
        streams.getOneWithNoChildren = async (_userId, streamId) => {
          calls.probes.push(streamId);
          if (opts.probe === 'throws') throw new Error('probe-boom');
          return opts.probe === 'exists' ? { id: streamId } : null;
        };
      }
      return { calls, streams };
    }

    it('[CH-PR01] passes through when no user.id in context', async () => {
      const mall = fakeMall();
      const mw = createEnsureReservedParentsHook({ mall });
      const err = await runMiddleware(mw, {}, {}, {});
      assert.equal(err, undefined);
      assert.equal(mall.calls.streamsCreated.length, 0);
    });

    it('[CH-PR02] passes through when event is not CMC-related', async () => {
      const mall = fakeMall();
      const mw = createEnsureReservedParentsHook({ mall });
      const ctx = {
        user: { id: 'u1' },
        newEvent: { streamIds: ['fertility'], type: 'note/txt' },
      };
      const err = await runMiddleware(mw, ctx, {}, {});
      assert.equal(err, undefined);
      assert.equal(mall.calls.streamsCreated.length, 0);
    });

    it('[CH-PR03] provisions reserved parents when event streamIds reference :_cmc:*', async () => {
      const mall = fakeMall();
      const mw = createEnsureReservedParentsHook({ mall });
      const ctx = {
        user: { id: 'u1' },
        newEvent: { streamIds: [':_cmc:apps:my-app:campaign-2026'], type: 'consent/request-cmc' },
      };
      const err = await runMiddleware(mw, ctx, {}, {});
      assert.equal(err, undefined);
      // 6 reserved parents auto-created
      assert.equal(mall.calls.streamsCreated.length, 6);
      const ids = mall.calls.streamsCreated.map((s) => s.id);
      assert.deepEqual(ids, [
        ':_cmc:',
        ':_cmc:inbox',
        ':_cmc:apps',
        ':_cmc:_internal',
        ':_cmc:_internal:retries',
        ':_cmc:_internal:members',
      ]);
    });

    it('[CH-PR04] provisions when event.type is a known CMC type even if streamIds is empty', async () => {
      const mall = fakeMall();
      const mw = createEnsureReservedParentsHook({ mall });
      const ctx = { user: { id: 'u1' }, newEvent: { streamIds: [], type: 'message/chat-cmc' } };
      const err = await runMiddleware(mw, ctx, {}, {});
      assert.equal(err, undefined);
      assert.equal(mall.calls.streamsCreated.length, 6);
    });

    it('[CH-PR05] provisions on streams.create with :_cmc:* params.id', async () => {
      const mall = fakeMall();
      const mw = createEnsureReservedParentsHook({ mall });
      const ctx = { user: { id: 'u1' } };
      const err = await runMiddleware(mw, ctx, { id: ':_cmc:apps:my-app' }, {});
      assert.equal(err, undefined);
      assert.equal(mall.calls.streamsCreated.length, 6);
    });

    it('[CH-PR06] idempotent: item-already-exists is swallowed; middleware continues', async () => {
      const mall = fakeMall({ alreadyExistAll: true });
      const mw = createEnsureReservedParentsHook({ mall });
      const ctx = {
        user: { id: 'u1' },
        newEvent: { streamIds: [':_cmc:inbox'], type: 'consent/accept-cmc' },
      };
      const err = await runMiddleware(mw, ctx, {}, {});
      assert.equal(err, undefined);
      // 5 attempts; all "already exist" — middleware treats as success
      assert.equal(mall.calls.streamsCreated.length, 6);
    });

    it('[CH-PR07] non-fatal: unexpected provisioning failure logs + continues', async () => {
      const mall = fakeMall({ throwOn: ':_cmc:apps' });
      const warns = [];
      const mw = createEnsureReservedParentsHook({
        mall,
        logger: { debug: () => {}, warn: (msg) => warns.push(msg) },
      });
      const ctx = {
        user: { id: 'u1' },
        newEvent: { streamIds: [':_cmc:apps:foo'], type: 'consent/request-cmc' },
      };
      const err = await runMiddleware(mw, ctx, {}, {});
      // Middleware itself doesn't fail
      assert.equal(err, undefined);
      // At least one warning was logged (provisionUserStreams + our catch)
      assert.ok(warns.length >= 1, 'expected at least one warn; got ' + warns.length);
    });

    // --- Read paths (open-pryv.io#111) ------------------------------
    //
    // Provisioning used to fire only on writes, so an account whose
    // FIRST cmc operation was a read (an inbox watcher) never got the
    // reserved tree and every poll 404'd forever.

    it('[CH-PR08] provisions on an events.get query naming a :_cmc: stream (string form)', async () => {
      const mall = fakeMall();
      const mw = createEnsureReservedParentsHook({ mall });
      const ctx = { user: { id: 'u1' } };
      const err = await runMiddleware(mw, ctx, { streams: [':_cmc:inbox'] }, {});
      assert.equal(err, undefined);
      assert.equal(mall.calls.streamsCreated.length, 6);
    });

    it('[CH-PR09] provisions on the {streamId} object form', async () => {
      const mall = fakeMall();
      const mw = createEnsureReservedParentsHook({ mall });
      const err = await runMiddleware(mw, { user: { id: 'u1' } },
        { streams: [{ streamId: ':_cmc:apps:my-app' }] }, {});
      assert.equal(err, undefined);
      assert.equal(mall.calls.streamsCreated.length, 6);
    });

    it('[CH-PR10] provisions on the logical-query form ({any: [...]})', async () => {
      const mall = fakeMall();
      const mw = createEnsureReservedParentsHook({ mall });
      const err = await runMiddleware(mw, { user: { id: 'u1' } },
        { streams: [{ any: ['fertility', ':_cmc:inbox'] }] }, {});
      assert.equal(err, undefined);
      assert.equal(mall.calls.streamsCreated.length, 6);
    });

    it('[CH-PR11] does NOT provision on a read that names no :_cmc: stream', async () => {
      const mall = fakeMall();
      const mw = createEnsureReservedParentsHook({ mall });
      const err = await runMiddleware(mw, { user: { id: 'u1' } },
        { streams: ['fertility', { streamId: 'steps' }, { any: ['weight'] }] }, {});
      assert.equal(err, undefined);
      assert.equal(mall.calls.streamsCreated.length, 0);
    });

    // --- Cost guard: this now sits on a polling path ----------------

    it('[CH-PR12] memoises: repeated reads for the same user provision once', async () => {
      const mall = fakeMall();
      const mw = createEnsureReservedParentsHook({ mall });
      for (let i = 0; i < 5; i++) {
        await runMiddleware(mw, { user: { id: 'u1' } }, { streams: [':_cmc:inbox'] }, {});
      }
      assert.equal(mall.calls.streamsCreated.length, 6, 'exactly ONE provisioning run (6 streams), not one per poll');
    });

    it('[CH-PR13] memo is per-user — a second user still gets provisioned', async () => {
      const mall = fakeMall();
      const mw = createEnsureReservedParentsHook({ mall });
      await runMiddleware(mw, { user: { id: 'u1' } }, { streams: [':_cmc:inbox'] }, {});
      await runMiddleware(mw, { user: { id: 'u2' } }, { streams: [':_cmc:inbox'] }, {});
      assert.equal(mall.calls.streamsCreated.length, 12);
    });

    it('[CH-PR14] existence probe short-circuits creates when the tree is already there', async () => {
      const mall = fakeMall({ probe: 'exists' });
      const mw = createEnsureReservedParentsHook({ mall });
      const err = await runMiddleware(mw, { user: { id: 'u1' } }, { streams: [':_cmc:inbox'] }, {});
      assert.equal(err, undefined);
      assert.deepEqual(mall.calls.probes, [':_cmc:']);
      assert.equal(mall.calls.streamsCreated.length, 0, 'an existing tree must cost one read, zero creates');
    });

    it('[CH-PR15] probe saying "absent" still provisions', async () => {
      const mall = fakeMall({ probe: 'absent' });
      const mw = createEnsureReservedParentsHook({ mall });
      await runMiddleware(mw, { user: { id: 'u1' } }, { streams: [':_cmc:inbox'] }, {});
      assert.equal(mall.calls.probes.length, 1);
      assert.equal(mall.calls.streamsCreated.length, 6);
    });

    it('[CH-PR16] a throwing probe falls back to provisioning (never skips silently)', async () => {
      const mall = fakeMall({ probe: 'throws' });
      const mw = createEnsureReservedParentsHook({ mall });
      const err = await runMiddleware(mw, { user: { id: 'u1' } }, { streams: [':_cmc:inbox'] }, {});
      assert.equal(err, undefined);
      assert.equal(mall.calls.streamsCreated.length, 6);
    });
  });

  describe('[CMCHOOK-AS] createEnsureAcceptScopeHook', () => {
    beforeEach(() => { _resetEnsuredUsersMemo(); });

    function fakeMall (opts = {}) {
      const calls = { streamsCreated: [] };
      return {
        calls,
        streams: {
          // Reserved tree already there, so only the scope chain is created.
          async getOneWithNoChildren (_userId, streamId) { return { id: streamId }; },
          async create (_userId, params) {
            calls.streamsCreated.push(params);
            if (opts.existing?.includes(params.id)) {
              const e = new Error('item-already-exists');
              e.id = 'item-already-exists';
              throw e;
            }
            if (opts.throwOn === params.id) throw new Error('boom');
            return { id: params.id };
          },
        },
      };
    }
    const personal = { id: 'acc-p', type: 'personal', isPersonal: () => true };
    const app = { id: 'acc-app', type: 'app', isPersonal: () => false };
    const ctx = (access, type, streamIds, content = { capabilityUrl: 'https://cap@peer.example.com/' }) => ({ user: { id: 'u1' }, access, newEvent: { type, streamIds, content } });

    it('[CH-AS01] personal accept on an absent nested scope creates the chain top-down with provenance', async () => {
      const mall = fakeMall();
      const mw = createEnsureAcceptScopeHook({ mall });
      const err = await runMiddleware(mw, ctx(personal, 'consent/accept-cmc', [':_cmc:apps:new-app:sub']), {}, {});
      assert.equal(err, undefined);
      assert.deepEqual(mall.calls.streamsCreated.map((s) => [s.id, s.parentId]), [
        [':_cmc:apps:new-app', ':_cmc:apps'],
        [':_cmc:apps:new-app:sub', ':_cmc:apps:new-app'],
      ]);
      assert.deepEqual(mall.calls.streamsCreated[0].clientData, { cmc: { kind: 'app-scope', autoProvisioned: true } });
      assert.equal(mall.calls.streamsCreated[0].createdBy, 'acc-p');
    });

    it('[CH-AS02] app token, non-accept types: nothing created', async () => {
      const mall = fakeMall();
      const mw = createEnsureAcceptScopeHook({ mall });
      await runMiddleware(mw, ctx(app, 'consent/accept-cmc', [':_cmc:apps:new-app']), {}, {});
      await runMiddleware(mw, ctx(personal, 'message/chat-cmc', [':_cmc:apps:new-app']), {}, {});
      await runMiddleware(mw, ctx(personal, 'note/txt', [':_cmc:apps:new-app']), {}, {});
      assert.equal(mall.calls.streamsCreated.length, 0);
    });

    it('[CH-AS03] plugin-owned or reserved segments and non-apps streams are never created', async () => {
      const mall = fakeMall();
      const mw = createEnsureAcceptScopeHook({ mall });
      for (const sid of [
        ':_cmc:apps:x:collectors:bob--h', ':_cmc:apps:x:chats', ':_cmc:apps:chats', ':_cmc:inbox', 'diary', ':_cmc:apps:Bad_Code',
      ]) {
        await runMiddleware(mw, ctx(personal, 'consent/refuse-cmc', [sid]), {}, {});
      }
      assert.equal(mall.calls.streamsCreated.length, 0);
    });

    it('[CH-AS04] existing segments are tolerated', async () => {
      const mall = fakeMall({ existing: [':_cmc:apps:new-app'] });
      const mw = createEnsureAcceptScopeHook({ mall });
      const err = await runMiddleware(mw, ctx(personal, 'consent/accept-cmc', [':_cmc:apps:new-app:sub']), {}, {});
      assert.equal(err, undefined);
      assert.equal(mall.calls.streamsCreated.length, 2);
    });

    it('[CH-AS05] a failing create is non-fatal: next() is still called without error', async () => {
      const mall = fakeMall({ throwOn: ':_cmc:apps:new-app' });
      const mw = createEnsureAcceptScopeHook({ mall });
      const err = await runMiddleware(mw, ctx(personal, 'consent/accept-cmc', [':_cmc:apps:new-app:sub']), {}, {});
      assert.equal(err, undefined);
      assert.equal(mall.calls.streamsCreated.length, 1, 'stops the chain at the first failure');
    });
  });

  describe('[CMCHOOK-AS2] createEnsureAcceptScopeHook: rejected writes and unsafe ids', () => {
    beforeEach(() => { _resetEnsuredUsersMemo(); });
    function fakeMall () {
      const calls = { streamsCreated: [] };
      return {
        calls,
        streams: {
          async getOneWithNoChildren (_userId, streamId) { return { id: streamId }; },
          async create (_userId, params) { calls.streamsCreated.push(params); return { id: params.id }; },
        },
      };
    }
    const personal = { id: 'acc-p', type: 'personal', isPersonal: () => true };

    it('[CH-AS06] invalid accept content leaves no stream behind', async () => {
      const mall = fakeMall();
      const mw = createEnsureAcceptScopeHook({ mall });
      const ctx = { user: { id: 'u1' }, access: personal, newEvent: { type: 'consent/accept-cmc', streamIds: [':_cmc:apps:new-app'], content: {} } };
      assert.equal(await runMiddleware(mw, ctx, {}, {}), undefined);
      assert.equal(mall.calls.streamsCreated.length, 0);
    });

    it('[CH-AS07] reads the event from params when context.newEvent is not set yet', async () => {
      const mall = fakeMall();
      const mw = createEnsureAcceptScopeHook({ mall });
      const params = { type: 'consent/accept-cmc', streamIds: [':_cmc:apps:new-app'], content: { capabilityUrl: 'https://cap@peer.example.com/' } };
      assert.equal(await runMiddleware(mw, { user: { id: 'u1' }, access: personal }, params, {}), undefined);
      assert.deepEqual(mall.calls.streamsCreated.map((s) => s.id), [':_cmc:apps:new-app']);
    });

    it('[CH-AS08] segments that are not plain slugs are never provisioned', async () => {
      const mall = fakeMall();
      const mw = createEnsureAcceptScopeHook({ mall });
      for (const sid of [':_cmc:apps:app:Study', ':_cmc:apps:app:a"b', ':_cmc:apps:app:', ':_cmc:apps:app:a b']) {
        const params = { type: 'consent/accept-cmc', streamIds: [sid], content: { capabilityUrl: 'https://cap@peer.example.com/' } };
        await runMiddleware(mw, { user: { id: 'u1' }, access: personal }, params, {});
      }
      assert.equal(mall.calls.streamsCreated.length, 0);
    });
  });

  describe('[CMCHOOK-SP] streamsParamReferencesCmc', () => {
    it('[CH-SP01] detects cmc ids across all accepted query forms', () => {
      assert.equal(streamsParamReferencesCmc([':_cmc:inbox']), true);
      assert.equal(streamsParamReferencesCmc([{ streamId: ':_cmc:apps:a' }]), true);
      assert.equal(streamsParamReferencesCmc([{ any: ['x', ':_cmc:inbox'] }]), true);
      assert.equal(streamsParamReferencesCmc([{ all: [':_cmc:apps:a'] }]), true);
      assert.equal(streamsParamReferencesCmc([{ not: [':_cmc:apps:a'] }]), true);
    });

    it('[CH-SP02] false for non-cmc queries and malformed input', () => {
      assert.equal(streamsParamReferencesCmc(['fertility']), false);
      assert.equal(streamsParamReferencesCmc([{ streamId: 'steps' }]), false);
      assert.equal(streamsParamReferencesCmc([{ any: ['a', 'b'] }]), false);
      assert.equal(streamsParamReferencesCmc(undefined), false);
      assert.equal(streamsParamReferencesCmc('not-an-array'), false);
      assert.equal(streamsParamReferencesCmc([null, 42]), false);
    });
  });

  describe('[CMCHOOK-CF] createCounterpartyFromStampingHook (H8)', () => {
    function counterpartyAccess (cp = { username: 'alice', host: 'alice.example.com' }) {
      return { id: 'a1', clientData: { cmc: { role: 'counterparty', counterparty: cp } } };
    }

    it('[CH-CF01] passes through when no newEvent', async () => {
      const { factory } = fakeErrors();
      const mw = createCounterpartyFromStampingHook({ errors: factory });
      const err = await runMiddleware(mw, { access: counterpartyAccess() }, {}, {});
      assert.equal(err, undefined);
    });

    it('[CH-CF02] passes through for non-chat/system event types', async () => {
      const { factory } = fakeErrors();
      const mw = createCounterpartyFromStampingHook({ errors: factory });
      const ctx = {
        access: counterpartyAccess(),
        newEvent: {
          streamIds: [':_cmc:apps:my-app:study-A'],
          type: 'note/txt',
          content: { from: { username: 'forged', host: 'evil.com' }, text: 'hi' },
        },
      };
      const err = await runMiddleware(mw, ctx, {}, {});
      assert.equal(err, undefined);
      // content.from preserved (we only stamp known cmc message types)
      assert.equal(ctx.newEvent.content.from.username, 'forged');
    });

    it('[CH-CF03] passes through when writer is not a counterparty access', async () => {
      const { factory } = fakeErrors();
      const mw = createCounterpartyFromStampingHook({ errors: factory });
      const ctx = {
        access: { id: 'a1', type: 'personal' },
        newEvent: {
          streamIds: [':_cmc:apps:my-app:chats:alice--alice-example-com'],
          type: 'message/chat-cmc',
          content: { from: { username: 'self-claim', host: 'me.com' }, content: 'hi' },
        },
      };
      const err = await runMiddleware(mw, ctx, {}, {});
      assert.equal(err, undefined);
      // Local self-writes preserved — not a cross-actor forge vector.
      assert.equal(ctx.newEvent.content.from.username, 'self-claim');
    });

    it('[CH-CF04] passes through writes to :_cmc:inbox (inboxWriteHook owns them)', async () => {
      const { factory } = fakeErrors();
      const mw = createCounterpartyFromStampingHook({ errors: factory });
      const ctx = {
        access: counterpartyAccess({ username: 'alice', host: 'alice.example.com' }),
        newEvent: {
          streamIds: [':_cmc:inbox'],
          type: 'message/chat-cmc',
          content: { from: { username: 'forged', host: 'evil.com' }, content: 'hi' },
        },
      };
      const err = await runMiddleware(mw, ctx, {}, {});
      assert.equal(err, undefined);
      // Untouched here — inboxWriteHook handles inbox-bound writes.
      assert.equal(ctx.newEvent.content.from.username, 'forged');
    });

    it('[CH-CF05] stamps content.from from access identity on chat to per-app stream', async () => {
      const { factory } = fakeErrors();
      const mw = createCounterpartyFromStampingHook({ errors: factory });
      const ctx = {
        access: counterpartyAccess({ username: 'alice', host: 'alice.example.com' }),
        newEvent: {
          streamIds: [':_cmc:apps:my-app:chats:bob--bob-example-com'],
          type: 'message/chat-cmc',
          content: { from: { username: 'forged', host: 'evil.com' }, content: 'hi' },
        },
      };
      const err = await runMiddleware(mw, ctx, {}, {});
      assert.equal(err, undefined);
      assert.deepEqual(ctx.newEvent.content.from, {
        username: 'alice', host: 'alice.example.com',
      });
      assert.equal(ctx.newEvent.content.content, 'hi'); // payload preserved
    });

    it('[CH-CF06] stamps on system alert + ack + scope-request + scope-update', async () => {
      const { factory } = fakeErrors();
      const mw = createCounterpartyFromStampingHook({ errors: factory });
      const types = [
        'notification/alert-cmc',
        'notification/ack-cmc',
        'consent/scope-request-cmc',
        'consent/scope-update-cmc',
      ];
      for (const t of types) {
        const ctx = {
          access: counterpartyAccess({ username: 'alice', host: 'alice.example.com' }),
          newEvent: {
            streamIds: [':_cmc:apps:my-app:collectors:bob--bob-example-com'],
            type: t,
            content: { from: { username: 'forged', host: 'evil.com' }, payload: 1 },
          },
        };
        const err = await runMiddleware(mw, ctx, {}, {});
        assert.equal(err, undefined, 'expected no error for ' + t);
        assert.equal(ctx.newEvent.content.from.username, 'alice', 'stamping failed for ' + t);
        assert.equal(ctx.newEvent.content.payload, 1);
      }
    });

    it('[CH-CF07] rejects when counterparty access missing identity (defensive)', async () => {
      const { factory } = fakeErrors();
      const mw = createCounterpartyFromStampingHook({ errors: factory });
      const ctx = {
        access: { id: 'a1', clientData: { cmc: { role: 'counterparty', counterparty: {} } } },
        newEvent: {
          streamIds: [':_cmc:apps:my-app:chats:bob--bob-example-com'],
          type: 'message/chat-cmc',
          content: { content: 'hi' },
        },
      };
      const err = await runMiddleware(mw, ctx, {}, {});
      assert.ok(err instanceof Error);
      assert.equal(err.details.id, 'cmc-counterparty-identity-missing');
    });

    it('[CH-CF08] sets content.from even when caller omits it entirely', async () => {
      const { factory } = fakeErrors();
      const mw = createCounterpartyFromStampingHook({ errors: factory });
      const ctx = {
        access: counterpartyAccess({ username: 'alice', host: 'alice.example.com' }),
        newEvent: {
          streamIds: [':_cmc:apps:my-app:chats:bob--bob-example-com'],
          type: 'message/chat-cmc',
          content: { content: 'no from' },
        },
      };
      const err = await runMiddleware(mw, ctx, {}, {});
      assert.equal(err, undefined);
      assert.deepEqual(ctx.newEvent.content.from, {
        username: 'alice', host: 'alice.example.com',
      });
    });
  });

  describe('[CMCHOOK-AC] createAccessCreateForgePreventionHook (H7)', () => {
    it('[CH-AC01] passes through when params.clientData is absent', async () => {
      const { factory, captured } = fakeErrors();
      const mw = createAccessCreateForgePreventionHook({ errors: factory });
      const err = await runMiddleware(mw, {}, { type: 'shared', permissions: [] }, {});
      assert.equal(err, undefined);
      assert.equal(captured.length, 0);
    });

    it('[CH-AC02] passes through when params.clientData has no cmc key', async () => {
      const { factory, captured } = fakeErrors();
      const mw = createAccessCreateForgePreventionHook({ errors: factory });
      const err = await runMiddleware(mw, {}, {
        type: 'shared',
        permissions: [],
        clientData: { appStreamId: 'my-app', custom: 1 },
      }, {});
      assert.equal(err, undefined);
      assert.equal(captured.length, 0);
    });

    it('[CH-AC03] rejects when params.clientData.cmc is set (any nested fields)', async () => {
      const { factory } = fakeErrors();
      const mw = createAccessCreateForgePreventionHook({ errors: factory });
      const err = await runMiddleware(mw, {}, {
        type: 'shared',
        permissions: [],
        clientData: { cmc: { role: 'counterparty' } },
      }, {});
      assert.ok(err instanceof Error);
      assert.equal(err.details.id, 'cmc-clientdata-cmc-forbidden');
    });

    it('[CH-AC04] rejects even with empty cmc object (any presence forbidden)', async () => {
      const { factory } = fakeErrors();
      const mw = createAccessCreateForgePreventionHook({ errors: factory });
      const err = await runMiddleware(mw, {}, {
        type: 'shared',
        permissions: [],
        clientData: { cmc: {} },
      }, {});
      assert.ok(err instanceof Error);
      assert.equal(err.details.id, 'cmc-clientdata-cmc-forbidden');
    });

    it('[CH-AC05] passthrough when params is null/undefined (defensive)', async () => {
      const { factory } = fakeErrors();
      const mw = createAccessCreateForgePreventionHook({ errors: factory });
      const err = await runMiddleware(mw, {}, null, {});
      assert.equal(err, undefined);
    });
  });

  describe('[CMCHOOK-RCH] reach children of a grant: the count before and the checks after a reach create', () => {
    const NOW = 1_800_000_000;
    const grant = (reach = true, id = 'grant-1') => ({
      id,
      type: 'app',
      clientData: { cmc: { role: 'counterparty', features: { reach }, counterparty: { username: 'clinic', host: 'pryv.example.com' }, scopeStreamId: ':_cmc:apps:x:a', appCode: 'x' } },
    });
    const child = (id, { expires = NOW + 300, via = 'grant-1', role = 'reach-child', created = NOW - 10 } = {}) =>
      ({ id, type: 'shared', expires, created, clientData: { cmc: { role, viaAccessId: via } } });
    const createParams = () => ({
      type: 'shared',
      name: 'cmc-reach--x',
      permissions: [{ streamId: 'notes', level: 'read' }],
      expireAfter: 300,
      clientData: { cmc: { role: 'reach-child', actor: { name: 'Care App' } } },
    });
    function fakeMall (accesses, { grantRow = grant(), failDelete = new Set(), failGet = false, failGetOne = false } = {}) {
      const deleted = [];
      const reads = [];
      return {
        deleted,
        reads,
        rows: accesses,
        accesses: {
          get: async () => { if (failGet) throw new Error('listing down'); return accesses; },
          getOne: async (_u, { id }) => { reads.push(id); if (failGetOne) throw new Error('grant read down'); return grantRow; },
          delete: async (_u, { id }) => {
            if (failDelete.has(id)) throw new Error('storage down');
            deleted.push(id);
            const i = accesses.findIndex((a) => a.id === id);
            if (i >= 0) accesses.splice(i, 1);
            return { id };
          },
          create: async () => ({}),
          update: async () => ({}),
        },
      };
    }
    const settings = (extra = {}) => () => ({ enabled: true, maxTtl: 7200, maxLivePerGrant: 2, ...extra });
    const ctx = (access = grant()) => ({ user: { id: 'u1' }, access });

    it('[RCAP1] at the cap the stamp is refused too-many; expired children are deleted and not counted; other grants\', member and unstamped accesses are not counted', async () => {
      {
        const { factory } = fakeErrors();
        const mall = fakeMall([child('c1'), child('c2')]);
        const err = await runMiddleware(createAccessCreateForgePreventionHook({ errors: factory, reach: settings(), mall, now: () => NOW }), ctx(), createParams(), {});
        assert.ok(err instanceof Error);
        assert.deepEqual(err.details, { id: 'cmc-reach-stamp-refused', reason: 'too-many' });
      }
      {
        const { factory } = fakeErrors();
        const mall = fakeMall([
          child('c1'),
          child('x1', { expires: NOW - 1 }), child('x2', { expires: NOW - 100 }), child('x3', { expires: NOW - 1 }),
          child('o1', { via: 'grant-2' }), child('o2', { via: 'grant-2' }),
          child('m1', { role: 'member-child' }), child('m2', { role: 'member-child' }),
          { id: 'plain', type: 'shared', expires: NOW + 300 },
        ], { failDelete: new Set(['x3']) });
        const params = createParams();
        const err = await runMiddleware(createAccessCreateForgePreventionHook({ errors: factory, reach: settings(), mall, now: () => NOW }), ctx(), params, {});
        assert.equal(err, undefined, String(err?.message));
        assert.deepEqual(mall.deleted.sort(), ['x1', 'x2'], 'the expired ones; a failed delete does not refuse');
        assert.equal(params.clientData.cmc.viaAccessId, 'grant-1');
      }
      // At most fifty expired children deleted per create.
      {
        const { factory } = fakeErrors();
        const many = Array.from({ length: 60 }, (_, i) => child('x' + i, { expires: NOW - 1 }));
        const mall = fakeMall(many);
        const err = await runMiddleware(createAccessCreateForgePreventionHook({ errors: factory, reach: settings(), mall, now: () => NOW }), ctx(), createParams(), {});
        assert.equal(err, undefined);
        assert.equal(mall.deleted.length, 50);
      }
    });

    it('[RCAP3] the count after the insert: of creates that all passed the first count, a child that sees more live children than the cap, itself included, is deleted and refused; the live count ends at or below the cap whatever the order of the checks', async () => {
      for (const order of [['n1', 'n2', 'n3', 'n4'], ['n4', 'n3', 'n2', 'n1'], ['n3', 'n1', 'n4', 'n2']]) {
        const { factory } = fakeErrors();
        const rows = [child('n1', { created: NOW - 4 }), child('n2', { created: NOW - 3 }), child('n4', { created: NOW - 2 }), child('n3', { created: NOW - 2 })];
        const mall = fakeMall(rows);
        const hook = createReachChildCreatedHook({ errors: factory, reach: settings(), mall, now: () => NOW });
        const refused = [];
        for (const id of order) {
          const result = { access: { ...child(id) } };
          const err = await runMiddleware(hook, ctx(), {}, result);
          if (err == null) continue;
          assert.deepEqual(err.details, { id: 'cmc-reach-stamp-refused', reason: 'too-many' }, order.join());
          assert.equal(result.access, undefined, 'no access answered');
          refused.push(id);
        }
        assert.deepEqual([...mall.deleted].sort(), [...refused].sort(), 'each refused child deleted');
        assert.ok(mall.rows.length <= 2, order.join() + ': ' + mall.rows.map((r) => r.id).join());
      }
    });

    it('[RCAP7] an earlier create inserted last: it sees the cap passed and goes, even though its `created` is the earlier one; the live count ends at the cap', async () => {
      // Cap 2, one live child. A and B both passed the first count, A's
      // `created` before B's; B inserts and is checked, then A.
      const { factory } = fakeErrors();
      const rows = [child('x', { created: NOW - 10 })];
      const mall = fakeMall(rows);
      const hook = createReachChildCreatedHook({ errors: factory, reach: settings(), mall, now: () => NOW });
      const b = child('b', { created: NOW - 3 });
      rows.push(b);
      assert.equal(await runMiddleware(hook, ctx(), {}, { access: { ...b } }), undefined, 'B kept');
      const a = child('a', { created: NOW - 5 });
      rows.push(a);
      const result = { access: { ...a } };
      const err = await runMiddleware(hook, ctx(), {}, result);
      assert.ok(err instanceof Error, 'A refused');
      assert.deepEqual(err.details, { id: 'cmc-reach-stamp-refused', reason: 'too-many' });
      assert.equal(result.access, undefined);
      assert.deepEqual(mall.deleted, ['a']);
      assert.deepEqual(mall.rows.map((r) => r.id), ['x', 'b']);
    });

    it('[RCFC1] the count before the insert cannot list the accesses: the create is refused with that error, never let through', async () => {
      const { factory } = fakeErrors();
      const mall = fakeMall([], { failGet: true });
      const params = createParams();
      const err = await runMiddleware(createAccessCreateForgePreventionHook({ errors: factory, reach: settings(), mall, now: () => NOW }), ctx(), params, {});
      assert.ok(err instanceof Error, 'refused');
      assert.equal(err.message, 'listing down');
    });

    it('[RCFC2] the check after the insert cannot read the grant, or cannot list the accesses: the error is answered, no access in the result, the new child deleted', async () => {
      for (const [label, opts] of [['grant read', { failGetOne: true }], ['listing', { failGet: true }]]) {
        const { factory } = fakeErrors();
        const mall = fakeMall([child('new')], opts);
        const result = { access: { ...child('new') } };
        const err = await runMiddleware(createReachChildCreatedHook({ errors: factory, reach: settings(), mall, logger: { error: () => {}, warn: () => {} }, now: () => NOW }), ctx(), {}, result);
        assert.ok(err instanceof Error, label);
        assert.equal(err.message, opts.failGetOne ? 'grant read down' : 'listing down', label);
        assert.equal(result.access, undefined, label);
        assert.deepEqual(mall.deleted, ['new'], label);
      }
    });

    it('[ROR1] the grant lost reach between the stamp and the insert: the child is deleted, the create answers cmc-reach-stamp-refused / reach-off, no access in the result; this core\'s switch off: disabled', async () => {
      for (const [label, mallOpts, reachSettings, reason] of [
        ['reach off', { grantRow: grant(false) }, settings(), 'reach-off'],
        ['switch off', {}, settings({ enabled: false }), 'disabled'],
      ]) {
        const { factory } = fakeErrors();
        const mall = fakeMall([child('new')], mallOpts);
        const result = { access: { ...child('new') } };
        const err = await runMiddleware(createReachChildCreatedHook({ errors: factory, reach: reachSettings, mall, now: () => NOW }), ctx(), {}, result);
        assert.ok(err instanceof Error, label);
        assert.deepEqual(err.details, { id: 'cmc-reach-stamp-refused', reason }, label);
        assert.equal(result.access, undefined, label);
        assert.deepEqual(mall.deleted, ['new'], label);
      }
    });

    it('[ROR2] the grant deleted meanwhile: the same; the grant still on: answered untouched; an access that is not a reach child is never re-read', async () => {
      {
        const { factory } = fakeErrors();
        const mall = fakeMall([child('new')], { grantRow: null });
        const result = { access: { ...child('new') } };
        const err = await runMiddleware(createReachChildCreatedHook({ errors: factory, reach: settings(), mall, now: () => NOW }), ctx(), {}, result);
        assert.deepEqual(err.details, { id: 'cmc-reach-stamp-refused', reason: 'reach-off' });
        assert.equal(result.access, undefined);
      }
      {
        const { factory } = fakeErrors();
        const mall = fakeMall([child('new')]);
        const result = { access: { ...child('new') } };
        const err = await runMiddleware(createReachChildCreatedHook({ errors: factory, reach: settings(), mall, now: () => NOW }), ctx(), {}, result);
        assert.equal(err, undefined);
        assert.equal(result.access.id, 'new');
        assert.deepEqual(mall.reads, ['grant-1']);
        assert.deepEqual(mall.deleted, []);
      }
      {
        const { factory } = fakeErrors();
        const mall = fakeMall([]);
        for (const access of [{ id: 'plain', type: 'shared' }, child('m', { role: 'member-child' })]) {
          const err = await runMiddleware(createReachChildCreatedHook({ errors: factory, reach: settings(), mall, now: () => NOW }), ctx(), {}, { access });
          assert.equal(err, undefined);
        }
        assert.deepEqual(mall.reads, []);
      }
    });

    it('[ROR4] the refused child cannot be deleted: the refusal is still answered and the failure logged with the access id', async () => {
      const { factory } = fakeErrors();
      const mall = fakeMall([child('new')], { grantRow: grant(false), failDelete: new Set(['new']) });
      const logged = [];
      const logger = { error: (msg, meta) => logged.push({ msg, meta }), warn: () => {} };
      const result = { access: { ...child('new') } };
      const err = await runMiddleware(createReachChildCreatedHook({ errors: factory, reach: settings(), mall, logger, now: () => NOW }), ctx(), {}, result);
      assert.deepEqual(err.details, { id: 'cmc-reach-stamp-refused', reason: 'reach-off' });
      assert.equal(result.access, undefined);
      assert.equal(logged.length, 1);
      assert.equal(logged[0].meta.accessId, 'new');
    });
  });

  describe('[CMCHOOK-AU] createAccessUpdateForgePreventionHook (H7)', () => {
    it('[CH-AU01] passes through when params.update has no clientData', async () => {
      const { factory } = fakeErrors();
      const mw = createAccessUpdateForgePreventionHook({ errors: factory });
      const err = await runMiddleware(mw, {}, { id: 'a1', update: { permissions: [] } }, {});
      assert.equal(err, undefined);
    });

    it('[CH-AU02] passes through when update.clientData has no cmc key', async () => {
      const { factory } = fakeErrors();
      const mw = createAccessUpdateForgePreventionHook({ errors: factory });
      const err = await runMiddleware(mw, {}, {
        id: 'a1',
        update: { clientData: { appStreamId: 'x' } },
      }, {});
      assert.equal(err, undefined);
    });

    it('[CH-AU03] rejects when update.clientData.cmc is set', async () => {
      const { factory } = fakeErrors();
      const mw = createAccessUpdateForgePreventionHook({ errors: factory });
      const err = await runMiddleware(mw, {}, {
        id: 'a1',
        update: { clientData: { cmc: { role: 'counterparty' } } },
      }, {});
      assert.ok(err instanceof Error);
      assert.equal(err.details.id, 'cmc-clientdata-cmc-forbidden');
    });

    it('[CH-AU04] passthrough when params or params.update absent (defensive)', async () => {
      const { factory } = fakeErrors();
      const mw = createAccessUpdateForgePreventionHook({ errors: factory });
      assert.equal(await runMiddleware(mw, {}, null, {}), undefined);
      assert.equal(await runMiddleware(mw, {}, { id: 'a1' }, {}), undefined);
    });
  });

  describe('[CMCH-FEAT] createCounterpartyFeatureGateHook', () => {
    const counterparty = (features) => ({
      clientData: { cmc: { role: 'counterparty', counterparty: { username: 'bob', host: 'x.pryv.me' }, features } },
    });
    const write = (type, access) => ({
      access,
      newEvent: { type, streamIds: [':_cmc:apps:my-app:study:chats:bob--x-pryv-me'], content: {} },
    });

    it('[CH07] a counterparty whose relationship has no chat cannot write a chat: 403 cmc-chat-disabled', async () => {
      const { factory, captured } = fakeErrors();
      const mw = createCounterpartyFeatureGateHook({ errors: factory });
      const err = await runMiddleware(mw, write('message/chat-cmc', counterparty({ chat: false, systemMessaging: true })), {}, {});
      assert.ok(err instanceof Error);
      assert.equal(err.cmcKind, 'forbidden');
      assert.equal(err.details.id, 'cmc-chat-disabled');
      assert.equal(captured.length, 1);
      // its system messages still pass
      assert.equal(await runMiddleware(mw, write('notification/alert-cmc', counterparty({ chat: false, systemMessaging: true })), {}, {}), undefined);
    });

    it('[CH08] a personal or app access writing a chat passes', async () => {
      const { factory, captured } = fakeErrors();
      const mw = createCounterpartyFeatureGateHook({ errors: factory });
      for (const access of [{}, { clientData: {} }, { clientData: { cmc: { role: 'data-grant', features: { chat: false } } } }, undefined]) {
        assert.equal(await runMiddleware(mw, write('message/chat-cmc', access), {}, {}), undefined, JSON.stringify(access));
      }
      assert.equal(await runMiddleware(mw, {}, {}, {}), undefined, 'no event');
      assert.equal(captured.length, 0);
    });

    it('[CH09] a counterparty whose relationship recorded no features passes', async () => {
      const { factory, captured } = fakeErrors();
      const mw = createCounterpartyFeatureGateHook({ errors: factory });
      for (const features of [null, undefined, {}, { chat: true }]) {
        assert.equal(await runMiddleware(mw, write('message/chat-cmc', counterparty(features)), {}, {}), undefined, JSON.stringify(features));
      }
      assert.equal(captured.length, 0);
    });

    it('[CH10] without system messaging, alerts and acks are refused, scope requests and updates pass', async () => {
      const { factory } = fakeErrors();
      const mw = createCounterpartyFeatureGateHook({ errors: factory });
      const access = counterparty({ chat: true, systemMessaging: false });
      for (const type of ['notification/alert-cmc', 'notification/ack-cmc']) {
        const err = await runMiddleware(mw, write(type, access), {}, {});
        assert.equal(err?.cmcKind, 'forbidden', type);
        assert.equal(err.details.id, 'cmc-system-messaging-disabled');
      }
      for (const type of ['consent/scope-update-cmc', 'consent/scope-request-cmc', 'message/chat-cmc']) {
        assert.equal(await runMiddleware(mw, write(type, access), {}, {}), undefined, type);
      }
    });

    it('[CH11] on events.update the merged event decides: editing a chat or retyping to one is refused, other updates pass', async () => {
      const { factory } = fakeErrors();
      const mw = createCounterpartyFeatureGateHook({ errors: factory });
      const access = counterparty({ chat: false, systemMessaging: true });
      // the update context after the prerequisites: oldEvent as stored, newEvent merged
      const update = (oldType, newType) => ({
        access,
        oldEvent: { type: oldType, streamIds: [':_cmc:apps:my-app:study:chats:bob--x-pryv-me'], content: 'x' },
        newEvent: { type: newType, streamIds: [':_cmc:apps:my-app:study:chats:bob--x-pryv-me'], content: 'y' },
      });
      for (const [oldType, newType] of [['message/chat-cmc', 'message/chat-cmc'], ['note/txt', 'message/chat-cmc']]) {
        const err = await runMiddleware(mw, update(oldType, newType), {}, {});
        assert.equal(err?.details?.id, 'cmc-chat-disabled', oldType + ' -> ' + newType);
      }
      assert.equal(await runMiddleware(mw, update('note/txt', 'note/txt'), {}, {}), undefined);
      assert.equal(await runMiddleware(mw, update('message/chat-cmc', 'note/txt'), {}, {}), undefined);
    });
  });

  describe('[CMCH-DEL] createEventDeleteGuardHook', () => {
    const app = { isPersonal: () => false, clientData: {} };
    const personal = { isPersonal: () => true };

    it('[CHD1] an app or shared access may not delete a member record nor an inbox or internal event; the owner may, internal events aside; other events pass', async () => {
      const { factory } = fakeErrors();
      const mw = createEventDeleteGuardHook({ errors: factory });
      for (const oldEvent of [
        { streamIds: [':_cmc:apps:practice:team-a'], type: 'consent/member-revoke-cmc' },
        { streamIds: [':_cmc:apps:practice:team-a'], type: 'consent/member-access-cmc' },
        { streamIds: [':_cmc:inbox'], type: 'consent/accept-cmc' },
      ]) {
        const err = await runMiddleware(mw, { access: app, oldEvent }, {}, {});
        assert.equal(err?.details?.id, 'cmc-protected-event-write', JSON.stringify(oldEvent));
        assert.equal(await runMiddleware(mw, { access: personal, oldEvent }, {}, {}), undefined);
      }
      assert.equal(await runMiddleware(mw, { access: app, oldEvent: { streamIds: [':_cmc:apps:practice:team-a'], type: 'consent/request-cmc' } }, {}, {}), undefined);
      assert.equal(await runMiddleware(mw, { access: app, oldEvent: { streamIds: ['data'], type: 'note/txt' } }, {}, {}), undefined);
      assert.equal(await runMiddleware(mw, { access: app }, {}, {}), undefined, 'no stored event: nothing to judge');
    });

    it('[CHD2] no token deletes an event under the internal subtree, a personal one included (the retry queue, the member ledger, an offer, a response; a :local: alias too)', async () => {
      const { factory } = fakeErrors();
      const mw = createEventDeleteGuardHook({ errors: factory });
      for (const access of [personal, app]) {
        for (const oldEvent of [
          { streamIds: [':_cmc:_internal:retries'], type: 'cmc-internal/retry-cmc' },
          { streamIds: [':_cmc:_internal:members'], type: 'cmc-internal/member-cmc' },
          { streamIds: [':local::_cmc:_internal:members'], type: 'cmc-internal/member-cmc' },
          { streamIds: [':_cmc:_internal:offer:cap-1'], type: 'consent/request-cmc' },
          { streamIds: [':_cmc:_internal:responses:cap-1'], type: 'consent/accept-cmc' },
        ]) {
          const err = await runMiddleware(mw, { access, oldEvent }, {}, {});
          assert.equal(err?.cmcKind, 'forbidden', JSON.stringify(oldEvent));
          assert.equal(err?.details?.id, 'cmc-protected-event-write', JSON.stringify(oldEvent));
        }
      }
      assert.equal(await runMiddleware(mw, { access: personal, oldEvent: { streamIds: ['data'], type: 'note/txt' } }, {}, {}), undefined);
    });
  });

  describe('[CMCH-UPD] createEventUpdateGuardHook', () => {
    const app = { isPersonal: () => false, clientData: {} };
    const personal = { isPersonal: () => true };
    const ctx = (access, oldEvent, newEvent) => ({ access, oldEvent, newEvent });

    it('[CHU1] refuses an app update touching the inbox or the internal subtree, in or out', async () => {
      const { factory } = fakeErrors();
      const mw = createEventUpdateGuardHook({ errors: factory });
      for (const [from, to] of [
        [['data'], [':_cmc:inbox']],
        [[':_cmc:inbox'], [':_cmc:inbox']],
        [[':_cmc:_internal:responses:x'], ['data']]
      ]) {
        const err = await runMiddleware(mw, ctx(app, { streamIds: from, type: 'note/txt' }, { streamIds: to, type: 'note/txt' }), {}, {});
        assert.ok(err instanceof Error, JSON.stringify([from, to]));
        assert.equal(err.cmcKind, 'forbidden');
        assert.equal(err.details.id, 'cmc-protected-event-write');
      }
      // The internal subtree, whatever the token: nothing is moved in or out.
      for (const [from, to] of [
        [['data'], [':_cmc:_internal:retries']],
        [['data'], ['data', ':local::_cmc:_internal:members']],
        [[':_cmc:_internal:retries'], ['data']],
        [[':_cmc:_internal:offer:x'], ['data']],
      ]) {
        const err = await runMiddleware(mw, ctx(personal, { streamIds: from, type: 'note/txt' }, { streamIds: to, type: 'cmc-internal/retry-cmc' }), {}, {});
        assert.equal(err?.details?.id, 'cmc-protected-event-write', JSON.stringify([from, to]));
      }
    });

    it('[CHU2] refuses an app retyping to or from a CMC type; personal accesses pass through', async () => {
      const { factory } = fakeErrors();
      const mw = createEventUpdateGuardHook({ errors: factory });
      const err = await runMiddleware(mw, ctx(app, { streamIds: ['data'], type: 'note/txt' }, { streamIds: ['data'], type: 'consent/request-cmc' }), {}, {});
      assert.equal(err?.details?.id, 'cmc-protected-event-write');
      const back = await runMiddleware(mw, ctx(app, { streamIds: ['data'], type: 'message/chat-cmc' }, { streamIds: ['data'], type: 'note/txt' }), {}, {});
      assert.equal(back?.details?.id, 'cmc-protected-event-write');
      const content = { to: null, request: { title: { en: 'T' }, description: { en: 'D' }, consent: { en: 'C' }, permissions: [{ streamId: 'data', level: 'read' }] } };
      const own = await runMiddleware(mw, ctx(personal, { streamIds: ['data'], type: 'note/txt' }, { streamIds: [':_cmc:apps:my-app'], type: 'consent/request-cmc', content }), {}, {});
      assert.equal(own, undefined);
    });

    it('[CHU4] a group account\'s member records are updated by the owner only', async () => {
      const { factory } = fakeErrors();
      const mw = createEventUpdateGuardHook({ errors: factory });
      for (const type of ['consent/member-revoke-cmc', 'consent/member-access-cmc']) {
        const err = await runMiddleware(mw, ctx(app, { streamIds: [':_cmc:apps:practice:team-a'], type }, { streamIds: [':_cmc:apps:practice:team-a'], type, content: { x: 1 } }), {}, {});
        assert.equal(err?.details?.id, 'cmc-protected-event-write', type);
        assert.equal(err?.details?.eventType, type);
        const own = await runMiddleware(mw, ctx(personal, { streamIds: [':_cmc:apps:practice:team-a'], type, content: { x: 1 } }, { streamIds: [':_cmc:apps:practice:team-a'], type, content: { x: 1 }, description: 'owner note' }), {}, {});
        assert.equal(own, undefined, 'the owner may');
      }
    });

    it('[CHU3] re-stamps content.from for a counterparty and validates CMC content', async () => {
      const { factory } = fakeErrors();
      const mw = createEventUpdateGuardHook({ errors: factory });
      const counterparty = { id: 'acc-bob', isPersonal: () => false, clientData: { cmc: { role: 'counterparty', counterparty: { username: 'bob', host: 'x.pryv.me' } } } };
      const chat = ':_cmc:apps:my-app:chats:bob--x-pryv-me';
      // Its own delivered message (a counterparty changes only what it wrote).
      const context = ctx(counterparty, { streamIds: [chat], type: 'message/chat-cmc', createdBy: 'acc-bob' },
        { streamIds: [chat], type: 'message/chat-cmc', content: { content: 'edited', from: { username: 'eve', host: 'evil.example' } } });
      assert.equal(await runMiddleware(mw, context, {}, {}), undefined);
      assert.deepEqual(context.newEvent.content.from, { username: 'bob', host: 'x.pryv.me' });
      const invalid = await runMiddleware(mw, ctx(app, { streamIds: [':_cmc:apps:my-app'], type: 'consent/request-cmc' },
        { streamIds: [':_cmc:apps:my-app'], type: 'consent/request-cmc', content: { to: 42 } }), {}, {});
      assert.equal(invalid?.details?.id, 'cmc-invalid-event-content');
    });

    it('[CMUV1] a personal update is validated as its create would be when it changes the content, type or streams; not otherwise', async () => {
      const { factory } = fakeErrors();
      const mw = createEventUpdateGuardHook({ errors: factory });
      const offer = (permissions) => ({ to: null, request: { title: { en: 'T' }, description: { en: 'D' }, consent: { en: 'C' }, permissions } });
      const valid = offer([{ streamId: 'data', level: 'read' }]);
      const typo = offer([{ streamId: 'data', level: 'read' }, { feature: 'webhook', setting: 'forbidden' }]);
      const apps = [':_cmc:apps:my-app'];
      const type = 'consent/request-cmc';
      const added = await runMiddleware(mw, ctx(personal, { streamIds: apps, type, content: valid }, { streamIds: apps, type, content: typo }), {}, {});
      assert.equal(added?.details?.id, 'cmc-invalid-event-content', 'content changed: strict');
      const broken = await runMiddleware(mw, ctx(personal, { streamIds: apps, type, content: valid }, { streamIds: apps, type, content: { to: 42 } }), {}, {});
      assert.equal(broken?.details?.id, 'cmc-invalid-event-content', 'content changed: the whole schema');
      const moved = await runMiddleware(mw, ctx(personal, { streamIds: ['data'], type, content: typo }, { streamIds: apps, type, content: typo }), {}, {});
      assert.equal(moved?.details?.id, 'cmc-invalid-event-content', 'streams changed');
      const untouched = await runMiddleware(mw, ctx(personal, { streamIds: apps, type, content: typo }, { streamIds: [...apps], type, content: structuredClone(typo), description: 'x', trashed: true }), {}, {});
      assert.equal(untouched, undefined, 'stored content the update does not change is not judged');
      const delivered = await runMiddleware(mw, ctx(personal, { streamIds: [':_cmc:inbox'], type, content: valid }, { streamIds: [':_cmc:inbox'], type, content: typo }), {}, {});
      assert.equal(delivered, undefined, 'an inbox record is judged as a peer delivery');
    });
  });

  describe('[CMCH-INT] createInternalWriteGuardHook', () => {
    it('[CHI1] only the capability access writes into its own responses stream; no other token writes in the subtree, a personal one included', async () => {
      const { factory } = fakeErrors();
      const mw = createInternalWriteGuardHook({ errors: factory });
      const write = (access, streamIds) => ({ access, newEvent: { streamIds, type: 'note/txt' } });
      const capability = { isPersonal: () => false, clientData: { cmc: { capabilityId: 'cap1' } } };
      const app = { isPersonal: () => false, clientData: {} };
      assert.equal(await runMiddleware(mw, write(capability, [':_cmc:_internal:responses:cap1']), {}, {}), undefined);
      for (const [access, streamIds] of [
        [capability, [':_cmc:_internal:responses:cap2']],
        [capability, [':_cmc:_internal:retries']],
        [app, [':_cmc:_internal:responses:cap1']]
      ]) {
        const err = await runMiddleware(mw, write(access, streamIds), {}, {});
        assert.equal(err?.details?.id, 'cmc-protected-event-write', JSON.stringify(streamIds));
      }
      const personal = { isPersonal: () => true };
      for (const id of [':_cmc:_internal', ':_cmc:_internal:retries', ':_cmc:_internal:members', ':_cmc:_internal:responses:cap1', ':local::_cmc:_internal:retries']) {
        assert.equal((await runMiddleware(mw, write(personal, ['data', id]), {}, {}))?.details?.id, 'cmc-protected-event-write', id);
      }
      assert.equal(await runMiddleware(mw, write(personal, [':_cmc:apps:my-app']), {}, {}), undefined);
      assert.equal(await runMiddleware(mw, write(app, [':_cmc:inbox']), {}, {}), undefined);
    });
  });
});
