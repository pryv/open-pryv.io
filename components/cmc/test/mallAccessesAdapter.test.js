/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * [MAAD] mall-accesses adapter — cache-invalidation contract.
 *
 * The invalidation callback must receive the access TOKEN on update and
 * delete: with only the id, a worker that never cached the access cannot
 * broadcast the unset to sibling workers, which then serve stale (or
 * deleted) permissions until cache TTL — the cross-worker stale-read race.
 */

const assert = require('node:assert/strict');
const { createMallAccessesAdapter } = require('../src/mallAccessesAdapter.ts');

function fakeStorageAccesses (rows) {
  return {
    updateOne (userOrId, query, update, cb) { Object.assign(rows[query.id], update); cb(null); },
    removeOne (userOrId, query, cb) { delete rows[query.id]; cb(null); },
    findOne (userOrId, query, options, cb) { cb(null, rows[query.id] ? { ...rows[query.id] } : null); },
    find (userOrId, query, options, cb) { cb(null, Object.values(rows)); }
  };
}

describe('[MAAD] cmc mall-accesses adapter cache invalidation', () => {
  let rows, invalidations, adapter;
  beforeEach(() => {
    rows = { 'acc-1': { id: 'acc-1', token: 'tok-1', permissions: [] } };
    invalidations = [];
    adapter = createMallAccessesAdapter({
      storageAccesses: fakeStorageAccesses(rows),
      apiEndpointBuild: (username, token) => `https://${token}@${username}.test/`,
      resolveUsername: async () => 'u1',
      invalidateAccessCache: (userId, accessId, accessToken) => {
        invalidations.push({ userId, accessId, accessToken });
      }
    });
  });

  it('[MAA01] update passes the access token to the invalidation callback', async () => {
    const after = await adapter.update('user-1', { id: 'acc-1', update: { permissions: [{ streamId: 'a', level: 'read' }] } });
    assert.equal(after.id, 'acc-1');
    assert.deepEqual(invalidations, [{ userId: 'user-1', accessId: 'acc-1', accessToken: 'tok-1' }]);
  });

  it('[MAA02] delete captures the token BEFORE removal and passes it along', async () => {
    await adapter.delete('user-1', { id: 'acc-1' });
    assert.equal(rows['acc-1'], undefined, 'row removed');
    assert.deepEqual(invalidations, [{ userId: 'user-1', accessId: 'acc-1', accessToken: 'tok-1' }]);
  });

  it('[MAA03] invalidation still fires (id-only) when the row cannot be re-read', async () => {
    // rebuild without findOne
    const storage = fakeStorageAccesses(rows);
    delete storage.findOne;
    adapter = createMallAccessesAdapter({
      storageAccesses: storage,
      apiEndpointBuild: (username, token) => `https://${token}@${username}.test/`,
      resolveUsername: async () => 'u1',
      invalidateAccessCache: (userId, accessId, accessToken) => {
        invalidations.push({ userId, accessId, accessToken });
      }
    });
    await adapter.update('user-1', { id: 'acc-1', update: { name: 'x' } });
    assert.equal(invalidations.length, 1);
    assert.equal(invalidations[0].accessId, 'acc-1');
    assert.equal(invalidations[0].accessToken, undefined);
  });

  it('[MAA05] a failing re-read after a committed update still invalidates, then reports the error', async () => {
    const storage = fakeStorageAccesses(rows);
    storage.findOne = (userOrId, query, options, cb) => cb(new Error('re-read failed'));
    adapter = createMallAccessesAdapter({
      storageAccesses: storage,
      apiEndpointBuild: (username, token) => `https://${token}@${username}.test/`,
      resolveUsername: async () => 'u1',
      invalidateAccessCache: (userId, accessId, accessToken) => {
        invalidations.push({ userId, accessId, accessToken });
      }
    });
    await assert.rejects(adapter.update('user-1', { id: 'acc-1', update: { name: 'x' } }), /re-read failed/);
    assert.equal(rows['acc-1'].name, 'x', 'the write committed');
    assert.deepEqual(invalidations, [{ userId: 'user-1', accessId: 'acc-1', accessToken: undefined }]);
  });

  it('[MAAG1] an update of an access deleted meanwhile (not a change of permissions) is refused as gone, after the invalidation; never a made-up row', async () => {
    const storage = fakeStorageAccesses(rows);
    // The deletion lands between the caller's read and its write: the write
    // matches no live row.
    storage.updateOne = (userOrId, query, update, cb) => { delete rows[query.id]; cb(null); };
    adapter = createMallAccessesAdapter({
      storageAccesses: storage,
      apiEndpointBuild: (username, token) => `https://${token}@${username}.test/`,
      resolveUsername: async () => 'u1',
      invalidateAccessCache: (userId, accessId, accessToken) => {
        invalidations.push({ userId, accessId, accessToken });
      }
    });
    for (const update of [{ clientData: { cmc: { x: 1 } } }, { peerEndpoints: { counterparty: 'https://t@h/' } }]) {
      rows['acc-1'] = { id: 'acc-1', token: 'tok-1', permissions: [] };
      await assert.rejects(adapter.update('user-1', { id: 'acc-1', update }), (e) => e.id === 'unknown-resource' && e.name === 'AccessGoneError');
    }
    assert.deepEqual(invalidations.map((i) => i.accessId), ['acc-1', 'acc-1'], 'the cache is still cleared');
  });

  it('[MAA04] getOne reads one access by id with its apiEndpoint, null when absent', async () => {
    const one = await adapter.getOne('user-1', { id: 'acc-1' });
    assert.equal(one.id, 'acc-1');
    assert.equal(one.apiEndpoint, 'https://tok-1@u1.test/');
    assert.equal(await adapter.getOne('user-1', { id: 'no-such' }), null);
  });

  describe('[MAAV] a change of permissions is versioned', () => {
    let history, writes, steal;
    const READ_A = [{ streamId: 'a', level: 'read' }];
    const READ_B = [{ streamId: 'b', level: 'read' }];
    function versionedAdapter () {
      history = [];
      writes = [];
      steal = [];
      const storage = fakeStorageAccesses(rows);
      storage.updateVersioned = (user, target, update, cb) => {
        const other = steal.shift();
        if (other != null) other();
        const row = rows[target.id];
        if (row == null || (row.serial ?? null) !== target.serial) return cb(null, null);
        history.push(structuredClone(row));
        Object.assign(row, update);
        cb(null, row);
      };
      storage.updateOne = (user, query, update, cb) => {
        writes.push(structuredClone({ query, update }));
        Object.assign(rows[query.id], update);
        cb(null, rows[query.id]);
      };
      return createMallAccessesAdapter({ storageAccesses: storage, apiEndpointBuild: (username, token) => `https://${token}@${username}.test/`, resolveUsername: async () => 'u1' });
    }

    it('[MAAV1] history row, serial raised, writer stamped; the answer is the new row', async () => {
      const a = versionedAdapter();
      let after = await a.update('user-1', { id: 'acc-1', update: { permissions: READ_A, modifiedBy: 'acc-2 caller' }, modifiedBySerial: 3 });
      assert.equal(after.serial, 1);
      assert.deepEqual(history.map((h) => [h.serial ?? null, h.permissions]), [[null, []]]);
      assert.deepEqual([rows['acc-1'].modifiedBy, rows['acc-1'].modifiedBySerial], ['acc-2 caller', 3]);
      after = await a.update('user-1', { id: 'acc-1', update: { permissions: READ_B, clientData: { cmc: {} } } });
      assert.equal(after.serial, 2);
      assert.deepEqual([rows['acc-1'].modifiedBy, rows['acc-1'].modifiedBySerial], ['system', null], 'nobody named: the server');
      assert.deepEqual(history[1].permissions, READ_A);
    });

    it('[MAAV2] the same set (any order), a write without permissions, and a personal access are written in place', async () => {
      const a = versionedAdapter();
      rows['acc-1'].permissions = [...READ_A, ...READ_B];
      rows['acc-1'].serial = 5;
      await a.update('user-1', { id: 'acc-1', update: { permissions: [READ_B[0], { level: 'read', streamId: 'a' }], clientData: { x: 1 }, modifiedBy: 'acc-2' } });
      await a.update('user-1', { id: 'acc-1', update: { clientData: { x: 2 } } });
      assert.deepEqual(rows['acc-1'].clientData, { x: 2 });
      assert.equal(rows['acc-1'].serial, 5);
      assert.equal(rows['acc-1'].modifiedBy, undefined, 'the contract did not change: its author stays');
      rows['acc-1'].type = 'personal';
      await a.update('user-1', { id: 'acc-1', update: { permissions: READ_A } });
      assert.equal(rows['acc-1'].serial, 5);
      assert.equal(history.length, 0);
    });

    it('[MAAV3] overtaken by another writer: made again on the row as it is then, or refused when a serial was named', async () => {
      const a = versionedAdapter();
      steal = [() => { rows['acc-1'].serial = 1; rows['acc-1'].permissions = READ_B; }];
      const after = await a.update('user-1', { id: 'acc-1', update: { permissions: READ_A } });
      assert.equal(after.serial, 2, 'never the serial the other writer took');
      steal = [() => { rows['acc-1'].serial = 3; }];
      await assert.rejects(a.update('user-1', { id: 'acc-1', update: { permissions: READ_B }, expectedSerial: 2 }),
        (e) => e.id === 'stale-resource' && e.currentSerial === 3);
      await assert.rejects(a.update('user-1', { id: 'acc-1', update: { permissions: READ_B }, expectedSerial: null }),
        (e) => e.id === 'stale-resource' && e.currentSerial === 3);
      assert.deepEqual(rows['acc-1'].permissions, READ_A);
    });

    it('[MAAV6] an access that is gone: refused, nothing written, by name or not; another update never reaches a deletion record', async () => {
      const a = versionedAdapter();
      delete rows['acc-1'];
      for (const expectedSerial of [undefined, null, 3]) {
        await assert.rejects(a.update('user-1', { id: 'acc-1', update: { permissions: READ_A }, expectedSerial }), (e) => e.id === 'unknown-resource');
      }
      assert.deepEqual([writes, history], [[], []]);
      rows['acc-1'] = { id: 'acc-1', token: 't', permissions: READ_A };
      await a.update('user-1', { id: 'acc-1', update: { clientData: {} } });
      await a.update('user-1', { id: 'acc-1', update: { permissions: READ_A } });
      assert.deepEqual(writes.map((w) => w.query), [{ id: 'acc-1', deleted: null }, { id: 'acc-1', deleted: null }]);
    });

    it('[MAAV4] two at once in one process: two versions, two history rows', async () => {
      const a = versionedAdapter();
      await Promise.all([READ_A, READ_B].map((permissions) => a.update('user-1', { id: 'acc-1', update: { permissions } })));
      assert.equal(rows['acc-1'].serial, 2);
      assert.deepEqual(history.map((h) => h.serial ?? null), [null, 1]);
    });

    it('[MAAV5] a caller cannot set the serial itself', async () => {
      const a = versionedAdapter();
      await a.update('user-1', { id: 'acc-1', update: { clientData: {}, serial: 9, modifiedBySerial: 9, headId: 'x' } });
      assert.deepEqual([rows['acc-1'].serial, rows['acc-1'].modifiedBySerial, rows['acc-1'].headId], [undefined, undefined, undefined]);
    });
  });

  it('[CAPK1] update never passes a token, an id or an integrity to the storage, top level or under $set / $unset; the rest is written', async () => {
    const written = [];
    const warnings = [];
    const storage = fakeStorageAccesses(rows);
    const recording = { ...storage, updateOne (userOrId, query, update, cb) { written.push(update); storage.updateOne(userOrId, query, update, cb); } };
    const a = createMallAccessesAdapter({
      storageAccesses: recording,
      apiEndpointBuild: (username, token) => `https://${token}@${username}.test/`,
      resolveUsername: async () => 'u1',
      logger: { warn: (msg, ctx) => warnings.push(ctx) }
    });
    const clientData = { cmc: { capability: { state: 'consumed' } } };
    const after = await a.update('user-1', {
      id: 'acc-1',
      update: { clientData, token: 'rotated', id: 'acc-2', integrity: 'ACCESS:0:x', $set: { token: 'rotated-too', name: 'n' }, $unset: { token: 1 } }
    });
    assert.equal(written.length, 1);
    const [update] = written;
    assert.ok(!('token' in update) && !('id' in update) && !('integrity' in update), JSON.stringify(update));
    assert.deepEqual(update.$set, { name: 'n' });
    assert.ok(!('$unset' in update), 'an operator left empty is not sent');
    assert.deepEqual(update.clientData, clientData);
    assert.equal(typeof update.modified, 'number');
    assert.equal(rows['acc-1'].token, 'tok-1', 'the stored token is unchanged');
    assert.equal(after.token, 'tok-1');
    assert.equal(warnings.length, 1);
    assert.deepEqual(warnings[0].fields.sort(), ['$set.token', '$unset.token', 'id', 'integrity', 'token']);
    // an update without such fields is written as given, without warning
    await a.update('user-1', { id: 'acc-1', update: { clientData } });
    assert.deepEqual(Object.keys(written[1]).sort(), ['clientData', 'modified']);
    assert.equal(warnings.length, 1);
  });
});

/**
 * [MADR] the delegate token rotation: the one token write of the adapter, for
 * a delegate token access only, compare-and-set on the token read before.
 */
describe('[MADR] cmc mall-accesses adapter delegate token rotation', () => {
  const PAT = { id: 'pat-1', type: 'personal', token: 'sess-old', clientData: { delegation: { kind: 'delegate-pat', relId: 'r1' } } };
  let rows, invalidations, written, adapter;
  beforeEach(() => {
    rows = {
      'pat-1': structuredClone(PAT),
      'own-1': { id: 'own-1', type: 'personal', token: 'own-tok', clientData: {} },
      'ctl-1': { id: 'ctl-1', type: 'shared', token: 'ctl-tok', clientData: { delegation: { kind: 'control', relId: 'r1' } } },
      'odd-1': { id: 'odd-1', type: 'app', token: 'odd-tok', clientData: { delegation: { kind: 'delegate-pat', relId: 'r1' } } }
    };
    invalidations = [];
    written = [];
    adapter = createMallAccessesAdapter({
      storageAccesses: {
        // Matches the whole query, as the storages do (null when nothing matched).
        updateOne (userOrId, query, update, cb) {
          const row = rows[query.id];
          if (row == null || Object.entries(query).some(([k, v]) => row[k] !== v)) return cb(null, null);
          written.push({ query, update });
          Object.assign(row, update);
          cb(null, { ...row });
        },
        findOne (userOrId, query, options, cb) { cb(null, rows[query.id] ? { ...rows[query.id] } : null); }
      },
      apiEndpointBuild: (username, token) => `https://${token}@${username}.test/`,
      resolveUsername: async () => 'u1',
      invalidateAccessCache: (userId, accessId, accessToken) => { invalidations.push({ userId, accessId, accessToken }); }
    });
  });

  it('[MADR1] rotates a delegate token access to the new token, compare-and-set on the old one; the old token leaves the cache; the endpoint carries the new token', async () => {
    const res = await adapter.rotateDelegateToken('user-1', { id: 'pat-1', previousToken: 'sess-old', token: 'sess-new' });
    assert.equal(res.rotated, true);
    assert.equal(res.access.token, 'sess-new');
    assert.equal(res.access.apiEndpoint, 'https://sess-new@u1.test/');
    assert.equal(rows['pat-1'].token, 'sess-new');
    assert.deepEqual(written.map((w) => [w.query, Object.keys(w.update).sort()]), [[{ id: 'pat-1', token: 'sess-old' }, ['modified', 'token']]]);
    assert.deepEqual(invalidations, [{ userId: 'user-1', accessId: 'pat-1', accessToken: 'sess-old' }]);
  });

  it('[MADR2] another rotation landed first: nothing is written and the stored (winning) token is answered', async () => {
    rows['pat-1'].token = 'sess-winner';
    const res = await adapter.rotateDelegateToken('user-1', { id: 'pat-1', previousToken: 'sess-old', token: 'sess-mine' });
    assert.equal(res.rotated, false);
    assert.equal(res.access.token, 'sess-winner');
    assert.equal(res.access.apiEndpoint, 'https://sess-winner@u1.test/');
    assert.equal(written.length, 0);
    assert.equal(invalidations.length, 0);
  });

  it('[MADR3] any other access is refused with nothing written: a sign-in of the account, a control access, a non-personal access carrying the marker, an unknown id', async () => {
    for (const id of ['own-1', 'ctl-1', 'odd-1']) {
      await assert.rejects(adapter.rotateDelegateToken('user-1', { id, previousToken: rows[id].token, token: 'sess-x' }), /only a delegate token access/, id);
    }
    await assert.rejects(adapter.rotateDelegateToken('user-1', { id: 'nope', previousToken: 'a', token: 'b' }), /no access nope/);
    await assert.rejects(adapter.rotateDelegateToken('user-1', { id: 'pat-1', previousToken: 'sess-old', token: '' }), /needs the previous and the new token/);
    assert.equal(written.length, 0);
    assert.deepEqual([rows['own-1'].token, rows['ctl-1'].token, rows['odd-1'].token, rows['pat-1'].token], ['own-tok', 'ctl-tok', 'odd-tok', 'sess-old']);
  });
});

/**
 * [MAAC] mall-accesses adapter — deleting a non-personal access takes the
 * accesses it manages with it.
 *
 * A consent grant minted as `app` lets the requester create `shared`
 * sub-accesses from it. A revoke through the consent helpers deletes the
 * grant through this adapter, so the sub-accesses must go the same way the
 * `accesses.delete` route takes them: not expired, `createdBy` naming the
 * grant (bare or with a caller id), each one's cache invalidated with its
 * token, and removed BEFORE the grant.
 */
describe('[MAAC] cmc mall-accesses adapter delete cascade', () => {
  const now = Date.now() / 1000;
  let rows, invalidations, removed, adapter;
  beforeEach(() => {
    rows = {
      grant: { id: 'grant', type: 'app', token: 'tok-grant', createdBy: 'pat', permissions: [] },
      pat: { id: 'pat', type: 'personal', token: 'tok-pat', permissions: [] },
      'child-a': { id: 'child-a', type: 'shared', token: 'tok-a', createdBy: 'grant', permissions: [] },
      'child-b': { id: 'child-b', type: 'shared', token: 'tok-b', createdBy: 'grant caller-7', permissions: [] },
      'child-x': { id: 'child-x', type: 'shared', token: 'tok-x', createdBy: 'grant', expires: now - 60, permissions: [] },
      other: { id: 'other', type: 'shared', token: 'tok-o', createdBy: 'another-app', permissions: [] },
      'of-pat': { id: 'of-pat', type: 'app', token: 'tok-p', createdBy: 'pat', permissions: [] },
    };
    invalidations = [];
    removed = [];
    const storage = fakeStorageAccesses(rows);
    storage.removeOne = (userOrId, query, cb) => { removed.push(query.id); delete rows[query.id]; cb(null); };
    adapter = createMallAccessesAdapter({
      storageAccesses: storage,
      apiEndpointBuild: (username, token) => `https://${token}@${username}.test/`,
      resolveUsername: async () => 'u1',
      invalidateAccessCache: (userId, accessId, accessToken) => {
        invalidations.push({ userId, accessId, accessToken });
      }
    });
  });

  it('[MAA10] deleting an app access removes the live accesses it manages, with or without a caller id, before itself', async () => {
    const res = await adapter.delete('user-1', { id: 'grant' });
    assert.deepEqual(removed, ['child-a', 'child-b', 'grant']);
    assert.equal(rows['child-a'], undefined);
    assert.equal(rows['child-b'], undefined);
    assert.equal(rows.grant, undefined);
    assert.deepEqual(res, { id: 'grant', relatedDeletions: [{ id: 'child-a' }, { id: 'child-b' }] });
  });

  it('[MAA11] an expired managed access and the accesses of other creators are left alone', async () => {
    await adapter.delete('user-1', { id: 'grant' });
    assert.ok(rows['child-x'] != null, 'the expired one stays (it opens nothing)');
    assert.ok(rows.other != null, 'another creator\'s access stays');
    assert.ok(rows['of-pat'] != null && rows.pat != null);
  });

  it('[MAA12] every removed access is invalidated with its own token', async () => {
    await adapter.delete('user-1', { id: 'grant' });
    assert.deepEqual(invalidations, [
      { userId: 'user-1', accessId: 'child-a', accessToken: 'tok-a' },
      { userId: 'user-1', accessId: 'child-b', accessToken: 'tok-b' },
      { userId: 'user-1', accessId: 'grant', accessToken: 'tok-grant' },
    ]);
  });

  it('[MAA17] with the route deletion wired, delete goes through it and removes no row itself', async () => {
    const calls = [];
    const storage = fakeStorageAccesses(rows);
    storage.removeOne = (userOrId, query, cb) => { removed.push(query.id); cb(null); };
    const wired = createMallAccessesAdapter({
      storageAccesses: storage,
      apiEndpointBuild: (username, token) => `https://${token}@${username}.test/`,
      resolveUsername: async () => 'u1',
      deleteAccess: async (userId, accessId) => { calls.push({ userId, accessId }); return { id: accessId, relatedDeletions: [{ id: 'child-a' }] }; },
    });
    const res = await wired.delete('user-1', { id: 'grant' });
    assert.deepEqual(calls, [{ userId: 'user-1', accessId: 'grant' }]);
    assert.deepEqual(res, { id: 'grant', relatedDeletions: [{ id: 'child-a' }] });
    assert.deepEqual(removed, [], 'the storage row is the route deletion\'s business');
  });

  it('[MAA13] deleting a personal access cascades to nothing', async () => {
    const res = await adapter.delete('user-1', { id: 'pat' });
    assert.deepEqual(removed, ['pat']);
    assert.ok(rows.grant != null && rows['of-pat'] != null, 'what the personal access created stays');
    assert.deepEqual(res, { id: 'pat', relatedDeletions: [] });
  });

  it('[MA14] a failure removing a managed access leaves the managing access in place for a retry', async () => {
    const storage = fakeStorageAccesses(rows);
    storage.removeOne = (userOrId, query, cb) => {
      if (query.id === 'child-b') return cb(new Error('storage down'));
      removed.push(query.id); delete rows[query.id]; cb(null);
    };
    adapter = createMallAccessesAdapter({
      storageAccesses: storage,
      apiEndpointBuild: (username, token) => `https://${token}@${username}.test/`,
      resolveUsername: async () => 'u1',
      invalidateAccessCache: (userId, accessId, accessToken) => {
        invalidations.push({ userId, accessId, accessToken });
      }
    });
    await assert.rejects(adapter.delete('user-1', { id: 'grant' }), /storage down/);
    assert.ok(rows.grant != null, 'the grant survives, so the next revoke attempt completes the cascade');
    assert.deepEqual(removed, ['child-a']);
    assert.deepEqual(invalidations, [{ userId: 'user-1', accessId: 'child-a', accessToken: 'tok-a' }]);
  });

  it('[MAA15] a row that cannot be read is not deleted: the call rejects and nothing is removed', async () => {
    const storage = fakeStorageAccesses(rows);
    storage.findOne = (userOrId, query, options, cb) => cb(new Error('read failed'));
    storage.removeOne = (userOrId, query, cb) => { removed.push(query.id); cb(null); };
    adapter = createMallAccessesAdapter({
      storageAccesses: storage,
      apiEndpointBuild: (username, token) => `https://${token}@${username}.test/`,
      resolveUsername: async () => 'u1',
      invalidateAccessCache: (userId, accessId, accessToken) => { invalidations.push({ userId, accessId, accessToken }); }
    });
    await assert.rejects(adapter.delete('user-1', { id: 'grant' }), /read failed/);
    assert.deepEqual(removed, []);
    assert.deepEqual(invalidations, []);
    assert.ok(rows.grant != null && rows['child-a'] != null && rows['child-b'] != null);
  });

  it('[MAA16] an access created through the grant while it was being removed is removed by the final pass', async () => {
    const storage = fakeStorageAccesses(rows);
    storage.removeOne = (userOrId, query, cb) => {
      removed.push(query.id);
      delete rows[query.id];
      // minted through the grant right before its row went: the request had
      // authenticated before the cache bust
      if (query.id === 'grant') rows.late = { id: 'late', type: 'shared', token: 'tok-late', createdBy: 'grant', permissions: [] };
      cb(null);
    };
    adapter = createMallAccessesAdapter({
      storageAccesses: storage,
      apiEndpointBuild: (username, token) => `https://${token}@${username}.test/`,
      resolveUsername: async () => 'u1',
      invalidateAccessCache: (userId, accessId, accessToken) => { invalidations.push({ userId, accessId, accessToken }); }
    });
    const res = await adapter.delete('user-1', { id: 'grant' });
    assert.deepEqual(removed, ['child-a', 'child-b', 'grant', 'late']);
    assert.equal(rows.late, undefined);
    assert.deepEqual(res.relatedDeletions, [{ id: 'child-a' }, { id: 'child-b' }, { id: 'late' }]);
    assert.deepEqual(invalidations.at(-1), { userId: 'user-1', accessId: 'late', accessToken: 'tok-late' });
  });
});
