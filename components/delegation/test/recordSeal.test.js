/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * The credentials the delegation records keep (the anchor's notify endpoint,
 * the mirror's control endpoint and invite capability) are stored sealed,
 * bound to the account, the record and the field; the store seals at its
 * writes and opens at its reads. Against a fake mall that stores what it is
 * given (JSON round trip, as a database does).
 */

const assert = require('node:assert/strict');
const C = require('../src/constants.ts');
const store = require('../src/store.ts');
const recordSeal = require('../src/recordSeal.ts');
const recordWalk = require('../src/recordWalk.ts');
const patMint = require('../src/patMint.ts');
const { fakeUpdateWithMerge } = require('./_fake-mall.cjs');
const { testProtection, configureTestSeal } = require('./_seal.js');
const { createTokenProtection } = require('business/src/accesses/tokenProtection.ts');

const USER_A = 'pcdr-user-a';
const USER_B = 'pcdr-user-b';
const HOST = 'core.example.com';
const now = () => 1_700_000_000;
const json = (v) => (v === undefined ? v : JSON.parse(JSON.stringify(v)));
const CREDENTIAL_URL = /:\/\/[^/@]+@/;

function makeMall () {
  const events = new Map();
  const updates = [];
  const deleted = [];
  const list = (u) => { if (!events.has(u)) events.set(u, []); return events.get(u); };
  let n = 0;
  return {
    _events: events,
    _updates: updates,
    _deleted: deleted,
    raw: (u, id) => list(u).find((e) => e.id === id),
    seed: (u, ev) => { const e = json({ id: 'seed' + (++n), modified: 1, ...ev }); list(u).push(e); return e; },
    streams: { async create () { return {}; } },
    events: {
      async create (u, p) {
        const ev = json({ id: p.id ?? 'gen' + (++n), streamIds: p.streamIds, type: p.type, time: p.time, content: p.content, modified: 1 });
        list(u).push(ev);
        return json(ev);
      },
      async get (u, params = {}) {
        let out = list(u);
        if (Array.isArray(params.streams)) {
          const wanted = params.streams.flatMap((q) => (typeof q === 'string' ? [q] : (q?.any || [])));
          out = out.filter((e) => (e.streamIds || []).some((s) => wanted.includes(s)));
        }
        if (Array.isArray(params.types)) out = out.filter((e) => params.types.includes(e.type));
        return json(out);
      },
      async getOne (u, id) { return json(list(u).find((e) => e.id === id) ?? null); },
      async getHistory () { return []; },
      async update (u, ev, _tx, opts) {
        updates.push({ userId: u, id: ev.id, opts: opts ?? null });
        const l = list(u);
        const i = l.findIndex((e) => e.id === ev.id);
        l[i] = json(ev);
        return json(l[i]);
      },
      async updateWithMerge (u, id, merge, tx, opts) { return fakeUpdateWithMerge(this, u, id, merge, tx, opts); },
      async delete (u, ev) {
        deleted.push(json(ev));
        const l = list(u);
        const i = l.findIndex((e) => e.id === ev.id);
        if (i >= 0) l.splice(i, 1);
        return {};
      },
    },
    accesses: { async create () { return {}; }, async get () { return []; } },
  };
}

const ctl = (tok = 'ctltok') => 'https://' + tok + '@' + HOST + '/bob/';
const ntf = (tok = 'ntftok') => 'https://' + tok + '@' + HOST + '/alice/';
const cap = (tok = 'captok') => 'https://' + tok + '@' + HOST + '/bob/';

function mirrorContent (extra = {}) {
  return { relId: 'rel-1', controlled: { username: 'bob', hostSlug: 'core' }, status: C.STATUS.ACTIVE, requestedAt: now(), ...extra };
}
function anchorContent (extra = {}) {
  return { relId: 'rel-1', delegate: { username: 'alice', hostSlug: 'core' }, status: C.STATUS.ACTIVE, requestedAt: now(), ...extra };
}
const isSealed = (v) => typeof v === 'string' && v.startsWith('sealed:' + testProtection.kid + '.');

describe('[PCDR] delegation records: credentials sealed at rest', function () {
  afterEach(() => configureTestSeal());

  it('[PCDR1] anchors and mirrors are stored with their credentials sealed, returned in clear', async () => {
    const mall = makeMall();
    const m = await store.createMirror(mall, USER_A, mirrorContent({ status: C.STATUS.INVITE, capabilityUrl: cap() }), now);
    const a = await store.createAnchor(mall, USER_B, anchorContent({ notifyApiEndpoint: ntf() }), now);
    assert.equal(m.content.capabilityUrl, cap(), 'the created record is returned in clear');
    assert.equal(a.content.notifyApiEndpoint, ntf());
    assert.ok(isSealed(mall.raw(USER_A, m.id).content.capabilityUrl));
    assert.ok(isSealed(mall.raw(USER_B, a.id).content.notifyApiEndpoint));
    for (const raw of [mall.raw(USER_A, m.id), mall.raw(USER_B, a.id)]) {
      assert.ok(!CREDENTIAL_URL.test(JSON.stringify(raw)), 'no URL with a user part stored: ' + JSON.stringify(raw));
    }
    assert.equal((await store.findMirrorByRelId(mall, USER_A, 'rel-1')).content.capabilityUrl, cap());
    assert.equal((await store.findAnchorByRelId(mall, USER_B, 'rel-1')).content.notifyApiEndpoint, ntf());
    // the accept: control endpoint set, invite capability removed
    await store.updateMirrorContent(mall, USER_A, m, { status: C.STATUS.ACTIVE, controlApiEndpoint: ctl(), capabilityUrl: undefined });
    assert.ok(isSealed(mall.raw(USER_A, m.id).content.controlApiEndpoint));
    assert.equal((await store.findMirrorByRelId(mall, USER_A, 'rel-1')).content.controlApiEndpoint, ctl());
  });

  it('[PCDR8] the accept unsets capabilityUrl: the stored head has no such key', async () => {
    const mall = makeMall();
    const m = await store.createMirror(mall, USER_A, mirrorContent({ status: C.STATUS.INVITE, capabilityUrl: cap() }), now);
    await store.updateMirrorContent(mall, USER_A, m, { status: C.STATUS.ACTIVE, controlApiEndpoint: ctl(), capabilityUrl: undefined });
    assert.ok(!('capabilityUrl' in mall.raw(USER_A, m.id).content), JSON.stringify(mall.raw(USER_A, m.id).content));
  });

  it('[PCDR2] a record of an earlier release (clear): its first read returns the value and seals it in place, without a version and with modified unchanged; a second read writes nothing', async () => {
    const mall = makeMall();
    const seeded = mall.seed(USER_A, { streamIds: [C.controlledStreamId()], type: C.ET_MIRROR, content: mirrorContent({ controlApiEndpoint: ctl() }), modified: 42 });
    const read = await store.findMirrorByRelId(mall, USER_A, 'rel-1');
    assert.equal(read.content.controlApiEndpoint, ctl());
    const raw = mall.raw(USER_A, seeded.id);
    assert.ok(isSealed(raw.content.controlApiEndpoint), 'sealed in place');
    assert.equal(raw.modified, 42, 'modified unchanged');
    assert.deepEqual(mall._updates.map((u) => u.opts), [{ skipVersioning: true }], 'no history version of the clear value');
    assert.equal((await store.findMirrorByRelId(mall, USER_A, 'rel-1')).content.controlApiEndpoint, ctl());
    assert.equal(mall._updates.length, 1, 'a second read writes nothing');
  });

  it('[PCDR3] a sealed field tampered: read without it, nothing throws; getToken answers its "not active" error', async () => {
    const mall = makeMall();
    const m = await store.createMirror(mall, USER_A, mirrorContent({ controlApiEndpoint: ctl() }), now);
    const raw = mall.raw(USER_A, m.id);
    const v = raw.content.controlApiEndpoint;
    raw.content.controlApiEndpoint = v.slice(0, -6) + (v.slice(-6, -5) === 'A' ? 'B' : 'A') + v.slice(-5);
    const read = await store.findMirrorByControlled(mall, USER_A, 'bob');
    assert.ok(read != null);
    assert.ok(!('controlApiEndpoint' in read.content));
    await assert.rejects(patMint.getToken({ mall, now, callControl: async () => { throw new Error('must not be called'); } },
      { aUserId: USER_A, controlledUsername: 'bob' }), (e) => e.id === 'delegation-not-active');
  });

  it('[PCDR4] a sealed value copied from another record, from another field and from another account does not open', async () => {
    const mall = makeMall();
    const m1 = await store.createMirror(mall, USER_A, mirrorContent({ relId: 'rel-1', controlApiEndpoint: ctl('one') }), now);
    const m2 = await store.createMirror(mall, USER_A, mirrorContent({ relId: 'rel-2', controlled: { username: 'carol', hostSlug: 'core' }, controlApiEndpoint: ctl('two'), capabilityUrl: cap('three') }), now);
    const other = await store.createMirror(mall, USER_B, mirrorContent({ relId: 'rel-1', controlApiEndpoint: ctl('four') }), now);
    // another record of the same account
    mall.raw(USER_A, m1.id).content.controlApiEndpoint = mall.raw(USER_A, m2.id).content.controlApiEndpoint;
    assert.ok(!('controlApiEndpoint' in (await store.findMirrorByRelId(mall, USER_A, 'rel-1')).content));
    // another field of the same record
    mall.raw(USER_A, m2.id).content.controlApiEndpoint = mall.raw(USER_A, m2.id).content.capabilityUrl;
    const r2 = await store.findMirrorByRelId(mall, USER_A, 'rel-2');
    assert.ok(!('controlApiEndpoint' in r2.content));
    assert.equal(r2.content.capabilityUrl, cap('three'), 'the source field still opens');
    // another account
    mall.raw(USER_A, m1.id).content.controlApiEndpoint = mall.raw(USER_B, other.id).content.controlApiEndpoint;
    assert.ok(!('controlApiEndpoint' in (await store.findMirrorByRelId(mall, USER_A, 'rel-1')).content));
    assert.equal((await store.findMirrorByRelId(mall, USER_B, 'rel-1')).content.controlApiEndpoint, ctl('four'));
  });

  it('[PCDR7] no seal configured: creating a record with a credential throws and writes nothing; a sealed record reads without the field', async () => {
    const mall = makeMall();
    await store.createMirror(mall, USER_A, mirrorContent({ controlApiEndpoint: ctl() }), now);
    recordSeal.configureRecordSeal(null);
    await assert.rejects(store.createAnchor(mall, USER_B, anchorContent({ notifyApiEndpoint: ntf() }), now), /no record seal/);
    assert.equal((await mall.events.get(USER_B, {})).length, 0, 'nothing written');
    const read = await store.findMirrorByRelId(mall, USER_A, 'rel-1');
    assert.ok(read != null);
    assert.ok(!('controlApiEndpoint' in read.content));
    // a record without credential is still written
    await store.createAnchor(mall, USER_B, anchorContent(), now);
  });

  it('[PCDR10] a deletion hands the record as stored to the store (a history version or deletion record never holds an opened credential)', async () => {
    const mall = makeMall();
    await store.createMirror(mall, USER_A, mirrorContent({ controlApiEndpoint: ctl() }), now);
    const read = await store.findMirrorByRelId(mall, USER_A, 'rel-1');
    await store.deleteMirror(mall, USER_A, read);
    assert.equal(mall._deleted.length, 1);
    assert.ok(isSealed(mall._deleted[0].content.controlApiEndpoint), JSON.stringify(mall._deleted[0]));
  });

  it('[PCDR6] the operator passes: seal, count, open (rollback) and rekey; a tampered value is listed and left', async () => {
    const mall = makeMall();
    const users = [USER_A, USER_B];
    const seededA = mall.seed(USER_A, { streamIds: [C.controlledStreamId()], type: C.ET_MIRROR, content: mirrorContent({ controlApiEndpoint: ctl() }) });
    mall.seed(USER_B, { streamIds: [C.delegatesStreamId()], type: C.ET_ANCHOR, content: anchorContent({ notifyApiEndpoint: ntf() }) });
    let counts = await recordWalk.countRecords(mall, users, testProtection.kid);
    assert.deepEqual([counts.clear, counts.sealedCurrentKey], [2, 0]);
    assert.equal((await recordWalk.sealRecords(mall, users)).records, 2);
    counts = await recordWalk.countRecords(mall, users, testProtection.kid);
    assert.deepEqual([counts.clear, counts.sealedCurrentKey, counts.historyClear], [0, 2, 0]);
    assert.equal((await recordWalk.sealRecords(mall, users)).records, 0, 'idempotent');

    // rollback: written back in clear, read by a process without seal
    const opened = await recordWalk.openRecords(mall, users);
    assert.deepEqual([opened.records, opened.unreadable], [2, []]);
    assert.equal(mall.raw(USER_A, seededA.id).content.controlApiEndpoint, ctl());
    assert.equal(mall.raw(USER_B, mall._events.get(USER_B)[0].id).content.notifyApiEndpoint, ntf());

    // rekey: sealed under a previous key, re-sealed under the configured one
    const previous = createTokenProtection('pcdr6 previous key');
    recordSeal.configureRecordSeal({ seal: (c, v) => previous.sealSecret(c, v), open: (c, s) => previous.openSecret(c, s) });
    await recordWalk.sealRecords(mall, users);
    configureTestSeal();
    counts = await recordWalk.countRecords(mall, users, testProtection.kid);
    assert.deepEqual(counts.sealedOtherKeys, { [previous.kid]: 2 });
    assert.ok(!('controlApiEndpoint' in (await store.findMirrorByRelId(mall, USER_A, 'rel-1')).content), 'under another key: reads absent');
    // one tampered under the previous key
    const anchorRaw = mall._events.get(USER_B)[0];
    const v = anchorRaw.content.notifyApiEndpoint;
    anchorRaw.content.notifyApiEndpoint = v.slice(0, -6) + (v.slice(-6, -5) === 'A' ? 'B' : 'A') + v.slice(-5);
    const rk = await recordWalk.rekeyRecords(mall, users, [previous], testProtection);
    assert.equal(rk.records, 1);
    assert.deepEqual(rk.unreadable, [{ userId: USER_B, id: anchorRaw.id, field: 'notifyApiEndpoint' }]);
    assert.equal((await store.findMirrorByRelId(mall, USER_A, 'rel-1')).content.controlApiEndpoint, ctl());
    assert.equal(mall._events.get(USER_B)[0].content.notifyApiEndpoint, anchorRaw.content.notifyApiEndpoint, 'left as stored');
    // a key not given: skipped
    assert.equal((await recordWalk.rekeyRecords(mall, users, [], testProtection)).skipped, 1);
    // open lists it too and leaves it
    const op = await recordWalk.openRecords(mall, users);
    assert.deepEqual(op.unreadable, [{ userId: USER_B, id: anchorRaw.id, field: 'notifyApiEndpoint' }]);
  });
});
