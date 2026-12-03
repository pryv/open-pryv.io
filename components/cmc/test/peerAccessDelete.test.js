/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * CMC plugin: an access made through a grant and updated since by its owner
 * (its id there is `<base>:<serial>`) is deleted, and found back in the
 * grant's list, by its base id.
 */

const assert = require('node:assert/strict');
const { deletePeerAccess } = require('../src/peerAccessDelete.ts');
const { revokeRecords } = require('../src/handleMemberRevoke.ts');
const ledger = require('../src/memberLedger.ts');
const { peerPolicyOf } = require('./_peerPolicy.cjs');

const GRANT = 'https://grant-tok@patient.example.com/';

/** A patient core holding one access `child`, at `serial` (null: never updated). */
function patientCore ({ serial = null, staleAnswer, movesBy = 0, deleteStatus, listed } = {}) {
  const state = { serial, deleted: false, calls: [] };
  const answer = (status, body) => ({ status, ok: status < 300, headers: { get: () => null }, async json () { return body; }, async text () { return JSON.stringify(body); } });
  return {
    state,
    async fetch (url, init) {
      const path = decodeURIComponent(new URL(url).pathname).slice(1);
      state.calls.push(init.method + ' ' + path);
      if (init.method === 'GET') {
        const id = state.serial == null ? 'child' : 'child:' + state.serial;
        return answer(200, { accesses: listed ?? (state.deleted ? [] : [{ id }]) });
      }
      if (deleteStatus != null) return answer(deleteStatus, { error: { id: 'unexpected-error' } });
      const current = state.serial == null ? 'child' : 'child:' + state.serial;
      if (path !== 'accesses/' + current) {
        const body = staleAnswer ?? { error: { id: 'stale-resource', data: { provided: path, currentSerial: state.serial } } };
        if (movesBy > 0) state.serial += movesBy;
        return answer(409, body);
      }
      state.deleted = true;
      return answer(200, { accessDeletion: { id: 'child' } });
    },
  };
}

const del = (core, accessId) => deletePeerAccess({ apiEndpoint: GRANT, accessId, deps: () => ({ fetch: core.fetch }) });

describe('[CSERP] cmc/peerAccessDelete', () => {
  it('[CSERP1] deleted by its base id, then under the current serial the peer names; an id recorded with a serial too', async () => {
    const plain = patientCore();
    assert.equal((await del(plain, 'child')).ok, true);
    assert.deepEqual(plain.state.calls, ['DELETE accesses/child']);
    for (const recorded of ['child', 'child:1', 'child:4', 'child:9']) {
      const core = patientCore({ serial: 4 });
      assert.equal((await del(core, recorded)).ok, true, recorded);
      assert.deepEqual(core.state.calls, ['DELETE accesses/child', 'DELETE accesses/child:4'], recorded);
    }
    const moving = patientCore({ serial: 4, movesBy: 1 });
    const r = await del(moving, 'child');
    assert.equal(r.ok, false, 'a core that always moves on is not followed for ever');
    assert.equal(moving.state.calls.length, 4);
  });

  it('[CSERP2] only a 409 stale-resource with a usable serial is followed', async () => {
    for (const staleAnswer of [
      { error: { id: 'stale-resource' } },
      { error: { id: 'stale-resource', data: { currentSerial: null } } },
      { error: { id: 'stale-resource', data: { currentSerial: '4/../../events' } } },
      { error: { id: 'stale-resource', data: { currentSerial: 0 } } },
      { error: { id: 'stale-resource', data: { currentSerial: 1.5 } } },
      { error: { id: 'item-already-exists', data: { currentSerial: 4 } } },
      {},
    ]) {
      const core = patientCore({ serial: 4, staleAnswer });
      const r = await del(core, 'child');
      assert.equal(r.status, 409, JSON.stringify(staleAnswer));
      assert.deepEqual(core.state.calls, ['DELETE accesses/child']);
    }
    const down = patientCore({ deleteStatus: 503 });
    assert.equal((await del(down, 'child')).reason, 'http-5xx');
    assert.equal(down.state.calls.length, 1);
    for (const id of ['', ':1', 'child:x']) await assert.rejects(del(patientCore(), id), /not an access id/);
  });

  it('[CSERP5] sent to a platform cmc.allowedPeerHosts excludes, the re-send under the current serial included', async () => {
    for (const [serial, calls] of [[null, ['DELETE accesses/child']], [4, ['DELETE accesses/child', 'DELETE accesses/child:4']]]) {
      const core = patientCore({ serial });
      const r = await deletePeerAccess({ apiEndpoint: GRANT, accessId: 'child', deps: () => ({ fetch: core.fetch, peerPolicy: peerPolicyOf([]) }) });
      assert.equal(r.ok, true, JSON.stringify(r));
      assert.deepEqual(core.state.calls, calls);
    }
  });

  it('[CSERP3] a sweep: an updated child is deleted; one that could not be is still found in the grant\'s list, never taken for gone', async () => {
    const sweep = async (core, childAccessId = 'child') => await revokeRecords({
      userId: 'group',
      track: false,
      records: [{ eventId: '', membershipAccessId: 'm', relationshipAccessId: 'rel', counterparty: { username: 'pat', host: 'patient.example.com' }, childAccessId, expires: 9_999_999_999, state: 'live', grantKey: ledger.grantKeyOf(GRANT) }],
      deps: {
        mall: { accesses: { async getOne () { return { id: 'rel', clientData: { cmc: { role: 'counterparty', counterparty: { username: 'pat', host: 'patient.example.com', apiEndpoint: GRANT } } } }; }, async get () { return []; } }, events: {} },
        fetch: core.fetch,
        now: () => 1_000_000,
      },
    });
    assert.deepEqual((await sweep(patientCore({ serial: 2 }))).outcome, [{ childAccessId: 'child', result: 'deleted' }]);
    for (const childAccessId of ['child', 'child:1']) {
      const down = await sweep(patientCore({ serial: 2, deleteStatus: 503 }), childAccessId);
      assert.equal(down.outcome[0].result, 'residual', JSON.stringify(down.outcome));
      assert.equal(down.residuals.length, 1);
    }
    const lying = await sweep(patientCore({ serial: null, listed: [{ id: 'child:3' }] }));
    assert.deepEqual(lying.outcome, [{ childAccessId: 'child', result: 'residual', reason: 'still-listed' }]);
    const gone = await sweep(patientCore({ serial: 2, deleteStatus: 503, listed: [{ id: 'another:2' }, { id: 7 }, null] }));
    assert.deepEqual(gone.outcome, [{ childAccessId: 'child', result: 'absent', reason: 'not-listed' }]);
  });
});
