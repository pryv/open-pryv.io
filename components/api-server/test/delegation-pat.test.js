/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * Delegate PAT (personal access token) — in-process integration.
 *
 * [DPAT] boots the api-server against a real backend, runs the full attach
 * handshake same-core (request → accept), issues a delegate PAT via getToken,
 * and asserts:
 *   - the PAT is a FULL owner-equivalent personal token (streams/events/accesses
 *     on the controlled account behave exactly as its own personal token);
 *   - re-issue is idempotent (same token, no second access);
 *   - access-info surfaces the additive `delegation` field for the PAT;
 *   - the controlled account's audit trail attributes the PAT's actions to the
 *     named delegate (content.delegation) under the PAT's own audit stream.
 *
 * Same-core: identity resolves to self, so the whole handshake + token issuance
 * dispatch in-process — no fetch shim needed.
 */

/* global initTests, initCore, coreRequest, getNewFixture, assert, cuid */

describe('[DPAT] delegate PAT (in-process integration)', function () {
  this.timeout(60_000);

  let alice, bob; // { username, token, ...paths }
  let fixtures;

  before(async function () {
    await initTests();
    await initCore();
    // The shared in-process core registers a fixed method-family list whose
    // first-booting caller decides the set; ensure the delegations family is
    // present regardless of boot order (api.register overwrites idempotently).
    const globalAny = global;
    await require('api-server/src/methods/delegations.ts').default(globalAny.app.api);
    fixtures = getNewFixture();
    bob = await makeActor('bob-' + cuid().slice(-8)); // controlled account (B)
    alice = await makeActor('alice-' + cuid().slice(-8)); // delegate (A)
  });

  after(async function () {
    if (fixtures != null) {
      try { await fixtures.clean(); } catch (_e) { /* best-effort */ }
    }
  });

  async function makeActor (username) {
    const token = cuid();
    const u = await fixtures.user(username);
    await u.access({ token, type: 'personal' });
    await u.session(token);
    return {
      username,
      token,
      streamsPath: '/' + username + '/streams',
      eventsPath: '/' + username + '/events',
      accessesPath: '/' + username + '/accesses',
      accessInfoPath: '/' + username + '/access-info',
      delegationsPath: '/' + username + '/delegations',
    };
  }

  // The attach handshake and the PAT it issues run once, in whichever test
  // needs them first, so every test also passes when selected on its own.
  let handshake = null;
  function delegatePat () {
    if (handshake == null) handshake = runHandshake();
    return handshake;
  }

  async function runHandshake () {
    // B requests to be controlled by A.
    const reqRes = await coreRequest.post(bob.delegationsPath + '/attach-request')
      .set('Authorization', bob.token)
      .send({ delegateUsername: alice.username });
    assert.strictEqual(reqRes.status, 201, JSON.stringify(reqRes.body));

    // A accepts.
    const accRes = await coreRequest.post(alice.delegationsPath + '/controlled/' + bob.username + '/accept')
      .set('Authorization', alice.token)
      .send({});
    assert.strictEqual(accRes.status, 200, JSON.stringify(accRes.body));

    // A issues a delegate PAT for B.
    const tokRes = await coreRequest.post(alice.delegationsPath + '/controlled/' + bob.username + '/token')
      .set('Authorization', alice.token)
      .send({});
    assert.strictEqual(tokRes.status, 200, JSON.stringify(tokRes.body));

    const info = await coreRequest.get(bob.accessInfoPath).set('Authorization', tokRes.body.token);
    assert.strictEqual(info.status, 200, JSON.stringify(info.body));
    return { reqRes, accRes, tokRes, token: tokRes.body.token, accessId: info.body.id };
  }

  it('[DPAT-01] full handshake same-core: request → accept → getToken issues a PAT', async function () {
    const { reqRes, accRes, tokRes } = await delegatePat();
    assert.strictEqual(reqRes.body.delegation.status, 'invite');
    assert.strictEqual(accRes.body.delegation.status, 'active');
    assert.ok(tokRes.body.token, 'a PAT token is returned to A');
    assert.ok(typeof tokRes.body.apiEndpoint === 'string', 'B apiEndpoint returned');
    assert.ok(tokRes.body.apiEndpoint.includes(bob.username), 'apiEndpoint targets the controlled account');
    assert.ok(tokRes.body.apiEndpoint.includes(tokRes.body.token), 'apiEndpoint carries the PAT token');
  });

  it('[DPAT-02] the PAT is an owner-equivalent personal token on B', async function () {
    const { token: patToken } = await delegatePat();
    // streams.create on B via the PAT.
    const streamId = 'dpat-stream-' + cuid().slice(-6);
    const sRes = await coreRequest.post(bob.streamsPath)
      .set('Authorization', patToken)
      .send({ id: streamId, name: 'Delegated Stream' });
    assert.strictEqual(sRes.status, 201, 'PAT can create a stream: ' + JSON.stringify(sRes.body));

    // events.create on B via the PAT.
    const eRes = await coreRequest.post(bob.eventsPath)
      .set('Authorization', patToken)
      .send({ streamIds: [streamId], type: 'note/txt', content: 'hello from the delegate' });
    assert.strictEqual(eRes.status, 201, 'PAT can create an event: ' + JSON.stringify(eRes.body));

    // events.get / streams.get / accesses.get on B via the PAT.
    const egRes = await coreRequest.get(bob.eventsPath).set('Authorization', patToken).query({ streams: [streamId] });
    assert.strictEqual(egRes.status, 200, 'PAT can read events');
    assert.ok((egRes.body.events || []).some((e) => e.content === 'hello from the delegate'));

    const sgRes = await coreRequest.get(bob.streamsPath).set('Authorization', patToken);
    assert.strictEqual(sgRes.status, 200, 'PAT can read streams');

    const agRes = await coreRequest.get(bob.accessesPath).set('Authorization', patToken);
    assert.strictEqual(agRes.status, 200, 'PAT can read accesses (account management)');
  });

  it('[DPAT-03] access-info surfaces the additive delegation field for the PAT', async function () {
    const { token: patToken, accessId } = await delegatePat();
    const res = await coreRequest.get(bob.accessInfoPath).set('Authorization', patToken);
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    assert.strictEqual(res.body.type, 'personal', 'the PAT is a personal-class token');
    assert.ok(res.body.delegation != null, 'delegation field present');
    assert.strictEqual(res.body.delegation.isDelegatedAccess, true);
    assert.strictEqual(res.body.delegation.controlledUsername, bob.username);
    assert.strictEqual(res.body.delegation.delegate.username, alice.username);
    // The token acts AS the controlled account.
    assert.strictEqual(res.body.user.username, bob.username, 'user.username stays the controlled account');
    assert.strictEqual(res.body.id, accessId);
  });

  it('[DPAT-04] getToken is idempotent — re-issue returns the same PAT, no second access', async function () {
    const { token: patToken } = await delegatePat();
    const before = await coreRequest.get(bob.accessesPath).set('Authorization', patToken);
    const patCountBefore = (before.body.accesses || []).filter(isDelegatePat).length;

    const tokRes = await coreRequest.post(alice.delegationsPath + '/controlled/' + bob.username + '/token')
      .set('Authorization', alice.token)
      .send({});
    assert.strictEqual(tokRes.status, 200, JSON.stringify(tokRes.body));
    assert.strictEqual(tokRes.body.token, patToken, 're-issue returns the SAME live PAT token');

    const after = await coreRequest.get(bob.accessesPath).set('Authorization', patToken);
    const patCountAfter = (after.body.accesses || []).filter(isDelegatePat).length;
    assert.strictEqual(patCountAfter, patCountBefore, 'no second PAT access minted');
    assert.strictEqual(patCountAfter, 1, 'exactly one delegate PAT on B');

    function isDelegatePat (a) {
      return a.clientData?.delegation?.kind === 'delegate-pat';
    }
  });

  it('[DPAT-05] the PAT actions are audited on B with delegate attribution under the PAT stream', async function () {
    const auditStorage = require('storages').auditStorage;
    if (auditStorage == null) { this.skip(); return; }
    const { token: patToken, accessId: patAccessId } = await delegatePat();
    const streamId = 'dpat05-stream-' + cuid().slice(-6);
    const sRes = await coreRequest.post(bob.streamsPath).set('Authorization', patToken)
      .send({ id: streamId, name: 'Audited Stream' });
    assert.strictEqual(sRes.status, 201, JSON.stringify(sRes.body));
    const eRes = await coreRequest.post(bob.eventsPath).set('Authorization', patToken)
      .send({ streamIds: [streamId], type: 'note/txt', content: 'audited delegate action' });
    assert.strictEqual(eRes.status, 201, JSON.stringify(eRes.body));
    const userDb = await auditStorage.forUser(bob.username);
    // audit records are written asynchronously
    let stamped = null;
    for (let i = 0; i < 30 && stamped == null; i++) {
      const events = await userDb.getEvents({ query: [] });
      stamped = events.find((e) => e.content?.action === 'events.create' && e.content?.delegation != null) ?? null;
      if (stamped == null) await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.ok(stamped != null, 'at least one events.create carries content.delegation');
    assert.strictEqual(stamped.content.delegation.delegateUsername, alice.username,
      'audit attributes the action to the named delegate');
    assert.ok((stamped.streamIds || []).includes('access-' + patAccessId),
      'the audited action lands under the PAT access audit stream (per-delegate attribution)');
  });

  it('[DPAT-06] same-core token issuance is audited on B, attributed to the delegate', async function () {
    // Cross-core, issueToken is a real method call on B and is audited by the
    // method wrapper. Same-core it dispatches directly, so the direct path must
    // emit the equivalent issuance record itself — one per getToken call.
    const auditStorage = require('storages').auditStorage;
    if (auditStorage == null) { this.skip(); return; }
    await delegatePat();
    const userDb = await auditStorage.forUser(bob.username);
    const issuanceRecords = async () => {
      const events = await userDb.getEvents({ query: [] });
      return events.filter((e) => e.content?.action === 'delegations.issueToken');
    };

    const before = await issuanceRecords();
    // Exactly one more issuance.
    const tokRes = await coreRequest.post(alice.delegationsPath + '/controlled/' + bob.username + '/token')
      .set('Authorization', alice.token)
      .send({});
    assert.strictEqual(tokRes.status, 200, JSON.stringify(tokRes.body));

    const after = await issuanceRecords();
    assert.strictEqual(after.length, before.length + 1,
      'the same-core getToken call left exactly one issuance audit record on B');
    assert.ok(after.length >= 1, 'at least one issuance audit record on B');
    assert.ok(after.every((e) => e.content?.delegation?.delegateUsername === alice.username),
      'every issuance audit record attributes to the named delegate');
  });

  it('[DPAT-07] the internal subtree is not readable by direct-target reads (mirror control endpoint stays server-side)', async function () {
    // A holds the controlled-account mirror at :_delegation:_internal:controlled;
    // its payload carries the control endpoint, which must never reach a client.
    // A direct-target events.get for the internal stream returns nothing (single
    // value AND array forms), and streams.get does not expose the internal subtree.
    await delegatePat();
    const single = await coreRequest.get(alice.eventsPath)
      .set('Authorization', alice.token)
      .query({ streams: ':_delegation:_internal:controlled' });
    assert.strictEqual(single.status, 200, JSON.stringify(single.body));
    assert.strictEqual((single.body.events || []).filter((e) => e.type === 'delegation/controlled').length, 0,
      'single-value internal query returns no mirror event');

    const arr = await coreRequest.get(alice.eventsPath)
      .set('Authorization', alice.token)
      .query({ streams: [':_delegation:_internal:controlled', ':_delegation:_internal'] });
    assert.strictEqual(arr.status, 200, JSON.stringify(arr.body));
    assert.strictEqual((arr.body.events || []).filter((e) => e.type === 'delegation/controlled').length, 0,
      'array-form internal query returns no mirror event');

    const sg = await coreRequest.get(alice.streamsPath).set('Authorization', alice.token);
    assert.strictEqual(sg.status, 200);
    const flat = [];
    (function walk (nodes) { for (const n of (nodes || [])) { flat.push(n.id); walk(n.children); } })(sg.body.streams);
    assert.ok(!flat.some((s) => String(s).startsWith(':_delegation:_internal')),
      'streams.get does not expose the :_delegation:_internal subtree');
  });

  it('[DPAT-08] a wildcard events.get never expands into the internal subtree', async function () {
    // The A-side mirror lives at :_delegation:_internal:controlled and carries
    // controlApiEndpoint (a bearer onto the controlled account). A `*` read must
    // NOT sweep it up — neither the personal-token default (streams omitted) nor
    // an explicit `['*']`. Regression pin for the wildcard-expansion hole.
    function leaks (events) {
      const arr = events || [];
      const mirror = arr.filter((e) => e.type === 'delegation/controlled');
      const internal = arr.filter((e) => (e.streamIds || []).some((s) => String(s).startsWith(':_delegation:_internal')));
      const bearer = arr.filter((e) => e.content != null && typeof e.content === 'object' && e.content.controlApiEndpoint != null);
      return { mirror, internal, bearer };
    }
    await delegatePat();

    // Personal-token default: `streams` omitted resolves to `*`.
    const def = await coreRequest.get(alice.eventsPath)
      .set('Authorization', alice.token)
      .query({ limit: 1000 });
    assert.strictEqual(def.status, 200, JSON.stringify(def.body));
    let l = leaks(def.body.events);
    assert.strictEqual(l.mirror.length, 0, 'default `*` returns no mirror event');
    assert.strictEqual(l.internal.length, 0, 'default `*` returns no :_delegation:_internal event');
    assert.strictEqual(l.bearer.length, 0, 'default `*` leaks no controlApiEndpoint bearer');

    // Explicit `['*']`.
    const star = await coreRequest.get(alice.eventsPath)
      .set('Authorization', alice.token)
      .query({ streams: ['*'], limit: 1000 });
    assert.strictEqual(star.status, 200, JSON.stringify(star.body));
    l = leaks(star.body.events);
    assert.strictEqual(l.mirror.length, 0, 'explicit `*` returns no mirror event');
    assert.strictEqual(l.internal.length, 0, 'explicit `*` returns no :_delegation:_internal event');
    assert.strictEqual(l.bearer.length, 0, 'explicit `*` leaks no controlApiEndpoint bearer');
  });

  describe('[DPAT-PARENT] naming the namespace root never reaches the internal subtree', function () {
    // The namespace root `:_delegation:` is an ordinary readable stream whose
    // subtree contains the internal area. Reading the root (or the internal
    // root with the do-not-expand marker) must return the root's own events and
    // none of the internal ones, for every token class that can read `*`.
    const ROOT = ':_delegation:';
    const INTERNAL_ROOT = ':_delegation:_internal';
    let tokens; // { personal, app, shared }
    let hiddenIds; // ids of events in the internal subtree
    let visibleId; // id of an event filed on the namespace root itself

    before(async function () {
      await delegatePat();
      const { getMall } = require('mall');
      const mall = await getMall();
      const visible = await mall.events.create(alice.username, {
        streamIds: [ROOT], type: 'note/txt', content: 'namespace root event',
      });
      visibleId = visible.id;
      const onInternalRoot = await mall.events.create(alice.username, {
        streamIds: [INTERNAL_ROOT], type: 'note/txt', content: 'internal root event',
      });
      const internal = await mall.events.get(alice.username, { streams: [{ any: [INTERNAL_ROOT + ':controlled'] }], limit: 1000 });
      assert.ok(internal.some((e) => e.type === 'delegation/controlled'), 'the mirror exists on A');
      hiddenIds = [onInternalRoot.id, ...internal.map((e) => e.id)];

      tokens = { personal: alice.token };
      for (const type of ['app', 'shared']) {
        const res = await coreRequest.post(alice.accessesPath)
          .set('Authorization', alice.token)
          .send({ type, name: 'star-read-' + type + '-' + cuid().slice(-6), permissions: [{ streamId: '*', level: 'read' }] });
        assert.strictEqual(res.status, 201, JSON.stringify(res.body));
        tokens[type] = res.body.access.token;
      }
    });

    function assertNoInternal (events, label, expectVisible) {
      const arr = events || [];
      const ids = arr.map((e) => e.id);
      for (const id of hiddenIds) assert.ok(!ids.includes(id), label + ': internal event ' + id + ' returned');
      assert.strictEqual(arr.filter((e) => (e.streamIds || []).some((s) => String(s).startsWith(INTERNAL_ROOT))).length, 0,
        label + ': event of the internal subtree returned');
      assert.strictEqual(arr.filter((e) => e.content != null && typeof e.content === 'object' && e.content.controlApiEndpoint != null).length, 0,
        label + ': control endpoint returned');
      if (expectVisible) assert.ok(ids.includes(visibleId), label + ': the namespace root event is missing');
    }

    const SHAPES = [
      { name: 'single value', streams: ROOT, visible: true },
      { name: 'array', streams: [ROOT], visible: true },
      { name: 'JSON any', streams: JSON.stringify([{ any: [ROOT] }]), visible: true },
      { name: 'JSON any + all', streams: JSON.stringify([{ any: [ROOT], all: [ROOT] }]), visible: true },
      { name: 'do-not-expand internal root', streams: INTERNAL_ROOT + '!', visible: false },
    ];

    async function checkGet (tokenClass) {
      for (const shape of SHAPES) {
        const res = await coreRequest.get(alice.eventsPath)
          .set('Authorization', tokens[tokenClass])
          .query({ streams: shape.streams, limit: 1000 });
        assert.strictEqual(res.status, 200, shape.name + ': ' + JSON.stringify(res.body));
        assertNoInternal(res.body.events, tokenClass + ' / ' + shape.name, shape.visible);
      }
    }

    async function checkBatch (tokenClass) {
      const calls = SHAPES.map((shape) => ({
        method: 'events.get',
        params: { streams: typeof shape.streams === 'string' && shape.streams.startsWith('[') ? JSON.parse(shape.streams) : shape.streams, limit: 1000 },
      }));
      const res = await coreRequest.post('/' + alice.username)
        .set('Authorization', tokens[tokenClass])
        .send(calls);
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));
      assert.strictEqual(res.body.results.length, SHAPES.length);
      SHAPES.forEach((shape, i) => {
        const r = res.body.results[i];
        assert.ok(r.error == null, shape.name + ': ' + JSON.stringify(r.error));
        assertNoInternal(r.events, 'batch ' + tokenClass + ' / ' + shape.name, shape.visible);
      });
    }

    it('[DPAT-09] events.get by a personal token: root query shapes return no internal event', async function () {
      await checkGet('personal');
    });
    it('[DPAT-10] events.get by an app token with `*` read: root query shapes return no internal event', async function () {
      await checkGet('app');
    });
    it('[DPAT-11] events.get by a shared token with `*` read: root query shapes return no internal event', async function () {
      await checkGet('shared');
    });
    it('[DPAT-12] batch events.get by a personal token: root query shapes return no internal event', async function () {
      await checkBatch('personal');
    });
    it('[DPAT-13] batch events.get by an app token with `*` read: root query shapes return no internal event', async function () {
      await checkBatch('app');
    });
    it('[DPAT-14] batch events.get by a shared token with `*` read: root query shapes return no internal event', async function () {
      await checkBatch('shared');
    });
  });

  describe('[DPAT-MARK] the do-not-expand marker on a plugin-internal root', function () {
    // The marker is a trailing `!` (the stream alone, not its children); `#` is
    // no marker. Both are tried, on both plugins' internal roots, in every query
    // form, with an event filed directly on each root (the plugins file none
    // there; it is the only event such a query could reach).
    const ROOTS = [':_cmc:_internal', ':_delegation:_internal'];
    let tokens, rootEventIds;

    async function provisionCmc (actor) {
      const res = await coreRequest.get(actor.eventsPath).set('Authorization', actor.token).query({ streams: [':_cmc:inbox'] });
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    }

    before(async function () {
      const pat = await delegatePat();
      await provisionCmc(alice);
      await provisionCmc(bob);
      const { getMall } = require('mall');
      const mall = await getMall();
      rootEventIds = [];
      for (const [actor, roots] of [[alice, ROOTS], [bob, [':_cmc:_internal']]]) {
        for (const root of roots) {
          const ev = await mall.events.create(actor.username, { streamIds: [root], type: 'note/txt', content: 'on ' + root });
          rootEventIds.push(ev.id);
        }
      }
      tokens = { personal: [alice, alice.token], delegate: [bob, pat.token] };
      for (const type of ['app', 'shared']) {
        const res = await coreRequest.post(alice.accessesPath).set('Authorization', alice.token)
          .send({ type, name: 'mark-' + type + '-' + cuid().slice(-6), permissions: [{ streamId: '*', level: 'read' }] });
        assert.strictEqual(res.status, 201, JSON.stringify(res.body));
        tokens[type] = [alice, res.body.access.token];
      }
    });

    function shapes () {
      const out = [];
      for (const root of ROOTS) {
        for (const marked of [root + '!', root + '#']) {
          out.push(marked, [marked], JSON.stringify([{ any: [marked] }]), JSON.stringify([{ any: ['*'], all: [marked] }]),
            JSON.stringify([{ any: [marked], not: [':_cmc:inbox'] }]));
        }
      }
      return out;
    }

    it('[DPAT-15] events.get with a marked internal root returns no event of it, for every token class (personal, delegate, app and shared with `*` read)', async function () {
      for (const [tokenClass, [actor, token]] of Object.entries(tokens)) {
        for (const streams of shapes()) {
          const res = await coreRequest.get(actor.eventsPath).set('Authorization', token).query({ streams, limit: 1000 });
          const label = tokenClass + ' ' + JSON.stringify(streams);
          assert.ok([200, 400, 403].includes(res.status), label + ': ' + res.status + ' ' + JSON.stringify(res.body));
          const ids = (res.body.events || []).map((e) => e.id);
          for (const id of rootEventIds) assert.ok(!ids.includes(id), label + ': the internal root event ' + id + ' was returned');
          assert.strictEqual((res.body.events || []).filter((e) => (e.streamIds || []).some((s) => ROOTS.some((r) => String(s).startsWith(r)))).length, 0,
            label + ': an internal event was returned');
        }
      }
    });

    it('[DPAT-16] events.getOne of an event filed on an internal root is unknown, for every token class', async function () {
      for (const [tokenClass, [actor, token]] of Object.entries(tokens)) {
        for (const id of rootEventIds) {
          const res = await coreRequest.get(actor.eventsPath + '/' + id).set('Authorization', token);
          assert.ok(res.body.event == null, tokenClass + ' ' + id + ': ' + JSON.stringify(res.body));
        }
      }
    });
  });

  describe('[DPRN] a delegate token whose session ended is renewed', function () {
    // Its own pair of accounts: these tests end the delegate token's session.
    let owner, delegate;

    before(async function () {
      owner = await makeActor('dprnb-' + cuid().slice(-8));
      delegate = await makeActor('dprna-' + cuid().slice(-8));
      const asked = await coreRequest.post(owner.delegationsPath + '/attach-request')
        .set('Authorization', owner.token).send({ delegateUsername: delegate.username });
      assert.strictEqual(asked.status, 201, JSON.stringify(asked.body));
      const accepted = await coreRequest.post(delegate.delegationsPath + '/controlled/' + owner.username + '/accept')
        .set('Authorization', delegate.token).send({});
      assert.strictEqual(accepted.status, 200, JSON.stringify(accepted.body));
    });

    function issue () {
      return coreRequest.post(delegate.delegationsPath + '/controlled/' + owner.username + '/token')
        .set('Authorization', delegate.token).send({});
    }

    /** The answer works: access-info 200 with it, as the delegate token of the owner; the endpoint carries it. */
    async function assertWorking (res) {
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));
      assert.strictEqual(new URL(res.body.apiEndpoint).username, res.body.token, 'the endpoint user-info is the answered token');
      const info = await coreRequest.get(owner.accessInfoPath).set('Authorization', res.body.token);
      assert.strictEqual(info.status, 200, JSON.stringify(info.body));
      assert.strictEqual(info.body.type, 'personal');
      assert.strictEqual(info.body.user.username, owner.username);
      assert.strictEqual(info.body.delegation?.delegate?.username, delegate.username);
      return info.body.id;
    }

    it('[DPRN1] after a logout with the delegate token, the next issue answers a new token that works, on the same access; the old one stays refused', async function () {
      const first = await issue();
      const accessId = await assertWorking(first);
      const out = await coreRequest.post('/' + owner.username + '/auth/logout').set('Authorization', first.body.token).send({});
      assert.strictEqual(out.status, 200, JSON.stringify(out.body));
      const ended = await coreRequest.get(owner.accessInfoPath).set('Authorization', first.body.token);
      assert.ok([401, 403].includes(ended.status), 'the logged-out token is refused: ' + ended.status);

      const second = await issue();
      assert.notStrictEqual(second.body.token, first.body.token, 'a new session, a new token');
      assert.strictEqual(await assertWorking(second), accessId, 'the same delegate access, its token rotated');
      const old = await coreRequest.get(owner.accessInfoPath).set('Authorization', first.body.token);
      assert.ok([401, 403].includes(old.status), 'the old token stays refused: ' + old.status);
      // While the new session lives, issuing again answers the same token.
      const third = await issue();
      assert.strictEqual(third.body.token, second.body.token);
      await assertWorking(third);
    });

    it('[DPRN3] the delegate changes the webhook of an app access it created, also once its token was issued again (same access)', async function () {
      const first = await issue();
      const accessId = await assertWorking(first);
      const streamId = 'dprn3-' + cuid().slice(-8).toLowerCase();
      const stream = await coreRequest.post(owner.streamsPath).set('Authorization', owner.token).send({ id: streamId, name: streamId });
      assert.strictEqual(stream.status, 201, JSON.stringify(stream.body));
      // An app access the delegate creates through the API (its creator is the delegate's access).
      const app = await coreRequest.post(owner.accessesPath).set('Authorization', first.body.token)
        .send({ name: 'dprn3-app-' + cuid().slice(-8), type: 'app', permissions: [{ streamId, level: 'read' }] });
      assert.strictEqual(app.status, 201, JSON.stringify(app.body));
      const hook = await coreRequest.post('/' + owner.username + '/webhooks').set('Authorization', app.body.access.token)
        .send({ url: 'https://dprn3.example/hook-' + cuid().slice(-8) });
      assert.strictEqual(hook.status, 201, JSON.stringify(hook.body));
      const hookPath = '/' + owner.username + '/webhooks/' + hook.body.webhook.id;
      const before = await coreRequest.put(hookPath).set('Authorization', first.body.token).send({ state: 'inactive' });
      assert.strictEqual(before.status, 200, JSON.stringify(before.body));

      const out = await coreRequest.post('/' + owner.username + '/auth/logout').set('Authorization', first.body.token).send({});
      assert.strictEqual(out.status, 200, JSON.stringify(out.body));
      const second = await issue();
      assert.notStrictEqual(second.body.token, first.body.token);
      assert.strictEqual(await assertWorking(second), accessId, 'the same delegate access, its token rotated');
      const after = await coreRequest.put(hookPath).set('Authorization', second.body.token).send({ state: 'inactive' });
      assert.strictEqual(after.status, 200, 'still its own webhook: ' + JSON.stringify(after.body));
      const del = await coreRequest.delete(hookPath).set('Authorization', second.body.token);
      assert.strictEqual(del.status, 200, JSON.stringify(del.body));
    });

    it('[DPRN2] after the session ended without a logout (idle expiry: the session is gone), the next issue answers a working token', async function () {
      const first = await issue();
      await assertWorking(first);
      const sessionsStorage = (await require('storage').getStorageLayer()).sessions;
      await new Promise((resolve, reject) => sessionsStorage.destroy(first.body.token, (err) => (err != null ? reject(err) : resolve())));
      const second = await issue();
      assert.notStrictEqual(second.body.token, first.body.token);
      await assertWorking(second);
    });
  });

  describe('[DCN] a delegate token does not act as a delegate (no delegation chains)', function () {
    // owner (O) has delegate mid (D); mid has delegate sub (R). sub's token on
    // mid is a delegate token: it may act on mid, never reach owner through it.
    let owner, mid, sub, subOnMid;

    before(async function () {
      owner = await makeActor('dcno-' + cuid().slice(-8));
      mid = await makeActor('dcnd-' + cuid().slice(-8));
      sub = await makeActor('dcnr-' + cuid().slice(-8));
      await attach(owner, mid);
      await attach(mid, sub);
      const tok = await tokenFor(sub, mid);
      assert.strictEqual(tok.status, 200, JSON.stringify(tok.body));
      subOnMid = tok.body.token;
    });

    async function attach (controlled, delegate) {
      const asked = await coreRequest.post(controlled.delegationsPath + '/attach-request')
        .set('Authorization', controlled.token).send({ delegateUsername: delegate.username });
      assert.strictEqual(asked.status, 201, JSON.stringify(asked.body));
      const accepted = await coreRequest.post(delegate.delegationsPath + '/controlled/' + controlled.username + '/accept')
        .set('Authorization', delegate.token).send({});
      assert.strictEqual(accepted.status, 200, JSON.stringify(accepted.body));
    }

    function tokenFor (delegate, controlled, token = delegate.token) {
      return coreRequest.post(delegate.delegationsPath + '/controlled/' + controlled.username + '/token')
        .set('Authorization', token).send({});
    }

    function assertChainRefused (res) {
      assert.strictEqual(res.status, 403, JSON.stringify(res.body));
      assert.strictEqual(res.body.error?.id, 'delegation-chain-not-allowed', JSON.stringify(res.body));
    }

    async function midAnchorOnOwner () {
      const res = await coreRequest.get(owner.delegationsPath + '/delegates').set('Authorization', owner.token);
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));
      return (res.body.delegates || []).find((d) => d.delegate.username === mid.username);
    }

    async function delegateTokensOn (actor) {
      const res = await coreRequest.get(actor.accessesPath).set('Authorization', actor.token);
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));
      return (res.body.accesses || []).filter((a) => a.clientData?.delegation?.kind === 'delegate-pat')
        .map((a) => [a.id, a.modified]);
    }

    it('[DCN1] a delegate token of the intermediate account is refused a token of the account it controls', async function () {
      const anchorBefore = await midAnchorOnOwner();
      const tokensBefore = await delegateTokensOn(owner);
      const res = await tokenFor(mid, owner, subOnMid);
      assertChainRefused(res);
      assert.strictEqual(res.body.token, undefined);
      assert.deepStrictEqual(await delegateTokensOn(owner), tokensBefore, 'no delegate token minted on the first account');
      assert.strictEqual((await midAnchorOnOwner()).lastTokenIssuedAt, anchorBefore.lastTokenIssuedAt, 'no issuance recorded on the first account');
    });

    it('[DCN2] one level still works: the intermediate account\'s own sign-in gets its token, and its delegate its own', async function () {
      const own = await tokenFor(mid, owner);
      assert.strictEqual(own.status, 200, JSON.stringify(own.body));
      const info = await coreRequest.get('/' + owner.username + '/access-info').set('Authorization', own.body.token);
      assert.strictEqual(info.status, 200, JSON.stringify(info.body));
      assert.strictEqual(info.body.delegation?.delegate?.username, mid.username);
      const subs = await tokenFor(sub, mid);
      assert.strictEqual(subs.status, 200, JSON.stringify(subs.body));
      assert.strictEqual(subs.body.token, subOnMid, 'the live delegate token of the second level');
    });

    it('[DCN3] a delegate token is refused accepting an invite addressed to its account; the invite stays pending', async function () {
      const inviter = await makeActor('dcni-' + cuid().slice(-8));
      const asked = await coreRequest.post(inviter.delegationsPath + '/attach-request')
        .set('Authorization', inviter.token).send({ delegateUsername: mid.username });
      assert.strictEqual(asked.status, 201, JSON.stringify(asked.body));
      const acceptPath = mid.delegationsPath + '/controlled/' + inviter.username + '/accept';
      assertChainRefused(await coreRequest.post(acceptPath).set('Authorization', subOnMid).send({}));
      const listed = await coreRequest.get(inviter.delegationsPath + '/delegates').set('Authorization', inviter.token);
      assert.deepStrictEqual((listed.body.delegates || []).map((d) => [d.delegate.username, d.status]), [[mid.username, 'invite']]);
      const accepted = await coreRequest.post(acceptPath).set('Authorization', mid.token).send({});
      assert.strictEqual(accepted.status, 200, 'the account\'s own sign-in accepts it: ' + JSON.stringify(accepted.body));
      assert.strictEqual(accepted.body.delegation?.status, 'active');
    });

    it('[DCN4] a delegate token is refused creating an account controlled by its account', async function () {
      const username = 'dcnk-' + cuid().slice(-8);
      assertChainRefused(await coreRequest.post(mid.delegationsPath + '/controlled')
        .set('Authorization', subOnMid).send({ username }));
      const usersRepository = await require('business/src/users/index.ts').getUsersRepository();
      assert.ok(await usersRepository.getUserIdForUsername(username) == null, 'no account created');
      const controlled = await coreRequest.get(mid.delegationsPath + '/controlled').set('Authorization', mid.token);
      assert.ok(!(controlled.body.controlled || []).some((c) => c.controlled.username === username), 'no relationship recorded');
    });

    it('[DCN5] the other acts answer a delegate token as before; an app token keeps its forbidden; a batch call is refused the same way', async function () {
      // Listing.
      const listedControlled = await coreRequest.get(mid.delegationsPath + '/controlled').set('Authorization', subOnMid);
      assert.strictEqual(listedControlled.status, 200, JSON.stringify(listedControlled.body));
      assert.ok(listedControlled.body.controlled.some((c) => c.controlled.username === owner.username));
      const listedDelegates = await coreRequest.get(mid.delegationsPath + '/delegates').set('Authorization', subOnMid);
      assert.strictEqual(listedDelegates.status, 200, JSON.stringify(listedDelegates.body));
      assert.ok(listedDelegates.body.delegates.some((d) => d.delegate.username === sub.username));
      // Refusing an invite addressed to the account.
      const inviter = await makeActor('dcnf-' + cuid().slice(-8));
      const asked = await coreRequest.post(inviter.delegationsPath + '/attach-request')
        .set('Authorization', inviter.token).send({ delegateUsername: mid.username });
      assert.strictEqual(asked.status, 201, JSON.stringify(asked.body));
      const refused = await coreRequest.post(mid.delegationsPath + '/controlled/' + inviter.username + '/refuse')
        .set('Authorization', subOnMid).send({});
      assert.strictEqual(refused.status, 200, JSON.stringify(refused.body));
      // Dismissing a row: the delegate token reaches the method (the row is
      // active, so it is not dismissed: the answer of the method, not the gate's).
      const dismissPath = mid.delegationsPath + '/controlled/' + owner.username;
      const byDelegate = await coreRequest.delete(dismissPath).set('Authorization', subOnMid);
      assert.deepStrictEqual([byDelegate.status, byDelegate.body.error?.id], [409, 'delegation-mirror-not-stale'], JSON.stringify(byDelegate.body));
      // Inviting another delegate for the account: recorded on it by name, not a chain.
      const other = await makeActor('dcnx-' + cuid().slice(-8));
      const invited = await coreRequest.post(mid.delegationsPath + '/attach-request')
        .set('Authorization', subOnMid).send({ delegateUsername: other.username });
      assert.strictEqual(invited.status, 201, JSON.stringify(invited.body));
      // An app token: forbidden, as before (not the chain id).
      const app = await coreRequest.post(mid.accessesPath).set('Authorization', mid.token)
        .send({ type: 'app', name: 'dcn-app-' + cuid().slice(-6), permissions: [{ streamId: '*', level: 'manage' }] });
      assert.strictEqual(app.status, 201, JSON.stringify(app.body));
      const byApp = await tokenFor(mid, owner, app.body.access.token);
      assert.strictEqual(byApp.status, 403, JSON.stringify(byApp.body));
      assert.strictEqual(byApp.body.error?.id, 'forbidden', JSON.stringify(byApp.body));
      // Batch: the gated acts are refused, the others answered.
      const batch = await coreRequest.post('/' + mid.username).set('Authorization', subOnMid).send([
        { method: 'delegations.getToken', params: { username: owner.username } },
        { method: 'delegations.acceptAttach', params: { username: owner.username } },
        { method: 'delegations.createAccount', params: { username: 'dcnb-' + cuid().slice(-8) } },
        { method: 'delegations.listControlled', params: {} },
      ]);
      assert.strictEqual(batch.status, 200, JSON.stringify(batch.body));
      const ids = batch.body.results.map((r) => r.error?.id ?? null);
      assert.deepStrictEqual(ids, ['delegation-chain-not-allowed', 'delegation-chain-not-allowed', 'delegation-chain-not-allowed', null], JSON.stringify(batch.body));
      assert.ok(batch.body.results[3].controlled.some((c) => c.controlled.username === owner.username));
    });

    it('[DCN7] every registered delegations method is classified (a new one must be placed on purpose)', function () {
      const expected = {
        chainRefused: ['delegations.acceptAttach', 'delegations.createAccount', 'delegations.getToken'],
        openToDelegatedSession: ['delegations.dismissControlled', 'delegations.listControlled', 'delegations.listDelegates',
          'delegations.refuseAttach', 'delegations.requestAttach'],
        genuineLoginOnly: ['delegations.cancelInvite', 'delegations.detachDelegate'],
        delegationCredential: ['delegations.acceptComplete', 'delegations.acceptResponse', 'delegations.controlledStatus',
          'delegations.getRelationshipStatus', 'delegations.issueToken', 'delegations.notifyDetach', 'delegations.refuseResponse', 'delegations.releaseControl',
          'delegations.undoCreation'],
        unclassified: []
      };
      const found = { chainRefused: [], openToDelegatedSession: [], genuineLoginOnly: [], delegationCredential: [], unclassified: [] };
      for (const [id, fns] of global.app.api.map) {
        if (!id.startsWith('delegations.')) continue;
        const names = fns.map((f) => f.name);
        let cls = 'unclassified';
        if (names.includes('delegationMarkerGate')) cls = 'delegationCredential';
        else if (names.includes('requireGenuineLogin')) cls = 'genuineLoginOnly';
        else if (names.includes('requirePersonalAccess')) cls = names.includes('refuseDelegatedSession') ? 'chainRefused' : 'openToDelegatedSession';
        found[cls].push(id);
      }
      for (const k of Object.keys(found)) found[k].sort();
      assert.deepStrictEqual(found, expected);
    });
  });

  describe('[DPSG] a suspended controlled account on the same core', function () {
    it('[DPSG1] the delegate gets no token while the account is suspended, the relationship stays active, and gets one once the lock is lifted', async function () {
      const cache = require('cache').default;
      const { withInjectedConfig } = require('test-helpers');
      const { createAutoDeletionState } = require('business/src/autoDeletion/state.ts');
      const state = createAutoDeletionState(require('storages').userAccountStorage);
      const owner = await makeActor('dpsg-b-' + cuid().slice(-8));
      const usersRepository = await require('business/src/users/index.ts').getUsersRepository();
      const delegate = await makeActor('dpsg-a-' + cuid().slice(-8));
      const reqRes = await coreRequest.post(owner.delegationsPath + '/attach-request')
        .set('Authorization', owner.token).send({ delegateUsername: delegate.username });
      assert.strictEqual(reqRes.status, 201, JSON.stringify(reqRes.body));
      const accRes = await coreRequest.post(delegate.delegationsPath + '/controlled/' + owner.username + '/accept')
        .set('Authorization', delegate.token).send({});
      assert.strictEqual(accRes.status, 200, JSON.stringify(accRes.body));

      const DAY = 24 * 3600;
      const t0 = Math.floor(Date.now() / 1000);
      const userId = await usersRepository.getUserIdForUsername(owner.username);
      assert.ok(userId);
      await state.setSetting(userId, { mode: 'inactivity', inactivityDays: 100, action: 'delete', updatedAt: t0 }, 'test');
      await state.saveBookkeeping(userId, null, {
        appliedPolicy: { source: 'user', mode: 'inactivity', inactivityDays: 100 },
        policyAppliedAt: t0 - 200 * DAY,
        lastActivity: { personal: null, app: null, delegate: null, max: null, by: null },
        deadline: t0 - DAY,
        deleteAt: t0 - DAY,
        deadlineReason: 'inactivity',
        firstNoticeAt: t0 - 60 * DAY,
        reminders: { deadlineDay: Math.floor((t0 - DAY) / DAY), sent: [] },
        suspended: { at: t0 - DAY, eraseAt: t0 + 29 * DAY, notifiedAt: t0 - DAY }
      });
      cache.unsetUserData(userId);
      const tokenPath = delegate.delegationsPath + '/controlled/' + owner.username + '/token';
      await withInjectedConfig({ account: { autoDeletion: { suspension: { graceDays: 30 } } } }, async () => {
        const premise = await coreRequest.get(owner.eventsPath).set('Authorization', owner.token);
        assert.strictEqual(premise.body.error?.id, 'account-suspended', 'premise: the account is suspended');
        // Mutation check (must make DPSG1 fail): drop the suspendedAccountRefusal
        // call in callControl (api-server/src/methods/delegations.ts).
        const res = await coreRequest.post(tokenPath).set('Authorization', delegate.token).send({});
        assert.strictEqual(res.status, 503, JSON.stringify(res.body));
        assert.strictEqual(res.body.token, undefined);
        assert.strictEqual(res.body.error?.id, 'delegation-delivery-failed');
        // Mutation check (must make DPSG1 fail): drop `!suspendedOnPeer` in
        // getToken (delegation/src/patMint.ts): the mirror would turn stale.
        const list = await coreRequest.get(delegate.delegationsPath + '/controlled').set('Authorization', delegate.token);
        const row = (list.body.controlled || []).find((c) => c.controlled?.username === owner.username);
        assert.ok(row != null, JSON.stringify(list.body));
        assert.strictEqual(row.status, 'active', 'the relationship is not ended by a suspension: ' + JSON.stringify(row));
      });
      // The lock lifted (grace off): the same request is issued.
      cache.unsetUserData(userId);
      const ok = await coreRequest.post(tokenPath).set('Authorization', delegate.token).send({});
      assert.strictEqual(ok.status, 200, JSON.stringify(ok.body));
      assert.ok(ok.body.token);
    });
  });
});
