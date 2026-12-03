/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * CMC plugin — anchorStreams.provisionAnchorStreams tests.
 *
 * [CMCAN] covers idempotent four-stream provisioning under the app scope.
 */

const assert = require('node:assert/strict');
const { provisionAnchorStreams } = require('../src/anchorStreams.ts');

function fakeMall (opts = {}) {
  const calls = { streamsCreated: [] };
  return {
    calls,
    streams: {
      async create (_userId, params) {
        calls.streamsCreated.push(params);
        if (opts.alreadyExists && opts.alreadyExists.includes(params.id)) {
          const e = new Error('stream-already-exists');
          e.id = 'stream-already-exists';
          throw e;
        }
        if (opts.failOn && opts.failOn === params.id) {
          throw new Error('boom: ' + params.id);
        }
        return { id: params.id };
      },
    },
  };
}

describe('[CMCAN] cmc/anchorStreams', () => {
  it('[AN01] creates the 4 anchor streams + walks scope ancestors that don\'t exist yet', async () => {
    const mall = fakeMall();
    const r = await provisionAnchorStreams({
      userId: 'u1',
      scopeStreamId: ':_cmc:apps:my-app:campaign-2026',
      peerSlug: 'alice--pryv-me',
      mall,
    });
    assert.equal(r.ok, true);
    // 4 anchor streams in the result (scope ancestors are ensured but not
    // counted in the returned set — they belong to the user's app, not the
    // peer-anchor leaves).
    assert.equal(r.created.length, 4);
    const ids = mall.calls.streamsCreated.map((s) => s.id);
    // Scope ancestors are walked first (under :_cmc:apps): the bare app
    // parent + the per-request scope. Then the four anchor streams, the
    // collectors leaf before the chat leaf.
    assert.deepEqual(ids, [
      ':_cmc:apps:my-app',
      ':_cmc:apps:my-app:campaign-2026',
      ':_cmc:apps:my-app:campaign-2026:chats',
      ':_cmc:apps:my-app:campaign-2026:collectors',
      ':_cmc:apps:my-app:campaign-2026:collectors:alice--pryv-me',
      ':_cmc:apps:my-app:campaign-2026:chats:alice--pryv-me',
    ]);
  });

  it('[AN02] parentId is set correctly on each stream', async () => {
    const mall = fakeMall();
    await provisionAnchorStreams({
      userId: 'u1',
      scopeStreamId: ':_cmc:apps:my-app',
      peerSlug: 'alice--pryv-me',
      mall,
    });
    const byId = Object.fromEntries(mall.calls.streamsCreated.map((s) => [s.id, s]));
    assert.equal(byId[':_cmc:apps:my-app:chats'].parentId, ':_cmc:apps:my-app');
    assert.equal(byId[':_cmc:apps:my-app:collectors'].parentId, ':_cmc:apps:my-app');
    assert.equal(byId[':_cmc:apps:my-app:chats:alice--pryv-me'].parentId, ':_cmc:apps:my-app:chats');
    assert.equal(byId[':_cmc:apps:my-app:collectors:alice--pryv-me'].parentId, ':_cmc:apps:my-app:collectors');
  });

  it('[AN03] is idempotent — stream-already-exists is treated as success', async () => {
    const mall = fakeMall({
      alreadyExists: [
        ':_cmc:apps:my-app:chats',
        ':_cmc:apps:my-app:collectors',
        ':_cmc:apps:my-app:chats:alice--pryv-me',
      ],
    });
    const r = await provisionAnchorStreams({
      userId: 'u1',
      scopeStreamId: ':_cmc:apps:my-app',
      peerSlug: 'alice--pryv-me',
      mall,
    });
    assert.equal(r.ok, true);
    assert.equal(r.created.length, 4);
  });

  it('[AN04] returns ok:false on non-already-exists failure', async () => {
    const mall = fakeMall({ failOn: ':_cmc:apps:my-app:collectors' });
    const r = await provisionAnchorStreams({
      userId: 'u1',
      scopeStreamId: ':_cmc:apps:my-app',
      peerSlug: 'alice--pryv-me',
      mall,
    });
    assert.equal(r.ok, false);
    assert.equal(r.failedStreamId, ':_cmc:apps:my-app:collectors');
    assert.ok(/boom/.test(r.failureMessage));
  });

  it('[AN05] chat false creates both parents and the collectors leaf, no chat leaf', async () => {
    const mall = fakeMall();
    const r = await provisionAnchorStreams({
      userId: 'u1',
      scopeStreamId: ':_cmc:apps:my-app:campaign-2026',
      peerSlug: 'alice--pryv-me',
      mall,
      chat: false,
    });
    assert.equal(r.ok, true);
    assert.deepEqual(r.created, [
      ':_cmc:apps:my-app:campaign-2026:chats',
      ':_cmc:apps:my-app:campaign-2026:collectors',
      ':_cmc:apps:my-app:campaign-2026:collectors:alice--pryv-me',
    ]);
    assert.ok(!mall.calls.streamsCreated.some((s) => s.id === ':_cmc:apps:my-app:campaign-2026:chats:alice--pryv-me'));
  });

  describe('the identity stamp of the per-peer leaves', () => {
    const SCOPE = ':_cmc:apps:my-app';
    const SLUG = 'bob--clinic-example-com';
    const CHAT = SCOPE + ':chats:' + SLUG;
    const COLLECTOR = SCOPE + ':collectors:' + SLUG;
    const DOTTED = { username: 'bob', host: 'clinic.example.com' };
    const DASHED = { username: 'Bob', host: 'clinic-example.com' };
    const stampOf = (who) => ({ cmc: { kind: 'channel', counterparty: { username: who.username.toLowerCase(), host: who.host } } });

    /** A streams store: a create on an existing id fails, reads and partial updates work. */
    function storeMall (existing = {}) {
      const rows = new Map(Object.entries(existing).map(([id, s]) => [id, { id, ...structuredClone(s) }]));
      const calls = { created: [], updated: [] };
      return {
        calls,
        rows,
        streams: {
          async create (_userId, params) {
            calls.created.push(params);
            if (rows.has(params.id)) { const e = new Error('exists'); e.id = 'item-already-exists'; throw e; }
            rows.set(params.id, structuredClone(params));
            return { id: params.id };
          },
          async getOneWithNoChildren (_userId, id) { return rows.has(id) ? structuredClone(rows.get(id)) : null; },
          async update (_userId, params) {
            calls.updated.push(params);
            rows.set(params.id, { ...rows.get(params.id), ...structuredClone(params) });
            return rows.get(params.id);
          },
        },
      };
    }
    const provision = (mall, owner) => provisionAnchorStreams({ userId: 'u1', scopeStreamId: SCOPE, peerSlug: SLUG, mall, owner });

    it('[SLGCB] created with the stamp; another stamp refuses a new relationship on the collectors leaf, before the chat leaf', async () => {
      const mall = storeMall();
      const r = await provision(mall, { counterparty: DOTTED, enforce: true, vouchedFor: [], stamp: 'write' });
      assert.equal(r.ok, true);
      assert.deepEqual(r.created, [SCOPE + ':chats', SCOPE + ':collectors', COLLECTOR, CHAT], 'the collectors leaf (the lock) first');
      assert.deepEqual(mall.rows.get(CHAT).clientData, stampOf(DOTTED));
      assert.deepEqual(mall.rows.get(COLLECTOR).clientData, stampOf(DOTTED));
      assert.equal(mall.rows.get(SCOPE + ':chats').clientData, undefined, 'parents carry no stamp');

      // Another identity, a new relationship: refused, the chat leaf not touched.
      const before = mall.calls.created.length;
      const refused = await provision(mall, { counterparty: DASHED, enforce: true, vouchedFor: [], stamp: 'write' });
      assert.equal(refused.ok, false);
      assert.equal(refused.conflict, true);
      assert.equal(refused.failedStreamId, COLLECTOR);
      assert.ok(!mall.calls.created.slice(before).some((s) => s.id === CHAT), 'the chat leaf is not tried');
      assert.equal(mall.calls.updated.length, 0);

      // Vouched by another spelling than the stamp's: still refused.
      const third = await provision(mall, { counterparty: DASHED, enforce: true, vouchedFor: [{ username: 'bob', host: 'clinic.example.com:8443' }], stamp: 'write' });
      assert.equal(third.conflict, true);

      // Vouched by the stamp's spelling (same account, other spelling): the stamp is replaced.
      const vouched = await provision(mall, { counterparty: DASHED, enforce: true, vouchedFor: [DOTTED], stamp: 'write' });
      assert.equal(vouched.ok, true);
      assert.deepEqual(mall.rows.get(COLLECTOR).clientData, stampOf(DASHED));

      // Not enforced (a relationship that already exists): left as it is.
      const kept = await provision(mall, { counterparty: DOTTED, enforce: false, vouchedFor: [], stamp: 'keep' });
      assert.equal(kept.ok, true);
      assert.deepEqual(mall.rows.get(COLLECTOR).clientData, stampOf(DASHED));
    });

    it('[SLGCP] the race loser with chat leaves no chat leaf behind', async () => {
      // The winner, without chat, made only the collectors leaf.
      const mall = storeMall();
      await provisionAnchorStreams({ userId: 'u1', scopeStreamId: SCOPE, peerSlug: SLUG, mall, chat: false, owner: { counterparty: DOTTED, enforce: true, vouchedFor: [], stamp: 'write' } });
      const loser = await provision(mall, { counterparty: DASHED, enforce: true, vouchedFor: [], stamp: 'write' });
      assert.equal(loser.conflict, true);
      assert.equal(mall.rows.has(CHAT), false, 'no chat leaf stamped by the loser');
    });

    it('[SLGCQ] an existing leaf that does not read back is never taken by a new relationship', async () => {
      const mall = storeMall({ [COLLECTOR]: { parentId: SCOPE + ':collectors', ...{ clientData: stampOf(DOTTED) } } });
      mall.streams.getOneWithNoChildren = async () => null;
      const nullRead = await provision(mall, { counterparty: DASHED, enforce: true, vouchedFor: [], stamp: 'write' });
      assert.equal(nullRead.ok, false);
      assert.equal(nullRead.unverified, true);
      assert.equal(nullRead.peerLeafFailed, true);
      // Not new (a relationship it holds): passes as before.
      assert.equal((await provision(mall, { counterparty: DOTTED, enforce: false, vouchedFor: [], stamp: 'keep' })).ok, true);
      mall.streams.getOneWithNoChildren = async () => { throw new Error('storage down'); };
      const thrown = await provision(mall, { counterparty: DASHED, enforce: true, vouchedFor: [], stamp: 'write' });
      assert.equal(thrown.unverified, true);
      assert.equal(thrown.peerLeafFailed, true);
    });

    it('[SLGCJ] an unstamped leaf is stamped on `write`, other clientData kept, untrashed', async () => {
      const mall = storeMall({
        [COLLECTOR]: { parentId: SCOPE + ':collectors', clientData: { app: { color: 'red' } }, trashed: true },
        [CHAT]: { parentId: SCOPE + ':chats' },
      });
      const r = await provision(mall, { counterparty: DOTTED, enforce: true, vouchedFor: [], stamp: 'write' });
      assert.equal(r.ok, true);
      assert.deepEqual(mall.rows.get(COLLECTOR).clientData, { app: { color: 'red' }, ...stampOf(DOTTED) });
      assert.equal(mall.rows.get(COLLECTOR).trashed, false);
      assert.deepEqual(mall.rows.get(CHAT).clientData, stampOf(DOTTED));
      // `keep`: an unstamped leaf stays unstamped.
      const mall2 = storeMall({ [COLLECTOR]: { parentId: SCOPE + ':collectors' } });
      await provision(mall2, { counterparty: DOTTED, enforce: false, vouchedFor: [], stamp: 'keep' });
      assert.equal(mall2.rows.get(COLLECTOR).clientData, undefined);
      // A stamp update that fails does not fail the provisioning.
      const mall3 = storeMall({ [COLLECTOR]: { parentId: SCOPE + ':collectors' } });
      mall3.streams.update = async () => { throw new Error('storage down'); };
      assert.equal((await provision(mall3, { counterparty: DOTTED, enforce: true, vouchedFor: [], stamp: 'write' })).ok, true);
    });

    it('[SLGCK] without an owner: the payloads of today, no stamp', async () => {
      const mall = storeMall();
      const r = await provisionAnchorStreams({ userId: 'u1', scopeStreamId: SCOPE, peerSlug: SLUG, mall });
      assert.equal(r.ok, true);
      for (const s of mall.calls.created) assert.equal(s.clientData, undefined, s.id);
    });
  });
});
