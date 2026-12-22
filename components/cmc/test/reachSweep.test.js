/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * [CMCRSW] relationship reach: what ends a reach child on the requesting
 * side, with a fake mall and a fake accepting core.
 */

const assert = require('node:assert/strict');
const C = require('../src/constants.ts');
const { createReachSweep, EXPIRED_DELETE_RETRY_SECONDS } = require('../src/reachSweep.ts');

const USER = 'u-practice';
const T0 = 1_800_000_000;
const ENDPOINT = 'https://granttok@alice.pryv.example.com/';

function relationship (id = 'rel-1') {
  return { id, type: 'app', clientData: { cmc: { role: 'counterparty', capabilityId: 'cap', counterparty: { username: 'alice', host: 'pryv.example.com', apiEndpoint: ENDPOINT } } } };
}

function record (id, extra = {}) {
  return {
    id,
    type: C.ET_REACH_LEDGER,
    streamIds: [C.NS_INTERNAL_MEMBERS],
    content: {
      principal: 'access:app-1',
      relationshipAccessId: 'rel-1',
      scopeStreamId: ':_cmc:apps:clinic:a',
      permissionDigest: 'd',
      childAccessId: 'child-' + id,
      childName: 'n',
      expires: T0 + 600,
      grantKey: 'k',
      viaAccessId: null,
      state: 'live',
      stateChangedAt: T0,
      actor: { name: 'Care App' },
      ...extra,
    },
  };
}

function setup ({ records, accesses = [relationship()] }) {
  const events = new Map(records.map((r) => [r.id, structuredClone(r)]));
  const deleted = [];
  // `delete`: every delete fails; `ids`: the deletes of these children fail; `gone`: these answer 404.
  const failing = { delete: false, ids: new Set(), gone: new Set() };
  const mall = {
    events: {
      get: async () => [...events.values()],
      getOne: async (_u, id) => events.get(id) ?? null,
      updateWithMerge: async (_u, id, fn) => {
        const stored = events.get(id);
        if (stored == null) return null;
        const next = fn(structuredClone(stored)) ?? stored;
        events.set(id, next);
        return next;
      },
      create: async () => {},
    },
    accesses: { get: async () => accesses },
  };
  const fetch = async (url, init = {}) => {
    const path = new URL(url).pathname.replace(/^\//, '');
    if ((init.method ?? 'GET') === 'DELETE') {
      const childId = decodeURIComponent(path.slice('accesses/'.length));
      if (failing.delete || failing.ids.has(childId)) return new Response(JSON.stringify({ error: { id: 'unexpected-error' } }), { status: 500 });
      if (failing.gone.has(childId)) return new Response(JSON.stringify({ error: { id: 'unknown-resource' } }), { status: 404 });
      deleted.push(childId);
      return new Response(JSON.stringify({ accessDeletion: {} }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response('{}', { status: 400 });
  };
  const clock = { t: T0 };
  const sweep = createReachSweep({ mall, fetch, timeoutMs: 2000, now: () => clock.t });
  const state = (id) => events.get(id).content.state;
  return { sweep, deleted, failing, clock, state };
}

describe('[CMCRSW] cmc relationship reach: the requesting side sweeps', () => {
  it('[RSW1] the accepting side ended the relationship: the records become absent, no call', async () => {
    const s = setup({ records: [record('r1'), record('r2', { relationshipAccessId: 'rel-2' })] });
    assert.equal(await s.sweep.relationshipEnded(USER, 'rel-1'), 1);
    assert.equal(s.state('r1'), 'absent');
    assert.equal(s.state('r2'), 'live');
    assert.deepEqual(s.deleted, []);
  });

  it('[RSW6] a residual is retried by the pass until its delete is taken', async () => {
    const s = setup({ records: [record('r1', { state: 'residual' }), record('r2')] });
    s.failing.delete = true;
    let pass = await s.sweep.runPass(USER);
    assert.deepEqual(pass, { expired: 0, retried: 1, principalsExpired: 0 });
    assert.equal(s.state('r1'), 'residual');
    assert.equal(s.state('r2'), 'live');
    s.failing.delete = false;
    pass = await s.sweep.runPass(USER);
    assert.deepEqual(pass, { expired: 0, retried: 1, principalsExpired: 0 });
    assert.equal(s.state('r1'), 'deleted');
    assert.equal(s.state('r2'), 'live');
    assert.deepEqual(s.deleted, ['child-r1']);
  });

  it('[RSW9] the pass deletes the child of an expired record through the grant; 404 counts as deleted; a failed delete is residual and retried until a day past the expiry, then absent; no endpoint: absent', async () => {
    const s = setup({
      records: [
        record('r1', { expires: T0 - 1 }),
        record('r2', { expires: T0 - 1 }),
        record('r3', { expires: T0 - 1, relationshipAccessId: 'rel-gone' }),
        record('r4', { expires: T0 - 1 }),
        record('r5', { expires: T0 - 1 }),
      ],
    });
    s.failing.gone.add('child-r2');
    s.failing.ids.add('child-r4').add('child-r5');
    let pass = await s.sweep.runPass(USER);
    assert.equal(pass.expired, 5);
    assert.equal(s.state('r1'), 'deleted');
    assert.equal(s.state('r2'), 'deleted');
    assert.equal(s.state('r3'), 'absent', 'its relationship is gone on this side');
    assert.equal(s.state('r4'), 'residual');
    assert.equal(s.state('r5'), 'residual');
    assert.deepEqual(s.deleted, ['child-r1']);
    // The next pass retries both; one delete is now taken.
    s.failing.ids.delete('child-r4');
    s.clock.t = T0 + 3600;
    pass = await s.sweep.runPass(USER);
    assert.equal(pass.expired, 2);
    assert.equal(s.state('r4'), 'deleted');
    assert.equal(s.state('r5'), 'residual');
    // A day past its expiry the pass gives up on it: absent, no call.
    s.clock.t = T0 - 1 + EXPIRED_DELETE_RETRY_SECONDS;
    s.failing.ids.delete('child-r5');
    pass = await s.sweep.runPass(USER);
    assert.equal(pass.expired, 1);
    assert.equal(s.state('r5'), 'absent');
    assert.deepEqual(s.deleted, ['child-r1', 'child-r4']);
  });

  it('[RSW8] the pass deletes the children of a principal that expired; a live principal and the personal one keep theirs', async () => {
    const accesses = [
      relationship(),
      { id: 'app-old', type: 'app', expires: T0 - 10, permissions: [] },
      { id: 'app-live', type: 'app', expires: T0 + 3600, permissions: [] },
      { id: 'grant-old:2', type: 'app', expires: T0 - 10, permissions: [] },
    ];
    const s = setup({
      accesses,
      records: [
        record('r1', { principal: 'access:app-old' }),
        record('r2', { principal: 'access:app-live' }),
        record('r3', { principal: 'personal' }),
        record('r4', { principal: 'grant:grant-old' }),
      ],
    });
    const pass = await s.sweep.runPass(USER);
    assert.equal(pass.principalsExpired, 2);
    assert.equal(s.state('r1'), 'deleted');
    assert.equal(s.state('r4'), 'deleted');
    assert.equal(s.state('r2'), 'live');
    assert.equal(s.state('r3'), 'live');
    assert.deepEqual(s.deleted.sort(), ['child-r1', 'child-r4']);
  });
});
