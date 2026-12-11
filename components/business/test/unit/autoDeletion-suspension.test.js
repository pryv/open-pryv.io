/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * [ASUT] what the sweep does with a suspended account (pure decision), and
 * which calls a suspended account still answers.
 */

const assert = require('node:assert/strict');
const { suspensionStep, samePolicy, finalNoticeDue, suspend } = require('../../src/autoDeletion/suspension.ts');
const { mayCallWhileSuspended, suspendedCallKind, peerWriteRefusal } = require('../../src/autoDeletion/suspensionGate.ts');

const DAY = 24 * 60 * 60;
const T = 1_800_000_000;

function row (applied, suspended) {
  return { appliedPolicy: applied, policyAppliedAt: T - 200 * DAY, lastActivity: {}, deadline: T, deleteAt: T, reminders: { deadlineDay: null, sent: [] }, suspended };
}
const userInactivity = { source: 'user', mode: 'inactivity', inactivityDays: 100 };
const policyOf = (applied, action = 'delete') => ({ ...applied, action });

describe('[ASUT] account suspension decisions', function () {
  it('[ASUT1] the step table: lift, erase, notify, final notice, wait', function () {
    const s = suspend(T, 30);
    assert.deepEqual(s, { at: T, eraseAt: T + 30 * DAY });
    const notified = { ...s, notifiedAt: T };
    const p = policyOf(userInactivity);
    const cases = [
      ['no policy any more', row(userInactivity, notified), null, T + DAY, 'lift'],
      ['never', row(userInactivity, notified), { source: 'user', mode: 'never', action: 'delete' }, T + DAY, 'lift'],
      ['another period', row(userInactivity, notified), { ...p, inactivityDays: 200 }, T + DAY, 'lift'],
      ['now a transfer', row(userInactivity, notified), { ...p, action: 'transfer' }, T + DAY, 'lift'],
      ['grace over', row(userInactivity, notified), p, T + 30 * DAY, 'erase'],
      ['grace over, mail never sent', row(userInactivity, s), p, T + 31 * DAY, 'erase'],
      ['mail not sent yet', row(userInactivity, s), p, T + DAY, 'notify'],
      ['the day before', row(userInactivity, notified), p, T + 29 * DAY, 'final-notice'],
      ['final notice sent', row(userInactivity, { ...notified, finalNoticeAt: T + 29 * DAY }), p, T + 29.5 * DAY, 'wait'],
      ['in the grace', row(userInactivity, notified), p, T + 10 * DAY, 'wait']
    ];
    for (const [label, prev, policy, now, expected] of cases) {
      assert.equal(suspensionStep({ prev, policy, now }), expected, label);
    }
  });

  it('[ASUT2] samePolicy compares source, mode, period and date', function () {
    const date = { source: 'user', mode: 'date', date: T };
    assert.equal(samePolicy(date, policyOf(date)), true);
    assert.equal(samePolicy(date, policyOf({ ...date, date: T + 1 })), false);
    assert.equal(samePolicy(userInactivity, policyOf({ ...userInactivity, source: 'operator' })), false);
    assert.equal(samePolicy(userInactivity, policyOf({ source: 'user', mode: 'date', date: T })), false);
  });

  it('[ASUT3] no final notice for a grace under 2 days', function () {
    assert.equal(finalNoticeDue({ at: T, eraseAt: T + DAY, notifiedAt: T }, T + 0.5 * DAY), false);
    assert.equal(finalNoticeDue({ at: T, eraseAt: T + 2 * DAY, notifiedAt: T }, T + DAY), true);
    assert.equal(finalNoticeDue({ at: T, eraseAt: T + 2 * DAY, notifiedAt: T }, T + 0.9 * DAY), false);
  });

  it('[ASUT6] peers: the write-only methods with their access only, the notices into their streams only; never a read', function () {
    const counterparty = { type: 'shared', clientData: { cmc: { role: 'counterparty' } } };
    const control = { type: 'app', clientData: { delegation: { kind: 'control' } } };
    const kind = (methodId, access, name = 'http', extra = {}) => suspendedCallKind({ methodId, access, source: { name }, ...extra });
    assert.equal(kind('events.create', counterparty), 'peer-write');
    assert.equal(kind('events.create', counterparty, 'local-delivery'), 'peer-write');
    assert.equal(kind('accesses.delete', counterparty), 'peer-write');
    assert.equal(kind('events.create', { type: 'personal' }), null, 'not a relationship access');
    assert.equal(kind('events.create', counterparty, 'socket.io'), null);
    assert.equal(kind('events.create', counterparty, 'http', { genericDispatch: 'batch' }), null);
    assert.equal(kind('accesses.delete', counterparty, 'local-delivery'), null, 'only events.create is delivered in-process');
    for (const m of ['delegations.releaseControl', 'delegations.undoCreation']) assert.equal(kind(m, control), 'peer-write', m);
    assert.equal(kind('delegations.notifyDetach', { clientData: { delegation: { kind: 'notify' } } }), 'peer-write');
    for (const m of ['delegations.refuseResponse', 'delegations.acceptComplete']) assert.equal(kind(m, { clientData: { delegation: { kind: 'invite-capability' } } }), 'peer-write', m);
    assert.equal(kind('delegations.releaseControl', { clientData: { delegation: { kind: 'notify' } } }), null, 'its own marker only');
    // Reads and credentials: never, whatever the access.
    for (const m of ['events.get', 'events.getOne', 'events.getAttachment', 'streams.get', 'accesses.get', 'account.get', 'profile.get',
      'delegations.issueToken', 'delegations.controlledStatus', 'delegations.getRelationshipStatus', 'delegations.acceptResponse', 'getAccessInfo', 'callBatch']) {
      for (const access of [counterparty, control, { type: 'personal' }]) assert.equal(kind(m, access), null, m);
    }
    // The notices a peer may deliver, and where.
    assert.equal(peerWriteRefusal({ streamIds: [':_cmc:inbox'], type: 'consent/revoke-cmc' }), false);
    assert.equal(peerWriteRefusal({ streamIds: [':_cmc:inbox'], type: 'consent/back-channel-cmc' }), false);
    assert.equal(peerWriteRefusal({ streamIds: [':_cmc:apps:x'], type: 'consent/member-revoke-cmc' }), true, 'written by the server only');
    assert.equal(peerWriteRefusal({ streamIds: [':_cmc:inbox'], type: 'consent/request-cmc' }), true);
    assert.equal(peerWriteRefusal({ streamIds: [':_cmc:inbox'], type: 'consent/member-access-cmc' }), true);
    assert.equal(peerWriteRefusal({ streamIds: ['data'], type: 'consent/revoke-cmc' }), true);
    assert.equal(peerWriteRefusal({ streamIds: [':_cmc:inbox', 'data'], type: 'consent/revoke-cmc' }), true);
    assert.equal(peerWriteRefusal({ streamIds: [':_cmc:apps:x'], type: 'consent/revoke-cmc' }), true);
    assert.equal(peerWriteRefusal({ type: 'consent/revoke-cmc' }), true);
  });

  it('[ASUT5] a restored schedule row drops its suspension; other store values are kept as they are', function () {
    const { withoutSuspension, BOOKKEEPING_STORE_ID } = require('../../src/autoDeletion/state.ts');
    const suspended = row(userInactivity, { at: T, eraseAt: T + 30 * DAY });
    const restored = withoutSuspension({ storeId: BOOKKEEPING_STORE_ID, key: 'state', value: suspended });
    assert.equal(restored.value.suspended, undefined);
    assert.deepEqual(restored.value.appliedPolicy, userInactivity);
    assert.equal(withoutSuspension({ store_id: BOOKKEEPING_STORE_ID, key: 'state', value: suspended }).value.suspended, undefined, 'either spelling of the store id');
    const other = { storeId: BOOKKEEPING_STORE_ID, key: 'transfer', value: { suspended: 1 } };
    assert.equal(withoutSuspension(other), other);
    const plain = { storeId: BOOKKEEPING_STORE_ID, key: 'state', value: row(userInactivity) };
    assert.equal(withoutSuspension(plain), plain);
    assert.equal(withoutSuspension({ storeId: 'other', key: 'state', value: suspended }).value.suspended != null, true);
  });

  it('[ASUT4] a suspended account answers the allowed methods on their own HTTP route only, and the sign-in hand-off', function () {
    const http = (methodId, extra = {}) => ({ methodId, source: { name: 'http' }, ...extra });
    for (const m of ['account.getAutoDeletion', 'account.reactivate', 'auth.logout']) assert.equal(mayCallWhileSuspended(http(m)), true, m);
    for (const m of ['account.setAutoDeletion', 'events.get', 'account.get', 'callBatch', 'accesses.get']) assert.equal(mayCallWhileSuspended(http(m)), false, m);
    assert.equal(mayCallWhileSuspended(http(null)), false, 'no method id: refused');
    assert.equal(mayCallWhileSuspended(http('account.getAutoDeletion', { genericDispatch: 'batch' })), false, 'in a batch');
    for (const name of ['socket.io', 'hf', 'oauth2', 'local-delivery', 'credential-handoff', 'test']) {
      assert.equal(mayCallWhileSuspended({ methodId: 'account.getAutoDeletion', source: { name } }), false, name);
    }
    assert.equal(mayCallWhileSuspended({ methodId: null, source: { name: 'sso' } }), true, 'the third-party sign-in stores its session');
  });
});
