/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * CMC plugin: `cmc.allowedPeerHosts` on what a counterparty writes or creates
 * through its relationship access (peerHostGate.ts hooks).
 */

const assert = require('node:assert/strict');
const { createPeerHostGateHook, createPeerHostAccessGateHook } = require('../src/peerHostGate.ts');
const { peerPolicyOf } = require('./_peerPolicy.cjs');

const errors = { forbidden: (message, data) => Object.assign(new Error(message), { httpStatus: 403, data }) };
const SCOPE = ':_cmc:apps:my-app:study-a';
const CHAT = SCOPE + ':chats:bob--peer-example';

function relationship (host = 'peer.example', role = 'counterparty') {
  return { id: 'rel', type: 'shared', clientData: { cmc: { role, counterparty: { username: 'bob', host } } } };
}

const REVOKE = 'consent/revoke-cmc';
const INBOX = ':_cmc:inbox';

async function outcome (hook, context) {
  let passed = 'not called';
  context.user = { id: 'u1' };
  await hook(context, {}, {}, (err) => { passed = err; });
  return passed;
}

/** A mall whose account holds `accesses`; `calls` counts the reads. */
function mallOf (accesses = []) {
  const mall = { calls: 0, accesses: { get: async () => { mall.calls += 1; return accesses; } } };
  return mall;
}

describe('[CMCPH] cmc/peerHostGate', () => {
  it('[CAPHB] a counterparty of a host that is not allowed writes nothing in :_cmc:, except its revoke; its data writes and everyone else are untouched', async () => {
    const warned = [];
    const gate = createPeerHostGateHook({ errors, peerPolicy: peerPolicyOf(['partner.example']), mall: mallOf(), logger: { warn: (m, c) => warned.push(c) } });
    for (const role of ['counterparty', 'member']) {
      for (const [type, streamIds] of [
        ['message/chat-cmc', [CHAT]],
        ['notification/alert-cmc', [SCOPE + ':collectors:bob--peer-example']],
        ['notification/ack-cmc', [SCOPE + ':collectors:bob--peer-example']],
        ['consent/scope-request-cmc', [SCOPE + ':collectors:bob--peer-example']],
        ['consent/scope-update-cmc', [SCOPE + ':collectors:bob--peer-example']],
        ['consent/request-cmc', [':_cmc:inbox']],
        ['consent/back-channel-cmc', [':_cmc:inbox']],
        ['consent/member-access-cmc', [SCOPE]],
        ['note/txt', [SCOPE]],
        ['note/txt', ['vitals', SCOPE]],
        ['note/txt', [':local:' + SCOPE]],
        // A revoke is delivered on the inbox alone.
        [REVOKE, [CHAT]],
        [REVOKE, [SCOPE]],
        [REVOKE, [INBOX, CHAT]],
        [REVOKE, [INBOX, 'vitals']],
      ]) {
        const err = await outcome(gate, { newEvent: { type, streamIds }, access: relationship('peer.example', role) });
        assert.equal(err?.httpStatus, 403, role + ' ' + type);
        assert.deepEqual(err.data, { id: 'cmc-peer-host-not-allowed', host: 'peer.example', stage: 'relationship' });
      }
      assert.equal(await outcome(gate, { newEvent: { type: 'consent/revoke-cmc', streamIds: [':_cmc:inbox'] }, access: relationship('peer.example', role) }), undefined, 'its revoke passes');
      assert.equal(await outcome(gate, { newEvent: { type: 'note/txt', streamIds: ['vitals'] }, access: relationship('peer.example', role) }), undefined, 'its data write passes');
      assert.equal(await outcome(gate, { newEvent: { type: 'message/chat-cmc', streamIds: [CHAT] }, access: relationship('Partner.Example.', role) }), undefined, 'a listed host passes');
      assert.equal(await outcome(gate, { newEvent: { type: 'message/chat-cmc', streamIds: [CHAT] }, access: relationship('own.example.net', role) }), undefined, 'this platform passes');
      const unnamed = { id: 'rel', clientData: { cmc: { role } } };
      assert.equal((await outcome(gate, { newEvent: { type: 'message/chat-cmc', streamIds: [CHAT] }, access: unnamed }))?.httpStatus, 403, 'a relationship naming no host is not allowed');
    }
    assert.deepEqual(warned[0], { userId: 'u1', stage: 'relationship', direction: 'inbound', host: 'peer.example' });
    for (const access of [{ id: 'p', type: 'personal' }, { id: 'a', type: 'app', clientData: { note: 1 } }, { id: 'c', clientData: { cmc: { kind: 'capability', counterparty: { host: 'peer.example' } } } }, null]) {
      assert.equal(await outcome(gate, { newEvent: { type: 'message/chat-cmc', streamIds: [CHAT] }, access }), undefined);
    }
    assert.equal(await outcome(gate, { access: relationship() }), undefined, 'no event');
    const off = createPeerHostGateHook({ errors, peerPolicy: peerPolicyOf(null), mall: mallOf() });
    assert.equal(await outcome(off, { newEvent: { type: 'message/chat-cmc', streamIds: [CHAT] }, access: relationship() }), undefined, 'no list: no restriction');
  });

  it('[CAPHO] a counterparty of a host that is not allowed creates no access through its grant', async () => {
    const gate = createPeerHostAccessGateHook({ errors, peerPolicy: peerPolicyOf([]), mall: mallOf() });
    assert.equal((await outcome(gate, { access: relationship() }))?.data.id, 'cmc-peer-host-not-allowed');
    assert.equal(await outcome(gate, { access: relationship('own.example.net') }), undefined);
    assert.equal(await outcome(gate, { access: { id: 'p', type: 'personal' } }), undefined);
    assert.equal(await outcome(createPeerHostAccessGateHook({ errors, peerPolicy: peerPolicyOf(null), mall: mallOf() }), { access: relationship() }), undefined);
  });

  it('[CAPHR] the revoke of such a counterparty passes with protocol fields only; one that would end nothing is refused', async () => {
    const gate = createPeerHostGateHook({ errors, peerPolicy: peerPolicyOf([]), mall: mallOf() });
    const access = relationship();
    access.clientData.cmc.scopeStreamId = SCOPE;
    access.clientData.cmc.peerAcceptEventId = 'accept-1';
    const revoke = (content, more = {}) => ({
      newEvent: { streamIds: [INBOX], type: REVOKE, time: 5, created: 6, createdBy: 'rel', modified: 6, modifiedBy: 'rel', content, ...more }, access,
    });
    const tracked = { streamIds: [INBOX], type: REVOKE, time: 5, created: 6, createdBy: 'rel', modified: 6, modifiedBy: 'rel' };
    const taken = async (content, more) => {
      const context = revoke(content, more);
      assert.equal(await outcome(gate, context), undefined, JSON.stringify(content));
      return context.newEvent;
    };
    assert.deepEqual(await taken(
      { accessId: 'c123:4', acceptEventId: 'accept-1', revokedAt: 7, scopeStreamId: SCOPE, reason: { en: 'text' }, appCode: 'text', offerEventId: 'text', from: { username: 'text' }, text: 'text' },
      { id: ':text:' + 'text'.repeat(20), description: 'text', clientData: { text: 'text' }, duration: 3 }
    ), { ...tracked, content: { accessId: 'c123:4', acceptEventId: 'accept-1', revokedAt: 7, scopeStreamId: SCOPE } });
    // No pairing sent, as an older core does.
    assert.deepEqual((await taken({ accessId: 'theirs' })).content, { accessId: 'theirs' });
    // Text where an id, a number or this relationship's scope belongs.
    assert.deepEqual((await taken({ accessId: 'call me: 555 12', revokedAt: 'text', scopeStreamId: SCOPE + ':text' })).content, { accessId: 'rel' });
    assert.deepEqual((await taken({ accessId: 'x'.repeat(41) })).content, { accessId: 'rel' });
    // A pairing that is not recorded here: kept as an id, dropped as text.
    const unpaired = { ...access, clientData: { cmc: { ...access.clientData.cmc, peerAcceptEventId: undefined } } };
    for (const [acceptEventId, kept] of [['accept-9', { acceptEventId: 'accept-9' }], ['some words here', {}]]) {
      const context = { ...revoke({ accessId: 'a', acceptEventId }), access: unpaired };
      assert.equal(await outcome(gate, context), undefined);
      assert.deepEqual(context.newEvent.content, { accessId: 'a', ...kept });
    }
    // Left to the content validation.
    for (const content of [null, 'text', ['text']]) assert.deepEqual((await taken(content)).content, content);
    assert.deepEqual((await taken({ reason: { en: 'text' } })).content, {}, 'no accessId is made up');

    const refused = async (context, label) => assert.equal((await outcome(gate, context))?.data?.id, 'cmc-peer-host-not-allowed', label);
    await refused(revoke({ accessId: 'a', acceptEventId: 'accept-0' }), 'a notice of an earlier accept');
    await refused({ ...revoke({ accessId: 'a' }), uploadedFiles: [{ path: '/tmp/x' }] }, 'an attachment');
    await refused({ ...revoke({ accessId: 'a' }), oldEvent: {} }, 'an update');

    // Everyone else's revoke is as sent.
    const open = createPeerHostGateHook({ errors, peerPolicy: peerPolicyOf(['peer.example']), mall: mallOf() });
    const listed = revoke({ accessId: 'a', acceptEventId: 'accept-0', reason: { en: 'bye' } });
    const sent = listed.newEvent;
    assert.equal(await outcome(open, listed), undefined);
    assert.strictEqual(listed.newEvent, sent);
  });

  it('[CAPHS] a child is judged on the grant it was made through: by its stamp, else by the access that created it', async () => {
    const stampedChild = (viaAccessId) => ({ id: 'ch', type: 'shared', createdBy: 'rel', clientData: { cmc: { role: 'member-child', member: { username: 'm', host: 'm.example' }, group: { username: 'bob', host: 'partner.example' }, viaAccessId } } });
    const plainChild = (createdBy, type = 'shared') => ({ id: 'ch', type, createdBy, clientData: null });
    const write = (access) => ({ newEvent: { type: 'note/txt', streamIds: [CHAT] }, access });
    for (const [host, ok] of [['peer.example', false], ['partner.example', true]]) {
      const mall = mallOf([relationship(host), { id: 'app', type: 'app', clientData: { x: 1 } }]);
      const deps = { errors, peerPolicy: peerPolicyOf(['partner.example']), mall };
      const gate = createPeerHostGateHook(deps);
      const accessGate = createPeerHostAccessGateHook(deps);
      for (const access of [stampedChild('rel'), stampedChild('rel:2'), plainChild('rel'), plainChild('rel some-caller'), plainChild('rel:3')]) {
        for (const result of [await outcome(gate, write(access)), await outcome(accessGate, { access })]) {
          assert.equal(result?.data?.id, ok ? undefined : 'cmc-peer-host-not-allowed', host + ' ' + JSON.stringify(access));
        }
      }
      // A stamped child whose grant is not found (or is none) is refused; its own stamp does not stand in.
      for (const via of ['gone', 'app', undefined]) assert.equal((await outcome(gate, write(stampedChild(via))))?.httpStatus, 403, String(via));
      // Everyone else of the account passes; the account's own accesses are not even looked up.
      for (const access of [plainChild('gone'), plainChild('app'), plainChild(''), plainChild(undefined)]) assert.equal(await outcome(gate, write(access)), undefined);
      const before = mall.calls;
      for (const access of [plainChild('system'), plainChild('rel', 'app'), { id: 'p', type: 'personal' }]) assert.equal(await outcome(gate, write(access)), undefined);
      assert.equal(await outcome(gate, { newEvent: { type: 'note/txt', streamIds: ['vitals'] }, access: plainChild('rel') }), undefined, 'a data write');
      assert.equal(mall.calls, before);
      // A child has no revoke to deliver.
      if (!ok) assert.equal((await outcome(gate, { newEvent: { type: REVOKE, streamIds: [INBOX], content: { accessId: 'a' } }, access: plainChild('rel') }))?.httpStatus, 403);
    }
    // The accesses that cannot be read: the act fails.
    const failing = { errors, peerPolicy: peerPolicyOf([]), mall: { accesses: { get: async () => { throw new Error('storage down'); } } } };
    for (const result of [await outcome(createPeerHostGateHook(failing), write(plainChild('rel'))), await outcome(createPeerHostAccessGateHook(failing), { access: plainChild('rel') })]) {
      assert.equal(result?.message, 'storage down');
    }
    // No list: nothing is read.
    const off = mallOf([relationship()]);
    assert.equal(await outcome(createPeerHostGateHook({ errors, peerPolicy: peerPolicyOf(null), mall: off }), write(plainChild('rel'))), undefined);
    assert.equal(off.calls, 0);
  });
});
