/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * CMC plugin, group accounts: the bound of an access minted through a
 * patient's consent grant (grantBound.ts). A fake patient core answers
 * `access-info`; no core runs.
 */

const assert = require('node:assert/strict');
const { CmcErrorIds } = require('../src/errorIds.ts');
const { memberMintBound, readGrantBound, withinBound, screenAskedPermissions, defaultPermissionsOf } = require('../src/grantBound.ts');
const { assertOutboundUrl } = require('./_fake-assertions.cjs');

const GRANT_ENDPOINT = 'https://grant-tok@patient.example.com/';
const NOT_SUBSET = CmcErrorIds.MEMBER_ACCESS_PERMISSIONS_NOT_SUBSET;
const REJECTED = CmcErrorIds.MEMBER_ACCESS_PEER_REJECTED;
const UNREACHABLE = CmcErrorIds.MEMBER_ACCESS_PEER_UNREACHABLE;

/** A grant as `access-info` answers it. */
function grantInfo (permissions, over = {}) {
  return { id: 'grant-1', token: 'grant-tok', type: 'app', expires: null, permissions, clientData: { cmc: { role: 'counterparty', scopeStreamId: ':_cmc:apps:practice:team-a' } }, ...over };
}

/** One scripted answer (or an Error to throw) per call. */
function fakeCore (answers) {
  const calls = [];
  let i = 0;
  return {
    calls,
    fetch (url, init) {
      assertOutboundUrl(url, init);
      calls.push({ method: (init?.method ?? 'GET').toUpperCase(), path: new URL(url).pathname, auth: init?.headers?.authorization });
      const spec = answers[i++];
      if (spec instanceof Error) return Promise.reject(spec);
      if (spec == null) throw new Error('no scripted answer');
      return Promise.resolve({ status: spec.status, ok: spec.status >= 200 && spec.status < 300, headers: { get: (name) => spec.headers?.[name.toLowerCase()] ?? null }, async json () { return spec.body; } });
    },
  };
}

const bound = (data) => ({ accessId: 'grant-1', type: 'app', expires: null, data });

describe('[GRBD] cmc group accounts: the bound of a mint through a grant', () => {
  it('[MAB1] readGrantBound keeps the data-stream entries (none ones too), drops *, the root alias, :_cmc: streams, feature entries and the injected ones; one access-info call with the grant token', async () => {
    const held = [
      { streamId: 'vitals', level: 'contribute' },
      { streamId: 'notes', level: 'read' },
      { streamId: 'notes-private', level: 'none' },
      { streamId: '*', level: 'read' },
      { streamId: ':local:', level: 'read' },
      { streamId: ':_cmc:inbox', level: 'create-only' },
      { streamId: ':_cmc:apps:practice:team-a:collectors:x', level: 'contribute' },
      { feature: 'selfRevoke', setting: 'forbidden' },
      { feature: 'forcedStreams', streams: ['vitals'] },
      // Injected by the patient's core into every access it loads: not consent.
      { streamId: ':_audit:access-grant-1', level: 'read' },
      { streamId: ':_system:account', level: 'none' },
    ];
    // An updated grant: `access-info` reports its wire id, the audit entry names the base id.
    const core = fakeCore([{ status: 200, body: grantInfo(held, { id: 'grant-1:2', expires: 2_000_000 }) }]);
    const r = await readGrantBound({ grantApiEndpoint: GRANT_ENDPOINT, deps: { fetch: core.fetch } });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.deepEqual(r.bound, {
      accessId: 'grant-1:2',
      type: 'app',
      expires: 2_000_000,
      data: [{ streamId: 'vitals', level: 'contribute' }, { streamId: 'notes', level: 'read' }, { streamId: 'notes-private', level: 'none' }],
    });
    assert.deepEqual(core.calls, [{ method: 'GET', path: '/access-info', auth: 'grant-tok' }]);
    assert.equal(JSON.stringify(r).includes('grant-tok'), false, 'the token never leaves the read');
  });

  it('[MAB2] withinBound: same id and level, or a lower level, pass (in any spelling of the id); a higher level, an unknown id, a none entry, a none or unknown level and a descendant-looking id are refused with the stream and level', () => {
    const b = bound([{ streamId: 'vitals', level: 'contribute' }, { streamId: 'notes', level: 'read' }, { streamId: 'notes-private', level: 'none' }]);
    assert.deepEqual(withinBound([{ streamId: 'vitals', level: 'contribute' }, { streamId: 'notes', level: 'read' }], b), { ok: true });
    assert.deepEqual(withinBound([{ streamId: 'vitals', level: 'read' }], b), { ok: true });
    for (const p of [
      { streamId: 'notes', level: 'contribute' },
      { streamId: 'vitals', level: 'manage' },
      { streamId: 'other', level: 'read' },
      { streamId: 'notes-private', level: 'read' },
      { streamId: 'vitals:sub', level: 'read' },
      { streamId: 'notes-private', level: 'none' },
      { streamId: 'vitals', level: 'none' },
      { streamId: 'vitals', level: 'foo' },
    ]) {
      assert.deepEqual(withinBound([{ streamId: 'notes', level: 'read' }, p], b), { ok: false, reason: NOT_SUBSET, detail: p }, JSON.stringify(p));
    }
    // The store prefix is one spelling of the same stream, on either side.
    assert.deepEqual(withinBound([{ streamId: ':local:vitals', level: 'read' }], b), { ok: true });
    assert.deepEqual(withinBound([{ streamId: 'labs', level: 'read' }], bound([{ streamId: ':local:labs', level: 'read' }])), { ok: true });
    // A held level this core does not know grants nothing it can judge.
    assert.equal(withinBound([{ streamId: 'odd', level: 'read' }], bound([{ streamId: 'odd', level: 'superuser' }])).ok, false);
  });

  it('[MAB3] a create-only stream in the bound: create-only asked passes, read and contribute are refused; its default is create-only', () => {
    const b = bound([{ streamId: 'received', level: 'create-only' }, { streamId: 'notes', level: 'read' }]);
    assert.deepEqual(withinBound([{ streamId: 'received', level: 'create-only' }], b), { ok: true });
    for (const level of ['read', 'contribute', 'manage']) {
      assert.equal(withinBound([{ streamId: 'received', level }], b).reason, NOT_SUBSET, level);
    }
    assert.deepEqual(defaultPermissionsOf(b), [{ streamId: 'received', level: 'create-only' }, { streamId: 'notes', level: 'read' }]);
  });

  it('[MAB4] defaults: read where the bound reads, nothing for none; an all-none or empty bound has no data stream', async () => {
    assert.deepEqual(defaultPermissionsOf(bound([{ streamId: 'vitals', level: 'manage' }, { streamId: 'x', level: 'none' }])), [{ streamId: 'vitals', level: 'read' }]);
    for (const permissions of [[{ streamId: 'x', level: 'none' }], [], [{ streamId: '*', level: 'read' }, { streamId: ':_audit:access-grant-1', level: 'read' }]]) {
      const core = fakeCore([{ status: 200, body: grantInfo(permissions) }]);
      const r = await memberMintBound({ grantApiEndpoint: GRANT_ENDPOINT, asked: null, deps: { fetch: core.fetch } });
      assert.deepEqual(r, { ok: false, reason: NOT_SUBSET, detail: { reason: 'grant-has-no-data-stream' } }, JSON.stringify(permissions));
    }
    // Through the whole rule: the defaults, or exactly what was asked.
    let core = fakeCore([{ status: 200, body: grantInfo([{ streamId: 'vitals', level: 'contribute' }, { streamId: 'x', level: 'none' }]) }]);
    let r = await memberMintBound({ grantApiEndpoint: GRANT_ENDPOINT, asked: [], deps: { fetch: core.fetch } });
    assert.deepEqual(r.permissions, [{ streamId: 'vitals', level: 'read' }]);
    core = fakeCore([{ status: 200, body: grantInfo([{ streamId: 'vitals', level: 'contribute' }]) }]);
    r = await memberMintBound({ grantApiEndpoint: GRANT_ENDPOINT, asked: [{ streamId: 'vitals', level: 'contribute' }], deps: { fetch: core.fetch } });
    assert.deepEqual(r.permissions, [{ streamId: 'vitals', level: 'contribute' }]);
    assert.equal(r.bound.accessId, 'grant-1');
  });

  it('[MAB5] screenAskedPermissions: *, :local:, a :_cmc: id, a feature entry, a non-string, none or unknown level are refused; a present non-list too; absent or empty means the defaults', () => {
    for (const p of [
      { streamId: '*', level: 'read' },
      { streamId: ':local:', level: 'read' },
      { streamId: ':_cmc:inbox', level: 'read' },
      { streamId: ':_cmc:apps:practice:team-a:collectors:x', level: 'contribute' },
      { feature: 'selfRevoke', setting: 'forbidden' },
      { streamId: 'notes', level: 3 },
      { streamId: 'notes', level: 'none' },
      { streamId: 'notes', level: 'superuser' },
      null,
    ]) {
      const r = screenAskedPermissions([{ streamId: 'notes', level: 'read' }, p]);
      assert.equal(r.ok, false, JSON.stringify(p));
      assert.equal(r.reason, NOT_SUBSET);
      const detail = ['none', 'superuser'].includes(p?.level) ? { streamId: p.streamId, level: p.level } : { streamId: p?.streamId };
      assert.deepEqual(r.detail, detail, JSON.stringify(p));
    }
    for (const asked of [undefined, null, []]) {
      assert.deepEqual(screenAskedPermissions(asked), { ok: true, permissions: null }, JSON.stringify(asked));
    }
    for (const asked of ['notes', { streamId: 'notes', level: 'read' }, 3]) {
      assert.deepEqual(screenAskedPermissions(asked), { ok: false, reason: NOT_SUBSET, detail: { reason: 'permissions-not-a-list' } }, JSON.stringify(asked));
    }
    assert.deepEqual(screenAskedPermissions([{ streamId: 'other', level: 'read', extra: 1 }]), { ok: true, permissions: [{ streamId: 'other', level: 'read' }] }, 'outside any grant is still well formed');
  });

  it('[MAB6] unreachable (network, timeout, a 503 with Retry-After, a 429): peer-unreachable with the wait; a refused destination says so', async () => {
    const cases = [
      [new Error('ECONNREFUSED'), {}],
      [Object.assign(new Error('aborted'), { name: 'AbortError' }), {}],
      [{ status: 503, body: null, headers: { 'retry-after': '20' } }, { httpStatus: 503, retryAfterMs: 20_000 }],
      [{ status: 429, body: null, headers: { 'retry-after': '5' } }, { httpStatus: 429, retryAfterMs: 5000 }],
      [{ status: 502, body: null }, { httpStatus: 502 }],
      [Object.assign(new Error('refused'), { code: 'EPEERREFUSED', kind: 'address', host: '10.0.0.1' }), { reason: 'refused', kind: 'address', host: '10.0.0.1' }],
    ];
    for (const [answer, detail] of cases) {
      const r = await memberMintBound({ grantApiEndpoint: GRANT_ENDPOINT, asked: null, deps: { fetch: fakeCore([answer]).fetch } });
      assert.deepEqual(r, { ok: false, reason: UNREACHABLE, detail }, String(answer?.message ?? answer?.status));
    }
    // A destination the allow-list excludes: no call at all.
    const core = fakeCore([]);
    const r = await readGrantBound({ grantApiEndpoint: GRANT_ENDPOINT, deps: { fetch: core.fetch, peerPolicy: { urlAllowed: () => false } } });
    assert.deepEqual(r, { ok: false, reason: UNREACHABLE, detail: { reason: 'refused', kind: 'peer-not-allowed', host: 'patient.example.com' } });
    assert.equal(core.calls.length, 0);
  });

  it('[MAB7] a malformed answer (no permission list, not a consent grant, no id, one stream twice, no body): peer-rejected', async () => {
    for (const body of [
      grantInfo(undefined),
      grantInfo('vitals'),
      grantInfo([{ streamId: 'vitals', level: 'read' }], { clientData: { cmc: { role: 'member' } } }),
      grantInfo([{ streamId: 'vitals', level: 'read' }], { clientData: {} }),
      // Without its id the injected audit entry could not be told apart.
      grantInfo([{ streamId: 'vitals', level: 'read' }, { streamId: ':_audit:access-grant-1', level: 'read' }], { id: undefined }),
      grantInfo([{ streamId: 'vitals', level: 'read' }], { id: '' }),
      grantInfo([{ streamId: 'vitals', level: 'read' }, { streamId: ':local:vitals', level: 'manage' }]),
      null,
    ]) {
      const r = await memberMintBound({ grantApiEndpoint: GRANT_ENDPOINT, asked: null, deps: { fetch: fakeCore([{ status: 200, body }]).fetch } });
      assert.deepEqual(r, { ok: false, reason: REJECTED, detail: { httpStatus: 200 } }, JSON.stringify(body));
    }
  });

  it('[MAB8] a grant the patient deleted or that expired (401, 403 invalid-access-token or forbidden): peer-rejected with its id and status, never not-subset', async () => {
    for (const [status, id] of [[401, 'invalid-access-token'], [403, 'invalid-access-token'], [403, 'forbidden'], [404, 'unknown-resource']]) {
      const r = await memberMintBound({ grantApiEndpoint: GRANT_ENDPOINT, asked: [{ streamId: 'vitals', level: 'read' }], deps: { fetch: fakeCore([{ status, body: { error: { id, message: 'no' } } }]).fetch } });
      assert.deepEqual(r, { ok: false, reason: REJECTED, detail: { peerErrorId: id, httpStatus: status } }, status + ' ' + id);
    }
    // A peer's error id is kept only when it reads as one: it lands on a stream every member reads.
    for (const id of ['<b>x</b>', 'a'.repeat(101), 'two words']) {
      const r = await memberMintBound({ grantApiEndpoint: GRANT_ENDPOINT, asked: null, deps: { fetch: fakeCore([{ status: 403, body: { error: { id } } }]).fetch } });
      assert.deepEqual(r, { ok: false, reason: REJECTED, detail: { peerErrorId: undefined, httpStatus: 403 } }, id);
    }
  });
});
