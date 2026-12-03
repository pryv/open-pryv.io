/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * CMC plugin: one counterparty per slug on an account.
 *
 * [SLGC] covers `checkCounterpartyConflict` with a fake mall (accesses list,
 * streams map, events map): a new relationship of an identity whose slug is
 * another counterparty's is refused, by its live relationships (any scope),
 * the identity stamp of the per-peer streams, or the relationship record of
 * an unstamped leaf; the same account under another spelling on the same
 * endpoint, a reconnection and a pair that collided earlier pass.
 */

const assert = require('node:assert/strict');
const C = require('../src/constants.ts');
const RR = require('../src/relationshipRecord.ts');
const { CmcErrorIds } = require('../src/errorIds.ts');
const { checkCounterpartyConflict } = require('../src/counterpartyConflict.ts');
const { counterpartySlug } = require('../src/slug.ts');

const SCOPE_A = ':_cmc:apps:my-app:study-a';
const SCOPE_B = ':_cmc:apps:my-app:study-b';
const SELF = { username: 'requester', host: 'example.com' };
const DOTTED = { username: 'bob', host: 'clinic.example.com' };
const DASHED = { username: 'bob', host: 'clinic-example.com' };
const EP_DOTTED = 'https://bob.clinic.example.com';
const EP_DASHED = 'https://bob.clinic-example.com';

function relationship (id, who, scope, endpoint, role = 'counterparty') {
  return {
    id,
    clientData: { cmc: { role, scopeStreamId: scope, counterparty: { username: who.username, host: who.host, verifiedEndpoint: endpoint } } },
  };
}

function stamped (who) {
  return { clientData: { cmc: { kind: 'channel', counterparty: { username: who.username, host: who.host } } } };
}

function fakeMall ({ accesses = [], streams = {}, events = {}, accessesThrow = false } = {}) {
  return {
    accesses: {
      async get () {
        if (accessesThrow) throw new Error('storage down');
        return accesses;
      },
    },
    streams: {
      async getOneWithNoChildren (_userId, id) { return streams[id] == null ? null : { id, ...streams[id] }; },
    },
    events: {
      async getOne (_userId, id) { return events[id] ?? null; },
    },
  };
}

function logger () {
  const lines = { warn: [], info: [] };
  return {
    lines,
    warn: (msg, ctx) => lines.warn.push({ msg, ctx }),
    info: (msg, ctx) => lines.info.push({ msg, ctx }),
  };
}

async function check (mall, counterparty, { scope = SCOPE_A, endpoint = EP_DASHED, self = SELF, log } = {}) {
  return await checkCounterpartyConflict({
    userId: 'u1',
    counterparty,
    verifiedEndpoint: endpoint,
    selfIdentity: self,
    scopeStreamId: scope,
    deps: { mall, logger: log },
  });
}

function collectorLeaf (scope, who) { return C.collectorStreamUnder(scope, counterpartySlug(who)); }
function chatLeaf (scope, who) { return C.chatStreamUnder(scope, counterpartySlug(who)); }

function recordEvent (scope, who, state = 'ended') {
  return {
    id: RR.recordIdOf(scope, who),
    type: C.ET_RELATIONSHIP,
    streamIds: [scope],
    content: { counterparty: { ...who }, scopeStreamId: scope, state },
  };
}

describe('[SLGC] cmc/counterpartyConflict', () => {
  it('[SLGC1] a live relationship of another identity with the same slug, same scope: refused', async () => {
    assert.equal(counterpartySlug(DOTTED), counterpartySlug(DASHED), 'the two identities share a slug');
    const log = logger();
    const mall = fakeMall({ accesses: [relationship('acc-dotted', DOTTED, SCOPE_A, EP_DOTTED)] });
    const r = await check(mall, DASHED, { log });
    assert.equal(r.ok, false);
    assert.equal(r.reason, CmcErrorIds.COUNTERPARTY_IDENTITY_CONFLICT);
    assert.deepEqual(r.detail, { cause: 'live-relationship', counterparty: DASHED, scopeStreamId: SCOPE_A });
    assert.equal(JSON.stringify(r).includes(DOTTED.host), false, 'the other identity is not in the failure');
    assert.ok(log.lines.warn.some((l) => l.ctx.foreignAccessIds?.includes('acc-dotted')), 'the warn names the other access');
  });

  it('[SLGC2] the same pair in another scope (no stream shared): refused, the check is account-wide', async () => {
    const mall = fakeMall({ accesses: [relationship('acc-dotted', DOTTED, SCOPE_A, EP_DOTTED)] });
    const r = await check(mall, DASHED, { scope: SCOPE_B });
    assert.equal(r.ok, false);
    assert.equal(r.detail.cause, 'live-relationship');
    // A member relationship counts as well.
    const mall2 = fakeMall({ accesses: [relationship('acc-m', DOTTED, SCOPE_A, EP_DOTTED, 'member')] });
    assert.equal((await check(mall2, DASHED, { scope: SCOPE_B })).detail.cause, 'live-relationship');
    // An access of another kind does not.
    const mall3 = fakeMall({ accesses: [{ id: 'cap', clientData: { cmc: { kind: 'capability', counterparty: DOTTED } } }] });
    assert.equal((await check(mall3, DASHED, { scope: SCOPE_B })).ok, true);
  });

  it('[SLGC3] a port variant: refused on another endpoint, passes on the same one (vouched)', async () => {
    const PLAIN = { username: 'bob', host: 'host.example.com' };
    const PORTED = { username: 'bob', host: 'host.example.com:8443' };
    const mall = fakeMall({ accesses: [relationship('acc-plain', PLAIN, SCOPE_A, 'https://bob.host.example.com')] });
    const refused = await check(mall, PORTED, { endpoint: 'https://bob.host.example.com:8443' });
    assert.equal(refused.ok, false);
    assert.equal(refused.detail.cause, 'live-relationship');
    const vouched = await check(mall, PORTED, { endpoint: 'https://bob.host.example.com' });
    assert.deepEqual(vouched, { ok: true, isNew: false, vouchedFor: [PLAIN], stamp: 'write' });
  });

  it('[SLGC4] the same identity in another case is not new; a trailing-dot spelling is another slug, hence new', async () => {
    const cased = fakeMall({ accesses: [relationship('acc', { username: 'Bob', host: 'Clinic.Example.Com' }, SCOPE_A, EP_DOTTED)] });
    assert.deepEqual(await check(cased, DOTTED, { endpoint: EP_DOTTED }), { ok: true, isNew: false, vouchedFor: [], stamp: 'write' });
    const dotted = fakeMall({ accesses: [relationship('acc', { username: 'bob', host: 'clinic.example.com.' }, SCOPE_A, EP_DOTTED)] });
    assert.deepEqual(await check(dotted, DOTTED, { endpoint: EP_DOTTED }), { ok: true, isNew: true, vouchedFor: [], stamp: 'write' });
  });

  it('[SLGCN] a trailing-dot relationship of the newcomer never makes it "not new" on another\'s slug', async () => {
    // The real `bob@clinic-example.com` and the newcomer's dotted spelling
    // `bob@clinic.example.com.` (another slug) both live in scope A; the
    // newcomer now asks as `bob@clinic.example.com`, the real one's slug.
    const DOTTED_ALIAS = { username: 'bob', host: 'clinic.example.com.' };
    const accesses = [
      relationship('acc-real', DASHED, SCOPE_A, EP_DASHED),
      relationship('acc-alias', DOTTED_ALIAS, SCOPE_A, EP_DOTTED),
    ];
    const live = await check(fakeMall({ accesses }), DOTTED, { endpoint: EP_DOTTED });
    assert.equal(live.ok, false);
    assert.equal(live.detail.cause, 'live-relationship');
    // The real one gone, its leaf stamped: refused on the leaf.
    const ended = fakeMall({ accesses: [accesses[1]], streams: { [collectorLeaf(SCOPE_A, DASHED)]: stamped(DASHED) } });
    const onLeaf = await check(ended, DOTTED, { endpoint: EP_DOTTED });
    assert.equal(onLeaf.ok, false);
    assert.equal(onLeaf.detail.cause, 'anchor-stream');
  });

  it('[SLGCO] a vouched spelling takes over only its own spelling\'s stamp, never a third identity\'s', async () => {
    const PLAIN = { username: 'bob', host: 'host.example.com' };
    const PORTED = { username: 'bob', host: 'host.example.com:8443' };
    const OTHER = { username: 'bob', host: 'host-example.com' };
    const EP = 'https://bob.host.example.com';
    // PORTED is vouched by PLAIN's live access in scope B; scope A's leaf is stamped by OTHER.
    const third = fakeMall({ accesses: [relationship('acc-plain', PLAIN, SCOPE_B, EP)], streams: { [collectorLeaf(SCOPE_A, OTHER)]: stamped(OTHER) } });
    const refused = await check(third, PORTED, { endpoint: EP });
    assert.equal(refused.ok, false);
    assert.equal(refused.detail.cause, 'anchor-stream');
    // Scope A's leaf stamped with the vouching spelling: this account's.
    const own = fakeMall({ accesses: [relationship('acc-plain', PLAIN, SCOPE_B, EP)], streams: { [collectorLeaf(SCOPE_A, PLAIN)]: stamped(PLAIN) } });
    assert.deepEqual(await check(own, PORTED, { endpoint: EP }), { ok: true, isNew: true, vouchedFor: [PLAIN], stamp: 'write' });
  });

  it('[SLGC5] no relationship left, the per-peer leaf is stamped with another identity: refused', async () => {
    const mall = fakeMall({ streams: { [collectorLeaf(SCOPE_A, DOTTED)]: stamped(DOTTED) } });
    const r = await check(mall, DASHED);
    assert.equal(r.ok, false);
    assert.deepEqual(r.detail, { cause: 'anchor-stream', counterparty: DASHED, scopeStreamId: SCOPE_A });
    // The chat leaf alone decides as well.
    const mall2 = fakeMall({ streams: { [chatLeaf(SCOPE_A, DOTTED)]: stamped(DOTTED) } });
    assert.equal((await check(mall2, DASHED)).detail.cause, 'anchor-stream');
    // A deleted leaf counts as missing.
    const mall3 = fakeMall({ streams: { [collectorLeaf(SCOPE_A, DOTTED)]: { ...stamped(DOTTED), deleted: 1 } } });
    assert.equal((await check(mall3, DASHED)).ok, true);
    // Another scope's leaves are not looked at.
    assert.equal((await check(mall, DASHED, { scope: SCOPE_B })).ok, true);
  });

  it('[SLGC6] reconnection: the leaf is stamped with the same identity, no access left: passes as new', async () => {
    const mall = fakeMall({ streams: { [collectorLeaf(SCOPE_A, DOTTED)]: stamped({ username: 'BOB', host: 'clinic.example.com' }) } });
    const r = await check(mall, DOTTED, { endpoint: EP_DOTTED });
    assert.deepEqual(r, { ok: true, isNew: true, vouchedFor: [], stamp: 'write' });
  });

  it('[SLGC7] an unstamped leaf whose record names another identity: refused; the recorded identity passes', async () => {
    const events = { [RR.recordIdOf(SCOPE_A, DOTTED)]: recordEvent(SCOPE_A, DOTTED) };
    const mall = fakeMall({ streams: { [collectorLeaf(SCOPE_A, DOTTED)]: {} }, events });
    const r = await check(mall, DASHED);
    assert.equal(r.ok, false);
    assert.equal(r.detail.cause, 'relationship-record');
    assert.equal((await check(mall, DOTTED, { endpoint: EP_DOTTED })).ok, true);
    // A record of each: the slug's stream had both, not refused by the record.
    const both = {
      ...events,
      [RR.recordIdOf(SCOPE_A, DOTTED, 1)]: { ...recordEvent(SCOPE_A, DASHED), id: RR.recordIdOf(SCOPE_A, DOTTED, 1) },
    };
    const mall2 = fakeMall({ streams: { [collectorLeaf(SCOPE_A, DOTTED)]: {} }, events: both });
    assert.equal((await check(mall2, DASHED)).ok, true);
  });

  it('[SLGC8] an unstamped leaf without a record is taken on first use, and logged', async () => {
    const log = logger();
    const mall = fakeMall({ streams: { [collectorLeaf(SCOPE_A, DASHED)]: {} } });
    const r = await check(mall, DASHED, { log });
    assert.deepEqual(r, { ok: true, isNew: true, vouchedFor: [], stamp: 'write' });
    assert.ok(log.lines.info.some((l) => /first use/.test(l.msg)));
  });

  it('[SLGC9] a pair that collided earlier keeps its scope (one warn), and neither gets a new one', async () => {
    const accesses = [
      relationship('acc-dotted', DOTTED, SCOPE_A, EP_DOTTED),
      relationship('acc-dashed', DASHED, SCOPE_A, EP_DASHED),
    ];
    for (const [who, endpoint] of [[DOTTED, EP_DOTTED], [DASHED, EP_DASHED]]) {
      const log = logger();
      const mall = fakeMall({ accesses });
      const again = await check(mall, who, { endpoint, log });
      assert.deepEqual(again, { ok: true, isNew: false, vouchedFor: [], stamp: 'keep' });
      const shared = log.lines.warn.filter((l) => /share a slug/.test(l.msg));
      assert.equal(shared.length, 1);
      assert.deepEqual(shared[0].ctx.accessIds.sort(), ['acc-dashed', 'acc-dotted']);
      assert.equal(JSON.stringify(shared[0].ctx).includes('https://'), false, 'no endpoint in the warn');
      const elsewhere = await check(mall, who, { endpoint, scope: SCOPE_B });
      assert.equal(elsewhere.ok, false);
      assert.equal(elsewhere.detail.cause, 'live-relationship');
    }
  });

  it('[SLGCA] own slug, unreadable accesses, slug boundaries', async () => {
    const mall = fakeMall();
    const own = await check(mall, { username: 'requester', host: 'example-com' }, { self: { username: 'requester', host: 'ex.ample.com' } });
    assert.equal(own.ok, true, 'different slugs');
    const ownSlug = await check(mall, { username: 'Requester', host: 'example.com:8443' }, { self: SELF });
    assert.equal(ownSlug.ok, false);
    assert.equal(ownSlug.detail.cause, 'own-identity');
    // An exact self is not this check's (the caller refuses it as a self accept).
    assert.equal((await check(mall, SELF)).ok, true);

    const down = await check(fakeMall({ accessesThrow: true }), DASHED);
    assert.equal(down.ok, false);
    assert.equal(down.reason, CmcErrorIds.COUNTERPARTY_CONFLICT_CHECK_FAILED);
    const noReader = await checkCounterpartyConflict({
      userId: 'u1', counterparty: DASHED, verifiedEndpoint: null, selfIdentity: SELF, scopeStreamId: SCOPE_A, deps: { mall: { accesses: {} } },
    });
    assert.equal(noReader.reason, CmcErrorIds.COUNTERPARTY_CONFLICT_CHECK_FAILED);
    const streamsDown = fakeMall();
    streamsDown.streams.getOneWithNoChildren = async () => { throw new Error('storage down'); };
    assert.equal((await check(streamsDown, DASHED)).reason, CmcErrorIds.COUNTERPARTY_CONFLICT_CHECK_FAILED);

    // `ab-cd@ef.gh` and `ab@cd-ef.gh` give two slugs: both live side by side.
    const A = { username: 'ab-cd', host: 'ef.gh' };
    const B = { username: 'ab', host: 'cd-ef.gh' };
    assert.notEqual(counterpartySlug(A), counterpartySlug(B));
    const side = fakeMall({ accesses: [relationship('acc-a', A, SCOPE_A, 'https://a.ef.gh')] });
    assert.equal((await check(side, B, { endpoint: 'https://b.cd-ef.gh' })).ok, true);
    // A name outside the slug's characters cannot be slugged at all.
    await assert.rejects(() => check(mall, { username: 'ab_cd', host: 'ef' }), /cmc-slug/);
  });

  it('[SLGE6] a name that holds `--`: the refusal covers it as any other', async () => {
    const LIVE = { username: 'ab--cd', host: 'clinic.example.com' };
    const NEWCOMER = { username: 'ab--cd', host: 'clinic-example.com' };
    const EP_LIVE = 'https://ab--cd.clinic.example.com';
    const EP_NEW = 'https://ab--cd.clinic-example.com';
    const log = logger();
    const mall = fakeMall({ accesses: [relationship('acc-live', LIVE, SCOPE_A, EP_LIVE)] });
    for (const scope of [SCOPE_A, SCOPE_B]) {
      const r = await check(mall, NEWCOMER, { scope, endpoint: EP_NEW, log });
      assert.equal(r.ok, false, scope);
      assert.equal(r.reason, CmcErrorIds.COUNTERPARTY_IDENTITY_CONFLICT);
      assert.equal(r.detail.cause, 'live-relationship');
    }
    assert.ok(log.lines.warn.some((l) => l.ctx.foreignAccessIds?.includes('acc-live')));
    // Its own relationship is found back.
    assert.deepEqual(await check(mall, LIVE, { endpoint: EP_LIVE }), { ok: true, isNew: false, vouchedFor: [], stamp: 'write' });
    // This account's own slug under another spelling.
    const own = await check(fakeMall(), NEWCOMER, { endpoint: EP_NEW, self: LIVE });
    assert.equal(own.ok, false);
    assert.equal(own.detail.cause, 'own-identity');
    // A punycode host, whose slug holds `--` too.
    const PUNY = { username: 'bob', host: 'xn--p1ai.example' };
    const PUNY_DASHED = { username: 'bob', host: 'xn--p1ai-example' };
    const puny = fakeMall({ accesses: [relationship('acc-puny', PUNY, SCOPE_A, 'https://bob.xn--p1ai.example')] });
    assert.equal((await check(puny, PUNY_DASHED, { endpoint: 'https://bob.xn--p1ai-example' })).detail.cause, 'live-relationship');
    // A stamped leaf of a `--` name is another identity's as well.
    const leaf = fakeMall({ streams: { [collectorLeaf(SCOPE_A, LIVE)]: stamped(LIVE) } });
    assert.equal((await check(leaf, NEWCOMER, { endpoint: EP_NEW })).detail.cause, 'anchor-stream');
    // Two `--` names that the escape keeps apart live side by side.
    const X = { username: 'ab--cd', host: 'ef.gh' };
    const Y = { username: 'ab', host: 'cd--ef.gh' };
    assert.notEqual(counterpartySlug(X), counterpartySlug(Y));
    assert.equal((await check(fakeMall({ accesses: [relationship('acc-x', X, SCOPE_A, 'https://x.ef.gh')] }), Y, { endpoint: 'https://y.ef.gh' })).ok, true);
  });

  it('[SLGCI] without a scope the check is the account-wide one', async () => {
    const mall = fakeMall({ accesses: [relationship('acc-dotted', DOTTED, SCOPE_A, EP_DOTTED)] });
    assert.equal((await check(mall, DASHED, { scope: null })).detail.cause, 'live-relationship');
    assert.deepEqual(await check(mall, DOTTED, { scope: null, endpoint: EP_DOTTED }), { ok: true, isNew: false, vouchedFor: [], stamp: 'write' });
  });
});
