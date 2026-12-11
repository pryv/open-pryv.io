/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * [DVER] the verdict on a delegate account (pure module, fake lookups): does
 * the account behind the delegate's name still hold the relationship?
 */

const assert = require('node:assert/strict');
const C = require('../src/constants.ts');
const { verifyDelegate, mirrorStatusAnswer } = require('../src/verify.ts');

const NOW = 1_700_000_000;
const OLD = NOW - C.DELEGATE_VERIFY_GRACE_SECONDS - 1;

function anchor (extra = {}) {
  return {
    relId: 'rel-1',
    delegate: { username: 'alice', hostSlug: 'h', ...(extra.userId != null ? { userId: extra.userId } : {}) },
    status: C.STATUS.ACTIVE,
    requestedAt: OLD,
    activatedAt: extra.activatedAt ?? OLD,
    notifyApiEndpoint: extra.notifyApiEndpoint === undefined ? 'https://ntf@core-a.example.com/alice/' : extra.notifyApiEndpoint,
  };
}

function deps ({ located, mirror = null, answer = { ok: true, status: 200, body: { status: 'active', userId: 'id-a' } } } = {}) {
  const calls = { locate: [], mirror: [], peer: [] };
  return {
    calls,
    now: () => NOW,
    locate: async (u) => { calls.locate.push(u); if (located instanceof Error) throw located; return located; },
    localMirrorStatus: async (userId, relId) => { calls.mirror.push([userId, relId]); return mirror; },
    askDelegateSide: async (endpoint) => { calls.peer.push(endpoint); return answer; },
  };
}

describe('[DVER] verdict on the delegate account of a relationship', function () {
  it('[DVER01] name free on the platform: gone (name-free), nothing asked', async function () {
    const d = deps({ located: { found: false, isSelf: false } });
    assert.deepEqual(await verifyDelegate(d, anchor()), { verdict: 'gone', reason: 'name-free' });
    assert.equal(d.calls.peer.length, 0);
  });

  it('[DVER02] a lookup failure throws, never gone', async function () {
    await assert.rejects(verifyDelegate(deps({ located: new Error('platform down') }), anchor()), /platform down/);
  });

  it('[DVER03] same core: the mirror of the relationship in the account holding the name decides', async function () {
    const here = { found: true, isSelf: true, userId: 'id-a' };
    assert.deepEqual(await verifyDelegate(deps({ located: here, mirror: 'active' }), anchor()), { verdict: 'ok', reason: 'holds-relationship', userId: 'id-a' });
    assert.equal((await verifyDelegate(deps({ located: here, mirror: 'invite' }), anchor())).verdict, 'ok', 'an accept in flight');
    assert.deepEqual(await verifyDelegate(deps({ located: here, mirror: null }), anchor()), { verdict: 'gone', reason: 'no-relationship' });
    assert.deepEqual(await verifyDelegate(deps({ located: here, mirror: 'stale' }), anchor()), { verdict: 'gone', reason: 'no-relationship' });
  });

  it('[DVER04] same core, the anchor names another account id: gone (other-account) without reading a mirror', async function () {
    const d = deps({ located: { found: true, isSelf: true, userId: 'id-new' }, mirror: 'active' });
    assert.deepEqual(await verifyDelegate(d, anchor({ userId: 'id-a' })), { verdict: 'gone', reason: 'other-account' });
    assert.equal(d.calls.mirror.length, 0);
  });

  it('[DVER05] within the grace after activation a missing record is not judged', async function () {
    const d = deps({ located: { found: true, isSelf: true, userId: 'id-a' }, mirror: null });
    assert.deepEqual(await verifyDelegate(d, anchor({ activatedAt: NOW - 5 })), { verdict: 'unknown', reason: 'within-grace' });
  });

  it('[DVER06] another core: the delegate side\'s answer decides; its id is compared with the anchor\'s', async function () {
    const there = { found: true, isSelf: false };
    const ok = deps({ located: there });
    assert.deepEqual(await verifyDelegate(ok, anchor()), { verdict: 'ok', reason: 'holds-relationship', userId: 'id-a' });
    assert.deepEqual(ok.calls.peer, ['https://ntf@core-a.example.com/alice/'], 'asked with the notify endpoint');
    const none = deps({ located: there, answer: { ok: true, status: 200, body: { status: 'none', userId: 'id-a' } } });
    assert.deepEqual(await verifyDelegate(none, anchor()), { verdict: 'gone', reason: 'no-relationship' });
    const other = deps({ located: there });
    assert.deepEqual(await verifyDelegate(other, anchor({ userId: 'id-old' })), { verdict: 'gone', reason: 'other-account' });
  });

  it('[DVER07] another core: the notify credential refused (invalid-access-token, 401 or 403) is gone; any other refusal is unknown', async function () {
    const there = { found: true, isSelf: false };
    for (const status of [401, 403]) {
      const d = deps({ located: there, answer: { ok: false, status, body: { error: { id: 'invalid-access-token' } } } });
      assert.deepEqual(await verifyDelegate(d, anchor()), { verdict: 'gone', reason: 'credential-refused' }, String(status));
    }
    const cases = [
      [{ ok: false, status: 404, body: { error: { id: 'unknown-resource' } } }, 'route-absent'],
      [{ ok: false, status: 421, body: { error: { id: 'wrong-core' } } }, 'peer-421'],
      [{ ok: false, status: 500, body: null }, 'peer-500'],
      [{ ok: false, status: 0 }, 'unreachable'],
      [{ ok: false, status: 403, body: { error: { id: 'account-suspended' } } }, 'peer-403'],
      [{ ok: true, status: 200, body: { status: 'active' } }, 'malformed-answer'],
      [{ ok: true, status: 200, body: { status: 'whatever', userId: 'x' } }, 'malformed-answer'],
    ];
    for (const [answer, reason] of cases) {
      assert.deepEqual(await verifyDelegate(deps({ located: there, answer }), anchor()), { verdict: 'unknown', reason }, JSON.stringify(answer));
    }
  });

  it('[DVER08] another core with no notify endpoint, or an anchor not active: unknown, nothing asked', async function () {
    const d = deps({ located: { found: true, isSelf: false } });
    assert.equal((await verifyDelegate(d, anchor({ notifyApiEndpoint: null }))).verdict, 'unknown');
    assert.equal((await verifyDelegate(d, { ...anchor(), status: C.STATUS.STALE })).verdict, 'unknown');
    assert.equal(d.calls.peer.length, 0);
  });

  it('[DVER09] the delegate side\'s answer: the mirror status or none, and the account id', function () {
    assert.deepEqual(mirrorStatusAnswer('active', 'id-a'), { status: 'active', userId: 'id-a' });
    assert.deepEqual(mirrorStatusAnswer(null, 'id-a'), { status: 'none', userId: 'id-a' });
    assert.deepEqual(mirrorStatusAnswer('bogus', 'id-a'), { status: 'none', userId: 'id-a' });
  });
});
