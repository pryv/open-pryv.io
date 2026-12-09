/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * CMC plugin — handleInvalidateLink (capability lifecycle).
 *
 * [CMCIL] covers the requester-side `consent/invalidate-link-cmc`
 * handler: open-link state flip + idempotency + single-use withdrawal of an
 * open link (consumed: no-op) + missing/unknown capabilityId surfaces.
 */

const assert = require('node:assert/strict');
const { fakeUpdateWithMerge } = require('./_fake-assertions.cjs');
const { mintCapability, markCapabilityConsumed } = require('../src/capability.ts');
const { handleInvalidateLink } = require('../src/handleInvalidateLink.ts');

function fakeMall () {
  const calls = { streamsCreated: [], eventsCreated: [], accessesCreated: [], accessesUpdated: [] };
  const accessesById = new Map();
  let nextAccessIdx = 0;
  return {
    calls,
    accessesById,
    streams: {
      async create (userId, params) {
        calls.streamsCreated.push({ userId, ...params });
        return { id: params.id };
      },
    },
    events: {
      async updateWithMerge (...a) { return fakeUpdateWithMerge(this, ...a); },
      async create (userId, params) {
        calls.eventsCreated.push({ userId, ...params });
        return { event: { id: 'evt-' + calls.eventsCreated.length, ...params } };
      },
      // The server-written offer copies, by stream (the scope check reads
      // the copy in the capability's own internal stream first).
      async get (userId, params) {
        const any = params?.streams?.[0]?.any ?? [];
        return calls.eventsCreated.filter((e) => (e.streamIds ?? []).some((s) => any.includes(s)));
      },
      // The invite triggers, by id, on their app streams (the scope check
      // reads the invite the capability names).
      async getOne (userId, id) {
        if (id === OPEN_LINK_TRIGGER.id) return { ...OPEN_LINK_TRIGGER, streamIds: [APP_STREAM + ':study-1'] };
        if (id === SINGLE_USE_TRIGGER.id) return { ...SINGLE_USE_TRIGGER, streamIds: [APP_STREAM + ':study-1'] };
        return null;
      },
    },
    accesses: {
      async create (userId, params) {
        const id = 'acc-' + (++nextAccessIdx);
        const access = {
          id,
          token: 'tok-' + id,
          apiEndpoint: 'https://tok-' + id + '@example.com/',
          ...params,
        };
        accessesById.set(id, access);
        calls.accessesCreated.push({ userId, ...params, id });
        return access;
      },
      async get (_userId, _params) {
        return Array.from(accessesById.values());
      },
      async update (_userId, params) {
        const existing = accessesById.get(params.id);
        if (existing == null) throw new Error('no access ' + params.id);
        const updated = { ...existing, ...(params.update || {}) };
        accessesById.set(params.id, updated);
        calls.accessesUpdated.push({ id: params.id, update: params.update });
        return updated;
      },
    },
  };
}

const APP_STREAM = ':_cmc:apps:my-app';

const OPEN_LINK_TRIGGER = {
  id: 'evt-trigger-il-ol',
  type: 'consent/request-cmc',
  streamIds: [APP_STREAM + ':study-1'],
  content: {
    to: null,
    capabilityRequested: true,
    capability: { mode: 'open-link' },
    request: {
      title: { en: 't' },
      description: { en: 'd' },
      consent: { en: 'c' },
      permissions: [{ streamId: 's', level: 'read' }],
    },
  },
};

const SINGLE_USE_TRIGGER = {
  id: 'evt-trigger-il-su',
  type: 'consent/request-cmc',
  content: {
    to: null,
    capabilityRequested: true,
    request: {
      title: { en: 't' },
      description: { en: 'd' },
      consent: { en: 'c' },
      permissions: [{ streamId: 's', level: 'read' }],
    },
  },
};

describe('[CMCIL] cmc/handleInvalidateLink', () => {
  it('[CMCIL-A] happy path: open-link capability invalidated → state=invalidated', async () => {
    const mall = fakeMall();
    const r = await mintCapability({
      requesterIdentity: { username: 'requester1', host: 'example.com' },
      userId: 'u1',
      triggerEvent: OPEN_LINK_TRIGGER,
      deps: { mall, idGen: () => 'cap-il-a', now: () => 1000 },
    });
    const result = await handleInvalidateLink({
      userId: 'u1',
      triggerEvent: {
        id: 'evt-il-a',
        type: 'consent/invalidate-link-cmc',
        streamIds: [':_cmc:apps:my-app'],
        content: { capabilityId: 'cap-il-a' },
      },
      deps: { mall },
    });
    assert.equal(result.ok, true);
    assert.equal(result.eventType, 'consent/invalidate-link-cmc');
    assert.equal(result.capabilityId, 'cap-il-a');
    const acc = mall.accessesById.get(r.accessId);
    assert.equal(acc.clientData.cmc.capability.state, 'invalidated');
  });

  it('[CMCIL-B] capability not found → returns cmc-capability-access-not-found', async () => {
    const mall = fakeMall();
    const result = await handleInvalidateLink({
      userId: 'u1',
      triggerEvent: {
        id: 'evt-il-b',
        type: 'consent/invalidate-link-cmc',
        streamIds: [':_cmc:apps:my-app'],
        content: { capabilityId: 'never-existed' },
      },
      deps: { mall },
    });
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'cmc-capability-access-not-found');
  });

  it('[ZKIL1] a capability access deleted between the read and the flip: cmc-capability-access-not-found; another flip failure: cmc-invalidate-link-failed', async () => {
    const { CmcErrorIds } = require('../src/errorIds.ts');
    for (const [failure, expected] of [['gone', CmcErrorIds.CAPABILITY_ACCESS_NOT_FOUND], ['no-update', CmcErrorIds.INVALIDATE_LINK_FAILED]]) {
      const mall = fakeMall();
      await mintCapability({
        requesterIdentity: { username: 'requester1', host: 'example.com' },
        userId: 'u1',
        triggerEvent: OPEN_LINK_TRIGGER,
        deps: { mall, idGen: () => 'cap-zk', now: () => 1000 },
      });
      if (failure === 'gone') {
        // The first read finds it, the flip's own read does not.
        const get = mall.accesses.get;
        let reads = 0;
        mall.accesses.get = async (...a) => (++reads === 1 ? get(...a) : []);
      } else {
        delete mall.accesses.update;
      }
      const result = await handleInvalidateLink({
        userId: 'u1',
        triggerEvent: { id: 'evt-zk', type: 'consent/invalidate-link-cmc', streamIds: [APP_STREAM], content: { capabilityId: 'cap-zk' } },
        deps: { mall },
      });
      assert.equal(result.ok, false, failure);
      assert.equal(result.reason, expected, failure + ': ' + JSON.stringify(result));
      assert.ok(result.reason.startsWith('cmc-'), failure);
    }
  });

  it('[ZRVIL1] a capability access deleted during the flip (the update refused with unknown-resource): cmc-capability-access-not-found; another update error is thrown to the dispatch', async () => {
    const { CmcErrorIds } = require('../src/errorIds.ts');
    for (const [error, expected] of [[Object.assign(new Error('no access to update'), { id: 'unknown-resource', name: 'AccessGoneError' }), 'not-found'], [new Error('storage down'), 'throws']]) {
      const mall = fakeMall();
      await mintCapability({
        requesterIdentity: { username: 'requester1', host: 'example.com' },
        userId: 'u1',
        triggerEvent: OPEN_LINK_TRIGGER,
        deps: { mall, idGen: () => 'cap-zrv', now: () => 1000 },
      });
      mall.accesses.update = async () => { throw error; };
      const run = () => handleInvalidateLink({
        userId: 'u1',
        triggerEvent: { id: 'evt-zrv', type: 'consent/invalidate-link-cmc', streamIds: [APP_STREAM], content: { capabilityId: 'cap-zrv' } },
        deps: { mall },
      });
      if (expected === 'throws') {
        await assert.rejects(run, /storage down/);
        continue;
      }
      const result = await run();
      assert.equal(result.ok, false);
      assert.equal(result.reason, CmcErrorIds.CAPABILITY_ACCESS_NOT_FOUND, JSON.stringify(result));
      assert.deepEqual(result.detail, { capabilityId: 'cap-zrv' });
    }
  });

  it('[CMCIL-C] an open single-use capability is withdrawn: state=invalidated, the invite marked invalidated, the access kept', async () => {
    const mall = fakeMall();
    const invite = { ...SINGLE_USE_TRIGGER, streamIds: [APP_STREAM + ':study-1'], content: { ...SINGLE_USE_TRIGGER.content, status: 'delivered' } };
    mall.events.getOne = async (userId, id) => (id === invite.id ? invite : null);
    mall.events.update = async (userId, event) => { Object.assign(invite, event); return event; };
    const r = await mintCapability({
      requesterIdentity: { username: 'requester1', host: 'example.com' },
      userId: 'u1',
      triggerEvent: SINGLE_USE_TRIGGER,
      deps: { mall, idGen: () => 'cap-il-c', now: () => 1000 },
    });
    const result = await handleInvalidateLink({
      userId: 'u1',
      triggerEvent: {
        id: 'evt-il-c',
        type: 'consent/invalidate-link-cmc',
        streamIds: [':_cmc:apps:my-app'],
        content: { capabilityId: 'cap-il-c', reason: { en: 'sent to the wrong person' } },
      },
      deps: { mall },
    });
    assert.equal(result.ok, true);
    assert.equal(result.capabilityId, 'cap-il-c');
    assert.equal('alreadyConsumed' in result, false);
    const acc = mall.accessesById.get(r.accessId);
    assert.equal(acc.clientData.cmc.capability.mode, 'single-use');
    assert.equal(acc.clientData.cmc.capability.state, 'invalidated');
    assert.deepEqual(acc.permissions, [
      { streamId: ':_cmc:_internal:offer:cap-il-c', level: 'read' },
      { streamId: ':_cmc:_internal:responses:cap-il-c', level: 'create-only' },
    ], 'the access is kept as minted, for the typed refusal of a later accept');
    assert.equal(invite.content.status, 'invalidated');
    assert.equal(typeof invite.content.invalidatedAt, 'number');
    assert.deepEqual(invite.content.reason, { en: 'sent to the wrong person' });
    // Idempotent: a second withdrawal is an ok no-op.
    const again = await handleInvalidateLink({
      userId: 'u1',
      triggerEvent: { id: 'evt-il-c2', type: 'consent/invalidate-link-cmc', streamIds: [':_cmc:apps:my-app'], content: { capabilityId: 'cap-il-c' } },
      deps: { mall },
    });
    assert.equal(again.ok, true);
    assert.equal(mall.accessesById.get(r.accessId).clientData.cmc.capability.state, 'invalidated');
  });

  it('[CMCIL-C2] a consumed single-use capability (accepted) → { ok:true, alreadyConsumed:true }, nothing written', async () => {
    const mall = fakeMall();
    const r = await mintCapability({
      requesterIdentity: { username: 'requester1', host: 'example.com' },
      userId: 'u1',
      triggerEvent: SINGLE_USE_TRIGGER,
      deps: { mall, idGen: () => 'cap-il-c2', now: () => 1000 },
    });
    await markCapabilityConsumed({ userId: 'u1', capabilityId: 'cap-il-c2', deps: { mall } });
    const updatesBefore = mall.calls.accessesUpdated.length;
    const result = await handleInvalidateLink({
      userId: 'u1',
      triggerEvent: {
        id: 'evt-il-c2',
        type: 'consent/invalidate-link-cmc',
        streamIds: [':_cmc:apps:my-app'],
        content: { capabilityId: 'cap-il-c2' },
      },
      deps: { mall },
    });
    assert.equal(result.ok, true);
    assert.equal(result.alreadyConsumed, true);
    assert.equal(mall.calls.accessesUpdated.length, updatesBefore);
    assert.equal(mall.accessesById.get(r.accessId).clientData.cmc.capability.state, 'consumed');
  });

  it('[CMCIL-D] missing capabilityId → returns cmc-handler-missing-capability-id', async () => {
    const mall = fakeMall();
    const result = await handleInvalidateLink({
      userId: 'u1',
      triggerEvent: {
        id: 'evt-il-d',
        type: 'consent/invalidate-link-cmc',
        streamIds: [':_cmc:apps:my-app'],
        content: {},
      },
      deps: { mall },
    });
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'cmc-handler-missing-capability-id');
  });

  function withInvite (mall, triggerId, opts = {}) {
    const invite = { id: triggerId, type: 'consent/request-cmc', streamIds: [APP_STREAM + ':study-1'], content: { status: 'delivered', capability: { mode: 'open-link' } } };
    mall.events.getOne = async (userId, id) => (id === invite.id ? invite : null);
    mall.events.update = async (userId, event) => {
      if (opts.throws) throw new Error('storage down');
      Object.assign(invite, event);
      return event;
    };
    return invite;
  }

  it('[CMCIL-E] open-link: the invite trigger is marked invalidated with the reason', async () => {
    const mall = fakeMall();
    const invite = withInvite(mall, OPEN_LINK_TRIGGER.id);
    await mintCapability({
      requesterIdentity: { username: 'requester1', host: 'example.com' },
      userId: 'u1',
      triggerEvent: OPEN_LINK_TRIGGER,
      deps: { mall, idGen: () => 'cap-il-e', now: () => 1000 },
    });
    const result = await handleInvalidateLink({
      userId: 'u1',
      triggerEvent: {
        id: 'evt-il-e',
        type: 'consent/invalidate-link-cmc',
        streamIds: [':_cmc:apps:my-app'],
        content: { capabilityId: 'cap-il-e', reason: { en: 'study closed' } },
      },
      deps: { mall },
    });
    assert.equal(result.ok, true);
    assert.equal(invite.content.status, 'invalidated');
    assert.equal(typeof invite.content.invalidatedAt, 'number');
    assert.deepEqual(invite.content.reason, { en: 'study closed' });
  });

  it('[CMCIL-F] a failing invite write does not fail the invalidation', async () => {
    const mall = fakeMall();
    withInvite(mall, OPEN_LINK_TRIGGER.id, { throws: true });
    const r = await mintCapability({
      requesterIdentity: { username: 'requester1', host: 'example.com' },
      userId: 'u1',
      triggerEvent: OPEN_LINK_TRIGGER,
      deps: { mall, idGen: () => 'cap-il-f', now: () => 1000 },
    });
    const result = await handleInvalidateLink({
      userId: 'u1',
      triggerEvent: {
        id: 'evt-il-f',
        type: 'consent/invalidate-link-cmc',
        streamIds: [':_cmc:apps:my-app'],
        content: { capabilityId: 'cap-il-f' },
      },
      deps: { mall, logger: { warn: () => {}, debug: () => {} } },
    });
    assert.equal(result.ok, true);
    assert.equal(mall.accessesById.get(r.accessId).clientData.cmc.capability.state, 'invalidated');
  });

  it('[CMCIL-G] the trigger must be written on the invite\'s app scope (or an ancestor): another scope, or an invite that cannot be read, is refused and the link stays open', async () => {
    const mall = fakeMall();
    const r = await mintCapability({
      requesterIdentity: { username: 'requester1', host: 'example.com' },
      userId: 'u1',
      triggerEvent: OPEN_LINK_TRIGGER,
      deps: { mall, idGen: () => 'cap-il-g', now: () => 1000 },
    });
    const at = (streamIds) => handleInvalidateLink({
      userId: 'u1',
      triggerEvent: { id: 'evt-il-g', type: 'consent/invalidate-link-cmc', streamIds, content: { capabilityId: 'cap-il-g' } },
      deps: { mall },
    });
    let result = await at([':_cmc:apps:other-app']);
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'cmc-invalidate-link-scope-mismatch');
    result = await at([':_cmc:apps:my-app:study-2']);
    assert.equal(result.reason, 'cmc-invalidate-link-scope-mismatch', 'a sibling scope is another scope');
    result = await at([':_cmc:inbox']);
    assert.equal(result.reason, 'cmc-invalidate-link-scope-mismatch', 'no app scope at all');
    assert.equal(mall.accessesById.get(r.accessId).clientData.cmc.capability.state, 'open');
    mall.events.getOne = async () => null;
    result = await at([':_cmc:apps:my-app:study-1']);
    assert.equal(result.ok, true, 'the invite is gone (a member deleted it): the server-written offer copy still names the scope');
    assert.equal(mall.accessesById.get(r.accessId).clientData.cmc.capability.state, 'invalidated');
  });

  it('[CMCIL-H] a capability minted before the offer copy carried its origin falls back to the invite; neither readable is refused', async () => {
    const mall = fakeMall();
    const r = await mintCapability({
      requesterIdentity: { username: 'requester1', host: 'example.com' },
      userId: 'u1',
      triggerEvent: { ...OPEN_LINK_TRIGGER, streamIds: undefined },
      deps: { mall, idGen: () => 'cap-il-h', now: () => 1000 },
    });
    const at = (streamIds) => handleInvalidateLink({
      userId: 'u1',
      triggerEvent: { id: 'evt-il-h', type: 'consent/invalidate-link-cmc', streamIds, content: { capabilityId: 'cap-il-h' } },
      deps: { mall },
    });
    let result = await at([':_cmc:apps:my-app']);
    assert.equal(result.ok, true, 'judged from the invite, which the fake serves on its stream');
    assert.equal(mall.accessesById.get(r.accessId).clientData.cmc.capability.state, 'invalidated');
    const r2 = await mintCapability({
      requesterIdentity: { username: 'requester1', host: 'example.com' },
      userId: 'u1',
      triggerEvent: { ...OPEN_LINK_TRIGGER, id: 'evt-trigger-il-h2', streamIds: undefined },
      deps: { mall, idGen: () => 'cap-il-h2', now: () => 1000 },
    });
    mall.events.getOne = async () => null;
    result = await handleInvalidateLink({
      userId: 'u1',
      triggerEvent: { id: 'evt-il-h2', type: 'consent/invalidate-link-cmc', streamIds: [':_cmc:apps:my-app'], content: { capabilityId: 'cap-il-h2' } },
      deps: { mall },
    });
    assert.equal(result.reason, 'cmc-invalidate-link-scope-mismatch', 'neither the copy nor the invite says where the invite lives');
    assert.equal(mall.accessesById.get(r2.accessId).clientData.cmc.capability.state, 'open');
  });
});
