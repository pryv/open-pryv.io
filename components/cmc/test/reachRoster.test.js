/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * [CMCRRO] relationship reach: the ids, the authority of a caller and the roster.
 */

const assert = require('node:assert/strict');
const ids = require('../src/reachIds.ts');
const R = require('../src/reachRoster.ts');

const SCOPE_A = ':_cmc:apps:clinic:a';
const SCOPE_A2 = ':_cmc:apps:clinic:a:sub';
const SCOPE_AB = ':_cmc:apps:clinic:ab';
const SCOPE_B = ':_cmc:apps:other:b';
const ALICE = { username: 'alice', host: 'pryv.example.com' };
const BOB = { username: 'bob', host: 'other.example.org' };
const CAROL = { username: 'carol', host: 'pryv.example.com' };

function fakeMall ({ records = [], accesses = [], invites = {} } = {}) {
  const events = new Map();
  for (const [id, e] of Object.entries(invites)) events.set(id, e);
  return {
    events: {
      get: async (_u, q) => (q.types?.includes('consent/relationship-cmc') ? records : []),
      getOne: async (_u, id) => events.get(id) ?? null,
      create: async (_u, e) => {
        if (events.has(e.id)) { const err = new Error('exists'); err.id = 'item-already-exists'; throw err; }
        events.set(e.id, e);
        return e;
      },
      update: async () => {},
      updateWithMerge: async () => null,
    },
    streams: { create: async () => {}, getOneWithNoChildren: async (_u, id) => ({ id, name: 'name of ' + id.split(':').pop() }) },
    accesses: { get: async () => accesses, create: async () => ({}), update: async () => ({}), delete: async () => ({}) },
  };
}

let n = 0;
function record (scope, cp, extra = {}) {
  n++;
  return {
    id: 'rec' + String(n).padStart(3, '0'),
    type: 'consent/relationship-cmc',
    streamIds: [scope],
    content: { counterparty: cp, scopeStreamId: scope, appCode: scope.split(':')[3], inviteEventId: 'inv-' + n, membership: false, features: { chat: false, systemMessaging: true, reach: true }, state: 'live', acceptedAt: 1000 + n, delegable: true, ...extra },
  };
}

function relationship (scope, cp, { completed = true, reach = true } = {}) {
  return {
    id: 'rel-' + cp.username + '-' + scope.split(':').pop(),
    type: 'app',
    clientData: { cmc: { role: 'counterparty', capabilityId: 'cap', scopeStreamId: scope, features: { reach }, counterparty: { ...cp, ...(completed ? { apiEndpoint: 'https://tok@x.example.com/' } : {}) } } },
  };
}

function caller ({ personal = false, permissions = [], clientData = null, id = 'caller-1' } = {}) {
  return {
    id,
    type: personal ? 'personal' : 'app',
    permissions,
    clientData,
    isPersonal: () => personal,
    canReachRelationships: () => personal || permissions.some((p) => p.feature === 'relationshipReach' && p.setting === 'allowed'),
  };
}

const REACH = { feature: 'relationshipReach', setting: 'allowed' };

describe('[CMCRRO] cmc relationship reach: ids and roster', () => {
  it('[RCH5] ids: stable for one key, different under two keys, p and g never collide, the shape; two workers racing for the key converge', async () => {
    const k1 = Buffer.alloc(32, 1);
    const k2 = Buffer.alloc(32, 2);
    const p1 = ids.counterpartyIdOf(k1, ALICE);
    assert.equal(p1, ids.counterpartyIdOf(k1, { username: 'ALICE', host: 'pryv.example.com' }));
    assert.notEqual(p1, ids.counterpartyIdOf(k2, ALICE));
    assert.match(p1, /^p[a-z2-7]{26}$/);
    const g1 = ids.scopeIdOf(k1, SCOPE_A);
    assert.match(g1, /^g[a-z2-7]{26}$/);
    assert.notEqual(g1.slice(1), p1.slice(1));
    assert.ok(ids.isReachId(p1) && ids.isReachId(g1) && !ids.isReachId('x' + p1.slice(1)) && !ids.isReachId(p1 + 'a'));
    assert.equal(ids.base32Lower(Buffer.from('foobar')), 'mzxw6ytboi');
    const mall = fakeMall();
    const [a, b] = await Promise.all([ids.reachKeyOf({ mall }, 'u1'), ids.reachKeyOf({ mall }, 'u1')]);
    assert.ok(a.equals(b));
    assert.equal(a.length, 32);
  });

  it('[RRO1] entries only for the scopes the caller anchors, by segment and not by string; a personal caller sees all', async () => {
    const records = [record(SCOPE_A, ALICE), record(SCOPE_A2, BOB), record(SCOPE_AB, CAROL), record(SCOPE_B, ALICE)];
    const accesses = records.map((r) => relationship(r.content.scopeStreamId, r.content.counterparty));
    const mall = fakeMall({ records, accesses });
    const app = caller({ permissions: [{ streamId: SCOPE_A, level: 'read' }, REACH] });
    const auth = await R.reachAuthorityOf(app, { readAccess: async () => null });
    const page = await R.buildRoster({ mall }, 'u1', auth);
    assert.equal(page.entries.length, 2, JSON.stringify(page.entries));
    const all = await R.buildRoster({ mall }, 'u1', await R.reachAuthorityOf(caller({ personal: true }), { readAccess: async () => null }));
    assert.equal(all.entries.length, 4);
    assert.equal(all.scopes.length, 4);
    assert.ok(all.scopes.every((s) => /^g/.test(s.id) && typeof s.name === 'string'));
    // the same counterparty in two scopes: one id
    const aliceIds = new Set(all.entries.filter((_e, i) => [0, 3].includes(i)).map((e) => e.id));
    assert.equal(aliceIds.size, 1);
    // no feature: no authority
    assert.equal(await R.reachAuthorityOf(caller({ permissions: [{ streamId: SCOPE_A, level: 'read' }] }), { readAccess: async () => null }), null);
  });

  it('[RRO2] active needs a live record and a completed relationship access; an ended record is ended; memberships are left out', async () => {
    const live = record(SCOPE_A, ALICE);
    const ended = record(SCOPE_A, BOB, { state: 'ended' });
    const incomplete = record(SCOPE_A, CAROL);
    const membership = record(SCOPE_A, { username: 'dave', host: 'pryv.example.com' }, { membership: true });
    const mall = fakeMall({
      records: [live, ended, incomplete, membership],
      accesses: [relationship(SCOPE_A, ALICE), relationship(SCOPE_A, BOB), relationship(SCOPE_A, CAROL, { completed: false })],
    });
    const page = await R.buildRoster({ mall }, 'u1', await R.reachAuthorityOf(caller({ personal: true }), { readAccess: async () => null }));
    assert.deepEqual(page.entries.map((e) => e.state), ['active', 'ended', 'ended']);
  });

  it('[RRO3] delegable from the record, else from the invite; a missing invite is false', async () => {
    const own = record(SCOPE_A, ALICE, { delegable: false });
    const fromInvite = record(SCOPE_A, BOB, { delegable: undefined, inviteEventId: 'inv-app' });
    const missing = record(SCOPE_A, CAROL, { delegable: undefined, inviteEventId: 'inv-gone' });
    for (const r of [fromInvite, missing]) delete r.content.delegable;
    const mall = fakeMall({ records: [own, fromInvite, missing], invites: { 'inv-app': { type: 'consent/request-cmc', content: { request: { accessType: 'app' } } } } });
    const page = await R.buildRoster({ mall }, 'u1', await R.reachAuthorityOf(caller({ personal: true }), { readAccess: async () => null }));
    assert.deepEqual(page.entries.map((e) => e.delegable), [false, true, false]);
  });

  it('[RRO4] sameCore from the resolver: true only when it says so; a throwing resolver or none is false', async () => {
    const mall = fakeMall({ records: [record(SCOPE_A, ALICE), record(SCOPE_A, BOB)] });
    const auth = await R.reachAuthorityOf(caller({ personal: true }), { readAccess: async () => null });
    const local = await R.buildRoster({ mall, isLocalCounterparty: (cp) => cp.username === 'alice' }, 'u1', auth);
    assert.deepEqual(local.entries.map((e) => e.sameCore), [true, false]);
    const throwing = await R.buildRoster({ mall, isLocalCounterparty: () => { throw new Error('down'); } }, 'u1', auth);
    assert.deepEqual(throwing.entries.map((e) => e.sameCore), [false, false]);
    assert.deepEqual((await R.buildRoster({ mall }, 'u1', auth)).entries.map((e) => e.sameCore), [false, false]);
  });

  it('[RRO5] no username, host, endpoint, token, access id or stream id in the answer', async () => {
    const records = [record(SCOPE_A, ALICE)];
    const mall = fakeMall({ records, accesses: [relationship(SCOPE_A, ALICE)] });
    const page = await R.buildRoster({ mall }, 'u1', await R.reachAuthorityOf(caller({ personal: true }), { readAccess: async () => null }));
    const text = JSON.stringify(page);
    for (const s of ['alice', 'pryv.example.com', 'tok@', 'rel-', SCOPE_A, 'clinic', 'inv-', 'rec0']) assert.ok(!text.includes(s), s + ' in ' + text);
    assert.deepEqual(Object.keys(page.entries[0]).sort(), ['delegable', 'id', 'reach', 'sameCore', 'scope', 'since', 'state']);
  });

  it('[RRO6] paging: limit, after, scope; a scope not anchored answers an empty page', async () => {
    const records = [];
    for (let i = 0; i < 5; i++) records.push(record(SCOPE_A, { username: 'u' + i, host: 'pryv.example.com' }));
    records.push(record(SCOPE_B, ALICE));
    const mall = fakeMall({ records });
    const auth = await R.reachAuthorityOf(caller({ personal: true }), { readAccess: async () => null });
    const p1 = await R.buildRoster({ mall }, 'u1', auth, { limit: 2 });
    assert.equal(p1.entries.length, 2);
    assert.ok(p1.next != null);
    const p2 = await R.buildRoster({ mall }, 'u1', auth, { limit: 2, after: p1.next });
    const p3 = await R.buildRoster({ mall }, 'u1', auth, { limit: 2, after: p2.next });
    assert.equal(p3.next, null);
    const seen = [...p1.entries, ...p2.entries, ...p3.entries];
    assert.equal(seen.length, 6);
    assert.equal(new Set(seen.map((e) => e.id + e.scope)).size, 6);
    const scopeB = p3.entries.at(-1).scope;
    const onlyB = await R.buildRoster({ mall }, 'u1', auth, { scope: scopeB });
    assert.equal(onlyB.entries.length, 1);
    const app = await R.reachAuthorityOf(caller({ permissions: [{ streamId: SCOPE_A, level: 'read' }, REACH] }), { readAccess: async () => null });
    assert.deepEqual(await R.buildRoster({ mall }, 'u1', app, { scope: scopeB }), { scopes: [], entries: [], next: null });
  });

  it('[RRO7] a caller with a launch reach id sees that entry only; a session is held to its grant', async () => {
    const records = [record(SCOPE_A, ALICE), record(SCOPE_A, BOB), record(SCOPE_A2, ALICE)];
    const mall = fakeMall({ records });
    const all = await R.buildRoster({ mall }, 'u1', await R.reachAuthorityOf(caller({ personal: true }), { readAccess: async () => null }));
    const aliceId = all.entries[0].id;
    const grant = { id: 'g1', permissions: [{ streamId: SCOPE_A, level: 'read' }, REACH], clientData: { oauth: { grantOf: 'client-x' } } };
    const session = caller({ permissions: [{ streamId: SCOPE_A, level: 'read' }, REACH], clientData: { oauth: { dataGrantId: 'g1', launch: { context: null, reach: { id: aliceId } } } } });
    const auth = await R.reachAuthorityOf(session, { readAccess: async (id) => (id === 'g1' ? grant : null) });
    assert.equal(auth.principal.key, 'grant:g1');
    assert.equal(auth.clientId, 'client-x');
    const page = await R.buildRoster({ mall }, 'u1', auth);
    assert.deepEqual(page.entries.map((e) => e.id), [aliceId, aliceId]);
    // the grant narrowed to the sub scope: the session sees that one only
    const narrowed = { ...grant, permissions: [{ streamId: SCOPE_A2, level: 'read' }, REACH] };
    const auth2 = await R.reachAuthorityOf(session, { readAccess: async () => narrowed });
    assert.equal((await R.buildRoster({ mall }, 'u1', auth2)).entries.length, 1);
    // the grant lost the feature, is deleted or expired: no authority, though the session row holds both
    for (const row of [{ ...grant, permissions: [{ streamId: SCOPE_A, level: 'read' }] }, { ...grant, deleted: 1 }, { ...grant, expires: 1 }, null]) {
      assert.equal(await R.reachAuthorityOf(session, { readAccess: async () => row }), null, JSON.stringify(row));
    }
  });

  it('[RRM3] the principal is judged: a session whose grant lost the feature, or no longer anchors the scope, is refused though its own row holds both', async () => {
    const session = caller({ permissions: [{ streamId: SCOPE_A, level: 'read' }, REACH], clientData: { oauth: { dataGrantId: 'g1' } } });
    const grant = (permissions) => ({ id: 'g1', permissions, clientData: { oauth: { grantOf: 'client-x' } } });
    // both hold both: covered
    const ok = await R.reachAuthorityOf(session, { readAccess: async () => grant([{ streamId: SCOPE_A, level: 'read' }, REACH]) });
    assert.equal(ok.covers(SCOPE_A), true);
    // the grant lost the feature: refused
    assert.equal(await R.reachAuthorityOf(session, { readAccess: async () => grant([{ streamId: SCOPE_A, level: 'read' }]) }), null);
    // the grant anchors another scope only: the session's own anchor covers nothing
    const moved = await R.reachAuthorityOf(session, { readAccess: async () => grant([{ streamId: SCOPE_B, level: 'read' }, REACH]) });
    assert.equal(moved.covers(SCOPE_A), false);
    assert.equal(moved.covers(SCOPE_B), false);
    // an access a session created is judged by the same grant
    const child = caller({ id: 'child-1', permissions: [{ streamId: SCOPE_A, level: 'read' }, REACH], clientData: { oauth: { dataGrantId: 'g1' } } });
    assert.equal(await R.reachAuthorityOf(child, { readAccess: async () => grant([{ streamId: SCOPE_A, level: 'read' }]) }), null);
  });

  it('[RRM3B] an access of OAuth lineage that names no grant is refused (fails closed), feature and anchor held', async () => {
    let read = 0;
    for (const oauth of [{}, { lineage: 'registry' }, { dataGrantId: '' }, { grantOf: 7 }]) {
      const odd = caller({ permissions: [{ streamId: SCOPE_A, level: 'read' }, REACH], clientData: { oauth } });
      assert.equal(await R.reachAuthorityOf(odd, { readAccess: async () => { read++; return null; } }), null, JSON.stringify(oauth));
    }
    assert.equal(read, 0, 'no grant read');
    // a plain app access is its own principal, as before
    const plain = await R.reachAuthorityOf(caller({ permissions: [{ streamId: SCOPE_A, level: 'read' }, REACH] }), { readAccess: async () => null });
    assert.equal(plain.principal.key, 'access:caller-1');
  });

  it('[CRIDU] one relationship by its record event: the record checks, the launch restriction, nothing read nor created for a record the caller does not read, reach from the live access', async () => {
    const idOf = (c) => 'cmcrl_' + c.repeat(32);
    const lookupRecord = (extra = {}, content = {}) => {
      const r = record(SCOPE_A, ALICE, content);
      return { ...r, id: idOf('a'), ...extra };
    };
    // the record checks: the roster's, then the id and the record's own scope stream
    const good = lookupRecord();
    assert.ok(R.recordOfEvent(good) != null);
    assert.ok(R.lookupRecordOf(good) != null);
    const rejected = {
      'another type': lookupRecord({ type: 'note/txt' }),
      deleted: lookupRecord({ deleted: 1 }),
      'a deletion record': { id: idOf('a'), deleted: 1 },
      'no content': lookupRecord({ content: null }),
      membership: lookupRecord({}, { membership: true }),
      'no scope': lookupRecord({}, { scopeStreamId: undefined }),
      'no counterparty': lookupRecord({}, { counterparty: null }),
      'a counterparty without host': lookupRecord({}, { counterparty: { username: 'alice' } }),
      'no id': lookupRecord({ id: 7 }),
    };
    for (const [label, e] of Object.entries(rejected)) {
      assert.equal(R.recordOfEvent(e), null, label);
      assert.equal(R.lookupRecordOf(e), null, label);
    }
    assert.ok(R.recordOfEvent(lookupRecord({ id: 'rec-x' })) != null, 'the roster keeps its own checks');
    assert.equal(R.lookupRecordOf(lookupRecord({ id: 'rec-x' })), null, 'not a record id');
    assert.equal(R.lookupRecordOf(lookupRecord({ streamIds: [SCOPE_B] })), null, 'not on its own scope stream');
    assert.equal(R.lookupRecordOf(lookupRecord({ streamIds: null })), null, 'no streams');
    assert.ok(R.lookupRecordOf(lookupRecord({ streamIds: [SCOPE_B, SCOPE_A] })) != null, 'on its scope stream among others');

    // the launch restriction: absent or null, none; a reach id, that one; anything else, nothing
    const pid = 'p' + 'a'.repeat(26);
    const launchOf = (launch) => R.launchRestrictionOf({ clientData: { oauth: { launch } } });
    assert.deepEqual(R.launchRestrictionOf({}), { restricted: false, id: null });
    assert.deepEqual(R.launchRestrictionOf({ clientData: { oauth: null } }), { restricted: false, id: null });
    assert.deepEqual(launchOf(undefined), { restricted: false, id: null });
    assert.deepEqual(launchOf(null), { restricted: false, id: null });
    assert.deepEqual(launchOf({ context: 1 }), { restricted: false, id: null });
    assert.deepEqual(launchOf({ reach: null }), { restricted: false, id: null });
    assert.deepEqual(launchOf({ reach: { id: pid } }), { restricted: true, id: pid });
    for (const reach of [{}, { id: '' }, { id: 'bad' }, { id: 7 }, 'p', true]) {
      assert.deepEqual(launchOf({ reach }), { restricted: true, id: null }, JSON.stringify(reach));
    }

    // lookupEntry: nothing read nor created before the record is read by the caller
    const spyMall = (events, accesses = []) => {
      const mall = fakeMall({ invites: events, accesses });
      const calls = { accesses: 0, creates: 0 };
      const get = mall.accesses.get;
      mall.accesses.get = async (...args) => { calls.accesses++; return get(...args); };
      const create = mall.events.create;
      mall.events.create = async (...args) => { calls.creates++; return create(...args); };
      return { mall, calls };
    };
    const none = { restricted: false, id: null };
    const ev = lookupRecord();
    for (const [label, canRead] of [['not readable', async () => false], ['readable', async () => true]]) {
      const { mall, calls } = spyMall({ [ev.id]: ev });
      const entry = await R.lookupEntry({ mall, canRead }, 'u1', ev.id, none);
      if (label === 'not readable') {
        assert.equal(entry, null);
        assert.deepEqual(calls, { accesses: 0, creates: 0 }, 'no accesses read, no key created');
      } else {
        assert.deepEqual(Object.keys(entry).sort(), ['delegable', 'id', 'reach', 'sameCore', 'scope', 'state']);
        assert.equal(entry.reach, true);
        assert.equal(calls.creates, 1, 'the key, once every check passed');
      }
    }
    // unknown id, no reach: null, no key
    {
      const noReach = lookupRecord({}, { features: { reach: false } });
      const { mall, calls } = spyMall({ [noReach.id]: noReach });
      assert.equal(await R.lookupEntry({ mall, canRead: async () => true }, 'u1', idOf('b'), none), null);
      assert.equal(await R.lookupEntry({ mall, canRead: async () => true }, 'u1', noReach.id, none), null);
      assert.equal(calls.creates, 0);
    }
    // reach from the live requester-side access, as the roster: access and record diverge
    {
      const recordOn = lookupRecord();
      const recordOff = lookupRecord({ id: idOf('c') }, { features: { reach: false } });
      const off = await R.lookupEntry({ mall: fakeMall({ invites: { [recordOn.id]: recordOn }, accesses: [relationship(SCOPE_A, ALICE, { reach: false })] }), canRead: async () => true }, 'u1', recordOn.id, none);
      assert.equal(off, null, 'the access says no reach');
      const on = await R.lookupEntry({ mall: fakeMall({ invites: { [recordOff.id]: recordOff }, accesses: [relationship(SCOPE_A, ALICE, { reach: true })] }), canRead: async () => true }, 'u1', recordOff.id, none);
      assert.ok(on != null, 'the access says reach');
    }
    // state and delegable as the roster: live record + completed access is active; an ended record, or a
    // handshake not completed, is ended though reach is still true; delegable from the record
    {
      const live = lookupRecord();
      const endedRec = lookupRecord({}, { state: 'ended' });
      const notDelegable = lookupRecord({}, { delegable: false });
      const at = (rec, opts) => R.lookupEntry({ mall: fakeMall({ invites: { [rec.id]: rec }, accesses: [relationship(SCOPE_A, ALICE, opts)] }), canRead: async () => true }, 'u1', rec.id, none);
      const a = await at(live, {});
      assert.equal(a.state, 'active');
      assert.equal(a.delegable, true);
      const e = await at(endedRec, {});
      assert.ok(e != null, 'an ended relationship whose reach is true is answered');
      assert.equal(e.state, 'ended');
      assert.equal((await at(live, { completed: false })).state, 'ended', 'handshake not completed');
      assert.equal((await at(notDelegable, {})).delegable, false);
    }
    // the same ids as the roster; sameCore from the resolver; a foreign host is not same-core
    {
      const a = lookupRecord();
      const b = { ...record(SCOPE_A, BOB), id: idOf('d') };
      const mall = fakeMall({ records: [a, b], invites: { [a.id]: a, [b.id]: b } });
      const resolver = (cp) => cp.host === 'pryv.example.com';
      const page = await R.buildRoster({ mall, isLocalCounterparty: resolver }, 'u1', await R.reachAuthorityOf(caller({ personal: true }), { readAccess: async () => null }));
      const ea = await R.lookupEntry({ mall, isLocalCounterparty: resolver, canRead: async () => true }, 'u1', a.id, none);
      const eb = await R.lookupEntry({ mall, isLocalCounterparty: resolver, canRead: async () => true }, 'u1', b.id, none);
      const fromRoster = (e) => ({ id: e.id, scope: e.scope, state: e.state, delegable: e.delegable, reach: true, sameCore: e.sameCore });
      assert.deepEqual(ea, fromRoster(page.entries[0]));
      assert.deepEqual(eb, fromRoster(page.entries[1]));
      assert.equal(ea.sameCore, true);
      assert.equal(eb.sameCore, false);
      // the launch restriction
      assert.deepEqual(await R.lookupEntry({ mall, isLocalCounterparty: resolver, canRead: async () => true }, 'u1', a.id, { restricted: true, id: ea.id }), ea);
      assert.equal(await R.lookupEntry({ mall, canRead: async () => true }, 'u1', a.id, { restricted: true, id: eb.id }), null);
      assert.equal(await R.lookupEntry({ mall, canRead: async () => true }, 'u1', a.id, { restricted: true, id: null }), null);
      // an event stored under another id than the one asked
      const elsewhere = fakeMall({ invites: { [idOf('e')]: a } });
      assert.equal(await R.lookupEntry({ mall: elsewhere, canRead: async () => true }, 'u1', idOf('e'), none), null);
      // a host that cannot be slugified: null, no key
      const odd = { ...lookupRecord({ id: idOf('f') }), content: { ...a.content, counterparty: { username: 'x', host: '' } } };
      const { mall: oddMall, calls } = spyMall({ [odd.id]: odd });
      assert.equal(await R.lookupEntry({ mall: oddMall, canRead: async () => true }, 'u1', odd.id, none), null);
      assert.equal(calls.creates, 0);
    }
  });
});
