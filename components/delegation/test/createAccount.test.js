/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * Create-from-delegate orchestration tests.
 *
 * The orchestration is pure: it reaches storage through an injected mall,
 * provisions the account through an injected provisionAccount/rollbackAccount
 * pair (which the api-server backs with the platform claim + repository insert),
 * and reaches the target core through an injected deliverer. These tests wire a
 * single in-memory fake mall holding BOTH accounts (A and the created B) and
 * dispatch the deliverer straight into the plugin's own target-core handler —
 * simulating the same-core fast path without any HTTP.
 */

const assert = require('node:assert/strict');
const C = require('../src/constants.ts');
const createAccountMod = require('../src/createAccount.ts');
const store = require('../src/store.ts');
const { fakeUpdateWithMerge } = require('./_fake-mall.cjs');

const USER_A = 'user-a-id';
const USER_B = 'user-b-id';
const NAME_A = 'alice';
const NAME_B = 'kid';
const HOST = 'core.example.com';
const HOST_SLUG = 'core-example-com';

function nowSeconds () { return 1_700_000_000; }
let seq = 0;
function idGen () { return 'rel' + (++seq); }

// ---- fake mall (streams + events + accesses), shared by both accounts -------

function makeFakeMall (opts = {}) {
  const events = new Map();
  const accesses = new Map();
  let eid = 0;
  let aid = 0;
  const nameFor = (userId) => (userId === USER_A ? NAME_A : NAME_B);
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
        if (opts.failControlMint && params.clientData?.delegation?.kind === C.CLIENTDATA_KIND.CONTROL) {
          throw new Error('control mint blew up');
        }
        const token = 'tok' + (++aid);
        const access = {
          id: 'acc' + aid,
          token,
          apiEndpoint: 'https://' + token + '@' + HOST + '/' + nameFor(userId) + '/',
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
        if (idx >= 0) list[idx] = { ...list[idx], ...(params.update || {}) };
        return list[idx];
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

// ---- injected provisioning + delivery wiring (simulates the target core) ----

const SELF_A = { host: HOST, hostSlug: HOST_SLUG };
const SELF_B = { host: HOST, hostSlug: HOST_SLUG };

/** A fake provisioning pair recording the created account + rollbacks. */
function makeProvisioning (mall, opts = {}) {
  const record = { provisioned: null, rolledBack: [] };
  const delegation = { errorIds: require('../src/errorIds.ts'), attach: require('../src/attach.ts') };
  const provisionAccount = async (params) => {
    if (opts.usernameTaken) {
      throw delegation.attach.delegationError(delegation.errorIds.DelegationErrorIds.USERNAME_TAKEN, 'taken', 409, { username: params.username });
    }
    if (opts.refuse != null) throw opts.refuse;
    record.provisioned = { username: params.username, email: params.email, password: params.password, language: params.language, userId: USER_B };
    record.invitationToken = params.invitationToken;
    record.emailProof = params.emailProof;
    record.emailProofGiven = 'emailProof' in params;
    return { userId: USER_B, ...(opts.outcome ?? {}) };
  };
  const rollbackAccount = async (username, userId, rollbackOpts) => {
    record.rolledBack.push({ username, userId });
    record.rollbackOpts = rollbackOpts;
  };
  return { record, systemDeps: { mall, now: nowSeconds, self: SELF_B, provisionAccount, rollbackAccount } };
}

function makeResolveTargetCore (opts = {}) {
  return async function resolveTargetCore (core) {
    if (opts.unknownCore) {
      throw require('../src/attach.ts').delegationError(require('../src/errorIds.ts').DelegationErrorIds.UNKNOWN_CORE, 'unknown core', 400);
    }
    return { isSelf: true, hostSlug: HOST_SLUG, host: HOST, coreBaseUrl: undefined };
  };
}

function makeCallCreateAccount (systemDeps) {
  return async function callCreateAccount (_target, payload) {
    try {
      const res = await createAccountMod.handleSystemCreateAccount(systemDeps, payload);
      return { ok: true, status: 200, body: res };
    } catch (err) {
      if (err && typeof err.id === 'string' && typeof err.httpStatus === 'number') {
        return { ok: false, status: err.httpStatus, body: { id: err.id, ...(err.data != null ? { data: err.data } : {}) } };
      }
      throw err;
    }
  };
}

function createDeps (mall, systemDeps, opts = {}) {
  return {
    mall,
    now: nowSeconds,
    idGen,
    self: SELF_A,
    resolveTargetCore: makeResolveTargetCore(opts),
    callCreateAccount: makeCallCreateAccount(systemDeps),
  };
}

// ------------------------------------------------------------------- tests

describe('delegation create-from-delegate', function () {
  beforeEach(function () { seq = 0; });

  it('mints an active anchor + control access + user, and A stores the active mirror', async function () {
    const mall = makeFakeMall();
    const { record, systemDeps } = makeProvisioning(mall);
    const res = await createAccountMod.createAccount(createDeps(mall, systemDeps), {
      aUserId: USER_A, aUsername: NAME_A, username: NAME_B, email: 'kid@example.com', password: 'secret123', core: undefined, language: 'en',
    });

    assert.equal(res.delegation.status, C.STATUS.ACTIVE);
    assert.equal(res.delegation.controlled.username, NAME_B);
    assert.equal(res.delegation.controlled.hostSlug, HOST_SLUG);
    assert.ok(res.delegation.relId);

    // The user was provisioned with the delegate-supplied credentials.
    assert.equal(record.provisioned.username, NAME_B);
    assert.equal(record.provisioned.email, 'kid@example.com');
    assert.equal(record.provisioned.password, 'secret123');
    assert.deepEqual(record.rolledBack, [], 'happy path performs no rollback');

    // B has an active anchor + a control access.
    const anchor = await store.findAnchorByRelId(mall, USER_B, res.delegation.relId);
    assert.ok(anchor, 'anchor on B');
    assert.equal(anchor.content.status, C.STATUS.ACTIVE);
    assert.equal(anchor.content.delegate.username, NAME_A);
    assert.ok(anchor.content.controlAccessId, 'anchor points at the control access');
    assert.ok(anchor.content.notifyApiEndpoint, 'anchor stores A\'s notify endpoint');

    const control = await store.findMarkerAccess(mall, USER_B, res.delegation.relId, C.CLIENTDATA_KIND.CONTROL);
    assert.ok(control, 'control access minted on B');
    assert.equal(control.clientData.delegation.delegate.username, NAME_A);

    // A has the active mirror + a notify access; no secrets leaked in the result.
    const mirror = await store.findMirrorByRelId(mall, USER_A, res.delegation.relId);
    assert.equal(mirror.content.status, C.STATUS.ACTIVE);
    assert.ok(mirror.content.controlApiEndpoint, 'A stores the control endpoint');
    const notify = await store.findMarkerAccess(mall, USER_A, res.delegation.relId, C.CLIENTDATA_KIND.NOTIFY);
    assert.ok(notify, 'notify access kept on A for teardown mirror-sync');
    assert.equal(JSON.stringify(res).includes('controlApiEndpoint'), false, 'control endpoint not returned to the client');
  });

  it('supports an email-less + password-less account (reachable only via delegates)', async function () {
    const mall = makeFakeMall();
    const { record, systemDeps } = makeProvisioning(mall);
    const res = await createAccountMod.createAccount(createDeps(mall, systemDeps), {
      aUserId: USER_A, aUsername: NAME_A, username: NAME_B,
    });
    assert.equal(res.delegation.status, C.STATUS.ACTIVE);
    // Neither credential was supplied; the api-server helper substitutes a random
    // password hash for a missing password (asserted in the integration test).
    assert.equal(record.provisioned.email, undefined, 'no email passed through');
    assert.equal(record.provisioned.password, undefined, 'no password passed through');
    const control = await store.findMarkerAccess(mall, USER_B, res.delegation.relId, C.CLIENTDATA_KIND.CONTROL);
    assert.ok(control, 'control access minted even without credentials');
  });

  it('rejects an unknown target core and leaves no residue on A', async function () {
    const mall = makeFakeMall();
    const { systemDeps } = makeProvisioning(mall);
    await assert.rejects(
      createAccountMod.createAccount(createDeps(mall, systemDeps, { unknownCore: true }), {
        aUserId: USER_A, aUsername: NAME_A, username: NAME_B, core: 'no-such-core',
      }),
      (e) => e.id === 'delegation-unknown-core');
    // No notify access minted (rejected before provisioning), no mirror written.
    const notifyAccesses = (await mall.accesses.get(USER_A)).filter((a) => a.clientData?.delegation != null);
    assert.equal(notifyAccesses.length, 0, 'no A-side residue');
    assert.equal((await store.listMirrors(mall, USER_A)).length, 0, 'no mirror written');
  });

  describe('[DCMW] the delegate\'s mirror write fails after the account was created', function () {
    function failMirrorWrites (mall, times) {
      const create = mall.events.create;
      let failed = 0;
      mall.events.create = async function (userId, params) {
        if (userId === USER_A && params.type === C.ET_MIRROR && failed < times) {
          failed++;
          throw new Error('storage write failed at /var/secret/path');
        }
        return create.call(this, userId, params);
      };
    }

    it('[DCMW1] a failed write is tried once more: the relationship is recorded', async function () {
      const mall = makeFakeMall();
      failMirrorWrites(mall, 1);
      const { systemDeps } = makeProvisioning(mall);
      const res = await createAccountMod.createAccount(createDeps(mall, systemDeps), { aUserId: USER_A, aUsername: NAME_A, username: NAME_B });
      assert.equal(res.delegation.status, C.STATUS.ACTIVE);
      const mirror = await store.findMirrorByRelId(mall, USER_A, res.delegation.relId);
      assert.equal(mirror?.content?.status, C.STATUS.ACTIVE);
      assert.equal((await store.listMirrors(mall, USER_A)).length, 1, 'one mirror');
    });

    it('[DCMW2] a second failure answers 502 delegation-creation-failed without the storage detail, the notify access kept', async function () {
      const mall = makeFakeMall();
      failMirrorWrites(mall, 2);
      const { record, systemDeps } = makeProvisioning(mall);
      await assert.rejects(
        createAccountMod.createAccount(createDeps(mall, systemDeps), { aUserId: USER_A, aUsername: NAME_A, username: NAME_B }),
        (e) => {
          assert.deepEqual([e.id, e.httpStatus], ['delegation-creation-failed', 502]);
          assert.equal(e.message.includes('/var/secret'), false, e.message);
          return true;
        });
      assert.deepEqual(record.rolledBack, [], 'the account on the target is not undone from here');
      const notify = (await mall.accesses.get(USER_A)).filter((a) => a.clientData?.delegation?.kind === C.CLIENTDATA_KIND.NOTIFY);
      assert.equal(notify.length, 1, 'the notify access the new account\'s anchor names is kept');
    });

    it('[DCMW3] a second failure has the host remove the created account, then the notify access goes too', async function () {
      const mall = makeFakeMall();
      failMirrorWrites(mall, 2);
      const { systemDeps } = makeProvisioning(mall);
      const undone = [];
      const deps = createDeps(mall, systemDeps);
      deps.undoCreatedAccount = async (target, created) => { undone.push({ isSelf: target.isSelf, ...created }); return true; };
      await assert.rejects(
        createAccountMod.createAccount(deps, { aUserId: USER_A, aUsername: NAME_A, username: NAME_B, invitationToken: 'inv-1' }),
        (e) => {
          assert.deepEqual([e.id, e.httpStatus], ['delegation-creation-failed', 502]);
          assert.equal(e.message.includes('/var/secret'), false, e.message);
          assert.match(e.message, /not kept/);
          return true;
        });
      assert.equal(undone.length, 1);
      assert.deepEqual(undone[0], { isSelf: true, username: NAME_B, relId: undone[0].relId, controlApiEndpoint: undone[0].controlApiEndpoint, invitationToken: 'inv-1' });
      const anchor = await store.findAnchorByRelId(mall, USER_B, undone[0].relId);
      assert.ok(anchor, 'the relId handed over is the one of the created relationship');
      const notify = (await mall.accesses.get(USER_A)).filter((a) => a.clientData?.delegation?.kind === C.CLIENTDATA_KIND.NOTIFY);
      assert.equal(notify.length, 0, 'the notify access is removed with the account');
    });

    it('[DCMW4] a host that does not remove the account (false or a throw) keeps the notify access and the first answer', async function () {
      for (const undo of [async () => false, async () => { throw new Error('peer gone'); }]) {
        const mall = makeFakeMall();
        failMirrorWrites(mall, 2);
        const { systemDeps } = makeProvisioning(mall);
        const deps = createDeps(mall, systemDeps);
        deps.undoCreatedAccount = undo;
        await assert.rejects(
          createAccountMod.createAccount(deps, { aUserId: USER_A, aUsername: NAME_A, username: NAME_B }),
          (e) => {
            assert.deepEqual([e.id, e.httpStatus], ['delegation-creation-failed', 502]);
            assert.match(e.message, /could not record it/);
            return true;
          });
        const notify = (await mall.accesses.get(USER_A)).filter((a) => a.clientData?.delegation?.kind === C.CLIENTDATA_KIND.NOTIFY);
        assert.equal(notify.length, 1);
      }
    });

    it('[DCMW5] the host is not asked when the mirror is recorded', async function () {
      const mall = makeFakeMall();
      failMirrorWrites(mall, 1);
      const { systemDeps } = makeProvisioning(mall);
      const deps = createDeps(mall, systemDeps);
      let asked = 0;
      deps.undoCreatedAccount = async () => { asked++; return true; };
      const res = await createAccountMod.createAccount(deps, { aUserId: USER_A, aUsername: NAME_A, username: NAME_B });
      assert.equal(res.delegation.status, C.STATUS.ACTIVE);
      assert.equal(asked, 0);
    });

    it('[DCMW6] the host is given the control endpoint of the created account, with its name and relationship', async function () {
      const mall = makeFakeMall();
      failMirrorWrites(mall, 2);
      const { systemDeps } = makeProvisioning(mall);
      const deps = createDeps(mall, systemDeps);
      const undone = [];
      deps.undoCreatedAccount = async (_target, created) => { undone.push(created); return false; };
      await assert.rejects(createAccountMod.createAccount(deps, { aUserId: USER_A, aUsername: NAME_A, username: NAME_B }));
      assert.equal(undone.length, 1);
      const control = await store.findMarkerAccess(mall, USER_B, undone[0].relId, C.CLIENTDATA_KIND.CONTROL);
      assert.ok(control?.apiEndpoint, 'premise: the created account has its control access');
      assert.deepEqual(undone[0], { username: NAME_B, relId: undone[0].relId, controlApiEndpoint: control.apiEndpoint });
    });
  });

  describe('[DUCB] handleUndoCreation: a created account undone on its core', function () {
    const REL = 'rel-u';
    const UNDO_REFUSED = /can no longer be removed by its creation/;

    async function createdAccount () {
      const mall = makeFakeMall();
      const { systemDeps } = makeProvisioning(mall);
      await createAccountMod.handleSystemCreateAccount(systemDeps, {
        relId: REL, username: NAME_B, delegate: { username: NAME_A, hostSlug: HOST_SLUG, userId: USER_A }, notifyApiEndpoint: 'https://ntf@' + HOST + '/' + NAME_A + '/',
      });
      const anchor = await store.findAnchorByRelId(mall, USER_B, REL);
      return { mall, anchor, controlAccessId: anchor.content.controlAccessId };
    }

    function undoDeps (mall, opts = {}) {
      const record = { erased: [], tokensGivenBack: [], untouchedAsked: [] };
      let untouched = opts.untouched ?? true;
      const deps = {
        mall,
        now: opts.now ?? nowSeconds,
        accountUntouched: async (userId, facts) => {
          record.untouchedAsked.push({ userId, ...facts });
          if (opts.untouchedThrows) throw new Error('read failed');
          return untouched;
        },
        eraseCreatedAccount: async (username, userId, eraseOpts) => {
          if (opts.betweenCheckAndErasure != null) await opts.betweenCheckAndErasure({ setUntouched: (v) => { untouched = v; } });
          if (!(await eraseOpts.confirm())) return false;
          record.erased.push({ username, userId });
          if (eraseOpts.invitationToken != null) record.tokensGivenBack.push(eraseOpts.invitationToken);
          return true;
        },
      };
      return { deps, record };
    }

    function params (controlAccessId, extra = {}) {
      return { bUserId: USER_B, bUsername: NAME_B, relId: REL, delegate: { username: NAME_A, hostSlug: HOST_SLUG }, controlAccessId, ...extra };
    }

    async function assertRefused (promise, record) {
      await assert.rejects(promise, (e) => {
        assert.deepEqual([e.id, e.httpStatus], ['forbidden', 403]);
        assert.match(e.message, UNDO_REFUSED);
        assert.equal(e.data, undefined);
        return true;
      });
      assert.deepEqual(record.erased, [], 'nothing erased');
    }

    it('[DUCB1] erases the account through the injected erasure when its relationship is active, created, names this control access and delegate, in the window, untouched', async function () {
      const { mall, anchor, controlAccessId } = await createdAccount();
      const { deps, record } = undoDeps(mall);
      const res = await createAccountMod.handleUndoCreation(deps, params(controlAccessId, { requestedRelId: REL, invitationToken: 'inv-1' }));
      assert.deepEqual(res, { undone: true });
      assert.deepEqual(record.erased, [{ username: NAME_B, userId: USER_B }]);
      assert.deepEqual(record.tokensGivenBack, ['inv-1']);
      assert.deepEqual(record.untouchedAsked[0], { userId: USER_B, controlAccessId, activatedAt: anchor.content.activatedAt });
      // The delegate's account id, when known, must be the recorded one.
      const again = await createdAccount();
      const { deps: d2, record: r2 } = undoDeps(again.mall);
      await createAccountMod.handleUndoCreation(d2, params(again.controlAccessId, { delegate: { username: NAME_A.toUpperCase(), hostSlug: HOST_SLUG, userId: USER_A } }));
      assert.equal(r2.erased.length, 1);
    });

    it('[DUCB2] refused (forbidden, one message, nothing erased) unless the account is exactly what its creation left', async function () {
      const cases = [
        ['origin attached', async ({ mall, anchor }) => store.updateAnchorContent(mall, USER_B, anchor, { origin: C.ORIGIN.ATTACHED })],
        ['origin absent', async ({ mall, anchor }) => store.updateAnchorContent(mall, USER_B, anchor, { origin: undefined })],
        ['another control access', async () => ({ controlAccessId: 'acc-other' })],
        ['a delegate token issued', async ({ mall, anchor }) => store.updateAnchorContent(mall, USER_B, anchor, { lastTokenIssuedAt: nowSeconds() })],
        ['a delegate token recorded', async ({ mall, anchor }) => store.updateAnchorContent(mall, USER_B, anchor, { patAccessId: 'acc-pat' })],
        ['a second relationship', async ({ mall }) => store.createAnchor(mall, USER_B, { relId: 'rel-2', delegate: { username: 'bob', hostSlug: HOST_SLUG }, status: C.STATUS.INVITE, requestedAt: nowSeconds() }, nowSeconds)],
        ['another relId named', async () => ({ requestedRelId: 'rel-other' })],
        ['window passed', async () => ({ now: () => nowSeconds() + C.UNDO_CREATION_WINDOW_SECONDS + 1 })],
        ['negative age', async () => ({ now: () => nowSeconds() - 1 })],
        ['account used', async () => ({ untouched: false })],
      ];
      for (const [name, arrange] of cases) {
        const created = await createdAccount();
        const out = (await arrange(created)) ?? {};
        const opts = { ...(out.now != null ? { now: out.now } : {}), ...(out.untouched != null ? { untouched: out.untouched } : {}) };
        const { deps, record } = undoDeps(created.mall, opts);
        const p = params(out.controlAccessId ?? created.controlAccessId, out.requestedRelId != null ? { requestedRelId: out.requestedRelId } : {});
        try {
          await assertRefused(createAccountMod.handleUndoCreation(deps, p), record);
        } catch (err) { err.message = name + ': ' + err.message; throw err; }
      }
      // Just inside the window: erased.
      const created = await createdAccount();
      const { deps, record } = undoDeps(created.mall, { now: () => nowSeconds() + C.UNDO_CREATION_WINDOW_SECONDS });
      await createAccountMod.handleUndoCreation(deps, params(created.controlAccessId));
      assert.equal(record.erased.length, 1);
    });

    it('[DUCB3] no relationship or one not active answers delegation-not-active; another delegate delegation-delegate-mismatch; a failed read erases nothing', async function () {
      const created = await createdAccount();
      const { deps, record } = undoDeps(created.mall);
      await assert.rejects(createAccountMod.handleUndoCreation(deps, params(created.controlAccessId, { relId: 'rel-none' })),
        (e) => { assert.deepEqual([e.id, e.httpStatus], ['delegation-not-active', 410]); return true; });
      for (const delegate of [{ username: 'mallory', hostSlug: HOST_SLUG }, { username: NAME_A, hostSlug: 'other-host' }, { username: NAME_A, hostSlug: HOST_SLUG, userId: 'another-id' }]) {
        await assert.rejects(createAccountMod.handleUndoCreation(deps, params(created.controlAccessId, { delegate })),
          (e) => { assert.deepEqual([e.id, e.httpStatus], ['delegation-delegate-mismatch', 403]); return true; });
      }
      await store.updateAnchorContent(created.mall, USER_B, created.anchor, { status: C.STATUS.STALE });
      await assert.rejects(createAccountMod.handleUndoCreation(deps, params(created.controlAccessId)),
        (e) => { assert.deepEqual([e.id, e.httpStatus], ['delegation-not-active', 410]); return true; });
      assert.deepEqual(record.erased, []);
      // A relationship that names no delegate matches no caller, not even one naming none.
      const unnamed = await createdAccount();
      await store.updateAnchorContent(unnamed.mall, USER_B, unnamed.anchor, { delegate: {} });
      const unnamedUndo = undoDeps(unnamed.mall);
      await assert.rejects(createAccountMod.handleUndoCreation(unnamedUndo.deps, params(unnamed.controlAccessId, { delegate: {} })),
        (e) => { assert.deepEqual([e.id, e.httpStatus], ['delegation-delegate-mismatch', 403]); return true; });
      assert.deepEqual(unnamedUndo.record.erased, []);
      const other = await createdAccount();
      const failing = undoDeps(other.mall, { untouchedThrows: true });
      await assert.rejects(createAccountMod.handleUndoCreation(failing.deps, params(other.controlAccessId)), /read failed/);
      assert.deepEqual(failing.record.erased, []);
    });

    it('[DUCB4] the checks run again once the erasure is recorded: an account used in between is kept, its invitation token not given back', async function () {
      const used = await createdAccount();
      const { deps, record } = undoDeps(used.mall, { betweenCheckAndErasure: async ({ setUntouched }) => setUntouched(false) });
      await assertRefused(createAccountMod.handleUndoCreation(deps, params(used.controlAccessId, { invitationToken: 'inv-1' })), record);
      assert.deepEqual(record.tokensGivenBack, []);
      assert.equal(record.untouchedAsked.length, 2, 'asked before, and again in confirm');
      const tokenTaken = await createdAccount();
      const second = undoDeps(tokenTaken.mall, {
        betweenCheckAndErasure: async () => store.updateAnchorContent(tokenTaken.mall, USER_B, tokenTaken.anchor, { lastTokenIssuedAt: nowSeconds() }),
      });
      await assertRefused(createAccountMod.handleUndoCreation(second.deps, params(tokenTaken.controlAccessId)), second.record);
    });
  });

  it('rejects self-delegation', async function () {
    const mall = makeFakeMall();
    const { systemDeps } = makeProvisioning(mall);
    await assert.rejects(
      createAccountMod.createAccount(createDeps(mall, systemDeps), { aUserId: USER_A, aUsername: NAME_A, username: NAME_A }),
      (e) => e.id === 'delegation-self-not-allowed');
  });

  it('username-taken bubbles up and A sweeps its pre-provisioned notify (no residue)', async function () {
    const mall = makeFakeMall();
    const { record, systemDeps } = makeProvisioning(mall, { usernameTaken: true });
    await assert.rejects(
      createAccountMod.createAccount(createDeps(mall, systemDeps), { aUserId: USER_A, aUsername: NAME_A, username: NAME_B }),
      (e) => e.id === 'delegation-username-taken');
    // The account was never created, so no rollback; A's notify access is swept.
    assert.deepEqual(record.rolledBack, [], 'no account rollback when the claim itself failed');
    const residue = (await mall.accesses.get(USER_A)).filter((a) => a.clientData?.delegation != null);
    assert.equal(residue.length, 0, 'A-side notify swept after the failed create');
    assert.equal((await store.listMirrors(mall, USER_A)).length, 0, 'no mirror written');
  });

  it('rolls the whole account back when the control mint fails after user creation', async function () {
    // handleSystemCreateAccount directly: the account is provisioned, then the
    // control-access mint blows up → the account must be rolled back and nothing
    // left behind on B.
    const mall = makeFakeMall({ failControlMint: true });
    const { record, systemDeps } = makeProvisioning(mall);
    await assert.rejects(
      createAccountMod.handleSystemCreateAccount(systemDeps, {
        relId: 'rel-x', username: NAME_B, delegate: { username: NAME_A, hostSlug: HOST_SLUG }, notifyApiEndpoint: 'https://ntf',
      }),
      (e) => e.id === 'delegation-creation-failed');
    assert.deepEqual(record.rolledBack, [{ username: NAME_B, userId: USER_B }], 'account rolled back');
    assert.equal(await store.findAnchorByRelId(mall, USER_B, 'rel-x'), null, 'no anchor left on B');
    const controls = (await mall.accesses.get(USER_B)).filter((a) => a.clientData?.delegation?.kind === C.CLIENTDATA_KIND.CONTROL);
    assert.equal(controls.length, 0, 'no control access left on B');
  });

  it('[DPTC4] an account creation call that throws answers 502 without its detail: no notify token nor password reaches the caller', async function () {
    const mall = makeFakeMall();
    const { systemDeps } = makeProvisioning(mall);
    let sent = null;
    const deps = {
      ...createDeps(mall, systemDeps),
      callCreateAccount: async (_target, payload) => {
        sent = payload;
        throw new Error('fetch failed while posting ' + JSON.stringify(payload));
      },
    };
    await assert.rejects(
      createAccountMod.createAccount(deps, { aUserId: USER_A, aUsername: NAME_A, username: NAME_B, password: 'pw-not-to-show' }),
      (e) => {
        assert.deepEqual([e.id, e.httpStatus], ['delegation-creation-failed', 502]);
        const answered = JSON.stringify({ message: e.message, data: e.data ?? null });
        const notifyToken = new URL(sent.notifyApiEndpoint).username;
        assert.ok(notifyToken.length > 0, 'premise: the payload carried the notify endpoint with its token');
        assert.equal(answered.includes(notifyToken), false, answered);
        assert.equal(answered.includes('pw-not-to-show'), false, answered);
        assert.equal(answered.includes('fetch failed'), false, answered);
        return true;
      });
  });

  it('[DPTC5] a provisioning failure after the account exists answers 502 without its detail, the detail handed to the host log', async function () {
    const mall = makeFakeMall({ failControlMint: true });
    const { systemDeps } = makeProvisioning(mall);
    const logged = [];
    const notifyApiEndpoint = 'https://ntf-token@' + HOST + '/' + NAME_A + '/';
    await assert.rejects(
      createAccountMod.handleSystemCreateAccount({ ...systemDeps, logFailure: (err) => logged.push(err) }, {
        relId: 'rel-y', username: NAME_B, delegate: { username: NAME_A, hostSlug: HOST_SLUG }, notifyApiEndpoint,
      }),
      (e) => {
        assert.deepEqual([e.id, e.httpStatus], ['delegation-creation-failed', 502]);
        const answered = JSON.stringify({ message: e.message, data: e.data ?? null });
        assert.equal(answered.includes('control mint blew up'), false, answered);
        assert.equal(answered.includes('ntf-token'), false, answered);
        return true;
      });
    assert.deepEqual(logged.map((err) => err.message), ['control mint blew up']);
  });

  it('[DLOR1] a created relationship is stored and listed as "created" on both sides', async function () {
    const mall = makeFakeMall();
    const { systemDeps } = makeProvisioning(mall);
    const res = await createAccountMod.createAccount(createDeps(mall, systemDeps), {
      aUserId: USER_A, aUsername: NAME_A, username: NAME_B, core: undefined,
    });
    const relId = res.delegation.relId;
    assert.equal((await store.findAnchorByRelId(mall, USER_B, relId)).content.origin, C.ORIGIN.CREATED, 'stored on the anchor (B)');
    assert.equal((await store.findMirrorByRelId(mall, USER_A, relId)).content.origin, C.ORIGIN.CREATED, 'stored on the mirror (A)');
    const attach = require('../src/attach.ts');
    assert.equal((await attach.listDelegates(mall, USER_B)).delegates[0].origin, C.ORIGIN.CREATED);
    assert.equal((await attach.listControlled(mall, USER_A)).controlled[0].origin, C.ORIGIN.CREATED);
  });

  it('[DCAL11] the invitation token reaches the provisioning, and the roll-back of an account created with it', async function () {
    const mall = makeFakeMall();
    const { record, systemDeps } = makeProvisioning(mall);
    await createAccountMod.createAccount(createDeps(mall, systemDeps), { aUserId: USER_A, aUsername: NAME_A, username: NAME_B, invitationToken: 'tok-1' });
    assert.equal(record.invitationToken, 'tok-1');
    const failing = makeFakeMall();
    failing.accesses.create = async () => { throw new Error('control mint blew up'); };
    const { record: r2, systemDeps: sd2 } = makeProvisioning(failing);
    await assert.rejects(createAccountMod.handleSystemCreateAccount(sd2, {
      relId: 'rel-x', username: NAME_B, invitationToken: 'tok-2', delegate: { username: NAME_A, hostSlug: HOST_SLUG },
    }));
    assert.deepEqual(r2.rollbackOpts, { invitationToken: 'tok-2' });
  });

  it('[DCAL12] the target core\'s refusals reach the delegate: invalid token 400, a taken unique value 409 with its field', async function () {
    const errorIds = require('../src/errorIds.ts').DelegationErrorIds;
    const { delegationError } = require('../src/attach.ts');
    const cases = [
      [delegationError('invitationToken-invalid', 'Invalid invitation token', 400), 'invitationToken-invalid', 400, undefined],
      [delegationError('item-already-exists', 'taken', 409, { email: 'a@example.com' }), 'item-already-exists', 409, { email: 'a@example.com' }],
      [delegationError(errorIds.USERNAME_TAKEN, 'taken', 409, { username: NAME_B }), errorIds.USERNAME_TAKEN, 409, undefined],
      [delegationError('forbidden', 'closed', 403), 'forbidden', 403, undefined],
    ];
    for (const [refusal, id, status, data] of cases) {
      const mall = makeFakeMall();
      const { systemDeps } = makeProvisioning(mall, { refuse: refusal });
      await assert.rejects(createAccountMod.createAccount(createDeps(mall, systemDeps), { aUserId: USER_A, aUsername: NAME_A, username: NAME_B }),
        (e) => { assert.deepEqual([e.id, e.httpStatus, e.data], [id, status, data]); return true; });
      // The core-to-core answer shape (`{ error: { id, message, data } }`).
      const deps = createDeps(mall, systemDeps);
      deps.callCreateAccount = async () => ({ ok: false, status, body: { error: { id, message: 'x', ...(data ? { data } : {}) } } });
      await assert.rejects(createAccountMod.createAccount(deps, { aUserId: USER_A, aUsername: NAME_A, username: NAME_B }),
        (e) => { assert.deepEqual([e.id, e.httpStatus, e.data], [id, status, data]); return true; });
    }
  });

  it('[DCEM1] the email proof goes from the delegate to the provisioning, only when given', async function () {
    const mall = makeFakeMall();
    const { record, systemDeps } = makeProvisioning(mall);
    await createAccountMod.createAccount(createDeps(mall, systemDeps), { aUserId: USER_A, aUsername: NAME_A, username: NAME_B, email: 'kid@example.com', emailProof: 'proof-1' });
    assert.equal(record.emailProof, 'proof-1');
    const mall2 = makeFakeMall();
    const { record: r2, systemDeps: sd2 } = makeProvisioning(mall2);
    await createAccountMod.createAccount(createDeps(mall2, sd2), { aUserId: USER_A, aUsername: NAME_A, username: NAME_B, email: 'kid@example.com' });
    assert.equal(r2.emailProofGiven, false);
  });

  it('[DCEM2] the email outcome of the provisioning reaches the delegate\'s answer; a malformed one is dropped', async function () {
    const cases = [
      [{ emailStatus: 'pending', emailVerificationSent: true }, { emailStatus: 'pending', emailVerificationSent: true }],
      [{ emailStatus: 'proved' }, { emailStatus: 'proved' }],
      [{}, {}],
    ];
    for (const [outcome, expected] of cases) {
      const mall = makeFakeMall();
      const { systemDeps } = makeProvisioning(mall, { outcome });
      const res = await createAccountMod.createAccount(createDeps(mall, systemDeps), { aUserId: USER_A, aUsername: NAME_A, username: NAME_B });
      const { delegation: _d, ...rest } = res;
      assert.deepEqual(rest, expected);
    }
    // A peer's answer with unknown values.
    const mall = makeFakeMall();
    const { systemDeps } = makeProvisioning(mall);
    const deps = createDeps(mall, systemDeps);
    deps.callCreateAccount = async () => ({ ok: true, status: 200, body: { controlApiEndpoint: 'https://ctl@' + HOST + '/' + NAME_B + '/', relId: 'r', emailStatus: 'owned', emailVerificationSent: 'yes' } });
    const res = await createAccountMod.createAccount(deps, { aUserId: USER_A, aUsername: NAME_A, username: NAME_B });
    assert.equal('emailStatus' in res, false);
    assert.equal('emailVerificationSent' in res, false);
  });

  it('[DCEM4] what waits for the commit runs once the relationship is written, never for a rolled-back creation', async function () {
    const calls = [];
    const afterCommit = async () => { calls.push('after'); return { emailVerificationSent: true }; };
    const mall = makeFakeMall();
    const { systemDeps } = makeProvisioning(mall, { outcome: { emailStatus: 'pending', afterCommit } });
    const res = await createAccountMod.createAccount(createDeps(mall, systemDeps), { aUserId: USER_A, aUsername: NAME_A, username: NAME_B });
    assert.deepEqual(calls, ['after']);
    assert.deepEqual([res.emailStatus, res.emailVerificationSent], ['pending', true]);
    // Rolled back (control mint fails): not called.
    const failing = makeFakeMall({ failControlMint: true });
    const { systemDeps: sd2 } = makeProvisioning(failing, { outcome: { emailStatus: 'pending', afterCommit } });
    await assert.rejects(createAccountMod.handleSystemCreateAccount(sd2, {
      relId: 'rel-z', username: NAME_B, delegate: { username: NAME_A, hostSlug: HOST_SLUG },
    }));
    assert.deepEqual(calls, ['after']);
    // Its failure does not fail the committed creation; it is handed to the host log.
    const logged = [];
    const mall3 = makeFakeMall();
    const { systemDeps: sd3 } = makeProvisioning(mall3, { outcome: { emailStatus: 'pending', afterCommit: async () => { throw new Error('mail down'); } } });
    const ok = await createAccountMod.handleSystemCreateAccount({ ...sd3, logFailure: (err) => logged.push(err.message) }, {
      relId: 'rel-w', username: NAME_B, delegate: { username: NAME_A, hostSlug: HOST_SLUG },
    });
    assert.equal(ok.emailStatus, 'pending');
    assert.equal('emailVerificationSent' in ok, false);
    assert.deepEqual(logged, ['mail down']);
  });

  it('[DCEM3] a refused email proof reaches the delegate with its own message; the setup refusal keeps its own', async function () {
    const cases = [
      [{ id: 'forbidden', data: { emailVerificationRequired: true } }, { emailVerificationRequired: true }, /not verified/],
      [{ error: { id: 'forbidden', message: 'x', data: { emailVerificationRequired: true } } }, { emailVerificationRequired: true }, /not verified/],
      [{ id: 'forbidden' }, undefined, /setup/],
    ];
    for (const [body, data, message] of cases) {
      const mall = makeFakeMall();
      const { systemDeps } = makeProvisioning(mall);
      const deps = createDeps(mall, systemDeps);
      deps.callCreateAccount = async () => ({ ok: false, status: 403, body });
      await assert.rejects(createAccountMod.createAccount(deps, { aUserId: USER_A, aUsername: NAME_A, username: NAME_B }),
        (e) => {
          assert.deepEqual([e.id, e.httpStatus, e.data], ['forbidden', 403, data]);
          assert.match(e.message, message);
          return true;
        });
    }
  });
});
