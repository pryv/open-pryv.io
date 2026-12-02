/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * CMC plugin: a reserved parent removed after the per-process memo of the
 * reserved tree was set is recreated by the next create under it (no
 * restart), once, and the normal case reads nothing.
 */

import assert from 'node:assert/strict';
import { factory as errorsFactory } from 'errors';
import {
  ensureReservedParentsOnce,
  createUnderReservedParent,
  recreateReservedParents,
  reservedStreamRecovery,
  missingReservedParent,
  isReservedTreeStreamId,
  _resetEnsuredUsersMemo,
  _isEnsured,
} from '../src/reservedParents.ts';
import { createAccessProvisionAppScopeHook, createEnsureAcceptScopeHook } from '../src/hooks.ts';
import { provisionAnchorStreams } from '../src/anchorStreams.ts';
import { ensureLedgerStream } from '../src/memberLedger.ts';
import { mintCapability } from '../src/capability.ts';
import * as C from '../src/constants.ts';

const RESERVED = [':_cmc:', ':_cmc:inbox', ':_cmc:apps', ':_cmc:_internal', ':_cmc:_internal:retries', ':_cmc:_internal:members'];

/**
 * A mall holding stream ids in memory, refusing an absent parent the way the
 * real mall does (the errors factory's `unknown-referenced-resource`, with
 * `data.parentId`) and a taken id with `item-already-exists`.
 */
function memoryMall (initial = RESERVED) {
  const ids = new Set(initial);
  const calls = { creates: [], probes: 0 };
  const streams = {
    async create (_userId, params) {
      calls.creates.push(params.id);
      if (params.parentId != null && !ids.has(params.parentId)) {
        throw errorsFactory.unknownReferencedResource('stream', 'parentId', params.parentId);
      }
      if (ids.has(params.id)) throw errorsFactory.itemAlreadyExists('stream', { id: params.id });
      ids.add(params.id);
      return { id: params.id };
    },
    async getOneWithNoChildren (_userId, id) {
      calls.probes++;
      return ids.has(id) ? { id } : null;
    },
  };
  return { ids, calls, streams };
}

function removeSubtree (mall, rootId) {
  for (const id of [...mall.ids]) {
    if (id === rootId || id.startsWith(rootId + ':')) mall.ids.delete(id);
  }
}

function runMiddleware (mw, context, params, result) {
  return new Promise((resolve) => { mw(context, params, result, resolve); });
}

describe('[CMRPA] cmc/reservedParents', () => {
  beforeEach(() => { _resetEnsuredUsersMemo(); });

  it('[CMRP1] names a missing reserved parent from the mall refusal, and nothing else', () => {
    assert.equal(missingReservedParent(errorsFactory.unknownReferencedResource('stream', 'parentId', ':_cmc:apps')), ':_cmc:apps');
    assert.equal(missingReservedParent(errorsFactory.unknownReferencedResource('stream', 'parentId', ':local::_cmc:_internal')), ':_cmc:_internal');
    // A user stream under `:_cmc:apps`, another error, another field: not ours.
    assert.equal(missingReservedParent(errorsFactory.unknownReferencedResource('stream', 'parentId', ':_cmc:apps:my-app')), null);
    assert.equal(missingReservedParent(errorsFactory.unknownReferencedResource('stream', 'streamIds', [':_cmc:apps'])), null);
    assert.equal(missingReservedParent(errorsFactory.itemAlreadyExists('stream', { id: ':_cmc:apps' })), null);
    assert.equal(missingReservedParent(new Error('boom')), null);
    assert.equal(missingReservedParent(null), null);
    assert.equal(isReservedTreeStreamId(':_cmc:apps'), true);
    assert.equal(isReservedTreeStreamId(':_cmc:apps:oauth'), false);
    assert.equal(isReservedTreeStreamId(undefined), false);
  });

  it('[CMRP2] the normal case: one create, no read, memo untouched', async () => {
    const mall = memoryMall();
    await ensureReservedParentsOnce({ mall }, 'u1');
    const probes = mall.calls.probes;
    await createUnderReservedParent({ mall }, 'u1', { id: ':_cmc:apps:my-app', parentId: C.NS_APPS, name: 'my-app' });
    assert.deepEqual(mall.calls.creates, [':_cmc:apps:my-app']);
    assert.equal(mall.calls.probes, probes, 'no read on the normal path');
    assert.equal(_isEnsured('u1'), true);
  });

  it('[CMRP3] a reserved parent removed after the memo was set is recreated, and the create retried once', async () => {
    const mall = memoryMall();
    const warns = [];
    const logger = { debug () {}, warn: (msg, data) => warns.push({ msg, data }) };
    await ensureReservedParentsOnce({ mall }, 'u1');
    assert.equal(_isEnsured('u1'), true);
    removeSubtree(mall, C.NS_APPS);
    // The memo still says the tree exists.
    await ensureReservedParentsOnce({ mall }, 'u1');
    assert.equal(mall.ids.has(C.NS_APPS), false);

    await createUnderReservedParent({ mall, logger }, 'u1', { id: ':_cmc:apps:my-app', parentId: C.NS_APPS, name: 'my-app' });
    assert.equal(mall.ids.has(C.NS_APPS), true);
    assert.equal(mall.ids.has(':_cmc:apps:my-app'), true);
    assert.equal(mall.calls.creates.filter((id) => id === ':_cmc:apps:my-app').length, 2, 'tried twice: refused, then created');
    assert.equal(warns.length, 1);
    assert.deepEqual(warns[0].data.created, [C.NS_APPS]);
    assert.equal(_isEnsured('u1'), true);
  });

  it('[CMRP4] a single missing child under a present `:_cmc:` is recreated too (the probe would not see it)', async () => {
    const mall = memoryMall(RESERVED.filter((id) => id !== C.NS_INTERNAL && !id.startsWith(C.NS_INTERNAL + ':')));
    await ensureReservedParentsOnce({ mall }, 'u1');
    assert.equal(mall.ids.has(C.NS_INTERNAL), false, 'the probe on `:_cmc:` passed');
    const created = await recreateReservedParents({ mall }, 'u1');
    assert.deepEqual(created, [C.NS_INTERNAL, C.NS_INTERNAL_RETRIES, C.NS_INTERNAL_MEMBERS]);
  });

  it('[CMRP5] no loop: a second refusal reaches the caller, after exactly two creates', async () => {
    const mall = memoryMall();
    // Recreation "succeeds" (already-exists everywhere) but the parent stays absent.
    const streams = {
      async create (_userId, params) {
        mall.calls.creates.push(params.id);
        if (RESERVED.includes(params.id)) throw errorsFactory.itemAlreadyExists('stream', { id: params.id });
        throw errorsFactory.unknownReferencedResource('stream', 'parentId', params.parentId);
      },
    };
    await assert.rejects(
      createUnderReservedParent({ mall: { streams } }, 'u1', { id: ':_cmc:apps:my-app', parentId: C.NS_APPS, name: 'my-app' }),
      (err) => err.id === 'unknown-referenced-resource');
    assert.equal(mall.calls.creates.filter((id) => id === ':_cmc:apps:my-app').length, 2);
  });

  it('[CMRP6] a failed recreation throws the original refusal; other errors are not retried', async () => {
    const failing = {
      async create (_userId, params) {
        if (params.id === C.NS) throw new Error('store down');
        throw errorsFactory.unknownReferencedResource('stream', 'parentId', params.parentId);
      },
    };
    await assert.rejects(
      createUnderReservedParent({ mall: { streams: failing } }, 'u1', { id: ':_cmc:apps:x', parentId: C.NS_APPS, name: 'x' }),
      (err) => err.id === 'unknown-referenced-resource' && err.data.parentId === C.NS_APPS);

    const mall = memoryMall();
    await assert.rejects(
      createUnderReservedParent({ mall }, 'u1', { id: ':_cmc:apps:a:b', parentId: ':_cmc:apps:a', name: 'b' }),
      (err) => err.id === 'unknown-referenced-resource');
    assert.deepEqual(mall.calls.creates, [':_cmc:apps:a:b'], 'a missing user stream is not a reserved parent');
  });

  it('[CMRP7] the plugin creators recover: app-scope and accept-scope hooks, anchors, ledger, capability mint', async () => {
    // App-scope root on an access create.
    let mall = memoryMall();
    await ensureReservedParentsOnce({ mall }, 'u1');
    removeSubtree(mall, C.NS_APPS);
    const appScope = createAccessProvisionAppScopeHook({ mall });
    await runMiddleware(appScope, { user: { id: 'u1' } }, {}, { access: { id: 'a1', permissions: [{ streamId: ':_cmc:apps:my-app', level: 'manage' }] } });
    assert.equal(mall.ids.has(':_cmc:apps:my-app'), true);

    // Accept scope on a personal accept trigger.
    removeSubtree(mall, C.NS_APPS);
    const acceptScope = createEnsureAcceptScopeHook({ mall });
    const personal = { id: 'acc-p', type: 'personal', isPersonal: () => true };
    await runMiddleware(acceptScope, {
      user: { id: 'u1' },
      access: personal,
      newEvent: { type: C.ET_ACCEPT, streamIds: [':_cmc:apps:my-app:study'], content: { capabilityUrl: 'https://cap@peer.example.com/' } },
    }, {}, {});
    assert.equal(mall.ids.has(':_cmc:apps:my-app:study'), true);

    // Anchor streams at acceptance.
    mall = memoryMall();
    await ensureReservedParentsOnce({ mall }, 'u1');
    removeSubtree(mall, C.NS_APPS);
    const anchors = await provisionAnchorStreams({ userId: 'u1', scopeStreamId: ':_cmc:apps:my-app', peerSlug: 'bob--pryv-me', mall });
    assert.equal(anchors.ok, true, String(anchors.failureMessage));
    assert.equal(mall.ids.has(':_cmc:apps:my-app:chats:bob--pryv-me'), true);

    // Member ledger stream.
    removeSubtree(mall, C.NS_INTERNAL);
    await ensureLedgerStream({ mall: { events: {}, streams: mall.streams } }, 'u1');
    assert.equal(mall.ids.has(C.NS_INTERNAL_MEMBERS), true);

    // Capability mint: the offer and responses streams under `:_cmc:_internal`.
    removeSubtree(mall, C.NS_INTERNAL);
    const minted = await mintCapability({
      requesterIdentity: { username: 'requester1', host: 'example.com' },
      userId: 'u1',
      triggerEvent: { id: 'ev1', type: C.ET_REQUEST, content: { requesterAppCode: 'my-app' }, streamIds: [':_cmc:apps:my-app'] },
      deps: {
        mall: {
          streams: mall.streams,
          events: { async create (_u, e) { return { id: 'ev2', ...e }; } },
          accesses: { async create (_u, a) { return { id: 'acc1', token: 'tok', ...a }; } },
        },
        idGen: () => 'cap1',
        serviceUrlBase: 'https://u1.pryv.me/',
      },
    });
    assert.equal(minted.capabilityId, 'cap1');
    assert.equal(mall.ids.has(C.offerStreamIdFor('cap1')), true);
    assert.equal(mall.ids.has(C.responsesStreamIdFor('cap1')), true);
  });

  it('[CMRP8] a reserved stream an event names, found missing: recreated once per check, other ids untouched', async () => {
    const mall = memoryMall();
    const warns = [];
    const logger = { debug () {}, warn: (msg, data) => warns.push({ msg, data }) };
    await ensureReservedParentsOnce({ mall }, 'u1');
    mall.ids.delete(C.NS_INBOX);
    const creates = mall.calls.creates.length;

    // Not reserved: nothing is read or written, the caller refuses as before.
    const check = reservedStreamRecovery({ mall, logger }, 'u1');
    for (const id of [':_cmc:apps:my-app', 'diary', undefined]) {
      assert.equal(await check(id), false);
    }
    assert.equal(mall.calls.creates.length, creates);

    // Reserved (any `:local:` alias): the tree is recreated, the caller reads again.
    assert.equal(await check(':local::_cmc:inbox'), true);
    assert.equal(mall.ids.has(C.NS_INBOX), true);
    assert.equal(_isEnsured('u1'), true);
    assert.equal(warns.length, 1);
    assert.deepEqual(warns[0].data.created, [C.NS_INBOX]);

    // Once per check (per request): a second miss does not provision again.
    mall.ids.delete(C.NS_INBOX);
    const afterFirst = mall.calls.creates.length;
    assert.equal(await check(C.NS_INBOX), false);
    assert.equal(mall.calls.creates.length, afterFirst);
    assert.equal(mall.ids.has(C.NS_INBOX), false);

    // A new request gets a new check.
    assert.equal(await reservedStreamRecovery({ mall, logger }, 'u1')(C.NS_INBOX), true);
    assert.equal(mall.ids.has(C.NS_INBOX), true);
  });

  it('[CMRP10] never recreated for an account that is gone or being erased', async () => {
    const mall = memoryMall();
    await ensureReservedParentsOnce({ mall }, 'u1');
    removeSubtree(mall, C.NS_APPS);
    mall.ids.delete(C.NS_INBOX);
    const creates = mall.calls.creates.length;
    const asked = [];
    const accountActive = async (userId) => { asked.push(userId); return false; };
    const deps = { mall, accountActive, logger: { debug () {}, warn () {} } };

    await assert.rejects(recreateReservedParents(deps, 'u1'), /gone or being erased/);
    assert.equal(await reservedStreamRecovery(deps, 'u1')(C.NS_INBOX), false);
    await assert.rejects(
      createUnderReservedParent(deps, 'u1', { id: ':_cmc:apps:my-app', parentId: C.NS_APPS, name: 'my-app' }),
      (err) => err.id === 'unknown-referenced-resource' && err.data.parentId === C.NS_APPS);
    assert.deepEqual(asked, ['u1', 'u1', 'u1']);
    // Only the refused create itself reached the mall: no reserved stream was written.
    assert.deepEqual(mall.calls.creates.slice(creates), [':_cmc:apps:my-app']);
    assert.equal(mall.ids.has(C.NS_APPS) || mall.ids.has(C.NS_INBOX), false);
    assert.equal(_isEnsured('u1'), true, 'the memo is left as it was');

    // Active: recreated as usual.
    const active = { mall, accountActive: async () => true };
    assert.equal(await reservedStreamRecovery(active, 'u1')(C.NS_INBOX), true);
    assert.equal(mall.ids.has(C.NS_INBOX), true);
  });

  it('[CMRP9] a failed recreation answers false and is logged, never thrown', async () => {
    const warns = [];
    const logger = { debug () {}, warn: (msg, data) => warns.push({ msg, data }) };
    const streams = { async create () { throw new Error('store down'); } };
    const check = reservedStreamRecovery({ mall: { streams }, logger }, 'u1');
    assert.equal(await check(C.NS_INBOX), false);
    const mine = warns.filter((w) => w.msg === 'cmc: could not recreate the reserved parent streams');
    assert.equal(mine.length, 1, JSON.stringify(warns));
    assert.match(mine[0].data.error, /store down/);
  });
});
