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

function outcome (hook, context) {
  let passed = 'not called';
  hook({ user: { id: 'u1' }, ...context }, {}, {}, (err) => { passed = err; });
  return passed;
}

describe('[CMCPH] cmc/peerHostGate', () => {
  it('[CAPHB] a counterparty of a host that is not allowed writes nothing in :_cmc:, except its revoke; its data writes and everyone else are untouched', () => {
    const warned = [];
    const gate = createPeerHostGateHook({ errors, peerPolicy: peerPolicyOf(['partner.example']), logger: { warn: (m, c) => warned.push(c) } });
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
      ]) {
        const err = outcome(gate, { newEvent: { type, streamIds }, access: relationship('peer.example', role) });
        assert.equal(err?.httpStatus, 403, role + ' ' + type);
        assert.deepEqual(err.data, { id: 'cmc-peer-host-not-allowed', host: 'peer.example', stage: 'relationship' });
      }
      assert.equal(outcome(gate, { newEvent: { type: 'consent/revoke-cmc', streamIds: [':_cmc:inbox'] }, access: relationship('peer.example', role) }), undefined, 'its revoke passes');
      assert.equal(outcome(gate, { newEvent: { type: 'note/txt', streamIds: ['vitals'] }, access: relationship('peer.example', role) }), undefined, 'its data write passes');
      assert.equal(outcome(gate, { newEvent: { type: 'message/chat-cmc', streamIds: [CHAT] }, access: relationship('Partner.Example.', role) }), undefined, 'a listed host passes');
      assert.equal(outcome(gate, { newEvent: { type: 'message/chat-cmc', streamIds: [CHAT] }, access: relationship('own.example.net', role) }), undefined, 'this platform passes');
      const unnamed = { id: 'rel', clientData: { cmc: { role } } };
      assert.equal(outcome(gate, { newEvent: { type: 'message/chat-cmc', streamIds: [CHAT] }, access: unnamed })?.httpStatus, 403, 'a relationship naming no host is not allowed');
    }
    assert.deepEqual(warned[0], { userId: 'u1', stage: 'relationship', direction: 'inbound', host: 'peer.example' });
    for (const access of [{ id: 'p', type: 'personal' }, { id: 'a', type: 'app', clientData: { note: 1 } }, { id: 'c', clientData: { cmc: { kind: 'capability', counterparty: { host: 'peer.example' } } } }, null]) {
      assert.equal(outcome(gate, { newEvent: { type: 'message/chat-cmc', streamIds: [CHAT] }, access }), undefined);
    }
    assert.equal(outcome(gate, { access: relationship() }), undefined, 'no event');
    const off = createPeerHostGateHook({ errors, peerPolicy: peerPolicyOf(null) });
    assert.equal(outcome(off, { newEvent: { type: 'message/chat-cmc', streamIds: [CHAT] }, access: relationship() }), undefined, 'no list: no restriction');
  });

  it('[CAPHO] a counterparty of a host that is not allowed creates no access through its grant', () => {
    const gate = createPeerHostAccessGateHook({ errors, peerPolicy: peerPolicyOf([]) });
    assert.equal(outcome(gate, { access: relationship() })?.data.id, 'cmc-peer-host-not-allowed');
    assert.equal(outcome(gate, { access: relationship('own.example.net') }), undefined);
    assert.equal(outcome(gate, { access: { id: 'p', type: 'personal' } }), undefined);
    assert.equal(outcome(createPeerHostAccessGateHook({ errors, peerPolicy: peerPolicyOf(null) }), { access: relationship() }), undefined);
  });
});
