/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * Delegate PAT mint tests (issueToken on B, getToken wrapper on A).
 *
 * Pure module: the session mint and all storage arrive via injected deps. The
 * fake mall here HONOURS an explicit access `token` (the real mall accesses
 * adapter does — the PAT token IS the session id) and stamps `apiEndpoint` from
 * the current token, exactly like the adapter, so token rotation on re-issue is
 * observable.
 */

const assert = require('node:assert/strict');
const C = require('../src/constants.ts');
const patMint = require('../src/patMint.ts');
const attach = require('../src/attach.ts');
const detach = require('../src/detach.ts');
const store = require('../src/store.ts');
const { fakeUpdateWithMerge } = require('./_fake-mall.cjs');

const USER_B = 'user-b-id';
const USER_A = 'user-a-id';
const NAME_B = 'bob';
const NAME_A = 'alice';
const HOST = 'core.example.com';
const HOST_SLUG = 'core-example-com';

function nowSeconds () { return 1_700_000_000; }

// ---- fake mall honouring explicit access tokens -----------------------------

function makeFakeMall () {
  const events = new Map();
  const accesses = new Map();
  let eid = 0;
  let aid = 0;
  const nameFor = (userId) => (userId === USER_B ? NAME_B : NAME_A);
  const endpoint = (userId, token) => 'https://' + token + '@' + HOST + '/' + nameFor(userId) + '/';
  function userEvents (userId) { if (!events.has(userId)) events.set(userId, []); return events.get(userId); }
  function userAccesses (userId) { if (!accesses.has(userId)) accesses.set(userId, []); return accesses.get(userId); }

  return {
    _events: events,
    _accesses: accesses,
    streams: { async create () { return {}; }, async delete () { return {}; } },
    events: {
      async create (userId, params) {
        const ev = { id: params.id ?? 'ev' + (++eid), streamIds: params.streamIds, type: params.type, time: params.time, content: params.content };
        userEvents(userId).push(ev);
        return ev;
      },
      async get (userId, params = {}) {
        let list = userEvents(userId).slice();
        if (Array.isArray(params.streams)) {
          const wanted = params.streams.flatMap((q) => (typeof q === 'string' ? [q] : (q?.any || [])));
          list = list.filter((e) => (e.streamIds || []).some((s) => wanted.includes(s)));
        }
        if (Array.isArray(params.types)) list = list.filter((e) => params.types.includes(e.type));
        return list;
      },
      async update (userId, params) {
        const list = userEvents(userId);
        const idx = list.findIndex((e) => e.id === params.id);
        if (idx >= 0) list[idx] = { ...list[idx], ...params, content: params.content ?? list[idx].content };
        return list[idx];
      },
      async updateWithMerge (userId, eventId, merge, transaction, opts) { return fakeUpdateWithMerge(this, userId, eventId, merge, transaction, opts); },
      async delete (userId, params) {
        const list = userEvents(userId);
        const idx = list.findIndex((e) => e.id === params.id);
        if (idx >= 0) list.splice(idx, 1);
        return {};
      },
    },
    accesses: {
      async create (userId, params) {
        const token = params.token ?? ('tok' + (++aid));
        const access = {
          id: 'acc' + (++aid),
          token,
          apiEndpoint: endpoint(userId, token),
          type: params.type,
          name: params.name,
          permissions: params.permissions || [],
          clientData: params.clientData || null,
          expires: params.expires ?? null,
        };
        userAccesses(userId).push(access);
        return access;
      },
      async get (userId) { return userAccesses(userId).slice(); },
      async update (userId, params) {
        const list = userAccesses(userId);
        const idx = list.findIndex((a) => a.id === params.id);
        if (idx < 0) return null;
        // As the adapter: the generic update never writes a token, an id or an integrity.
        const { token: _t, id: _i, integrity: _g, ...allowed } = params.update || {};
        const merged = { ...list[idx], ...allowed };
        if (merged.token != null) merged.apiEndpoint = endpoint(userId, merged.token);
        list[idx] = merged;
        return merged;
      },
      // As the adapter: a delegate PAT only, compare-and-set on the previous token.
      async rotateDelegateToken (userId, params) {
        const list = userAccesses(userId);
        const idx = list.findIndex((a) => a.id === params.id);
        if (idx < 0) throw new Error('no access ' + params.id);
        const row = list[idx];
        if (row.type !== 'personal' || row.clientData?.delegation?.kind !== C.CLIENTDATA_KIND.DELEGATE_PAT) throw new Error('only a delegate token access');
        let rotated = false;
        if (row.token === params.previousToken && this._beforeRotate != null) await this._beforeRotate(row);
        if (row.token === params.previousToken) {
          list[idx] = { ...row, token: params.token, apiEndpoint: endpoint(userId, params.token) };
          rotated = true;
        }
        return { rotated, access: { ...list[idx] } };
      },
      async delete (userId, params) {
        const list = userAccesses(userId);
        const idx = list.findIndex((a) => a.id === params.id);
        if (idx >= 0) list.splice(idx, 1);
        return {};
      },
    },
  };
}

// ---- session mint fake (getMatching-else-generate) --------------------------

function makeSessionMint () {
  const sessions = new Map(); // "username|appId" -> sessionId (the one getMatching answers)
  const live = new Set();
  const destroyed = [];
  let sid = 0;
  const fn = async function mintSession (username, appId) {
    const key = username + '|' + appId;
    if (sessions.has(key) && !fn._forceNew) return sessions.get(key);
    fn._forceNew = false;
    const id = 'sess-' + (++sid);
    sessions.set(key, id);
    live.add(id);
    return id;
  };
  fn._sessions = sessions;
  fn._destroyed = destroyed;
  fn._expire = (username, appId) => { live.delete(sessions.get(username + '|' + appId)); sessions.delete(username + '|' + appId); };
  fn.alive = async (id) => live.has(id);
  fn.destroy = async (id) => {
    live.delete(id);
    destroyed.push(id);
    for (const [k, v] of sessions) if (v === id) sessions.delete(k);
  };
  return fn;
}

// ---- anchor / mirror seeding ------------------------------------------------

async function seedActiveAnchor (mall, opts = {}) {
  const relId = opts.relId || 'rel-1';
  return store.createAnchor(mall, USER_B, {
    relId,
    delegate: { username: NAME_A, hostSlug: HOST_SLUG },
    status: opts.status || C.STATUS.ACTIVE,
    requestedAt: nowSeconds(),
    activatedAt: nowSeconds(),
  }, nowSeconds);
}

async function seedActiveMirror (mall, opts = {}) {
  const relId = opts.relId || 'rel-1';
  return store.createMirror(mall, USER_A, {
    relId,
    controlled: { username: NAME_B, hostSlug: HOST_SLUG },
    status: opts.status || C.STATUS.ACTIVE,
    controlApiEndpoint: opts.controlApiEndpoint ?? 'https://ctltoken@' + HOST + '/' + NAME_B + '/',
    requestedAt: nowSeconds(),
    activatedAt: nowSeconds(),
  }, nowSeconds);
}

function issueDeps (mall, mintSession) {
  return { mall, now: nowSeconds, mintSession, sessionAlive: mintSession.alive, destroySession: mintSession.destroy };
}

// -------------------------------------------------------------------- tests

describe('delegation PAT mint (issueToken)', function () {
  it('mints a session-backed personal access with the delegate-pat marker', async function () {
    const mall = makeFakeMall();
    const mintSession = makeSessionMint();
    await seedActiveAnchor(mall);

    const res = await patMint.handleIssueToken(issueDeps(mall, mintSession), {
      bUserId: USER_B, bUsername: NAME_B, relId: 'rel-1',
    });

    assert.ok(res.token, 'a token is returned');
    assert.ok(res.apiEndpoint.includes(res.token), 'apiEndpoint carries the PAT token');
    assert.ok(res.apiEndpoint.includes(NAME_B), 'apiEndpoint targets the controlled account');

    const pats = (await mall.accesses.get(USER_B)).filter((a) => a.clientData?.delegation?.kind === C.CLIENTDATA_KIND.DELEGATE_PAT);
    assert.equal(pats.length, 1, 'exactly one PAT');
    const pat = pats[0];
    assert.equal(pat.type, 'personal', 'PAT is a personal-class access');
    assert.equal(pat.token, res.token, 'access token IS the session id');
    assert.equal(pat.name, 'delegation:' + NAME_A + '@' + HOST_SLUG, 'name is the login appId');
    assert.equal(pat.clientData.delegation.relId, 'rel-1');
    assert.equal(pat.clientData.delegation.delegate.username, NAME_A);
    assert.equal(pat.clientData.delegation.delegate.hostSlug, HOST_SLUG);
    assert.deepEqual(pat.permissions, [], 'no stream permissions — a personal token needs none');
  });

  it('records lastTokenIssuedAt + patAccessId on the anchor', async function () {
    const mall = makeFakeMall();
    const mintSession = makeSessionMint();
    await seedActiveAnchor(mall);

    await patMint.handleIssueToken(issueDeps(mall, mintSession), { bUserId: USER_B, bUsername: NAME_B, relId: 'rel-1' });

    const anchor = await store.findAnchorByRelId(mall, USER_B, 'rel-1');
    assert.equal(anchor.content.lastTokenIssuedAt, nowSeconds());
    const pats = (await mall.accesses.get(USER_B)).filter((a) => a.clientData?.delegation?.kind === C.CLIENTDATA_KIND.DELEGATE_PAT);
    assert.equal(anchor.content.patAccessId, pats[0].id, 'anchor points at the PAT access');
  });

  it('idempotent re-issue returns the SAME token and never a second access or session', async function () {
    const mall = makeFakeMall();
    const mintSession = makeSessionMint();
    await seedActiveAnchor(mall);

    const first = await patMint.handleIssueToken(issueDeps(mall, mintSession), { bUserId: USER_B, bUsername: NAME_B, relId: 'rel-1' });
    const second = await patMint.handleIssueToken(issueDeps(mall, mintSession), { bUserId: USER_B, bUsername: NAME_B, relId: 'rel-1' });

    assert.equal(second.token, first.token, 're-issue reuses the live session token');
    const pats = (await mall.accesses.get(USER_B)).filter((a) => a.clientData?.delegation?.kind === C.CLIENTDATA_KIND.DELEGATE_PAT);
    assert.equal(pats.length, 1, 'still exactly one PAT access');
    assert.equal(mintSession._sessions.size, 1, 'still exactly one session');
  });

  it('re-issue after session expiry rotates the token on the SAME access', async function () {
    const mall = makeFakeMall();
    const mintSession = makeSessionMint();
    await seedActiveAnchor(mall);

    const first = await patMint.handleIssueToken(issueDeps(mall, mintSession), { bUserId: USER_B, bUsername: NAME_B, relId: 'rel-1' });
    mintSession._expire(NAME_B, 'delegation:' + NAME_A + '@' + HOST_SLUG);
    const second = await patMint.handleIssueToken(issueDeps(mall, mintSession), { bUserId: USER_B, bUsername: NAME_B, relId: 'rel-1' });

    assert.notEqual(second.token, first.token, 'a fresh session mints a fresh token');
    const pats = (await mall.accesses.get(USER_B)).filter((a) => a.clientData?.delegation?.kind === C.CLIENTDATA_KIND.DELEGATE_PAT);
    assert.equal(pats.length, 1, 'the same access is reused (token rotated)');
    assert.equal(pats[0].token, second.token, 'access carries the rotated token');
    assert.ok(second.apiEndpoint.includes(second.token), 'apiEndpoint reflects the rotated token');
  });

  describe('[DPRT] token rotation after the session ended', function () {
    const APP_ID = 'delegation:' + NAME_A + '@' + HOST_SLUG;
    const userInfo = (apiEndpoint) => new URL(apiEndpoint).username;
    function pats (mall) {
      return (mall._accesses.get(USER_B) || []).filter((a) => a.clientData?.delegation?.kind === C.CLIENTDATA_KIND.DELEGATE_PAT);
    }

    it('[DPRT1] the rotation goes through the narrow path: the generic update is never handed a token; token and endpoint agree', async function () {
      const mall = makeFakeMall();
      const mintSession = makeSessionMint();
      await seedActiveAnchor(mall);
      const first = await patMint.handleIssueToken(issueDeps(mall, mintSession), { bUserId: USER_B, bUsername: NAME_B, relId: 'rel-1' });
      const updates = [];
      const update = mall.accesses.update;
      mall.accesses.update = async function (userId, params) { updates.push(params.update); return update.call(this, userId, params); };
      mintSession._expire(NAME_B, APP_ID);
      const second = await patMint.handleIssueToken(issueDeps(mall, mintSession), { bUserId: USER_B, bUsername: NAME_B, relId: 'rel-1' });
      assert.notEqual(second.token, first.token);
      assert.equal(userInfo(second.apiEndpoint), second.token, 'the endpoint carries the answered token');
      assert.equal(pats(mall)[0].token, second.token);
      assert.ok(updates.length > 0 && updates.every((u) => !('token' in u)), JSON.stringify(updates));
      const anchor = await store.findAnchorByRelId(mall, USER_B, 'rel-1');
      assert.equal(anchor.content.patAccessId, pats(mall)[0].id, 'the same access, still the anchor\'s');
    });

    it('[DPRT2] a concurrent issue rotated first: its (live) token is answered, with the endpoint carrying it', async function () {
      const mall = makeFakeMall();
      const mintSession = makeSessionMint();
      await seedActiveAnchor(mall);
      await patMint.handleIssueToken(issueDeps(mall, mintSession), { bUserId: USER_B, bUsername: NAME_B, relId: 'rel-1' });
      mintSession._expire(NAME_B, APP_ID);
      mall.accesses._beforeRotate = async (row) => { row.token = 'sess-concurrent'; mall.accesses._beforeRotate = null; };
      const res = await patMint.handleIssueToken(issueDeps(mall, mintSession), { bUserId: USER_B, bUsername: NAME_B, relId: 'rel-1' });
      assert.equal(res.token, 'sess-concurrent');
      assert.equal(userInfo(res.apiEndpoint), 'sess-concurrent');
      assert.equal(pats(mall)[0].token, 'sess-concurrent');
      assert.deepEqual(mintSession._destroyed, ['sess-2'], 'the losing issue\'s own session is ended');
    });

    it('[DPRT4] the stored token\'s session is alive while the mint answers another one: the live token is kept, the other session ended', async function () {
      const mall = makeFakeMall();
      const mintSession = makeSessionMint();
      await seedActiveAnchor(mall);
      const first = await patMint.handleIssueToken(issueDeps(mall, mintSession), { bUserId: USER_B, bUsername: NAME_B, relId: 'rel-1' });
      mintSession._forceNew = true; // a second live session of the same account and appId (two issues raced earlier)
      const second = await patMint.handleIssueToken(issueDeps(mall, mintSession), { bUserId: USER_B, bUsername: NAME_B, relId: 'rel-1' });
      assert.equal(second.token, first.token, 'the live token another client holds is kept');
      assert.equal(userInfo(second.apiEndpoint), first.token);
      assert.equal(pats(mall)[0].token, first.token);
      assert.deepEqual(mintSession._destroyed, ['sess-2']);
      assert.equal(await mintSession.alive(first.token), true);
      // The next issue resolves the live session again: no flip.
      const third = await patMint.handleIssueToken(issueDeps(mall, mintSession), { bUserId: USER_B, bUsername: NAME_B, relId: 'rel-1' });
      assert.equal(third.token, first.token);
    });

    it('[DPRT5] a personal access of the delegate token\'s name that is not a delegate token is neither rotated nor marked: 409', async function () {
      const mall = makeFakeMall();
      const mintSession = makeSessionMint();
      await seedActiveAnchor(mall);
      await mall.accesses.create(USER_B, { type: 'personal', name: APP_ID, token: 'own-login', clientData: {} });
      await assert.rejects(
        patMint.handleIssueToken(issueDeps(mall, mintSession), { bUserId: USER_B, bUsername: NAME_B, relId: 'rel-1' }),
        (e) => e.id === 'delegation-creation-failed' && e.httpStatus === 409);
      const row = mall._accesses.get(USER_B).find((a) => a.name === APP_ID);
      assert.equal(row.token, 'own-login');
      assert.deepEqual(row.clientData, {});
    });

    it('[DPRT3] a first issue racing another one (duplicate on create) answers the stored token, not its own', async function () {
      const mall = makeFakeMall();
      const mintSession = makeSessionMint();
      await seedActiveAnchor(mall);
      const create = mall.accesses.create;
      mall.accesses.create = async function (userId, params) {
        mall.accesses.create = create;
        await create.call(this, userId, { ...params, token: 'sess-other' });
        throw Object.assign(new Error('already exists'), { id: 'item-already-exists' });
      };
      const res = await patMint.handleIssueToken(issueDeps(mall, mintSession), { bUserId: USER_B, bUsername: NAME_B, relId: 'rel-1' });
      assert.equal(res.token, 'sess-other');
      assert.equal(userInfo(res.apiEndpoint), 'sess-other');
      assert.equal(pats(mall).length, 1);
      assert.deepEqual(mintSession._destroyed, ['sess-1'], 'this issue\'s own session is ended');
    });

    it('[ZRVPM1] the delegate token access deleted while its marker is refreshed (update refused with unknown-resource): 502 delegation-creation-failed; another error is thrown as it is', async function () {
      for (const [error, check] of [
        [Object.assign(new Error('no access to update'), { id: 'unknown-resource', name: 'AccessGoneError' }), (e) => e.id === 'delegation-creation-failed' && e.httpStatus === 502],
        [new Error('storage down'), (e) => e.message === 'storage down'],
      ]) {
        const mall = makeFakeMall();
        const mintSession = makeSessionMint();
        await seedActiveAnchor(mall);
        await patMint.handleIssueToken(issueDeps(mall, mintSession), { bUserId: USER_B, bUsername: NAME_B, relId: 'rel-1' });
        mall.accesses.update = async function () { throw error; };
        await assert.rejects(
          patMint.handleIssueToken(issueDeps(mall, mintSession), { bUserId: USER_B, bUsername: NAME_B, relId: 'rel-1' }),
          check);
      }
    });
  });

  it('rejects when the anchor is not active', async function () {
    const mall = makeFakeMall();
    const mintSession = makeSessionMint();
    await seedActiveAnchor(mall, { status: C.STATUS.INVITE });
    await assert.rejects(
      patMint.handleIssueToken(issueDeps(mall, mintSession), { bUserId: USER_B, bUsername: NAME_B, relId: 'rel-1' }),
      (e) => e.id === 'delegation-not-active');
  });

  it('rejects when the relationship is unknown', async function () {
    const mall = makeFakeMall();
    const mintSession = makeSessionMint();
    await assert.rejects(
      patMint.handleIssueToken(issueDeps(mall, mintSession), { bUserId: USER_B, bUsername: NAME_B, relId: 'nope' }),
      (e) => e.id === 'delegation-not-active');
  });

  it('rejects a delegate-identity mismatch and derives appId/marker from the anchor', async function () {
    const mall = makeFakeMall();
    const mintSession = makeSessionMint();
    await seedActiveAnchor(mall);
    await assert.rejects(
      patMint.handleIssueToken(issueDeps(mall, mintSession), { bUserId: USER_B, bUsername: NAME_B, relId: 'rel-1', expectDelegateUsername: 'mallory' }),
      (e) => e.id === 'delegation-delegate-mismatch');
    // Correct (case-insensitive) name → accepted; marker carries the anchor's values.
    const res = await patMint.handleIssueToken(issueDeps(mall, mintSession), { bUserId: USER_B, bUsername: NAME_B, relId: 'rel-1', expectDelegateUsername: NAME_A.toUpperCase() });
    assert.ok(res.token);
  });

  describe('[DPGN] the delegate account is gone', function () {
    async function seedAnchorWithId (mall) {
      return store.createAnchor(mall, USER_B, {
        relId: 'rel-1',
        delegate: { username: NAME_A, hostSlug: HOST_SLUG, userId: USER_A },
        status: C.STATUS.ACTIVE,
        requestedAt: nowSeconds(),
        activatedAt: nowSeconds(),
      }, nowSeconds);
    }
    function pats (mall) {
      return (mall._accesses.get(USER_B) || []).filter((a) => a.clientData?.delegation?.kind === C.CLIENTDATA_KIND.DELEGATE_PAT);
    }

    const verdict = (v, extra = {}) => async () => ({ verdict: v, reason: 'test', ...extra });

    it('[DPGN1] no token is issued and the anchor turns stale', async function () {
      const mall = makeFakeMall();
      await seedAnchorWithId(mall);
      const asked = [];
      const deps = { ...issueDeps(mall, makeSessionMint()), verifyDelegate: async (a) => { asked.push(a.delegate); return { verdict: 'gone', reason: 'test' }; } };
      await assert.rejects(
        patMint.handleIssueToken(deps, { bUserId: USER_B, bUsername: NAME_B, relId: 'rel-1', expectDelegateUsername: NAME_A }),
        (e) => e.id === 'delegation-not-active' && e.httpStatus === 410);
      assert.deepEqual(asked, [{ username: NAME_A, hostSlug: HOST_SLUG, userId: USER_A }], 'the check gets the anchor, the delegate\'s id included');
      assert.equal(pats(mall).length, 0, 'no PAT minted');
      const anchor = await store.findAnchorByRelId(mall, USER_B, 'rel-1');
      assert.equal(anchor.content.status, C.STATUS.STALE);
      // And it stays refused, without asking again.
      await assert.rejects(
        patMint.handleIssueToken({ ...deps, verifyDelegate: verdict('ok') }, { bUserId: USER_B, bUsername: NAME_B, relId: 'rel-1' }),
        (e) => e.id === 'delegation-not-active');
    });

    it('[DVI01] verdict gone: 410, nothing minted, the token issued before, its session and the control access retired', async function () {
      const mall = makeFakeMall();
      const mintSession = makeSessionMint();
      await seedAnchorWithId(mall);
      await store.mintMarkerAccess(mall, USER_B, {
        name: '__deleg-ctl-rel-1', clientDataDelegation: { kind: C.CLIENTDATA_KIND.CONTROL, relId: 'rel-1', delegate: { username: NAME_A, hostSlug: HOST_SLUG } },
      });
      const first = await patMint.handleIssueToken({ ...issueDeps(mall, mintSession), verifyDelegate: verdict('ok') }, { bUserId: USER_B, bUsername: NAME_B, relId: 'rel-1' });
      await assert.rejects(
        patMint.handleIssueToken({ ...issueDeps(mall, mintSession), verifyDelegate: verdict('gone') }, { bUserId: USER_B, bUsername: NAME_B, relId: 'rel-1' }),
        (e) => e.id === 'delegation-not-active' && e.httpStatus === 410);
      assert.equal(pats(mall).length, 0, 'the token issued before is deleted');
      assert.ok(mintSession._destroyed.includes(first.token), 'and its session ended');
      assert.deepEqual((mall._accesses.get(USER_B) || []).filter((a) => a.clientData?.delegation != null), [], 'the control access is gone');
      assert.equal((await store.findAnchorByRelId(mall, USER_B, 'rel-1')).content.status, C.STATUS.STALE);
    });

    it('[DVI02] verdict ok with an account id on an anchor without one: the id and the check time are written', async function () {
      const mall = makeFakeMall();
      await seedActiveAnchor(mall);
      const res = await patMint.handleIssueToken({ ...issueDeps(mall, makeSessionMint()), verifyDelegate: verdict('ok', { userId: USER_A }) },
        { bUserId: USER_B, bUsername: NAME_B, relId: 'rel-1' });
      assert.ok(res.token);
      const anchor = await store.findAnchorByRelId(mall, USER_B, 'rel-1');
      assert.deepEqual(anchor.content.delegate, { username: NAME_A, hostSlug: HOST_SLUG, userId: USER_A });
      assert.equal(anchor.content.delegateVerifiedAt, nowSeconds());
      assert.equal(pats(mall)[0].clientData.delegation.delegate.userId, undefined, 'the id is not stamped into the token marker');
    });

    it('[DVI03] verdict unknown: a token is issued, the anchor is unchanged apart from the usual bookkeeping', async function () {
      const mall = makeFakeMall();
      await seedActiveAnchor(mall);
      const res = await patMint.handleIssueToken({ ...issueDeps(mall, makeSessionMint()), verifyDelegate: verdict('unknown', { userId: USER_A }) },
        { bUserId: USER_B, bUsername: NAME_B, relId: 'rel-1' });
      assert.ok(res.token);
      const anchor = await store.findAnchorByRelId(mall, USER_B, 'rel-1');
      assert.equal(anchor.content.status, C.STATUS.ACTIVE);
      assert.deepEqual(anchor.content.delegate, { username: NAME_A, hostSlug: HOST_SLUG });
      assert.equal(anchor.content.delegateVerifiedAt, undefined);
      assert.equal(anchor.content.lastTokenIssuedAt, nowSeconds());
    });

    it('[DPGN2] a live delegate is issued its token', async function () {
      const mall = makeFakeMall();
      await seedAnchorWithId(mall);
      const deps = { ...issueDeps(mall, makeSessionMint()), verifyDelegate: verdict('ok') };
      const res = await patMint.handleIssueToken(deps, { bUserId: USER_B, bUsername: NAME_B, relId: 'rel-1', expectDelegateUserId: USER_A });
      assert.ok(res.token);
      assert.equal(pats(mall)[0].clientData.delegation.delegate.userId, undefined, 'the account id is not stamped into the PAT marker');
    });

    it('[DPGN3] a caller acting for another account of the same name is refused', async function () {
      const mall = makeFakeMall();
      await seedAnchorWithId(mall);
      await assert.rejects(
        patMint.handleIssueToken(issueDeps(mall, makeSessionMint()), {
          bUserId: USER_B, bUsername: NAME_B, relId: 'rel-1', expectDelegateUsername: NAME_A, expectDelegateUserId: 'another-account-id',
        }),
        (e) => e.id === 'delegation-delegate-mismatch');
      assert.equal(pats(mall).length, 0, 'no PAT minted');
    });

    it('[DPGN4] the account id decides over the name: a delegate that changed its username is issued its token', async function () {
      const mall = makeFakeMall();
      await seedAnchorWithId(mall);
      const res = await patMint.handleIssueToken({ ...issueDeps(mall, makeSessionMint()), verifyDelegate: verdict('ok') }, {
        bUserId: USER_B, bUsername: NAME_B, relId: 'rel-1', expectDelegateUsername: 'alice-renamed', expectDelegateUserId: USER_A,
      });
      assert.ok(res.token);
      // Without an id on one side, the name still decides.
      await assert.rejects(
        patMint.handleIssueToken(issueDeps(mall, makeSessionMint()), { bUserId: USER_B, bUsername: NAME_B, relId: 'rel-1', expectDelegateUsername: 'alice-renamed' }),
        (e) => e.id === 'delegation-delegate-mismatch');
    });
  });
});

describe('delegation PAT wrapper (getToken)', function () {
  function makeCallControl (mall, mintSession) {
    // Same-core direct dispatch: relId → issueToken on B.
    return async function callControl (_controlApiEndpoint, relId) {
      try {
        const res = await patMint.handleIssueToken(issueDeps(mall, mintSession), { bUserId: USER_B, bUsername: NAME_B, relId, expectDelegateUsername: NAME_A });
        return { ok: true, status: 200, body: res };
      } catch (e) {
        return { ok: false, status: e.httpStatus || 500, body: { id: e.id } };
      }
    };
  }

  it('returns the PAT + B apiEndpoint for an active relationship', async function () {
    const mall = makeFakeMall();
    const mintSession = makeSessionMint();
    await seedActiveAnchor(mall);
    await seedActiveMirror(mall);

    const res = await patMint.getToken({ mall, now: nowSeconds, callControl: makeCallControl(mall, mintSession) }, {
      aUserId: USER_A, controlledUsername: NAME_B,
    });
    assert.ok(res.token, 'PAT token returned to A');
    assert.ok(res.apiEndpoint.includes(NAME_B), 'B apiEndpoint returned to A');
    assert.ok(res.apiEndpoint.includes(res.token));
  });

  it('flips the mirror to stale and errors delegation-not-active on a peer 403', async function () {
    const mall = makeFakeMall();
    await seedActiveMirror(mall);
    const callControl = async () => ({ ok: false, status: 403, body: { id: 'invalid-access-token' } });
    await assert.rejects(
      patMint.getToken({ mall, now: nowSeconds, callControl }, { aUserId: USER_A, controlledUsername: NAME_B }),
      (e) => e.id === 'delegation-not-active');
    const mirror = await store.findMirrorByControlled(mall, USER_A, NAME_B);
    assert.equal(mirror.content.status, C.STATUS.STALE, 'mirror reconciled to stale');
  });

  it('[DGTS1] a peer 410 delegation-not-active flips the mirror to stale; another 410 keeps it active', async function () {
    for (const [body, stale] of [
      [{ id: 'delegation-not-active' }, true],
      [{ error: { id: 'delegation-not-active' } }, true],
      [{ id: 'other-gone' }, false],
      [null, false],
    ]) {
      const mall = makeFakeMall();
      await seedActiveMirror(mall);
      const callControl = async () => ({ ok: false, status: 410, body });
      await assert.rejects(
        patMint.getToken({ mall, now: nowSeconds, callControl }, { aUserId: USER_A, controlledUsername: NAME_B }),
        (e) => e.id === (stale ? 'delegation-not-active' : 'delegation-delivery-failed'));
      const mirror = await store.findMirrorByControlled(mall, USER_A, NAME_B);
      assert.equal(mirror.content.status, stale ? C.STATUS.STALE : C.STATUS.ACTIVE, JSON.stringify(body));
    }
  });

  it('[DGTS2] only invalid-access-token (401/403) and 410 delegation-not-active end the relationship: any other refusal answers 503 and keeps the mirror active', async function () {
    for (const [status, body, stale] of [
      [401, { error: { id: 'invalid-access-token' } }, true],
      [403, { id: 'invalid-access-token' }, true],
      [403, { error: { id: 'account-suspended' } }, false],
      [403, { id: 'account-suspended' }, false],
      [403, { id: 'delegation-delegate-mismatch' }, false],
      [403, { error: { id: 'forbidden' } }, false],
      [401, null, false],
      [403, null, false],
    ]) {
      const mall = makeFakeMall();
      await seedActiveMirror(mall);
      const callControl = async () => ({ ok: false, status, body });
      await assert.rejects(
        patMint.getToken({ mall, now: nowSeconds, callControl }, { aUserId: USER_A, controlledUsername: NAME_B }),
        (e) => e.id === (stale ? 'delegation-not-active' : 'delegation-delivery-failed') && e.httpStatus === (stale ? 410 : 503));
      const mirror = await store.findMirrorByControlled(mall, USER_A, NAME_B);
      assert.equal(mirror.content.status, stale ? C.STATUS.STALE : C.STATUS.ACTIVE, status + ' ' + JSON.stringify(body));
    }
  });

  it('[DPTC1] a control call that throws answers 503 without its detail: no control endpoint nor token reaches the caller', async function () {
    const mall = makeFakeMall();
    await seedActiveMirror(mall);
    const mirror = await store.findMirrorByControlled(mall, USER_A, NAME_B);
    const controlEndpoint = mirror.content.controlApiEndpoint;
    assert.ok(typeof controlEndpoint === 'string' && controlEndpoint.includes('@'), 'premise: the mirror holds a control endpoint with its token');
    const controlToken = new URL(controlEndpoint).username;
    const callControl = async (endpoint) => { throw new Error('connect ECONNREFUSED while calling ' + endpoint); };
    await assert.rejects(
      patMint.getToken({ mall, now: nowSeconds, callControl }, { aUserId: USER_A, controlledUsername: NAME_B }),
      (e) => {
        assert.deepEqual([e.id, e.httpStatus], ['delegation-delivery-failed', 503]);
        const answered = JSON.stringify({ message: e.message, data: e.data ?? null });
        assert.equal(answered.includes(controlToken), false, answered);
        assert.equal(answered.includes('ECONNREFUSED'), false, answered);
        return true;
      });
  });

  it('errors when there is no mirror or it is not active', async function () {
    const mall = makeFakeMall();
    const callControl = async () => ({ ok: true, status: 200, body: { token: 't', apiEndpoint: 'e' } });
    await assert.rejects(
      patMint.getToken({ mall, now: nowSeconds, callControl }, { aUserId: USER_A, controlledUsername: NAME_B }),
      (e) => e.id === 'delegation-not-found');
    await seedActiveMirror(mall, { status: C.STATUS.INVITE });
    await assert.rejects(
      patMint.getToken({ mall, now: nowSeconds, callControl }, { aUserId: USER_A, controlledUsername: NAME_B }),
      (e) => e.id === 'delegation-not-active');
  });

  it('end-to-end same-core: handshake → getToken issues a working PAT', async function () {
    // Wire the full attach handshake same-core, then getToken through it.
    const mall = makeFakeMall();
    const mintSession = makeSessionMint();
    const usernameMap = { [NAME_B]: USER_B, [NAME_A]: USER_A };
    const resolveTarget = async (u) => ({ found: usernameMap[u.toLowerCase()] != null, isSelf: true, userId: usernameMap[u.toLowerCase()], hostSlug: HOST_SLUG, host: HOST });
    const deliverInvite = async (_t, payload) => ({ ok: true, status: 200, body: await attach.handleSystemInvite({ mall, now: nowSeconds, resolveLocalUserId: async (u) => usernameMap[u.toLowerCase()] ?? null }, payload) });
    const callControlledSide = async (_e, action, body) => {
      const deps = { mall, now: nowSeconds };
      if (action === 'accept-response') return { ok: true, status: 200, body: await attach.handleAcceptResponse(deps, { bUserId: USER_B, ...body }) };
      if (action === 'accept-complete') return { ok: true, status: 200, body: await attach.handleAcceptComplete(deps, { bUserId: USER_B, ...body }) };
      return { ok: true, status: 200, body: await attach.handleRefuseResponse(deps, { bUserId: USER_B, ...body }) };
    };
    let seq = 0;
    const reqDeps = { mall, now: nowSeconds, idGen: () => 'rel' + (++seq), self: { username: NAME_B, host: HOST, hostSlug: HOST_SLUG }, inviteTtlSeconds: 3600, resolveTarget, deliverInvite };
    const accDeps = { mall, now: nowSeconds, idGen: () => 'x', self: { username: NAME_A, host: HOST, hostSlug: HOST_SLUG }, callControlledSide };

    await attach.requestAttach(reqDeps, { bUserId: USER_B, bUsername: NAME_B, delegateUsername: NAME_A });
    await attach.acceptAttach(accDeps, { aUserId: USER_A, aUsername: NAME_A, controlledUsername: NAME_B });

    const res = await patMint.getToken({ mall, now: nowSeconds, callControl: makeCallControl(mall, mintSession) }, { aUserId: USER_A, controlledUsername: NAME_B });
    assert.ok(res.token);
    const pats = (await mall.accesses.get(USER_B)).filter((a) => a.clientData?.delegation?.kind === C.CLIENTDATA_KIND.DELEGATE_PAT);
    assert.equal(pats.length, 1, 'the getToken round-trip minted exactly one PAT on B');
    assert.equal(pats[0].token, res.token);
  });
});

describe('[DCRC] a pending relationship ended while an accept and a token issue run', function () {
  const relMarkers = async (mall) => (await mall.accesses.get(USER_B)).filter((a) => a.clientData?.delegation?.relId === 'rel-1');
  const endingDeps = (mall, mintSession) => ({
    mall,
    now: nowSeconds,
    self: { username: NAME_B, host: HOST, hostSlug: HOST_SLUG },
    resolveTarget: async () => ({ found: false, isSelf: false, hostSlug: HOST_SLUG, host: HOST }),
    deliverInvite: async () => ({ ok: true, status: 200, body: {} }),
    notifyDetach: async () => ({ ok: true, status: 200, body: {} }),
    destroySession: mintSession.destroy,
  });

  /**
   * A pending anchor whose first access read (made after the anchor read)
   * first runs, to completion, what a delegate can do in that window: the
   * accept (anchor flipped, control access minted), a token issue, and an
   * access granted with that token.
   */
  async function racedMall (mintSession) {
    const mall = makeFakeMall();
    await seedActiveAnchor(mall, { status: C.STATUS.INVITE });
    const get = mall.accesses.get.bind(mall.accesses);
    const raced = { done: false, token: null };
    mall.accesses.get = async (userId, params) => {
      if (!raced.done) {
        raced.done = true;
        const anchor = await store.findAnchorByRelId(mall, USER_B, 'rel-1');
        await store.updateAnchorContent(mall, USER_B, anchor, { status: C.STATUS.ACTIVE });
        await store.mintMarkerAccess(mall, USER_B, { name: 'control', clientDataDelegation: { kind: C.CLIENTDATA_KIND.CONTROL, relId: 'rel-1' } });
        raced.token = (await patMint.handleIssueToken(issueDeps(mall, mintSession), { bUserId: USER_B, bUsername: NAME_B, relId: 'rel-1' })).token;
        await store.mintMarkerAccess(mall, USER_B, { name: 'child', clientDataDelegation: { kind: C.CLIENTDATA_KIND.DELEGATED_CHILD, relId: 'rel-1' } });
        assert.equal((await relMarkers(mall)).length, 3, 'premise: control, delegate token and child minted');
      }
      return await get(userId, params);
    };
    return { mall, raced };
  }

  for (const [code, label, end] of [
    ['DCRC3', 'a cancel', (deps) => attach.cancelInvite(deps, { bUserId: USER_B, bUsername: NAME_B, delegateUsername: NAME_A })],
    ['DCRC4', 'the owner\'s detach of a pending invite', (deps) => detach.detachDelegate(deps, { bUserId: USER_B, bUsername: NAME_B, delegateUsername: NAME_A })],
  ]) {
    it('[' + code + '] ' + label + ' whose anchor read came first leaves no delegate token, granted access or control access', async function () {
      const mintSession = makeSessionMint();
      const { mall, raced } = await racedMall(mintSession);
      await end(endingDeps(mall, mintSession));
      assert.ok(raced.done && raced.token != null, 'premise: the accept and the token issue ran inside it');
      assert.equal(await store.findAnchorByRelId(mall, USER_B, 'rel-1'), null, 'anchor removed');
      assert.deepEqual(await relMarkers(mall), [], 'nothing of the relationship left');
      assert.ok(mintSession._destroyed.includes(raced.token), 'the delegate token session is ended');
      assert.equal(await mintSession.alive(raced.token), false);
    });
  }

  it('[DCRC5] a token issue whose anchor was deleted while it ran answers 410 and keeps no token', async function () {
    const mall = makeFakeMall();
    const mintSession = makeSessionMint();
    await seedActiveAnchor(mall);
    // The relationship ends (anchor deleted, nothing yet to sweep) between the
    // issue's anchor read and its mint.
    const lateMint = async (username, appId, userId) => {
      await store.deleteAnchor(mall, USER_B, await store.findAnchorByRelId(mall, USER_B, 'rel-1'));
      return await mintSession(username, appId, userId);
    };
    const deps = { ...issueDeps(mall, mintSession), mintSession: lateMint };
    await assert.rejects(patMint.handleIssueToken(deps, { bUserId: USER_B, bUsername: NAME_B, relId: 'rel-1' }),
      (e) => e.id === 'delegation-not-active' && e.httpStatus === 410);
    assert.deepEqual(await relMarkers(mall), [], 'no delegate token left');
    assert.equal(mintSession._destroyed.length, 1, 'its session is ended');
  });

  it('[DCRC6] a token issue whose relationship was retired while it ran (anchor stale, credentials removed) answers 410 and keeps no token', async function () {
    const mall = makeFakeMall();
    const mintSession = makeSessionMint();
    await seedActiveAnchor(mall);
    // A check elsewhere finds the delegate gone and retires the relationship
    // after this issue's verdict and before its mint.
    const verifyDelegate = async () => {
      await detach.retireRelationship({ mall, destroySession: mintSession.destroy }, { bUserId: USER_B, anchor: await store.findAnchorByRelId(mall, USER_B, 'rel-1') });
      return { verdict: 'ok', reason: 'test' };
    };
    await assert.rejects(patMint.handleIssueToken({ ...issueDeps(mall, mintSession), verifyDelegate }, { bUserId: USER_B, bUsername: NAME_B, relId: 'rel-1' }),
      (e) => e.id === 'delegation-not-active' && e.httpStatus === 410);
    assert.deepEqual(await relMarkers(mall), [], 'no delegate token left');
    assert.equal(mintSession._destroyed.length, 1, 'its session is ended');
    assert.equal((await store.findAnchorByRelId(mall, USER_B, 'rel-1')).content.status, C.STATUS.STALE, 'the bookkeeping write did not revive it');
  });

  it('[DCRC7] a verdict gone on an anchor deleted while the check ran answers 410, not a failure', async function () {
    const mall = makeFakeMall();
    const mintSession = makeSessionMint();
    await seedActiveAnchor(mall);
    const verifyDelegate = async () => {
      await store.deleteAnchor(mall, USER_B, await store.findAnchorByRelId(mall, USER_B, 'rel-1'));
      return { verdict: 'gone', reason: 'test' };
    };
    await assert.rejects(patMint.handleIssueToken({ ...issueDeps(mall, mintSession), verifyDelegate }, { bUserId: USER_B, bUsername: NAME_B, relId: 'rel-1' }),
      (e) => e.id === 'delegation-not-active' && e.httpStatus === 410);
  });
});
