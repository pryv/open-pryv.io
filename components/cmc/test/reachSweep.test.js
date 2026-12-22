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
const { createReachSweep } = require('../src/reachSweep.ts');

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
  const failing = { delete: false };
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
      if (failing.delete) return new Response(JSON.stringify({ error: { id: 'unexpected-error' } }), { status: 500 });
      deleted.push(decodeURIComponent(path.slice('accesses/'.length)));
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

  it('[RSW6] a residual is retried by the pass until its delete is taken; an expired record is pruned (absent)', async () => {
    const s = setup({ records: [record('r1', { state: 'residual' }), record('r2', { expires: T0 - 1 })] });
    s.failing.delete = true;
    let pass = await s.sweep.runPass(USER);
    assert.deepEqual(pass, { expired: 1, retried: 1, principalsExpired: 0 });
    assert.equal(s.state('r1'), 'residual');
    assert.equal(s.state('r2'), 'absent');
    s.failing.delete = false;
    pass = await s.sweep.runPass(USER);
    assert.deepEqual(pass, { expired: 0, retried: 1, principalsExpired: 0 });
    assert.equal(s.state('r1'), 'deleted');
    assert.deepEqual(s.deleted, ['child-r1']);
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
