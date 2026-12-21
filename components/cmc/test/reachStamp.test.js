/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * [CMCRST] the accepting core's stamp of a reach child, and the stamped-only
 * rule on a relationship with reach.
 */

const assert = require('node:assert/strict');
const { reachChildStamp } = require('../src/reachStamp.ts');
const hooks = require('../src/hooks.ts');

const NOW = 1_800_000_000;
const OPTS = { enabled: true, maxTtl: 7200, nowSeconds: NOW };

function grant ({ reach = true, type = 'app', role = 'counterparty' } = {}) {
  return {
    id: 'grant-1',
    type,
    clientData: {
      cmc: {
        role,
        appCode: 'clinic',
        scopeStreamId: ':_cmc:apps:clinic:s1',
        counterparty: { username: 'practice', host: 'example.com', apiEndpoint: 'https://tok@practice.example.com/' },
        features: { chat: false, systemMessaging: true, reach },
      },
    },
  };
}

const STAMP = { role: 'reach-child', actor: { name: 'Care App', clientId: 'care-app' } };
const PARAMS = { type: 'shared', permissions: [{ streamId: 'vitals', level: 'read' }], expireAfter: 300 };

function errorsStub () {
  const make = (kind) => (message, data) => Object.assign(new Error(message), { kind, data, id: data?.id });
  return { invalidOperation: make('invalidOperation'), forbidden: make('forbidden') };
}

function runHook (access, params, reach = { enabled: true, maxTtl: 7200 }) {
  const hook = hooks.createAccessCreateForgePreventionHook({ errors: errorsStub(), reach: () => reach });
  let out = 'not-called';
  hook({ access }, params, {}, (err) => { out = err ?? null; });
  return out;
}

describe('[CMCRST] cmc reach child stamp', () => {
  it('[RST1] admitted only for an app consent grant whose own copy has reach, with the feature enabled on this core', () => {
    assert.equal(reachChildStamp(grant(), STAMP, PARAMS, OPTS).ok, true);
    assert.deepEqual(reachChildStamp(grant({ type: 'shared' }), STAMP, PARAMS, OPTS), { ok: false, kind: 'not-admitted' });
    assert.deepEqual(reachChildStamp(grant({ role: 'member' }), STAMP, PARAMS, OPTS), { ok: false, kind: 'not-admitted' });
    assert.deepEqual(reachChildStamp({ id: 'p', type: 'personal' }, STAMP, PARAMS, OPTS), { ok: false, kind: 'not-admitted' });
    assert.deepEqual(reachChildStamp(grant(), STAMP, PARAMS, { ...OPTS, enabled: false }), { ok: false, kind: 'refused', reason: 'disabled' });
    assert.deepEqual(reachChildStamp(grant({ reach: false }), STAMP, PARAMS, OPTS), { ok: false, kind: 'refused', reason: 'reach-off' });
    // through the hook: the refusal ids and statuses
    assert.equal(runHook(grant({ type: 'shared' }), { ...PARAMS, clientData: { cmc: STAMP } }).id, 'cmc-clientdata-cmc-forbidden');
    const disabled = runHook(grant(), { ...PARAMS, clientData: { cmc: STAMP } }, { enabled: false, maxTtl: 7200 });
    assert.equal(disabled.kind, 'forbidden');
    assert.deepEqual(disabled.data, { id: 'cmc-reach-stamp-refused', reason: 'disabled' });
    const off = runHook(grant({ reach: false }), { ...PARAMS, clientData: { cmc: STAMP } });
    assert.deepEqual(off.data, { id: 'cmc-reach-stamp-refused', reason: 'reach-off' });
  });

  it('[RST2] payload: an extra key, a missing actor, bad characters, an over-long value are invalid', () => {
    for (const payload of [
      { ...STAMP, extra: 1 },
      { role: 'reach-child' },
      { role: 'reach-child', actor: { clientId: 'x' } },
      { role: 'reach-child', actor: { name: 'a', other: 'b' } },
      { role: 'reach-child', actor: { name: 'a‮b' } },
      { role: 'reach-child', actor: { name: 'a  b' } },
      { role: 'reach-child', actor: { name: ' a' } },
      { role: 'reach-child', actor: { name: 'x'.repeat(201) } },
      { role: 'reach-child', actor: { name: 'a', clientId: 'has space' } },
      { role: 'member-child', actor: { name: 'a' } },
      'reach-child', null, [],
    ]) {
      const v = reachChildStamp(grant(), payload, PARAMS, OPTS);
      assert.equal(v.kind, 'invalid', JSON.stringify(payload));
    }
    const viaHook = runHook(grant(), { ...PARAMS, clientData: { cmc: { ...STAMP, extra: 1 } } });
    assert.equal(viaHook.id, 'cmc-reach-stamp-invalid');
  });

  it('[RST3] a level other than read, *, a :_cmc: stream, a feature entry, type app, no expiry, an expiry over maxTtl are refused', () => {
    for (const params of [
      { ...PARAMS, permissions: [{ streamId: 'vitals', level: 'contribute' }] },
      { ...PARAMS, permissions: [{ streamId: '*', level: 'read' }] },
      { ...PARAMS, permissions: [{ streamId: ':_cmc:apps:clinic', level: 'read' }] },
      { ...PARAMS, permissions: [{ streamId: ':local::_cmc:inbox', level: 'read' }] },
      { ...PARAMS, permissions: [{ streamId: ':_audit:', level: 'read' }] },
      { ...PARAMS, permissions: [{ streamId: 'vitals', level: 'read' }, { feature: 'selfRevoke', setting: 'forbidden' }] },
      { ...PARAMS, permissions: [] },
      { ...PARAMS, type: 'app' },
      { type: 'shared', permissions: PARAMS.permissions },
      { ...PARAMS, expireAfter: 7201 },
      { type: 'shared', permissions: PARAMS.permissions, expires: NOW + 7300 },
      { ...PARAMS, expireAfter: 0 },
    ]) {
      assert.equal(reachChildStamp(grant(), STAMP, params, OPTS).kind, 'invalid', JSON.stringify(params));
    }
    assert.equal(reachChildStamp(grant(), STAMP, { type: 'shared', permissions: PARAMS.permissions, expires: NOW + 7000 }, OPTS).ok, true);
  });

  it('[RST4] the stored stamp is rebuilt from the grant and the three forbids are appended', () => {
    const params = { ...PARAMS, clientData: { other: 1, cmc: { role: 'reach-child', actor: { name: 'Care App' } } } };
    assert.equal(runHook(grant(), params), null);
    assert.deepEqual(params.clientData, {
      other: 1,
      cmc: {
        role: 'reach-child',
        actor: { name: 'Care App' },
        group: { username: 'practice', host: 'example.com' },
        viaAccessId: 'grant-1',
        scopeStreamId: ':_cmc:apps:clinic:s1',
        appCode: 'clinic',
      },
    });
    assert.deepEqual(params.permissions, [
      { streamId: 'vitals', level: 'read' },
      { feature: 'accessCreation', setting: 'forbidden' },
      { feature: 'webhooks', setting: 'forbidden' },
      { feature: 'secretSharing', setting: 'forbidden' },
    ]);
    assert.ok(!JSON.stringify(params.clientData).includes('tok@'), 'no endpoint from the grant');
  });

  it('[RST5] on a relationship with reach an unstamped create is refused; without reach it passes as today', () => {
    const refused = runHook(grant(), { ...PARAMS });
    assert.equal(refused.kind, 'forbidden');
    assert.equal(refused.id, 'cmc-stamp-required');
    // whatever this core's switch says
    assert.equal(runHook(grant(), { ...PARAMS }, { enabled: false, maxTtl: 7200 }).id, 'cmc-stamp-required');
    assert.equal(runHook(grant(), { ...PARAMS, clientData: { note: 1 } }).id, 'cmc-stamp-required');
    assert.equal(runHook(grant({ reach: false }), { ...PARAMS }), null);
    assert.equal(runHook({ id: 'app-1', type: 'app', clientData: {} }, { ...PARAMS }), null);
  });

  it('[RST6] stamped member and reach children pass on a relationship with reach', () => {
    assert.equal(runHook(grant(), { ...PARAMS, clientData: { cmc: STAMP } }), null);
    const member = { ...PARAMS, clientData: { cmc: { role: 'member-child', member: { username: 'amy', host: 'example.com' } } } };
    assert.equal(runHook(grant(), member), null);
    assert.equal(member.clientData.cmc.role, 'member-child');
  });
});
